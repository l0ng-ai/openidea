//! Runs a tool's CLI (`docker`, `gh`, `adb`) as a child process: bounded runs that collect
//! its output, and cancellable streams that hand over its output line by line.
//!
//! Every child leads its own process group ([`own_group`]), so cancelling or timing out
//! reaches what it started in turn (`gh` → `git`, `docker` → CLI plugins such as compose).
//! They get [`KILL_GRACE`] to exit on `SIGTERM` and clean up (git removes its lock files)
//! before `SIGKILL`.

use crate::process::{own_group, prepare_tool, terminate_tree};
use crate::{CancellationToken, IdeError, IdeResult};
use std::borrow::Cow;
use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

/// How long a cancelled or timed-out child's process group gets to exit on `SIGTERM`
/// before `SIGKILL`.
const KILL_GRACE: Duration = Duration::from_millis(20);

/// How long output may keep arriving after the child exits before a run stops reading it.
/// Absolute: a descendant that keeps writing must not hold the call open.
const OUTPUT_AFTER_EXIT: Duration = Duration::from_secs(1);

/// How many of a streamed child's last non-blank stderr lines are kept for its error message.
const STDERR_TAIL: usize = 20;

/// How a tool's output bytes become text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decoding {
    /// [`decode_tool_output`](crate::output_encoding::decode_tool_output): UTF-8, and on
    /// Windows the system code page for what is not.
    ToolOutput,
    /// UTF-8, invalid bytes replaced by U+FFFD.
    Utf8Lossy,
}

impl Decoding {
    fn decode(self, bytes: &[u8]) -> Cow<'_, str> {
        match self {
            Decoding::ToolOutput => Cow::Owned(crate::output_encoding::decode_tool_output(bytes)),
            Decoding::Utf8Lossy => String::from_utf8_lossy(bytes),
        }
    }
}

/// What a child's stdin is fed with, and how.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input<'a> {
    /// Written before the output is read, then closed: only for input small enough
    /// (a password) to fit the pipe, as a full pipe blocks the caller.
    Inline(&'a str),
    /// Written by a thread of its own, then closed: a large body must not block on a full
    /// pipe while the child is not reading yet.
    Threaded(&'a str),
}

/// How a streamed child's `\r` is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CarriageReturn {
    /// Ends a line like `\n`: progress output rewrites its line in place.
    EndsLine,
    /// Is dropped; only `\n` ends a line.
    Dropped,
}

/// What a bounded run collected.
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

/// Which pipe a streamed line came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stream {
    Stdout,
    Stderr,
}

/// One tool's CLI: its name for error messages and how its output is decoded.
#[derive(Clone, Copy, Debug)]
pub struct CliTool {
    name: &'static str,
    decoding: Decoding,
    max_output: u64,
}

impl CliTool {
    pub const fn new(name: &'static str, decoding: Decoding) -> Self {
        Self { name, decoding, max_output: u64::MAX }
    }

    /// Makes [`run`](Self::run) close a pipe after this many bytes, for a program that may not be the tool.
    pub const fn max_output(self, max_output: u64) -> Self {
        Self { max_output, ..self }
    }

    fn spawn(self, cmd: &mut Command) -> IdeResult<Child> {
        cmd.spawn().map_err(|e| IdeError::unavailable(format!("could not run {}: {e}", self.name)))
    }

    /// Pipes stdout and stderr, closes stdin and starts the child in its own process group.
    fn configure(cmd: &mut Command, cancel: Option<&CancellationToken>) -> IdeResult<()> {
        prepare_tool(cmd, cancel);
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        own_group(cmd);
        Ok(())
    }

    /// Runs `cmd` to completion. Fails when it outlives `timeout` or `cancel` fires;
    /// a non-zero exit is reported in [`Output::success`], not as an error.
    pub fn run(self, cmd: Command, timeout: Duration, cancel: Option<&CancellationToken>) -> IdeResult<Output> {
        self.run_with_input(cmd, None, timeout, cancel)
    }

    /// [`run`](Self::run) with `input` written to the child's stdin and then closed.
    pub fn run_with_input(
        self,
        mut cmd: Command,
        input: Option<Input>,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<Output> {
        Self::configure(&mut cmd, cancel)?;
        if input.is_some() {
            cmd.stdin(Stdio::piped());
        }
        let mut child = self.spawn(&mut cmd)?;
        match (input, child.stdin.take()) {
            (Some(Input::Inline(text)), Some(mut stdin)) => {
                // Dropping `stdin` afterwards closes it, so the CLI sees EOF.
                let _ = stdin.write_all(text.as_bytes());
            }
            (Some(Input::Threaded(text)), Some(mut stdin)) => {
                let text = text.to_owned();
                std::thread::spawn(move || {
                    let _ = stdin.write_all(text.as_bytes());
                });
            }
            _ => {}
        }
        let decoding = self.decoding;
        let out = child.stdout.take().map(|pipe| read_shared(pipe.take(self.max_output)));
        let err = child.stderr.take().map(|pipe| read_shared(pipe.take(self.max_output)));
        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                terminate_tree(&mut child, KILL_GRACE);
                return Err(IdeError::cancelled());
            }
            if Instant::now() >= deadline {
                terminate_tree(&mut child, KILL_GRACE);
                return Err(IdeError::unavailable(format!("{} did not respond in time", self.name)));
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let drain_until = Instant::now() + OUTPUT_AFTER_EXIT;
        Ok(Output {
            stdout: collect_shared(out, drain_until, decoding),
            stderr: collect_shared(err, drain_until, decoding),
            success: status.success(),
        })
    }

    /// Runs `cmd`, handing every output line to `on_line` until it exits or `cancel`
    /// fires. Returns whether it exited successfully plus the last stderr lines.
    pub fn stream(
        self,
        cmd: Command,
        cancel: &CancellationToken,
        on_line: &mut dyn FnMut(Stream, String),
    ) -> IdeResult<(bool, Vec<String>)> {
        let mut lines = self.lines(cmd, cancel, CarriageReturn::EndsLine)?;
        let mut stderr_tail: Vec<String> = Vec::new();
        loop {
            match lines.poll(cancel, Duration::from_millis(50))? {
                Poll::Line(stream, line) => {
                    if stream == Stream::Stderr && !line.trim().is_empty() {
                        keep_stderr_line(&mut stderr_tail, line.clone());
                    }
                    on_line(stream, line);
                }
                Poll::Closed | Poll::Timeout => {}
                Poll::Finished => break,
            }
        }
        Ok((lines.finish(cancel)?.success(), stderr_tail))
    }

    /// Starts `cmd` with a reader thread per pipe, for a caller that drives the loop itself
    /// (see [`Lines::poll`]). Fails when `cancel` has already fired, without starting it.
    pub fn lines(self, mut cmd: Command, cancel: &CancellationToken, cr: CarriageReturn) -> IdeResult<Lines> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        Self::configure(&mut cmd, Some(cancel))?;
        let mut child = self.spawn(&mut cmd)?;
        let (tx, rx) = mpsc::channel::<Event>();
        let mut open = 0;
        if let Some(out) = child.stdout.take() {
            spawn_reader(out, tx.clone(), Stream::Stdout, self.decoding, cr);
            open += 1;
        }
        if let Some(err) = child.stderr.take() {
            spawn_reader(err, tx.clone(), Stream::Stderr, self.decoding, cr);
            open += 1;
        }
        drop(tx);
        Ok(Lines { child, rx, open, exited_at: None })
    }
}

/// Appends a stderr line to `tail`, which keeps only the last [`STDERR_TAIL`].
pub fn keep_stderr_line(tail: &mut Vec<String>, line: String) {
    tail.push(line);
    if tail.len() > STDERR_TAIL {
        tail.remove(0);
    }
}

type SharedPipe = (Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>);

fn read_shared(mut pipe: impl Read + Send + 'static) -> SharedPipe {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let out = buf.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut tmp = [0u8; 8192];
        loop {
            match pipe.read(&mut tmp) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&tmp[..n]),
            }
        }
        let _ = tx.send(());
    });
    (buf, rx)
}

fn collect_shared(pipe: Option<SharedPipe>, deadline: Instant, decoding: Decoding) -> String {
    let Some((buf, rx)) = pipe else { return String::new() };
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        let _ = rx.try_recv();
    } else {
        let _ = rx.recv_timeout(left);
    }
    let bytes = buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
    decoding.decode(&bytes).into_owned()
}

enum Event {
    Line(Stream, String),
    Closed,
}

fn spawn_reader(
    mut pipe: impl Read + Send + 'static,
    tx: mpsc::Sender<Event>,
    stream: Stream,
    decoding: Decoding,
    cr: CarriageReturn,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let flush = |pending: &mut Vec<u8>| {
            if !pending.is_empty() {
                let line = decoding.decode(pending).trim_end().to_string();
                pending.clear();
                let _ = tx.send(Event::Line(stream, line));
            }
        };
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for &b in &buf[..n] {
                        if b == b'\n' || (b == b'\r' && cr == CarriageReturn::EndsLine) {
                            flush(&mut pending);
                        } else if b != b'\r' {
                            pending.push(b);
                        }
                    }
                }
            }
        }
        flush(&mut pending);
        let _ = tx.send(Event::Closed);
    });
}

/// A running child whose output lines are read by threads: see [`CliTool::lines`].
pub struct Lines {
    child: Child,
    rx: mpsc::Receiver<Event>,
    /// Pipes whose reader has not reported its end yet.
    open: usize,
    /// When [`Child::try_wait`] first reported that the child had exited.
    exited_at: Option<Instant>,
}

/// What [`Lines::poll`] saw.
pub enum Poll {
    Line(Stream, String),
    /// A pipe reached its end.
    Closed,
    /// Nothing arrived within the wait.
    Timeout,
    /// Every pipe is at its end.
    Finished,
}

impl Lines {
    /// Waits up to `wait` for the next line. Fails, after killing the child, when `cancel` has fired.
    /// After the child exits, reading stops after a short absolute drain even if a descendant still
    /// holds a pipe.
    pub fn poll(&mut self, cancel: &CancellationToken, wait: Duration) -> IdeResult<Poll> {
        if self.open == 0 {
            return Ok(Poll::Finished);
        }
        if cancel.is_cancelled() {
            terminate_tree(&mut self.child, KILL_GRACE);
            return Err(IdeError::cancelled());
        }
        self.note_exit()?;
        if self.drain_expired() {
            return Ok(Poll::Finished);
        }
        let wait = match self.exited_at {
            Some(at) => wait.min(OUTPUT_AFTER_EXIT.saturating_sub(at.elapsed())),
            None => wait,
        };
        match self.rx.recv_timeout(wait) {
            Ok(Event::Line(stream, line)) => Ok(Poll::Line(stream, line)),
            Ok(Event::Closed) => {
                self.open -= 1;
                Ok(Poll::Closed)
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.note_exit()?;
                if self.drain_expired() { Ok(Poll::Finished) } else { Ok(Poll::Timeout) }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.open = 0;
                Ok(Poll::Finished)
            }
        }
    }

    fn note_exit(&mut self) -> IdeResult<()> {
        if self.exited_at.is_none() && self.child.try_wait()?.is_some() {
            self.exited_at = Some(Instant::now());
        }
        Ok(())
    }

    fn drain_expired(&self) -> bool {
        self.exited_at.is_some_and(|at| at.elapsed() >= OUTPUT_AFTER_EXIT)
    }

    /// Waits for the child to exit and returns how it exited. Fails, after killing it, when
    /// `cancel` fires first.
    pub fn finish(mut self, cancel: &CancellationToken) -> IdeResult<std::process::ExitStatus> {
        let status = loop {
            if let Some(status) = self.child.try_wait()? {
                break status;
            }
            if cancel.is_cancelled() {
                terminate_tree(&mut self.child, KILL_GRACE);
                return Err(IdeError::cancelled());
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        Ok(status)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;

    const TOOL: CliTool = CliTool::new("sh", Decoding::Utf8Lossy);

    fn sh(script: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        cmd
    }

    fn finish_within<T: Send + 'static>(limit: Duration, work: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(work());
        });
        rx.recv_timeout(limit).unwrap_or_else(|_| panic!("did not return within {limit:?}"))
    }

    fn kill_recorded_pid(pid_file: &std::path::Path) {
        if let Ok(text) = std::fs::read_to_string(pid_file)
            && let Ok(pid) = text.trim().parse::<i32>()
        {
            // SAFETY: SIGKILL of the leftover descendant this test started.
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }

    struct KillRecordedPid(std::path::PathBuf);
    impl Drop for KillRecordedPid {
        fn drop(&mut self) {
            kill_recorded_pid(&self.0);
        }
    }

    #[test]
    fn a_program_that_floods_a_pipe_is_cut_off() {
        for script in ["yes", "yes >&2"] {
            let tool = TOOL.max_output(1000);
            let out = finish_within(Duration::from_secs(5), move || tool.run(sh(script), Duration::from_secs(4), None));
            let out = out.unwrap();
            assert_eq!((out.success, out.stdout.len() + out.stderr.len()), (false, 1000), "{script}");
        }
    }

    #[test]
    fn a_run_returns_when_a_descendant_holds_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let cmd = sh(&format!("echo hi; (sleep 30 & echo $! > '{}'); exit 0", pid_file.display()));
        let _cleanup = KillRecordedPid(pid_file);
        let started = Instant::now();
        let out = finish_within(Duration::from_secs(3), move || TOOL.run(cmd, Duration::from_secs(5), None).unwrap());
        assert_eq!(out.stdout, "hi\n");
        assert!(out.success);
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    #[test]
    fn a_run_returns_when_a_descendant_keeps_writing() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let cmd = sh(&format!(
            "echo hi; (while :; do echo y; sleep 0.05; done & echo $! > '{}'); exit 0",
            pid_file.display()
        ));
        let _cleanup = KillRecordedPid(pid_file);
        let started = Instant::now();
        let out = finish_within(Duration::from_secs(3), move || TOOL.run(cmd, Duration::from_secs(5), None).unwrap());
        assert!(out.stdout.starts_with("hi\n"), "{:?}", out.stdout);
        assert!(out.success);
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    #[test]
    fn a_stream_returns_when_a_descendant_holds_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let cmd = sh(&format!("echo hi; (sleep 30 & echo $! > '{}'); exit 0", pid_file.display()));
        let _cleanup = KillRecordedPid(pid_file);
        let started = Instant::now();
        let (ok, lines) = finish_within(Duration::from_secs(3), move || {
            let mut lines = Vec::new();
            let (ok, _) = TOOL.stream(cmd, &CancellationToken::new(), &mut |_, line| lines.push(line)).unwrap();
            (ok, lines)
        });
        assert!(ok);
        assert_eq!(lines, ["hi"]);
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }
}

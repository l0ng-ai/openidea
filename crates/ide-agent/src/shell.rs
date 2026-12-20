//! `!` commands from the composer: run in the task's folder with the user's shell, outside
//! any turn, and handed to the agent with the next message as Claude Code's bash mode does.

use ide_core::CancellationToken;
use parking_lot::Mutex;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

/// Output kept from each stream; longer output keeps its tail.
const MAX_STREAM: usize = 32 * 1024;
/// Extra raw bytes so a split UTF-8 sequence at the start of the window can be skipped.
const TAIL_SLACK: usize = 4;
/// How long a shell that exited is given for its last output to be read.
const OUTPUT_DRAIN: Duration = Duration::from_secs(1);
const READ_CHUNK: usize = 8 * 1024;

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Ran {
    /// The exit code; `None` when it didn't start, was stopped or ended by a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// Why it didn't finish: it couldn't start, or it was stopped.
    pub error: Option<String>,
}

impl Ran {
    /// What the conversation shows: the output, then how it ended unless it succeeded.
    pub fn shown(&self) -> String {
        let mut text = [self.stdout.trim_end(), self.stderr.trim_end()]
            .into_iter()
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let end = match (&self.error, self.code) {
            (Some(error), _) => Some(error.clone()),
            (None, Some(0)) => None,
            (None, Some(code)) => Some(format!("Exit code {code}")),
            (None, None) => Some("Terminated".into()),
        };
        if let Some(end) = end {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&end);
        }
        text
    }

    /// The block that goes to the agent ahead of the next message.
    pub fn context(&self, command: &str) -> String {
        let mut stderr = self.stderr.trim_end().to_owned();
        if let Some(error) = &self.error {
            if !stderr.is_empty() {
                stderr.push('\n');
            }
            stderr.push_str(error);
        } else if let Some(code) = self.code.filter(|c| *c != 0) {
            if !stderr.is_empty() {
                stderr.push('\n');
            }
            stderr.push_str(&format!("Exit code {code}"));
        }
        format!(
            "<bash-input>{command}</bash-input>\n<bash-stdout>{}</bash-stdout><bash-stderr>{stderr}</bash-stderr>",
            self.stdout.trim_end()
        )
    }
}

/// Runs `command` with the user's shell in `cwd` until it ends or `cancel` stops it.
pub(crate) async fn run(command: &str, cwd: &Path, cancel: &CancellationToken) -> Ran {
    let mut cmd = shell(command);
    ide_core::process::prepare(cmd.as_std_mut());
    ide_core::process::own_group(cmd.as_std_mut());
    cmd.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return Ran { error: Some(format!("Cannot run it: {e}")), ..Ran::default() },
    };
    let pid = child.id();
    let (Some(out), Some(err)) = (child.stdout.take(), child.stderr.take()) else {
        return Ran { error: Some("Cannot read its output".into()), ..Ran::default() };
    };
    let stdout = Arc::new(Mutex::new(TailBuf::default()));
    let stderr = Arc::new(Mutex::new(TailBuf::default()));
    let mut stdout_task = tokio::spawn(pump(out, stdout.clone()));
    let mut stderr_task = tokio::spawn(pump(err, stderr.clone()));
    tokio::select! {
        status = child.wait() => {
            // A `&` child may keep the pipes open after the shell exits; keep it running.
            let drained = async {
                let _ = tokio::join!(&mut stdout_task, &mut stderr_task);
            };
            if tokio::time::timeout(OUTPUT_DRAIN, drained).await.is_err() {
                stdout_task.abort();
                stderr_task.abort();
            }
            Ran {
                code: status.ok().and_then(|s| s.code()),
                stdout: stdout.lock().finish(),
                stderr: stderr.lock().finish(),
                error: None,
            }
        }
        () = cancel.cancelled() => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
            stdout_task.abort();
            stderr_task.abort();
            Ran { error: Some("Stopped".into()), ..Ran::default() }
        }
    }
}

#[cfg(not(windows))]
fn shell(command: &str) -> Command {
    let shell = std::env::var("SHELL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "/bin/sh".into());
    let mut cmd = Command::new(shell);
    cmd.arg("-c").arg(command);
    cmd
}

#[cfg(windows)]
fn shell(command: &str) -> Command {
    let mut cmd = Command::new(std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into()));
    // `/S /C "…"` runs the line as typed: cmd strips only the outer quotes.
    cmd.raw_arg("/D /S /C \"").raw_arg(command).raw_arg("\"");
    cmd
}

#[derive(Default)]
struct TailBuf {
    bytes: Vec<u8>,
    truncated: bool,
}

impl TailBuf {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        let keep = MAX_STREAM + TAIL_SLACK;
        if self.bytes.len() > keep {
            self.truncated = true;
            let extra = self.bytes.len() - keep;
            self.bytes.drain(..extra);
        }
    }

    fn finish(&self) -> String {
        let bytes = if self.truncated { skip_leading_continuation(&self.bytes) } else { &self.bytes };
        let mut text = tail(bytes);
        if self.truncated && !text.starts_with('…') {
            text.insert(0, '…');
        }
        text
    }
}

async fn pump<R: AsyncRead + Unpin>(mut reader: R, buf: Arc<Mutex<TailBuf>>) {
    let mut chunk = [0u8; READ_CHUNK];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.lock().push(&chunk[..n]),
        }
    }
}

fn skip_leading_continuation(bytes: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < bytes.len() && bytes[i] & 0b1100_0000 == 0b1000_0000 {
        i += 1;
    }
    &bytes[i..]
}

fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    if text.len() <= MAX_STREAM {
        return text.into_owned();
    }
    let mut cut = text.len() - MAX_STREAM;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    format!("…{}", &text[cut..])
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_in_the_folder_and_reports_output_and_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("marker.txt"), "").unwrap();
        let ran = run("ls; echo oops >&2; exit 3", dir.path(), &CancellationToken::new()).await;
        assert_eq!(ran.code, Some(3));
        assert_eq!(ran.stdout.trim(), "marker.txt");
        assert_eq!(ran.stderr.trim(), "oops");
        assert_eq!(ran.shown(), "marker.txt\noops\nExit code 3");
        assert_eq!(
            ran.context("ls"),
            "<bash-input>ls</bash-input>\n<bash-stdout>marker.txt</bash-stdout><bash-stderr>oops\nExit code 3</bash-stderr>"
        );
    }

    #[tokio::test]
    async fn a_stopped_command_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            stop.cancel();
        });
        let started = std::time::Instant::now();
        let ran = run("sleep 30", dir.path(), &cancel).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(ran.shown(), "Stopped");
    }

    #[test]
    fn long_output_keeps_its_tail() {
        let long = "x".repeat(MAX_STREAM + 10) + "end";
        let kept = tail(long.as_bytes());
        assert!(kept.starts_with('…') && kept.ends_with("end"));
    }

    #[test]
    fn a_split_utf8_tail_stays_on_a_char_boundary() {
        let mut buf = TailBuf::default();
        let mut bytes = "x".repeat(MAX_STREAM).into_bytes();
        bytes.extend_from_slice("€end".as_bytes());
        buf.push(&bytes[..MAX_STREAM + 1]);
        buf.push(&bytes[MAX_STREAM + 1..]);
        let kept = buf.finish();
        assert!(kept.starts_with('…') && kept.ends_with("€end"), "{kept}");
        assert!(kept.is_char_boundary(0));
    }

    // The command lines are POSIX shell; Windows runs them with cmd.exe.
    #[cfg(unix)]
    #[tokio::test]
    async fn huge_output_keeps_only_the_tail() {
        let dir = tempfile::tempdir().unwrap();
        let ran = run("yes | head -c 200000000", dir.path(), &CancellationToken::new()).await;
        assert!(ran.error.is_none(), "{ran:?}");
        assert!(ran.stdout.len() <= MAX_STREAM + '…'.len_utf8(), "kept {} bytes", ran.stdout.len());
        assert!(ran.stdout.starts_with('…'), "{}", ran.stdout.chars().take(8).collect::<String>());
        assert!(ran.stdout.ends_with('y') || ran.stdout.ends_with("y\n"));
    }

    // The command lines are POSIX shell; Windows runs them with cmd.exe.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_background_command_returns_when_the_shell_exits() {
        let dir = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let ran = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            run("sleep 30 & echo hi", dir.path(), &CancellationToken::new()),
        )
        .await
        .expect("hung waiting for a background child to close the pipes");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(ran.stdout.trim(), "hi");
        assert!(ran.error.is_none(), "{ran:?}");
    }

    // The command lines are POSIX shell; Windows runs them with cmd.exe.
    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_kills_the_whole_tree() {
        let dir = tempfile::tempdir().unwrap();
        let pid_path = dir.path().join("sleep.pid");
        let command = format!("sleep 30 & echo $! > '{}'; wait", pid_path.display());
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let wait_pid = pid_path.clone();
        tokio::spawn(async move {
            for _ in 0..50 {
                if wait_pid.exists() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            stop.cancel();
        });
        let started = std::time::Instant::now();
        let ran = run(&command, dir.path(), &cancel).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(ran.shown(), "Stopped");
        let pid: u32 = std::fs::read_to_string(&pid_path).unwrap().trim().parse().unwrap();
        let gone = (0..40).any(|_| {
            if !ide_core::process::process_alive(pid) {
                true
            } else {
                std::thread::sleep(std::time::Duration::from_millis(50));
                false
            }
        });
        assert!(gone, "sleep pid {pid} still running after Stop");
    }
}

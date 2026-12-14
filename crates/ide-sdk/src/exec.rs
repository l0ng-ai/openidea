//! Running toolchain commands: short queries with a timeout and long-running
//! streaming commands that honour cancellation.

use ide_core::output_encoding::decode_tool_output;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub(crate) use ide_core::tool_path::search_path;

/// The search path of a command about to run: the `PATH` of the project holding its working
/// directory (its direnv `.envrc`) first.
fn search_path_for(cmd: &Command) -> std::ffi::OsString {
    match cmd.get_current_dir() {
        Some(dir) => ide_core::tool_path::search_path_in(dir),
        None => search_path(),
    }
}

/// `dir` in front of the search path, as a `PATH` value.
pub(crate) fn path_with(dirs: &[&Path]) -> String {
    let mut all: Vec<PathBuf> = dirs.iter().map(|d| d.to_path_buf()).collect();
    all.extend(std::env::split_paths(&search_path()));
    let mut seen = std::collections::HashSet::new();
    all.retain(|d| seen.insert(d.clone()));
    std::env::join_paths(all).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Resolves a command name on the search path.
pub(crate) fn which(name: &str) -> Option<PathBuf> {
    let path = search_path();
    ide_core::process::find_executable(name, &path)
}

/// Every install of `name` on `dirs`, one per directory holding it, in `dirs` order (the
/// first is what `which` returns). Tool detection lists them all: a login shell's `PATH`
/// and an SSH exec channel's minimal one disagree on which comes first (#440).
pub(crate) fn executables_in(name: &str, dirs: impl Iterator<Item = PathBuf>) -> Vec<PathBuf> {
    let pathext = ide_core::process::host_var_os("PATHEXT");
    let names = ide_core::process::executable_names(name, cfg!(windows), pathext.as_deref().and_then(|p| p.to_str()));
    dirs.filter(|d| !d.as_os_str().is_empty())
        .filter_map(|dir| names.iter().map(|n| dir.join(n)).find(|p| p.is_file()))
        .collect()
}

/// Runs `program args` and returns trimmed stdout (stderr when stdout is empty)
/// on success; `None` on failure or after `timeout`.
pub(crate) fn query(program: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    query_in(program, args, None, &[], timeout)
}

/// [`query`] in `cwd` with extra environment variables.
pub(crate) fn query_in(
    program: &Path,
    args: &[&str],
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    timeout: Duration,
) -> Option<String> {
    let mut cmd = Command::new(program);
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    cmd.args(args).envs(env.iter().copied());
    query_command(cmd, timeout)
}

/// Outcome of a cancellable external-tool probe so callers can tell deterministic
/// non-zero exits apart from transient timeouts or cancellations.
pub(crate) enum QueryOutcome {
    Ok(String),
    Failed,
    TimedOut,
    Cancelled,
}

/// [`query`] of a command built by the caller; `PATH` is the search path unless it sets one.
pub(crate) fn query_command(mut cmd: Command, timeout: Duration) -> Option<String> {
    match query_command_cancellable_outcome(&mut cmd, timeout, None) {
        QueryOutcome::Ok(text) => Some(text),
        _ => None,
    }
}

pub(crate) fn query_in_cancellable(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    env: &[(&str, &str)],
    timeout: Duration,
    cancel: &CancellationToken,
) -> Option<String> {
    match query_in_cancellable_outcome(program, args, cwd, env, timeout, cancel) {
        QueryOutcome::Ok(text) => Some(text),
        _ => None,
    }
}

pub(crate) fn query_in_cancellable_outcome(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    env: &[(&str, &str)],
    timeout: Duration,
    cancel: &CancellationToken,
) -> QueryOutcome {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd).envs(env.iter().copied());
    query_command_cancellable_outcome(&mut cmd, timeout, Some(cancel))
}

fn query_command_cancellable_outcome(
    cmd: &mut Command,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> QueryOutcome {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return QueryOutcome::Cancelled;
    }
    if !cmd.get_envs().any(|(k, _)| k == "PATH") {
        cmd.env("PATH", search_path_for(cmd));
    }
    ide_core::process::prepare_tool(cmd, cancel);
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return QueryOutcome::Cancelled;
    }
    let Ok(mut child) =
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().inspect_err(|error| {
            if cancel.is_some() {
                tracing::warn!(program = ?cmd.get_program(), %error, "cannot query external libraries");
            }
        })
    else {
        return QueryOutcome::Failed;
    };
    // Chunks as they come, `None` at the end of a pipe. A reader stops once the query
    // has returned, closing the pipe on whatever still writes to it.
    let (tx, rx) = mpsc::channel::<(bool, Option<Vec<u8>>)>();
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return QueryOutcome::Failed;
    };
    let pipes: [(bool, Box<dyn Read + Send>); 2] = [(true, Box::new(stdout)), (false, Box::new(stderr))];
    for (is_out, mut pipe) in pipes {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                let chunk = match pipe.read(&mut buf) {
                    Ok(0) => None,
                    Ok(n) => Some(buf[..n].to_vec()),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => None,
                };
                let end = chunk.is_none();
                if tx.send((is_out, chunk)).is_err() || end {
                    return;
                }
            }
        });
    }
    drop(tx);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            let _ = child.kill();
            let _ = child.wait();
            return QueryOutcome::Cancelled;
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                if cancel.is_some() {
                    tracing::warn!(program = ?cmd.get_program(), "external libraries query timed out or could not be polled");
                }
                return QueryOutcome::TimedOut;
            }
        }
    };
    if !status.success() && cancel.is_none() {
        return QueryOutcome::Failed;
    }
    // Up to the deadline, or briefly past it for a program that exited just before:
    // a process it left running (a wrapper's background job) can hold the pipes
    // open, or keep writing to them, after it exits.
    let drain_deadline = Instant::now() + Duration::from_millis(100);
    let until = if status.success() { deadline.max(drain_deadline) } else { drain_deadline };
    let (mut out, mut err, mut open) = (Vec::new(), Vec::new(), 2);
    while open > 0 {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return QueryOutcome::Cancelled;
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match rx.recv_timeout(left.min(Duration::from_millis(20))) {
            Ok((is_out, Some(chunk))) => if is_out { &mut out } else { &mut err }.extend(chunk),
            Ok((_, None)) => open -= 1,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if !status.success() {
        if cancel.is_some() {
            tracing::warn!(program = ?cmd.get_program(), %status, "external libraries query failed");
        }
        return QueryOutcome::Failed;
    }
    let text = if out.trim_ascii().is_empty() { err } else { out };
    QueryOutcome::Ok(decode_tool_output(&text).trim().to_owned())
}

/// Runs a command to completion, reporting every output line (stdout and
/// stderr) through `on_line`. Killed when `cancel` fires. Fails with the last
/// output lines when the exit status is non-zero.
pub(crate) fn stream(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
    env: &[(String, String)],
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<String> {
    let mut cmd = Command::new(program);
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    let path = search_path_for(&cmd);
    cmd.args(args).env("PATH", path).envs(env.iter().map(|(k, v)| (k, v)));
    ide_core::process::prepare_tool(&mut cmd, Some(cancel))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    on_line(format!("$ {} {}", program.display(), args.join(" ")));
    let mut child = cmd.spawn().map_err(|e| IdeError::unavailable(format!("cannot run {}: {e}", program.display())))?;
    let (tx, rx) = mpsc::channel::<String>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(out).split(b'\n').map_while(Result::ok) {
                let _ = tx.send(decode_tool_output(&line).trim_end_matches('\r').to_owned());
            }
        }));
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(err).split(b'\n').map_while(Result::ok) {
                let _ = tx.send(decode_tool_output(&line).trim_end_matches('\r').to_owned());
            }
        }));
    }
    drop(tx);
    let mut collected = String::new();
    let mut tail: std::collections::VecDeque<String> = Default::default();
    let status = loop {
        while let Ok(line) = rx.try_recv() {
            collected.push_str(&line);
            collected.push('\n');
            tail.push_back(line.clone());
            if tail.len() > 8 {
                tail.pop_front();
            }
            on_line(line);
        }
        if cancel.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(IdeError::cancelled());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(e.into()),
        }
    };
    for r in readers {
        let _ = r.join();
    }
    for line in rx.try_iter() {
        collected.push_str(&line);
        collected.push('\n');
        tail.push_back(line.clone());
        if tail.len() > 8 {
            tail.pop_front();
        }
        on_line(line);
    }
    if !status.success() {
        let detail = tail.into_iter().collect::<Vec<_>>().join("\n");
        return Err(IdeError::new(
            ide_core::error::ErrorKind::Io,
            format!("{} exited with {status}\n{detail}", program.display()),
        ));
    }
    Ok(collected)
}

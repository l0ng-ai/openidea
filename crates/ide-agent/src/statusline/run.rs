use ide_core::{CancellationToken, process};
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::time::Instant;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
/// The strip is one line of unknown width; scripts that size their output read this.
pub const COLUMNS: u32 = 80;
pub const MAX_STDOUT_BYTES: usize = 4096;

pub struct RunSpec {
    pub command: String,
    pub cwd: PathBuf,
    pub stdin_json: String,
    pub columns: u32,
    pub timeout: Duration,
    /// Overrides for shell_env_in(cwd). COLUMNS and LINES take precedence.
    pub env: Vec<(OsString, OsString)>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Line(String),
    Failed(Category),
    Cancelled,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Category {
    ExitCode(i32),
    Timeout,
    Empty,
    Spawn,
}

/// Runs through sh -c on Unix and Git Bash (PowerShell if unavailable) on Windows.
pub async fn run(spec: RunSpec, cancel: CancellationToken) -> Outcome {
    let deadline = Instant::now() + spec.timeout;
    let stop = async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Outcome::Cancelled,
            () = tokio::time::sleep_until(deadline) => Outcome::Failed(Category::Timeout),
        }
    };
    tokio::pin!(stop);
    let token = cancel.clone();
    let mut running = tokio::select! {
        biased;
        outcome = &mut stop => return outcome,
        result = tokio::task::spawn_blocking(move || spawn(spec, token, deadline)) => match result {
            Ok(Ok(running)) => running,
            Ok(Err(outcome)) => return outcome,
            Err(_) => return Outcome::Failed(Category::Spawn),
        }
    };
    tokio::select! {
        biased;
        outcome = &mut stop => {
            running.stop_tree();
            let _ = running.child.kill().await;
            outcome
        }
        outcome = communicate(&mut running.child, &running.input) => outcome,
    }
}

struct Running {
    child: Child,
    /// Kept apart from `child.id()`, which is `None` once the shell is reaped while its
    /// background children may still be alive in the group.
    pid: u32,
    input: String,
    #[cfg(windows)]
    job: process::Job,
}

impl Running {
    fn stop_tree(&self) {
        #[cfg(unix)]
        process::kill_tree_of(self.pid);
        #[cfg(windows)]
        if !self.job.terminate() {
            process::kill_tree_of(self.pid);
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // A successful run can leave background children (`sleep 30 &`) behind; a killed
        // group is a no-op once everything in it has exited.
        self.stop_tree();
    }
}

fn spawn(spec: RunSpec, cancel: CancellationToken, deadline: Instant) -> Result<Running, Outcome> {
    let mut cmd = shell(&spec.command);
    cmd.current_dir(&spec.cwd)
        .envs(process::shell_env_in(&spec.cwd))
        .envs(spec.env)
        .env("COLUMNS", spec.columns.to_string())
        .env("LINES", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    process::prepare(cmd.as_std_mut());
    process::own_group(cmd.as_std_mut());
    if cancel.is_cancelled() {
        return Err(Outcome::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(Outcome::Failed(Category::Timeout));
    }
    let child = cmd.spawn().map_err(|_| Outcome::Failed(Category::Spawn))?;
    let pid = child.id().ok_or(Outcome::Failed(Category::Spawn))?;
    #[cfg(windows)]
    let job = {
        let Some(job) = process::Job::for_pid(pid) else {
            process::kill_tree_of(pid);
            return Err(Outcome::Failed(Category::Spawn));
        };
        job
    };
    Ok(Running {
        child,
        pid,
        input: spec.stdin_json,
        #[cfg(windows)]
        job,
    })
}

#[cfg(unix)]
fn shell(command: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.args(["-c", command]);
    cmd
}

#[cfg(windows)]
fn shell(command: &str) -> Command {
    let git = process::host_var_os("PATH").and_then(|path| process::find_executable("git.exe", &path));
    let bash = git
        .iter()
        .filter_map(|p| p.parent()?.parent())
        .map(|dir| dir.join("bin/bash.exe"))
        .chain(
            ["ProgramFiles", "ProgramFiles(x86)"]
                .into_iter()
                .filter_map(process::host_var_os)
                .map(|base| PathBuf::from(base).join("Git/bin/bash.exe")),
        )
        .chain(process::host_var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join("Programs/Git/bin/bash.exe")))
        .find(|p| p.is_file());
    if let Some(bash) = bash {
        let mut cmd = Command::new(bash);
        cmd.args(["-c", command]);
        cmd
    } else {
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        cmd
    }
}

async fn communicate(child: &mut Child, input: &str) -> Outcome {
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut prefix = Vec::with_capacity(MAX_STDOUT_BYTES);
    let status = {
        let write = async move {
            let _ = stdin.write_all(input.as_bytes()).await;
        };
        let read = async {
            (&mut stdout).take(MAX_STDOUT_BYTES as u64).read_to_end(&mut prefix).await?;
            tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await
        };
        tokio::pin!(write, read);
        let mut wrote = false;
        let mut drained = false;
        loop {
            tokio::select! {
                () = &mut write, if !wrote => wrote = true,
                result = &mut read, if !drained => {
                    if result.is_err() {
                        return Outcome::Failed(Category::Spawn);
                    }
                    drained = true;
                }
                result = child.wait() => {
                    // A background process may keep stdout open after the shell exits.
                    if !drained && result.as_ref().is_ok_and(|s| s.success()) {
                        let _ = tokio::time::timeout(Duration::from_millis(100), &mut read).await;
                    }
                    break result;
                }
            }
        }
    };
    match status {
        Ok(status) if status.success() => clean_line(&prefix).map_or(Outcome::Failed(Category::Empty), Outcome::Line),
        Ok(status) => Outcome::Failed(Category::ExitCode(status.code().unwrap_or(-1))),
        Err(_) => Outcome::Failed(Category::Spawn),
    }
}

fn clean_line(bytes: &[u8]) -> Option<String> {
    let first = bytes.split(|&b| b == b'\n').next()?;
    let text = first.utf8_chunks().next()?.valid();
    let mut chars = text.chars();
    let mut line = String::new();
    let mut visible = false;
    while let Some(c) = chars.next() {
        let code = match c {
            '\x1b' => {
                let Some(code) = chars.next() else { break };
                code
            }
            '\u{80}'..='\u{9f}' => (c as u8 - 0x40) as char,
            _ if c.is_control() => continue,
            _ => {
                visible |= !c.is_whitespace();
                line.push(c);
                continue;
            }
        };
        match code {
            '[' => {
                let start = chars.as_str();
                let Some(end) = chars.find(|c| ('@'..='~').contains(c)) else { break };
                let params = &start[..start.len() - chars.as_str().len() - 1];
                if end == 'm' && params.bytes().all(|b| b.is_ascii_digit() || matches!(b, b';' | b':')) {
                    line.push_str("\x1b[");
                    line.push_str(params);
                    line.push('m');
                }
            }
            // OSC, DCS, SOS, PM and APC carry a string through ST (or BEL for OSC).
            ']' | 'P' | 'X' | '^' | '_' => {
                while let Some(c) = chars.next() {
                    if c == '\u{9c}' || (code == ']' && c == '\x07') {
                        break;
                    }
                    if c == '\x1b' && chars.as_str().starts_with('\\') {
                        chars.next();
                        break;
                    }
                }
            }
            ' '..='/' => {
                chars.find(|c| !(' '..='/').contains(c));
            }
            _ => {}
        }
    }
    visible.then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::process::process_alive;
    use std::fs;
    use std::path::Path;
    use tempfile::tempdir;
    use tokio::time::{sleep, timeout};

    /// Starting PowerShell took over 5 s on a busy Windows runner.
    const TREE_TIMEOUT: Duration = Duration::from_secs(60);

    #[test]
    fn only_complete_sgr_and_printable_text_survive() {
        let bytes = b"\x1b[38:2::0:1:2m<b>x</b>\x1b[0m\x1bPdata\x1b\\\x1b(B!\r\nignored";
        assert_eq!(clean_line(bytes).as_deref(), Some("\x1b[38:2::0:1:2m<b>x</b>\x1b[0m!"));
        assert_eq!(clean_line(b"\x1b[32m\x1b[0m"), None);
        assert_eq!(clean_line(b"ok\x1b]8;;unfinished"), Some("ok".into()));
    }

    #[tokio::test]
    async fn already_cancelled_request_never_starts() {
        let dir = tempdir().unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let result = run(spec(dir.path(), "echo started > marker"), cancel).await;
        assert_eq!(result, Outcome::Cancelled);
        assert!(!dir.path().join("marker").exists());
    }

    fn spec(cwd: &Path, command: &str) -> RunSpec {
        RunSpec {
            command: command.into(),
            cwd: cwd.to_owned(),
            stdin_json: r#"{"cwd":"a b","model":{"id":"sonnet"}}"#.into(),
            columns: 123,
            timeout: DEFAULT_TIMEOUT,
            env: vec![("COLUMNS".into(), "9".into()), ("LINES".into(), "8".into()), ("PROBE".into(), "ok".into())],
        }
    }

    async fn execute(spec: RunSpec) -> Outcome {
        timeout(spec.timeout + Duration::from_secs(2), run(spec, CancellationToken::new()))
            .await
            .expect("runner exceeded its deadline")
    }

    #[tokio::test]
    async fn missing_working_directory_fails_to_spawn() {
        let dir = tempdir().unwrap();
        let result = execute(spec(&dir.path().join("missing"), "echo unexpected")).await;
        assert_eq!(result, Outcome::Failed(Category::Spawn));
    }

    #[cfg(unix)]
    fn sleeping_tree(cwd: &Path) -> RunSpec {
        spec(cwd, r#"sleep 30 & echo "$$ $!" > starting; mv starting ready; wait"#)
    }

    #[cfg(windows)]
    fn sleeping_tree(cwd: &Path) -> RunSpec {
        powershell_script(
            cwd,
            r#"
            $child = Start-Process powershell.exe -ArgumentList "-NoProfile -Command Start-Sleep 30" -PassThru
            [IO.File]::WriteAllText((Join-Path $pwd "starting"), "$PID $($child.Id)")
            Move-Item starting ready
            $child.WaitForExit()
        "#,
        )
    }

    async fn assert_tree_stopped(cwd: &Path) {
        let ids = fs::read_to_string(cwd.join("ready")).expect("command did not start its child");
        let pids: Vec<u32> = ids.split_whitespace().map(|id| id.parse().unwrap()).collect();
        assert_eq!(pids.len(), 2);
        timeout(Duration::from_secs(2), async {
            while pids.iter().copied().any(process_alive) {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("processes still running: {pids:?}"));
    }

    /// Runs `sleeping_tree`, calls `stop` once both of its processes are up, and returns the outcome.
    async fn stop_running_tree(cwd: &Path, cancel: CancellationToken, stop: impl AsyncFnOnce()) -> Outcome {
        let mut request = sleeping_tree(cwd);
        request.timeout = TREE_TIMEOUT;
        let running = run(request, cancel);
        tokio::pin!(running);
        tokio::select! {
            outcome = &mut running => panic!("finished before both processes were up: {outcome:?}"),
            () = async {
                while !cwd.join("ready").exists() {
                    sleep(Duration::from_millis(10)).await;
                }
            } => {}
        }
        stop().await;
        timeout(Duration::from_secs(2), running).await.expect("runner did not stop")
    }

    #[tokio::test]
    async fn timeout_stops_the_process_tree() {
        let dir = tempdir().unwrap();
        // Skip to the deadline instead of guessing how long the processes take to start.
        let outcome = stop_running_tree(dir.path(), CancellationToken::new(), async || {
            tokio::time::pause();
            tokio::time::advance(TREE_TIMEOUT).await;
            tokio::time::resume();
        })
        .await;
        assert_eq!(outcome, Outcome::Failed(Category::Timeout));
        assert_tree_stopped(dir.path()).await;
    }

    #[tokio::test]
    async fn timeout_waits_for_the_deadline() {
        let dir = tempdir().unwrap();
        let mut request = spec(dir.path(), "sleep 30");
        request.timeout = Duration::from_millis(300);
        let start = Instant::now();
        assert_eq!(execute(request).await, Outcome::Failed(Category::Timeout));
        assert!(start.elapsed() >= Duration::from_millis(300));
    }

    #[tokio::test]
    async fn cancellation_stops_the_running_process_tree() {
        let dir = tempdir().unwrap();
        let token = CancellationToken::new();
        let outcome = stop_running_tree(dir.path(), token.clone(), async || token.cancel()).await;
        assert_eq!(outcome, Outcome::Cancelled);
        assert_tree_stopped(dir.path()).await;
    }

    #[cfg(unix)]
    mod unix {
        use super::*;

        async fn sh(command: &str) -> Outcome {
            let dir = tempdir().unwrap();
            execute(spec(dir.path(), command)).await
        }

        #[tokio::test]
        async fn success_returns_only_the_first_line() {
            assert_eq!(sh(r#"printf 'first\nsecond\n'"#).await, Outcome::Line("first".into()));
        }

        #[tokio::test]
        async fn nonzero_exit_discards_output() {
            assert_eq!(sh("echo ignored; exit 17").await, Outcome::Failed(Category::ExitCode(17)));
        }

        #[tokio::test]
        async fn command_receives_stdin_and_eof() {
            let dir = tempdir().unwrap();
            let request = spec(dir.path(), "cat");
            let expected = request.stdin_json.clone();
            assert_eq!(execute(request).await, Outcome::Line(expected));
        }

        #[tokio::test]
        async fn drains_stdout_while_stdin_is_blocked() {
            let dir = tempdir().unwrap();
            let mut request = spec(dir.path(), r#"printf 'ok\n%1048576s' x; cat > received"#);
            request.stdin_json = format!(r#""{}""#, "x".repeat(1024 * 1024));
            let expected = request.stdin_json.clone();
            assert_eq!(execute(request).await, Outcome::Line("ok".into()));
            assert_eq!(fs::read_to_string(dir.path().join("received")).unwrap(), expected);
        }

        #[tokio::test]
        async fn dimensions_override_inherited_environment() {
            let result = sh(r#"printf '%s:%s:%s' "$COLUMNS" "$LINES" "$PROBE""#).await;
            assert_eq!(result, Outcome::Line("123:1:ok".into()));
        }

        #[tokio::test]
        async fn drains_megabytes_on_both_streams_but_keeps_only_4096_bytes() {
            let result = sh(r#"printf '%2097152s' x >&2; printf '%2097152s' x | tr ' ' a"#).await;
            assert_eq!(result, Outcome::Line("a".repeat(4096)));
        }

        #[tokio::test]
        async fn byte_limit_preserves_complete_utf8_and_drops_partial_character() {
            let prefix = "é".repeat(2047);
            let result = sh(&format!("printf '%s' '{prefix}€tail'")).await;
            assert_eq!(result, Outcome::Line(prefix));
        }

        #[tokio::test]
        async fn byte_limit_drops_incomplete_control_sequence() {
            let prefix = "x".repeat(4093);
            let result = sh(&format!("printf '%s' '{prefix}\x1b[32mend'")).await;
            assert_eq!(result, Outcome::Line(prefix));
        }

        #[tokio::test]
        async fn inherited_pipe_does_not_delay_success() {
            let result = timeout(Duration::from_secs(2), sh("sleep 30 & printf done")).await;
            assert_eq!(result.expect("waited for inherited pipe"), Outcome::Line("done".into()));
        }

        #[tokio::test]
        async fn background_child_does_not_outlive_a_successful_run() {
            let dir = tempfile::tempdir().unwrap();
            let pidfile = dir.path().join("pid");
            let command = format!("sleep 30 & echo $! > '{}'; printf done", pidfile.display());
            assert_eq!(sh(&command).await, Outcome::Line("done".into()));
            let pid: u32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            while process_alive(pid) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(!process_alive(pid), "background child survived the run");
        }

        #[tokio::test]
        async fn strips_cursor_controls_carriage_return_and_osc_but_keeps_sgr() {
            let output = concat!(
                "\x1b[2K\x1b[G\x1b]0;title\x07a\rb",
                "\x1b]8;;https://example.org\x1b\\\x1b[32mlink\x1b[0m\x1b]8;;\x1b\\",
            );
            assert_eq!(sh(&format!("printf '%s' '{output}'")).await, Outcome::Line("ab\x1b[32mlink\x1b[0m".into()));
        }

        #[tokio::test]
        async fn empty_cleaned_first_line_does_not_fall_back_to_second() {
            assert_eq!(sh("printf '\x1b[2K\x1b[G\\nsecond'").await, Outcome::Failed(Category::Empty));
        }
    }

    #[cfg(windows)]
    fn powershell_script(cwd: &Path, script: &str) -> RunSpec {
        // Single quotes protect PowerShell variables in both possible outer shells.
        let command = format!("powershell.exe -NoProfile -Command '{script}'");
        RunSpec { timeout: TREE_TIMEOUT, ..spec(cwd, &command) }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_first_line_and_exit_status() {
        let dir = tempdir().unwrap();
        let script = |command| RunSpec { timeout: TREE_TIMEOUT, ..spec(dir.path(), command) };
        assert_eq!(execute(script("echo first; echo second")).await, Outcome::Line("first".into()));
        assert_eq!(execute(script("echo ignored; exit 17")).await, Outcome::Failed(Category::ExitCode(17)));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_stdin_and_dimensions() {
        let dir = tempdir().unwrap();
        let request = powershell_script(
            dir.path(),
            r#"
            $inputJson = [Console]::In.ReadToEnd()
            [Console]::WriteLine("$env:COLUMNS/$env:LINES/$env:PROBE/$inputJson")
        "#,
        );
        let expected = format!("123/1/ok/{}", request.stdin_json);
        assert_eq!(execute(request).await, Outcome::Line(expected));
    }
}

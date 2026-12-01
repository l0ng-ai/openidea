//! The Dev Containers CLI: `devcontainer up` and its validated result, and how a folder and
//! configuration are named to the CLI and to the labels it puts on the container.

use ide_core::cli_process::{CarriageReturn, CliTool, Decoding, Poll, Stream, keep_stderr_line};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::Deserialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// Building an image (and its features) can take a while on a first open.
pub const UP_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// The label of a container naming the folder `devcontainer up` was given.
pub const FOLDER_LABEL: &str = "devcontainer.local_folder";
/// The label of a container naming the configuration file it was started from.
pub const CONFIG_LABEL: &str = "devcontainer.config_file";

/// The folder and configuration file the CLI is pointed at. The same values name the container
/// in its labels, which is how the project's container is found again: the folder as opened
/// (not canonicalised) and the configuration as `folder.join(config)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    folder: PathBuf,
    config: Option<PathBuf>,
}

impl Target {
    /// `config` is the configuration file itself; `None` leaves it to the CLI (the default one).
    pub fn new(folder: impl Into<PathBuf>, config: Option<PathBuf>) -> Self {
        Self { folder: folder.into(), config }
    }

    /// `config` relative to `folder`; blank means the default one.
    pub fn relative(folder: &Path, config: &str) -> Self {
        let config = config.trim();
        Self::new(folder, (!config.is_empty()).then(|| folder.join(config)))
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    pub fn config(&self) -> Option<&Path> {
        self.config.as_deref()
    }

    /// `--workspace-folder <folder>` and, with a configuration, `--config <file>`.
    pub fn args(&self) -> Vec<OsString> {
        let mut args = vec![OsString::from("--workspace-folder"), self.folder.clone().into_os_string()];
        if let Some(config) = &self.config {
            args.extend([OsString::from("--config"), config.clone().into_os_string()]);
        }
        args
    }

    /// The value of [`FOLDER_LABEL`] the CLI puts on this folder's container.
    pub fn folder_label(&self) -> String {
        label_value(&self.folder.to_string_lossy())
    }

    /// The value of [`CONFIG_LABEL`], when the configuration is known.
    pub fn config_label(&self) -> Option<String> {
        self.config.as_deref().map(|c| label_value(&c.to_string_lossy()))
    }
}

/// A path as the CLI writes it into a label: on Windows its drive letter is lower case
/// (`c:\work\app`), so a label is compared that way.
pub fn label_value(path: &str) -> String {
    let mut chars = path.chars();
    match (chars.next(), chars.next()) {
        (Some(drive), Some(':')) if drive.is_ascii_alphabetic() => {
            format!("{}{}", drive.to_ascii_lowercase(), &path[1..])
        }
        _ => path.to_owned(),
    }
}

/// The container `devcontainer up` started, as it reported it.
#[derive(Debug, PartialEq, Eq)]
pub struct Up {
    pub container: String,
    /// The user the IDE works as (`remoteUser`).
    pub user: String,
    /// The project folder in the container (`remoteWorkspaceFolder`).
    pub folder: String,
}

/// The JSON line `devcontainer up` ends with.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpResult {
    outcome: String,
    container_id: Option<String>,
    remote_user: Option<String>,
    remote_workspace_folder: Option<String>,
    message: Option<String>,
    description: Option<String>,
}

fn is_container_id(id: &str) -> bool {
    (12..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A user name or `uid[:gid]`, never something `docker exec` could read as an option.
fn is_user(user: &str) -> bool {
    !user.is_empty()
        && !user.starts_with('-')
        && user.len() <= 64
        && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

fn is_container_path(path: &str) -> bool {
    path.starts_with('/') && !path.chars().any(char::is_control)
}

/// Reads the result of `devcontainer up` from its stdout (the last JSON line).
pub fn parse_up(stdout: &str) -> IdeResult<Up> {
    let line = stdout.lines().rev().map(str::trim).find(|l| l.starts_with('{'));
    let result: UpResult = line
        .and_then(|l| serde_json::from_str(l).ok())
        .ok_or_else(|| IdeError::unavailable("devcontainer up did not report a result"))?;
    if result.outcome != "success" {
        let why = [result.message, result.description].into_iter().flatten().collect::<Vec<_>>().join(": ");
        return Err(IdeError::unavailable(format!("devcontainer up failed: {why}")));
    }
    let container = result.container_id.filter(|id| is_container_id(id));
    let user = result.remote_user.filter(|u| is_user(u));
    let folder = result.remote_workspace_folder.filter(|f| is_container_path(f));
    match (container, user, folder) {
        (Some(container), Some(user), Some(folder)) => Ok(Up { container, user, folder }),
        _ => Err(IdeError::unavailable("devcontainer up reported an unexpected container, user or folder")),
    }
}

/// The folders whose `devcontainer up` runs now: one at a time per folder.
static BUSY: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

struct Busy(PathBuf);

impl Busy {
    fn take(folder: &Path) -> IdeResult<Self> {
        let mut busy = BUSY.lock();
        if busy.iter().any(|f| f == folder) {
            return Err(IdeError::unavailable(format!(
                "devcontainer up is already running for {}; wait for it to finish",
                folder.display()
            )));
        }
        busy.push(folder.to_owned());
        Ok(Self(folder.to_owned()))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.lock().retain(|f| *f != self.0);
    }
}

/// `devcontainer up` for `target`, with `extra_args` after the standard ones. Blocks until the
/// CLI exits, `timeout` passes or `cancel` fires (the CLI and what it started are then
/// stopped); its log lines go to `on_line`. A second `up` for the same folder is refused while
/// one runs.
pub fn up(
    cli: &Path,
    docker: &Path,
    target: &Target,
    extra_args: &[&str],
    timeout: Duration,
    on_line: &mut dyn FnMut(&str),
    cancel: &CancellationToken,
) -> IdeResult<Up> {
    const TOOL: CliTool = CliTool::new("devcontainer", Decoding::Utf8Lossy);
    let timed_out = || IdeError::unavailable("devcontainer up did not finish in time");
    let _busy = Busy::take(target.folder())?;
    if timeout.is_zero() {
        return Err(timed_out());
    }
    let mut cmd = Command::new(cli);
    cmd.arg("up").args(target.args()).arg("--docker-path").arg(docker).args(extra_args);
    // Cancelled by `cancel` and, at the deadline, by this function.
    let stop = cancel.child_token();
    let mut lines = TOOL.lines(cmd, &stop, CarriageReturn::Dropped)?;
    let deadline = Instant::now() + timeout;
    let (mut stdout, mut log) = (String::new(), Vec::new());
    loop {
        if Instant::now() >= deadline {
            stop.cancel();
        }
        match lines.poll(&stop, Duration::from_millis(50)) {
            Ok(Poll::Line(Stream::Stdout, line)) => {
                stdout.push_str(&line);
                stdout.push('\n');
            }
            Ok(Poll::Line(Stream::Stderr, line)) => {
                on_line(&line);
                if !line.trim().is_empty() {
                    keep_stderr_line(&mut log, line);
                }
            }
            Ok(Poll::Closed | Poll::Timeout) => {}
            Ok(Poll::Finished) => break,
            Err(e) if cancel.is_cancelled() => return Err(e),
            Err(_) => return Err(timed_out()),
        }
    }
    let success = lines.finish(&stop).map_err(|e| if cancel.is_cancelled() { e } else { timed_out() })?;
    let result = parse_up(&stdout);
    if success {
        return result;
    }
    let error = result.err().unwrap_or_else(|| IdeError::unavailable("devcontainer up exited with an error"));
    Err(match log.join("\n") {
        t if t.is_empty() => error,
        t => IdeError::unavailable(format!("{}\n{t}", error.message)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "3f1c2b9a7d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";

    fn result(fields: &str) -> String {
        format!("[1 ms] Start: Run: docker build\n{{\"outcome\":\"success\",{fields}}}\n")
    }

    #[test]
    fn reads_the_container_from_the_last_json_line() {
        let out =
            result(&format!(r#""containerId":"{ID}","remoteUser":"vscode","remoteWorkspaceFolder":"/workspaces/app""#));
        let up = parse_up(&out).unwrap();
        assert_eq!(up, Up { container: ID.into(), user: "vscode".into(), folder: "/workspaces/app".into() });
    }

    #[test]
    fn a_failure_reports_the_cli_message() {
        let out = r#"{"outcome":"error","message":"Command failed: docker build","description":"An error occurred"}"#;
        let err = parse_up(out).unwrap_err();
        assert!(err.message.contains("Command failed: docker build: An error occurred"), "{}", err.message);
        assert!(parse_up("no json at all").is_err());
    }

    #[test]
    fn unexpected_values_never_reach_docker_exec() {
        for fields in [
            r#""containerId":"--privileged","remoteUser":"vscode","remoteWorkspaceFolder":"/w""#.to_owned(),
            format!(r#""containerId":"{ID}","remoteUser":"-u0","remoteWorkspaceFolder":"/w""#),
            format!(r#""containerId":"{ID}","remoteUser":"a b","remoteWorkspaceFolder":"/w""#),
            format!(r#""containerId":"{ID}","remoteUser":"vscode","remoteWorkspaceFolder":"relative""#),
            format!(r#""containerId":"{ID}","remoteUser":"vscode""#),
        ] {
            assert!(parse_up(&result(&fields)).is_err(), "{fields}");
        }
        assert!(is_user("1000:1000") && is_user("node") && is_user("dev.user"));
    }

    #[test]
    fn the_folder_and_configuration_name_the_cli_arguments_and_the_labels() {
        let target = Target::relative(Path::new("/work/my app"), " .devcontainer/py/devcontainer.json ");
        assert_eq!(
            target.args(),
            ["--workspace-folder", "/work/my app", "--config", "/work/my app/.devcontainer/py/devcontainer.json"]
        );
        assert_eq!(target.folder_label(), "/work/my app");
        assert_eq!(target.config_label().unwrap(), "/work/my app/.devcontainer/py/devcontainer.json");
        let default = Target::relative(Path::new("/work/app"), "");
        assert_eq!(default.args(), ["--workspace-folder", "/work/app"]);
        assert_eq!(default.config_label(), None);
    }

    #[test]
    fn a_windows_drive_letter_is_lower_case_in_a_label() {
        assert_eq!(label_value(r"C:\Users\me\app"), r"c:\Users\me\app");
        assert_eq!(label_value(r"c:\Users\me\app"), r"c:\Users\me\app");
        assert_eq!(label_value("/Users/me/C:/app"), "/Users/me/C:/app");
        assert_eq!(label_value("C"), "C");
        assert_eq!(label_value(""), "");
    }

    #[cfg(unix)]
    fn fake_cli(dir: &Path, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let cli = dir.join("devcontainer");
        std::fs::write(&cli, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        cli
    }

    #[cfg(unix)]
    #[test]
    fn up_runs_for_one_folder_at_a_time_and_stops_the_cli_on_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let started = dir.path().join("started");
        let cli = fake_cli(dir.path(), &format!("touch '{}'\nsleep 30 & wait", started.display()));
        let target = Target::new(dir.path().join("app"), None);
        let cancel = CancellationToken::new();
        let slow = {
            let (cli, target, cancel) = (cli.clone(), target.clone(), cancel.clone());
            std::thread::spawn(move || up(&cli, Path::new("docker"), &target, &[], UP_TIMEOUT, &mut |_| {}, &cancel))
        };
        while !started.exists() {
            std::thread::sleep(Duration::from_millis(10));
        }
        let busy = up(&cli, Path::new("docker"), &target, &[], UP_TIMEOUT, &mut |_| {}, &CancellationToken::new());
        assert!(busy.unwrap_err().message.contains("already running"));
        // Another folder is not held up.
        let other = Target::new(dir.path().join("other"), None);
        let quick_dir = tempfile::tempdir().unwrap();
        let quick = fake_cli(quick_dir.path(), "exit 1");
        assert!(up(&quick, Path::new("docker"), &other, &[], UP_TIMEOUT, &mut |_| {}, &cancel.child_token()).is_err());
        cancel.cancel();
        assert_eq!(slow.join().unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
        // The folder is free again.
        let again = up(&quick, Path::new("docker"), &target, &[], UP_TIMEOUT, &mut |_| {}, &CancellationToken::new());
        assert!(!again.unwrap_err().message.contains("already running"));
    }

    #[cfg(unix)]
    #[test]
    fn up_stops_a_cli_that_outlives_the_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let cli = fake_cli(dir.path(), "sleep 30");
        let target = Target::new(dir.path().join("app"), None);
        let began = Instant::now();
        let err = up(
            &cli,
            Path::new("docker"),
            &target,
            &[],
            Duration::from_millis(200),
            &mut |_| {},
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(err.message.contains("did not finish in time"), "{}", err.message);
        assert!(began.elapsed() < Duration::from_secs(10));
    }
}

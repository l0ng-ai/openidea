//! The Dev Containers CLI: `devcontainer up` and its validated result, and how a folder and
//! configuration are named to the CLI and to the labels it puts on the container.

use ide_core::cli_process::{CarriageReturn, CliTool, Decoding, Poll, Stream, keep_stderr_line};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::Deserialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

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
        // Native separators throughout, as the CLI's `path.resolve` writes the label on Windows.
        Self { folder: folder.into(), config: config.map(|c| c.components().collect()) }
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
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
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

impl Up {
    /// Check both the CLI result and the result received over SSH before building exec arguments.
    pub fn validate(&self) -> IdeResult<()> {
        if is_container_id(&self.container) && is_user(&self.user) && is_container_path(&self.folder) {
            Ok(())
        } else {
            Err(IdeError::unavailable("devcontainer up reported an unexpected container, user or folder"))
        }
    }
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
    let up = Up {
        container: result.container_id.unwrap_or_default(),
        user: result.remote_user.unwrap_or_default(),
        folder: result.remote_workspace_folder.unwrap_or_default(),
    };
    up.validate()?;
    Ok(up)
}

/// The folders whose `devcontainer up` the MCP tools run now.
static BUSY: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Holds `folder` as having an `up` or rebuild of the MCP tools running; released on drop.
#[derive(Debug)]
pub struct Busy(PathBuf);

impl Busy {
    /// Takes `folder`, or refuses when another start of it runs. Only the MCP tools take it:
    /// Reopen in Container does not, as a retry must not be refused for the length of a build.
    pub fn take(folder: &Path) -> IdeResult<Self> {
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
/// stopped); its log lines go to `on_line`.
pub fn up(
    mut cmd: Command,
    docker: &Path,
    target: &Target,
    extra_args: &[&str],
    timeout: Duration,
    on_line: &mut dyn FnMut(&str),
    cancel: &CancellationToken,
) -> IdeResult<Up> {
    const TOOL: CliTool = CliTool::new("devcontainer", Decoding::Utf8Lossy);
    let timed_out = || IdeError::unavailable("devcontainer up did not finish in time");
    if timeout.is_zero() {
        return Err(timed_out());
    }
    cmd.arg("up").args(target.args()).arg("--docker-path").arg(docker).args(extra_args);
    // Cancelled by `cancel` and, at the deadline, by the watch below: also while the CLI has
    // closed its pipes and runs on.
    let stop = cancel.child_token();
    let mut lines = TOOL.lines(cmd, &stop, CarriageReturn::Dropped)?;
    let (finished, deadline) = std::sync::mpsc::channel::<()>();
    let watch = stop.clone();
    std::thread::spawn(move || {
        // Dropping `finished` (the function returned) ends the watch.
        if deadline.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            watch.cancel();
        }
    });
    let _finished = finished;
    let (mut stdout, mut log) = (String::new(), Vec::new());
    loop {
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
    let status = lines.finish(&stop).map_err(|e| if cancel.is_cancelled() { e } else { timed_out() })?;
    let result = parse_up(&stdout);
    if status.success() {
        return result;
    }
    let error = result.err().unwrap_or_else(|| IdeError::unavailable(format!("devcontainer up exited with {status}")));
    Err(match log.join("\n") {
        t if t.is_empty() => error,
        t => IdeError::unavailable(format!("{}\n{t}", error.message)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::time::Instant;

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
        let config: PathBuf = Path::new("/work/my app/.devcontainer/py/devcontainer.json").components().collect();
        let expected: Vec<OsString> =
            vec!["--workspace-folder".into(), "/work/my app".into(), "--config".into(), config.clone().into()];
        assert_eq!(target.args(), expected);
        assert_eq!(target.folder_label(), "/work/my app");
        assert_eq!(target.config_label().unwrap(), config.to_string_lossy());
        let default = Target::relative(Path::new("/work/app"), "");
        assert_eq!(default.args(), ["--workspace-folder", "/work/app"]);
        assert_eq!(default.config_label(), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_configuration_label_has_native_separators() {
        let target = Target::relative(Path::new(r"C:\work\app"), ".devcontainer/py/devcontainer.json");
        assert_eq!(target.config_label().unwrap(), r"c:\work\app\.devcontainer\py\devcontainer.json");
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

    #[test]
    fn a_folder_is_held_by_one_start_at_a_time() {
        let folder = Path::new("/work/held");
        let first = Busy::take(folder).unwrap();
        assert!(Busy::take(folder).unwrap_err().message.contains("already running"));
        let other = Busy::take(Path::new("/work/other")).unwrap();
        drop(first);
        drop(Busy::take(folder).unwrap());
        drop(other);
    }

    #[cfg(unix)]
    #[test]
    fn up_stops_the_cli_on_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let started = dir.path().join("started");
        let cli = fake_cli(dir.path(), &format!("touch '{}'\nsleep 30 & wait", started.display()));
        let target = Target::new(dir.path().join("app"), None);
        let cancel = CancellationToken::new();
        let slow = {
            let (cancel, target) = (cancel.clone(), target.clone());
            std::thread::spawn(move || {
                up(Command::new(&cli), Path::new("docker"), &target, &[], UP_TIMEOUT, &mut |_| {}, &cancel)
            })
        };
        while !started.exists() {
            std::thread::sleep(Duration::from_millis(10));
        }
        cancel.cancel();
        assert_eq!(slow.join().unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[cfg(unix)]
    #[test]
    fn up_stops_a_cli_that_closed_its_pipes_and_runs_on() {
        let dir = tempfile::tempdir().unwrap();
        let cli = fake_cli(dir.path(), "exec 1>&- 2>&-\nsleep 30");
        let target = Target::new(dir.path().join("app"), None);
        let began = Instant::now();
        let err = up(
            Command::new(&cli),
            Path::new("docker"),
            &target,
            &[],
            Duration::from_millis(300),
            &mut |_| {},
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(err.message.contains("did not finish in time"), "{}", err.message);
        assert!(began.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn up_stops_a_cli_that_outlives_the_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let cli = fake_cli(dir.path(), "sleep 30");
        let target = Target::new(dir.path().join("app"), None);
        let began = Instant::now();
        let err = up(
            Command::new(&cli),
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

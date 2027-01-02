//! Dev containers as the backend sees them: the Dev Containers CLI, and which containers a
//! window is open in.

use ide_core::{IdeError, IdeResult};
use ide_remote::devcontainer::Up;
use ide_remote::server_install::{Probe, parse_probe, probe_script};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const PROBE_TIMEOUT: Duration = Duration::from_secs(60);

/// The Dev Containers CLI: the official one, IDE-managed (Settings › Languages & Frameworks › Language Servers)
/// or on `PATH`, or else `devcontainer-rs`, which needs no Node.js.
pub fn cli(data_dir: &Path, downloads: ide_core::settings::ToolDownloadSettings) -> IdeResult<Command> {
    let tools = ide_tools::Tools::new(data_dir).with_downloads(downloads);
    let path = |name| tools.info(name, &[]).ok().and_then(|t| t.path).map(ide_core::IpcPath::into_path_buf);
    choose(path("devcontainer").map(|cli| tools.devcontainer_command(&cli)), || path("devcontainer-rs"))
}

/// `official` is `None` when it is not installed, and an error when its Node.js is missing.
fn choose(official: Option<IdeResult<Command>>, native: impl FnOnce() -> Option<PathBuf>) -> IdeResult<Command> {
    let error = match official {
        Some(Ok(cli)) => return Ok(cli),
        Some(Err(error)) => error,
        None => IdeError::unavailable(
            "The Dev Containers CLI is not installed. Install it in Settings › Languages & Frameworks › Language Servers.",
        ),
    };
    native().map(Command::new).ok_or(error)
}

/// `docker exec [-i] -u <user> <container> sh -c <script> sh <args>…`.
pub fn sh(docker: &Path, up: &Up, script: &str, args: &[&str], input: bool) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(docker);
    ide_core::process::prepare(cmd.as_std_mut());
    cmd.arg("exec");
    if input {
        cmd.arg("-i");
    }
    cmd.args(["-u", &up.user, &up.container, "sh", "-c", script, "sh"])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

pub fn exec_failure(out: &std::process::Output) -> IdeError {
    let text = String::from_utf8_lossy(if out.stderr.is_empty() { &out.stdout } else { &out.stderr });
    let text: String = text.trim().chars().take(400).collect();
    IdeError::unavailable(format!("cannot run a command in the dev container: {text}"))
}

pub async fn probe(docker: &Path, up: &Up, version: &str) -> IdeResult<Probe> {
    let out = tokio::time::timeout(PROBE_TIMEOUT, sh(docker, up, &probe_script(), &[version], false).output())
        .await
        .map_err(|_| IdeError::unavailable("the dev container did not answer in time"))?
        .map_err(|e| IdeError::unavailable(format!("cannot start docker: {e}")))?;
    if !out.status.success() {
        return Err(exec_failure(&out));
    }
    parse_probe(&String::from_utf8_lossy(&out.stdout))
}

/// The arguments of `docker` that start the server in the container: in the project folder, told
/// that the folder is trusted and that the CLI already ran the lifecycle commands.
pub fn server_args(up: &Up, bin: &str, replace: bool) -> Vec<String> {
    let mut args: Vec<String> = ["exec", "-i", "-u", &up.user, "-w", &up.folder].map(str::to_owned).into();
    for var in [
        format!("{}={}", crate::trust::TRUSTED_ROOT_ENV, up.folder),
        format!("{}=1", crate::environment::LIFECYCLE_DONE_ENV),
    ] {
        args.extend(["-e".to_owned(), var]);
    }
    args.extend([up.container.clone(), bin.to_owned(), "--attach".to_owned(), up.folder.clone()]);
    if replace {
        args.push("--replace".to_owned());
    }
    args
}

/// The `forwardPorts` of the configuration of `folder`: on the container itself, or on another host
/// it reaches (a Compose service).
pub fn forward_ports(folder: &Path, config: &str) -> Vec<(Option<String>, u16)> {
    match ide_workspace::devcontainer::load_with_config(folder, config) {
        Ok(Some(c)) => {
            let own = c.forward_ports.into_iter().map(|port| (None, port));
            own.chain(c.forward_host_ports.into_iter().map(|(host, port)| (Some(host), port))).collect()
        }
        Ok(None) => Vec::new(),
        Err(e) => {
            tracing::warn!("forwardPorts: {e}");
            Vec::new()
        }
    }
}

/// The containers a window is attached to (Reopen in Container), by id. A container may be held
/// by more than one window.
#[derive(Default)]
pub struct AttachedContainers(Mutex<Vec<String>>);

impl AttachedContainers {
    /// Marks `id` attached until the returned guard is dropped.
    pub fn hold(self: &Arc<Self>, id: &str) -> AttachedContainer {
        self.0.lock().push(id.to_owned());
        AttachedContainer { set: self.clone(), id: id.to_owned() }
    }

    /// Whether a window is attached to the container `id` (a full id or a prefix of one).
    pub fn contains(&self, id: &str) -> bool {
        !id.is_empty() && self.0.lock().iter().any(|held| held.starts_with(id) || id.starts_with(held.as_str()))
    }
}

/// A window's attachment to a container, released on drop.
pub struct AttachedContainer {
    set: Arc<AttachedContainers>,
    id: String,
}

impl Drop for AttachedContainer {
    fn drop(&mut self) {
        let mut held = self.set.0.lock();
        if let Some(at) = held.iter().position(|id| *id == self.id) {
            held.remove(at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "3f1c2b9a7d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";

    #[test]
    fn the_server_starts_in_the_folder_trusted_and_without_the_lifecycle() {
        let up = Up { container: ID.into(), user: "vscode".into(), folder: "/workspaces/my app".into() };
        let args = server_args(&up, "/home/vscode/.openidea/server/1/ab/openidea-server", false);
        assert_eq!(
            args,
            [
                "exec",
                "-i",
                "-u",
                "vscode",
                "-w",
                "/workspaces/my app",
                "-e",
                "OPENIDEA_TRUSTED_ROOT=/workspaces/my app",
                "-e",
                "OPENIDEA_LIFECYCLE_DONE=1",
                ID,
                "/home/vscode/.openidea/server/1/ab/openidea-server",
                "--attach",
                "/workspaces/my app",
            ]
        );
    }

    #[test]
    fn forwarding_reads_the_selected_configuration() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(".devcontainer.json"), r#"{"forwardPorts":[80]}"#).unwrap();
        let config = ".devcontainer/db/devcontainer.json";
        std::fs::create_dir_all(tmp.path().join(".devcontainer/db")).unwrap();
        std::fs::write(tmp.path().join(config), r#"{"forwardPorts":[3000,"db:5432"]}"#).unwrap();
        assert_eq!(forward_ports(tmp.path(), config), [(None, 3000), (Some("db".into()), 5432)]);
        assert_eq!(forward_ports(tmp.path(), ""), [(None, 80)]);
    }

    #[test]
    fn a_container_stays_attached_until_every_window_released_it() {
        let set = Arc::new(AttachedContainers::default());
        let id = "3f1c2b9a7d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";
        let (first, second) = (set.hold(id), set.hold(id));
        assert!(set.contains(id) && set.contains(&id[..12]));
        assert!(!set.contains("ffffffffffff") && !set.contains(""));
        drop(first);
        assert!(set.contains(id));
        drop(second);
        assert!(!set.contains(id));
    }

    #[test]
    fn the_native_cli_only_stands_in_for_an_official_one_that_cannot_run() {
        let program = |official, native: Option<&str>| {
            choose(official, || native.map(PathBuf::from)).map(|cli| cli.get_program().to_owned())
        };
        let official = || Ok(Command::new("official"));
        let no_node = || Err(IdeError::missing_tool("node-runtime"));
        assert_eq!(program(Some(official()), Some("native")).unwrap(), "official");
        assert_eq!(program(Some(no_node()), Some("native")).unwrap(), "native");
        assert_eq!(program(None, Some("native")).unwrap(), "native");
        assert_eq!(program(Some(no_node()), None).unwrap_err().message, no_node().unwrap_err().message);
        assert!(program(None, None).unwrap_err().message.contains("not installed"));
    }
}

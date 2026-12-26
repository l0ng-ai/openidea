//! Remote ADB over SSH: a local project's adb client talks to the adb server on an SSH host
//! (Settings › Languages & Frameworks › Android › Remote ADB) through a local port tunnel.
//! Device listing, Logcat, install/run and JDWP debugging all use that endpoint; the default
//! empty SSH configuration keeps every command on this machine's adb.

use crate::Host;
use crate::project::Project;
use ide_android::{Adb, AdbEndpoint, AndroidDebugTarget};
use ide_core::error::ErrorKind;
use ide_core::settings::{AndroidSettings, DEFAULT_REMOTE_ADB_HOST, DEFAULT_REMOTE_ADB_PORT};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::{SshManager, Tunnel};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Starts the remote adb daemon (and its server on `ANDROID_ADB_SERVER_PORT`) through the SSH
/// host's login shell. A non-interactive SSH session often lacks the SDK on `PATH`, so fall back
/// to the usual Android SDK folders.
const START_REMOTE_ADB: &str = r#"adb_bin=$(command -v adb 2>/dev/null || true)
if [ -z "$adb_bin" ]; then
  for dir in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk" "/opt/android-sdk" "/usr/lib/android-sdk"; do
    if [ -n "$dir" ] && [ -x "$dir/platform-tools/adb" ]; then adb_bin="$dir/platform-tools/adb"; break; fi
  done
fi
if [ -z "$adb_bin" ]; then
  echo "adb was not found on the remote host: install Android SDK platform-tools or add adb to PATH" >&2
  exit 127
fi
ANDROID_ADB_SERVER_PORT=__PORT__ "$adb_bin" start-server
"#;

/// The remote adb server selected by a project's effective Android settings.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Spec {
    ssh_id: String,
    host: String,
    port: u16,
}

impl Spec {
    fn from_settings(android: &AndroidSettings) -> IdeResult<Option<Self>> {
        let ssh_id = android.remote_adb_ssh_config.trim();
        if ssh_id.is_empty() {
            return Ok(None);
        }
        let host = android.remote_adb_host.trim();
        let host = if host.is_empty() { DEFAULT_REMOTE_ADB_HOST } else { host };
        if host.starts_with('-') || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(IdeError::invalid(format!("'{host}' is not a valid remote adb server address")));
        }
        let port = if android.remote_adb_port == 0 { DEFAULT_REMOTE_ADB_PORT } else { android.remote_adb_port };
        Ok(Some(Self { ssh_id: ssh_id.to_owned(), host: host.to_owned(), port }))
    }
}

fn spec_for(project: &Project) -> IdeResult<Option<Spec>> {
    let settings = project.settings.effective();
    let spec = Spec::from_settings(&settings.languages.android)?;
    if spec.is_some() && (project.light || !project.is_trusted()) {
        return Err(IdeError::new(ErrorKind::PermissionDenied, "Trust this project to use Remote ADB over SSH"));
    }
    Ok(spec)
}

/// Whether changing setting `key` can change a project's remote adb endpoint.
pub fn is_setting_key(key: &str) -> bool {
    ["languages.android.remoteAdbSshConfig", "languages.android.remoteAdbHost", "languages.android.remoteAdbPort"]
        .iter()
        .any(|setting| crate::android_env::affects_setting(key, setting))
}

/// An open tunnel to one project's remote adb server.
struct RemoteTunnel {
    spec: Spec,
    tunnel: Tunnel,
}

/// A JDWP forward on the remote adb server, tunnelled to a local port for the debugger.
struct DebugTunnel {
    tunnel: Tunnel,
    adb: Adb,
    ssh_id: String,
    serial: String,
    app: String,
    remote_port: u16,
}

/// Open remote adb tunnels, shared by the host's commands. Maps are behind `Arc` so project
/// shutdown can close them on the background runtime without borrowing the host.
#[derive(Clone, Default)]
pub struct RemoteAdb {
    tunnels: Arc<tokio::sync::Mutex<HashMap<PathBuf, RemoteTunnel>>>,
    debug: Arc<tokio::sync::Mutex<HashMap<(PathBuf, u16), DebugTunnel>>>,
}

impl RemoteAdb {
    /// The endpoint this project's adb client should use: local, or a tunnel to its configured
    /// SSH host's adb server (starting the remote daemon when needed).
    pub async fn endpoint(&self, host: &Host, project: &Project) -> IdeResult<AdbEndpoint> {
        let Some(spec) = spec_for(project)? else {
            return Ok(AdbEndpoint::local());
        };
        let mut tunnels = self.tunnels.lock().await;
        let reused = tunnels
            .get(&project.root)
            .filter(|state| state.spec == spec && !state.tunnel.is_closed())
            .map(|state| state.tunnel.port());
        if let Some(port) = reused {
            return Ok(AdbEndpoint::tcp("127.0.0.1", port));
        }
        if let Some(old) = tunnels.remove(&project.root) {
            let ssh_id = old.spec.ssh_id.clone();
            old.tunnel.close().await;
            host.ssh.release(&ssh_id);
        }
        let session = host.ssh.session(&spec.ssh_id).await?;
        let tunnel = match Tunnel::open(session.clone(), &spec.host, spec.port).await {
            Ok(tunnel) => tunnel,
            Err(_) => {
                start_remote_adb(&session, &spec).await?;
                Tunnel::open(session, &spec.host, spec.port).await?
            }
        };
        let port = tunnel.port();
        tunnels.insert(project.root.clone(), RemoteTunnel { spec, tunnel });
        Ok(AdbEndpoint::tcp("127.0.0.1", port))
    }

    /// Starts (or finds) the app's JDWP forward on the remote adb server and opens a second
    /// tunnel to it for the debugger. A local endpoint passes straight through.
    #[allow(clippy::too_many_arguments)]
    pub async fn debug_start(
        &self,
        host: &Host,
        project: &Project,
        sdk: Option<&Path>,
        serial: &str,
        app: &str,
        activity: Option<&str>,
        pid: Option<u32>,
        stop_app: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<AndroidDebugTarget> {
        let spec = spec_for(project)?;
        let endpoint = self.endpoint(host, project).await?;
        let adb = Adb::with_sdk(sdk, endpoint)?;
        let target = ide_android::debug_start_on(&adb, serial, app, activity, pid, stop_app, cancel)?;
        let Some(spec) = spec else {
            return Ok(target);
        };
        let session = match host.ssh.session(&spec.ssh_id).await {
            Ok(session) => session,
            Err(e) => {
                let _ = ide_android::debug_stop_on(&adb, serial, app, target.port);
                return Err(e);
            }
        };
        // `Tunnel::listen` (not `open`): the JDWP port accepts one connection, so the preflight
        // probe `open` makes would consume it.
        let tunnel = match Tunnel::listen(session, &spec.host, target.port).await {
            Ok(tunnel) => tunnel,
            Err(e) => {
                let _ = ide_android::debug_stop_on(&adb, serial, app, target.port);
                return Err(e);
            }
        };
        let local_port = tunnel.port();
        let debug = DebugTunnel {
            tunnel,
            adb,
            ssh_id: spec.ssh_id,
            serial: serial.to_owned(),
            app: app.to_owned(),
            remote_port: target.port,
        };
        let replaced = self.debug.lock().await.insert((project.root.clone(), local_port), debug);
        if let Some(old) = replaced {
            old.tunnel.close().await;
            host.ssh.release(&old.ssh_id);
        }
        Ok(AndroidDebugTarget { port: local_port, ..target })
    }

    /// Ends a debug session by the port the debugger was given: removes the remote forward and
    /// force-stops the app when the IDE started it, then closes the JDWP tunnel.
    pub async fn debug_stop(
        &self,
        host: &Host,
        project: Option<&Project>,
        sdk: Option<&Path>,
        serial: &str,
        app: &str,
        port: u16,
    ) -> IdeResult<()> {
        let removed = match project {
            Some(project) => self.debug.lock().await.remove(&(project.root.clone(), port)),
            None => None,
        };
        if let Some(debug) = removed {
            cleanup_debug(debug.adb.clone(), debug.serial.clone(), debug.app.clone(), debug.remote_port).await;
            let ssh_id = debug.ssh_id.clone();
            debug.tunnel.close().await;
            host.ssh.release(&ssh_id);
            return Ok(());
        }
        let endpoint = match project {
            Some(project) => self.endpoint(host, project).await?,
            None => AdbEndpoint::local(),
        };
        let adb = Adb::with_sdk(sdk, endpoint)?;
        ide_android::debug_stop_on(&adb, serial, app, port)
    }

    /// Closes every tunnel and JDWP forward of the project at `root` (last window closed or
    /// remote adb settings changed).
    pub async fn close_project(&self, ssh: &SshManager, root: &Path) {
        self.close(ssh, Some(root)).await;
    }

    /// Closes every remote adb tunnel (host shutdown).
    pub async fn close_all(&self, ssh: &SshManager) {
        self.close(ssh, None).await;
    }

    async fn close(&self, ssh: &SshManager, only: Option<&Path>) {
        let debug: Vec<DebugTunnel> = {
            let mut map = self.debug.lock().await;
            let keys: Vec<(PathBuf, u16)> =
                map.keys().filter(|(root, _)| only.is_none_or(|only| root.as_path() == only)).cloned().collect();
            keys.into_iter().filter_map(|key| map.remove(&key)).collect()
        };
        for entry in &debug {
            cleanup_debug(entry.adb.clone(), entry.serial.clone(), entry.app.clone(), entry.remote_port).await;
        }
        for entry in debug {
            let ssh_id = entry.ssh_id.clone();
            entry.tunnel.close().await;
            ssh.release(&ssh_id);
        }
        let main: Vec<RemoteTunnel> = {
            let mut tunnels = self.tunnels.lock().await;
            let roots: Vec<PathBuf> =
                tunnels.keys().filter(|root| only.is_none_or(|only| root.as_path() == only)).cloned().collect();
            roots.into_iter().filter_map(|root| tunnels.remove(&root)).collect()
        };
        for state in main {
            let ssh_id = state.spec.ssh_id.clone();
            state.tunnel.close().await;
            ssh.release(&ssh_id);
        }
    }
}

async fn cleanup_debug(adb: Adb, serial: String, app: String, remote_port: u16) {
    let _ = tokio::task::spawn_blocking(move || {
        let _ = ide_android::debug_stop_on(&adb, &serial, &app, remote_port);
    })
    .await;
}

async fn start_remote_adb(session: &ide_ssh::Session, spec: &Spec) -> IdeResult<()> {
    let script = START_REMOTE_ADB.replace("__PORT__", &spec.port.to_string());
    let out = session
        .exec(&script, None)
        .await
        .map_err(|e| IdeError::unavailable(format!("could not start adb on {}: {}", session.label(), e.message)))?;
    if out.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let said = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("exit status {}", out.code.map_or_else(|| "signal".to_owned(), |code| code.to_string()))
    };
    Err(IdeError::unavailable(format!("could not start remote adb on {}: {said}", session.label())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn android(ssh: &str) -> AndroidSettings {
        AndroidSettings { remote_adb_ssh_config: ssh.to_owned(), ..AndroidSettings::default() }
    }

    #[test]
    fn an_empty_ssh_configuration_keeps_the_local_adb() {
        assert_eq!(Spec::from_settings(&android("  ")).unwrap(), None);
    }

    #[test]
    fn a_remote_adb_defaults_to_the_ssh_hosts_adb_server() {
        let spec = Spec::from_settings(&android(" devbox ")).unwrap().unwrap();
        assert_eq!(spec, Spec { ssh_id: "devbox".into(), host: "127.0.0.1".into(), port: 5037 });
        let custom =
            AndroidSettings { remote_adb_host: " 10.0.0.4 ".into(), remote_adb_port: 5555, ..android("devbox") };
        let spec = Spec::from_settings(&custom).unwrap().unwrap();
        assert_eq!((spec.host.as_str(), spec.port), ("10.0.0.4", 5555));
        let mut zero_port = android("devbox");
        zero_port.remote_adb_port = 0;
        assert_eq!(Spec::from_settings(&zero_port).unwrap().unwrap().port, 5037);
    }

    #[test]
    fn an_invalid_remote_adb_address_is_rejected() {
        let mut settings = android("devbox");
        settings.remote_adb_host = "-oProxyCommand=bad".into();
        assert!(Spec::from_settings(&settings).is_err());
        settings.remote_adb_host = "host name".into();
        assert!(Spec::from_settings(&settings).is_err());
    }

    #[test]
    fn changing_any_remote_adb_setting_invalidates_tunnels() {
        for key in [
            "languages",
            "languages.android",
            "languages.android.remoteAdbSshConfig",
            "languages.android.remoteAdbHost",
            "languages.android.remoteAdbPort",
        ] {
            assert!(is_setting_key(key), "{key}");
        }
        assert!(!is_setting_key("languages.android.sdk"));
        assert!(!is_setting_key("languages.java"));
    }
}

//! Remote ADB over SSH: a local project's adb clients talk to adb servers on SSH hosts
//! (Settings - Languages & Frameworks - Android - ADB sources) through local port tunnels.
//! This computer's adb server is always enabled; remote sources can be enabled or disabled
//! and contribute their devices to the same chooser. Device listing, Logcat, install/run and
//! JDWP debugging all use the source of the selected device.

use crate::Host;
use crate::project::Project;
use ide_android::{Adb, AdbEndpoint, AndroidDebugTarget};
use ide_core::error::ErrorKind;
use ide_core::settings::{AndroidSettings, RemoteAdbSource};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::{SshManager, Tunnel};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

/// Device source key of this computer's adb server (always enabled).
pub const LOCAL_SOURCE: &str = "local";
/// Prefix of a configured remote adb source's device key (`remote:<id>`).
const REMOTE_PREFIX: &str = "remote:";
/// How long a debug run waits for its debugger before giving the run up.
const LAUNCH_GATE_TIMEOUT: Duration = Duration::from_secs(90);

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

/// The remote adb server selected by one source of a project's effective Android settings.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Spec {
    ssh_id: String,
    host: String,
    port: u16,
}

impl Spec {
    fn from_source(source: &RemoteAdbSource) -> IdeResult<Option<Self>> {
        let ssh_id = source.ssh_config.trim();
        if ssh_id.is_empty() {
            return Ok(None);
        }
        let host = source.server_host();
        if host.starts_with('-') || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(IdeError::invalid(format!("'{host}' is not a valid remote adb server address")));
        }
        Ok(Some(Self { ssh_id: ssh_id.to_owned(), host: host.to_owned(), port: source.server_port() }))
    }
}

/// Source keys (`local`, `remote:<id>`) of every enabled remote adb source of `project`.
pub fn remote_source_keys(project: &Project) -> Vec<String> {
    let settings = project.settings.effective();
    settings
        .languages
        .android
        .remote_adb_sources
        .iter()
        .enumerate()
        .filter(|(_, source)| source.enabled && !source.ssh_config.trim().is_empty())
        .map(|(index, source)| format!("{REMOTE_PREFIX}{}", source.effective_id(index)))
        .collect()
}

fn spec_for_source(project: &Project, source: &str) -> IdeResult<Option<Spec>> {
    if source.is_empty() || source == LOCAL_SOURCE {
        return Ok(None);
    }
    let Some(id) = source.strip_prefix(REMOTE_PREFIX) else {
        return Err(IdeError::invalid(format!("Unknown adb source '{source}'")));
    };
    if project.light || !project.is_trusted() {
        return Err(IdeError::new(ErrorKind::PermissionDenied, "Trust this project to use ADB over SSH"));
    }
    let settings = project.settings.effective();
    let android: &AndroidSettings = &settings.languages.android;
    let Some((_, configured)) =
        android.remote_adb_sources.iter().enumerate().find(|(index, candidate)| candidate.effective_id(*index) == id)
    else {
        return Err(IdeError::invalid(format!("adb source '{id}' is not configured")));
    };
    if !configured.enabled {
        return Err(IdeError::invalid(format!("adb source '{id}' is disabled: enable it in Settings > Android")));
    }
    let Some(spec) = Spec::from_source(configured)? else {
        return Err(IdeError::invalid(format!("adb source '{id}' has no SSH configuration")));
    };
    Ok(Some(spec))
}

/// Whether changing setting `key` can change the project's adb sources or tunnels.
pub fn is_setting_key(key: &str) -> bool {
    crate::android_env::affects_setting(key, "languages.android.remoteAdbSources")
}

/// An open tunnel to one source's remote adb server.
struct RemoteTunnel {
    spec: Spec,
    tunnel: Tunnel,
}

/// A JDWP forward on a remote adb server, tunnelled to a local port for the debugger.
struct DebugTunnel {
    tunnel: Option<Tunnel>,
    adb: Adb,
    ssh_id: Option<String>,
    serial: String,
    app: String,
    remote_port: u16,
}

/// A deferred debug launch that has handed out its local port, waiting for the debug adapter
/// to connect before it starts the app and opens the JDWP forward.
struct PendingDebug {
    cancel: CancellationToken,
    done: watch::Receiver<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct LaunchKey {
    root: PathBuf,
    source: String,
    serial: String,
    app: String,
}

struct GateState {
    released: bool,
    aborted: Option<String>,
}

struct LaunchGateInner {
    state: StdMutex<GateState>,
    cv: Condvar,
}

/// A debug run's wait for its debugger to become ready before `am start -D`.
pub struct AndroidLaunchGate {
    key: LaunchKey,
    inner: Arc<LaunchGateInner>,
    gates: Arc<StdMutex<HashMap<LaunchKey, Vec<Arc<LaunchGateInner>>>>>,
}

impl AndroidLaunchGate {
    /// Waits until the debugger released the gate; fails when the debugger aborts it, the run
    /// is cancelled, or it does not become ready in time.
    pub fn wait(self, cancel: &CancellationToken) -> IdeResult<()> {
        let deadline = Instant::now() + LAUNCH_GATE_TIMEOUT;
        let mut state = self.inner.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            if state.released {
                return Ok(());
            }
            if let Some(message) = state.aborted.clone() {
                return Err(IdeError::unavailable(message));
            }
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(IdeError::unavailable(format!(
                    "The debugger did not start within {} seconds",
                    LAUNCH_GATE_TIMEOUT.as_secs()
                )));
            }
            let step = (deadline - now).min(Duration::from_millis(100));
            let (guard, _) = self.inner.cv.wait_timeout(state, step).unwrap_or_else(std::sync::PoisonError::into_inner);
            state = guard;
        }
    }
}

impl Drop for AndroidLaunchGate {
    fn drop(&mut self) {
        let mut gates = self.gates.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(list) = gates.get_mut(&self.key) {
            list.retain(|inner| !Arc::ptr_eq(inner, &self.inner));
            if list.is_empty() {
                gates.remove(&self.key);
            }
        }
    }
}

/// Open remote adb tunnels and debug forwards, shared by the host's commands. Maps are behind
/// `Arc` so project shutdown can close them on the background runtime without borrowing the host.
#[derive(Clone, Default)]
pub struct RemoteAdb {
    tunnels: Arc<tokio::sync::Mutex<HashMap<(PathBuf, String), RemoteTunnel>>>,
    debug: Arc<tokio::sync::Mutex<HashMap<(PathBuf, u16), DebugTunnel>>>,
    pending: Arc<tokio::sync::Mutex<HashMap<(PathBuf, u16), PendingDebug>>>,
    gates: Arc<StdMutex<HashMap<LaunchKey, Vec<Arc<LaunchGateInner>>>>>,
}

impl RemoteAdb {
    /// The endpoint of `source`: local, or a tunnel to that configured SSH source's adb server
    /// (starting the remote daemon when needed).
    pub async fn endpoint_for_source(&self, host: &Host, project: &Project, source: &str) -> IdeResult<AdbEndpoint> {
        let Some(spec) = spec_for_source(project, source)? else {
            return Ok(AdbEndpoint::local());
        };
        let key = (project.root.clone(), source.to_owned());
        let mut tunnels = self.tunnels.lock().await;
        let reused = tunnels
            .get(&key)
            .filter(|state| state.spec == spec && !state.tunnel.is_closed())
            .map(|state| state.tunnel.port());
        if let Some(port) = reused {
            return Ok(AdbEndpoint::tcp("127.0.0.1", port));
        }
        if let Some(old) = tunnels.remove(&key) {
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
        tunnels.insert(key, RemoteTunnel { spec, tunnel });
        Ok(AdbEndpoint::tcp("127.0.0.1", port))
    }

    fn gate_key(root: &Path, source: &str, serial: &str, app: &str) -> LaunchKey {
        LaunchKey {
            root: root.to_path_buf(),
            source: source.to_owned(),
            serial: serial.to_owned(),
            app: app.to_owned(),
        }
    }

    /// Registers a debug run's launch gate before its `Launching on ...` line is printed.
    pub fn begin_android_launch(&self, root: &Path, source: &str, serial: &str, app: &str) -> AndroidLaunchGate {
        let key = Self::gate_key(root, source, serial, app);
        let inner = Arc::new(LaunchGateInner {
            state: StdMutex::new(GateState { released: false, aborted: None }),
            cv: Condvar::new(),
        });
        self.gates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(key.clone())
            .or_default()
            .push(inner.clone());
        AndroidLaunchGate { key, inner, gates: self.gates.clone() }
    }

    fn has_android_launch(&self, key: &LaunchKey) -> bool {
        self.gates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .is_some_and(|list| !list.is_empty())
    }

    fn release_android_launch(&self, key: &LaunchKey) {
        let gates = self.gates.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(list) = gates.get(key) {
            for inner in list {
                let mut state = inner.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                state.released = true;
                inner.cv.notify_all();
            }
        }
    }

    fn abort_android_launch(&self, key: &LaunchKey, message: &str) {
        let gates = self.gates.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(list) = gates.get(key) {
            for inner in list {
                let mut state = inner.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if !state.released {
                    state.aborted = Some(message.to_owned());
                }
                inner.cv.notify_all();
            }
        }
    }

    /// Starts (or finds) the app's JDWP forward and opens a tunnel for the debugger.
    ///
    /// A debug run (a registered launch gate) or a start-with-activity is deferred: this returns
    /// a local placeholder port at once, and the app is only started after the debug adapter
    /// connects. That keeps `am start -D` from hitting Android's 10 s content provider timeout
    /// while a cold debug adapter starts. Everything else attaches synchronously as before.
    #[allow(clippy::too_many_arguments)]
    pub async fn debug_start(
        &self,
        host: &Host,
        project: &Project,
        sdk: Option<&Path>,
        source: &str,
        serial: &str,
        app: &str,
        activity: Option<&str>,
        pid: Option<u32>,
        stop_app: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<AndroidDebugTarget> {
        let root = project.root.clone();
        let key = Self::gate_key(&root, source, serial, app);
        let result = self
            .debug_start_inner(host, project, sdk, source, serial, app, activity, pid, stop_app, cancel, &root, &key)
            .await;
        if let Err(error) = &result {
            self.abort_android_launch(&key, &format!("Could not start Android debugging: {}", error.message));
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn debug_start_inner(
        &self,
        host: &Host,
        project: &Project,
        sdk: Option<&Path>,
        source: &str,
        serial: &str,
        app: &str,
        activity: Option<&str>,
        pid: Option<u32>,
        stop_app: bool,
        cancel: &CancellationToken,
        root: &Path,
        key: &LaunchKey,
    ) -> IdeResult<AndroidDebugTarget> {
        let spec = spec_for_source(project, source)?;
        let endpoint = self.endpoint_for_source(host, project, source).await?;
        let adb = Adb::with_sdk(sdk, endpoint)?;
        let deferred = activity.is_some() || self.has_android_launch(key);
        if deferred {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
            let hold_port = listener.local_addr()?.port();
            let child = CancellationToken::new();
            let (done_tx, done_rx) = watch::channel(false);
            self.pending
                .lock()
                .await
                .insert((root.to_path_buf(), hold_port), PendingDebug { cancel: child.clone(), done: done_rx });
            let remote = self.clone();
            let cleanup_remote = self.clone();
            let ssh = host.ssh.clone();
            let task_root = root.to_path_buf();
            let cleanup_root = root.to_path_buf();
            let task_key = key.clone();
            let task_source = source.to_owned();
            let task_serial = serial.to_owned();
            let task_app = app.to_owned();
            let task_activity = activity.map(str::to_owned);
            host.runtime.spawn(async move {
                run_deferred_debug(
                    remote,
                    ssh,
                    task_root,
                    task_key,
                    task_source,
                    spec,
                    adb,
                    listener,
                    hold_port,
                    task_serial,
                    task_app,
                    task_activity,
                    pid,
                    stop_app,
                    child,
                )
                .await;
                cleanup_remote.pending.lock().await.remove(&(cleanup_root, hold_port));
                let _ = done_tx.send(true);
            });
            return Ok(AndroidDebugTarget { pid: 0, port: hold_port, launched: stop_app });
        }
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
            tunnel: Some(tunnel),
            adb,
            ssh_id: Some(spec.ssh_id),
            serial: serial.to_owned(),
            app: app.to_owned(),
            remote_port: target.port,
        };
        let replaced = self.debug.lock().await.insert((root.to_path_buf(), local_port), debug);
        if let Some(old) = replaced {
            close_debug_tunnel(host, old).await;
        }
        Ok(AndroidDebugTarget { port: local_port, ..target })
    }

    /// Ends a debug session by the port the debugger was given: removes the remote forward and
    /// force-stops the app when the IDE started it, then closes the JDWP tunnel. A pending
    /// deferred launch is cancelled (and its debug run gate aborted) instead.
    #[allow(clippy::too_many_arguments)]
    pub async fn debug_stop(
        &self,
        host: &Host,
        project: Option<&Project>,
        sdk: Option<&Path>,
        source: &str,
        serial: &str,
        app: &str,
        port: u16,
    ) -> IdeResult<()> {
        let root = project.map(|project| project.root.clone()).unwrap_or_default();
        let pending = if project.is_some() { self.pending.lock().await.remove(&(root.clone(), port)) } else { None };
        let had_pending = pending.is_some();
        if let Some(pending) = pending {
            pending.cancel.cancel();
            let mut done = pending.done;
            let _ = tokio::time::timeout(Duration::from_secs(5), done.wait_for(|v| *v)).await;
            self.abort_android_launch(&Self::gate_key(&root, source, serial, app), "Debugging was cancelled");
        }
        let removed = if project.is_some() { self.debug.lock().await.remove(&(root.clone(), port)) } else { None };
        if let Some(debug) = removed {
            cleanup_debug(debug.adb.clone(), debug.serial.clone(), debug.app.clone(), debug.remote_port).await;
            let ssh_id = debug.ssh_id.clone();
            if let Some(tunnel) = debug.tunnel {
                tunnel.close().await;
            }
            if let Some(ssh_id) = ssh_id {
                host.ssh.release(&ssh_id);
            }
            return Ok(());
        }
        if had_pending {
            return Ok(());
        }
        let endpoint = match project {
            Some(project) => self.endpoint_for_source(host, project, source).await?,
            None => AdbEndpoint::local(),
        };
        let adb = Adb::with_sdk(sdk, endpoint)?;
        ide_android::debug_stop_on(&adb, serial, app, port)
    }

    /// Closes every tunnel and JDWP forward of the project at `root` (last window closed or
    /// adb source settings changed).
    pub async fn close_project(&self, ssh: &SshManager, root: &Path) {
        self.close(ssh, Some(root)).await;
    }

    /// Closes every remote adb tunnel (host shutdown).
    pub async fn close_all(&self, ssh: &SshManager) {
        self.close(ssh, None).await;
    }

    async fn close(&self, ssh: &SshManager, only: Option<&Path>) {
        {
            let mut gates = self.gates.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let keys: Vec<LaunchKey> =
                gates.keys().filter(|key| only.is_none_or(|only| key.root.as_path() == only)).cloned().collect();
            for key in keys {
                if let Some(list) = gates.get(&key) {
                    for inner in list {
                        let mut state = inner.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                        if !state.released {
                            state.aborted = Some("Debugging was cancelled".to_owned());
                        }
                        inner.cv.notify_all();
                    }
                }
            }
        }
        let pending: Vec<(PathBuf, u16, PendingDebug)> = {
            let mut map = self.pending.lock().await;
            let keys: Vec<(PathBuf, u16)> =
                map.keys().filter(|(root, _)| only.is_none_or(|only| root.as_path() == only)).cloned().collect();
            keys.into_iter()
                .filter_map(|(root, port)| map.remove(&(root.clone(), port)).map(|p| (root, port, p)))
                .collect()
        };
        for (_, _, pending) in &pending {
            pending.cancel.cancel();
        }
        for (_, _, pending) in pending {
            let mut done = pending.done;
            let _ = tokio::time::timeout(Duration::from_secs(5), done.wait_for(|v| *v)).await;
        }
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
            if let Some(tunnel) = entry.tunnel {
                tunnel.close().await;
            }
            if let Some(ssh_id) = entry.ssh_id {
                ssh.release(&ssh_id);
            }
        }
        let main: Vec<RemoteTunnel> = {
            let mut tunnels = self.tunnels.lock().await;
            let keys: Vec<(PathBuf, String)> =
                tunnels.keys().filter(|(root, _)| only.is_none_or(|only| root.as_path() == only)).cloned().collect();
            keys.into_iter().filter_map(|key| tunnels.remove(&key)).collect()
        };
        for state in main {
            let ssh_id = state.spec.ssh_id.clone();
            state.tunnel.close().await;
            ssh.release(&ssh_id);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_deferred_debug(
    remote: RemoteAdb,
    ssh: Arc<SshManager>,
    root: PathBuf,
    key: LaunchKey,
    _source: String,
    spec: Option<Spec>,
    adb: Adb,
    listener: TcpListener,
    hold_port: u16,
    serial: String,
    app: String,
    activity: Option<String>,
    pid: Option<u32>,
    stop_app: bool,
    cancel: CancellationToken,
) {
    let mut target_port: Option<u16> = None;
    let mut pending_tunnel: Option<(Tunnel, String)> = None;
    let result: IdeResult<()> = async {
        let (mut adapter, _) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(IdeError::cancelled()),
            accepted = listener.accept() => accepted.map_err(|e| IdeError::unavailable(format!("Could not accept the debugger: {e}")))?,
        };
        let _ = adapter.set_nodelay(true);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // The adapter is connected to the placeholder and waiting for the target's handshake:
        // only now let a debug run execute `am start -D`.
        remote.release_android_launch(&key);
        let adb2 = adb.clone();
        let serial2 = serial.clone();
        let app2 = app.clone();
        let activity2 = activity.clone();
        let cancel2 = cancel.clone();
        let target = tokio::task::spawn_blocking(move || {
            ide_android::debug_start_on(&adb2, &serial2, &app2, activity2.as_deref(), pid, stop_app, &cancel2)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        target_port = Some(target.port);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let (upstream_addr, ssh_id) = match &spec {
            Some(spec) => {
                let session = ssh.session(&spec.ssh_id).await?;
                // `Tunnel::listen` (not `open`): the JDWP port accepts one connection, so the
                // preflight probe `open` makes would consume it.
                let tunnel = Tunnel::listen(session, &spec.host, target.port).await?;
                let addr = format!("127.0.0.1:{}", tunnel.port());
                pending_tunnel = Some((tunnel, spec.ssh_id.clone()));
                (addr, Some(spec.ssh_id.clone()))
            }
            None => (format!("127.0.0.1:{}", target.port), None),
        };
        let mut upstream = match TcpStream::connect(&upstream_addr).await {
            Ok(stream) => stream,
            Err(e) => {
                return Err(IdeError::unavailable(format!("Could not reach the JDWP forward: {e}")));
            }
        };
        let _ = upstream.set_nodelay(true);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let tunnel = pending_tunnel.take().map(|(tunnel, _)| tunnel);
        remote.debug.lock().await.insert(
            (root.clone(), hold_port),
            DebugTunnel {
                tunnel,
                adb: adb.clone(),
                ssh_id,
                serial: serial.clone(),
                app: app.clone(),
                remote_port: target.port,
            },
        );
        target_port = None;
        tokio::select! {
            _ = tokio::io::copy_bidirectional(&mut adapter, &mut upstream) => {}
            _ = cancel.cancelled() => {}
        }
        Ok(())
    }
    .await;
    if let Err(error) = result {
        if !matches!(error.kind, ErrorKind::Cancelled) {
            tracing::warn!("Android debug target for {} on {} failed: {}", app, serial, error.message);
        }
        remote.abort_android_launch(&key, &format!("Could not start Android debugging: {}", error.message));
        if let Some((tunnel, ssh_id)) = pending_tunnel.take() {
            tunnel.close().await;
            ssh.release(&ssh_id);
        }
        if let Some(port) = target_port {
            let adb_clean = adb.clone();
            let serial_clean = serial.clone();
            let app_clean = app.clone();
            let _ = tokio::task::spawn_blocking(move || {
                ide_android::debug_stop_on(&adb_clean, &serial_clean, &app_clean, port);
            })
            .await;
        }
    }
}

async fn close_debug_tunnel(host: &Host, debug: DebugTunnel) {
    cleanup_debug(debug.adb.clone(), debug.serial.clone(), debug.app.clone(), debug.remote_port).await;
    if let Some(tunnel) = debug.tunnel {
        tunnel.close().await;
    }
    if let Some(ssh_id) = debug.ssh_id {
        host.ssh.release(&ssh_id);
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

    fn source(ssh: &str) -> RemoteAdbSource {
        RemoteAdbSource { ssh_config: ssh.to_owned(), ..RemoteAdbSource::default() }
    }

    #[test]
    fn an_empty_ssh_configuration_keeps_the_local_adb() {
        assert_eq!(Spec::from_source(&source("  ")).unwrap(), None);
    }

    #[test]
    fn a_remote_adb_defaults_to_the_ssh_hosts_adb_server() {
        let spec = Spec::from_source(&source(" devbox ")).unwrap().unwrap();
        assert_eq!(spec, Spec { ssh_id: "devbox".into(), host: "127.0.0.1".into(), port: 5037 });
        let custom = RemoteAdbSource {
            ssh_config: "devbox".into(),
            host: " 10.0.0.4 ".into(),
            port: 5555,
            ..RemoteAdbSource::default()
        };
        let spec = Spec::from_source(&custom).unwrap().unwrap();
        assert_eq!((spec.host.as_str(), spec.port), ("10.0.0.4", 5555));
        let mut zero_port = source("devbox");
        zero_port.port = 0;
        assert_eq!(Spec::from_source(&zero_port).unwrap().unwrap().port, 5037);
    }

    #[test]
    fn an_invalid_remote_adb_address_is_rejected() {
        let mut src = source("devbox");
        src.host = "-oProxyCommand=bad".into();
        assert!(Spec::from_source(&src).is_err());
        src.host = "host name".into();
        assert!(Spec::from_source(&src).is_err());
    }

    #[test]
    fn a_debug_run_gate_releases_and_aborts() {
        let remote = RemoteAdb::default();
        let key = RemoteAdb::gate_key(Path::new("/p"), LOCAL_SOURCE, "S", "app");
        let gate = remote.begin_android_launch(Path::new("/p"), LOCAL_SOURCE, "S", "app");
        assert!(remote.has_android_launch(&key));
        remote.release_android_launch(&key);
        assert!(gate.wait(&CancellationToken::new()).is_ok());
        let gate = remote.begin_android_launch(Path::new("/p"), LOCAL_SOURCE, "S", "app");
        remote.abort_android_launch(&key, "stopped");
        let error = gate.wait(&CancellationToken::new()).unwrap_err();
        assert_eq!(error.message, "stopped");
    }

    #[test]
    fn changing_any_remote_adb_setting_invalidates_tunnels() {
        for key in [
            "languages",
            "languages.android",
            "languages.android.remoteAdbSources",
            "languages.android.remoteAdbSources.0.host",
            "languages.android.remoteAdbSources.0.port",
        ] {
            assert!(is_setting_key(key), "{key}");
        }
        assert!(!is_setting_key("languages.android.sdk"));
        assert!(!is_setting_key("languages.java"));
    }
}

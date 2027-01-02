//! Remote development (client side): a window whose project lives on another
//! machine. The backend there is `openidea-server`, started over SSH; the
//! frontend's remote-capable commands go through [`remote_invoke`] instead of
//! running locally.

use crate::events::TauriSink;
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{EventSink, IdeError, IdeResult};
use ide_host::catalogue::TrustClass;
use ide_host::git_logins::{
    GIT_IDENTITY, GIT_LOGIN_DROPPED, GIT_LOGIN_REQUEST, LoginReply, LoginRequest, Logins, Turns,
};
use ide_host::rpc::{ChannelMessage, EventMessage, Invoke, RemoteIdlePolicy, ServerInfo};
use ide_jsonrpc::{Handler, Peer};
pub(crate) use ide_remote::server_install::{PROBE_MARK, SERVER_BIN, SERVER_DIR, platform};
use ide_ssh::folders::Folders;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Window};

/// Browse before connecting, using the desktop's SSH configuration even in a remote window.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_bootstrap_list(
    state: State<'_, AppState>,
    ssh: String,
    path: String,
) -> IdeResult<Vec<ide_ssh::RemoteEntry>> {
    state.remote.list(&ide_ssh::FsConnection::Sftp { ssh }, &path).await
}

/// The folders in `path`, to complete the project directory while it is typed. `None` without an
/// open connection to `target`: typing never connects, dials or asks for a password.
/// A dev container's project folder is on this machine. Cancel with `cancel_request(request)`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_bootstrap_folders(
    state: State<'_, AppState>,
    target: RemoteTarget,
    path: String,
    request: ide_core::RequestId,
) -> IdeResult<Option<Folders>> {
    let cancel = state.begin_request(request);
    let typed = &state.typed_folders;
    let listed = match target {
        RemoteTarget::Ssh { config } => typed.list(state.ssh.clone(), &config, &path, &cancel).await,
        RemoteTarget::Iroh { host } => {
            let (iroh, stop, id) = (state.iroh.clone(), cancel.clone(), host.clone());
            let work = async move {
                tokio::select! {
                    () = stop.cancelled() => Err(IdeError::cancelled()),
                    listed = iroh.list_open(&id, &path) => Ok(listed?.map(|entries| {
                        Folders::new(entries.into_iter().filter(|e| e.is_dir).map(|e| e.name), true)
                    })),
                }
            };
            typed
                .in_turn(&host, &cancel, |_turn| async move {
                    let _turn = _turn;
                    work.await
                })
                .await
        }
        // `wsl.exe` would start a distribution that isn't running. An SSH dev container is only
        // opened from its project.
        RemoteTarget::Wsl { .. } | RemoteTarget::SshDevContainer { .. } => Ok(None),
        RemoteTarget::DevContainer { .. } => {
            let stop = cancel.clone();
            let work = |turn| async move {
                let listed = tokio::task::spawn_blocking(move || {
                    let _turn = turn;
                    local_folders(&path, &stop)
                });
                // A dead network folder may never answer: its thread keeps the turn until it does.
                let listed = tokio::time::timeout(Duration::from_secs(30), listed).await;
                let listed = listed.map_err(|_| {
                    IdeError::new(ide_core::error::ErrorKind::TimedOut, "The folder did not answer in time")
                })?;
                listed.map_err(|e| IdeError::internal(e.to_string()))?.map(Some)
            };
            typed.in_turn("", &cancel, work).await
        }
    };
    state.end_request(request);
    listed
}

/// The folders in `path` on this machine. A file that goes away meanwhile is no failure.
fn local_folders(path: &str, cancel: &ide_core::CancellationToken) -> IdeResult<Folders> {
    let (mut names, mut complete) = (Vec::new(), true);
    for entry in std::fs::read_dir(path)? {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Ok(entry) = entry else {
            complete = false;
            continue;
        };
        let is_dir = match entry.file_type() {
            Ok(kind) if kind.is_symlink() => std::fs::metadata(entry.path()).is_ok_and(|target| target.is_dir()),
            kind => kind.is_ok_and(|kind| kind.is_dir()),
        };
        if is_dir && let Ok(name) = entry.file_name().into_string() {
            names.push(name);
        }
    }
    Ok(Folders::new(names, complete))
}

/// Where a remote project lives and how the server there is reached.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteTarget {
    /// The host of SSH configuration `config`.
    Ssh { config: String },
    /// A WSL distribution on this machine.
    Wsl { distro: String },
    /// The dev container of local folder `folder`, built and started with the Dev Containers CLI;
    /// `config` is its `devcontainer.json`, relative to the folder (empty = the default one).
    DevContainer { folder: String, config: String },
    /// A dev container built from `folder` on SSH configuration `ssh`. Its in-container
    /// workspace path is learned from the Dev Containers CLI, just like a local one.
    SshDevContainer { ssh: String, folder: String, config: String },
    /// A paired remote `openidea-server` host reachable over iroh P2P (`host`: its EndpointId).
    Iroh { host: String },
}

/// Where the server is installed on the remote host (per version).
fn install_dir(version: &str) -> String {
    format!("~/{SERVER_DIR}/{version}")
}

/// The window name a desktop window's connection uses on the server, under its client name
/// (see [`desktop_id`]).
pub(crate) const SERVER_WINDOW: &str = "main";

/// This desktop among the clients of a host's `openidea-server`: each window names itself
/// `<desktop id>.<window>` there, so a window's reconnect replaces its own connection only.
fn desktop_id(state: &AppState) -> String {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| {
        let file = state.host.config_dir.join("remote-client-id");
        if let Ok(id) = std::fs::read_to_string(&file)
            && !id.trim().is_empty()
        {
            return id.trim().to_owned();
        }
        use std::hash::{BuildHasher, Hasher};
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos(),
        );
        let id = format!("{:016x}", hasher.finish());
        if let Err(e) = std::fs::write(&file, &id) {
            tracing::warn!("cannot save {}: {e}", file.display());
        }
        id
    })
    .clone()
}

/// What an unsupported remote operation's error names: the project kind the window actually
/// targets, not one particular kind. `remote_download_local` and `remote_import_local` transfer
/// files over the SSH session, so windows without one (dev containers, P2P) cannot serve them yet;
/// into a WSL project, files are copied directly.
fn unsupported_transfer_error(action: &str, target: &RemoteTarget) -> IdeError {
    let (article, kind) = match target {
        RemoteTarget::DevContainer { .. } | RemoteTarget::SshDevContainer { .. } => ("a", "dev container"),
        RemoteTarget::Wsl { .. } => ("a", "WSL"),
        RemoteTarget::Iroh { .. } => ("a", "P2P"),
        RemoteTarget::Ssh { .. } => ("an", "SSH"),
    };
    IdeError::unavailable(format!("{action} is not supported in {article} {kind} project yet"))
}

/// One remote window's connection.
pub struct Connection {
    peer: Peer,
    stopping: AtomicBool,
    taken_over: Arc<AtomicBool>,
    idle_policy: Option<RemoteIdlePolicy>,
    pub target: RemoteTarget,
    pub root: String,
    pub display_name: String,
    pub host: String,
    pub(crate) home: String,
    /// Whose saved passwords this machine keeps for the server ([`ide_host::client_secrets`]), as
    /// this machine reached it. `None`: none are kept (a dev container, or a host that could not be told).
    secrets_host: Option<String>,
    /// The server's `std::env::consts::OS`: where the project's commands run.
    pub os: String,
    /// The server's `std::env::consts::ARCH`: which platform binary matches the host.
    pub server_arch: String,
    /// The version the server reports; another version than this app's lacks newer commands.
    pub server_version: String,
    /// Present when a P2P server's version or binary build differs from this desktop build.
    pub server_mismatch: Option<RemoteServerMismatch>,
    pub commands: Vec<String>,
    /// Streaming arguments by connection-wide id: where their values go (each webview numbers
    /// its own channels, a settings window shares this connection with its parent, and paired
    /// phones' windows use it too).
    channels: Channels,
    settings_dialogs: SettingsDialogs,
    next_channel: std::sync::atomic::AtomicU64,
    /// Paired phones' windows on this project (`mobile.rs`). The server knows them by these
    /// labels, as views of the same project, and its events for them go to the phone.
    pub(crate) phones: Mutex<Vec<String>>,
    /// Keeps the SSH connection alive; `None` for WSL, dev containers and iroh P2P.
    session: Option<Arc<ide_ssh::Session>>,
    /// The multiplexed QUIC connection for an `iroh://` remote host; `None` for other targets.
    iroh: Option<ide_pair::Connection>,
    /// How to reach a dev container's ports; `None` for SSH, WSL and iroh P2P.
    exec: Option<Arc<ide_remote::container_tunnel::Exec>>,
    /// Marks a dev container's container as open in a window for as long as the connection lives.
    _attached: Option<ide_host::devcontainer::AttachedContainer>,
    /// Remote ports forwarded to this machine (Ports tool window), by host (`None`: the remote
    /// host itself) and remote port.
    forwards: Mutex<Vec<(ForwardKey, Forward)>>,
    /// Ports of the remote built-in web server forwarded here, by remote port.
    web_forwards: Mutex<Vec<(u16, Forward)>>,
    /// Client name sent in `initialize` (`<desktop-id>.<window>`), used to derive isolated utility
    /// stream names (`<client>-plugin-sync`) over multiplexed iroh QUIC.
    client_id: String,
    /// Serializes `sync_plugin_packages` per connection so connect, trust, and command-change
    /// hooks never stack concurrent multi-MB uploads on the transport.
    plugin_sync_lock: tokio::sync::Mutex<()>,
    /// Plugin `(id -> digest)` pairs that already failed (or were skipped on a rate-limited public
    /// relay) on this connection, avoiding repeated upload storms until the plugin's digest changes.
    failed_plugin_digests: Mutex<HashMap<String, String>>,
}

/// A forwarded port's host (`None`: the remote host itself) and remote port.
type ForwardKey = (Option<String>, u16);

/// A forwarded port: through the SSH connection, `docker exec` in a dev container, multiplexed
/// iroh QUIC TCP stream, or — for WSL — nothing, the distribution's `localhost` already being
/// this machine's.
enum Forward {
    Ssh(ide_ssh::Tunnel),
    Container(ide_remote::container_tunnel::Tunnel),
    Iroh(crate::remote_iroh::IrohTunnel),
    /// The remote port, reachable here on the same port without a tunnel.
    Wsl(u16),
}

impl Forward {
    fn port(&self) -> u16 {
        match self {
            Self::Ssh(t) => t.port(),
            Self::Container(t) => t.port(),
            Self::Iroh(t) => t.port(),
            Self::Wsl(port) => *port,
        }
    }
}

/// Where the values of one streaming argument go.
pub(crate) type ChannelTarget = Arc<dyn Fn(Value) + Send + Sync>;
type Channels = Arc<Mutex<HashMap<u64, ChannelTarget>>>;

/// Handles a server's notification about a streaming argument.
fn on_channel_notification(channels: &Channels, method: &str, params: Value) {
    match method {
        "channel" => match serde_json::from_value::<ChannelMessage>(params) {
            Ok(m) => {
                let channel = channels.lock().get(&m.id).cloned();
                if let Some(target) = channel {
                    target(m.data);
                }
            }
            Err(e) => tracing::warn!("remote channel: {e}"),
        },
        // The server no longer sends on it: drop the receiver, and with it the window's callback.
        ide_host::rpc::CHANNEL_END => {
            if let Some(id) = params.get("id").and_then(Value::as_u64) {
                channels.lock().remove(&id);
            }
        }
        _ => {}
    }
}

/// A loss notification deferred while a replacement connect attempt is in flight; dispatched
/// if the replacement fails and the closed connection is still the window's active one.
struct DeferredLoss {
    connection: Arc<Connection>,
    notify: Box<dyn FnOnce() + Send>,
}

#[derive(Default)]
pub struct Connections {
    windows: Mutex<HashMap<String, Arc<Connection>>>,
    /// The connect attempt allowed to publish for each window. A later connect, or a
    /// disconnect, supersedes an attempt that is still starting the server.
    attempts: Mutex<HashMap<String, u64>>,
    attempt_changed: tokio::sync::Notify,
    /// Number of currently in-flight connect/replacement attempts per window; defers
    /// transient loss notifications while a replacement dials and flushes them if it fails.
    in_flight: Mutex<HashMap<String, usize>>,
    deferred_loss: Mutex<HashMap<String, DeferredLoss>>,
}

/// RAII guard tracking an in-flight connect attempt on `Connections`.
pub(crate) struct ConnectGuard<'a> {
    connections: &'a Connections,
    window: String,
}

impl Drop for ConnectGuard<'_> {
    fn drop(&mut self) {
        // Lock order: `windows` -> `in_flight` -> `deferred_loss` (matches `publish` and `defer_or_notify_loss`).
        let notify = {
            let windows = self.connections.windows.lock();
            let mut in_flight = self.connections.in_flight.lock();
            let settled = if let Some(count) = in_flight.get_mut(&self.window) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    in_flight.remove(&self.window);
                    true
                } else {
                    false
                }
            } else {
                true
            };
            if settled
                && let Some(deferred) = self.connections.deferred_loss.lock().remove(&self.window)
                && windows.get(&self.window).is_some_and(|c| Arc::ptr_eq(c, &deferred.connection))
            {
                Some(deferred.notify)
            } else {
                None
            }
        };
        if let Some(notify) = notify {
            notify();
        }
    }
}

impl Connection {
    pub(crate) fn snapshot(&self) -> RemoteSession {
        RemoteSession {
            target: self.target.clone(),
            root: self.root.clone(),
            host: self.host.clone(),
            os: self.os.clone(),
            commands: self.commands.clone(),
            idle_policy: self.idle_policy,
            taken_over: self.taken_over.load(Ordering::Acquire),
            server_mismatch: self.server_mismatch.clone(),
        }
    }

    /// Commands of a remote window that run on this machine follow this machine's decision about the
    /// remote project, never the server's: the server only answers for what runs there. A remote
    /// window always has a project, so only `Always` runs before it is trusted.
    pub fn authorize(&self, trust: &ide_host::trust::TrustStore, class: TrustClass) -> IdeResult<()> {
        if class == TrustClass::Always || self.trusted_here(trust) == Some(true) {
            Ok(())
        } else {
            Err(IdeError::unavailable("Project is in Restricted Mode"))
        }
    }

    /// Closes everything this window forwards: the Ports list and the built-in server's pages.
    fn close_forwards(&self) {
        self.forwards.lock().clear();
        self.web_forwards.lock().clear();
    }

    pub(crate) fn ssh_session(&self) -> Option<Arc<ide_ssh::Session>> {
        self.session.clone()
    }

    pub(crate) fn iroh_connection(&self) -> Option<ide_pair::Connection> {
        self.iroh.clone()
    }

    /// This machine's decision about the project (`None`: none yet). A dev container is the project
    /// of its folder here or on its SSH host, trusted before it was started.
    pub fn trusted_here(&self, trust: &ide_host::trust::TrustStore) -> Option<bool> {
        match trust.remote_decision(&self.target_key(), &self.root) {
            Ok(Some(decision)) => Some(decision),
            Ok(None) => match &self.target {
                RemoteTarget::DevContainer { folder, .. } => {
                    trust.trusted(std::path::Path::new(folder)).unwrap_or(false).then_some(true)
                }
                RemoteTarget::SshDevContainer { ssh, folder, .. } => {
                    ssh_folder_trust(trust, ssh, folder).unwrap_or(Some(false))
                }
                _ => None,
            },
            Err(_) => Some(false),
        }
    }

    /// The target of this project's decisions on this machine, as JSON.
    fn target_key(&self) -> String {
        serde_json::to_string(&self.target).unwrap_or_default()
    }

    /// Canonical persistence key for this remote project (trust store & per-project plugin scope).
    pub(crate) fn project_key(&self) -> String {
        ide_host::trust::remote_key(&self.target_key(), &self.root)
    }

    pub(crate) fn host_peer(&self) -> Option<Peer> {
        (!self.stopping.load(Ordering::Relaxed) && !self.peer.is_closed()).then(|| self.peer.clone())
    }

    /// A connection-wide id for a streaming argument whose values go to `target`.
    pub(crate) fn open_channel(&self, target: ChannelTarget) -> u64 {
        let id = self.next_channel.fetch_add(1, Ordering::Relaxed);
        self.channels.lock().insert(id, target);
        id
    }

    /// Runs `cmd` on the server in `window`, one of the project's windows there.
    pub(crate) async fn invoke(&self, window: &str, cmd: String, args: Value) -> IdeResult<Value> {
        let call = Invoke { window: window.to_owned(), cmd, args };
        invoke_reply(&self.peer, call, std::time::Duration::from_secs(30)).await.map_err(|e| {
            lost_connection_error(older_server_error(e, &self.target, &self.server_version, &self.host), self)
        })
    }
}

/// An edit made in `source` (the desktop's window of `c` or one of its phones' windows) goes to
/// the project's other windows as a patch: the server does not echo it back.
pub(crate) fn mirror_edit(app: &AppHandle, c: &Connection, desktop: &str, source: &str, edit: MirroredEdit) {
    let MirroredEdit { doc, base_version, version, changes } = edit;
    let windows = if ide_pair::scope_of(source).is_some() {
        let mut windows = crate::events::document_edit_peers(app, desktop);
        windows.push(desktop.to_owned());
        windows
    } else {
        crate::events::document_edit_peers(app, source)
    };
    let phones: Vec<String> = c.phones.lock().iter().filter(|p| *p != source).cloned().collect();
    if !phones.is_empty() {
        let mobile = app.state::<AppState>().mobile.clone();
        let event = ide_core::IdeEvent::DocPatched {
            doc,
            base_version,
            version,
            changes: changes.clone(),
            workspace_edit: false,
        };
        for phone in phones {
            if let Some(sink) = mobile.sink(&phone) {
                sink.emit(event.clone());
            }
        }
    }
    if !windows.is_empty() {
        crate::events::emit_document_edit(app, windows, doc, base_version, version, changes);
    }
}

/// A `doc_edit` that succeeded, as [`mirror_edit`] sends it on.
pub(crate) struct MirroredEdit {
    pub doc: ide_core::DocId,
    pub base_version: u32,
    pub version: u32,
    pub changes: Vec<ide_core::TextChange>,
}

impl MirroredEdit {
    /// The edit `doc_edit` with `args` made, which the server answered with `result`.
    pub(crate) fn of(args: &Value, result: &Value) -> Option<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct DocumentEdit {
            doc: ide_core::DocId,
            base_version: u32,
            changes: ide_core::ChangeSet,
        }
        let edit: DocumentEdit = serde_json::from_value(args.clone()).ok()?;
        let version = result.as_u64().and_then(|v| u32::try_from(v).ok())?;
        Some(Self { doc: edit.doc, base_version: edit.base_version, version, changes: edit.changes.changes })
    }
}

impl Connections {
    pub fn get(&self, window: &str) -> Option<Arc<Connection>> {
        self.windows.lock().get(window).cloned()
    }

    /// The window connected to folder `root` of `target`.
    pub fn window_of(&self, target: &RemoteTarget, root: &str) -> Option<String> {
        let root = root.trim_end_matches('/');
        self.windows
            .lock()
            .iter()
            // A dev container is one project: its folder there is only known once connected.
            .find(|(_, c)| {
                c.target == *target
                    && (matches!(target, RemoteTarget::DevContainer { .. } | RemoteTarget::SshDevContainer { .. })
                        || c.root.trim_end_matches('/') == root)
            })
            .map(|(label, _)| label.clone())
    }

    /// Every connected window.
    pub fn all(&self) -> Vec<(String, Arc<Connection>)> {
        self.windows.lock().iter().map(|(w, c)| (w.clone(), c.clone())).collect()
    }

    /// Starts a connect for `window`. An older attempt can no longer publish.
    pub fn begin(&self, window: &str) -> u64 {
        let mut attempts = self.attempts.lock();
        let next = attempts.get(window).copied().unwrap_or(0).wrapping_add(1);
        attempts.insert(window.to_owned(), next);
        self.attempt_changed.notify_waiters();
        next
    }

    /// Installs `connection` when `attempt` is still the one [`begin`] returned for `window`.
    /// An older attempt leaves the connection a newer one published.
    pub fn publish(&self, window: &str, attempt: u64, connection: Arc<Connection>) -> bool {
        let attempts = self.attempts.lock();
        if attempts.get(window).copied() != Some(attempt) {
            return false;
        }
        let old = {
            let mut windows = self.windows.lock();
            self.deferred_loss.lock().remove(window);
            windows.insert(window.to_owned(), connection)
        };
        if let Some(old) = old {
            old.peer.kill();
            old.close_forwards();
        }
        true
    }

    /// Whether the server's events on the connection `attempt` made for `window` still go to the
    /// window: it is the window's connection, or it is still starting and no later connect, nor a
    /// disconnect or the window's close, has superseded it. The window's label can be reused by
    /// then, so a superseded attempt's events would land in another project's window.
    pub(crate) fn serves(&self, window: &str, attempt: u64, connection: Option<&Arc<Connection>>) -> bool {
        // Lock order: `attempts` -> `windows` (matches `publish`).
        let attempts = self.attempts.lock();
        attempts.get(window).copied() == Some(attempt)
            || connection.is_some_and(|c| self.windows.lock().get(window).is_some_and(|w| Arc::ptr_eq(w, c)))
    }

    /// Resolves when a later connect, a disconnect or the window's close has superseded `attempt`.
    async fn superseded(&self, window: &str, attempt: u64) {
        loop {
            let changed = self.attempt_changed.notified();
            if !self.serves(window, attempt, None) {
                return;
            }
            changed.await;
        }
    }

    /// Tracks an in-flight connect attempt until dropped (whether it publishes or fails).
    pub(crate) fn track_in_flight(&self, window: &str) -> ConnectGuard<'_> {
        *self.in_flight.lock().entry(window.to_owned()).or_insert(0) += 1;
        ConnectGuard { connections: self, window: window.to_owned() }
    }

    /// Atomically verifies `connection` is still current for `window` under the same `windows`
    /// lock as `publish` and `ConnectGuard::drop`, deferring `notify` while a replacement connect
    /// is in flight or invoking it immediately otherwise.
    fn defer_or_notify_loss(&self, window: &str, connection: Arc<Connection>, notify: Box<dyn FnOnce() + Send>) {
        let run_now = {
            let windows = self.windows.lock();
            if !windows.get(window).is_some_and(|c| Arc::ptr_eq(c, &connection)) {
                return;
            }
            let in_flight = self.in_flight.lock();
            if in_flight.get(window).copied().unwrap_or(0) > 0 {
                self.deferred_loss.lock().insert(window.to_owned(), DeferredLoss { connection, notify });
                return;
            }
            notify
        };
        run_now();
    }

    /// Invalidates an in-flight connect attempt without dropping an already-active connection.
    pub fn cancel(&self, window: &str) {
        self.begin(window);
    }

    pub fn disconnect(&self, window: &str) {
        // Invalidate an attempt that has not published yet, or it would put the
        // connection back after this disconnect.
        self.begin(window);
        if let Some(c) = self.windows.lock().remove(window) {
            c.peer.kill();
            c.close_forwards();
        }
    }
}

fn ssh_folder_trust(trust: &ide_host::trust::TrustStore, ssh: &str, folder: &str) -> IdeResult<Option<bool>> {
    let target = RemoteTarget::Ssh { config: ssh.to_owned() };
    trust.remote_decision(&serde_json::to_string(&target).map_err(|e| IdeError::internal(e.to_string()))?, folder)
}

fn require_ssh_trust(trust: &ide_host::trust::TrustStore, ssh: &str, folder: &str, config: &str) -> IdeResult<()> {
    if !folder.starts_with('/') || folder.split('/').any(|part| matches!(part, "." | "..")) || !valid_config(config) {
        return Err(IdeError::invalid("Invalid SSH dev container folder or configuration."));
    }
    if ssh_folder_trust(trust, ssh, folder)? != Some(true) {
        return Err(IdeError::unavailable("Open and trust the project over SSH before reopening it in a container."));
    }
    Ok(())
}

fn valid_config(config: &str) -> bool {
    matches!(config, "" | ".devcontainer.json" | ".devcontainer/devcontainer.json")
        || config
            .strip_prefix(".devcontainer/")
            .and_then(|path| path.strip_suffix("/devcontainer.json"))
            .is_some_and(|group| !matches!(group, "" | "." | "..") && !group.contains('/'))
}

/// The same remote project location the frontend stores.
pub fn remote_location(target: &RemoteTarget, path: &str) -> String {
    let (scheme, name) = match target {
        RemoteTarget::Ssh { config } => ("ssh", config.as_str()),
        RemoteTarget::Wsl { distro } => ("wsl", distro.as_str()),
        RemoteTarget::DevContainer { folder, .. } => ("devcontainer", folder.as_str()),
        RemoteTarget::SshDevContainer { ssh, .. } => ("ssh-devcontainer", ssh.as_str()),
        RemoteTarget::Iroh { host } => ("iroh", host.as_str()),
    };
    let config = match target {
        RemoteTarget::SshDevContainer { folder, config, .. } => {
            format!(":{}:{}", encode_uri_component(folder), encode_uri_component(config))
        }
        RemoteTarget::DevContainer { config, .. } if !config.is_empty() => format!(":{}", encode_uri_component(config)),
        _ => String::new(),
    };
    let path = if path.starts_with('/') { path.to_owned() } else { format!("/{path}") };
    format!("{scheme}://{}{config}{path}", encode_uri_component(name))
}

/// The remote project a saved location names.
pub fn parse_remote_location(location: &str) -> Option<(RemoteTarget, String)> {
    let (kind, rest) = if let Some(rest) = location.strip_prefix("ssh://") {
        ("ssh", rest)
    } else if let Some(rest) = location.strip_prefix("wsl://") {
        ("wsl", rest)
    } else if let Some(rest) = location.strip_prefix("iroh://") {
        ("iroh", rest)
    } else if let Some(rest) = location.strip_prefix("ssh-devcontainer://") {
        ("ssh-devcontainer", rest)
    } else {
        ("devcontainer", location.strip_prefix("devcontainer://")?)
    };
    let slash = rest.find('/')?;
    if slash == 0 {
        return None;
    }
    let authority = &rest[..slash];
    let path = rest[slash..].to_owned();
    if kind == "ssh-devcontainer" {
        let mut parts = authority.split(':');
        let ssh = decode_uri_component(parts.next()?)?;
        let folder = decode_uri_component(parts.next()?)?;
        let config = decode_uri_component(parts.next()?)?;
        if ssh.is_empty() || !folder.starts_with('/') || parts.next().is_some() {
            return None;
        }
        return Some((RemoteTarget::SshDevContainer { ssh, folder, config }, path));
    }
    let (name, config) = if kind == "devcontainer" {
        match authority.split_once(':') {
            Some((name, config)) => (name, config),
            None => (authority, ""),
        }
    } else {
        (authority, "")
    };
    let name = decode_uri_component(name)?;
    let config = decode_uri_component(config)?;
    if name.is_empty() {
        return None;
    }
    let target = match kind {
        "ssh" => RemoteTarget::Ssh { config: name },
        "wsl" => RemoteTarget::Wsl { distro: name },
        "iroh" => RemoteTarget::Iroh { host: name },
        _ => RemoteTarget::DevContainer { folder: name, config },
    };
    let path = match &target {
        RemoteTarget::Ssh { .. } | RemoteTarget::Iroh { .. } => ide_ssh::windows::native_path(&path).unwrap_or(path),
        _ => path,
    };
    Some((target, path))
}

/// `encodeURIComponent`: the frontend builds locations with it.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn decode_uri_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Where [`remote_connect`] is (`fraction`: 0..1 of a download / upload).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RemoteStage {
    Connecting,
    /// `devcontainer up`: building or starting the container.
    Container,
    Checking,
    Downloading,
    Uploading,
    Starting,
    Opening,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProgress {
    pub stage: RemoteStage,
    pub fraction: Option<f64>,
}

pub(crate) type Progress = dyn Fn(RemoteStage, Option<f64>) + Send + Sync;

/// A value for one streaming argument of a remote command (`data`: JSON text).
#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFrame {
    pub id: u64,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServerMismatch {
    pub server_version: String,
    pub app_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_build: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_build: Option<String>,
}

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProject {
    pub target: RemoteTarget,
    pub root: String,
    /// `user@host:port` of the SSH configuration; the distribution name for WSL.
    pub host: String,
    pub server_version: String,
    pub os: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_policy: Option<RemoteIdlePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_mismatch: Option<RemoteServerMismatch>,
    /// Commands routed to the server (the rest run locally).
    pub commands: Vec<String>,
    pub project: ide_host::ops::project::ProjectInfo,
}

// The server sees one project window for both the workbench and its Settings window.
// Only the initiating plugin's modal dialogs and their replies belong in Settings.
#[derive(Default)]
struct SettingsDialogs(Mutex<HashMap<(String, String), usize>>);

struct SettingsDialogCall<'a>(&'a SettingsDialogs, Vec<(String, String)>);

impl SettingsDialogs {
    fn begin(&self, plugin: &str, views: impl Iterator<Item = String>) -> SettingsDialogCall<'_> {
        let keys: Vec<_> = views.map(|view| (plugin.to_owned(), view)).collect();
        let mut active = self.0.lock();
        for key in &keys {
            *active.entry(key.clone()).or_default() += 1;
        }
        SettingsDialogCall(self, keys)
    }

    fn accepts(&self, event: &ide_host::plugins::PluginEvent) -> bool {
        use ide_host::plugins::PluginEvent;
        match event {
            PluginEvent::RevealView { plugin_id, view, .. } | PluginEvent::ViewMessage { plugin_id, view, .. } => {
                self.0.lock().contains_key(&(plugin_id.clone(), view.clone()))
            }
            _ => false,
        }
    }
}

impl Drop for SettingsDialogCall<'_> {
    fn drop(&mut self) {
        let mut active = self.0.0.lock();
        for key in &self.1 {
            if let Some(count) = active.get_mut(key) {
                *count -= 1;
                if *count == 0 {
                    active.remove(key);
                }
            }
        }
    }
}

struct ClientHandler {
    app: AppHandle,
    window: String,
    attempt: u64,
    channels: Channels,
    connection: Arc<std::sync::OnceLock<std::sync::Weak<Connection>>>,
    taken_over: Arc<AtomicBool>,
    git_logins: Logins,
}

impl ClientHandler {
    /// A Git login for the dev container this window opened, and for no other remote project.
    fn git_login(&self, request: &LoginRequest) -> LoginReply {
        let connection = self.connection.get().and_then(std::sync::Weak::upgrade);
        let Some(RemoteTarget::DevContainer { folder, .. }) = connection.map(|c| c.target.clone()) else {
            return Err(String::new());
        };
        let state = self.app.state::<AppState>();
        let mut shown = None;
        let ask = async |question: String| {
            let Some(askpass) = state.askpass.as_ref() else { return Ok(()) };
            let (id, answer) = askpass.ask(question.clone());
            shown = Some(id);
            // In the container's own window: the focused one may be another project's, or closing.
            let window = TauriSink { app: self.app.clone(), window: Some(self.window.clone()) };
            let kind = ide_core::event::AskpassKind::Allow;
            window.emit(ide_core::IdeEvent::Askpass { id, prompt: question, kind, remember: false });
            let Ok((Some(answer), _)) = answer.await else { return Ok(()) };
            crate::commands::ssh::git_login_set(self.app.state(), folder.clone(), Some(answer == "yes"))
        };
        let reply = self.git_logins.answer(request, &folder, &state.global_settings, &state.data_dir, ask);
        let reply = tauri::async_runtime::block_on(reply);
        if let Some(id) = shown {
            crate::commands::ssh::ssh_askpass_answer(self.app.state(), id, None, false);
        }
        reply
    }

    /// The server's windows are this window, and the phones' windows on its project, which it
    /// knows by their own labels.
    fn deliver(&self, m: EventMessage) {
        let phones = self
            .connection
            .get()
            .and_then(std::sync::Weak::upgrade)
            .map(|c| c.phones.lock().clone())
            .unwrap_or_default();
        let mobile = || self.app.state::<AppState>().mobile.clone();
        match m.window.as_deref() {
            Some(window) if ide_pair::scope_of(window).is_some() => {
                if phones.iter().any(|p| p == window)
                    && let Some(sink) = mobile().sink(window)
                {
                    sink.emit(m.event);
                }
            }
            None if !phones.is_empty() => {
                let mobile = mobile();
                for phone in &phones {
                    if let Some(sink) = mobile.sink(phone) {
                        sink.emit(m.event.clone());
                    }
                }
                TauriSink { app: self.app.clone(), window: Some(self.window.clone()) }.emit(m.event);
            }
            _ => TauriSink { app: self.app.clone(), window: Some(self.window.clone()) }.emit(m.event),
        }
    }

    /// Whether the window still takes this connection's events (see [`Connections::serves`]).
    fn serves(&self) -> bool {
        let connection = self.connection.get().and_then(std::sync::Weak::upgrade);
        self.app.state::<AppState>().remote_dev.serves(&self.window, self.attempt, connection.as_ref())
    }

    /// Whether this machine trusts the connection's project. Until it does, the server may not
    /// reach this machine's plugin keychain, OAuth listeners or plugin UI.
    fn trusted(&self) -> bool {
        self.connection
            .get()
            .and_then(std::sync::Weak::upgrade)
            .is_some_and(|c| c.trusted_here(&self.app.state::<AppState>().host.trust) == Some(true))
    }

    /// The key of the connection's project, whose plugins the server may act for.
    fn project_key(&self) -> Result<String, (i64, String)> {
        let connection = self.connection.get().and_then(std::sync::Weak::upgrade);
        connection
            .map(|c| c.project_key())
            .ok_or_else(|| (ide_jsonrpc::codes::INVALID_REQUEST, "The connection is closed".into()))
    }

    /// The host whose saved passwords the server may use, whatever it asks for.
    fn secrets_host(&self) -> Result<String, (i64, String)> {
        let connection = self.connection.get().and_then(std::sync::Weak::upgrade);
        connection
            .and_then(|c| c.secrets_host.clone())
            .ok_or_else(|| (ide_jsonrpc::codes::INVALID_REQUEST, "No passwords are kept for this remote host".into()))
    }
}

impl Handler for ClientHandler {
    fn trace_payloads(&self) -> bool {
        false
    }

    fn on_closed(&self) {
        self.git_logins.closed.cancel();
    }

    fn on_notification(&self, method: &str, params: Value) {
        match method {
            "event" => match serde_json::from_value::<EventMessage>(params) {
                Ok(m) => {
                    if self.serves() && ide_host::rpc::client_accepts(&m.event, self.trusted()) {
                        self.deliver(m);
                    }
                }
                Err(e) => tracing::warn!("remote event: {e}"),
            },
            // Plugin code of this window's project runs on the server.
            ide_host::plugins::remote_host::EVENT_NOTIFICATION if self.trusted() && self.serves() => {
                match serde_json::from_value::<ide_host::plugins::remote_host::PluginEventMessage>(params) {
                    Ok(m) => {
                        if let Some(event) = ide_host::plugins::remote_host::sanitize_forwarded(m.event) {
                            let settings = m.window.is_some()
                                && self
                                    .connection
                                    .get()
                                    .and_then(std::sync::Weak::upgrade)
                                    .is_some_and(|c| c.settings_dialogs.accepts(&event));
                            if settings {
                                crate::commands::plugin::deliver_to(
                                    &crate::windows::settings_label(&self.window),
                                    event,
                                );
                            } else {
                                crate::commands::plugin::deliver_to(&self.window, event);
                            }
                        }
                    }
                    Err(e) => tracing::warn!("remote plugin event: {e}"),
                }
            }
            GIT_LOGIN_DROPPED => params.as_u64().into_iter().for_each(|id| self.git_logins.dropped(id)),
            _ => on_channel_notification(&self.channels, method, params),
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        use ide_host::client_secrets::{HOST_SECRET_REQUEST, HOST_SECRET_WRITE, HostSecret, HostSecretWrite};
        use ide_host::plugins::remote_host::{
            AUTH_REQUEST, AuthRequest, SECRET_REQUEST, SECRET_WRITE, SecretRequest, SecretWrite,
        };
        match method {
            ide_host::rpc::SESSION_REPLACED => {
                self.taken_over.store(true, Ordering::Release);
                Ok(Value::Null)
            }
            // A remote plugin's request header needs a secret from this machine's keychain.
            SECRET_REQUEST | SECRET_WRITE | AUTH_REQUEST | HOST_SECRET_REQUEST | HOST_SECRET_WRITE
            | GIT_LOGIN_REQUEST
                if !self.trusted() =>
            {
                Err((ide_jsonrpc::codes::INVALID_REQUEST, "Project is in Restricted Mode".into()))
            }
            SECRET_REQUEST => {
                let r: SecretRequest =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                let state = self.app.state::<AppState>();
                Ok(serde_json::to_value(state.plugins.declared_secret(Some(&self.project_key()?), &r.plugin, &r.name))
                    .unwrap_or(Value::Null))
            }
            SECRET_WRITE => {
                let request: SecretWrite =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                Ok(serde_json::to_value(
                    self.app.state::<AppState>().plugins.remote_secret_write(Some(&self.project_key()?), request),
                )
                .unwrap_or(Value::Null))
            }
            // The remote host has no credential store of its own.
            HOST_SECRET_REQUEST => {
                let secret: HostSecret =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                let value = self.app.state::<AppState>().host_secrets.get(&self.secrets_host()?, &secret);
                Ok(serde_json::to_value(value).unwrap_or(Value::Null))
            }
            HOST_SECRET_WRITE => {
                let write: HostSecretWrite =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                let written = self.app.state::<AppState>().host_secrets.write(&self.secrets_host()?, &write);
                Ok(serde_json::to_value(written).unwrap_or(Value::Null))
            }
            GIT_LOGIN_REQUEST => {
                let request =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                Ok(serde_json::to_value(self.git_login(&request)).unwrap_or(Value::Null))
            }
            AUTH_REQUEST => {
                let request: AuthRequest =
                    serde_json::from_value(params).map_err(|e| (ide_jsonrpc::codes::INVALID_PARAMS, e.to_string()))?;
                Ok(serde_json::to_value(self.app.state::<AppState>().plugins.remote_auth(
                    Some(&self.project_key()?),
                    &self.window,
                    request,
                ))
                .unwrap_or(Value::Null))
            }
            _ => Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("unhandled method {method}"))),
        }
    }
}

/// A server binary that is this build for a remote `os`/`arch`: `OPENIDEA_SERVER_BINARY`, then
/// the one next to this app when the platforms match.
fn local_server_binary(os: &str, arch: &str) -> Option<std::path::PathBuf> {
    if let Some(p) = std::env::var_os("OPENIDEA_SERVER_BINARY").map(std::path::PathBuf::from).filter(|p| p.is_file()) {
        return Some(p);
    }
    if os == std::env::consts::OS && arch == std::env::consts::ARCH {
        let exe = std::env::current_exe().ok()?;
        let name = if cfg!(windows) { "openidea-server.exe" } else { "openidea-server" };
        let sibling = exe.parent()?.join(name);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    None
}

/// `<data dir>/server/<os>-<arch>/openidea-server`, where earlier versions told users to put a
/// server by hand. Nothing says which version it is, so it is only used when this version's server
/// cannot be downloaded.
fn unversioned_server_binary(data: &std::path::Path, os: &str, arch: &str) -> Option<std::path::PathBuf> {
    let dir = data.join("server").join(format!("{os}-{arch}"));
    [SERVER_BIN, "openidea-server.exe"].map(|name| dir.join(name)).into_iter().find(|p| p.is_file())
}

/// Whether the server binary at `path` names `version` anywhere: every build embeds its own
/// version (`--version`), so a binary without it is certainly another version. The binary is
/// for the remote platform, so it can't be asked here.
fn mentions_version(path: &std::path::Path, version: &str) -> bool {
    std::fs::read(path).is_ok_and(|bytes| bytes.windows(version.len()).any(|w| w == version.as_bytes()))
}

/// Where release servers download from: the app's update source first (CNB or GitHub), and
/// the updater key that signs them.
fn server_release_source(state: &AppState) -> ide_tools::server::ReleaseSource {
    ide_tools::server::ReleaseSource {
        prefer_mirror: crate::updates::configured_source(state) == ide_core::updates::UpdateSource::Cnb,
        updater_pubkey: updater_pubkey(),
    }
}

/// `plugins.updater.pubkey` from tauri.conf.json.
fn updater_pubkey() -> Option<String> {
    static KEY: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).ok()?;
        config.pointer("/plugins/updater/pubkey")?.as_str().map(str::to_owned).filter(|k| !k.is_empty())
    })
    .clone()
}

/// The release build of the server for `os`/`arch`, downloaded once into the data dir.
async fn download_server(
    state: &AppState,
    version: &str,
    os: &str,
    arch: &str,
    progress: Arc<Progress>,
) -> IdeResult<std::path::PathBuf> {
    let (data, version, os, arch) = (state.local_data_dir.clone(), version.to_owned(), os.to_owned(), arch.to_owned());
    let source = server_release_source(state);
    tokio::task::spawn_blocking(move || {
        ide_tools::server::fetch(
            &data,
            &version,
            &os,
            &arch,
            &source,
            &ide_core::CancellationToken::new(),
            &|e| match e {
                ide_tools::InstallEvent::Line { text } => tracing::info!("openidea-server download: {text}"),
                ide_tools::InstallEvent::Progress { fraction, .. } => progress(RemoteStage::Downloading, fraction),
            },
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// An absolute path on a server running `os`: never one this machine would read as a network
/// share or a device (`//host/share`, `\\host\share`, `//./pipe`).
fn server_path(path: &str, os: &str) -> bool {
    if os == "windows" {
        return ide_ssh::windows::native_path(path).as_deref() == Some(path);
    }
    path.starts_with('/') && !path.starts_with("//") && !path.contains('\\')
}

/// `path` of a project on a server running `os` as that machine's SFTP server names it.
pub(crate) fn sftp_path(path: &str, os: &str) -> String {
    (os == "windows").then(|| ide_ssh::windows::drive_path(path)).flatten().unwrap_or_else(|| path.to_owned())
}

/// What [`local_server`] settled on.
pub(crate) enum LocalServer {
    /// A server binary on this machine. Release downloads may have a reusable archive.
    Binary { path: std::path::PathBuf, build: String, release_hash: Option<blake3::Hash> },
    /// No binary available (offline): this build of the version already on the host.
    Installed(String),
}

/// The server binary to put on a host of `os`/`arch` whose `installed` builds are known.
pub(crate) async fn local_server(
    state: &AppState,
    version: &str,
    os: &str,
    arch: &str,
    installed: &[String],
    progress: Arc<Progress>,
) -> IdeResult<LocalServer> {
    // This version's server: this build, or the release download (kept per version, so an
    // upgraded app never reuses an older one).
    let (local, release) = match local_server_binary(os, arch) {
        Some(local) => (local, false),
        None => match download_server(state, version, os, arch, progress).await {
            Ok(local) => (local, true),
            // Offline: any build of this version already on the host will do, then a server put
            // in the old unversioned place by hand.
            Err(e) => {
                if let Some(bin) = installed.first() {
                    return Ok(LocalServer::Installed(bin.clone()));
                }
                match unversioned_server_binary(&state.local_data_dir, os, arch) {
                    // A server of another version fails the handshake with a bare EOF (#5742).
                    Some(local) if !mentions_version(&local, version) => {
                        return Err(IdeError::unavailable(format!(
                            "no openidea-server {version} for {os}-{arch} ({}), and {} is another version. Delete it, \
                             or replace it with openidea-server-{os}-{arch}.gz from the {version} release, unpacked",
                            e.message,
                            local.display()
                        )));
                    }
                    Some(local) => {
                        tracing::warn!(
                            "no openidea-server {version} for {os}-{arch} ({}); using {}, which may be another version",
                            e.message,
                            local.display()
                        );
                        (local, false)
                    }
                    None => {
                        return Err(IdeError::unavailable(format!(
                            "no openidea-server {version} for {os}-{arch} ({}). Download \
                             openidea-server-{os}-{arch}.gz from the {version} release, unpack it and put it at {} \
                             (or build it with `cargo build --release -p ide-host --bin openidea-server` for that \
                             platform and set OPENIDEA_SERVER_BINARY)",
                            e.message,
                            ide_tools::server::cached_path(&state.local_data_dir, version, os, arch).display()
                        )));
                    }
                }
            }
        },
    };
    // One folder per build, so a rebuilt server of the same version is installed again.
    let hash = tokio::task::spawn_blocking({
        let local = local.clone();
        move || binary_hash(&local)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;
    let build = hash.to_hex()[..16].to_owned();
    Ok(LocalServer::Binary { path: local, build, release_hash: release.then_some(hash) })
}

/// Parts untouched for this long are safe to drop: another window's in-progress upload keeps a recent mtime.
const STALE_SERVER_PART_MINUTES: u32 = 30;

/// Names a per-install temp upload file (another window may use its own).
pub(crate) fn server_upload_part(remote_bin: &str, pid: u32, nanos: u128) -> String {
    format!("{remote_bin}.{pid}-{nanos}.part")
}

/// `find` fragment that deletes old `openidea-server.*.part` files but not `keep` (in-progress elsewhere).
pub(crate) fn stale_server_parts_cleanup(build_dir: &str, keep: &str) -> String {
    let q = ide_ssh::shell::quote;
    format!(
        "find {} -maxdepth 1 -type f -name 'openidea-server.*.part' ! -name {} -mmin +{STALE_SERVER_PART_MINUTES} -delete",
        q(build_dir),
        q(keep),
    )
}

/// An installed server, as its host starts it.
enum InstalledServer {
    /// Path of the binary on a Linux or macOS host.
    Posix(String),
    Windows(crate::remote_windows::Server),
}

impl InstalledServer {
    /// The command line, for the host's login shell, that attaches to the host's backend.
    fn attach_command(&self, path: &str, replace: bool) -> String {
        match self {
            Self::Posix(bin) => ide_ssh::shell::posix_command(&format!(
                "{} --attach {}{} 2>&1",
                ide_ssh::shell::tilde_quote(bin),
                ide_ssh::shell::quote(if path.trim().is_empty() { "~" } else { path.trim() }),
                if replace { " --replace" } else { "" },
            )),
            // `path` only finds the per-project backend of an old version; none ran on Windows.
            Self::Windows(server) => server.attach_command(replace),
        }
    }

    /// The folder of the binary is named after its build.
    fn build(&self) -> &str {
        let bin = match self {
            Self::Posix(bin) => bin,
            Self::Windows(server) => server.program(),
        };
        bin.rsplit('/').nth(1).unwrap_or_default()
    }
}

/// Makes sure this version of the server is installed on the host.
async fn ensure_server(
    state: &AppState,
    session: &ide_ssh::Session,
    progress: Arc<Progress>,
) -> IdeResult<InstalledServer> {
    progress(RemoteStage::Checking, None);
    let version = env!("CARGO_PKG_VERSION");
    let dir = install_dir(version);
    let q = ide_ssh::shell::tilde_quote;
    let command = format!("echo {PROBE_MARK}; uname -sm; ls -d {}/*/openidea-server 2>/dev/null", q(&dir));
    let probe =
        tokio::time::timeout(OPEN_TIMEOUT, session.exec(&command, None)).await.map_err(open_timeout)??.stdout_str();
    let probe = probe.split_once(PROBE_MARK).map_or("", |(_, rest)| rest);
    let mut lines = probe.lines().map(str::trim).filter(|l| !l.is_empty());
    let uname = lines.next().unwrap_or_default();
    if crate::remote_windows::may_be_windows(uname)
        && let Some(server) = crate::remote_windows::ensure_server(state, session, version, progress.clone()).await?
    {
        return Ok(InstalledServer::Windows(server));
    }
    let (os, arch) = platform(uname);
    let installed: Vec<String> = lines.map(str::to_owned).collect();
    let (local, build, release_hash) =
        match local_server(state, version, &os, &arch, &installed, progress.clone()).await? {
            LocalServer::Installed(bin) => return Ok(InstalledServer::Posix(bin)),
            LocalServer::Binary { path, build, release_hash } => (path, build, release_hash),
        };
    if let Some(bin) = installed.iter().find(|b| b.ends_with(&format!("/{build}/openidea-server"))) {
        return Ok(InstalledServer::Posix(bin.to_string()));
    }
    let fs = ide_ssh::RemoteFs::new(session.sftp().await?);
    let remote_dir = fs.resolve(&dir).await;
    fs.close().await;
    let remote_dir = remote_dir?;
    let remote_bin = ide_ssh::sftp::join(&ide_ssh::sftp::join(&remote_dir, &build), "openidea-server");
    let build_dir = ide_ssh::sftp::join(&remote_dir, &build);
    // Per install: another window may be installing the same build right now.
    let tmp = server_upload_part(
        &remote_bin,
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos(),
    );
    let part_name = std::path::Path::new(&tmp).file_name().unwrap().to_string_lossy();
    let started = std::time::Instant::now();
    progress(RemoteStage::Uploading, Some(0.0));
    let archive = if let Some(hash) = release_hash {
        let local = local.clone();
        tokio::task::spawn_blocking(move || ide_tools::server::matching_archive(&local, hash))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
    } else {
        None
    };
    let report = |f| progress(RemoteStage::Uploading, Some(f));
    if let Some(archive) = archive {
        session.put_gzip_with_progress(&tmp, &archive, &report).await?;
    } else {
        session.put_with_progress(&tmp, &tokio::fs::read(&local).await?, &report).await?;
    }
    tracing::info!("installed openidea-server on {} in {:?}", session.label(), started.elapsed());
    let q = ide_ssh::shell::quote;
    // Older builds of this version go (a running one keeps its open file).
    session
        .exec(
            &format!(
                "chmod 755 {tmp} && mv -f {tmp} {bin} && find {dir} -mindepth 1 -maxdepth 1 ! -name {build} -exec rm -rf {{}} + && {}",
                stale_server_parts_cleanup(&build_dir, &part_name),
                tmp = q(&tmp),
                bin = q(&remote_bin),
                dir = q(&remote_dir),
                build = q(&build),
            ),
            None,
        )
        .await?
        .into_stdout("installing openidea-server")?;
    Ok(InstalledServer::Posix(remote_bin))
}

/// The content hash of the server binary (cached per path, size and time).
fn binary_hash(path: &std::path::Path) -> IdeResult<blake3::Hash> {
    static CACHE: Mutex<Option<(std::path::PathBuf, u64, std::time::SystemTime, blake3::Hash)>> = Mutex::new(None);
    let meta = std::fs::metadata(path)?;
    let modified = meta.modified()?;
    if let Some((p, len, time, hash)) = &*CACHE.lock()
        && p == path
        && *len == meta.len()
        && *time == modified
    {
        return Ok(*hash);
    }
    let hash = blake3::Hasher::new().update_reader(std::fs::File::open(path)?)?.finalize();
    *CACHE.lock() = Some((path.to_path_buf(), meta.len(), modified, hash));
    Ok(hash)
}

// Bound individual server round trips. Installing a server and waiting for a
// trust decision can legitimately take much longer.
pub(crate) const OPEN_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) fn open_timeout(_: tokio::time::error::Elapsed) -> IdeError {
    IdeError::new(ide_core::error::ErrorKind::TimedOut, "The remote host did not respond while opening the project.")
}

async fn open_request<T: serde::de::DeserializeOwned>(
    peer: &Peer,
    method: &str,
    params: impl Serialize,
    timeout: Duration,
) -> IdeResult<T> {
    tokio::time::timeout(timeout, peer.request(method, params, None))
        .await
        .map_err(open_timeout)?
        .map_err(ide_host::rpc::error_from_reply)
}

pub(crate) async fn host_instance(peer: &Peer) -> IdeResult<String> {
    let call = Invoke { window: SERVER_WINDOW.into(), cmd: "host_instance".into(), args: serde_json::json!({}) };
    open_request(peer, "invoke", call, OPEN_TIMEOUT).await
}

async fn attach_ssh(
    session: &ide_ssh::Session,
    server: &InstalledServer,
    path: &str,
    replace: bool,
    handler: Arc<dyn Handler>,
    tail: crate::remote_wsl::Tail,
) -> IdeResult<Peer> {
    let command = server.attach_command(path, replace);
    let stream = tokio::time::timeout(OPEN_TIMEOUT, session.exec_stream_raw(&command))
        .await
        .map_err(open_timeout)?
        .map_err(|e| IdeError::unavailable(format!("cannot start openidea-server: {e}")))?;
    let (reader, writer) = tokio::io::split(stream);
    Ok(Peer::connect_with_output(reader, writer, handler, move |line| tail.push(line)))
}

async fn initialize_server(
    peer: &Peer,
    client: &str,
    host: &str,
    tail: &crate::remote_wsl::Tail,
) -> IdeResult<ServerInfo> {
    // A server that dies on start-up says why on stderr (`wsl.exe` prints its own errors too).
    let with_output = |e: IdeError| match tail.text() {
        t if t.is_empty() => e,
        // Another build's backend holds the project: the window offers to stop it (#6119).
        t if t.contains(ide_host::rpc::OTHER_BUILD_BUSY) => IdeError {
            data: Some(ide_core::error::ErrorData::RemoteBackendBusy),
            ..IdeError::unavailable(ide_host::rpc::OTHER_BUILD_BUSY)
        },
        t => IdeError { message: format!("{}: {t}", e.message), ..e },
    };
    let info: ServerInfo = open_request(
        peer,
        "initialize",
        serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": client }),
        OPEN_TIMEOUT,
    )
    .await
    .map_err(with_output)?;
    if info.protocol != ide_host::rpc::PROTOCOL_VERSION {
        return Err(IdeError::unavailable(format!(
            "openidea-server {} speaks protocol {}, this app {}",
            info.version,
            info.protocol,
            ide_host::rpc::PROTOCOL_VERSION
        )));
    }
    if info.version != env!("CARGO_PKG_VERSION") {
        tracing::warn!(
            "{host}: openidea-server {} with OpenIDEA {}: commands added since are not available",
            info.version,
            env!("CARGO_PKG_VERSION")
        );
    }
    Ok(info)
}

/// The folder `path` names on a server running `os`: `~` is its home, and a Windows drive path may
/// come as the SFTP server names it (the connect dialog's folder list, a `ssh://` location).
fn project_folder(path: &str, home: &str, os: &str) -> String {
    let path = path.trim();
    let windows = os == "windows";
    let native = |p: &str| windows.then(|| ide_ssh::windows::native_path(p)).flatten().unwrap_or_else(|| p.to_owned());
    if path.is_empty() || path == "~" {
        return native(home);
    }
    match path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\").filter(|_| windows)) {
        Some(rest) => native(&format!("{}/{rest}", home.trim_end_matches('/'))),
        None => native(path),
    }
}

/// A short-lived desktop client of the host daemon. Attaching doesn't open a project.
/// A distinct client name keeps simultaneous grants from taking over each other's sessions.
pub(crate) async fn attach_for_phone(state: &AppState, config: &str) -> IdeResult<Peer> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let session = state.ssh.session(config).await?;
    let server = ensure_server(state, &session, Arc::new(|_, _| {})).await?;
    let tail = crate::remote_wsl::Tail::default();
    let peer = attach_ssh(&session, &server, "~", false, Arc::new(ide_jsonrpc::NoopHandler), tail.clone()).await?;
    let client = format!("{}.phone-{}", desktop_id(state), NEXT.fetch_add(1, Ordering::Relaxed));
    initialize_server(&peer, &client, session.label(), &tail).await?;
    Ok(peer)
}

/// Like [`attach_for_phone`], over a paired P2P (iroh) host connection.
pub(crate) async fn attach_for_phone_iroh(state: &AppState, host_id: &str) -> IdeResult<(Peer, String)> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let (_conn, name, send, recv) = state.iroh.open_rpc(host_id).await?;
    let tail = crate::remote_wsl::Tail::default();
    let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
    let client = format!("{}.phone-{}", desktop_id(state), NEXT.fetch_add(1, Ordering::Relaxed));
    initialize_server(&peer, &client, &name, &tail).await?;
    Ok((peer, name))
}

/// File › Remote Development: opens `path` on `target` (an SSH host, a WSL distribution, or a
/// dev container, whose project folder is the container's own) in this window (installs /
/// starts the server as needed).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_connect(
    window: Window,
    state: State<'_, AppState>,
    target: RemoteTarget,
    path: String,
    replace: bool,
    switching: bool,
    on_progress: Channel<RemoteProgress>,
) -> IdeResult<RemoteProject> {
    let location = remote_location(&target, &path);
    // A window that reconnects in the background shows none of these failures.
    connect(window, state, target, path, replace, switching, on_progress).await.inspect_err(|e| {
        if e.kind != ide_core::error::ErrorKind::Cancelled {
            tracing::warn!(kind = ?e.kind, "cannot connect to {location}: {e}");
        }
    })
}

async fn connect(
    window: Window,
    state: State<'_, AppState>,
    target: RemoteTarget,
    mut path: String,
    replace: bool,
    switching: bool,
    on_progress: Channel<RemoteProgress>,
) -> IdeResult<RemoteProject> {
    let progress: Arc<Progress> = Arc::new(move |stage, fraction| {
        let _ = on_progress.send(RemoteProgress { stage, fraction });
    });
    progress(RemoteStage::Connecting, None);
    let label = AppState::owner_window(window.label()).to_owned();
    // A later connect or a disconnect supersedes this attempt, so it cannot replace
    // the connection that one published — or put one back after it was dropped.
    let attempt = state.remote_dev.begin(&label);
    let expected = if switching {
        let current = state.remote_dev.get(&label).ok_or_else(IdeError::cancelled)?;
        if replace
            || current.root != path
            || !matches!(
                (&current.target, &target),
                (RemoteTarget::Ssh { .. }, RemoteTarget::Iroh { .. })
                    | (RemoteTarget::Iroh { .. }, RemoteTarget::Ssh { .. })
            )
        {
            return Err(IdeError::invalid("Invalid remote transport switch"));
        }
        Some(host_instance(&current.peer).await?)
    } else {
        None
    };
    let _in_flight = state.remote_dev.track_in_flight(&label);
    let channels: Channels = Arc::default();
    let connection_slot: Arc<std::sync::OnceLock<std::sync::Weak<Connection>>> = Arc::default();
    let taken_over = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(ClientHandler {
        app: window.app_handle().clone(),
        window: label.clone(),
        attempt,
        channels: channels.clone(),
        connection: connection_slot.clone(),
        taken_over: taken_over.clone(),
        git_logins: Logins::new(GIT_TURNS.clone()),
    });
    let tail = crate::remote_wsl::Tail::default();
    let mut ports = Vec::new();
    let mut exec = None;
    let mut attached = None;
    let mut iroh_conn = None;
    let secrets_host;
    let (peer, session, host, title_tag) = match &target {
        RemoteTarget::Ssh { config: id } => {
            let config = state.ssh.config(id)?;
            let session = state.ssh.session(id).await?;
            // The shared session may be older than a change to `~/.ssh/config`.
            secrets_host = Some(format!("ssh:{}", session.label()));
            let attach = async {
                let server = ensure_server(&state, &session, progress.clone()).await?;
                progress(RemoteStage::Starting, None);
                attach_ssh(&session, &server, &path, replace, handler, tail.clone()).await
            };
            let peer = attach.await.inspect_err(|e| {
                // The shared session may have lost its network without noticing yet: try again on another.
                if e.kind == ide_core::error::ErrorKind::TimedOut {
                    state.ssh.forget(id, &session);
                }
            })?;
            (peer, Some(session), config.label(), config.label())
        }
        RemoteTarget::Wsl { distro } => {
            let bin = crate::remote_wsl::ensure_server(&state, distro, progress.clone()).await?;
            progress(RemoteStage::Starting, None);
            secrets_host = match crate::remote_wsl::user(distro).await {
                Ok(user) => Some(format!("wsl:{distro}:{user}")),
                Err(e) => {
                    tracing::warn!("saved passwords of {distro} are not available: {e}");
                    None
                }
            };
            let attach_arg = if path.trim().is_empty() { "~" } else { path.trim() };
            let peer = crate::remote_wsl::spawn(distro, &bin, attach_arg, replace, handler, &tail)?;
            (peer, None, distro.clone(), format!("WSL: {distro}"))
        }
        RemoteTarget::DevContainer { folder, config } => {
            let (peer, root, run, hold) =
                crate::remote_container::connect(&state, folder, config, replace, handler, &tail, &progress).await?;
            path = root;
            // Its folder and configuration stay the same when another image or user takes its place.
            secrets_host = None;
            attached = Some(hold);
            let (source, selected) = (folder.clone(), config.clone());
            ports = tokio::task::spawn_blocking(move || {
                ide_host::devcontainer::forward_ports(std::path::Path::new(&source), &selected)
            })
            .await
            .unwrap_or_default();
            exec = Some(Arc::new(run));
            let name = std::path::Path::new(folder)
                .file_name()
                .map_or_else(|| folder.clone(), |n| n.to_string_lossy().into_owned());
            (peer, None, name.clone(), format!("Dev Container: {name}"))
        }
        RemoteTarget::SshDevContainer { ssh, folder, config } => {
            require_ssh_trust(&state.host.trust, ssh, folder, config)?;
            let host = state.ssh.config(ssh)?.label();
            let session = state.ssh.session(ssh).await?;
            let attach = async {
                let InstalledServer::Posix(server) = ensure_server(&state, &session, progress.clone()).await? else {
                    return Err(IdeError::unavailable(
                        "Reopening an SSH project in its dev container needs a Linux host.",
                    ));
                };
                progress(RemoteStage::Container, None);
                require_ssh_trust(&state.host.trust, ssh, folder, config)?;
                // Only a window that lost its connection still holds this target.
                let reattach = state.remote_dev.get(&label).filter(|c| c.target == target);
                let request = ide_host::devcontainer_ssh::Request {
                    folder: folder.into(),
                    config: config.clone(),
                    replace,
                    reattach: reattach.and_then(|c| c.exec.as_ref().map(|exec| exec.up().clone())),
                };
                let opening = crate::remote_container::connect_over_ssh(
                    &session, &host, &server, &request, handler, &tail, &progress,
                );
                // Dropped, it closes its channel, and with that the start on the host ends.
                tokio::select! {
                    biased;
                    () = state.remote_dev.superseded(&label, attempt) => Err(IdeError::cancelled()),
                    opened = opening => opened,
                }
            };
            let (peer, opened, run) = attach.await.inspect_err(|e| {
                if e.kind == ide_core::error::ErrorKind::TimedOut {
                    state.ssh.forget(ssh, &session);
                }
            })?;
            path = opened.up.folder;
            ports = opened.ports;
            secrets_host = None;
            // Only port forwards hold the SSH session. File access goes into the container.
            exec = Some(Arc::new(run));
            (peer, None, host.clone(), format!("Dev Container: {host}"))
        }
        RemoteTarget::Iroh { host: host_id } => {
            progress(RemoteStage::Starting, None);
            secrets_host = Some(format!("iroh:{host_id}"));
            let (conn, name, send, recv) =
                tokio::time::timeout(OPEN_TIMEOUT, state.iroh.open_rpc(host_id)).await.map_err(open_timeout)??;
            iroh_conn = Some(conn);
            let peer = Peer::connect(recv, send, handler);
            (peer, None, name.clone(), format!("P2P: {name}"))
        }
    };
    let client = format!("{}.{label}", desktop_id(&state));
    let info = initialize_server(&peer, &client, &host, &tail).await.map_err(|e| match &target {
        RemoteTarget::SshDevContainer { .. } if peer.is_closed() && tail.text().is_empty() => {
            crate::remote_container::connection_lost(&host)
        }
        _ => e,
    })?;
    if let Some(expected) = expected {
        let actual = host_instance(&peer).await.inspect_err(|_| peer.kill())?;
        if actual != expected {
            peer.kill();
            return Err(IdeError::invalid("SSH and P2P connections must use the same running OpenIDEA server."));
        }
    }
    let commands: Vec<String> = crate::commands::routed().into_iter().map(str::to_owned).collect();
    let root = project_folder(&path, &info.home, &info.os);
    progress(RemoteStage::Opening, None);
    let call =
        Invoke { window: SERVER_WINDOW.into(), cmd: "open_project".into(), args: serde_json::json!({ "path": root }) };
    let project: ide_host::ops::project::ProjectInfo = open_request(&peer, "invoke", call, OPEN_TIMEOUT).await?;
    // As the server resolved it (symlinks, a trailing `/`): the frontend compares it with the project's.
    let root = serde_json::to_value(&project.root).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or(root);
    if !server_path(&root, &info.os) {
        return Err(IdeError::invalid(format!("openidea-server opened an unexpected project folder: {root}")));
    }
    let server_mismatch = if matches!(target, RemoteTarget::Iroh { .. }) {
        let local_data = state.local_data_dir.clone();
        let info_for_check = info.clone();
        tokio::task::spawn_blocking(move || detect_iroh_server_mismatch(&local_data, &info_for_check))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    let connection = Arc::new(Connection {
        peer,
        stopping: AtomicBool::new(false),
        taken_over: taken_over.clone(),
        idle_policy: info.idle_policy,
        target: target.clone(),
        root: root.clone(),
        display_name: project.display_name.clone(),
        host: host.clone(),
        home: info.home.clone(),
        secrets_host,
        os: info.os.clone(),
        server_arch: info.arch.clone(),
        server_version: info.version.clone(),
        server_mismatch: server_mismatch.clone(),
        commands: commands.clone(),
        channels,
        settings_dialogs: SettingsDialogs::default(),
        next_channel: std::sync::atomic::AtomicU64::new(1),
        phones: Mutex::default(),
        session,
        iroh: iroh_conn,
        forwards: Mutex::new(Vec::new()),
        web_forwards: Mutex::new(Vec::new()),
        client_id: client,
        plugin_sync_lock: tokio::sync::Mutex::new(()),
        failed_plugin_digests: Mutex::new(HashMap::new()),
        exec,
        _attached: attached,
    });
    let _ = connection_slot.set(Arc::downgrade(&connection));
    forward_configured_ports(&connection, ports).await;
    if let RemoteTarget::DevContainer { folder, .. } = &target
        && state.global_settings.read_effective(|s| s.vcs.git.share_with_containers)
    {
        let lent = tokio::time::timeout(Duration::from_secs(5), lend_git_identity(&connection.peer, folder)).await;
        if !matches!(lent, Ok(Ok(()))) {
            tracing::warn!("Git name and email for the dev container: {lent:?}");
        }
    }
    if !state.remote_dev.publish(&label, attempt, connection.clone()) {
        tracing::debug!("{label}: remote connection superseded");
        connection.peer.kill();
        connection.close_forwards();
        return Err(IdeError::cancelled());
    }
    let _ = window.set_title(&format!("{} [{title_tag}]", project.display_name));
    crate::mobile::remote_connected(window.app_handle(), &connection);
    state.host.close_project(&label);
    state.host.mcp_reports.set_remote(&label, std::path::PathBuf::from(&connection.root));
    if let Err(error) = crate::window_groups::ensure_merged_into_existing(window.app_handle(), &label) {
        tracing::warn!(%error, "cannot merge remote project window into existing window");
    }
    crate::window_groups::notify_changed(window.app_handle());
    let weak = Arc::downgrade(&connection);
    let peer = connection.peer.clone();
    let auth_plugins = state.plugins.clone();
    let auth_window = label.clone();
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        peer.closed().await;
        if let Some(connection) = weak.upgrade() {
            crate::mobile::remote_closed(&app, &connection);
        }
        let current = app.state::<AppState>().remote_dev.get(&auth_window);
        if current.is_none() {
            auth_plugins.forget_remote_loopbacks(&auth_window);
        }
        let Some(connection) = weak.upgrade() else { return };
        connection.close_forwards();
        // Still the window's connection: not a disconnect or a replacement. If a replacement attempt
        // is currently in flight, defer the notification until it settles (discarding if it
        // succeeds, or firing if the replacement fails and leaves this dead connection active).
        if current.is_some_and(|c| Arc::ptr_eq(&c, &connection)) {
            let emit_loss = {
                let app = app.clone();
                let auth_window = auth_window.clone();
                let auth_plugins = auth_plugins.clone();
                let connection = connection.clone();
                let taken_over = taken_over.clone();
                Box::new(move || {
                    tauri::async_runtime::spawn(async move {
                        let current = app.state::<AppState>().remote_dev.get(&auth_window);
                        if !current.is_some_and(|c| Arc::ptr_eq(&c, &connection)) {
                            return;
                        }
                        auth_plugins.forget_remote_loopbacks(&auth_window);
                        if !connection.stopping.load(Ordering::Acquire) || taken_over.load(Ordering::Acquire) {
                            let taken_over = taken_over.load(Ordering::Acquire);
                            let local_data_dir = app.state::<AppState>().host.local_data_dir.clone();
                            let oom = if !taken_over {
                                inspect_devcontainer_oom(&connection, &local_data_dir).await
                            } else {
                                None
                            };
                            let current = app.state::<AppState>().remote_dev.get(&auth_window);
                            if !current.is_some_and(|c| Arc::ptr_eq(&c, &connection)) {
                                return;
                            }
                            tracing::info!(
                                host = connection.host,
                                taken_over,
                                oom_killed = oom.is_some(),
                                "remote backend disconnected"
                            );
                            TauriSink { app, window: Some(auth_window) }.emit(
                                ide_core::IdeEvent::RemoteConnectionLost {
                                    host: connection.host.clone(),
                                    taken_over,
                                    oom_message: oom.as_ref().map(|o| o.message.clone()),
                                    oom_config_path: oom.and_then(|o| o.config_path),
                                },
                            );
                        }
                    });
                })
            };
            app.state::<AppState>().remote_dev.defer_or_notify_loss(&auth_window, connection, emit_loss);
        }
    });
    let plugins = state.plugins.clone();
    let remote_keys: std::collections::BTreeSet<String> =
        state.remote_dev.all().into_iter().map(|(_, c)| c.project_key()).collect();
    tauri::async_runtime::spawn(async move {
        let p = plugins.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || p.set_remote_projects(remote_keys)).await;
        sync_plugin_languages(&plugins, &connection, &label).await;
        sync_plugin_packages(&plugins, &connection, &label).await;
    });
    if let Err(error) = crate::window_groups::persist(window.app_handle()).await {
        tracing::warn!(%error, "cannot save window session after opening remote project");
    }
    Ok(RemoteProject {
        target,
        root,
        host,
        server_version: info.version,
        os: info.os,
        idle_policy: info.idle_policy,
        server_mismatch,
        commands,
        project,
    })
}

/// Sends the desktop's plugin languages and `languageServers` entries, with
/// the programs granted to them, to the window's server: `Workspace`
/// contributions take effect where the project is. A server without the
/// command answers an error, which is logged.
pub async fn sync_plugin_languages(plugins: &ide_host::plugins::PluginHost, c: &Connection, _window: &str) {
    use ide_host::plugins::remote::{SYNC_COMMAND, SyncReport};
    let call = Invoke {
        window: SERVER_WINDOW.to_owned(),
        cmd: SYNC_COMMAND.into(),
        args: serde_json::json!({
            "languages": plugins.remote_languages_for(Some(&c.project_key())),
            "servers": plugins.remote_servers_for(Some(&c.project_key())),
        }),
    };
    match c.peer.request::<_, SyncReport>("invoke", call, None).await {
        Ok(report) => {
            for program in &report.unresolved {
                tracing::info!("{}: plugin program {program} is not installed", c.host);
            }
            for rejected in &report.rejected {
                tracing::warn!("{}: plugin language rejected: {rejected}", c.host);
            }
        }
        Err(e) => tracing::warn!("{}: syncing plugin languages: {e}", c.host),
    }
}

/// Largest base64-encoded plugin package uploaded automatically over n0's rate-limited public
/// iroh relay (~384 KB raw). Direct P2P, SSH, and custom `OPENIDEA_IROH_RELAY_URL` relays have
/// no such cap.
const PUBLIC_RELAY_PLUGIN_MAX_BYTES: usize = 512 * 1024;

/// Opens a short-lived dedicated QUIC bi-stream for bulk background plugin uploads so multi-MB
/// JSON-RPC payloads never head-of-line block interactive file/terminal RPCs on `c.peer`.
async fn open_iroh_plugin_sync_peer(c: &Connection) -> Option<Peer> {
    let quic = c.iroh.as_ref()?;
    let (send, recv) = ide_pair::open_rpc_stream(quic).await.ok()?;
    let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
    let sync_client = format!("{}-plugin-sync", c.client_id);
    let init = peer
        .request::<_, ServerInfo>(
            "initialize",
            serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": sync_client }),
            None,
        )
        .await;
    if init.is_err() {
        peer.kill();
        return None;
    }
    let attach = Invoke {
        window: SERVER_WINDOW.into(),
        cmd: "open_project".into(),
        args: serde_json::json!({ "path": c.root }),
    };
    if peer.request::<_, Value>("invoke", attach, None).await.is_err() {
        peer.kill();
        return None;
    }
    Some(peer)
}

/// Sends the desktop's live code plugins to the window's server, which runs
/// them next to the project: digests and grants first,
/// then the files of the packages the server lacks, one per request.
///
/// Serialized per connection, skips unchanged digests that already failed on this connection,
/// avoids saturating n0's rate-limited public iroh relay with bulk uploads, and isolates
/// iroh uploads onto a dedicated background QUIC bi-stream to prevent head-of-line blocking
/// interactive file and terminal traffic.
pub async fn sync_plugin_packages(plugins: &Arc<ide_host::plugins::PluginHost>, c: &Connection, _window: &str) {
    use ide_host::plugins::remote_host::{PackageSyncReport, SYNC_PACKAGES};
    let _sync_guard = c.plugin_sync_lock.lock().await;
    if c.peer.is_closed() {
        return;
    }
    let host = plugins.clone();
    let project_key = c.project_key();
    let Ok(packages) = tauri::async_runtime::spawn_blocking(move || host.remote_packages_for(Some(&project_key))).await
    else {
        return;
    };
    let digests: HashMap<String, String> = packages.iter().map(|p| (p.id.clone(), p.digest.clone())).collect();
    let sync = |files: serde_json::Value| Invoke {
        window: SERVER_WINDOW.to_owned(),
        cmd: SYNC_PACKAGES.into(),
        args: serde_json::json!({ "packages": packages, "files": files }),
    };
    let report: PackageSyncReport = match c.peer.request("invoke", sync(Value::Null), None).await {
        Ok(r) => r,
        Err(e) => return tracing::warn!("{}: syncing plugins: {e}", c.host),
    };
    let mut failed = report.failed;
    let missing: Vec<String> = report
        .missing
        .into_iter()
        .filter(|id| {
            let digest = digests.get(id).map(String::as_str);
            !digest.is_some_and(|d| c.failed_plugin_digests.lock().get(id).is_some_and(|prev| prev == d))
        })
        .collect();
    if missing.is_empty() {
        for f in failed {
            tracing::warn!("{}: plugin not available remotely: {f}", c.host);
        }
        return;
    }

    let on_public_relay = c.iroh.as_ref().is_some_and(|q| ide_pair::link_summary(q).relayed)
        && !std::env::var("OPENIDEA_IROH_RELAY_URL").ok().is_some_and(|v| !v.trim().is_empty());
    let mut to_upload = Vec::new();
    for id in missing {
        let host = plugins.clone();
        let pid = id.clone();
        let files = match tauri::async_runtime::spawn_blocking(move || host.remote_package_files(&pid)).await {
            Ok(Ok(files)) => files,
            Ok(Err(e)) => {
                if let Some(d) = digests.get(&id) {
                    c.failed_plugin_digests.lock().insert(id.clone(), d.clone());
                }
                failed.push(format!("{id}: {e}"));
                continue;
            }
            Err(e) => {
                failed.push(format!("{id}: {e}"));
                continue;
            }
        };
        let encoded_bytes: usize = files.iter().map(|f| f.data.len()).sum();
        if on_public_relay && encoded_bytes > PUBLIC_RELAY_PLUGIN_MAX_BYTES {
            if let Some(d) = digests.get(&id) {
                c.failed_plugin_digests.lock().insert(id.clone(), d.clone());
            }
            tracing::warn!(
                "{}: skipping automatic upload of plugin {id} (~{} KB) over public iroh relay to avoid rate-limit \
                 throttling; install it via SSH, direct P2P, or a custom OPENIDEA_IROH_RELAY_URL",
                c.host,
                encoded_bytes / 1024
            );
            continue;
        }
        to_upload.push((id, files));
    }

    if !to_upload.is_empty() {
        let bg_peer = open_iroh_plugin_sync_peer(c).await;
        let upload_peer = bg_peer.as_ref().unwrap_or(&c.peer);
        for (id, files) in to_upload {
            let prefix = format!("{id}:");
            match upload_peer
                .request::<_, PackageSyncReport>("invoke", sync(serde_json::json!({ (id.clone()): files })), None)
                .await
            {
                Ok(r) => {
                    if r.failed.iter().any(|entry| entry.starts_with(&prefix)) {
                        if let Some(d) = digests.get(&id) {
                            c.failed_plugin_digests.lock().insert(id.clone(), d.clone());
                        }
                    } else {
                        c.failed_plugin_digests.lock().remove(&id);
                    }
                    failed.extend(r.failed);
                }
                Err(e) => {
                    if let Some(d) = digests.get(&id) {
                        c.failed_plugin_digests.lock().insert(id.clone(), d.clone());
                    }
                    failed.push(format!("{id}: {e}"));
                }
            }
        }
        if let Some(peer) = bg_peer {
            peer.kill();
        }
    }
    for f in failed {
        tracing::warn!("{}: plugin not available remotely: {f}", c.host);
    }
}

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSession {
    pub target: RemoteTarget,
    pub root: String,
    pub host: String,
    /// `linux`, `macos` or `windows`: the OS the project's commands run on.
    pub os: String,
    pub commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_policy: Option<RemoteIdlePolicy>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub taken_over: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_mismatch: Option<RemoteServerMismatch>,
}

/// The remote session of this window (a settings window: its parent's), if any.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_current(window: Window, state: State<'_, AppState>) -> Option<RemoteSession> {
    let c = state.remote_dev.get(AppState::owner_window(window.label()))?;
    Some(c.snapshot())
}

/// Compares `hostRequirements` (`cpus`, `memory`, `storage`) in a local folder's `devcontainer.json`
/// with this machine and the local Docker VM before building or starting the container.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_check_requirements(
    folder: String,
    config: String,
) -> IdeResult<ide_host::ops::devcontainer::HostRequirementsCheck> {
    tokio::task::spawn_blocking(move || {
        ide_host::ops::devcontainer::check_requirements(
            std::path::Path::new(&folder),
            &config,
            &ide_docker::DockerEndpoint::Default,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// The dev container of a local folder when its configuration changed since the IDE built it:
/// opening the folder starts the old container as it is.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_config_change(
    state: State<'_, AppState>,
    folder: String,
    config: String,
) -> IdeResult<Option<ide_host::devcontainer_built::DevContainerConfigChange>> {
    let data_dir = state.host.local_data_dir.clone();
    tokio::task::spawn_blocking(move || {
        ide_host::devcontainer_built::config_change(
            &data_dir,
            &ide_docker::DockerEndpoint::Default,
            std::path::Path::new(&folder),
            &config,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Removes `container`, the dev container of a local folder, so that opening the folder builds
/// a new one. Refused while a window is open in it.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_remove(
    state: State<'_, AppState>,
    folder: String,
    config: String,
    container: String,
) -> IdeResult<()> {
    let (data_dir, folder) = (state.host.local_data_dir.clone(), std::path::PathBuf::from(folder));
    if !state.host.trust.trusted(&folder).unwrap_or(false) {
        return Err(IdeError::unavailable(format!("Trust {} before rebuilding its container.", folder.display())));
    }
    if state.host.dev_containers_attached.contains(&container) {
        return Err(IdeError::unavailable("The dev container is open in a window. Close that window to rebuild it."));
    }
    tokio::task::spawn_blocking(move || {
        ide_host::devcontainer_built::remove_container(
            &data_dir,
            &ide_docker::DockerEndpoint::Default,
            &folder,
            &config,
            &container,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Live limits, `docker stats` usage, configured limits, local override, pending limit removals,
/// and OOM state for a dev container window. Runs on the desktop where the local Docker daemon
/// lives; returns `None` for SSH / WSL windows.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_resources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Option<ide_host::ops::devcontainer::DevContainerResourceStatus>> {
    let Some(c) = state.remote_dev.get(AppState::owner_window(window.label())) else {
        return Ok(None);
    };
    let RemoteTarget::DevContainer { folder, config } = c.target.clone() else {
        return Ok(None);
    };
    let container_id = c.exec.as_ref().map(|e| e.container().to_owned());
    let local_data_dir = state.host.local_data_dir.clone();
    let status = tokio::task::spawn_blocking(move || {
        ide_host::ops::devcontainer::inspect_status(
            &local_data_dir,
            &ide_docker::DockerEndpoint::Default,
            std::path::Path::new(&folder),
            &config,
            container_id.as_deref(),
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;
    Ok(Some(status))
}

/// Read or change local storage for the connected configuration. Never accept a
/// folder, a home directory or volume names from the webview.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_storage(
    window: Window,
    state: State<'_, AppState>,
    enabled: Option<bool>,
    remove: bool,
) -> IdeResult<bool> {
    use ide_host::devcontainer_storage::{can_remove, saved_home, set_home};
    use ide_host::ops::devcontainer::{project_override_key, remove_storage};

    let label = AppState::owner_window(window.label());
    let c = state.remote_dev.get(label).ok_or_else(|| IdeError::unavailable("Remote project is disconnected"))?;
    let RemoteTarget::DevContainer { folder, config } = c.target.clone() else {
        return Err(IdeError::invalid("Storage requires a dev container window."));
    };
    let home = c.home.clone();
    let data = state.host.local_data_dir.clone();
    tokio::task::spawn_blocking(move || {
        static CHANGES: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = CHANGES.lock().map_err(|e| IdeError::internal(e.to_string()))?;
        let folder = std::path::Path::new(&folder);
        let key = project_override_key(folder, &config);
        let failure = |e: std::io::Error| IdeError::internal(e.to_string());
        if remove {
            if enabled.is_some() || !can_remove(&data, &key).map_err(failure)? {
                return Err(IdeError::invalid("Turn off storage before removing volumes."));
            }
            remove_storage(&key, &ide_docker::DockerEndpoint::Default)?;
        } else if let Some(enabled) = enabled {
            set_home(&data, &key, enabled.then_some(home.as_str())).map_err(failure)?;
        }
        Ok(saved_home(&data, &key).map_err(failure)?.is_some())
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Saves (or clears, when both are `None`) the per-project, per-machine local resource limit
/// override and applies any positive limit changes live via `docker update` without touching
/// `devcontainer.json` or Docker Compose files.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_devcontainer_set_limits(
    window: Window,
    state: State<'_, AppState>,
    cpus: Option<f64>,
    memory_bytes: Option<u64>,
) -> IdeResult<ide_host::ops::devcontainer::DevContainerResourceStatus> {
    let label = AppState::owner_window(window.label());
    let c = state.remote_dev.get(label).ok_or_else(|| IdeError::unavailable("Remote project is disconnected"))?;
    let RemoteTarget::DevContainer { folder, config } = c.target.clone() else {
        return Err(IdeError::invalid("Resource limits can only be changed for a dev container window."));
    };
    let container_id = c.exec.as_ref().map(|e| e.container().to_owned());
    let local_data_dir = state.host.local_data_dir.clone();
    tokio::task::spawn_blocking(move || {
        ide_host::ops::devcontainer::set_limits(
            &local_data_dir,
            &ide_docker::DockerEndpoint::Default,
            std::path::Path::new(&folder),
            &config,
            container_id.as_deref(),
            cpus,
            memory_bytes,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Checks Docker's OOM flag after a disconnect, retrying once if the container is still running.
async fn inspect_devcontainer_oom(
    c: &Connection,
    local_data_dir: &std::path::Path,
) -> Option<ide_host::ops::devcontainer::DevContainerOomReport> {
    let RemoteTarget::DevContainer { folder, config } = &c.target else { return None };
    let container_id = c.exec.as_ref()?.container().to_owned();
    let folder = std::path::PathBuf::from(folder);
    let config = config.clone();
    let local_data = local_data_dir.to_path_buf();
    for attempt in 0..2 {
        if attempt == 1 {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let f = folder.clone();
        let cfg = config.clone();
        let cid = container_id.clone();
        let ld = local_data.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let inspected = ide_docker::container_resource_inspect(&ide_docker::DockerEndpoint::Default, &cid).ok();
            let running = inspected.as_ref().is_some_and(|i| i.oom.running);
            let report = ide_host::ops::devcontainer::inspect_container_oom(
                &ld,
                &ide_docker::DockerEndpoint::Default,
                &f,
                &cfg,
                &cid,
            );
            (running, report)
        })
        .await
        .ok()?;
        if let Some(report) = outcome.1 {
            return Some(report);
        }
        if !outcome.0 {
            return None;
        }
    }
    None
}

/// This machine's trust decision for the window's remote project (see [`Connection::authorize`]).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_trust_status(window: Window, state: State<'_, AppState>) -> IdeResult<ide_host::trust::TrustStatus> {
    let c = connection(&window, &state)?;
    let decision = c.trusted_here(&state.host.trust);
    Ok(ide_host::trust::TrustStatus {
        root: c.root.clone().into(),
        trusted: decision == Some(true),
        decided: decision.is_some(),
    })
}

/// Records the user's trust decision for the window's remote project on this machine.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_trust_set(window: Window, state: State<'_, AppState>, trusted: bool, folder: bool) -> IdeResult<()> {
    let c = connection(&window, &state)?;
    state.host.trust.decide_remote(&c.target_key(), &c.root, trusted, folder)?;
    if trusted {
        let plugins = state.plugins.clone();
        let label = AppState::owner_window(window.label()).to_owned();
        let remote_keys: std::collections::BTreeSet<String> =
            state.remote_dev.all().into_iter().map(|(_, c)| c.project_key()).collect();
        tauri::async_runtime::spawn(async move {
            let p = plugins.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || p.set_remote_projects(remote_keys)).await;
            sync_plugin_languages(&plugins, &c, &label).await;
            sync_plugin_packages(&plugins, &c, &label).await;
        });
    }
    Ok(())
}

/// Forgets a trusted folder of the window's remote host on this machine.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_trust_remove_location(window: Window, state: State<'_, AppState>, folder: String) -> IdeResult<()> {
    let c = connection(&window, &state)?;
    state.host.trust.remove_remote_location(&c.target_key(), &folder)
}

/// A port of the remote host reachable on this machine at `localhost:local_port`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedPort {
    pub remote_port: u16,
    pub local_port: u16,
    /// The host the port belongs to, as a dev container reaches it (a Compose service from
    /// `forwardPorts`); `None` for the remote host itself.
    pub host: Option<String>,
}

fn forwarded(c: &Connection) -> Vec<ForwardedPort> {
    c.forwards
        .lock()
        .iter()
        .map(|((host, remote), t)| ForwardedPort { remote_port: *remote, local_port: t.port(), host: host.clone() })
        .collect()
}

fn connection(window: &Window, state: &AppState) -> IdeResult<Arc<Connection>> {
    state
        .remote_dev
        .get(AppState::owner_window(window.label()))
        .ok_or_else(|| IdeError::unavailable("This window is not connected to a remote host"))
}

/// The remote ports this window forwards to this machine.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub fn remote_forwarded_ports(window: Window, state: State<'_, AppState>) -> Vec<ForwardedPort> {
    connection(&window, &state).map(|c| forwarded(&c)).unwrap_or_default()
}

/// Forwards `localhost:<remote_port>` of the remote host to the same port here when it is free,
/// else to a free one. Nothing needs to listen there yet; connections are opened per use.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_forward_port(
    window: Window,
    state: State<'_, AppState>,
    remote_port: u16,
) -> IdeResult<ForwardedPort> {
    if remote_port == 0 {
        return Err(IdeError::invalid("Port must be between 1 and 65535"));
    }
    let c = connection(&window, &state)?;
    if let Some(p) = forwarded(&c).into_iter().find(|p| p.host.is_none() && p.remote_port == remote_port) {
        return Ok(p);
    }
    let tunnel = open_forward(&c, None, remote_port).await?;
    let port = ForwardedPort { remote_port, local_port: tunnel.port(), host: None };
    let mut forwards = c.forwards.lock();
    if c.peer.is_closed() {
        return Err(IdeError::cancelled());
    }
    if let Some(existing) = forwards.iter().find(|(key, _)| *key == (None, remote_port)) {
        return Ok(ForwardedPort { remote_port, local_port: existing.1.port(), host: None });
    }
    forwards.push(((None, remote_port), tunnel));
    Ok(port)
}

/// How a remote port reaches this machine: through the SSH connection, an exec-based
/// container tunnel, or — for WSL — nothing, the distribution's `localhost` being this
/// machine's. `None`: not reachable (another host only from a dev container).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ForwardRoute {
    Ssh,
    Container,
    Iroh,
    Wsl,
}

fn forward_route(target: &RemoteTarget, host: Option<&str>) -> Option<ForwardRoute> {
    match (target, host) {
        (RemoteTarget::Ssh { .. }, None) => Some(ForwardRoute::Ssh),
        (RemoteTarget::Ssh { .. }, Some(_)) => None,
        (RemoteTarget::DevContainer { .. } | RemoteTarget::SshDevContainer { .. }, _) => Some(ForwardRoute::Container),
        (RemoteTarget::Iroh { .. }, None) => Some(ForwardRoute::Iroh),
        (RemoteTarget::Iroh { .. }, Some(_)) => None,
        (RemoteTarget::Wsl { .. }, None) => Some(ForwardRoute::Wsl),
        (RemoteTarget::Wsl { .. }, Some(_)) => None,
    }
}

/// Forwards `remote_port` of `host` (`None`: the remote host itself) to the same local port
/// when it is free, else to a free one. A WSL distribution shares this machine's loopback, so
/// its port is already reachable on the same port here. Another host is reached from a dev
/// container only.
async fn open_forward(c: &Connection, host: Option<&str>, remote_port: u16) -> IdeResult<Forward> {
    let unsupported = || IdeError::unavailable("Forwarding ports is not supported here yet");
    match forward_route(&c.target, host) {
        Some(ForwardRoute::Ssh) => {
            let session = c.session.clone().ok_or_else(unsupported)?;
            let tunnel = ide_ssh::Tunnel::listen_on(session, Some(remote_port), "localhost", remote_port).await?;
            Ok(Forward::Ssh(tunnel))
        }
        Some(ForwardRoute::Container) => {
            let exec = c.exec.clone().ok_or_else(unsupported)?;
            let host = host.unwrap_or("localhost");
            Ok(Forward::Container(
                ide_remote::container_tunnel::Tunnel::listen(exec, remote_port, host, remote_port).await?,
            ))
        }
        Some(ForwardRoute::Iroh) => {
            let conn = c.iroh.clone().ok_or_else(unsupported)?;
            let tunnel =
                crate::remote_iroh::IrohTunnel::listen(conn, Some(remote_port), "127.0.0.1", remote_port).await?;
            Ok(Forward::Iroh(tunnel))
        }
        Some(ForwardRoute::Wsl) => Ok(Forward::Wsl(remote_port)),
        None => Err(unsupported()),
    }
}

/// `web_url` answers with the remote host's built-in web server, on its loopback: the URL's
/// port is forwarded here. A WSL distribution shares this machine's loopback already.
async fn forward_web_url(c: &Connection, url: &str) -> IdeResult<String> {
    let Some((port, path)) = url.strip_prefix("http://127.0.0.1:").and_then(|rest| rest.split_once('/')) else {
        return Ok(url.to_owned());
    };
    let Ok(remote) = port.parse::<u16>() else { return Ok(url.to_owned()) };
    let existing = c.web_forwards.lock().iter().find(|(p, _)| *p == remote).map(|(_, f)| f.port());
    let local = match existing {
        Some(local) => local,
        None => {
            let forward = if let Some(session) = c.session.clone() {
                Forward::Ssh(ide_ssh::Tunnel::listen_on(session, Some(remote), "127.0.0.1", remote).await?)
            } else if let Some(exec) = c.exec.clone() {
                Forward::Container(
                    ide_remote::container_tunnel::Tunnel::listen(exec, remote, "127.0.0.1", remote).await?,
                )
            } else if let Some(conn) = c.iroh.clone() {
                Forward::Iroh(crate::remote_iroh::IrohTunnel::listen(conn, Some(remote), "127.0.0.1", remote).await?)
            } else {
                return Ok(url.to_owned());
            };
            let local = forward.port();
            c.web_forwards.lock().push((remote, forward));
            // Lost while the port was opened: nobody closes it any more.
            if c.peer.is_closed() {
                c.close_forwards();
                return Err(IdeError::unavailable("Remote project is disconnected"));
            }
            local
        }
    };
    Ok(format!("http://127.0.0.1:{local}/{path}"))
}

/// Whose turn it is in each project, whichever window asks.
static GIT_TURNS: std::sync::LazyLock<Turns> = std::sync::LazyLock::new(Default::default);

/// Gives the container this computer's Git name and email, for what it doesn't say itself.
async fn lend_git_identity(peer: &Peer, folder: &str) -> Result<(), String> {
    let (folder, stop) = (std::path::PathBuf::from(folder), ide_core::CancellationToken::new());
    let _stop = stop.clone().drop_guard();
    let identity = tokio::task::spawn_blocking(move || ide_vcs::user_identity(&folder, &stop)).await;
    let identity = identity.map_err(|e| e.to_string())?.map_err(|e| e.message)?;
    peer.request::<_, Value>(GIT_IDENTITY, identity, None).await.map(drop).map_err(|e| e.to_string())
}

/// Forwards the `forwardPorts` of the dev container's configuration.
async fn forward_configured_ports(c: &Connection, ports: Vec<ForwardKey>) {
    for key in ports {
        if c.forwards.lock().iter().any(|(forwarded, _)| *forwarded == key) {
            continue;
        }
        let (host, remote_port) = &key;
        match open_forward(c, host.as_deref(), *remote_port).await {
            Ok(tunnel) => c.forwards.lock().push((key, tunnel)),
            Err(e) => {
                tracing::warn!("{}: cannot forward {}:{remote_port}: {e}", c.host, host.as_deref().unwrap_or("port"))
            }
        }
    }
}

/// Stops forwarding `remote_port` of `host` (`None`: the remote host itself).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_stop_forwarding(
    window: Window,
    state: State<'_, AppState>,
    remote_port: u16,
    host: Option<String>,
) -> IdeResult<()> {
    let c = connection(&window, &state)?;
    let key = (host, remote_port);
    let tunnel = {
        let mut forwards = c.forwards.lock();
        forwards.iter().position(|(forwarded, _)| *forwarded == key).map(|index| forwards.remove(index).1)
    };
    if let Some(Forward::Container(tunnel)) = tunnel {
        tunnel.close().await;
    }
    Ok(())
}

/// Cancels an in-flight `remote_connect` attempt without dropping an already-active remote session.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_cancel_connect(window: Window, state: State<'_, AppState>) {
    state.remote_dev.cancel(AppState::owner_window(window.label()));
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn remote_disconnect(window: Window, state: State<'_, AppState>) {
    state.host.mcp_reports.remove_remote(AppState::owner_window(window.label()));
    state.remote_dev.disconnect(AppState::owner_window(window.label()));
    let plugins = state.plugins.clone();
    let remote_keys: std::collections::BTreeSet<String> =
        state.remote_dev.all().into_iter().map(|(_, c)| c.project_key()).collect();
    tauri::async_runtime::spawn_blocking(move || plugins.set_remote_projects(remote_keys));
    state.mobile.projects_changed();
    crate::window_groups::notify_changed(window.app_handle());
}

/// Stops this window's remote project on its `openidea-server`, terminating its terminals, runs,
/// language servers and agent sessions, then disconnects. The server exits when it has nothing
/// else to serve: no other window's project, and no paired phone it lets in.
///
/// Returns once the daemon accepts the request: from then on it refuses every command and
/// finishes stopping its processes on its own, which can take longer than the window should wait.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_stop_backend(window: Window, state: State<'_, AppState>) -> IdeResult<()> {
    let label = AppState::owner_window(window.label()).to_owned();
    let c = connection(&window, &state)?;
    if c.stopping.swap(true, Ordering::AcqRel) {
        return Err(IdeError::unavailable("The remote backend is already stopping"));
    }
    let result =
        tokio::time::timeout(Duration::from_secs(10), c.peer.request::<_, Value>("shutdown", Value::Null, None))
            .await
            .map_err(|_| IdeError::unavailable("The remote backend did not respond to the shutdown request"))
            .and_then(|reply| reply.map_err(ide_host::rpc::error_from_reply));
    if result.is_err() {
        c.stopping.store(false, Ordering::Release);
    }
    result?;
    {
        let mut connections = state.remote_dev.windows.lock();
        if connections.get(&label).is_some_and(|current| Arc::ptr_eq(current, &c)) {
            connections.remove(&label);
            state.host.mcp_reports.remove_remote(&label);
        }
    }
    c.peer.kill();
    c.close_forwards();
    crate::window_groups::notify_changed(window.app_handle());
    Ok(())
}

/// How an active P2P host's `openidea-server` was updated.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RemoteUpgradeMethod {
    /// Downloaded and verified directly from GitHub/CNB releases on the remote host.
    Release,
    /// Streamed from this desktop's local/cached binary over a dedicated P2P QUIC stream.
    Upload,
    /// Installed and restarted in the background through the host's linked SSH configuration.
    Ssh,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpgradeResult {
    pub version: String,
    pub build: String,
    pub method: RemoteUpgradeMethod,
}

const P2P_UPGRADE_CHUNK_BYTES: usize = 256 * 1024;
const P2P_UPGRADE_RECONNECT_TIMEOUT: Duration = Duration::from_secs(25);
const DOGFOOD_MARKER_FILE: &str = ".dogfood-build-id";

fn has_local_server_override(local_data_dir: &std::path::Path, version: &str, os: &str, arch: &str) -> bool {
    if local_server_binary(os, arch).is_some() {
        return true;
    }
    let cached = ide_tools::server::cached_path(local_data_dir, version, os, arch);
    cached.is_file() && cached.parent().is_some_and(|dir| dir.join(DOGFOOD_MARKER_FILE).is_file())
}

fn is_missing_remote_command(e: &IdeError) -> bool {
    e.message.contains("is not available remotely")
}

async fn open_iroh_upgrade_peer(c: &Connection) -> IdeResult<Peer> {
    let quic =
        c.iroh.as_ref().ok_or_else(|| IdeError::unavailable("P2P connection is not available for server upgrade"))?;
    let (send, recv) = ide_pair::open_rpc_stream(quic)
        .await
        .map_err(|e| IdeError::unavailable(format!("cannot open upgrade stream to {}: {e}", c.host)))?;
    let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
    let upgrade_client = format!("{}-upgrade", c.client_id);
    if let Err(e) = peer
        .request::<_, ServerInfo>(
            "initialize",
            serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": upgrade_client }),
            None,
        )
        .await
    {
        peer.kill();
        return Err(ide_host::rpc::error_from_reply(e));
    }
    Ok(peer)
}

async fn upgrade_over_p2p_release(state: &AppState, c: &Connection, app_version: &str) -> IdeResult<(String, String)> {
    let source = server_release_source(state);
    let peer = open_iroh_upgrade_peer(c).await?;
    let call = Invoke {
        window: SERVER_WINDOW.into(),
        cmd: "host_upgrade_release".into(),
        args: serde_json::json!({
            "version": app_version,
            "preferMirror": source.prefer_mirror,
            "updaterPubkey": source.updater_pubkey,
        }),
    };
    let reply = tokio::time::timeout(Duration::from_secs(300), peer.request::<_, Value>("invoke", call, None))
        .await
        .map_err(|_| {
            IdeError::new(
                ide_core::error::ErrorKind::TimedOut,
                format!("Timed out downloading openidea-server on {}", c.host),
            )
        })
        .and_then(|r| r.map_err(ide_host::rpc::error_from_reply));
    peer.kill();
    let value = reply?;
    let version = value.get("version").and_then(Value::as_str).unwrap_or(app_version).to_owned();
    let build = value.get("build").and_then(Value::as_str).unwrap_or_default().to_owned();
    Ok((version, build))
}

async fn upgrade_over_p2p_upload(
    state: &AppState,
    c: &Connection,
    app_version: &str,
    progress: Arc<Progress>,
) -> IdeResult<(String, String)> {
    use base64::Engine as _;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write as _;

    let (local_path, expected_build, release_hash) =
        match local_server(state, app_version, &c.os, &c.server_arch, &[], progress.clone()).await? {
            LocalServer::Binary { path, build, release_hash } => (path, build, release_hash),
            LocalServer::Installed(_) => {
                return Err(IdeError::unavailable(format!(
                    "No local openidea-server {app_version} binary is available for {}-{}",
                    c.os, c.server_arch
                )));
            }
        };

    let peer = open_iroh_upgrade_peer(c).await?;
    let begin = Invoke {
        window: SERVER_WINDOW.into(),
        cmd: "host_upgrade_begin".into(),
        args: serde_json::json!({
            "version": app_version,
            "expectedBuild": expected_build,
            "compressed": true,
        }),
    };
    let begin_reply = match peer.request::<_, Value>("invoke", begin, None).await {
        Ok(v) => v,
        Err(e) => {
            peer.kill();
            return Err(ide_host::rpc::error_from_reply(e));
        }
    };
    let upload_id = begin_reply
        .get("uploadId")
        .and_then(Value::as_u64)
        .ok_or_else(|| IdeError::internal("remote host returned an invalid upload id"))?;

    progress(RemoteStage::Uploading, Some(0.0));
    let compressed = match tokio::task::spawn_blocking(move || -> IdeResult<Vec<u8>> {
        if let Some(hash) = release_hash
            && let Some(archive) = ide_tools::server::matching_archive(&local_path, hash)
        {
            return Ok(archive);
        }
        let raw = std::fs::read(&local_path)?;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&raw)?;
        Ok(encoder.finish()?)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))
    .and_then(|r| r)
    {
        Ok(bytes) => bytes,
        Err(e) => {
            let cancel = Invoke {
                window: SERVER_WINDOW.into(),
                cmd: "host_upgrade_cancel".into(),
                args: serde_json::json!({ "uploadId": upload_id }),
            };
            let _ = peer.request::<_, Value>("invoke", cancel, None).await;
            peer.kill();
            return Err(e);
        }
    };

    let total = compressed.len().max(1);
    let mut sent = 0usize;
    for chunk in compressed.chunks(P2P_UPGRADE_CHUNK_BYTES) {
        let data = base64::engine::general_purpose::STANDARD.encode(chunk);
        let call = Invoke {
            window: SERVER_WINDOW.into(),
            cmd: "host_upgrade_chunk".into(),
            args: serde_json::json!({ "uploadId": upload_id, "data": data }),
        };
        if let Err(e) = peer.request::<_, Value>("invoke", call, None).await {
            let cancel = Invoke {
                window: SERVER_WINDOW.into(),
                cmd: "host_upgrade_cancel".into(),
                args: serde_json::json!({ "uploadId": upload_id }),
            };
            let _ = peer.request::<_, Value>("invoke", cancel, None).await;
            peer.kill();
            return Err(ide_host::rpc::error_from_reply(e));
        }
        sent += chunk.len();
        progress(RemoteStage::Uploading, Some((sent as f64 / total as f64).min(1.0)));
    }

    progress(RemoteStage::Starting, None);
    let apply = Invoke {
        window: SERVER_WINDOW.into(),
        cmd: "host_upgrade_apply".into(),
        args: serde_json::json!({ "uploadId": upload_id }),
    };
    let apply_reply = tokio::time::timeout(Duration::from_secs(60), peer.request::<_, Value>("invoke", apply, None))
        .await
        .map_err(|_| {
            IdeError::new(
                ide_core::error::ErrorKind::TimedOut,
                format!("Timed out applying openidea-server update on {}", c.host),
            )
        })
        .and_then(|r| r.map_err(ide_host::rpc::error_from_reply));
    peer.kill();
    let value = apply_reply?;
    let version = value.get("version").and_then(Value::as_str).unwrap_or(app_version).to_owned();
    let build = value.get("build").and_then(Value::as_str).unwrap_or(&expected_build).to_owned();
    Ok((version, build))
}

async fn upgrade_via_linked_ssh(
    state: &AppState,
    ssh_id: &str,
    progress: Arc<Progress>,
) -> IdeResult<(String, String)> {
    let session = state.ssh.session(ssh_id).await?;
    let server = ensure_server(state, &session, progress.clone()).await?;
    progress(RemoteStage::Starting, None);
    // Without input the relay ends as soon as the new backend has answered.
    tokio::time::timeout(Duration::from_secs(45), session.exec_raw(&server.attach_command("~", true), None))
        .await
        .map_err(|_| {
            IdeError::new(
                ide_core::error::ErrorKind::TimedOut,
                format!("Timed out restarting openidea-server on {}", session.label()),
            )
        })??
        .into_stdout("restarting openidea-server")?;
    Ok((env!("CARGO_PKG_VERSION").to_owned(), server.build().to_owned()))
}

async fn wait_for_restarted_iroh_host(state: &AppState, host_id: &str, old_instance: Option<&str>) -> IdeResult<()> {
    let deadline = tokio::time::Instant::now() + P2P_UPGRADE_RECONNECT_TIMEOUT;
    let mut backoff = Duration::from_millis(250);
    let mut last_error = None;
    while tokio::time::Instant::now() < deadline {
        state.iroh.evict(host_id).await;
        match state.iroh.open_rpc(host_id).await {
            Ok((_conn, _name, send, recv)) => {
                let probe = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
                let ready = match tokio::time::timeout(
                    Duration::from_secs(5),
                    probe.request::<_, ServerInfo>(
                        "initialize",
                        serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": "upgrade-probe" }),
                        None,
                    ),
                )
                .await
                {
                    Ok(Ok(_)) => match host_instance(&probe).await {
                        Ok(instance) if old_instance != Some(instance.as_str()) => true,
                        Ok(_) => false,
                        Err(e) => {
                            last_error = Some(e.message);
                            false
                        }
                    },
                    Ok(Err(e)) => {
                        last_error = Some(ide_host::rpc::error_from_reply(e).message);
                        false
                    }
                    Err(_) => false,
                };
                probe.kill();
                if ready {
                    return Ok(());
                }
            }
            Err(e) => last_error = Some(e.message),
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(1));
    }
    Err(IdeError::new(
        ide_core::error::ErrorKind::TimedOut,
        format!(
            "openidea-server restarted, but did not become reachable over P2P in time{}",
            last_error.map(|e| format!(" ({e})")).unwrap_or_default()
        ),
    ))
}

/// Updates `openidea-server` on the active P2P (`iroh://`) remote host, restarts the daemon, and
/// waits until the upgraded server is ready to accept a P2P reconnect.
///
/// Order of strategies:
/// 1. Release builds without a local/dogfood override ask the host to download and verify the
///    signed release binary directly (`host_upgrade_release`), falling back to QUIC upload if the
///    host cannot reach GitHub/CNB.
/// 2. Dogfood/local builds stream the desktop's staged binary over a dedicated QUIC bi-stream
///    (`host_upgrade_begin`/`chunk`/`apply`).
/// 3. Older servers that predate P2P self-upgrade fall back to the host's linked SSH config.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_upgrade_server(
    window: Window,
    state: State<'_, AppState>,
    on_progress: Channel<RemoteProgress>,
) -> IdeResult<RemoteUpgradeResult> {
    let c = connection(&window, &state)?;
    let RemoteTarget::Iroh { host: host_id } = c.target.clone() else {
        return Err(IdeError::invalid("P2P server upgrade is only available for P2P (iroh) remote windows."));
    };
    if c.stopping.swap(true, Ordering::AcqRel) {
        return Err(IdeError::unavailable("The remote backend is already stopping or updating."));
    }
    let progress: Arc<Progress> = Arc::new(move |stage, fraction| {
        let _ = on_progress.send(RemoteProgress { stage, fraction });
    });
    let app_version = env!("CARGO_PKG_VERSION");
    let old_instance = host_instance(&c.peer).await.ok();
    let local_override = has_local_server_override(&state.local_data_dir, app_version, &c.os, &c.server_arch);

    let outcome: IdeResult<(String, String, RemoteUpgradeMethod)> = async {
        let mut predates_p2p = false;
        if !local_override {
            progress(RemoteStage::Downloading, None);
            match upgrade_over_p2p_release(&state, &c, app_version).await {
                Ok((version, build)) => return Ok((version, build, RemoteUpgradeMethod::Release)),
                Err(e) if is_missing_remote_command(&e) => predates_p2p = true,
                Err(e) => {
                    tracing::warn!(host = %c.host, error = %e.message, "host-side release download failed; falling back to P2P binary upload");
                }
            }
        }
        if !predates_p2p {
            match upgrade_over_p2p_upload(&state, &c, app_version, progress.clone()).await {
                Ok((version, build)) => return Ok((version, build, RemoteUpgradeMethod::Upload)),
                Err(e) if is_missing_remote_command(&e) => {}
                Err(e) => return Err(e),
            }
        }
        // Older remote daemon predating `host_upgrade_*`: use linked SSH if configured.
        let linked_ssh = state.iroh.hosts().into_iter().find(|h| h.id == host_id).and_then(|h| h.ssh_config);
        let Some(ssh_id) = linked_ssh else {
            return Err(IdeError::unavailable(format!(
                "openidea-server on {} predates P2P self-upgrade. Update openidea-server on {} once (or link an SSH \
                 configuration in Remote Development Settings) to enable one-click P2P upgrades.",
                c.host, c.host
            )));
        };
        let (version, build) = upgrade_via_linked_ssh(&state, &ssh_id, progress.clone()).await?;
        Ok((version, build, RemoteUpgradeMethod::Ssh))
    }
    .await;

    let (version, build, method) = match outcome {
        Ok(res) => res,
        Err(e) => {
            c.stopping.store(false, Ordering::Release);
            return Err(e);
        }
    };

    progress(RemoteStage::Starting, None);
    c.peer.kill();
    if !matches!(method, RemoteUpgradeMethod::Ssh) {
        // Give the old daemon a moment to finish its reply flush and begin exec replacement.
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    wait_for_restarted_iroh_host(&state, &host_id, old_instance.as_deref()).await?;
    Ok(RemoteUpgradeResult { version, build, method })
}

/// Runs a command on the window's remote server; `args` and the result are JSON
/// text. Streaming arguments are `{ "$channel": id }`; their values arrive on
/// `on_channel` tagged with the id.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_invoke(
    window: Window,
    state: State<'_, AppState>,
    cmd: String,
    args: String,
    on_channel: Channel<ChannelFrame>,
) -> IdeResult<String> {
    let mut args: Value = serde_json::from_str(&args).map_err(|e| IdeError::invalid(format!("arguments: {e}")))?;
    let label = AppState::owner_window(window.label()).to_owned();
    let c = state
        .remote_dev
        .get(&label)
        .ok_or_else(|| IdeError::unavailable("this window is not connected to a remote host"))?;
    let batch_execution = cmd == "db_execute_stream" || cmd == "db_execute_file_stream";
    let mut finite_channel = None;
    if let Value::Object(map) = &mut args {
        for (name, v) in map {
            if let Some(id) = v.get("$channel").and_then(Value::as_u64) {
                let channel = on_channel.clone();
                let own = c.open_channel(Arc::new(move |data: Value| {
                    let _ = channel.send(ChannelFrame { id, data: data.to_string() });
                }));
                if (batch_execution && name == "onProgress")
                    || (cmd == "vcs_watch_commit_messages" && name == "onMessages")
                    || cmd.starts_with("docker_")
                    || cmd.starts_with("gh_")
                {
                    finite_channel = Some(own);
                }
                *v = serde_json::json!({ "$channel": own });
            }
        }
    }
    let _settings_call = if matches!(cmd.as_str(), "plugin_run_command" | "plugin_view_event")
        && window.label() == crate::windows::settings_label(&label)
        && let Some(plugin) = args["pluginId"].as_str()
    {
        let view = args["view"].as_str();
        Some(
            c.settings_dialogs.begin(
                plugin,
                state
                    .plugins
                    .ui_items("dialogs")
                    .into_iter()
                    .filter(|item| {
                        item.plugin_id == plugin && item.decl["modeless"] != true && view.is_none_or(|v| v == item.key)
                    })
                    .map(|item| item.key),
            ),
        )
    } else {
        None
    };
    let mirrored = (cmd == "doc_edit").then(|| args.clone());
    let web_url = cmd == "web_url";
    let call = Invoke { window: SERVER_WINDOW.into(), cmd, args };
    let reply = invoke_reply(&c.peer, call, std::time::Duration::from_secs(30)).await;
    // These commands finish streaming before their reply. Other commands may retain their channels.
    if let Some(id) = finite_channel {
        c.channels.lock().remove(&id);
    }
    let mut result = reply.map_err(|e| {
        if batch_execution
            && !c.peer.is_closed()
            && e.kind == ide_core::error::ErrorKind::Protocol
            && (e.message == "command db_execute_stream is not available remotely"
                || e.message == "command db_execute_file_stream is not available remotely")
        {
            // The console can use the old command. This rejection happens before execution.
            e
        } else {
            lost_connection_error(older_server_error(e, &c.target, &c.server_version, &c.host), &c)
        }
    })?;
    if web_url && let Some(url) = result.as_str() {
        result = Value::String(forward_web_url(&c, url).await?);
    }
    if let Some(edit) = mirrored.and_then(|args| MirroredEdit::of(&args, &result)) {
        mirror_edit(window.app_handle(), &c, &label, window.label(), edit);
    }
    Ok(result.to_string())
}

/// What the New Project window may run on a host: no project is open there to trust.
const NEW_PROJECT_COMMANDS: [&str; 8] = [
    "cancel_request",
    "scaffold_catalog",
    "scaffold_create",
    "scaffold_free_name",
    "scaffold_options",
    "scaffold_requirements",
    "scaffold_target_taken",
    "sdk_detect",
];

/// The host a New Project window creates its project on. Dropping it disconnects;
/// a command still running holds it until it ends.
pub struct NewProjectHost {
    target: RemoteTarget,
    server: tokio::sync::OnceCell<NewProjectServer>,
}

struct NewProjectServer {
    peer: Peer,
    info: ServerInfo,
    channels: Channels,
    next_channel: std::sync::atomic::AtomicU64,
}

impl Drop for NewProjectServer {
    fn drop(&mut self) {
        self.peer.kill();
    }
}

/// [`NewProjectHost`]s by window label.
pub type NewProjectHosts = Mutex<HashMap<String, Arc<NewProjectHost>>>;

/// Reuse the window's connection until it closes or the user chooses another host.
fn new_project_host(hosts: &NewProjectHosts, window: &str, target: &RemoteTarget) -> Arc<NewProjectHost> {
    let mut hosts = hosts.lock();
    if let Some(host) = hosts.get(window)
        && &host.target == target
        && !host.server.get().is_some_and(|s| s.peer.is_closed())
    {
        return host.clone();
    }
    let host = Arc::new(NewProjectHost { target: target.clone(), server: tokio::sync::OnceCell::new() });
    hosts.insert(window.to_owned(), host.clone());
    host
}

/// Forwards the values of streaming arguments; nothing else concerns a window without a project.
struct ChannelHandler(Channels);

impl Handler for ChannelHandler {
    fn on_notification(&self, method: &str, params: Value) {
        on_channel_notification(&self.0, method, params);
    }

    fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("unhandled method {method}")))
    }
}

/// Attach without opening a project, as in [`attach_for_phone`].
async fn attach_for_new_project(state: &AppState, target: &RemoteTarget) -> IdeResult<NewProjectServer> {
    let tail = crate::remote_wsl::Tail::default();
    let channels = Channels::default();
    let handler = Arc::new(ChannelHandler(channels.clone()));
    let (peer, name) = match target {
        RemoteTarget::Wsl { distro } => {
            let bin = crate::remote_wsl::ensure_server(state, distro, Arc::new(|_, _| {})).await?;
            (crate::remote_wsl::spawn(distro, &bin, "~", false, handler, &tail)?, distro.clone())
        }
        RemoteTarget::Ssh { config } => {
            let session = state.ssh.session(config).await?;
            let bin = ensure_server(state, &session, Arc::new(|_, _| {})).await?;
            (attach_ssh(&session, &bin, "~", false, handler, tail.clone()).await?, session.label().to_owned())
        }
        _ => return Err(IdeError::invalid("New Project requires SSH or WSL")),
    };
    // A previous connection may still be finishing a request after a switch away and back.
    let client = format!("{}.new-project-{}", desktop_id(state), uuid::Uuid::new_v4());
    let info = initialize_server(&peer, &client, &name, &tail).await.inspect_err(|_| peer.kill())?;
    Ok(NewProjectServer { peer, info, channels, next_channel: std::sync::atomic::AtomicU64::new(1) })
}

/// Probes and creation must agree on the parent directory, including a host's `~` and SFTP drives.
fn ssh_project_location(args: &mut Value, home: &str, os: &str) -> IdeResult<()> {
    let Some(location) = args.get_mut("location") else { return Ok(()) };
    let path = project_folder(location.as_str().unwrap_or_default(), home, os);
    if !server_path(&path, os) {
        return Err(IdeError::invalid("Enter an absolute location"));
    }
    *location = Value::String(path);
    Ok(())
}

/// Like [`remote_invoke`], for the New Project window on an SSH host or WSL distribution.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_new_project_invoke(
    window: Window,
    state: State<'_, AppState>,
    target: RemoteTarget,
    cmd: String,
    args: String,
    on_channel: Channel<ChannelFrame>,
) -> IdeResult<String> {
    if !NEW_PROJECT_COMMANDS.contains(&cmd.as_str()) {
        return Err(IdeError::invalid(format!("{cmd} is not a New Project command")));
    }
    let mut args: Value = serde_json::from_str(&args).map_err(|e| IdeError::invalid(format!("arguments: {e}")))?;
    let host = new_project_host(&state.new_project_hosts, window.label(), &target);
    let server = host.server.get_or_try_init(|| attach_for_new_project(&state, &target)).await?;
    let mut cmd = cmd;
    if matches!(target, RemoteTarget::Ssh { .. }) {
        let location = if cmd == "scaffold_create" {
            cmd = "scaffold_create_new".into();
            args.get_mut("req").ok_or_else(|| IdeError::invalid("missing project request"))?
        } else {
            &mut args
        };
        ssh_project_location(location, &server.info.home, &server.info.os)?;
    }
    for v in args.as_object_mut().into_iter().flat_map(|map| map.values_mut()) {
        if let Some(id) = v.get("$channel").and_then(Value::as_u64) {
            let channel = on_channel.clone();
            let own = server.next_channel.fetch_add(1, Ordering::Relaxed);
            let target: ChannelTarget = Arc::new(move |data| {
                let _ = channel.send(ChannelFrame { id, data: data.to_string() });
            });
            server.channels.lock().insert(own, target);
            *v = serde_json::json!({ "$channel": own });
        }
    }
    let call = Invoke { window: SERVER_WINDOW.into(), cmd, args };
    let reply = invoke_reply(&server.peer, call, OPEN_TIMEOUT).await.map_err(|e| {
        if server.peer.is_closed() && matches!(target, RemoteTarget::Ssh { .. }) {
            IdeError::unavailable("Lost the connection to the SSH host")
        } else {
            e
        }
    })?;
    Ok(reply.to_string())
}

/// Where a WSL project's Linux path is on this Windows machine; `None` for other targets.
fn local_import_destination(to: &str, target: &RemoteTarget) -> Option<std::path::PathBuf> {
    match target {
        RemoteTarget::Wsl { distro } => Some(ide_core::wsl::windows_path(to, distro)),
        _ => None,
    }
}

/// A client OS file belongs to this machine even when its destination is remote.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_import_local(
    window: Window,
    state: State<'_, AppState>,
    from: std::path::PathBuf,
    to: String,
    request: ide_core::RequestId,
) -> IdeResult<Vec<String>> {
    let label = AppState::owner_window(window.label());
    let c = state.remote_dev.get(label).ok_or_else(|| IdeError::unavailable("Remote project is disconnected"))?;
    let cancel = state.host.begin_request(request);
    let result = async {
        // WSL files are reachable through `\\wsl.localhost\<distro>` (or a mounted drive), so
        // the desktop can copy a dropped Windows file straight into the distribution.
        if let Some(destination) = local_import_destination(&to, &c.target) {
            let (from, cancel) = (from.clone(), cancel.clone());
            let mut before = move |_: &std::path::Path| match cancel.is_cancelled() {
                true => Err(IdeError::cancelled()),
                false => Ok(()),
            };
            tokio::task::spawn_blocking(move || ide_workspace::file_ops::copy_with(&from, &destination, &mut before))
                .await
                .map_err(|e| IdeError::internal(format!("WSL import task failed: {e}")))??;
            return Ok(Vec::new());
        }
        let Some(session) = c.session.clone() else {
            return Err(unsupported_transfer_error("Importing local files", &c.target));
        };
        let fs = ide_ssh::RemoteFs::new(session.sftp().await?);
        let result = ide_remote::import::import_local(&fs, &from, &sftp_path(&to, &c.os), &cancel).await;
        fs.close().await;
        result
    }
    .await;
    state.host.end_request(request);
    result
}

/// One file of a [`remote_download_local`] transfer starting: `done` of `total` files are finished.
#[derive(Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub path: String,
    pub done: u32,
    pub total: u32,
}

/// The project view's Download to…: remote files and folders of this window's project into the
/// local folder `target`, each under its own name. Like Remote Host › Download to…, nothing is
/// written outside `target`, even through a local symlink inside it.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_download_local(
    window: Window,
    state: State<'_, AppState>,
    paths: Vec<String>,
    target: std::path::PathBuf,
    request: ide_core::RequestId,
    on_progress: Channel<DownloadProgress>,
) -> IdeResult<ide_remote::TransferReport> {
    let label = AppState::owner_window(window.label());
    let c = state.remote_dev.get(label).ok_or_else(|| IdeError::unavailable("Remote project is disconnected"))?;
    let Some(session) = c.session.clone() else {
        return Err(unsupported_transfer_error("Downloading files", &c.target));
    };
    let paths: Vec<String> = paths.iter().map(|p| sftp_path(p, &c.os)).collect();
    let cancel = state.host.begin_request(request);
    let result = async {
        let fs = ide_ssh::RemoteFs::new(session.sftp().await?);
        let mut progress = |path: &str, done: usize, total: usize| {
            let _ =
                on_progress.send(DownloadProgress { path: path.to_owned(), done: done as u32, total: total as u32 });
        };
        let result = ide_remote::service::download_into(&fs, &paths, &target, &cancel, &mut progress).await;
        fs.close().await;
        result
    }
    .await;
    state.host.end_request(request);
    result
}

/// Compares a P2P server's reported version and binary build hash against this desktop build
/// (checking any locally staged or cached `openidea-server` without downloading over the network).
fn detect_iroh_server_mismatch(
    local_data_dir: &std::path::Path,
    info: &ide_host::rpc::ServerInfo,
) -> Option<RemoteServerMismatch> {
    let app_version = env!("CARGO_PKG_VERSION");
    let local_bin = local_server_binary(&info.os, &info.arch).or_else(|| {
        let cached = ide_tools::server::cached_path(local_data_dir, app_version, &info.os, &info.arch);
        cached.is_file().then_some(cached)
    });
    let expected_build = local_bin.and_then(|p| binary_hash(&p).ok()).map(|h| h.to_hex()[..16].to_owned());
    compare_iroh_server_build(info, app_version, expected_build)
}

fn compare_iroh_server_build(
    info: &ide_host::rpc::ServerInfo,
    app_version: &str,
    expected_build: Option<String>,
) -> Option<RemoteServerMismatch> {
    if info.version != app_version {
        return Some(RemoteServerMismatch {
            server_version: info.version.clone(),
            app_version: app_version.to_owned(),
            server_build: info.build.clone(),
            expected_build,
        });
    }
    // Servers predating `ServerInfo.build` never send a build hash; same-version servers whose
    // hash differs from a locally staged/cached binary (e.g. dogfood builds) also mismatch.
    let build_mismatch = match (&info.build, &expected_build) {
        (None, _) => true,
        (Some(server), Some(expected)) => server != expected,
        (Some(_), None) => false,
    };
    build_mismatch.then(|| RemoteServerMismatch {
        server_version: info.version.clone(),
        app_version: app_version.to_owned(),
        server_build: info.build.clone(),
        expected_build,
    })
}

/// A command the server does not know, from a server of another version or build than this app:
/// says so instead of the bare JSON-RPC error.
fn older_server_error(e: IdeError, target: &RemoteTarget, server_version: &str, host: &str) -> IdeError {
    let app = env!("CARGO_PKG_VERSION");
    if !e.message.contains("is not available remotely") {
        return e;
    }
    if matches!(target, RemoteTarget::Iroh { .. }) {
        let message = if server_version != app {
            format!(
                "openidea-server {server_version} on {host} does not match OpenIDEA {app}: {}. Update \
                 openidea-server on {host} or reconnect over SSH to update it.",
                e.message
            )
        } else {
            format!(
                "openidea-server on {host} is an older build than this OpenIDEA app: {}. Update openidea-server on \
                 {host} or reconnect over SSH to update it.",
                e.message
            )
        };
        return IdeError::unavailable(message);
    }
    if server_version == app {
        return e;
    }
    IdeError::unavailable(format!(
        "openidea-server {server_version} on {host} does not match OpenIDEA {app}: {}. Reopen the remote project to \
         install the matching server",
        e.message
    ))
}

/// A request that failed because the transport is gone says so, instead of the bare JSON-RPC
/// "connection closed".
fn lost_connection_error(e: IdeError, c: &Connection) -> IdeError {
    if c.peer.is_closed() { IdeError::unavailable(format!("Lost the connection to {}", c.host)) } else { e }
}

// Read-only requests the user is waiting on. Saves, edits, VCS, run and
// long searches stay unbounded: a timeout would not prove the server stopped.
const INTERACTIVE_READ_COMMANDS: &[&str] = &[
    "docker_detect",
    "docker_test",
    "lsp_completion",
    "lsp_document_highlights",
    "lsp_goto",
    "lsp_goto_definition",
    "lsp_goto_implementation",
    "lsp_gotos",
    "lsp_hover",
    "lsp_hover_append",
    "lsp_implementation_locations",
    "lsp_implementations",
    "lsp_inline_completion",
    "lsp_mouse_hover",
    "lsp_resolve_completion",
    "lsp_signature_help",
    "lsp_signature_info",
    "lsp_snapshot_completion",
    "lsp_source_definition",
    "web_goto",
];

const INTERACTIVE_TIMEOUT_MESSAGE: &str = "The remote host did not respond. Try again.";

fn interactive_read_timeout(cmd: &str) -> bool {
    INTERACTIVE_READ_COMMANDS.contains(&cmd)
}

// Snapshot reads and interactive editor requests are one-shot; a silent host
// must not leave them pending forever.
async fn invoke_reply(peer: &Peer, call: Invoke, snapshot_timeout: std::time::Duration) -> IdeResult<Value> {
    let timeout = match call.cmd.as_str() {
        // The desktop still needs these replies after remote_connect publishes the session.
        "project_trust_status" | "project_trust_set" | "project_current" => {
            return open_request(peer, "invoke", call, snapshot_timeout).await;
        }
        "agent_entries" | "agent_conversation" => Some("Loading the conversation timed out. Try again."),
        "agent_providers" => Some("Loading agents timed out. Try again."),
        _ => None,
    };
    let reply = peer.request("invoke", &call, None);
    if interactive_read_timeout(&call.cmd) {
        // The host itself waits up to 40 s for a language server that starts or is busy
        // (`ide-lsp`'s START_WAIT and LONG_TIMEOUT); only a silent host takes longer.
        return tokio::time::timeout(snapshot_timeout * 2, reply)
            .await
            .map_err(|_| IdeError::new(ide_core::error::ErrorKind::TimedOut, INTERACTIVE_TIMEOUT_MESSAGE))?
            .map_err(ide_host::rpc::error_from_reply);
    }
    match timeout {
        Some(message) => tokio::time::timeout(snapshot_timeout, reply)
            .await
            .map_err(|_| IdeError::unavailable(message))?
            .map_err(ide_host::rpc::error_from_reply),
        None => reply.await.map_err(ide_host::rpc::error_from_reply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_dialog_routes_are_scoped_to_the_call_and_plugin() {
        use ide_host::plugins::PluginEvent;
        let routes = SettingsDialogs::default();
        let reveal =
            |id: &str, view: &str| PluginEvent::RevealView { plugin_id: id.into(), view: view.into(), anchor: None };
        let reply =
            PluginEvent::ViewMessage { plugin_id: "notes".into(), view: "password".into(), message: "ok".into() };
        let outer = routes.begin("notes", std::iter::once("password".into()));
        assert!(routes.accepts(&reveal("notes", "password")));
        assert!(!routes.accepts(&reveal("notes", "editor")));
        assert!(!routes.accepts(&reveal("other", "password")));
        let inner = routes.begin("notes", std::iter::once("password".into()));
        drop(outer);
        assert!(routes.accepts(&reply));
        drop(inner);
        assert!(!routes.accepts(&reply));
        assert!(!routes.accepts(&reveal("notes", "password")));
    }

    #[test]
    fn servers_verify_against_the_updater_key_from_the_app_config() {
        use base64::Engine as _;
        let key = updater_pubkey().expect("tauri.conf.json has plugins.updater.pubkey");
        let text = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(key).unwrap()).unwrap();
        assert!(text.starts_with("untrusted comment: minisign public key"), "{text}");
    }

    #[test]
    fn a_hand_placed_server_of_another_version_is_recognised() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("openidea-server");
        std::fs::write(&bin, b"\x7fELF...openidea-server 0.1.43 (protocol 2)...").unwrap();
        assert!(mentions_version(&bin, "0.1.43"));
        assert!(!mentions_version(&bin, "0.1.51"));
        assert!(!mentions_version(&dir.path().join("missing"), "0.1.51"));
    }

    #[test]
    fn remote_locations_round_trip_like_the_frontend() {
        let cases = [
            (RemoteTarget::Wsl { distro: "Ubuntu-24.04".into() }, "/home/me/app", "wsl://Ubuntu-24.04/home/me/app"),
            (RemoteTarget::Ssh { config: "my box".into() }, "/srv/app", "ssh://my%20box/srv/app"),
            (RemoteTarget::Ssh { config: "win".into() }, "C:/src/app", "ssh://win/C:/src/app"),
            (RemoteTarget::Iroh { host: "win".into() }, "C:/src/app", "iroh://win/C:/src/app"),
            (
                RemoteTarget::DevContainer { folder: "/work/app".into(), config: "devcontainer.json".into() },
                "/workspaces/app",
                "devcontainer://%2Fwork%2Fapp:devcontainer.json/workspaces/app",
            ),
            (
                RemoteTarget::DevContainer { folder: "/work/app".into(), config: String::new() },
                "/workspaces/app",
                "devcontainer://%2Fwork%2Fapp/workspaces/app",
            ),
            (
                RemoteTarget::SshDevContainer {
                    ssh: "dev:1".into(),
                    folder: "/srv/my app".into(),
                    config: ".devcontainer/py/devcontainer.json".into(),
                },
                "/workspaces/app",
                "ssh-devcontainer://dev%3A1:%2Fsrv%2Fmy%20app:.devcontainer%2Fpy%2Fdevcontainer.json/workspaces/app",
            ),
            (RemoteTarget::Iroh { host: "abc123endpoint".into() }, "/home/me/app", "iroh://abc123endpoint/home/me/app"),
        ];
        for (target, path, location) in cases {
            assert_eq!(remote_location(&target, path), location);
            assert_eq!(parse_remote_location(location), Some((target, path.to_owned())));
        }
        assert!(parse_remote_location(r"\\wsl.localhost\Ubuntu\home\me\app").is_none());
    }

    #[test]
    fn a_port_is_routed_by_the_target_and_its_host() {
        let ssh = RemoteTarget::Ssh { config: "box".into() };
        let wsl = RemoteTarget::Wsl { distro: "Ubuntu".into() };
        let container = RemoteTarget::DevContainer { folder: "/work/app".into(), config: String::new() };
        let iroh = RemoteTarget::Iroh { host: "abc123endpoint".into() };
        assert_eq!(forward_route(&ssh, None), Some(ForwardRoute::Ssh));
        assert_eq!(forward_route(&ssh, Some("selenium")), None);
        assert_eq!(forward_route(&container, None), Some(ForwardRoute::Container));
        assert_eq!(forward_route(&container, Some("selenium")), Some(ForwardRoute::Container));
        assert_eq!(forward_route(&iroh, None), Some(ForwardRoute::Iroh));
        assert_eq!(forward_route(&iroh, Some("selenium")), None);
        assert_eq!(forward_route(&wsl, None), Some(ForwardRoute::Wsl));
        assert_eq!(forward_route(&wsl, Some("selenium")), None);
    }

    #[test]
    fn wsl_local_import_maps_the_linux_path_to_the_windows_share() {
        let wsl = RemoteTarget::Wsl { distro: "Ubuntu".into() };
        assert_eq!(
            local_import_destination("/home/me/app", &wsl),
            Some(ide_core::wsl::share_root("Ubuntu").join("home").join("me").join("app"))
        );
        assert_eq!(local_import_destination("/home/me/app", &RemoteTarget::Ssh { config: "box".into() }), None);
    }

    #[test]
    fn unsupported_transfer_errors_name_the_project_kind() {
        let container = RemoteTarget::DevContainer { folder: "/work/app".into(), config: String::new() };
        let wsl = RemoteTarget::Wsl { distro: "Ubuntu".into() };
        let iroh = RemoteTarget::Iroh { host: "abc123endpoint".into() };
        let ssh = RemoteTarget::Ssh { config: "box".into() };
        assert_eq!(
            unsupported_transfer_error("Downloading files", &container).message,
            "Downloading files is not supported in a dev container project yet"
        );
        assert_eq!(
            unsupported_transfer_error("Downloading files", &wsl).message,
            "Downloading files is not supported in a WSL project yet"
        );
        assert_eq!(
            unsupported_transfer_error("Importing local files", &iroh).message,
            "Importing local files is not supported in a P2P project yet"
        );
        assert_eq!(
            unsupported_transfer_error("Importing local files", &ssh).message,
            "Importing local files is not supported in an SSH project yet"
        );
        for target in [&container, &wsl, &iroh, &ssh] {
            let e = unsupported_transfer_error("Downloading files", target);
            assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
            assert!(!e.message.contains("WSL") || matches!(target, RemoteTarget::Wsl { .. }));
        }
    }

    #[test]
    fn a_command_missing_on_a_server_of_another_version_says_which_versions() {
        let ssh = RemoteTarget::Ssh { config: "box".into() };
        let iroh = RemoteTarget::Iroh { host: "abc123endpoint".into() };
        let missing = || IdeError::unavailable("-32601: command web_url is not available remotely");
        let e = older_server_error(missing(), &ssh, "0.1.32", "box");
        assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(
            e.message.starts_with(&format!(
                "openidea-server 0.1.32 on box does not match OpenIDEA {}",
                env!("CARGO_PKG_VERSION")
            )),
            "{}",
            e.message
        );
        assert!(e.message.contains("command web_url is not available remotely"), "{}", e.message);
        // The same version over SSH, or another error: unchanged.
        assert_eq!(older_server_error(missing(), &ssh, env!("CARGO_PKG_VERSION"), "box").message, missing().message);
        let other = older_server_error(IdeError::unavailable("No such file"), &ssh, "0.1.32", "box");
        assert_eq!(other.message, "No such file");

        // Over P2P, both cross-version and same-version missing commands explain how to update instead of SSH reopen.
        let p2p_ver = older_server_error(missing(), &iroh, "0.1.32", "box");
        assert!(p2p_ver.message.contains("does not match OpenIDEA"), "{}", p2p_ver.message);
        assert!(p2p_ver.message.contains("reconnect over SSH"), "{}", p2p_ver.message);
        assert!(!p2p_ver.message.contains("Reopen the remote project"), "{}", p2p_ver.message);

        let p2p_same = older_server_error(missing(), &iroh, env!("CARGO_PKG_VERSION"), "box");
        assert!(p2p_same.message.contains("is an older build"), "{}", p2p_same.message);
        assert!(p2p_same.message.contains("command web_url is not available remotely"), "{}", p2p_same.message);
    }

    #[test]
    fn p2p_server_mismatch_detects_version_missing_build_and_dogfood_hash_differences() {
        let info = |version: &str, build: Option<&str>| ide_host::rpc::ServerInfo {
            version: version.into(),
            protocol: ide_host::rpc::PROTOCOL_VERSION,
            os: "linux".into(),
            arch: "aarch64".into(),
            home: "/home/me".into(),
            build: build.map(str::to_owned),
            idle_policy: None,
        };
        // Version mismatch always flags.
        let m = compare_iroh_server_build(&info("0.1.59", Some("aaaa1111bbbb2222")), "0.1.60", None).unwrap();
        assert_eq!(m.server_version, "0.1.59");
        assert_eq!(m.app_version, "0.1.60");
        // Older server without `build` flags even with same version and no local binary.
        assert!(compare_iroh_server_build(&info("0.1.60", None), "0.1.60", None).is_some());
        // Same version with a build hash and no locally staged binary: no false positive.
        assert!(compare_iroh_server_build(&info("0.1.60", Some("aaaa1111bbbb2222")), "0.1.60", None).is_none());
        // Same version with a different local dogfood binary hash: flags mismatch.
        let m = compare_iroh_server_build(
            &info("0.1.60", Some("aaaa1111bbbb2222")),
            "0.1.60",
            Some("cccc3333dddd4444".into()),
        )
        .unwrap();
        assert_eq!(m.server_build.as_deref(), Some("aaaa1111bbbb2222"));
        assert_eq!(m.expected_build.as_deref(), Some("cccc3333dddd4444"));
        // Matching version and build hash: clean.
        assert!(
            compare_iroh_server_build(
                &info("0.1.60", Some("cccc3333dddd4444")),
                "0.1.60",
                Some("cccc3333dddd4444".into()),
            )
            .is_none()
        );
    }

    // The cleanup is a POSIX command for the remote host; Windows has no `sh` or `touch -t` for it.
    #[cfg(unix)]
    #[test]
    fn stale_server_parts_cleanup_drops_only_old_parts() {
        let dir = tempfile::tempdir().unwrap();
        let build = dir.path();
        let foreign = build.join("openidea-server.99999-111.part");
        let stale = build.join("openidea-server.88888-222.part");
        std::fs::write(&foreign, b"x").unwrap();
        std::fs::write(&stale, b"x").unwrap();
        let set_old = format!("touch -t 202401010000 {}", stale.display());
        std::process::Command::new("sh").arg("-c").arg(&set_old).status().unwrap();
        let cmd = stale_server_parts_cleanup(build.to_str().unwrap(), foreign.file_name().unwrap().to_str().unwrap());
        std::process::Command::new("sh").arg("-c").arg(&cmd).status().unwrap();
        assert!(foreign.exists(), "a recent .part from another install must stay");
        assert!(!stale.exists(), "an old .part must be removed");
    }

    #[test]
    fn a_server_put_in_the_unversioned_place_is_found_by_platform() {
        let data = tempfile::tempdir().unwrap();
        assert_eq!(unversioned_server_binary(data.path(), "linux", "x86_64"), None);
        let bin = data.path().join("server/linux-x86_64/openidea-server");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, b"server").unwrap();
        assert_eq!(unversioned_server_binary(data.path(), "linux", "x86_64"), Some(bin));
        assert_eq!(unversioned_server_binary(data.path(), "linux", "aarch64"), None);
    }

    #[tokio::test]
    async fn the_requests_finishing_a_remote_open_time_out_on_a_silent_host() {
        let (client, _silent_host) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let timeout = Duration::from_millis(10);
        for (method, params) in [
            ("initialize", serde_json::json!({})),
            ("invoke", serde_json::json!({"cmd": "open_project", "window": "main", "args": {"path": "/srv/app"}})),
        ] {
            let error = open_request::<Value>(&peer, method, params, timeout).await.unwrap_err();
            assert_eq!(error.kind, ide_core::error::ErrorKind::TimedOut);
        }
        for cmd in ["project_trust_status", "project_trust_set", "project_current"] {
            let call = Invoke { window: "main".into(), cmd: cmd.into(), args: serde_json::json!({}) };
            let error = invoke_reply(&peer, call, timeout).await.unwrap_err();
            assert_eq!(error.kind, ide_core::error::ErrorKind::TimedOut);
        }
    }

    #[tokio::test]
    async fn conversation_read_times_out_when_the_host_never_replies() {
        let (client, _silent_host) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let call = Invoke {
            window: "main".into(),
            cmd: "agent_entries".into(),
            args: serde_json::json!({"task": "saved-codex-task", "subagent": null}),
        };
        let error = invoke_reply(&peer, call, std::time::Duration::from_millis(10)).await.unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
        assert_eq!(error.message, "Loading the conversation timed out. Try again.");
        peer.kill();
    }

    #[tokio::test]
    async fn providers_read_times_out_when_the_host_never_replies() {
        let (client, _silent_host) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let call = Invoke { window: "main".into(), cmd: "agent_providers".into(), args: serde_json::json!({}) };
        let error = invoke_reply(&peer, call, std::time::Duration::from_millis(10)).await.unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
        assert_eq!(error.message, "Loading agents timed out. Try again.");
        peer.kill();
    }

    #[tokio::test]
    async fn interactive_reads_time_out_when_the_host_never_replies() {
        let (client, _silent_host) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let timeout = Duration::from_millis(10);
        for cmd in INTERACTIVE_READ_COMMANDS {
            let call = Invoke { window: "main".into(), cmd: (*cmd).into(), args: serde_json::json!({}) };
            let error = invoke_reply(&peer, call, timeout).await.unwrap_err();
            assert_eq!(error.kind, ide_core::error::ErrorKind::TimedOut, "{cmd}");
            assert_eq!(error.message, INTERACTIVE_TIMEOUT_MESSAGE, "{cmd}");
        }
        peer.kill();
    }

    #[tokio::test]
    async fn writes_vcs_and_run_commands_wait_when_the_host_never_replies() {
        let (client, _silent_host) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let timeout = Duration::from_millis(10);
        for cmd in ["doc_save", "doc_edit", "doc_autosave", "vcs_commit", "run_start", "lsp_references"] {
            assert!(!interactive_read_timeout(cmd), "{cmd}");
            let call = Invoke { window: "main".into(), cmd: cmd.into(), args: serde_json::json!({}) };
            let reply = invoke_reply(&peer, call, timeout);
            tokio::pin!(reply);
            assert!(
                tokio::time::timeout(Duration::from_millis(40), &mut reply).await.is_err(),
                "{cmd} must keep waiting"
            );
        }
        peer.kill();
    }

    /// A server that reports its project as trusted.
    struct TrustingServer;

    impl Handler for TrustingServer {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            Ok(serde_json::to_value(ide_host::ops::project::ProjectInfo {
                trusted: true,
                root: "/srv/app".into(),
                name: "app".into(),
                display_name: "app".into(),
                is_git: false,
                settings: Default::default(),
                workspace: None,
                unity: None,
                unreal: None,
                carried_untitled: None,
            })
            .unwrap())
        }
    }

    fn connected(target: RemoteTarget, root: &str) -> Connection {
        let (client, server) = tokio::io::duplex(1 << 16);
        let (reader, writer) = tokio::io::split(client);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        let (reader, writer) = tokio::io::split(server);
        std::mem::forget(Peer::connect(reader, writer, Arc::new(TrustingServer)));
        Connection {
            peer,
            stopping: AtomicBool::new(false),
            taken_over: Arc::default(),
            idle_policy: None,
            target,
            root: root.into(),
            display_name: "app".into(),
            host: "host".into(),
            home: "/home/dev".into(),
            secrets_host: None,
            os: "linux".into(),
            server_arch: "x86_64".into(),
            server_version: env!("CARGO_PKG_VERSION").into(),
            server_mismatch: None,
            commands: Vec::new(),
            channels: Arc::default(),
            settings_dialogs: SettingsDialogs::default(),
            next_channel: std::sync::atomic::AtomicU64::new(1),
            phones: Mutex::default(),
            session: None,
            iroh: None,
            exec: None,
            _attached: None,
            forwards: Mutex::new(Vec::new()),
            web_forwards: Mutex::new(Vec::new()),
            client_id: "test-desktop.main".into(),
            plugin_sync_lock: tokio::sync::Mutex::new(()),
            failed_plugin_digests: Mutex::new(HashMap::new()),
        }
    }

    #[tokio::test]
    async fn a_later_connect_supersedes_an_earlier_attempt() {
        let connections = Connections::default();
        let first = connections.begin("main");
        let second = connections.begin("main");
        let older = Arc::new(connected(RemoteTarget::Wsl { distro: "Ubuntu".into() }, "/home/me/old"));
        assert!(!connections.publish("main", first, older.clone()));
        assert!(connections.get("main").is_none());
        let newer = Arc::new(connected(RemoteTarget::Wsl { distro: "Ubuntu".into() }, "/home/me/new"));
        assert!(connections.publish("main", second, newer.clone()));
        assert!(Arc::ptr_eq(&connections.get("main").unwrap(), &newer));
        connections.disconnect("main");
        assert!(connections.get("main").is_none());
        assert!(!connections.publish("main", second, newer.clone()));
        older.peer.kill();
        newer.peer.kill();
    }

    #[tokio::test]
    async fn cancelling_a_connect_attempt_keeps_an_existing_connection() {
        let connections = Connections::default();
        let active_attempt = connections.begin("main");
        let active = Arc::new(connected(RemoteTarget::Ssh { config: "a".into() }, "/srv/a"));
        assert!(connections.publish("main", active_attempt, active.clone()));

        let replacement_attempt = connections.begin("main");
        // What it is waiting for ends with it.
        tokio::join!(connections.superseded("main", replacement_attempt), async { connections.cancel("main") });
        assert!(Arc::ptr_eq(&connections.get("main").unwrap(), &active));

        let replacement = Arc::new(connected(RemoteTarget::Ssh { config: "b".into() }, "/srv/b"));
        assert!(!connections.publish("main", replacement_attempt, replacement.clone()));
        assert!(Arc::ptr_eq(&connections.get("main").unwrap(), &active));

        active.forwards.lock().push(((None, 80), Forward::Wsl(80)));
        active.web_forwards.lock().push((81, Forward::Wsl(81)));
        connections.disconnect("main");
        assert!(active.forwards.lock().is_empty() && active.web_forwards.lock().is_empty());
        replacement.peer.kill();
    }

    #[tokio::test]
    async fn a_superseded_attempt_no_longer_serves_the_window() {
        let connections = Connections::default();
        // The connect of a tab closed while it was starting the server; the next tab reuses its label.
        let closed = connections.begin("project-2");
        assert!(connections.serves("project-2", closed, None));
        connections.disconnect("project-2");
        assert!(!connections.serves("project-2", closed, None));
        let reopened = connections.begin("project-2");
        assert!(!connections.serves("project-2", closed, None));
        let stale = Arc::new(connected(RemoteTarget::Ssh { config: "box".into() }, "/home/dev/project/sub"));
        assert!(!connections.publish("project-2", closed, stale.clone()));
        assert!(!connections.serves("project-2", closed, Some(&stale)));
        // The newer connect gets its events before and after it publishes.
        assert!(connections.serves("project-2", reopened, None));
        let current = Arc::new(connected(RemoteTarget::Ssh { config: "box".into() }, "/home/dev/project"));
        assert!(connections.publish("project-2", reopened, current.clone()));
        assert!(connections.serves("project-2", reopened, Some(&current)));
        // Other windows are not affected.
        assert!(!connections.serves("project-3", reopened, Some(&current)));
        stale.peer.kill();
        current.peer.kill();
    }

    #[tokio::test]
    async fn a_published_connection_serves_the_window_until_replaced_or_dropped() {
        let connections = Connections::default();
        let first = connections.begin("main");
        let active = Arc::new(connected(RemoteTarget::Ssh { config: "box".into() }, "/srv/app"));
        assert!(connections.publish("main", first, active.clone()));
        // A replacement (the P2P switch, Reconnect) is starting: the published connection keeps the window.
        let second = connections.begin("main");
        assert!(connections.serves("main", first, Some(&active)));
        assert!(connections.serves("main", second, None));
        let replacement = Arc::new(connected(RemoteTarget::Iroh { host: "box".into() }, "/srv/app"));
        assert!(connections.publish("main", second, replacement.clone()));
        assert!(!connections.serves("main", first, Some(&active)));
        assert!(connections.serves("main", second, Some(&replacement)));
        connections.disconnect("main");
        assert!(!connections.serves("main", second, Some(&replacement)));
        active.peer.kill();
        replacement.peer.kill();
    }

    #[tokio::test]
    async fn the_server_does_not_decide_trust_for_commands_run_here() {
        let tmp = tempfile::tempdir().unwrap();
        let trust = ide_host::trust::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let c = connected(RemoteTarget::Ssh { config: "box".into() }, "/srv/app");
        for class in [TrustClass::OutsideRestricted, TrustClass::OutsideProject, TrustClass::Trusted] {
            let error = c.authorize(&trust, class).unwrap_err();
            assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
        }
        assert!(c.authorize(&trust, TrustClass::Always).is_ok());
        trust.decide_remote(&c.target_key(), &c.root, true, false).unwrap();
        assert!(c.authorize(&trust, TrustClass::Trusted).is_ok());
        let other = connected(RemoteTarget::Ssh { config: "box".into() }, "/srv/other");
        assert!(other.authorize(&trust, TrustClass::Trusted).is_err());
        trust.decide_remote(&c.target_key(), &c.root, false, false).unwrap();
        assert!(c.authorize(&trust, TrustClass::Trusted).is_err());
        // Earlier versions keyed decisions by the `(target, root)` tuple's JSON.
        assert_eq!(
            ide_host::trust::remote_key(&c.target_key(), &c.root),
            serde_json::to_string(&(&c.target, &c.root)).unwrap()
        );
    }

    #[tokio::test]
    async fn ssh_dev_containers_follow_their_source_project_but_route_inside_the_container() {
        let tmp = tempfile::tempdir().unwrap();
        let trust = ide_host::trust::TrustStore::load(tmp.path(), tmp.path());
        let source = connected(RemoteTarget::Ssh { config: "box".into() }, "/srv/app");
        let target =
            RemoteTarget::SshDevContainer { ssh: "box".into(), folder: source.root.clone(), config: String::new() };
        let container = connected(target.clone(), "/workspace");
        assert!(require_ssh_trust(&trust, "box", "/srv/app", "").is_err());
        trust.decide_remote(&source.target_key(), &source.root, true, false).unwrap();
        assert!(require_ssh_trust(&trust, "box", "/srv/app", ".devcontainer/py/devcontainer.json").is_ok());
        assert!(require_ssh_trust(&trust, "another", "/srv/app", "").is_err());
        assert!(require_ssh_trust(&trust, "box", "/srv/app", "../other/devcontainer.json").is_err());
        assert_eq!(container.trusted_here(&trust), Some(true));
        assert_eq!(forward_route(&target, None), Some(ForwardRoute::Container));
        assert_eq!(forward_route(&target, Some("db")), Some(ForwardRoute::Container));
        assert_ne!(source.project_key(), container.project_key());
        trust.decide_remote(&source.target_key(), &source.root, false, false).unwrap();
        assert_eq!(container.trusted_here(&trust), Some(false));
        assert!(parse_remote_location("ssh-devcontainer://box/workspaces/app").is_none());
    }

    #[tokio::test]
    async fn reopening_an_ssh_container_finds_its_window_by_source_even_before_up() {
        let connections = Connections::default();
        let target = |ssh: &str, config: &str| RemoteTarget::SshDevContainer {
            ssh: ssh.into(),
            folder: "/srv/app".into(),
            config: config.into(),
        };
        let attempt = connections.begin("project");
        let container = Arc::new(connected(target("box", ""), "/workspaces/app"));
        assert!(connections.publish("project", attempt, container.clone()));
        assert_eq!(connections.window_of(&target("box", ""), "/srv/app").as_deref(), Some("project"));
        assert!(connections.window_of(&target("other", ""), "/srv/app").is_none());
        assert!(connections.window_of(&target("box", ".devcontainer/db/devcontainer.json"), "/srv/app").is_none());
        assert!(connections.window_of(&RemoteTarget::Ssh { config: "box".into() }, "/srv/app").is_none());
        connections.disconnect("project");
        assert!(connections.window_of(&target("box", ""), "/srv/app").is_none());
    }

    #[tokio::test]
    async fn a_dev_container_follows_its_local_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("app");
        std::fs::create_dir(&folder).unwrap();
        let trust = ide_host::trust::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let target =
            RemoteTarget::DevContainer { folder: folder.to_string_lossy().into_owned(), config: String::new() };
        let c = connected(target, "/workspaces/app");
        assert_eq!(c.trusted_here(&trust), None);
        trust.decide(&folder, true, false).unwrap();
        assert_eq!(c.trusted_here(&trust), Some(true));
        assert!(c.authorize(&trust, TrustClass::Trusted).is_ok());
    }

    #[test]
    fn new_project_location_uses_the_ssh_servers_home_and_drives() {
        let mut args = serde_json::json!({ "location": "~/work" });
        ssh_project_location(&mut args, "/home/dev", "linux").unwrap();
        assert_eq!(args["location"], "/home/dev/work");
        args["location"] = "C:/local".into();
        assert!(ssh_project_location(&mut args, "/home/dev", "linux").is_err());
        args["location"] = "/C:/work".into();
        ssh_project_location(&mut args, "C:/Users/dev", "windows").unwrap();
        assert_eq!(args["location"], "C:/work");
    }

    #[test]
    fn a_server_project_folder_is_never_a_share_or_device_here() {
        assert!(server_path("/home/me/app", "linux"));
        assert!(server_path("C:/src/app", "windows"));
        assert!(!server_path("C:/src/app", "linux"));
        for path in [r"\\host\share", "//host/share", "//./pipe/x", "//?/UNC/host/share", "home/me", r"/home/a\b", ""] {
            assert!(!server_path(path, "linux"), "{path}");
            assert!(!server_path(path, "windows"), "{path}");
        }
    }

    #[test]
    fn a_typed_or_browsed_folder_is_named_as_the_server_names_it() {
        let win = |path| project_folder(path, r"C:\Users\me", "windows");
        assert_eq!(win("~"), "C:/Users/me");
        assert_eq!(win("~/src/app"), "C:/Users/me/src/app");
        assert_eq!(win(r"~\src"), "C:/Users/me/src");
        assert_eq!(win("/D:/src/app"), "D:/src/app");
        assert_eq!(win(r" D:\src\app "), "D:/src/app");
        let linux = |path| project_folder(path, "/home/me", "linux");
        assert_eq!(linux(""), "/home/me");
        assert_eq!(linux("~/app"), "/home/me/app");
        assert_eq!(linux("/C:/app"), "/C:/app");
        assert_eq!(sftp_path("C:/src/a.rs", "windows"), "/C:/src/a.rs");
        assert_eq!(sftp_path("/src/a.rs", "linux"), "/src/a.rs");
    }

    #[test]
    fn maps_uname_to_rust_platform_names() {
        assert_eq!(platform("Linux x86_64"), ("linux".into(), "x86_64".into()));
        assert_eq!(platform("Darwin arm64"), ("macos".into(), "aarch64".into()));
        assert_eq!(platform("Linux aarch64"), ("linux".into(), "aarch64".into()));
    }

    #[test]
    fn dogfood_marker_switches_p2p_upgrade_to_local_upload() {
        let dir = tempfile::tempdir().unwrap();
        let bin = ide_tools::server::cached_path(dir.path(), "0.1.60", "linux", "aarch64");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, b"release").unwrap();
        assert!(!has_local_server_override(dir.path(), "0.1.60", "linux", "aarch64"));
        std::fs::write(bin.parent().unwrap().join(DOGFOOD_MARKER_FILE), b"0123456789abcdef\n").unwrap();
        assert!(has_local_server_override(dir.path(), "0.1.60", "linux", "aarch64"));
    }

    #[test]
    fn a_dev_container_target_is_its_local_folder_and_configuration() {
        let target = RemoteTarget::DevContainer { folder: "/Users/me/app".into(), config: String::new() };
        let json = serde_json::to_value(&target).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "devContainer", "folder": "/Users/me/app", "config": "" }));
        assert_eq!(serde_json::from_value::<RemoteTarget>(json).unwrap(), target);
    }
}

ide_command::desktop_domain!(
    remote_bootstrap_folders,
    remote_bootstrap_list,
    remote_cancel_connect,
    remote_connect,
    remote_current,
    remote_devcontainer_check_requirements,
    remote_devcontainer_config_change,
    remote_devcontainer_remove,
    remote_devcontainer_resources,
    remote_devcontainer_set_limits,
    remote_devcontainer_storage,
    remote_disconnect,
    remote_download_local,
    remote_forward_port,
    remote_forwarded_ports,
    remote_import_local,
    remote_invoke,
    remote_new_project_invoke,
    remote_stop_backend,
    remote_stop_forwarding,
    remote_trust_remove_location,
    remote_trust_set,
    remote_trust_status,
    remote_upgrade_server,
);

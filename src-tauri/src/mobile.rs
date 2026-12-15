//! Phones paired with this desktop over iroh or SSH (`ide_pair`).
//!
//! A connected phone is a remote development client of this desktop's backend: its
//! windows (`mobile-<device>-…`) open projects on the shared [`ide_host::Host`], their
//! events go back over the phone's connection, and it can name no other window
//! (`rpc::serve_scoped`). A folder the desktop has open is the same project on the phone
//! (`ide_host::ProjectViews`): its documents, agents and terminals are the desktop's own.
//!
//! A remote project the desktop is connected to opens on the phone through that connection:
//! the phone's commands go to the same `openidea-server`, in a window of the phone's own label
//! there, and the server's events for it come back to the phone. When the phone disconnects
//! it detaches its live views. Local projects retained by the phone stay open until Close Project.
//!
//! A phone may also reach a remote host without this desktop: from the phone, the desktop lets
//! it in on an SSH host, connecting in the background if needed (`mobile_host_allow`, the server's `phone_allow`), and the
//! phone saves the host's address. Unpairing the phone takes that back on every such host, at the
//! next connection to the ones not connected then.
//!
//! The listener starts when the user pairs a phone, and at start-up once one is paired.

use crate::commands::window::OpenProject;
use crate::remote_dev::{Connection, MirroredEdit};
use crate::remote_iroh::IrohHostInfo;
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::remote_settings::SshConfiguration;
use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink};
use ide_host::catalogue::TrustClass;
use ide_host::rpc::{self, BoxFuture, Call, Dispatcher};
use ide_jsonrpc::Peer;
use ide_language::LanguageInfo;
use ide_pair::{Device, DeviceStore, Listener, SessionHandler, scope_for, scope_of};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

/// How long a pairing code stays valid.
const TICKET_TTL: Duration = Duration::from_secs(300);
/// The desktop's recent projects, which the phone lists as its own.
const PROJECTS_COMMAND: &str = "recent_projects";
/// A phone asks to reach a remote host directly (`location`: one of its remote projects).
const HOST_ALLOW_COMMAND: &str = "mobile_host_allow";
/// The projects open on the desktop, its windows' and the phones' (the title bar project popup's list).
const OPEN_PROJECTS_COMMAND: &str = "window_open_projects";
/// A phone closes project `location` in every desktop window that shows it.
const CLOSE_COMMAND: &str = "mobile_close_project";
/// How long a phone's close waits for the desktop windows to leave the project.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Mobile {
    /// The user's settings (`settings.toml`), read for the pairing relays.
    config_dir: PathBuf,
    key_file: PathBuf,
    devices_file: PathBuf,
    /// The hosts each phone may reach directly, and the access still to take back ([`HostGrants`]).
    hosts_file: PathBuf,
    hosts_lock: Mutex<()>,
    /// The connected devices by scope: their id and name.
    devices: Mutex<HashMap<String, (String, String)>>,
    /// The connection of each connected device, by scope.
    peers: Mutex<HashMap<String, Arc<OnceLock<Peer>>>>,
    listener: tokio::sync::OnceCell<Listener>,
    /// Phone windows on a remote project, by label, and the desktop connection they go through.
    remote: Mutex<HashMap<String, Remote>>,
}

/// A phone window's remote project: the desktop window connected to it, and that connection.
struct Remote {
    desktop: String,
    connection: Arc<Connection>,
}

impl Mobile {
    pub fn new(config_dir: &std::path::Path, data_dir: &std::path::Path) -> Self {
        Self {
            config_dir: config_dir.to_path_buf(),
            key_file: data_dir.join("mobile").join("endpoint.key"),
            devices_file: config_dir.join("mobile-devices.json"),
            hosts_file: config_dir.join("mobile-hosts.json"),
            hosts_lock: Mutex::default(),
            devices: Mutex::default(),
            peers: Mutex::default(),
            listener: tokio::sync::OnceCell::new(),
            remote: Mutex::default(),
        }
    }

    /// The event sink of a phone's window (its device's connection); `None` for a desktop window.
    pub fn sink(&self, window: &str) -> Option<SharedSink> {
        let scope = scope_of(window)?;
        let peer = self.peers.lock().entry(scope.to_owned()).or_default().clone();
        Some(rpc::event_sink(peer, Some(window.to_owned())))
    }

    /// A project opened or closed somewhere: the phones' lists of open projects are out of date.
    pub fn projects_changed(&self) {
        for peer in self.peers.lock().values().filter_map(|p| p.get()) {
            let _ = peer.notify("recentProjectsChanged", ());
        }
    }

    /// Whether a phone has been paired, so the listener should run from start-up.
    pub fn has_devices(&self) -> bool {
        !DeviceStore::load(&self.devices_file).is_empty()
    }

    async fn listener(&self, app: &AppHandle) -> IdeResult<&Listener> {
        self.listener
            .get_or_try_init(|| async {
                let relays = ide_pair::configured_relays(
                    &ide_workspace::SettingsStore::load(&self.config_dir, None).effective().mobile.relay_urls,
                );
                let endpoint = ide_pair::bind_desktop(&self.key_file, &relays)
                    .await
                    .map_err(|e| IdeError::internal(e.to_string()))?;
                let store = DeviceStore::load(&self.devices_file);
                let serving = app.clone();
                let handler: SessionHandler = Arc::new(move |session| {
                    let scope = scope_for(&session.device.id);
                    Box::pin(serve(serving.clone(), session.device, scope, session.recv, session.send))
                });
                let notifying = app.clone();
                let on_change = Arc::new(move || {
                    notifying.state::<AppState>().sink.emit(IdeEvent::MobileDevicesChanged);
                });
                tracing::info!(id = %endpoint.id(), "accepting paired phones");
                let listener = Listener::start(endpoint, store, desktop_name(), handler, on_change);
                #[cfg(unix)]
                let listener = {
                    let mut listener = listener;
                    let serving = app.clone();
                    if let Some(dir) = self.key_file.parent()
                        && let Err(e) = listener.listen_ssh(dir, move |device, scope, stream| {
                            let (reader, writer) = stream.into_split();
                            serve(serving.clone(), device, scope, reader, writer)
                        })
                    {
                        tracing::warn!("mobile SSH unavailable: {e}");
                    }
                    listener
                };
                Ok(listener)
            })
            .await
    }
}

/// Starts accepting paired phones in the background, when there are any.
pub fn start_if_paired(app: &AppHandle) {
    if !app.state::<AppState>().mobile.has_devices() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = app.state::<AppState>().mobile.listener(&app).await {
            tracing::warn!("cannot accept paired phones: {}", e.message);
        }
    });
}

fn desktop_name() -> String {
    whoami::devicename().ok().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "OpenIDEA".into())
}

/// Serves one connected phone until it disconnects, then detaches its live views.
async fn serve(
    app: AppHandle,
    device: Device,
    scope: String,
    reader: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    writer: impl tokio::io::AsyncWrite + Unpin + Send + 'static,
) {
    let state = app.state::<AppState>();
    let peer = Arc::new(OnceLock::new());
    state.mobile.peers.lock().insert(scope.clone(), peer.clone());
    state.mobile.devices.lock().insert(scope.clone(), (device.id, device.name.clone()));
    let mut dispatcher = Dispatcher::standard();
    let allowing = app.clone();
    dispatcher.add(HOST_ALLOW_COMMAND, TrustClass::Always, move |c| {
        let app = allowing.clone();
        async move { allow_on_host(&app, &c.window, &c.arg::<String>("location")?).await }
    });
    add_workspace_commands(&mut dispatcher, &app);
    dispatcher.add("languages", TrustClass::Always, |c| async move {
        Ok(c.host.languages.all().iter().map(LanguageInfo::from).collect::<Vec<_>>())
    });
    add_font_commands(&mut dispatcher);
    let listing = app.clone();
    dispatcher.add(PROJECTS_COMMAND, TrustClass::Always, move |_| {
        let app = listing.clone();
        async move {
            let projects = tokio::task::spawn_blocking(move || {
                let mut projects = app.state::<AppState>().recent.list_live();
                let menus = app.state::<crate::menu::MenuState>();
                projects.extend(menus.remote_recent.lock().iter().map(|remote| ide_workspace::RecentProject {
                    path: remote.location.clone().into(),
                    name: remote.name.clone(),
                    opened_at_ms: remote.opened_at_ms,
                    branch: None,
                    missing: false,
                }));
                projects.sort_by(|a, b| b.opened_at_ms.total_cmp(&a.opened_at_ms));
                projects
            })
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
            Ok(projects)
        }
    });
    let open = app.clone();
    dispatcher.add(OPEN_PROJECTS_COMMAND, TrustClass::Always, move |c| {
        let app = open.clone();
        async move { Ok(open_projects(&app, &c.window)) }
    });
    let naming = app.clone();
    dispatcher.add("mobile_host_names", TrustClass::Always, move |_| {
        let app = naming.clone();
        async move {
            let state = app.state::<AppState>();
            Ok(host_names(state.ssh.configs(), state.iroh.hosts()))
        }
    });
    let closing = app.clone();
    dispatcher.add(CLOSE_COMMAND, TrustClass::Always, move |c| {
        let app = closing.clone();
        async move { close_on_desktop(&app, &c.arg::<String>("location")?).await }
    });
    // Only clients with an explicit Close Project action opt in to keeping projects open.
    let recording = app.clone();
    dispatcher.replace("open_project", TrustClass::Always, move |c| {
        let app = recording.clone();
        async move {
            let keep = c.arg::<Option<bool>>("keepOpen")?.unwrap_or_default();
            let info = ide_host::ops::project::open_project(&c.host, &c.window, c.arg("path")?).await?;
            let state = app.state::<AppState>();
            let project = c.host.project(&c.window)?;
            if keep {
                c.host.retain_project(&project);
            }
            if let Err(e) = state.record_project(&project) {
                tracing::warn!("cannot record {}: {}", project.root.display(), e.message);
            }
            state.mobile.projects_changed();
            Ok(info)
        }
    });
    let notifying = app.clone();
    dispatcher.after("close_project", move |_, _| notifying.state::<AppState>().mobile.projects_changed());
    let routing = app.clone();
    let routed: Arc<HashSet<&'static str>> = Arc::new(crate::commands::routed().into_iter().collect());
    dispatcher.intercept(Arc::new(move |call, cmd| route(&routing, &routed, call, cmd)));
    tracing::info!(device = %device.name, "phone connected");
    rpc::serve_scoped(state.host.clone(), dispatcher, peer.clone(), reader, writer, Some(scope.clone())).await;
    tracing::info!(device = %device.name, "phone disconnected");
    {
        let mut peers = state.mobile.peers.lock();
        if peers.get(&scope).is_none_or(|p| !Arc::ptr_eq(p, &peer)) {
            return;
        }
        peers.remove(&scope);
        state.mobile.devices.lock().remove(&scope);
    }
    let remote: Vec<String> = state.mobile.remote.lock().keys().filter(|w| w.starts_with(&scope)).cloned().collect();
    for window in remote {
        leave_remote(&state, &window);
    }
    for window in state.host.windows() {
        if window.starts_with(&scope) {
            state.host.close_project_detached(&window);
        }
    }
    state.mobile.projects_changed();
}

fn add_workspace_commands(dispatcher: &mut Dispatcher, app: &AppHandle) {
    let naming = app.clone();
    dispatcher.add("mobile_host_names", TrustClass::Always, move |_| {
        let app = naming.clone();
        async move {
            let state = app.state::<AppState>();
            let ssh: HashMap<_, _> = state
                .ssh
                .configs()
                .into_iter()
                .map(|c| {
                    let name = if c.name.trim().is_empty() { c.host } else { c.name };
                    (c.id, name)
                })
                .collect();
            let iroh: HashMap<_, _> = state.iroh.hosts().into_iter().map(|h| (h.id, h.name)).collect();
            Ok(serde_json::json!({ "ssh": ssh, "iroh": iroh }))
        }
    });
    #[cfg(unix)]
    dispatcher.add("host_list_dir", TrustClass::Always, |c| async move {
        let path: String = c.arg("path")?;
        let home = dirs::home_dir().ok_or_else(|| IdeError::unavailable("cannot locate the home folder"))?;
        tokio::task::spawn_blocking(move || ide_host::phones::list_host_dir(&path, &home))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
    });
    let identifying = app.clone();
    dispatcher.add("mobile_workspace_identity", TrustClass::Always, move |c| {
        let app = identifying.clone();
        async move {
            let state = app.state::<AppState>();
            let remote = state.mobile.remote.lock().get(&c.window).map(|r| r.connection.clone());
            if let Some(remote) = remote {
                let peer = remote.host_peer().ok_or_else(|| IdeError::unavailable("remote disconnected"))?;
                let instance = crate::remote_dev::host_instance(&peer).await?;
                return Ok(serde_json::json!({ "instance": instance, "home": remote.home }));
            }
            c.host.project(&c.window)?;
            let instance = state
                .mobile
                .listener
                .get()
                .map(|listener| format!("desktop:{}:{}", listener.endpoint().id(), std::process::id()));
            Ok(serde_json::json!({ "instance": instance, "home": dirs::home_dir() }))
        }
    });
    dispatcher.add("mobile_retain_project", TrustClass::Always, |c| async move {
        let project = c.host.project(&c.window)?;
        c.host.retain_project(&project);
        Ok(())
    });
}

/// Exposes the desktop's installed font catalog and user font bytes to a paired phone.
/// `user_font_data` returns the same binary bundle as the desktop IPC command, base64-encoded
/// so it crosses JSON-RPC cleanly.
fn add_font_commands(dispatcher: &mut Dispatcher) {
    dispatcher.add("system_font_families", TrustClass::Always, |c| async move {
        let refresh = c.arg::<Option<bool>>("refresh")?.unwrap_or(false);
        tokio::task::spawn_blocking(move || ide_fonts::families(refresh).to_vec())
            .await
            .map_err(|e| IdeError::internal(e.to_string()))
    });
    dispatcher.add("user_font_data", TrustClass::Always, |c| async move {
        let family = c.arg::<String>("family")?;
        let bytes = tokio::task::spawn_blocking(move || ide_fonts::user_font_data(&family))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
            .map_err(|e| IdeError::invalid(e.to_string()))?;
        use base64::Engine as _;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    });
}

/// Project locations keep their routing IDs. Send only the labels, not the connection profiles.
fn host_names(configs: Vec<SshConfiguration>, hosts: Vec<IrohHostInfo>) -> Value {
    let ssh: HashMap<_, _> = configs
        .into_iter()
        .map(|c| {
            let name = if c.name.trim().is_empty() { c.host } else { c.name };
            (c.id, name)
        })
        .collect();
    let iroh: HashMap<_, _> = hosts.into_iter().map(|h| (h.id, h.name)).collect();
    serde_json::json!({ "ssh": ssh, "iroh": iroh })
}

/// The location of the project `window` shows: a local folder, or `ssh://…` / `wsl://…` through
/// the window's (a desktop window's or a phone's) connection to a remote host.
fn window_location(state: &AppState, window: &str) -> Option<String> {
    if let Some(c) = state.remote_dev.get(window) {
        return Some(crate::remote_dev::remote_location(&c.target, &c.root));
    }
    if let Some(r) = state.mobile.remote.lock().get(window) {
        return Some(crate::remote_dev::remote_location(&r.connection.target, &r.connection.root));
    }
    let project = state.host.project(window).ok().filter(|p| !p.light)?;
    Some(ide_core::ipc_path::to_ipc(&project.root))
}

/// The projects open in the desktop's windows and the phones', each once; `current` marks the
/// one phone window `window` shows.
fn open_projects(app: &AppHandle, window: &str) -> Vec<OpenProject> {
    let state = app.state::<AppState>();
    let current = window_location(&state, window);
    let phones: Vec<String> = state.mobile.remote.lock().keys().cloned().collect();
    let mut windows = crate::windows::project_window_labels(app);
    let mut mobile = state
        .host
        .windows()
        .into_iter()
        .filter(|w| scope_of(w).is_some() || ide_host::Host::is_retained(w))
        .collect::<Vec<_>>();
    mobile.extend(phones);
    mobile.sort();
    windows.extend(mobile);
    let mut seen = HashSet::new();
    windows
        .iter()
        .filter_map(|w| window_location(&state, w))
        .filter(|location| seen.insert(location.clone()))
        .map(|location| {
            let (root, remote) = match crate::remote_dev::parse_remote_location(&location) {
                Some((target, root)) => (root, Some(target)),
                None => (location.clone(), None),
            };
            let name = root.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default().to_owned();
            OpenProject {
                name,
                root: PathBuf::from(root),
                current: current.as_deref() == Some(location.as_str()),
                remote,
            }
        })
        .collect()
}

/// Closes project `location` in each desktop window showing it, as File › Close Project there
/// would without asking: the phone has asked already. Resolves once they have left it.
async fn close_on_desktop(app: &AppHandle, location: &str) -> IdeResult<()> {
    let state = app.state::<AppState>();
    let showing = || -> Vec<String> {
        crate::windows::project_window_labels(app)
            .into_iter()
            .filter(|w| window_location(&state, w).as_deref() == Some(location))
            .collect()
    };
    let held = state
        .host
        .windows()
        .into_iter()
        .find(|w| ide_host::Host::is_retained(w) && window_location(&state, w).as_deref() == Some(location));
    let route = crate::menu::MenuRoute { action: "file.closeProject".into(), arg: Some(location.into()) };
    for window in showing() {
        app.emit_to(window.as_str(), crate::menu::MENU_EVENT, &route).map_err(|e| IdeError::internal(e.to_string()))?;
    }
    let deadline = tokio::time::Instant::now() + CLOSE_TIMEOUT;
    while !showing().is_empty() {
        if tokio::time::Instant::now() >= deadline {
            return Err(IdeError::unavailable(format!("{location} is still open on {}", desktop_name())));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if let Some(held) = held {
        state.host.close_retained_project(&held).await?;
        state.mobile.projects_changed();
    }
    Ok(())
}

/// Answers a phone window's call on its remote project, through the desktop's connection: the
/// opening and closing of a project, and every command the server serves while one is open.
/// The rest run here.
fn route(
    app: &AppHandle,
    routed: &HashSet<&'static str>,
    call: &Call,
    cmd: &str,
) -> Option<BoxFuture<IdeResult<Value>>> {
    let state = app.state::<AppState>();
    let window = call.window.clone();
    if cmd == "open_project" {
        let location = call.arg::<String>("path").ok()?;
        let Some((target, root)) = crate::remote_dev::parse_remote_location(&location) else {
            leave_remote(&state, &window);
            return None;
        };
        let app = app.clone();
        return Some(Box::pin(async move { open_remote(&app, &window, &target, &root).await }));
    }
    let (desktop, connection) = {
        let remote = state.mobile.remote.lock();
        let r = remote.get(&window)?;
        (r.desktop.clone(), r.connection.clone())
    };
    if cmd == "close_project" {
        leave_remote(&state, &window);
        return Some(Box::pin(async { Ok(Value::Null) }));
    }
    if !routed.contains(cmd) {
        return None;
    }
    let mut args = call.args.clone();
    if let Value::Object(map) = &mut args {
        for (name, value) in map.iter_mut() {
            if value.get("$channel").is_some() {
                let emit = match call.channel::<Value>(name) {
                    Ok(emit) => emit,
                    Err(e) => return Some(Box::pin(async move { Err(e) })),
                };
                let id = connection.open_channel(Arc::new(move |data| emit(data)));
                *value = serde_json::json!({ "$channel": id });
            }
        }
    }
    let (app, cmd) = (app.clone(), cmd.to_owned());
    Some(Box::pin(async move {
        let edit = (cmd == "doc_edit").then(|| args.clone());
        let result = connection.invoke(&window, cmd, args).await?;
        if let Some(edit) = edit.and_then(|args| MirroredEdit::of(&args, &result)) {
            crate::remote_dev::mirror_edit(&app, &connection, &desktop, &window, edit);
        }
        Ok(result)
    }))
}

/// Opens remote project `root` of `target` in phone window `window`: the project the desktop
/// window connected to it has open, joined on the server as another of its windows.
async fn open_remote(
    app: &AppHandle,
    window: &str,
    target: &crate::remote_dev::RemoteTarget,
    root: &str,
) -> IdeResult<Value> {
    let state = app.state::<AppState>();
    let (connection, desktop) = match connected(&state, target, root) {
        Some(connected) => connected,
        None => connect_on_desktop(app, target, root).await?,
    };
    leave_remote(&state, window);
    state.host.close_project_detached(window);
    let path = Value::String(connection.root.clone());
    let info = connection.invoke(window, "open_project".into(), serde_json::json!({ "path": path })).await?;
    {
        let mut phones = connection.phones.lock();
        if !phones.iter().any(|p| p == window) {
            phones.push(window.to_owned());
        }
    }
    state.mobile.remote.lock().insert(window.to_owned(), Remote { desktop, connection });
    state.mobile.projects_changed();
    tracing::info!(window, root, "phone opened a remote project through the desktop");
    Ok(info)
}

/// How long a phone waits for the desktop window it opened to connect to a remote project.
const REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(180);

/// The desktop window connected to folder `root` of `target`, and its connection.
fn connected(
    state: &AppState,
    target: &crate::remote_dev::RemoteTarget,
    root: &str,
) -> Option<(Arc<Connection>, String)> {
    let window = state.remote_dev.window_of(target, root)?;
    Some((state.remote_dev.get(&window)?, window))
}

/// Opens folder `root` of `target` in a desktop window and waits for it to connect, so the phone
/// can go through that connection.
async fn connect_on_desktop(
    app: &AppHandle,
    target: &crate::remote_dev::RemoteTarget,
    root: &str,
) -> IdeResult<(Arc<Connection>, String)> {
    let location = crate::remote_dev::remote_location(target, root);
    let label = match crate::windows::open_remote_window(app, target, root, true, None)? {
        crate::windows::OpenOutcome::Opened { label } | crate::windows::OpenOutcome::Focused { label } => label,
        crate::windows::OpenOutcome::Current => return Err(IdeError::internal("no desktop window for the project")),
    };
    tracing::info!(%label, %location, "phone asked the desktop to connect to a remote project");
    let state = app.state::<AppState>();
    let deadline = tokio::time::Instant::now() + REMOTE_CONNECT_TIMEOUT;
    loop {
        if let Some(connected) = connected(&state, target, root) {
            return Ok(connected);
        }
        if app.get_webview_window(&label).is_none() {
            return Err(IdeError::unavailable(format!("{location}: the window on {} was closed", desktop_name())));
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(IdeError::unavailable(format!(
                "{location} did not connect on {}: check the window there",
                desktop_name()
            )));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Phone window `window` leaves its remote project, if it has one.
fn leave_remote(state: &AppState, window: &str) {
    let Some(Remote { connection, .. }) = state.mobile.remote.lock().remove(window) else { return };
    connection.phones.lock().retain(|p| p != window);
    state.mobile.projects_changed();
    let window = window.to_owned();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = connection.invoke(&window, "close_project".into(), Value::Null).await {
            tracing::debug!("{window}: leaving the remote project: {}", e.message);
        }
    });
}

/// The desktop's connection to a remote project ended: the phones' windows on it lose it too.
pub fn remote_closed(app: &AppHandle, connection: &Arc<Connection>) {
    let phones = std::mem::take(&mut *connection.phones.lock());
    if phones.is_empty() {
        return;
    }
    let mobile = app.state::<AppState>().mobile.clone();
    let mut remote = mobile.remote.lock();
    for phone in phones {
        if remote.get(&phone).is_some_and(|r| Arc::ptr_eq(&r.connection, connection)) {
            remote.remove(&phone);
            if let Some(sink) = mobile.sink(&phone) {
                sink.emit(IdeEvent::RemoteConnectionLost {
                    host: connection.host.clone(),
                    taken_over: false,
                    oom_message: None,
                    oom_config_path: None,
                });
            }
        }
    }
    drop(remote);
    mobile.projects_changed();
}

/// A remote host a phone may reach directly, as the phone saves it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AllowedHost {
    /// The host's name in the phone's remote project locations (`ssh://<name>/…`).
    name: String,
    /// The server's `iroh::EndpointAddr`.
    addr: Value,
}

/// The hosts each phone may reach directly, by the host's location (`ssh://name/`), and the
/// devices to take back on hosts that weren't connected when their phone was unpaired.
#[derive(Default, Serialize, serde::Deserialize)]
struct HostGrants {
    #[serde(default)]
    granted: HashMap<String, Vec<String>>,
    #[serde(default)]
    revoke: HashMap<String, Vec<String>>,
}

impl Mobile {
    fn update_grants<T>(&self, change: impl FnOnce(&mut HostGrants) -> T) -> T {
        let _one = self.hosts_lock.lock();
        let mut grants: HostGrants =
            std::fs::read(&self.hosts_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let result = change(&mut grants);
        match serde_json::to_vec_pretty(&grants) {
            Ok(bytes) => {
                if let Err(e) = std::fs::write(&self.hosts_file, bytes) {
                    tracing::warn!("cannot save {}: {e}", self.hosts_file.display());
                }
            }
            Err(e) => tracing::warn!("cannot save the hosts phones reach: {e}"),
        }
        result
    }
}

fn host_key(target: &crate::remote_dev::RemoteTarget) -> String {
    crate::remote_dev::remote_location(target, "")
}

async fn phone_command(peer: &Peer, cmd: &str, args: Value) -> IdeResult<Value> {
    let call = rpc::Invoke { window: crate::remote_dev::SERVER_WINDOW.into(), cmd: cmd.into(), args };
    peer.request("invoke", call, None).await.map_err(rpc::error_from_reply)
}

/// Lets the phone reach an SSH or P2P host without opening a project in a desktop window.
async fn allow_on_host(app: &AppHandle, window: &str, location: &str) -> IdeResult<AllowedHost> {
    let state = app.state::<AppState>();
    let (target, _) = crate::remote_dev::parse_remote_location(location)
        .ok_or_else(|| IdeError::invalid(format!("{location} is not a remote project")))?;
    // WSL and dev containers run on this computer: without it there is nothing to reach.
    if !matches!(&target, crate::remote_dev::RemoteTarget::Ssh { .. } | crate::remote_dev::RemoteTarget::Iroh { .. }) {
        return Err(IdeError::invalid("only an SSH or P2P host can be reached without the computer"));
    }
    let device = scope_of(window).and_then(|scope| state.mobile.devices.lock().get(scope).cloned());
    let Some((id, name)) = device else { return Err(IdeError::unavailable("this phone is not connected")) };
    let key = host_key(&target);
    let existing = state
        .remote_dev
        .all()
        .into_iter()
        .filter(|(_, c)| c.target == target)
        .find_map(|(_, c)| c.host_peer().map(|peer| (peer, c.host.clone())));
    let (peer, host_name) = match (existing, &target) {
        (Some((peer, _)), crate::remote_dev::RemoteTarget::Ssh { config }) => (peer, config.clone()),
        (Some((peer, host)), crate::remote_dev::RemoteTarget::Iroh { .. }) => (peer, host),
        (None, crate::remote_dev::RemoteTarget::Ssh { config }) => {
            let peer =
                tokio::time::timeout(REMOTE_CONNECT_TIMEOUT, crate::remote_dev::attach_for_phone(&state, config))
                    .await
                    .map_err(|_| IdeError::unavailable("Timed out connecting to the SSH host"))??;
            revoke_pending(&state.mobile, &key, &peer).await;
            (peer, config.clone())
        }
        (None, crate::remote_dev::RemoteTarget::Iroh { host }) => {
            let (peer, host_name) =
                tokio::time::timeout(REMOTE_CONNECT_TIMEOUT, crate::remote_dev::attach_for_phone_iroh(&state, host))
                    .await
                    .map_err(|_| IdeError::unavailable("Timed out connecting to the P2P host"))??;
            revoke_pending(&state.mobile, &key, &peer).await;
            (peer, host_name)
        }
        _ => unreachable!(),
    };
    // The phone can be unpaired while the remote host connects or installs the server.
    let paired = || state.mobile.listener.get().is_some_and(|l| l.devices().iter().any(|(d, _)| d.id == id));
    if !paired() {
        return Err(IdeError::cancelled());
    }
    let reply = phone_command(&peer, "phone_allow", serde_json::json!({ "device": id, "name": name })).await?;
    state.mobile.update_grants(|grants| {
        let hosts = grants.granted.entry(id.clone()).or_default();
        if !hosts.contains(&key) {
            hosts.push(key.clone());
        }
        if let Some(pending) = grants.revoke.get_mut(&key) {
            pending.retain(|d| d != &id);
        }
    });
    if !paired() {
        revoke_on_hosts(app, &id);
        revoke_pending(&state.mobile, &key, &peer).await;
        return Err(IdeError::cancelled());
    }
    tracing::info!(device = %name, host = %host_name, "a phone may reach the host directly");
    Ok(AllowedHost { name: host_name, addr: reply.get("addr").cloned().unwrap_or(Value::Null) })
}

/// Takes back device `id`'s access to the hosts it may reach directly: now on the connected ones,
/// at their next connection on the others.
fn revoke_on_hosts(app: &AppHandle, id: &str) {
    let state = app.state::<AppState>();
    let hosts = state.mobile.update_grants(|grants| {
        let hosts = grants.granted.remove(id).unwrap_or_default();
        for key in &hosts {
            let pending = grants.revoke.entry(key.clone()).or_default();
            if !pending.iter().any(|d| d == id) {
                pending.push(id.to_owned());
            }
        }
        hosts
    });
    for (_, connection) in state.remote_dev.all() {
        if hosts.contains(&host_key(&connection.target)) {
            remote_connected(app, &connection);
        }
    }
}

/// A connection to a remote host is up: takes back the access of phones unpaired since.
pub fn remote_connected(app: &AppHandle, connection: &Arc<Connection>) {
    let state = app.state::<AppState>();
    state.mobile.projects_changed();
    let key = host_key(&connection.target);
    if let Some(peer) = connection.host_peer() {
        let mobile = state.mobile.clone();
        tauri::async_runtime::spawn(async move { revoke_pending(&mobile, &key, &peer).await });
    }
}

async fn revoke_pending(mobile: &Mobile, key: &str, peer: &Peer) {
    let pending = mobile.update_grants(|grants| grants.revoke.get(key).cloned().unwrap_or_default());
    for id in pending {
        let args = serde_json::json!({ "device": id });
        match phone_command(peer, "phone_revoke", args).await {
            Ok(_) => mobile.update_grants(|grants| {
                if let Some(left) = grants.revoke.get_mut(key) {
                    left.retain(|d| d != &id);
                    if left.is_empty() {
                        grants.revoke.remove(key);
                    }
                }
            }),
            Err(e) => tracing::warn!(host = %key, "cannot take back an unpaired phone's access: {}", e.message),
        }
    }
}

/// A pairing code to show as a QR code.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairing {
    /// What the QR code holds (`openidea-pair:…`).
    pub ticket: String,
    /// The QR code as an SVG document.
    pub qr_svg: String,
    pub expires_in_secs: u32,
    /// This desktop's name, as the phone shows it.
    pub desktop: String,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    /// Milliseconds since the Unix epoch.
    pub paired_at_ms: f64,
    pub online: bool,
}

/// Starts accepting phones and gives the pairing code: the current one while it works, else a new one.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_pair(app: AppHandle, state: State<'_, AppState>) -> IdeResult<MobilePairing> {
    let listener = state.mobile.listener(&app).await?;
    let (ticket, left) = listener.ticket(TICKET_TTL).await;
    let text = ticket.encode();
    let qr = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L)
        .map_err(|e| IdeError::internal(e.to_string()))?;
    let qr_svg = qr.render::<qrcode::render::svg::Color>().quiet_zone(true).min_dimensions(240, 240).build();
    Ok(MobilePairing { ticket: text, qr_svg, expires_in_secs: left.as_secs() as u32, desktop: ticket.desktop })
}

/// Stops the current pairing code from pairing anything.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_cancel_pairing(state: State<'_, AppState>) -> IdeResult<()> {
    if let Some(listener) = state.mobile.listener.get() {
        listener.cancel_pairing();
    }
    Ok(())
}

/// The paired phones, each with whether it is connected now.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_devices(state: State<'_, AppState>) -> IdeResult<Vec<MobileDevice>> {
    let devices = match state.mobile.listener.get() {
        Some(listener) => listener.devices(),
        None => DeviceStore::load(&state.mobile.devices_file).list().into_iter().map(|d| (d, false)).collect(),
    };
    Ok(devices
        .into_iter()
        .map(|(d, online)| MobileDevice { id: d.id, name: d.name, paired_at_ms: d.paired_at as f64 * 1000.0, online })
        .collect())
}

/// Forgets a paired phone and drops its connection; it has to pair again.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_device_remove(app: AppHandle, state: State<'_, AppState>, id: String) -> IdeResult<()> {
    let removed = match state.mobile.listener.get() {
        Some(listener) => listener.remove(&id)?,
        None => DeviceStore::load(&state.mobile.devices_file).remove(&id)?,
    };
    if removed && state.mobile.listener.get().is_none() {
        app.state::<AppState>().sink.emit(IdeEvent::MobileDevicesChanged);
    }
    revoke_on_hosts(&app, &id);
    Ok(())
}

ide_command::desktop_domain!(mobile_cancel_pairing, mobile_device_remove, mobile_devices, mobile_pair);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_host_names_keep_transport_ids_separate_and_omit_connection_details() {
        let configs = vec![
            SshConfiguration {
                id: "one".into(),
                name: "Build VM".into(),
                host: "build.example.com".into(),
                user: "dev".into(),
                ..Default::default()
            },
            SshConfiguration { id: "two".into(), name: "  ".into(), host: "lab".into(), ..Default::default() },
        ];
        let hosts = vec![IrohHostInfo {
            id: "one".into(),
            name: "Studio".into(),
            paired_at: 1,
            ssh_config: Some("two".into()),
        }];
        assert_eq!(
            host_names(configs, hosts),
            serde_json::json!({ "ssh": { "one": "Build VM", "two": "lab" }, "iroh": { "one": "Studio" } })
        );
    }
}

//! Plugins: Tauri adapter over `ide_host::plugins::PluginHost`. Each window
//! subscribes once with `plugin_subscribe(channel)` and receives
//! [`PluginEvent`]s addressed to it (notifications, consent requests, tasks)
//! plus broadcasts (list/theme/status item changes).

use crate::commands::window::{ProgressThrottle, UpdateProgress};
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use ide_extension::ActivationEvent;
use ide_extension::install_set::InstallSet;
use ide_host::plugins::intellij::{self, InstalledIntellijTheme, IntellijThemeSource};
use ide_host::plugins::{
    ActiveTheme, CatalogPlugin, Consent, ConsentedPackage, DownloadWatch, EventKind, HostWorkspace, InstallPreview,
    PackageFile, PluginEvent, PluginEventSink, PluginHost, PluginHostConfig, PluginInfo, PluginScreenshot,
    PluginsSnapshot,
};
use ide_plugin::Limits;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Window};

/// How long `plugin_list` waits for the startup load before answering with what it has.
const INITIAL_LOAD_WAIT: Duration = Duration::from_secs(5);

/// Plugin changes (install, enable, grants) reach remote servers after this quiet time.
const REMOTE_SYNC_DELAY: Duration = Duration::from_millis(800);

const MAX_PENDING_DIALOGS: usize = 32;

#[derive(Default)]
struct Subscribers {
    channels: BTreeMap<String, Channel<PluginEvent>>,
    pending_dialogs: Vec<PluginEvent>,
}

impl Subscribers {
    fn subscribe(&mut self, label: &str, channel: Channel<PluginEvent>) {
        self.pending_dialogs.retain(|event| channel.send(event.clone()).is_err());
        self.channels.insert(label.to_owned(), channel);
    }

    /// Sends `event` to `client`, or without one to every window `allowed` accepts. A modeless
    /// dialog revealed from a background event, or a permission dialog, opens in one window: `preferred` (the last
    /// focused) when it can take it, else the first that can; with none subscribed yet it
    /// waits for the next window.
    fn deliver(
        &mut self,
        client: Option<&str>,
        event: PluginEvent,
        allowed: &dyn Fn(&str) -> bool,
        preferred: Option<&str>,
    ) {
        match client {
            Some(label) => {
                if !allowed(label) {
                    return;
                }
                if let Some(channel) = self.channels.get(label)
                    && channel.send(event).is_err()
                {
                    self.channels.remove(label);
                }
            }
            // The host only allows a declared modeless dialog to be revealed without a window.
            None if matches!(event, PluginEvent::RevealView { .. } | PluginEvent::ConsentRequested { .. }) => {
                let mut labels: Vec<String> = self.channels.keys().filter(|l| allowed(l)).cloned().collect();
                if let Some(first) = preferred.and_then(|p| labels.iter().position(|l| l == p)) {
                    labels[..=first].rotate_right(1);
                }
                let delivered = labels.into_iter().any(|label| {
                    let sent = self.channels.get(&label).is_some_and(|ch| ch.send(event.clone()).is_ok());
                    if !sent {
                        self.channels.remove(&label);
                    }
                    sent
                });
                if !delivered
                    && self.pending_dialogs.len() < MAX_PENDING_DIALOGS
                    && !self.pending_dialogs.contains(&event)
                {
                    self.pending_dialogs.push(event);
                }
            }
            None => self.channels.retain(|label, ch| !allowed(label) || ch.send(event.clone()).is_ok()),
        }
    }
}

static SUBSCRIBERS: LazyLock<Mutex<Subscribers>> = LazyLock::new(Default::default);

fn window_project_scope(state: &AppState, window: &str) -> (Option<PathBuf>, Option<String>) {
    let owner = AppState::owner_window(window);
    if let Some(c) = state.remote_dev.get(owner) {
        return (None, Some(c.project_key()));
    }
    if let Ok(p) = state.project(owner) {
        let key = ide_host::plugins::local_project_key(&p.root);
        return (Some(p.root.clone()), Some(key));
    }
    (None, None)
}

fn active_remote_project_keys(state: &AppState) -> std::collections::BTreeSet<String> {
    state.remote_dev.all().into_iter().map(|(_, c)| c.project_key()).collect()
}

fn deliver_filtered(app: Option<&AppHandle>, client: Option<&str>, event: PluginEvent) {
    let plugin_id = event.plugin_id().map(str::to_owned);
    let state = app.and_then(|a| a.try_state::<AppState>());
    let allowed = |label: &str| -> bool {
        let (Some(pid), Some(state)) = (plugin_id.as_deref(), state.as_deref()) else {
            return true;
        };
        let (_, project_key) = window_project_scope(state, label);
        state.plugins.is_enabled_for_key(pid, project_key.as_deref())
    };
    let preferred = app.and_then(|a| a.try_state::<crate::windows::WindowsState>()).and_then(|w| w.last_focused());
    SUBSCRIBERS.lock().deliver(client, event, &allowed, preferred.as_deref());
}

/// Delivers a plugin event to one window (remote windows: from their server).
pub(crate) fn deliver_to(window: &str, event: PluginEvent) {
    deliver_filtered(None, Some(window), event);
}

/// Re-syncs remote servers' plugins once plugin changes settle, coalescing bursts so at most
/// one sync runs at a time and any changes arriving mid-sync trigger one trailing pass.
fn schedule_remote_sync(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static RUNNING: AtomicBool = AtomicBool::new(false);
    static PENDING: AtomicBool = AtomicBool::new(false);
    PENDING.store(true, Ordering::Release);
    if RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(REMOTE_SYNC_DELAY).await;
            PENDING.store(false, Ordering::Release);
            if let Some(state) = app.try_state::<crate::state::AppState>() {
                for (window, connection) in state.remote_dev.all() {
                    crate::remote_dev::sync_plugin_packages(&state.plugins, &connection, &window).await;
                }
            }
            if !PENDING.load(Ordering::Acquire) {
                RUNNING.store(false, Ordering::Release);
                if !PENDING.load(Ordering::Acquire) || RUNNING.swap(true, Ordering::AcqRel) {
                    break;
                }
            }
        }
    });
}

/// Creates the host over `<app-data>/plugins` and loads installed plugins in
/// the background (no Wasm is instantiated until an activation event).
pub fn create_host(app: &AppHandle, data_dir: &Path, project_host: &Arc<ide_host::Host>) -> IdeResult<Arc<PluginHost>> {
    let projects = Arc::downgrade(project_host);
    // The existing event sink owns the desktop reference. An optional input reader only borrows it.
    let app = Arc::new(app.clone());
    #[cfg(any(windows, target_os = "macos"))]
    let input_app = Arc::downgrade(&app);
    let sink = move |client: Option<&str>, event: PluginEvent| {
        if matches!(event, PluginEvent::CommandsChanged)
            && app.try_state::<crate::state::AppState>().is_some_and(|s| !s.remote_dev.all().is_empty())
        {
            schedule_remote_sync(&app);
        }
        if matches!(event, PluginEvent::LanguagesChanged) {
            if let Some(projects) = projects.upgrade() {
                projects.plugin_languages_changed();
            }
            // Remote windows: their servers run the languages.
            if let Some(state) = app.try_state::<crate::state::AppState>() {
                let plugins = state.plugins.clone();
                for (window, connection) in state.remote_dev.all() {
                    let plugins = plugins.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::remote_dev::sync_plugin_languages(&plugins, &connection, &window).await
                    });
                }
            }
        }
        // A local path can also exist on a remote server. Its windows get their own events via deliver_to.
        if matches!(event, PluginEvent::LineMarkersChanged { .. }) {
            if let Some(projects) = projects.upgrade() {
                for window in projects.windows() {
                    deliver_filtered(Some(&app), Some(&window), event.clone());
                }
            }
            return;
        }
        deliver_filtered(Some(&app), client, event);
    };
    let host = ide_host::plugins::construct(host_config(data_dir, project_host, Arc::new(sink)))?;
    #[cfg(any(windows, target_os = "macos"))]
    super::input_method::install_reader(input_app, &host);
    Ok(host)
}

/// The plugins under `<app-data>/plugins`, for the projects of `project_host`.
pub(crate) fn host_config(
    data_dir: &Path,
    project_host: &Arc<ide_host::Host>,
    sink: Arc<dyn PluginEventSink>,
) -> PluginHostConfig {
    let weak = Arc::downgrade(project_host);
    PluginHostConfig {
        plugins_dir: data_dir.join("plugins"),
        sink,
        workspace: Some(Arc::new(HostWorkspace(Arc::downgrade(project_host)))),
        secret_store: {
            #[cfg(target_os = "macos")]
            {
                Some(Arc::new(KeychainSecrets))
            }
            #[cfg(not(target_os = "macos"))]
            {
                None
            }
        },
        // Secret Service / Windows Credential Manager elsewhere, like saved SSH and agent values.
        use_credential_store: !cfg!(target_os = "macos"),
        // The official plugins (published with each release) are listed until the user picks another index.
        default_market_url: Some(ide_host::plugins::OFFICIAL_MARKET_INDEX.into()),
        downloads: Some(project_host.global_settings.effective().tool_downloads),
        project_policy: Some(Arc::new(move |root| {
            weak.upgrade().is_some_and(|host| host.trust.trusted(root).unwrap_or(false))
        })),
        host_wiring: Some(project_host.clone()),
        limits: Limits::default(),
        timing: Default::default(),
    }
}

fn join_err(e: impl std::fmt::Display) -> IdeError {
    IdeError::internal(e.to_string())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(join_err)?
}

/// Routes this window's plugin events to `on_event` (replaces an earlier subscription).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_subscribe(window: Window, on_event: Channel<PluginEvent>) {
    SUBSCRIBERS.lock().subscribe(window.label(), on_event);
}

/// Installed and linked plugins plus the project plugins of this window's
/// project (`<project>/.openidea/plugins/*`, rescanned on every call), with
/// the UI contributions to project.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_list(window: Window, state: State<'_, AppState>) -> IdeResult<PluginsSnapshot> {
    let host = state.plugins.clone();
    let (dev_root, project_key) = window_project_scope(&state, window.label());
    let remote_keys = active_remote_project_keys(&state);
    blocking(move || {
        // A window opened at startup would otherwise see no plugins and drop the selected theme.
        host.wait_initial_load(INITIAL_LOAD_WAIT);
        host.sync_links();
        host.set_remote_projects(remote_keys);
        if let Some(root) = &dev_root {
            host.sync_project(root);
        }
        Ok(host.list_for_scope(dev_root.as_deref(), project_key.as_deref()))
    })
    .await
}

#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_set_enabled(
    window: Window,
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> IdeResult<()> {
    let host = state.plugins.clone();
    let (_, project_key) = window_project_scope(&state, window.label());
    let remote_keys = active_remote_project_keys(&state);
    blocking(move || {
        host.set_remote_projects(remote_keys);
        host.set_enabled_in_scope(&id, enabled, project_key.as_deref())
    })
    .await
}

/// Sets or clears a per-project enablement override for `id` in this window's project.
/// When `only_this_project` is true, disables `id` globally and enables it exclusively for this project.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_set_project_enabled(
    window: Window,
    state: State<'_, AppState>,
    id: String,
    enabled: Option<bool>,
    only_this_project: bool,
) -> IdeResult<()> {
    let host = state.plugins.clone();
    let (_, project_key) = window_project_scope(&state, window.label());
    let Some(project_key) = project_key else {
        return Err(IdeError::invalid("per-project plugin enablement requires an open project"));
    };
    let remote_keys = active_remote_project_keys(&state);
    blocking(move || {
        host.set_remote_projects(remote_keys);
        host.set_enabled_for_project(&id, &project_key, enabled, only_this_project)
    })
    .await
}

/// Validates the package in `path` for the install page (nothing is copied). `together`: the
/// packages installed together with it, whose APIs it may call.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_preview_install(
    state: State<'_, AppState>,
    path: PathBuf,
    together: Vec<PathBuf>,
) -> IdeResult<InstallPreview> {
    let host = state.plugins.clone();
    blocking(move || {
        let together: Vec<&Path> = together.iter().map(PathBuf::as_path).collect();
        host.preview_install_with(&path, &together)
    })
    .await
}

/// Installs the plugin package in `path` (a folder with `plugin.toml`) with
/// the capabilities the user accepted on the install page.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_install_dir(state: State<'_, AppState>, path: PathBuf, consent: Consent) -> IdeResult<PluginInfo> {
    let host = state.plugins.clone();
    blocking(move || host.install_from_dir(&path, &consent)).await
}

/// Installs `packages` in order, or none of them: a plugin after the plugins it depends on.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_install_set(
    state: State<'_, AppState>,
    packages: Vec<ConsentedPackage>,
) -> IdeResult<Vec<PluginInfo>> {
    let host = state.plugins.clone();
    blocking(move || host.install_set(&packages)).await
}

/// Confirms a plugin waiting for consent (project plugins, new capabilities).
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_grant(state: State<'_, AppState>, id: String, consent: Consent) -> IdeResult<PluginInfo> {
    let host = state.plugins.clone();
    blocking(move || host.grant(&id, &consent)).await
}

/// Grants or revokes one declared capability.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_set_capability(
    state: State<'_, AppState>,
    id: String,
    capability: String,
    granted: bool,
) -> IdeResult<PluginInfo> {
    let host = state.plugins.clone();
    blocking(move || host.set_capability(&id, &capability, granted)).await
}

/// Revokes one host remembered through net:ask.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_revoke_net_host(state: State<'_, AppState>, id: String, host: String) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.revoke_net_host(&id, &host)).await
}

/// Revokes one saved SSH host allowed for this plugin.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_revoke_ssh_host(state: State<'_, AppState>, id: String, host_id: String) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.revoke_ssh_host(&id, &host_id)).await
}

/// The host a `net:setting:` grant derives from `value` (a bare host or a
/// URL), validated with the manifest host rules; an error refuses the value.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_net_setting_host(
    state: State<'_, AppState>,
    id: String,
    setting: String,
    value: String,
) -> IdeResult<String> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.net_setting_host(&id, &setting, &value)).await
}

/// Approves `host` for the plugin's `net:setting:<key>` grant (applied in
/// Settings, or the pending row); refused when the setting no longer holds it.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_approve_net_setting(
    state: State<'_, AppState>,
    id: String,
    setting: String,
    http: bool,
    host: String,
) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.approve_net_setting(&id, &setting, http, &host)).await
}

/// Drops the approved host of a `net:setting:<key>` grant (revoked, or the
/// setting's value cleared).
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_forget_net_setting(
    state: State<'_, AppState>,
    id: String,
    setting: String,
    http: bool,
) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.forget_net_setting(&id, &setting, http)).await
}

/// The folder path a `fs.read:setting:` grant derives from `value`, validated
/// with the manifest path rules; an error refuses the value.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_fs_read_setting_path(
    state: State<'_, AppState>,
    id: String,
    setting: String,
    value: String,
) -> IdeResult<String> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.fs_read_setting_path(&id, &setting, &value)).await
}

/// Approves `path` for the plugin's `fs.read:setting:<key>` grant (applied in
/// Settings, or the pending row); refused when the setting no longer holds it.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_approve_fs_read_setting(
    state: State<'_, AppState>,
    id: String,
    setting: String,
    path: String,
) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.approve_fs_read_setting(&id, &setting, &path)).await
}

/// Drops the approved folder path of a `fs.read:setting:<key>` grant (revoked,
/// or the setting's value cleared).
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_forget_fs_read_setting(
    state: State<'_, AppState>,
    id: String,
    setting: String,
) -> IdeResult<PluginInfo> {
    let plugins = state.plugins.clone();
    blocking(move || plugins.forget_fs_read_setting(&id, &setting)).await
}

/// Validated assets of a plugin whose id starts with `prefix` (icon theme mapping and SVGs).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_assets(
    state: State<'_, AppState>,
    plugin_id: String,
    prefix: String,
) -> IdeResult<Vec<(String, String)>> {
    let host = state.plugins.clone();
    blocking(move || host.assets(&plugin_id, &prefix)).await
}

/// An activation event from the UI: `kind` is `language`, `file` (project-relative path) or `view`.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_activation_event(
    window: Window,
    state: State<'_, AppState>,
    kind: String,
    value: String,
) -> IdeResult<()> {
    let event = match kind.as_str() {
        "language" => ActivationEvent::Language(value),
        "file" => ActivationEvent::File(value),
        "view" => ActivationEvent::View(value),
        _ => return Err(IdeError::invalid(format!("unknown activation event kind {kind:?}"))),
    };
    let project = state.project(window.label()).ok();
    if project.as_ref().is_some_and(|p| !p.is_trusted()) {
        return Ok(()); // Restricted Mode: no plugin code runs for this project.
    }
    let host = state.plugins.clone();
    blocking(move || {
        host.activation_event(&event, project.as_ref().map(|p| p.root.as_path()));
        Ok(())
    })
    .await
}

/// Plugin packages available locally for installation: `<resources>/plugins`
/// when bundled.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_catalog(app: AppHandle, state: State<'_, AppState>) -> IdeResult<Vec<CatalogPlugin>> {
    let dirs: Vec<PathBuf> = app.path().resource_dir().map(|d| vec![d.join("plugins")]).unwrap_or_default();
    let host = state.plugins.clone();
    blocking(move || Ok(host.catalog(&dirs))).await
}

#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_uninstall(state: State<'_, AppState>, id: String) -> IdeResult<()> {
    let host = state.plugins.clone();
    blocking(move || host.uninstall(&id)).await
}

/// Re-reads a plugin from disk (after rebuilding a dev plugin).
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_reload(state: State<'_, AppState>, id: String) -> IdeResult<PluginInfo> {
    let host = state.plugins.clone();
    blocking(move || host.reload(&id)).await
}

pub(crate) async fn plugin_event_kinds(window: tauri::Window) -> Vec<EventKind> {
    let host = window.state::<AppState>().plugins.clone();
    // Asked once at startup: before the first load, the declared `on-event:` kinds
    // would be missing, and the `commandsChanged` that load sends may precede the window's subscription.
    let kinds = tauri::async_runtime::spawn_blocking(move || {
        host.wait_initial_load(INITIAL_LOAD_WAIT);
        host.event_kinds().into_iter().collect()
    });
    kinds.await.unwrap_or_default()
}

/// The page of a plugin's web view or custom editor (`web = …`). Projectless
/// Get from VCS windows show clone-source pages, and loose files' windows the editor panels;
/// Restricted Mode still runs no plugin UI.
#[desktop_command(trust = outside_project)]
#[tauri::command]
#[specta::specta]
pub fn plugin_web_page(
    window: tauri::Window,
    state: State<'_, AppState>,
    plugin_id: String,
    view: String,
    detached_frame: Option<String>,
) -> IdeResult<ide_host::plugins::web::WebPage> {
    let page = state.plugins.web_page(&plugin_id, &view)?;
    // WebView2 does not route the subresources of a cross-origin iframe in a window.open()
    // popup to the custom protocol (see `crate::plugin_web`).
    if cfg!(windows)
        && let Some(frame) = detached_frame
        && let Some(path) =
            crate::plugin_web::loopback_url(&state.plugins, window.label(), &frame, &plugin_id, &view, &page.path)
    {
        return Ok(ide_host::plugins::web::WebPage { path });
    }
    Ok(page)
}

/// Gives up the loopback URL [`plugin_web_page`] made for `detached_frame`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_web_page_release(window: tauri::Window, detached_frame: String) {
    crate::plugin_web::release_frame(window.label(), &detached_frame);
}

#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_web_pty_spawn(
    window: Window,
    state: State<'_, AppState>,
    plugin_id: String,
    view: String,
    command: ide_host::plugins::web::WebPtyCommand,
    on_output: Channel<String>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    let plugins = state.plugins.clone();
    let host = state.host.clone();
    let window = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        plugins.spawn_web_pty(
            &host,
            &plugin_id,
            &view,
            &window,
            command,
            Arc::new(move |chunk| {
                let _ = on_output.send(chunk);
            }),
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Starts the program of a log tab the plugin's code opened in this window,
/// with the toggles in `on`.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn plugin_log_tab_spawn(
    window: Window,
    state: State<'_, AppState>,
    plugin_id: String,
    key: String,
    on: Vec<String>,
    cols: u16,
    rows: u16,
    on_output: Channel<String>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    let plugins = state.plugins.clone();
    let host = state.host.clone();
    let window = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        plugins.spawn_log_tab_pty(
            &host,
            &plugin_id,
            &key,
            &window,
            &on,
            (cols, rows),
            Arc::new(move |chunk| {
                let _ = on_output.send(chunk);
            }),
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Largest file a web view saves or opens (`openidea.saveFile` / `openFile`).
const MAX_WEB_VIEW_FILE: u64 = 64 << 20;

/// Writes what a web view saves (`openidea.saveFile`) to the path the user
/// chose in the save dialog, on this machine.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_web_save_file(path: PathBuf, base64: String) -> IdeResult<()> {
    use base64::Engine;
    if base64.len() as u64 > MAX_WEB_VIEW_FILE / 3 * 4 + 4 {
        return Err(IdeError::invalid(format!("larger than {} MiB", MAX_WEB_VIEW_FILE >> 20)));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|e| IdeError::invalid(format!("not base64: {e}")))?;
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("{}: {e}", path.display())))
}

/// Reads the file the user picked in an open dialog for a web view
/// (`openidea.openFile`), on this machine; base64.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_web_read_file(path: PathBuf) -> IdeResult<String> {
    use base64::Engine;
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("{}: {e}", path.display())))?;
    if !meta.is_file() || meta.len() > MAX_WEB_VIEW_FILE {
        return Err(IdeError::invalid(format!(
            "{}: not a file of at most {} MiB",
            path.display(),
            MAX_WEB_VIEW_FILE >> 20
        )));
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("{}: {e}", path.display())))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The marketplace's plugins: read again when `refresh` or when none was read yet, else the last index read.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_market(
    state: State<'_, AppState>,
    refresh: bool,
) -> IdeResult<Vec<ide_host::plugins::MarketPlugin>> {
    let host = state.plugins.clone();
    blocking(move || host.market_listing(refresh)).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_market_url(state: State<'_, AppState>) -> Option<String> {
    state.plugins.market_url()
}

/// When the marketplace's plugins were last read (Unix ms).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_market_read_at(state: State<'_, AppState>) -> Option<f64> {
    let read = state.plugins.market_read_at()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(read.as_millis() as f64)
}

/// Sets the marketplace index URL (an `https://…/index.json` or a local path; `None` for the default).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_set_market_url(state: State<'_, AppState>, url: Option<String>) {
    state.plugins.set_market_url(url);
}

/// What installing a marketplace plugin brings along, with the optional dependencies in `optional`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_market_install_set(
    state: State<'_, AppState>,
    id: String,
    optional: Vec<String>,
) -> IdeResult<InstallSet> {
    let host = state.plugins.clone();
    blocking(move || host.market_install_set(&id, &optional)).await
}

/// Downloads and checks a marketplace plugin (`version`, or the one offered); returns the folder for the install page.
/// Streams the bytes read to `on_progress`; cancellable through `request`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_market_download(
    state: State<'_, AppState>,
    id: String,
    version: Option<String>,
    request: RequestId,
    on_progress: Channel<UpdateProgress>,
) -> IdeResult<PathBuf> {
    let host = state.plugins.clone();
    let cancel = state.begin_request(request);
    let result = blocking(move || {
        let throttle = Mutex::new(ProgressThrottle::default());
        let progress = |read, total| {
            if let Some(progress) = throttle.lock().report(read, total) {
                let _ = on_progress.send(progress);
            }
        };
        let watch = DownloadWatch { progress: &progress, cancel: &cancel };
        host.download_market_version_watched(&id, version.as_deref(), Some(watch))
    })
    .await;
    state.end_request(request);
    result
}

/// Downloads the marketplace's newer version of the installed plugin `id` without installing it:
/// it is installed the next time the IDE starts. `None` when no update of `id` is offered.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_download_update(
    state: State<'_, AppState>,
    id: String,
) -> IdeResult<Option<ide_host::plugins::DownloadedPluginUpdate>> {
    let host = state.plugins.clone();
    blocking(move || host.download_plugin_update(&id)).await
}

/// Whether a window of this process took the downloaded plugin updates already: they are
/// installed once, at startup.
static DOWNLOADED_UPDATES_TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The plugin updates downloaded ahead, for the first window of this process to install;
/// later calls get none, so updates downloaded while the IDE runs wait for the next start.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_take_downloaded_updates(
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::plugins::DownloadedPluginUpdate>> {
    if DOWNLOADED_UPDATES_TAKEN.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Ok(Vec::new());
    }
    // Switched off since the download: nothing is installed without asking any more.
    if !state.global_settings.read_effective(|s| s.general.auto_download_plugin_updates) {
        return Ok(Vec::new());
    }
    let host = state.plugins.clone();
    blocking(move || Ok(host.downloaded_plugin_updates())).await
}

/// The screenshots of a marketplace plugin, downloaded and checked.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_market_screenshots(state: State<'_, AppState>, id: String) -> IdeResult<Vec<PluginScreenshot>> {
    let host = state.plugins.clone();
    blocking(move || host.market_screenshots(&id)).await
}

/// The screenshots of an installed plugin, from its package.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_screenshots(state: State<'_, AppState>, plugin_id: String) -> IdeResult<Vec<PluginScreenshot>> {
    let host = state.plugins.clone();
    blocking(move || host.installed_screenshots(&plugin_id)).await
}

/// Unpacks a package file (`.oiplugin` or `.zip`); returns the folder for the install page.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_unpack_package(state: State<'_, AppState>, path: PathBuf) -> IdeResult<PathBuf> {
    let host = state.plugins.clone();
    blocking(move || host.unpack_package(&path)).await
}

/// Releases an unpacked plugin preview once its install flow is finished.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_release_package_preview(state: State<'_, AppState>, path: PathBuf) -> IdeResult<()> {
    let host = state.plugins.clone();
    blocking(move || {
        host.release_package_preview(&path);
        Ok(())
    })
    .await
}

/// Reads an IntelliJ theme plugin (`.jar`, Marketplace `.zip`, plugin folder) or `.theme.json` to import.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_read_intellij_theme(path: PathBuf) -> IdeResult<IntellijThemeSource> {
    blocking(move || intellij::read_source(&path)).await
}

/// Theme plugins installed in the JetBrains IDEs of this user, the ones in use first.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_installed_intellij_themes() -> IdeResult<Vec<InstalledIntellijTheme>> {
    blocking(|| Ok(intellij::installed_themes())).await
}

/// Writes a package the UI generated (an imported theme); returns the folder for the install page.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_stage_package(
    state: State<'_, AppState>,
    name: String,
    files: Vec<PackageFile>,
) -> IdeResult<PathBuf> {
    let host = state.plugins.clone();
    blocking(move || host.stage_package(&name, &files)).await
}

/// Goes back to the version the last update of `id` replaced.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_roll_back(state: State<'_, AppState>, id: String) -> IdeResult<PluginInfo> {
    let host = state.plugins.clone();
    blocking(move || host.roll_back_update(&id)).await
}

/// A secret a plugin declares, and whether the user stored it.
#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginSecretState {
    pub name: String,
    pub set: bool,
}

#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_secrets(state: State<'_, AppState>, plugin_id: String) -> IdeResult<Vec<PluginSecretState>> {
    let host = state.plugins.clone();
    blocking(move || {
        Ok(host.secrets(&plugin_id)?.into_iter().map(|(name, set)| PluginSecretState { name, set }).collect())
    })
    .await
}

/// Stores a plugin secret (`None` or empty deletes it). The value never goes back to the UI or the plugin.
/// The keychain call takes up to hundreds of milliseconds, so it runs on the blocking pool.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_set_secret(
    state: State<'_, AppState>,
    plugin_id: String,
    name: String,
    value: Option<String>,
) -> IdeResult<()> {
    let host = state.plugins.clone();
    blocking(move || host.set_secret(&plugin_id, &name, value.as_deref())).await
}

/// Plugin secrets in the login keychain (service `ai.l0ng.openidea.plugin.<id>`).
#[cfg(target_os = "macos")]
struct KeychainSecrets;

#[cfg(target_os = "macos")]
impl ide_host::plugins::SecretStore for KeychainSecrets {
    fn get(&self, plugin: &str, name: &str) -> Option<String> {
        let bytes = security_framework::passwords::get_generic_password(&Self::service(plugin), name).ok()?;
        String::from_utf8(bytes).ok()
    }

    fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
        let service = Self::service(plugin);
        match value {
            Some(v) => security_framework::passwords::set_generic_password(&service, name, v.as_bytes()),
            None => match security_framework::passwords::delete_generic_password(&service, name) {
                // Deleting what isn't there is fine.
                Err(e) if e.code() == -25300 => Ok(()),
                other => other,
            },
        }
        .map_err(|e| e.to_string())
    }

    fn names(&self, plugin: &str) -> Vec<String> {
        keychain_accounts(security_framework::item::ItemSearchOptions::new().service(&Self::service(plugin)))
    }
}

#[cfg(target_os = "macos")]
impl KeychainSecrets {
    fn service(plugin: &str) -> String {
        format!("ai.l0ng.openidea.plugin.{plugin}")
    }
}

/// The account names of the passwords `search` matches. Only attributes are read, never a value,
/// so the keychain doesn't ask for access.
#[cfg(target_os = "macos")]
fn keychain_accounts(search: &mut security_framework::item::ItemSearchOptions) -> Vec<String> {
    use security_framework::item::{ItemClass, Limit};
    let found = search.class(ItemClass::generic_password()).load_attributes(true).limit(Limit::All).search();
    let mut names: Vec<String> = match found {
        Ok(items) => items.iter().filter_map(|i| i.simplify_dict()?.remove("acct")).collect(),
        // errSecItemNotFound: nothing is stored.
        Err(e) if e.code() == -25300 => Vec::new(),
        Err(e) => {
            tracing::warn!("plugin secrets: the keychain could not be listed: {e}");
            Vec::new()
        }
    };
    names.sort();
    names
}

#[cfg(all(test, target_os = "macos"))]
mod keychain_tests {
    use super::keychain_accounts;
    use security_framework::item::ItemSearchOptions;
    use security_framework::os::macos::keychain::CreateOptions;

    #[test]
    fn the_names_of_a_plugin_s_stored_secrets_are_listed() {
        // A keychain of its own: the login keychain is not touched.
        let dir = tempfile::tempdir().unwrap();
        let keychain = CreateOptions::new().password("test").create(dir.path().join("test.keychain")).unwrap();
        let names = |service: &str| {
            keychain_accounts(ItemSearchOptions::new().keychains(std::slice::from_ref(&keychain)).service(service))
        };
        assert!(names("one").is_empty());
        for (service, account) in [("one", "token"), ("one", "accounts/a b"), ("two", "other")] {
            keychain.set_generic_password(service, account, b"value").unwrap();
        }
        assert_eq!(names("one"), ["accounts/a b", "token"]);
        assert_eq!(names("two"), ["other"]);
    }
}

/// Selects a plugin theme; both `None` restores the built-in theme.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_set_theme(
    state: State<'_, AppState>,
    plugin_id: Option<String>,
    theme_id: Option<String>,
) -> IdeResult<Option<ActiveTheme>> {
    match (plugin_id.as_deref(), theme_id.as_deref()) {
        (Some(p), Some(t)) => state.plugins.set_theme(Some((p, t))),
        _ => state.plugins.set_theme(None),
    }
}

/// The UI reports the selected plugin theme's resolved frame colour (`#rrggbb[aa]`),
/// which new windows open in before their page loads.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn plugin_set_theme_frame(state: State<'_, AppState>, color: Option<String>) -> IdeResult<()> {
    state.plugins.set_theme_frame(color.as_deref())
}

ide_command::desktop_domain!(
    plugin_activation_event,
    plugin_approve_fs_read_setting,
    plugin_approve_net_setting,
    plugin_assets,
    plugin_catalog,
    plugin_download_update,
    plugin_forget_fs_read_setting,
    plugin_forget_net_setting,
    plugin_fs_read_setting_path,
    plugin_grant,
    plugin_install_dir,
    plugin_install_set,
    plugin_installed_intellij_themes,
    plugin_list,
    plugin_log_tab_spawn,
    plugin_market,
    plugin_market_download,
    plugin_market_install_set,
    plugin_market_read_at,
    plugin_market_screenshots,
    plugin_market_url,
    plugin_net_setting_host,
    plugin_preview_install,
    plugin_read_intellij_theme,
    plugin_reload,
    plugin_release_package_preview,
    plugin_revoke_net_host,
    plugin_revoke_ssh_host,
    plugin_roll_back,
    plugin_screenshots,
    plugin_secrets,
    plugin_set_capability,
    plugin_set_enabled,
    plugin_set_market_url,
    plugin_set_project_enabled,
    plugin_set_secret,
    plugin_set_theme,
    plugin_set_theme_frame,
    plugin_stage_package,
    plugin_subscribe,
    plugin_take_downloaded_updates,
    plugin_uninstall,
    plugin_unpack_package,
    plugin_web_page,
    plugin_web_page_release,
    plugin_web_pty_spawn,
    plugin_web_read_file,
    plugin_web_save_file,
);

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, channel};

    fn recording_channel() -> (Channel<PluginEvent>, Receiver<PluginEvent>) {
        let (sender, receiver) = channel();
        let ipc_channel = Channel::new(move |message| {
            sender.send(message.deserialize().unwrap()).unwrap();
            Ok(())
        });
        (ipc_channel, receiver)
    }

    fn reveal_dialog() -> PluginEvent {
        PluginEvent::RevealView { plugin_id: "test.backup".to_owned(), view: "backup-results".to_owned(), anchor: None }
    }

    #[test]
    fn queues_one_reveal_until_a_window_subscribes() {
        let mut subscribers = Subscribers::default();
        let event = reveal_dialog();
        subscribers.deliver(None, event.clone(), &|_| true, None);
        subscribers.deliver(None, event.clone(), &|_| true, None);

        let (first_channel, first) = recording_channel();
        subscribers.subscribe("main", first_channel);
        let (second_channel, second) = recording_channel();
        subscribers.subscribe("second", second_channel);

        assert_eq!(first.try_iter().collect::<Vec<_>>(), std::slice::from_ref(&event));
        assert_eq!(second.try_iter().count(), 0);

        subscribers.deliver(Some("second"), event.clone(), &|_| true, None);
        assert_eq!(second.try_iter().collect::<Vec<_>>(), [event]);
        assert_eq!(first.try_iter().count(), 0);
    }

    #[test]
    fn a_permission_dialog_opens_in_one_window() {
        let mut subscribers = Subscribers::default();
        let (first_channel, first) = recording_channel();
        subscribers.subscribe("main", first_channel);
        let (second_channel, second) = recording_channel();
        subscribers.subscribe("second", second_channel);

        let event = PluginEvent::ConsentRequested { plugin_id: "acme.reader".into(), capabilities: Vec::new() };
        subscribers.deliver(None, event.clone(), &|_| true, Some("second"));
        assert_eq!(second.try_iter().collect::<Vec<_>>(), [event]);
        assert_eq!(first.try_iter().count(), 0);
    }

    #[test]
    fn background_reveal_reaches_one_live_window() {
        let mut subscribers = Subscribers::default();
        subscribers.subscribe("closed", Channel::new(|_| Err(tauri::Error::WebviewNotFound)));
        let (first_channel, first) = recording_channel();
        subscribers.subscribe("main", first_channel);
        let (second_channel, second) = recording_channel();
        subscribers.subscribe("second", second_channel);

        let event = reveal_dialog();
        subscribers.deliver(None, event.clone(), &|_| true, None);

        assert_eq!(first.try_iter().collect::<Vec<_>>(), [event]);
        assert_eq!(second.try_iter().count(), 0);
        assert!(!subscribers.channels.contains_key("closed"));
        assert!(subscribers.pending_dialogs.is_empty());
    }

    #[test]
    fn background_reveal_prefers_the_last_focused_window_that_has_the_plugin() {
        let mut subscribers = Subscribers::default();
        let (main_channel, main) = recording_channel();
        subscribers.subscribe("main", main_channel);
        let (second_channel, second) = recording_channel();
        subscribers.subscribe("second", second_channel);
        let (third_channel, third) = recording_channel();
        subscribers.subscribe("third", third_channel);

        let event = reveal_dialog();
        subscribers.deliver(None, event.clone(), &|_| true, Some("second"));
        assert_eq!(second.try_iter().collect::<Vec<_>>(), std::slice::from_ref(&event));
        assert_eq!(main.try_iter().count() + third.try_iter().count(), 0);

        // The last focused window's project has the plugin disabled: the next window takes it.
        subscribers.deliver(None, event.clone(), &|label| label != "second", Some("second"));
        assert_eq!(main.try_iter().collect::<Vec<_>>(), [event]);
        assert_eq!(second.try_iter().count() + third.try_iter().count(), 0);
    }
}

//! Menu bar (macOS) / system tray (Windows & Linux) icon and background status menu.
//!
//! Visibility follows `general.systemTray` (`auto` by default: shown whenever active local
//! automations, loaded MCP background projects, or windowless mode are active). The model,
//! visibility rules, keep-alive rules, menu specification, and tooltip formatting are pure
//! functions so every platform branch is unit-testable without a GUI.

use crate::menu::{self, Os};
use crate::state::AppState;
use crate::windows::{self, WindowsState};
use ide_core::settings::SystemTrayMode;
use ide_host::mcp::McpBackgroundHold;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Unique id of OpenIDEA's tray icon.
pub const TRAY_ID: &str = "openidea-tray";
/// Prefix shared by every tray menu item id so app-menu dispatch ignores tray events.
pub const PREFIX: &str = "tray:";

const ID_SHOW: &str = "tray:show";
const ID_NEW_WINDOW: &str = "tray:new_window";
const ID_RECENT_SUBMENU: &str = "tray:recent";
const ID_RECENT_PREFIX: &str = "tray:recent:";
const ID_STATUS_AUTOMATIONS: &str = "tray:status:automations";
const ID_AUTOMATIONS_OPEN: &str = "tray:automations:open";
const ID_AUTOMATIONS_PAUSE_ALL: &str = "tray:automations:pause_all";
const ID_STATUS_MCP: &str = "tray:status:mcp";
const ID_MCP_OPEN_PREFIX: &str = "tray:mcp:open:";
const ID_MCP_UNLOAD_PREFIX: &str = "tray:mcp:unload:";
const ID_MCP_UNLOAD_ALL: &str = "tray:mcp:unload_all";
const ID_QUIT: &str = "tray:quit";

const MAX_RECENT_TRAY_PROJECTS: usize = 5;
const REFRESH_DEBOUNCE: Duration = Duration::from_millis(50);

#[cfg(target_os = "macos")]
const MACOS_TEMPLATE_ICON: &[u8] = include_bytes!("../icons/tray-template.png");
#[cfg(not(target_os = "macos"))]
const TRAY_COLOR_ICON: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrayBackgroundProject {
    pub name: String,
    pub path: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrayRecentProject {
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TraySnapshot {
    pub mode: SystemTrayMode,
    pub open_windows: usize,
    pub active_schedules: u32,
    pub running_runs: u32,
    pub needs_input_runs: u32,
    pub unread_runs: u32,
    pub mcp_running: bool,
    pub mcp_background_projects: Vec<TrayBackgroundProject>,
    pub recent_projects: Vec<TrayRecentProject>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TrayEntry {
    Item { id: String, text: String, enabled: bool },
    Submenu { id: String, text: String, items: Vec<TrayEntry> },
    Separator,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TrayAction {
    ShowOrOpenWindow,
    NewWindow,
    OpenProject(PathBuf),
    OpenAutomations,
    PauseAllAutomations,
    UnloadBackgroundProject(PathBuf),
    UnloadAllBackgroundProjects,
    Quit,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RenderedTray {
    tooltip: String,
    items: Vec<TrayEntry>,
}

#[derive(Default)]
pub struct TrayState {
    inner: Mutex<TrayInner>,
    refresh_scheduled: AtomicBool,
    visible: AtomicBool,
}

#[derive(Default)]
struct TrayInner {
    icon: Option<TrayIcon>,
    rendered: Option<RenderedTray>,
    /// Avoid repeatedly failing on headless Linux desktops without StatusNotifier / AppIndicator.
    unavailable: bool,
}

/// Whether the menu bar / system tray icon should be visible for `snapshot`.
pub fn should_show_tray(snapshot: &TraySnapshot) -> bool {
    match snapshot.mode {
        SystemTrayMode::Always => true,
        SystemTrayMode::Off => false,
        SystemTrayMode::Auto => {
            snapshot.open_windows == 0
                || snapshot.active_schedules > 0
                || snapshot.running_runs > 0
                || snapshot.needs_input_runs > 0
                || !snapshot.mcp_background_projects.is_empty()
        }
    }
}

/// Whether closing the last window should keep OpenIDEA alive in the background.
///
/// On macOS, the Dock and app menu always remain available. On Windows and Linux, windowless
/// keep-alive requires a visible system tray icon so the user never ends up with an invisible
/// background process.
pub fn should_keep_alive_on_close(
    os: Os,
    tray_visible: bool,
    close_without_welcome: bool,
    automations_keep_alive: bool,
    has_mcp_background_projects: bool,
) -> bool {
    let keep_for_background = automations_keep_alive || has_mcp_background_projects;
    match os {
        Os::Mac => close_without_welcome || keep_for_background,
        Os::Windows | Os::Linux => tray_visible && keep_for_background,
    }
}

/// Whether `RunEvent::ExitRequested { code: None }` should prevent exit.
pub fn should_prevent_exit(keep_alive: bool, quitting: bool) -> bool {
    keep_alive && !quitting
}

/// Tooltip text shown when hovering the menu bar / system tray icon.
pub fn format_tooltip(snapshot: &TraySnapshot) -> String {
    let mut parts: Vec<String> = Vec::new();
    if snapshot.needs_input_runs > 0 {
        parts.push(format!("{} needs input", snapshot.needs_input_runs));
    }
    if snapshot.running_runs > 0 {
        parts.push(format!("{} running", snapshot.running_runs));
    }
    if snapshot.active_schedules > 0 {
        let noun = if snapshot.active_schedules == 1 { "schedule" } else { "schedules" };
        parts.push(format!("{} active {noun}", snapshot.active_schedules));
    }
    let bg = snapshot.mcp_background_projects.len();
    if bg > 0 {
        let noun = if bg == 1 { "background project" } else { "background projects" };
        parts.push(format!("{bg} MCP {noun}"));
    }
    if parts.is_empty() {
        if snapshot.open_windows == 0 { "OpenIDEA - Running in background".to_owned() } else { "OpenIDEA".to_owned() }
    } else {
        format!("OpenIDEA - {}", parts.join(", "))
    }
}

fn format_automations_status(snapshot: &TraySnapshot) -> String {
    let mut details: Vec<String> = Vec::new();
    if snapshot.needs_input_runs > 0 {
        details.push(format!("{} needs input", snapshot.needs_input_runs));
    }
    if snapshot.running_runs > 0 {
        details.push(format!("{} running", snapshot.running_runs));
    }
    if snapshot.active_schedules > 0 {
        details.push(format!("{} scheduled", snapshot.active_schedules));
    }
    if snapshot.unread_runs > 0 {
        details.push(format!("{} unread", snapshot.unread_runs));
    }
    if details.is_empty() { "Automations: Idle".to_owned() } else { format!("Automations: {}", details.join(" · ")) }
}

/// Builds the tray menu item tree from `snapshot`.
pub fn build_tray_spec(snapshot: &TraySnapshot) -> Vec<TrayEntry> {
    let mut items = Vec::new();

    let primary_label = if snapshot.open_windows > 0 { "Show OpenIDEA" } else { "Open OpenIDEA" };
    items.push(TrayEntry::Item { id: ID_SHOW.to_owned(), text: primary_label.to_owned(), enabled: true });
    items.push(TrayEntry::Item { id: ID_NEW_WINDOW.to_owned(), text: "New Window".to_owned(), enabled: true });

    if !snapshot.recent_projects.is_empty() {
        let recent_items = snapshot
            .recent_projects
            .iter()
            .take(MAX_RECENT_TRAY_PROJECTS)
            .map(|p| TrayEntry::Item {
                id: format!("{ID_RECENT_PREFIX}{}", p.path),
                text: p.name.clone(),
                enabled: true,
            })
            .collect();
        items.push(TrayEntry::Submenu {
            id: ID_RECENT_SUBMENU.to_owned(),
            text: "Open Recent".to_owned(),
            items: recent_items,
        });
    }

    items.push(TrayEntry::Separator);

    // Automations section
    items.push(TrayEntry::Item {
        id: ID_STATUS_AUTOMATIONS.to_owned(),
        text: format_automations_status(snapshot),
        enabled: false,
    });
    items.push(TrayEntry::Item {
        id: ID_AUTOMATIONS_OPEN.to_owned(),
        text: "Open Automations".to_owned(),
        enabled: true,
    });
    if snapshot.active_schedules > 0 {
        items.push(TrayEntry::Item {
            id: ID_AUTOMATIONS_PAUSE_ALL.to_owned(),
            text: "Pause All Schedules".to_owned(),
            enabled: true,
        });
    }

    // MCP Background Projects section
    if !snapshot.mcp_background_projects.is_empty() || snapshot.mcp_running {
        items.push(TrayEntry::Separator);
        let count = snapshot.mcp_background_projects.len();
        let mcp_header = if count > 0 {
            format!("MCP Background Projects ({count})")
        } else {
            "MCP Server: Running (no background projects)".to_owned()
        };
        items.push(TrayEntry::Item { id: ID_STATUS_MCP.to_owned(), text: mcp_header, enabled: false });

        for project in &snapshot.mcp_background_projects {
            let label = if project.detail.is_empty() {
                project.name.clone()
            } else {
                format!("{} ({})", project.name, project.detail)
            };
            items.push(TrayEntry::Submenu {
                id: format!("tray:mcp:project:{}", project.path),
                text: label,
                items: vec![
                    TrayEntry::Item {
                        id: format!("{ID_MCP_OPEN_PREFIX}{}", project.path),
                        text: "Open in Window".to_owned(),
                        enabled: true,
                    },
                    TrayEntry::Item {
                        id: format!("{ID_MCP_UNLOAD_PREFIX}{}", project.path),
                        text: "Unload".to_owned(),
                        enabled: true,
                    },
                ],
            });
        }
        if count > 0 {
            items.push(TrayEntry::Item {
                id: ID_MCP_UNLOAD_ALL.to_owned(),
                text: "Unload All Background Projects".to_owned(),
                enabled: true,
            });
        }
    }

    items.push(TrayEntry::Separator);
    items.push(TrayEntry::Item { id: ID_QUIT.to_owned(), text: "Quit OpenIDEA".to_owned(), enabled: true });

    items
}

/// Parses a tray menu item id into a structured action.
pub fn parse_action(id: &str) -> Option<TrayAction> {
    if id == ID_SHOW {
        return Some(TrayAction::ShowOrOpenWindow);
    }
    if id == ID_NEW_WINDOW {
        return Some(TrayAction::NewWindow);
    }
    if id == ID_AUTOMATIONS_OPEN {
        return Some(TrayAction::OpenAutomations);
    }
    if id == ID_AUTOMATIONS_PAUSE_ALL {
        return Some(TrayAction::PauseAllAutomations);
    }
    if id == ID_MCP_UNLOAD_ALL {
        return Some(TrayAction::UnloadAllBackgroundProjects);
    }
    if id == ID_QUIT {
        return Some(TrayAction::Quit);
    }
    if let Some(path) = id.strip_prefix(ID_RECENT_PREFIX) {
        return (!path.is_empty()).then(|| TrayAction::OpenProject(PathBuf::from(path)));
    }
    if let Some(path) = id.strip_prefix(ID_MCP_OPEN_PREFIX) {
        return (!path.is_empty()).then(|| TrayAction::OpenProject(PathBuf::from(path)));
    }
    if let Some(path) = id.strip_prefix(ID_MCP_UNLOAD_PREFIX) {
        return (!path.is_empty()).then(|| TrayAction::UnloadBackgroundProject(PathBuf::from(path)));
    }
    None
}

fn format_bg_detail(hold: Option<&McpBackgroundHold>, idle_seconds: u32) -> String {
    match hold {
        Some(McpBackgroundHold::Request) => "busy".to_owned(),
        Some(McpBackgroundHold::Run { name }) => format!("running: {name}"),
        None if idle_seconds < 60 => "idle".to_owned(),
        None => format!("idle {}m", idle_seconds / 60),
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

/// Collects a snapshot of current settings, open windows, automations, MCP background projects,
/// and recent projects. `closing_window` excludes a window currently being destroyed.
fn collect_snapshot(app: &AppHandle, closing_window: Option<&str>) -> TraySnapshot {
    let open_windows =
        windows::project_window_labels(app).into_iter().filter(|label| closing_window != Some(label.as_str())).count();
    let Some(state) = app.try_state::<AppState>() else {
        return TraySnapshot { open_windows, ..Default::default() };
    };
    let settings = state.host.global_settings.effective();
    let host_status = state.host.automations.host_status(&state.host, false, String::new());
    let mcp_running = state.host.mcp.is_running();
    let mcp_background_projects = state
        .host
        .mcp_background
        .snapshot(&state.host, Instant::now())
        .into_iter()
        .map(|p| TrayBackgroundProject {
            name: folder_name(&p.root.0),
            path: ide_core::ipc_path::to_ipc(&p.root.0),
            detail: format_bg_detail(p.kept_open_by.as_ref(), p.idle_seconds),
        })
        .collect();
    let recent_projects = state
        .recent
        .list()
        .into_iter()
        .filter_map(|r| {
            let path = ide_core::ipc_path::to_ipc(&r.path.0);
            if path.is_empty() || crate::remote_dev::parse_remote_location(&path).is_some() {
                return None;
            }
            let name = if r.name.is_empty() { folder_name(&r.path.0) } else { r.name };
            Some(TrayRecentProject { name, path })
        })
        .take(MAX_RECENT_TRAY_PROJECTS)
        .collect();

    TraySnapshot {
        mode: settings.general.system_tray,
        open_windows,
        active_schedules: host_status.active_schedules,
        running_runs: host_status.running_runs,
        needs_input_runs: host_status.needs_input_runs,
        unread_runs: host_status.unread_runs,
        mcp_running,
        mcp_background_projects,
        recent_projects,
    }
}

fn append_entries<R: Runtime>(app: &AppHandle<R>, parent: &Submenu<R>, entries: &[TrayEntry]) -> tauri::Result<()> {
    for entry in entries {
        match entry {
            TrayEntry::Item { id, text, enabled } => {
                let item = MenuItem::with_id(app, id, text, *enabled, None::<&str>)?;
                parent.append(&item)?;
            }
            TrayEntry::Submenu { id, text, items } => {
                let sub = Submenu::with_id(app, id, text, true)?;
                append_entries(app, &sub, items)?;
                parent.append(&sub)?;
            }
            TrayEntry::Separator => {
                parent.append(&PredefinedMenuItem::separator(app)?)?;
            }
        }
    }
    Ok(())
}

fn build_menu<R: Runtime>(app: &AppHandle<R>, entries: &[TrayEntry]) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    for entry in entries {
        match entry {
            TrayEntry::Item { id, text, enabled } => {
                let item = MenuItem::with_id(app, id, text, *enabled, None::<&str>)?;
                menu.append(&item)?;
            }
            TrayEntry::Submenu { id, text, items } => {
                let sub = Submenu::with_id(app, id, text, true)?;
                append_entries(app, &sub, items)?;
                menu.append(&sub)?;
            }
            TrayEntry::Separator => {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
        }
    }
    Ok(menu)
}

fn tray_icon_image() -> tauri::Result<Image<'static>> {
    #[cfg(target_os = "macos")]
    {
        Image::from_bytes(MACOS_TEMPLATE_ICON).map(Image::to_owned)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Image::from_bytes(TRAY_COLOR_ICON).map(Image::to_owned)
    }
}

/// Applies `snapshot` to the OS tray icon on the main thread.
fn apply_snapshot(app: &AppHandle, snapshot: TraySnapshot) {
    let Some(tray_state) = app.try_state::<TrayState>() else {
        return;
    };
    let want_visible = should_show_tray(&snapshot);
    if !want_visible {
        let inner = tray_state.inner.lock();
        if let Some(icon) = inner.icon.as_ref() {
            let _ = icon.set_visible(false);
        }
        tray_state.visible.store(false, Ordering::SeqCst);
        return;
    }

    let rendered = RenderedTray { tooltip: format_tooltip(&snapshot), items: build_tray_spec(&snapshot) };
    let mut inner = tray_state.inner.lock();
    if inner.unavailable {
        tray_state.visible.store(false, Ordering::SeqCst);
        return;
    }

    let created_now = inner.icon.is_none();
    if created_now {
        let menu = match build_menu(app, &rendered.items) {
            Ok(menu) => menu,
            Err(error) => {
                tracing::warn!("failed to build system tray menu: {error}");
                return;
            }
        };
        let mut builder = TrayIconBuilder::with_id(TRAY_ID)
            .menu(&menu)
            .tooltip(&rendered.tooltip)
            .show_menu_on_left_click(cfg!(target_os = "macos"))
            .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
            .on_tray_icon_event(|tray, event| {
                #[cfg(not(target_os = "macos"))]
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } =
                    event
                {
                    windows::focus_any(tray.app_handle());
                }
                #[cfg(target_os = "macos")]
                let _ = (tray, event);
            });
        match tray_icon_image() {
            Ok(img) => {
                #[cfg(target_os = "macos")]
                {
                    builder = builder.icon_templated(img);
                }
                #[cfg(not(target_os = "macos"))]
                {
                    builder = builder.icon(img);
                }
            }
            Err(error) => {
                tracing::warn!("failed to decode system tray icon: {error}");
                if let Some(default_icon) = app.default_window_icon().cloned() {
                    builder = builder.icon(default_icon);
                }
            }
        }
        match builder.build(app) {
            Ok(icon) => {
                inner.icon = Some(icon);
                inner.rendered = Some(rendered);
                tray_state.visible.store(true, Ordering::SeqCst);
            }
            Err(error) => {
                tracing::warn!("system tray is unavailable on this desktop environment: {error}");
                inner.unavailable = true;
                tray_state.visible.store(false, Ordering::SeqCst);
            }
        }
        return;
    }

    if let Some(icon) = inner.icon.as_ref() {
        let _ = icon.set_visible(true);
        if inner.rendered.as_ref() != Some(&rendered) {
            if let Ok(menu) = build_menu(app, &rendered.items) {
                let _ = icon.set_menu(Some(menu));
            }
            let _ = icon.set_tooltip(Some(&rendered.tooltip));
            inner.rendered = Some(rendered);
        }
        tray_state.visible.store(true, Ordering::SeqCst);
    }
}

/// Whether the system tray icon is currently visible.
pub fn is_visible(app: &AppHandle) -> bool {
    app.try_state::<TrayState>().is_some_and(|s| s.visible.load(Ordering::SeqCst))
}

/// Schedules a debounced tray refresh off the caller's thread. Safe to call from any thread.
pub fn refresh(app: &AppHandle) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    if state.refresh_scheduled.swap(true, Ordering::AcqRel) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REFRESH_DEBOUNCE).await;
        if let Some(state) = handle.try_state::<TrayState>() {
            state.refresh_scheduled.store(false, Ordering::Release);
        }
        let snap_handle = handle.clone();
        let snapshot = match tauri::async_runtime::spawn_blocking(move || collect_snapshot(&snap_handle, None)).await {
            Ok(snapshot) => snapshot,
            Err(_) => return,
        };
        let ui_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || apply_snapshot(&ui_handle, snapshot));
    });
}

/// Synchronously updates tray visibility on the main thread while `closing_window` is being
/// destroyed, before `WindowsState::keep_alive` is computed.
pub fn sync_on_window_destroy(app: &AppHandle, closing_window: &str) {
    let snapshot = collect_snapshot(app, Some(closing_window));
    apply_snapshot(app, snapshot);
}

/// Removes the tray icon cleanly on application exit (prevents stale icons on Windows).
pub fn teardown(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayState>() {
        let mut inner = state.inner.lock();
        if let Some(icon) = inner.icon.take() {
            let _ = icon.set_visible(false);
        }
        inner.rendered = None;
        state.visible.store(false, Ordering::SeqCst);
    }
    let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Whether a `SettingsChanged` key affects tray visibility or contents.
pub fn settings_key_affects_tray(key: &str) -> bool {
    key.is_empty()
        || key == "general"
        || key == "general.systemTray"
        || key == "agents"
        || key == "agents.automations"
        || key.starts_with("agents.automations.")
        || key == "mcpServer"
        || key.starts_with("mcpServer.")
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    let Some(action) = parse_action(id) else {
        return;
    };
    match action {
        TrayAction::ShowOrOpenWindow => windows::focus_any(app),
        TrayAction::NewWindow => windows::spawn_window(app, None),
        TrayAction::OpenProject(path) => {
            if let Some(existing) = windows::find_project_window(app, &path) {
                windows::focus(&existing);
            } else {
                windows::spawn_window(app, Some(path));
            }
        }
        TrayAction::OpenAutomations => open_automations_from_tray(app),
        TrayAction::PauseAllAutomations => {
            if let Some(state) = app.try_state::<AppState>() {
                let host = state.host.clone();
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = host.automations.pause_all(&host, None) {
                        tracing::warn!("failed to pause all automations from tray: {error}");
                    }
                    refresh(&handle);
                });
            }
        }
        TrayAction::UnloadBackgroundProject(root) => {
            if let Some(state) = app.try_state::<AppState>() {
                let host = state.host.clone();
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    host.mcp_background.detach(&host, &root, None);
                    refresh(&handle);
                });
            }
        }
        TrayAction::UnloadAllBackgroundProjects => {
            if let Some(state) = app.try_state::<AppState>() {
                let host = state.host.clone();
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    host.mcp_background.detach_all(&host);
                    refresh(&handle);
                });
            }
        }
        TrayAction::Quit => quit_from_tray(app),
    }
}

fn open_automations_from_tray(app: &AppHandle) {
    // Prefer an open project window so the Automations editor tab opens immediately.
    let project_window = app.try_state::<AppState>().and_then(|state| {
        windows::target_window(app)
            .filter(|w| windows::auxiliary_parent(w.label()).is_none() && state.host.project(w.label()).is_ok())
            .or_else(|| {
                windows::project_window_labels(app)
                    .into_iter()
                    .find(|label| state.host.project(label).is_ok())
                    .and_then(|label| app.get_webview_window(&label))
            })
    });
    if let Some(window) = project_window {
        windows::focus(&window);
        let route = menu::MenuRoute { action: "agents.automations".into(), arg: None };
        let event = menu::MenuEvent { route: &route, return_to: None };
        let _ = app.emit_to(window.label(), menu::MENU_EVENT, &event);
        return;
    }

    // No project window open: open the most recent local project (if any) and launch Automations.
    let project_path = app.try_state::<AppState>().and_then(|state| {
        state.recent.list().into_iter().find_map(|r| {
            let path = ide_core::ipc_path::to_ipc(&r.path.0);
            (!path.is_empty() && crate::remote_dev::parse_remote_location(&path).is_none()).then_some(r.path.0)
        })
    });
    if let Some(path) = project_path {
        windows::spawn_window_with_action(app, Some(path), "agents.automations".to_owned());
    } else {
        windows::focus_any(app);
    }
}

fn quit_from_tray(app: &AppHandle) {
    if let Some(w) = app.try_state::<WindowsState>() {
        if w.quitting() {
            return;
        }
        w.set_quitting(true);
    }
    if windows::project_window_labels(app).is_empty() {
        app.exit(0);
    } else {
        windows::start_quit(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bg(name: &str, path: &str, detail: &str) -> TrayBackgroundProject {
        TrayBackgroundProject { name: name.into(), path: path.into(), detail: detail.into() }
    }

    #[test]
    fn tray_visibility_respects_mode_and_background_activity() {
        let idle = TraySnapshot { mode: SystemTrayMode::Auto, open_windows: 1, ..Default::default() };
        assert!(!should_show_tray(&idle));

        // Auto shows when schedules, running runs, needs-input runs, MCP background projects, or windowless.
        assert!(should_show_tray(&TraySnapshot { active_schedules: 1, ..idle.clone() }));
        assert!(should_show_tray(&TraySnapshot { running_runs: 1, ..idle.clone() }));
        assert!(should_show_tray(&TraySnapshot { needs_input_runs: 1, ..idle.clone() }));
        assert!(should_show_tray(&TraySnapshot {
            mcp_background_projects: vec![bg("app", "/app", "idle")],
            ..idle.clone()
        }));
        assert!(should_show_tray(&TraySnapshot { open_windows: 0, ..idle.clone() }));

        // Always shows even when idle with open windows.
        let always = TraySnapshot { mode: SystemTrayMode::Always, open_windows: 1, ..Default::default() };
        assert!(should_show_tray(&always));

        // Off never shows the tray icon.
        let off =
            TraySnapshot { mode: SystemTrayMode::Off, open_windows: 0, active_schedules: 2, ..Default::default() };
        assert!(!should_show_tray(&off));
    }

    #[test]
    fn keep_alive_on_close_covers_macos_and_guards_windows_linux_with_tray_visibility() {
        // macOS keeps alive for closeWithoutWelcome, automations, or MCP background projects even without tray.
        assert!(!should_keep_alive_on_close(Os::Mac, false, false, false, false));
        assert!(should_keep_alive_on_close(Os::Mac, false, true, false, false));
        assert!(should_keep_alive_on_close(Os::Mac, false, false, true, false));
        assert!(should_keep_alive_on_close(Os::Mac, false, false, false, true));

        // Windows & Linux require a visible tray icon so background apps are never invisible.
        for os in [Os::Windows, Os::Linux] {
            assert!(!should_keep_alive_on_close(os, false, true, true, true));
            assert!(!should_keep_alive_on_close(os, true, true, false, false));
            assert!(should_keep_alive_on_close(os, true, false, true, false));
            assert!(should_keep_alive_on_close(os, true, false, false, true));
            assert!(should_keep_alive_on_close(os, true, false, true, true));
        }
    }

    #[test]
    fn explicit_quit_always_allows_exit() {
        assert!(!should_prevent_exit(false, false));
        assert!(!should_prevent_exit(false, true));
        assert!(should_prevent_exit(true, false));
        assert!(!should_prevent_exit(true, true));
    }

    #[test]
    fn tooltip_summarizes_active_background_work() {
        assert_eq!(format_tooltip(&TraySnapshot { open_windows: 1, ..Default::default() }), "OpenIDEA");
        assert_eq!(
            format_tooltip(&TraySnapshot { open_windows: 0, ..Default::default() }),
            "OpenIDEA - Running in background"
        );
        assert_eq!(
            format_tooltip(&TraySnapshot {
                open_windows: 0,
                active_schedules: 2,
                running_runs: 1,
                needs_input_runs: 1,
                mcp_background_projects: vec![bg("repo", "/repo", "idle")],
                ..Default::default()
            }),
            "OpenIDEA - 1 needs input, 1 running, 2 active schedules, 1 MCP background project"
        );
    }

    #[test]
    fn tray_menu_builds_expected_sections_and_parses_every_action() {
        let snap = TraySnapshot {
            mode: SystemTrayMode::Auto,
            open_windows: 0,
            active_schedules: 2,
            running_runs: 1,
            needs_input_runs: 0,
            unread_runs: 3,
            mcp_running: true,
            mcp_background_projects: vec![bg("api", "/work/api", "busy"), bg("web", "/work/web", "idle 5m")],
            recent_projects: vec![TrayRecentProject { name: "api".into(), path: "/work/api".into() }],
        };
        let entries = build_tray_spec(&snap);

        assert!(
            matches!(&entries[0], TrayEntry::Item { id, text, enabled: true } if id == ID_SHOW && text == "Open OpenIDEA")
        );
        assert!(
            entries
                .iter()
                .any(|e| matches!(e, TrayEntry::Item { id, enabled: true, .. } if id == ID_AUTOMATIONS_PAUSE_ALL))
        );
        assert!(
            entries.iter().any(|e| matches!(e, TrayEntry::Item { id, enabled: true, .. } if id == ID_MCP_UNLOAD_ALL))
        );
        assert!(entries.iter().any(|e| matches!(
            e,
            TrayEntry::Item { id, text, enabled: false }
            if id == ID_STATUS_AUTOMATIONS && text == "Automations: 1 running · 2 scheduled · 3 unread"
        )));

        assert_eq!(parse_action(ID_SHOW), Some(TrayAction::ShowOrOpenWindow));
        assert_eq!(parse_action(ID_NEW_WINDOW), Some(TrayAction::NewWindow));
        assert_eq!(parse_action(ID_AUTOMATIONS_OPEN), Some(TrayAction::OpenAutomations));
        assert_eq!(parse_action(ID_AUTOMATIONS_PAUSE_ALL), Some(TrayAction::PauseAllAutomations));
        assert_eq!(parse_action(ID_MCP_UNLOAD_ALL), Some(TrayAction::UnloadAllBackgroundProjects));
        assert_eq!(parse_action(ID_QUIT), Some(TrayAction::Quit));
        assert_eq!(parse_action("tray:recent:/work/api"), Some(TrayAction::OpenProject(PathBuf::from("/work/api"))));
        assert_eq!(parse_action("tray:mcp:open:/work/api"), Some(TrayAction::OpenProject(PathBuf::from("/work/api"))));
        assert_eq!(
            parse_action("tray:mcp:unload:/work/web"),
            Some(TrayAction::UnloadBackgroundProject(PathBuf::from("/work/web")))
        );
        assert_eq!(parse_action("file.openProject"), None);
    }

    #[test]
    fn settings_key_filter_matches_tray_relevant_keys() {
        assert!(settings_key_affects_tray("general.systemTray"));
        assert!(settings_key_affects_tray("agents.automations.keepAliveInBackground"));
        assert!(settings_key_affects_tray("mcpServer.backgroundProjects"));
        assert!(!settings_key_affects_tray("editor.fontSize"));
    }

    #[test]
    fn embedded_tray_icon_decodes_cleanly() {
        let icon = tray_icon_image().expect("embedded tray icon PNG must decode");
        #[cfg(target_os = "macos")]
        assert_eq!((icon.width(), icon.height()), (44, 44));
        #[cfg(not(target_os = "macos"))]
        assert_eq!((icon.width(), icon.height()), (32, 32));
    }
}

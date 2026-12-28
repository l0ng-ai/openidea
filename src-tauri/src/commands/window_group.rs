use crate::{window_groups as groups, windows::WindowsState};
use ide_command::desktop_command;
use ide_core::IdeResult;
use tauri::{Manager, WebviewWindow};

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_current(window: WebviewWindow) -> IdeResult<Vec<groups::WindowTab>> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || groups::current(&app, &label))
        .await
        .map_err(|e| ide_core::IdeError::internal(e.to_string()))
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_merge(window: WebviewWindow) -> IdeResult<()> {
    groups::merge(window.app_handle(), window.label()).await?;
    groups::persist(window.app_handle()).await
}

/// Adds window `label` to this window's group as a new project tab and selects it. Unlike
/// [`window_group_merge`], unrelated windows keep their own group.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_join(window: WebviewWindow, label: String) -> IdeResult<()> {
    groups::join(window.app_handle(), window.label(), &label)?;
    groups::persist(window.app_handle()).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_select(window: WebviewWindow, label: String) -> IdeResult<()> {
    groups::select(window.app_handle(), window.label(), &label)?;
    groups::persist(window.app_handle()).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_detach(window: WebviewWindow, label: String) -> IdeResult<()> {
    groups::select(window.app_handle(), window.label(), &label)?;
    groups::detach(window.app_handle(), &label)?;
    groups::persist(window.app_handle()).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_group_close(window: WebviewWindow, label: String) -> IdeResult<()> {
    groups::close(window.app_handle(), &label)
}

/// Hibernates project tab `label`: closes its window and keeps the tab as a dormant one.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_group_hibernate(window: WebviewWindow, label: String) -> IdeResult<()> {
    groups::hibernate(window.app_handle(), &label)
}

/// This window has unsaved page state or an open dialog, so idle hibernation must skip its tab.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_group_set_hibernation_blocked(window: WebviewWindow, blocked: bool) {
    window.state::<WindowsState>().set_hibernation_blocked(window.label(), blocked);
}

/// Closes several project tabs one by one (each asks about its own unsaved changes), then selects `keep`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_close_tabs(window: WebviewWindow, keep: String, labels: Vec<String>) -> IdeResult<()> {
    groups::close_tabs(window.app_handle(), window.label(), &keep, labels)
}

/// The caller closes its project and then itself (File › Close Project with other windows open):
/// closing the project leaves it in its tab group. `window_group_cancel_close` takes it back.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_group_keep_until_close(window: WebviewWindow) {
    window.state::<WindowsState>().mark_single_tab_close(window.label());
}

/// This window kept its project open (unsaved-changes prompt cancelled); stops a batch close.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_group_cancel_close(window: WebviewWindow) {
    groups::cancel_close(window.app_handle(), window.label());
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_reorder(window: WebviewWindow, labels: Vec<String>) -> IdeResult<()> {
    window.state::<WindowsState>().groups.lock().reorder(window.label(), labels)?;
    let selected = groups::select(window.app_handle(), window.label(), window.label());
    groups::notify_changed(window.app_handle());
    selected?;
    groups::persist(window.app_handle()).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_group_restore(window: WebviewWindow) -> IdeResult<()> {
    groups::restore(window.app_handle(), window.label()).await
}

ide_command::desktop_domain!(
    window_group_cancel_close,
    window_group_close,
    window_group_close_tabs,
    window_group_current,
    window_group_detach,
    window_group_hibernate,
    window_group_join,
    window_group_keep_until_close,
    window_group_merge,
    window_group_reorder,
    window_group_restore,
    window_group_select,
    window_group_set_hibernation_blocked,
);

//! Web browsers: the built-in server's URLs, `/api/file` confirmations, and launching browsers.
//! The embedded web IDE server's start/stop and status live here too.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::settings::WebServerStatus;
use ide_core::{IdeError, IdeEvent, IdeResult};
use ide_host::ops::blocking;
use ide_web::Browser;
use tauri::{AppHandle, Manager, State};

/// The browsers installed on this machine.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn web_browsers() -> IdeResult<Vec<Browser>> {
    blocking(|| Ok(ide_web::installed())).await
}

/// Answers an `IdeEvent::FileApiConfirm` prompt (`allowed`: true to open, false to cancel).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn web_file_api_confirm(state: State<'_, AppState>, id: u64, allowed: bool) {
    state.built_in_server.answer_confirm(id, allowed);
    state.sink.emit(IdeEvent::FileApiConfirmDone { id });
}

/// Whether `url` (a server on this machine) answers with an HTML document, i.e. has a page to open.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn web_serves_page(url: String) -> IdeResult<bool> {
    Ok(ide_host::ops::web::serves_page(&url).await)
}

/// Opens `url` in `browser` (an id from `web_browsers`), or the default browser.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn web_open(url: String, browser: Option<String>) -> IdeResult<()> {
    blocking(move || ide_web::open(&url, browser.as_deref())).await
}

ide_command::desktop_domain!(
    web_browsers,
    web_file_api_confirm,
    web_open,
    web_serves_page,
    web_server_start,
    web_server_status,
    web_server_stop
);

/// Whether the embedded web IDE server runs, and where.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn web_server_status(state: State<'_, AppState>) -> IdeResult<WebServerStatus> {
    Ok(state.web_server.status())
}

/// Starts the embedded web IDE server (Settings › Tools › Web Server).
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn web_server_start(app: AppHandle, state: State<'_, AppState>) -> IdeResult<WebServerStatus> {
    let settings = state.host.global_settings.effective().web_server;
    let identifier = app.config().identifier.clone();
    let config_dir = ide_host::data_dirs::config_dir(&identifier).map_err(IdeError::invalid)?;
    let data_dir = ide_host::data_dirs::data_dir(&identifier).map_err(IdeError::invalid)?;
    // The embedded server shares this app's identifier-scoped profile: config and data
    // come from the same layout as the desktop app, so two builds with different
    // identifiers never share one server profile.
    let (config_root, data_root) = (config_dir.parent(), data_dir.parent());
    if let (Some(config_root), Some(data_root)) = (config_root, data_root)
        && config_root == data_root
    {
        let base = config_root.to_owned();
        let resources = app.path().resource_dir().ok();
        let status =
            state.web_server.start_with_dirs(&settings, &base, &config_dir, &data_dir, resources.as_deref()).await?;
        state.sink.emit(IdeEvent::WebServerStatusChanged);
        crate::tray::sync(&app);
        return Ok(status);
    }
    tracing::warn!(
        "embedded web server uses the config-side layout: config {} and data {} do not share a parent",
        config_dir.display(),
        data_dir.display()
    );
    let base = config_dir.parent().unwrap_or(&config_dir).to_owned();
    let resources = app.path().resource_dir().ok();
    let status = state.web_server.start(&settings, &base, resources.as_deref()).await?;
    state.sink.emit(IdeEvent::WebServerStatusChanged);
    crate::tray::sync(&app);
    Ok(status)
}

/// Stops the embedded web IDE server.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn web_server_stop(app: AppHandle, state: State<'_, AppState>) -> IdeResult<()> {
    state.web_server.stop().await?;
    state.sink.emit(IdeEvent::WebServerStatusChanged);
    crate::tray::sync(&app);
    Ok(())
}

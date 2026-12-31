//! Web browsers: the built-in server's URLs, `/api/file` confirmations, and launching browsers.
//! The web IDE server the app starts lives here too.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::settings::WebServerStatus;
use ide_core::{IdeError, IdeEvent, IdeResult};
use ide_host::ops::blocking;
use ide_web::{Browser, BrowserTarget, OpenBrowserResult};
use tauri::{AppHandle, State, WebviewWindow};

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

/// Only a matching window selected by the user receives its local handler index and the full URL.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn web_url_api_offer(
    state: State<'_, AppState>,
    window: WebviewWindow,
    id: u64,
    handlers: Vec<String>,
) -> IdeResult<Option<(u32, String, u64)>> {
    Ok(state.built_in_server.urls.respond(id, window.label(), handlers).await)
}

#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub fn web_url_api_confirm(
    state: State<'_, AppState>,
    window: WebviewWindow,
    id: u64,
    choice: Option<u32>,
) -> IdeResult<()> {
    state.built_in_server.urls.confirm(id, window.label(), choice);
    Ok(())
}

#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub fn web_url_api_result(state: State<'_, AppState>, window: WebviewWindow, id: u64, handled: bool) -> IdeResult<()> {
    state.built_in_server.urls.finish(id, window.label(), handled);
    Ok(())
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

/// Opens `url` in `target` (system default, a detected browser id, or a custom executable path),
/// falling back to the system default browser when the configured browser is unavailable.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn web_open_in(url: String, target: BrowserTarget) -> IdeResult<OpenBrowserResult> {
    blocking(move || ide_web::open_target(&url, &target)).await
}

/// Opens `html`, a page that is no file (an HTTP response), in the default browser.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn web_open_html(state: State<'_, AppState>, html: String) -> IdeResult<()> {
    let url = state.host.web.html_url(html).await?;
    blocking(move || ide_web::open(&url, None)).await
}

ide_command::desktop_domain!(
    web_browsers,
    web_file_api_confirm,
    web_url_api_offer,
    web_url_api_confirm,
    web_url_api_result,
    web_open,
    web_open_html,
    web_open_in,
    web_serves_page,
    web_server_open,
    web_server_start,
    web_server_status,
    web_server_stop
);

/// Whether the web IDE server the app started runs, and where.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn web_server_status(state: State<'_, AppState>) -> IdeResult<WebServerStatus> {
    Ok(state.web_server.status())
}

/// Starts the web IDE server (Settings › Tools › Web Server) with a profile of its own in
/// this app's data directory.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn web_server_start(app: AppHandle, state: State<'_, AppState>) -> IdeResult<WebServerStatus> {
    let settings = state.host.global_settings.effective().web_server;
    let profile =
        ide_host::data_dirs::data_dir(&app.config().identifier).map_err(IdeError::invalid)?.join("web-server");
    let unpack = {
        let (app, profile) = (app.clone(), profile.clone());
        blocking(move || crate::web_server::web_dir(&profile, app.asset_resolver().iter()))
    };
    let result = match unpack.await {
        Ok(web_dir) => state.web_server.start(&settings, &profile, &web_dir).await,
        Err(error) => Err(state.web_server.fail(error)),
    };
    state.sink.emit(IdeEvent::WebServerStatusChanged);
    crate::tray::sync(&app);
    result
}

/// Stops the web IDE server.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn web_server_stop(app: AppHandle, state: State<'_, AppState>) -> IdeResult<()> {
    let result = state.web_server.stop().await;
    state.sink.emit(IdeEvent::WebServerStatusChanged);
    crate::tray::sync(&app);
    result
}

/// Opens the running web IDE server in a browser, signed in with this run's access token.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn web_server_open(state: State<'_, AppState>, browser: Option<String>) -> IdeResult<()> {
    let url = state.web_server.access_url().ok_or_else(|| IdeError::invalid("the web server is not running"))?;
    blocking(move || ide_web::open(&url, browser.as_deref())).await
}

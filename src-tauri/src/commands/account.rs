//! Settings › Account: the optional OpenIDEA account, kept on this computer also when a
//! window shows a remote project.

use crate::state::AppState;
use ide_account::{Account, AccountProfile, AccountSession};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeEvent, IdeResult, RequestId};
use std::sync::Arc;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

fn account(state: &AppState) -> IdeResult<Arc<Account>> {
    state.account.clone().ok_or_else(|| IdeError::unavailable("This build has no account service"))
}

/// Whether this build offers an account.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn account_available(state: State<'_, AppState>) -> bool {
    state.account.is_some()
}

/// Who is signed in, as the service knows them; `None` when nobody is.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_profile(state: State<'_, AppState>) -> IdeResult<Option<AccountProfile>> {
    account(&state)?.profile().await
}

/// Signs in through the web browser; ends when the browser came back, or with `cancel_request`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_sign_in(app: AppHandle, state: State<'_, AppState>, request_id: RequestId) -> IdeResult<()> {
    let account = account(&state)?;
    let cancel = state.begin_request(request_id);
    let open = |url: &str| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| IdeError::unavailable(format!("Can't open the web browser: {e}")))
    };
    let result = account.sign_in(&crate::mobile::desktop_name(), &cancel, open).await;
    state.end_request(request_id);
    result?;
    state.sink.emit(IdeEvent::AccountChanged);
    Ok(())
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_sign_out(state: State<'_, AppState>) -> IdeResult<()> {
    account(&state)?.sign_out().await;
    state.sink.emit(IdeEvent::AccountChanged);
    Ok(())
}

/// The computers the account is signed in on.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_sessions(state: State<'_, AppState>) -> IdeResult<Vec<AccountSession>> {
    account(&state)?.sessions().await
}

/// Signs another computer out.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_session_revoke(state: State<'_, AppState>, id: String) -> IdeResult<()> {
    account(&state)?.revoke(&id).await
}

/// Writes everything the service keeps about the account to `path`, as JSON.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_export(state: State<'_, AppState>, path: std::path::PathBuf) -> IdeResult<()> {
    let data = account(&state)?.export().await?;
    tokio::fs::write(&path, data)
        .await
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("{}: {e}", path.display())))
}

/// Deletes the account and everything it wrote, and signs out.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn account_delete(state: State<'_, AppState>) -> IdeResult<()> {
    account(&state)?.delete().await?;
    state.sink.emit(IdeEvent::AccountChanged);
    Ok(())
}

ide_command::desktop_domain!(
    account_available,
    account_delete,
    account_export,
    account_profile,
    account_session_revoke,
    account_sessions,
    account_sign_in,
    account_sign_out,
);

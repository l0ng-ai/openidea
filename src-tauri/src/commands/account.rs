//! The optional OpenIDEA account (Settings › Account) and the plugin reviews written with it,
//! kept on this computer also when a window shows a remote project.

use crate::state::AppState;
use ide_account::reviews::{OwnReview, ReportReason, ReportTarget, ReviewNews, ReviewPage, ReviewSort};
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

/// A page of a marketplace plugin's reviews; `cursor` continues after the page before.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_reviews(
    state: State<'_, AppState>,
    plugin: String,
    sort: ReviewSort,
    cursor: Option<String>,
) -> IdeResult<ReviewPage> {
    account(&state)?.reviews(&plugin, sort, cursor.as_deref()).await
}

/// The signed-in user's own review of a plugin; `None` when nobody is signed in.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_own_review(state: State<'_, AppState>, plugin: String) -> IdeResult<Option<OwnReview>> {
    account(&state)?.own_review(&plugin).await
}

/// Writes or replaces the user's review; `version` is the plugin version they use.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_review_save(
    state: State<'_, AppState>,
    plugin: String,
    rating: u8,
    body: String,
    version: String,
    language: Option<String>,
) -> IdeResult<()> {
    account(&state)?.save_review(&plugin, rating, &body, &version, language.as_deref()).await
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_review_delete(state: State<'_, AppState>, plugin: String) -> IdeResult<()> {
    account(&state)?.delete_review(&plugin).await
}

/// Answers a review as the plugin's publisher; without a `body` the answer is deleted.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_review_reply(state: State<'_, AppState>, review: String, body: Option<String>) -> IdeResult<()> {
    account(&state)?.reply(&review, body.as_deref()).await
}

/// Reports a review, or the reply to it, to the moderators.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_review_report(
    state: State<'_, AppState>,
    review: String,
    target: ReportTarget,
    reason: ReportReason,
    details: String,
) -> IdeResult<()> {
    account(&state)?.report(&review, target, reason, &details).await
}

/// Reviews of the user's plugins and replies to their reviews they haven't been told about; each
/// goes to one window only.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn plugin_review_news(state: State<'_, AppState>) -> IdeResult<Vec<ReviewNews>> {
    match &state.account {
        Some(account) => account.take_news().await,
        None => Ok(Vec::new()),
    }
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
    plugin_own_review,
    plugin_review_delete,
    plugin_review_news,
    plugin_review_reply,
    plugin_review_report,
    plugin_review_save,
    plugin_reviews,
);

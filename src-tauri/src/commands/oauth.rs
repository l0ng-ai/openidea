//! Sign-ins in the web browser: the listener it comes back to is always on the user's computer,
//! also for a project on another machine. What the answer is for is up to the caller.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use ide_http::oauth::Callback;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};

/// A listener nobody waits on is closed after this long.
const ABANDONED: Duration = Duration::from_secs(5 * 60);

struct Waiting {
    since: Instant,
    callback: Callback,
}

/// Listeners the browser was not awaited on yet.
#[derive(Default)]
pub struct OauthCallbacks {
    last_id: AtomicU32,
    waiting: Mutex<HashMap<u32, Waiting>>,
}

impl OauthCallbacks {
    fn add(&self, callback: Callback) -> u32 {
        let id = self.last_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut waiting = self.waiting.lock();
        waiting.retain(|_, w| w.since.elapsed() < ABANDONED);
        waiting.insert(id, Waiting { since: Instant::now(), callback });
        id
    }

    fn take(&self, id: u32) -> Option<Callback> {
        self.waiting.lock().remove(&id).map(|w| w.callback)
    }
}

/// Where the web browser is to come back to after a sign-in.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OauthCallback {
    pub id: u32,
    pub redirect_uri: String,
}

/// Listens on this computer's `port` (0: any free one) for the browser to come back to `path`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn oauth_callback_begin(state: State<'_, AppState>, port: u16, path: String) -> IdeResult<OauthCallback> {
    let callback = Callback::bind(port, &path).await?;
    let redirect_uri = callback.redirect_uri()?;
    Ok(OauthCallback { id: state.oauth_callbacks.add(callback), redirect_uri })
}

/// The query the browser came back with for the sign-in `sign_in_state`. Ends with `cancel_request`,
/// with the window or after five minutes.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn oauth_callback_wait(
    state: State<'_, AppState>,
    window: WebviewWindow,
    id: u32,
    sign_in_state: String,
    request_id: RequestId,
) -> IdeResult<String> {
    let callback = state.oauth_callbacks.take(id).ok_or_else(|| IdeError::not_found("This sign-in is over"))?;
    let cancel = state.begin_request(request_id);
    state.watch_until_closed(window.label(), request_id);
    let query = callback.wait(&sign_in_state, &cancel).await;
    state.end_request(request_id);
    query
}

/// Stops listening for a sign-in that did not get as far as the browser.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn oauth_callback_close(state: State<'_, AppState>, id: u32) {
    state.oauth_callbacks.take(id);
}

ide_command::desktop_domain!(oauth_callback_begin, oauth_callback_close, oauth_callback_wait);

//! A project window out of sight (hidden, minimized, on macOS also fully covered) and unfocused for
//! `general.releaseIdleWindowMinutes` drops its page to free the WebView's memory. The page decides
//! when (it knows what would be lost) and calls [`window_release_webview`]; showing, focusing or
//! closing the window loads the app again, which reopens
//! the project the backend still holds. The last focused window never releases: menu commands, the
//! Dock's Quit and the Windows jump list go to it while no window is focused.

use crate::state::AppState;
use crate::windows::{self, WindowsState};
use ide_command::desktop_command;
use ide_core::{DocId, IdeError, IdeResult};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow};

/// A page loading again for longer than this failed: focus loads it again, close closes it.
const RESTORE_TIMEOUT: Duration = Duration::from_secs(20);

struct Entry {
    /// The page to load again.
    url: tauri::Url,
    /// When the page started loading again; its frontend removes the entry once the project is back.
    restoring: Option<Instant>,
    /// A close waits for the loaded page's close flow.
    close: bool,
}

#[derive(Default)]
pub struct Released(Mutex<HashMap<String, Entry>>);

/// Navigates this project window to a blank page; `false` when it must stay loaded.
/// `docs`: the documents the page holds open, released with it (the loaded page opens them again).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_release_webview(app: AppHandle, window: WebviewWindow, docs: Vec<DocId>) -> IdeResult<bool> {
    let label = window.label();
    let project = app.state::<AppState>().project(label).ok().filter(|p| !p.light);
    let local = project.is_some();
    // Settings stays hidden after it closes, ready for the next open: only a shown one keeps the page.
    let aux_open = app
        .webview_windows()
        .iter()
        .any(|(l, w)| windows::auxiliary_parent(l) == Some(label) && w.is_visible().unwrap_or(true));
    let ws = app.state::<WindowsState>();
    // Menu commands go to this window when none is focused; a closing page waits for its close flow.
    let target =
        ws.last_focused().as_deref() == Some(label) || windows::target_window(&app).is_some_and(|w| w.label() == label);
    let closing = ws.quitting() || ws.is_closing(label);
    if !windows::is_main_window(label)
        || !local
        || aux_open
        || target
        || closing
        || window.is_focused().unwrap_or(true)
        || on_screen(&window)
    {
        return Ok(false);
    }
    if let Some(project) = &project {
        let host = &app.state::<AppState>().host;
        // Another window, phone or retained holder on the same project: the page would miss its
        // edits (unsaved changes it must ask about on close) and the reload would take the editor
        // session another window saved.
        let shared = host.windows().iter().any(|l| {
            l != label
                && windows::auxiliary_parent(l) != Some(label)
                && host.project(l).is_ok_and(|p| std::sync::Arc::ptr_eq(&p, project))
        });
        // Unsaved edits (ones that reached the backend while the page was checking too), or a
        // process started from the project (a Python Console).
        if shared || unsaved(&app, label) || !host.processes.running_in(&project.root).is_empty() {
            return Ok(false);
        }
    }
    let url = window.url().map_err(|e| IdeError::internal(e.to_string()))?;
    let blank = "about:blank".parse().expect("valid URL");
    let released = app.state::<Released>();
    released.0.lock().insert(label.to_owned(), Entry { url, restoring: None, close: false });
    if let Err(e) = window.navigate(blank) {
        released.0.lock().remove(label);
        return Err(IdeError::internal(e.to_string()));
    }
    // The blank page cannot answer agents' MCP requests; the loaded page reports ready again.
    let _ = ide_host::mcp::service::mcp_ui_ready(&app.state::<AppState>().host, label, false);
    if let Some(project) = project {
        // A document edited since stays registered: the loaded page opens it again, edits included.
        tauri::async_runtime::spawn_blocking(move || {
            for d in docs {
                project.documents.close_if_clean(d);
            }
        });
    }
    #[cfg(target_os = "macos")]
    end_page_process_soon(&app, label.to_owned());
    tracing::info!(window = label, "released idle window page");
    Ok(true)
}

/// A window the user can see keeps its page: only a hidden, minimized or fully covered one unloads.
fn on_screen(window: &WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    return crate::macos::on_screen(window);
    #[cfg(not(target_os = "macos"))]
    return window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false);
}

/// Unsaved edits in any document of `label`'s project, a phone's included. Per document, in the
/// lock order of `Documents::with_doc` (`has_unsaved_changes` would deadlock with Save As).
fn unsaved(app: &AppHandle, label: &str) -> bool {
    app.state::<AppState>().project(label).is_ok_and(|project| {
        project.documents.open_documents().into_iter().any(|d| project.documents.is_dirty(d).unwrap_or(false))
    })
}

/// A released window that shows on screen again (uncovered, or its Space entered) loads its page,
/// as a focused one does: the user should not look at a blank window.
#[cfg(target_os = "macos")]
pub fn restore_when_shown(app: &AppHandle) {
    use objc2_app_kit::{NSWindowDidChangeOcclusionStateNotification, NSWindowOcclusionState};
    let app = app.clone();
    let block = block2::RcBlock::new(move |note| {
        let Some(shown) = crate::titlebar::noted_window(note) else { return };
        if !shown.occlusionState().contains(NSWindowOcclusionState::Visible) {
            return;
        }
        let released: Vec<String> = app.state::<Released>().0.lock().keys().cloned().collect();
        for label in released {
            let same = app.get_webview_window(&label).and_then(|w| w.ns_window().ok()).is_some_and(|ns| {
                std::ptr::eq(ns.cast::<objc2_app_kit::NSWindow>(), objc2::rc::Retained::as_ptr(&shown))
            });
            if same {
                restore(&app, &label, false);
            }
        }
    });
    // SAFETY: registered once at startup on the main thread; the observer lives as long as the app.
    let observer = unsafe {
        objc2_foundation::NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidChangeOcclusionStateNotification),
            None,
            None,
            &block,
        )
    };
    std::mem::forget(observer);
}

/// WebKit keeps a blank page's process at its old size; ending it frees the memory. Tauri reloads a
/// page whose process ended (`about:blank` here) in a fresh, small one. `_webProcessIdentifier` is
/// private WebKit API: without it the window keeps the blank page in its old process.
/// (`_killWebContentProcess` left the process running and the window unable to load the app again.)
#[cfg(target_os = "macos")]
fn end_page_process_soon(app: &AppHandle, label: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Long enough for the blank page to commit, so the reload reloads it, not the app.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some(window) = app.get_webview_window(&label) else { return };
        let still_released = move || {
            app.state::<Released>().0.lock().get(&label).is_some_and(|e| e.restoring.is_none())
                && window_is_blank(&app, &label)
        };
        let _ = window.with_webview(move |webview| {
            // On the main thread, where focus starts a restore: none began since.
            if !still_released() {
                return;
            }
            let view = webview.inner().cast::<objc2::runtime::AnyObject>();
            // SAFETY: `inner` is the window's live WKWebView; the selector takes no arguments and
            // returns the pid_t of its WebContent process.
            let pid: i32 = unsafe {
                let Some(view) = view.as_ref() else { return };
                let selector = objc2::sel!(_webProcessIdentifier);
                let available: bool = objc2::msg_send![view, respondsToSelector: selector];
                if !available {
                    tracing::warn!("WKWebView has no _webProcessIdentifier: keeping the blank page's process");
                    return;
                }
                objc2::msg_send![view, _webProcessIdentifier]
            };
            unsafe extern "C" {
                fn kill(pid: i32, signal: i32) -> i32;
            }
            const SIGTERM: i32 = 15;
            // SAFETY: plain syscall on a WebContent process this window owns (one per project window).
            if pid > 0 && unsafe { kill(pid, SIGTERM) } == 0 {
                tracing::info!(pid, "ended released window page process");
            }
        });
    });
}

fn window_is_blank(app: &AppHandle, label: &str) -> bool {
    app.get_webview_window(label).and_then(|w| w.url().ok()).is_some_and(|u| u.as_str() == "about:blank")
}

/// Called by every project window's page once it started (with its project or not): forgets the
/// release, and tells whether a close loaded the page, so it runs the close flow now.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_release_close_pending(app: AppHandle, window: WebviewWindow) -> bool {
    let label = window.label();
    let Some(entry) = app.state::<Released>().0.lock().remove(label) else { return false };
    tracing::info!(window = label, "released window page is back");
    // A Quit or tab batch cancelled while the page loaded leaves the window open.
    entry.close && !app.state::<WindowsState>().take_aborted(label)
}

/// Whether `label` shows a blank page in place of its app (released, or loading again).
pub fn is_released(app: &AppHandle, label: &str) -> bool {
    app.try_state::<Released>().is_some_and(|r| r.0.lock().contains_key(label))
}

/// Loads a released window's page again and waits until it is back (or gives up after
/// [`RESTORE_TIMEOUT`]), for work that must reach the loaded page (a phone's Close Project).
pub async fn load(app: &AppHandle, label: &str) {
    if !is_released(app, label) {
        return;
    }
    restore(app, label, false);
    let deadline = tokio::time::Instant::now() + RESTORE_TIMEOUT;
    while is_released(app, label) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Whether `label` is loading its released page again: reopening its project is no new open.
pub fn restoring(app: &AppHandle, label: &str) -> bool {
    app.try_state::<Released>().is_some_and(|r| r.0.lock().get(label).is_some_and(|e| e.restoring.is_some()))
}

/// Loads the app again in a released window, unless it is already loading; a pending launch
/// reopens its project.
fn restore(app: &AppHandle, label: &str, close: bool) {
    let released = app.state::<Released>();
    let previous = {
        let mut entries = released.0.lock();
        let Some(entry) = entries.get_mut(label) else { return };
        entry.close |= close;
        if entry.restoring.is_some_and(|at| at.elapsed() < RESTORE_TIMEOUT) {
            return;
        }
        entry.restoring
    };
    // A slow page that did load is the app again: loading it once more would reset it, and a close
    // waits until it reports back. Read outside the lock: off the main thread it waits on that thread.
    if previous.is_some() && !window_is_blank(app, label) {
        return;
    }
    let url = {
        let mut entries = released.0.lock();
        let Some(entry) = entries.get_mut(label).filter(|e| e.restoring == previous) else { return };
        entry.restoring = Some(Instant::now());
        entry.url.clone()
    };
    let Some(window) = app.get_webview_window(label) else { return };
    if let Ok(project) = app.state::<AppState>().project(label) {
        let ws = app.state::<WindowsState>();
        // Files sent to the window meanwhile wait in its pending launch.
        let mut launch = ws.pending(label).unwrap_or_default();
        launch.project.get_or_insert_with(|| project.root.clone().into());
        ws.set_launch(label, launch);
    }
    tracing::info!(window = label, close, "restoring released window page");
    if let Err(e) = window.navigate(url.clone()) {
        tracing::warn!(window = label, "cannot restore released window: {e}");
        // The next focus tries again.
        if let Some(entry) = released.0.lock().get_mut(label) {
            entry.restoring = None;
        }
        return;
    }
    // A focus right after the blank page's process ended can lose this navigation to Tauri's reload
    // of the crashed page (still `about:blank`): navigate once more if the page is still blank.
    let started = released.0.lock().get(label).and_then(|e| e.restoring);
    let (app, label) = (app.clone(), label.to_owned());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let stuck = app.state::<Released>().0.lock().get(&label).is_some_and(|e| e.restoring == started);
        if stuck
            && window_is_blank(&app, &label)
            && let Some(window) = app.get_webview_window(&label)
        {
            tracing::info!(window = label, "released window page still blank: loading it again");
            let _ = window.navigate(url);
        }
    });
}

/// A released window that is focused loads its page again.
pub fn focused(app: &AppHandle, label: &str) {
    restore(app, label, false);
}

/// Windows/Linux: a released window brought back without focus (Win+D twice restores minimized
/// windows unfocused) loads its page once it is on screen.
#[cfg(not(target_os = "macos"))]
pub fn frame_changed(window: &tauri::Window) {
    let app = window.app_handle();
    if is_released(app, window.label())
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
    {
        restore(app, window.label(), false);
    }
}

/// Close of a released window (`true`: handled here). Its blank page has no close handler, so the
/// page loads again and runs the close flow (unsaved work started since, quitting, Welcome, the
/// editor tabs). A page that did not come back closes at once.
pub fn close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) -> bool {
    let app = window.app_handle();
    let label = window.label();
    let Some(restoring) = app.try_state::<Released>().and_then(|r| r.0.lock().get(label).map(|e| e.restoring)) else {
        return false;
    };
    if restoring.is_some_and(|at| at.elapsed() >= RESTORE_TIMEOUT) {
        if !window_is_blank(app, label) {
            // The page loaded after all: its own close flow handles this close.
            app.state::<Released>().0.lock().remove(label);
            return false;
        }
        if unsaved(app, label) {
            // Unsaved edits (a phone's) are never dropped: the close waits, as for a stuck page.
            api.prevent_close();
            return true;
        }
        // The old page's close listener still holds the close back; nothing in this window needs it.
        tracing::warn!(window = label, "released window page did not come back: closing it");
        let _ = window.destroy();
        return true;
    }
    api.prevent_close();
    // In the close batch (Quit, Close Other Tabs) like a loaded page, so cancelling it reaches this window too.
    app.state::<WindowsState>().close_requested(label);
    restore(app, label, true);
    close_if_not_back(app.clone(), label.to_owned());
    true
}

/// A page that does not come back cannot finish its close (a Quit would wait on it forever): once
/// [`RESTORE_TIMEOUT`] passed, the window closes unless its batch was cancelled.
fn close_if_not_back(app: AppHandle, label: String) {
    let started = app.state::<Released>().0.lock().get(&label).and_then(|e| e.restoring);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESTORE_TIMEOUT).await;
        let released = app.state::<Released>();
        {
            let mut entries = released.0.lock();
            let Some(entry) = entries.get_mut(&label).filter(|e| e.close && e.restoring == started) else { return };
            if app.state::<WindowsState>().take_aborted(&label) {
                entry.close = false;
                return;
            }
        }
        // A page that loaded keeps the close for its own flow (unsaved changes) once it reports back.
        // Unsaved edits (a phone's) are never dropped: the close waits, as for a stuck page.
        if window_is_blank(&app, &label)
            && !unsaved(&app, &label)
            && let Some(window) = app.get_webview_window(&label)
        {
            tracing::warn!(window = label, "released window page did not come back: closing it");
            let _ = window.destroy();
        }
    });
}

/// Forgets a destroyed window. Menu commands (the Dock's Quit) go to the last focused window, else
/// the first: when that is a released one, it loads again to take them.
pub fn forget(app: &AppHandle, label: &str) {
    let Some(r) = app.try_state::<Released>() else { return };
    r.0.lock().remove(label);
    if app.state::<WindowsState>().quitting() {
        return;
    }
    let target = windows::target_window(app).map(|w| w.label().to_owned()).filter(|l| l != label);
    if let Some(target) = target {
        restore(app, &target, false);
    }
}

ide_command::desktop_domain!(window_release_close_pending, window_release_webview);

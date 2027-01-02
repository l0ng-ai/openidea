//! Recovery from a crash of WebKitGTK's web process. The window stays on screen with its last
//! frame, answers nothing (not even its own close button, which the page draws) and WebKit
//! starts no new process until the page is loaded again. So the page is reloaded; when it keeps
//! crashing, a native prompt offers a restart and the window closes without asking the page.

use std::time::{Duration, Instant};

/// A page that crashes this often within [`CRASH_WINDOW`] is not loaded again.
const MAX_CRASHES: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(120);

/// Records a crash at `now` in `crashes`; whether loading the page again is worth a try.
fn worth_reloading(crashes: &mut Vec<Instant>, now: Instant) -> bool {
    crashes.retain(|at| now.duration_since(*at) < CRASH_WINDOW);
    crashes.push(now);
    crashes.len() < MAX_CRASHES
}

#[cfg(target_os = "linux")]
pub use linux::{init, page_failed};

#[cfg(target_os = "linux")]
mod linux {
    use super::worth_reloading;
    use parking_lot::Mutex;
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::time::Instant;
    use tauri::{AppHandle, Manager, Webview, Wry, plugin};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

    /// Labels of the windows whose page was given up.
    #[derive(Default)]
    struct Failed(Mutex<HashSet<String>>);

    /// Whether the page of window `label` is gone, so the window must close without asking it.
    pub fn page_failed(app: &AppHandle, label: &str) -> bool {
        app.try_state::<Failed>().is_some_and(|failed| failed.0.lock().contains(label))
    }

    pub fn init() -> plugin::TauriPlugin<Wry> {
        plugin::Builder::new("webview-recovery")
            .setup(|app, _| {
                app.manage(Failed::default());
                Ok(())
            })
            .on_webview_ready(watch)
            .build()
    }

    fn watch(webview: Webview) {
        // A window opened again under the label of one that was given up has a page that answers.
        webview.state::<Failed>().0.lock().remove(webview.label());
        let handle = webview.clone();
        let crashes = RefCell::new(Vec::new());
        let watched = webview.with_webview(move |platform| {
            platform.inner().connect_web_process_terminated(move |view, reason| {
                if reason == WebProcessTerminationReason::TerminatedByApi {
                    return;
                }
                let app = handle.app_handle();
                let label = handle.label();
                tracing::error!(
                    window = label,
                    ?reason,
                    recent_ipc = %crate::ipc_trace::recent(),
                    "WebKit web process stopped unexpectedly"
                );
                // A detached tool window shows its project window's page, which opens it again.
                if label.starts_with("toolwindow-") {
                    let _ = handle.window().destroy();
                    return;
                }
                if worth_reloading(&mut crashes.borrow_mut(), Instant::now()) {
                    view.reload();
                    return;
                }
                if app.state::<Failed>().0.lock().insert(label.to_owned()) {
                    offer_restart(app);
                }
            });
        });
        if let Err(error) = watched {
            tracing::warn!(window = webview.label(), %error, "cannot monitor WebKit web process failures");
        }
    }

    fn offer_restart(app: &AppHandle) {
        let handle = app.clone();
        app.dialog()
            .message(
                "The system's web engine (WebKitGTK) keeps stopping unexpectedly, so a window of OpenIDEA can no \
                 longer respond.\n\nRestarting closes all OpenIDEA windows; unsaved edits may be lost.",
            )
            .title("OpenIDEA")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::OkCancelCustom("Restart".into(), "Cancel".into()))
            .show(move |restart| {
                if restart {
                    // Not the normal quit, which waits for an answer from every page.
                    handle.request_restart();
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_up_only_on_a_page_that_keeps_crashing() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut crashes = Vec::new();
        assert!(worth_reloading(&mut crashes, at(0)));
        assert!(worth_reloading(&mut crashes, at(60)));
        assert!(!worth_reloading(&mut crashes, at(100)));

        let mut crashes = Vec::new();
        for minute in 0..5 {
            assert!(worth_reloading(&mut crashes, at(minute * 90)), "minute {minute}");
        }
    }
}

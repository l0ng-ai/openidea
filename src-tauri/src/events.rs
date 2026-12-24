use ide_core::{EventSink, IdeEvent};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};

/// Name of the single backend → UI event. Payload: [`IdeEvent`].
pub const IDE_EVENT: &str = "ide://event";

/// The other windows showing the documents of `source`'s project: its project window and the
/// auxiliary windows with documents. An edit made in one is not echoed by the backend, so they
/// get it as a patch ([`emit_document_edit`]).
pub fn document_edit_peers(app: &AppHandle, source: &str) -> Vec<String> {
    let owner = crate::state::AppState::owner_window(source);
    let mut peers = crate::windows::document_windows(app, owner);
    peers.push(owner.to_owned());
    peers.retain(|label| label != source);
    peers
}

pub fn emit_document_edit(
    app: &AppHandle,
    peers: Vec<String>,
    doc: ide_core::DocId,
    base_version: u32,
    version: u32,
    changes: Vec<ide_core::TextChange>,
) {
    let event = IdeEvent::DocPatched { doc, base_version, version, changes, workspace_edit: false };
    for label in peers {
        if let Err(e) = app.emit_to(label, IDE_EVENT, &event) {
            tracing::warn!("failed to mirror document edit: {e}");
        }
    }
}

/// Forwards events to one window (`Some(label)`, plus its auxiliary windows that show its
/// project's documents) or to all windows.
pub struct TauriSink {
    pub app: AppHandle,
    pub window: Option<String>,
}

/// A debug session stopped on a breakpoint, an agent or a background project asks for confirmation:
/// bounce/flash the taskbar icon (IDEA) unless the user is already looking at an OpenIDEA window.
/// The focus check and the request both touch the windowing system, so they run on the main
/// thread; `emit` itself can come from any worker thread.
pub fn flash_taskbar_unless_focused(app: &AppHandle, owner: Option<&str>) {
    let handle = app.clone();
    let owner = owner.map(str::to_owned);
    let _ = app.run_on_main_thread(move || {
        if crate::application_focus::application_active(&handle) {
            return;
        }
        let windows = handle.webview_windows();
        for label in attention_windows(windows.keys(), owner.as_deref()) {
            let _ = windows[label].request_user_attention(Some(UserAttentionType::Informational));
        }
    });
}

/// The windows that ask for attention: the window of the project whose session stopped (on
/// Windows each one flashes its own taskbar button), or every window when the event has none.
fn attention_windows<'a>(labels: impl Iterator<Item = &'a String>, owner: Option<&str>) -> Vec<&'a String> {
    labels.filter(|label| owner.is_none_or(|owner| label.as_str() == owner)).collect()
}

/// The project events its Settings window follows too, although it shows no documents: what a page
/// says of the project (the Android SDK in use) changes with them.
fn concerns_settings(event: &IdeEvent) -> bool {
    matches!(event, IdeEvent::AndroidSdkChanged { .. } | IdeEvent::ProjectTrustChanged { .. })
}

/// Sends `event` to `peers` (failures ignored: a window may be closing) and then to `owner`,
/// whose result is returned. The event is serialised once; `send` gets each window's copy of the
/// JSON, which Tauri's `emit_to` would otherwise re-serialise per window (large for
/// diagnostics of a big file).
fn fan_out<T: serde::Serialize>(
    event: &T,
    peers: &[String],
    owner: &str,
    mut send: impl FnMut(&str, String) -> tauri::Result<()>,
) -> tauri::Result<()> {
    let json = serde_json::to_string(event)?;
    crate::ipc_trace::note_event(&json);
    for peer in peers {
        let _ = send(peer, json.clone());
    }
    send(owner, json)
}

impl EventSink for TauriSink {
    fn emit(&self, event: IdeEvent) {
        if matches!(
            &event,
            IdeEvent::Debug { event: ide_core::event::DebugEvent::Stopped { reason, .. }, .. }
            if matches!(reason.as_str(), "breakpoint" | "function breakpoint")
        ) {
            flash_taskbar_unless_focused(&self.app, self.window.as_deref());
        }
        // A confirmation waits for the user: bring the window up. One for a background project
        // shows in a window the user may be typing in, so it only asks for attention. Other
        // requests (an agent's run, opening a file) need nothing from the user and leave the
        // focus where it is.
        if let IdeEvent::McpRequest { request: ide_core::event::McpUiRequest::Confirm { background, .. }, .. } = &event
            && let Some(label) = self.window.clone()
        {
            if *background {
                flash_taskbar_unless_focused(&self.app, Some(&label));
            } else {
                let app = self.app.clone();
                let _ = self.app.run_on_main_thread(move || {
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                });
            }
        }
        let result = match &self.window {
            Some(label) => {
                let target =
                    if matches!(&event, IdeEvent::Askpass { .. }) && self.app.get_webview_window(label).is_none() {
                        crate::windows::primary_main_window(&self.app)
                    } else {
                        None
                    };
                let owner = target.as_deref().unwrap_or(label);
                let mut peers = if matches!(&event, IdeEvent::McpRequest { .. } | IdeEvent::McpRequestClosed { .. })
                    || target.is_some()
                {
                    Vec::new()
                } else {
                    crate::windows::document_windows(&self.app, owner)
                };
                if concerns_settings(&event) {
                    peers.push(crate::windows::settings_label(owner));
                }
                fan_out(&event, &peers, owner, |window, json| self.app.emit_str_to(window, IDE_EVENT, json))
            }
            None => {
                if matches!(&event, IdeEvent::CloneFinished { .. })
                    && let Some(target) = crate::windows::primary_main_window(&self.app)
                {
                    self.app.emit_to(&target, IDE_EVENT, &event)
                } else {
                    self.app.emit(IDE_EVENT, &event)
                }
            }
        };
        if let Err(e) = result {
            tracing::warn!("failed to emit ide event: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Diagnostic, IpcPath, Pos, Range, Severity, TaskId};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_breakpoint_asks_for_attention_in_its_own_project_window() {
        let labels: Vec<String> = ["main", "project-1", "project-2"].map(String::from).into();
        assert_eq!(attention_windows(labels.iter(), Some("project-1")), [&labels[1]]);
        assert_eq!(attention_windows(labels.iter(), None).len(), 3);
    }

    fn diagnostics(path: &str, source: &str, message: &str) -> IdeEvent {
        IdeEvent::Diagnostics {
            path: IpcPath::from(path),
            source: source.into(),
            items: vec![Diagnostic {
                range: Range::point(Pos::new(0, 0)),
                severity: Severity::Error,
                message: message.into(),
                source: None,
                code: None,
                unnecessary: false,
                deprecated: false,
                server: None,
            }],
        }
    }

    fn task(message: &str, done: bool) -> IdeEvent {
        IdeEvent::Task {
            id: TaskId(1),
            title: "Indexing".into(),
            message: Some(message.into()),
            fraction: Some(if done { 1.0 } else { 0.5 }),
            done,
            cancellable: !done,
        }
    }

    #[test]
    fn the_settings_window_hears_of_the_android_sdk_and_trust_only() {
        let root = || IpcPath::from("/p");
        assert!(concerns_settings(&IdeEvent::AndroidSdkChanged { root: root() }));
        assert!(!concerns_settings(&IdeEvent::ProjectRootsChanged { root: root() }));
        assert!(concerns_settings(&IdeEvent::ProjectTrustChanged { root: root(), trusted: true }));
        assert!(!concerns_settings(&IdeEvent::VcsChanged { root: root() }));
        assert!(!concerns_settings(&diagnostics("/p/a.rs", "rust-analyzer", "unused")));
    }

    /// Counts how often it is serialised.
    struct CountingEvent<'a> {
        event: &'a IdeEvent,
        serialised: AtomicUsize,
    }

    impl serde::Serialize for CountingEvent<'_> {
        fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            self.serialised.fetch_add(1, Ordering::Relaxed);
            self.event.serialize(serializer)
        }
    }

    #[test]
    fn fan_out_serialises_once_for_every_window() {
        let event = diagnostics("/p/a.rs", "rust-analyzer", "unused");
        let counting = CountingEvent { event: &event, serialised: AtomicUsize::new(0) };
        let peers: Vec<String> = (1..=7).map(|n| format!("comparison-project-1-{n}")).collect();
        let mut sent = Vec::new();

        fan_out(&counting, &peers, "project-1", |window, json| {
            sent.push((window.to_owned(), json));
            Ok(())
        })
        .unwrap();

        assert_eq!(counting.serialised.load(Ordering::Relaxed), 1);
        let expected = serde_json::to_string(&event).unwrap();
        let windows: Vec<&str> = sent.iter().map(|(window, _)| window.as_str()).collect();
        assert_eq!(windows.len(), 8);
        assert_eq!(windows.last(), Some(&"project-1"));
        assert_eq!(windows[..7], peers.iter().map(String::as_str).collect::<Vec<_>>()[..]);
        assert!(sent.iter().all(|(_, json)| json == &expected));
    }

    #[test]
    fn fan_out_ignores_peer_failures_and_returns_the_owners_result() {
        let event = task("indexing", false);
        let peers = vec!["comparison-project-1-1".to_owned(), "comparison-project-1-2".to_owned()];
        let mut reached = Vec::new();

        let result = fan_out(&event, &peers, "project-1", |window, _| {
            reached.push(window.to_owned());
            if window == "project-1" { Err(tauri::Error::WebviewNotFound) } else { Err(tauri::Error::WindowNotFound) }
        });

        assert!(matches!(result, Err(tauri::Error::WebviewNotFound)));
        assert_eq!(reached, ["comparison-project-1-1", "comparison-project-1-2", "project-1"]);
    }
}

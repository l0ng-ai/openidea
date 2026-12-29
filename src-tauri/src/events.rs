use ide_core::{EventSink, IdeEvent};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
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
    // The patch bypasses the queue: events the backend emitted before it must reach the
    // window first, or the editor applies them to the wrong document version.
    flush_pending_events(app);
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

/// Events buffered for one batch flush: per window in arrival order, plus the ones that go
/// to every window. Shared by every sink of the process: sinks come and go (remote
/// development builds one per event), and their events must land in one queue so they keep
/// their order and batch together.
#[derive(Default)]
struct PendingBatch {
    jsons: HashMap<String, Vec<Arc<str>>>,
    broadcast: Vec<Arc<str>>,
    /// Serialised bytes queued, to flush a large batch without waiting for the window.
    bytes: usize,
    /// Whether a flush task is scheduled.
    scheduled: bool,
}

impl PendingBatch {
    fn len(&self) -> usize {
        self.broadcast.len() + self.jsons.values().map(Vec::len).sum::<usize>()
    }
}

/// The process's queued events ([`PendingBatch`]).
static PENDING: LazyLock<Mutex<PendingBatch>> = LazyLock::new(|| Mutex::new(PendingBatch::default()));
/// Serializes flushes: two flushes running concurrently could deliver a window's newer
/// batch before its older one.
static SEND_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// How long an event waits for company before one WebView message carries the batch: every
/// message costs the renderer a compiled script (Tauri delivers each payload as an eval'd
/// script on WebKit), and hundreds of small events — a sync's task updates, an agent's
/// stream, a burst of notifications — inflate the renderer's heap, which WebKit never
/// shrinks again for an idle page (#14379). About one frame; UI showing progress repaints
/// on the frame after its last event either way.
const BATCH_WINDOW: Duration = Duration::from_millis(32);
/// Buffered events past which a batch flushes without waiting for [`BATCH_WINDOW`].
const MAX_BATCH_EVENTS: usize = 256;
/// Buffered payload bytes past which a batch flushes without waiting for [`BATCH_WINDOW`].
const MAX_BATCH_BYTES: usize = 1024 * 1024;
/// Placeholder window of the broadcast queue in a drained batch.
const BROADCAST_WINDOW: &str = "*";

/// Where an event goes: named windows, or every window (`app.emit`).
enum Recipients {
    Windows { owner: String, peers: Vec<String> },
    Broadcast,
}

/// What `emit` does with the batch after queuing an event.
enum PendingState {
    /// A flush task was armed for [`BATCH_WINDOW`] from now.
    Schedule,
    /// The batch hit a cap and flushes right away.
    FlushNow,
    /// A flush is already pending; the event waits for it.
    Wait,
}

/// The windows `event` goes to: the sink's window plus its document peers, or every
/// window ([`Recipients::Broadcast`]).
fn recipients(app: &AppHandle, window: Option<&str>, event: &IdeEvent) -> Recipients {
    match window {
        Some(label) => {
            let target = if matches!(event, IdeEvent::Askpass { .. }) && app.get_webview_window(label).is_none() {
                crate::windows::primary_main_window(app)
            } else {
                None
            };
            let owner = target.as_deref().unwrap_or(label);
            let mut peers = if matches!(event, IdeEvent::McpRequest { .. } | IdeEvent::McpRequestClosed { .. })
                || target.is_some()
            {
                Vec::new()
            } else {
                crate::windows::document_windows(app, owner)
            };
            if concerns_settings(event) {
                peers.push(crate::windows::settings_label(owner));
            }
            Recipients::Windows { owner: owner.to_owned(), peers }
        }
        None if matches!(event, IdeEvent::CloneFinished { .. })
            && let Some(target) = crate::windows::primary_main_window(app) =>
        {
            Recipients::Windows { owner: target, peers: Vec::new() }
        }
        None => Recipients::Broadcast,
    }
}

/// Sends the pending batch: one payload per window, its events joined into a JSON array
/// in arrival order (a lone event stays a bare object); the broadcast queue goes to
/// every window through one `emit_str`.
fn flush_batch(app: &AppHandle) {
    let _send = SEND_LOCK.lock();
    let payloads = {
        let mut batch = PENDING.lock();
        batch.scheduled = false;
        batch.bytes = 0;
        let PendingBatch { jsons, broadcast, .. } = &mut *batch;
        drain_batch(jsons, broadcast)
    };
    for (window, payload) in payloads {
        let result = if window == BROADCAST_WINDOW {
            app.emit_str(IDE_EVENT, payload)
        } else {
            app.emit_str_to(&window, IDE_EVENT, payload)
        };
        if let Err(e) = result {
            tracing::warn!("failed to emit ide events: {e}");
        }
    }
}

/// Sends what a directly sent payload would jump ahead of: anything queued before it.
pub fn flush_pending_events(app: &AppHandle) {
    if PENDING.lock().len() > 0 {
        flush_batch(app);
    }
}

/// Joins each window's queued event payloads into one JSON array (a lone event stays a bare
/// object) and drains the queues; the broadcast queue comes back as [`BROADCAST_WINDOW`].
fn drain_batch(jsons: &mut HashMap<String, Vec<Arc<str>>>, broadcast: &mut Vec<Arc<str>>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> =
        jsons.drain().map(|(window, queue)| (window, joined_payload(&queue))).collect();
    if !broadcast.is_empty() {
        out.push((BROADCAST_WINDOW.to_owned(), joined_payload(broadcast)));
        broadcast.clear();
    }
    out
}

/// One window's queued events as the payload to send: one event as-is, several as an array.
fn joined_payload(queue: &[Arc<str>]) -> String {
    match queue {
        [json] => json.to_string(),
        many => {
            let mut joined = String::with_capacity(many.iter().map(|json| json.len() + 1).sum());
            joined.push('[');
            for (i, json) in many.iter().enumerate() {
                if i > 0 {
                    joined.push(',');
                }
                joined.push_str(json);
            }
            joined.push(']');
            joined
        }
    }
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
        let json = match serde_json::to_string(&event) {
            Ok(json) => Arc::<str>::from(json.as_str()),
            Err(e) => {
                tracing::warn!("cannot serialise ide event: {e}");
                return;
            }
        };
        crate::ipc_trace::note_event(&json);
        let json_len = json.len();
        let route = recipients(&self.app, self.window.as_deref(), &event);
        let mut pending_state = PendingState::Wait;
        {
            let mut batch = PENDING.lock();
            match route {
                Recipients::Windows { owner, peers } => {
                    batch.jsons.entry(owner).or_default().push(json.clone());
                    for peer in peers {
                        batch.jsons.entry(peer).or_default().push(json.clone());
                    }
                }
                Recipients::Broadcast => batch.broadcast.push(json),
            }
            batch.bytes += json_len;
            if batch.len() >= MAX_BATCH_EVENTS || batch.bytes >= MAX_BATCH_BYTES {
                batch.scheduled = false;
                pending_state = PendingState::FlushNow;
            } else if !batch.scheduled {
                batch.scheduled = true;
                pending_state = PendingState::Schedule;
            }
            // else: a flush is already pending; this event joins it.
        }
        match pending_state {
            PendingState::Schedule => {
                let app = self.app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(BATCH_WINDOW).await;
                    flush_batch(&app);
                });
            }
            PendingState::FlushNow => flush_batch(&self.app),
            PendingState::Wait => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Diagnostic, IpcPath, Pos, Range, Severity};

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

    #[test]
    fn the_settings_window_hears_of_the_android_sdk_and_trust_only() {
        let root = || IpcPath::from("/p");
        assert!(concerns_settings(&IdeEvent::AndroidSdkChanged { root: root() }));
        assert!(!concerns_settings(&IdeEvent::ProjectRootsChanged { root: root() }));
        assert!(concerns_settings(&IdeEvent::ProjectTrustChanged { root: root(), trusted: true }));
        assert!(!concerns_settings(&IdeEvent::VcsChanged { root: root() }));
        assert!(!concerns_settings(&diagnostics("/p/a.rs", "rust-analyzer", "unused")));
    }

    #[test]
    fn a_batched_drain_joins_a_windows_events_into_one_array_payload() {
        let mut jsons = HashMap::from([(
            "main".to_owned(),
            vec![Arc::<str>::from(r#"{"a":1}"#), Arc::<str>::from(r#"{"b":2}"#), Arc::<str>::from(r#"{"c":3}"#)],
        )]);
        let mut broadcast = vec![Arc::<str>::from(r#"{"d":4}"#)];
        let payloads = drain_batch(&mut jsons, &mut broadcast);
        assert_eq!(
            payloads,
            vec![
                ("main".to_owned(), r#"[{"a":1},{"b":2},{"c":3}]"#.to_owned()),
                ("*".to_owned(), r#"{"d":4}"#.to_owned()),
            ]
        );
        assert!(jsons.is_empty() && broadcast.is_empty());
    }

    #[test]
    fn a_lone_event_drains_as_a_bare_payload() {
        let mut jsons = HashMap::from([("project-1".to_owned(), vec![Arc::<str>::from(r#"{"a":1}"#)])]);
        let payloads = drain_batch(&mut jsons, &mut Vec::new());
        assert_eq!(payloads, vec![("project-1".to_owned(), r#"{"a":1}"#.to_owned())]);
    }

    #[test]
    fn a_drained_batch_keeps_the_arrival_order_of_a_windows_events() {
        let queued: Vec<Arc<str>> = (0..10).map(|i| Arc::<str>::from(format!(r#"{{"i":{i}}}"#).as_str())).collect();
        let mut jsons = HashMap::from([("main".to_owned(), queued.clone())]);
        let payloads = drain_batch(&mut jsons, &mut Vec::new());
        let (_, payload) = payloads.into_iter().next().unwrap();
        let expected = format!("[{}]", queued.iter().map(|json| &**json).collect::<Vec<_>>().join(","));
        assert_eq!(payload, expected);
    }
}

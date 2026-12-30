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

/// The queued events in arrival order, across every kind of destination: the events a window
/// hears reach it in the order they were emitted, whether they were addressed to it alone or
/// to every window.
#[derive(Default)]
struct PendingBatch {
    events: Vec<(Destinations, Arc<str>)>,
    /// Serialised bytes queued, to flush a large batch without waiting for the window.
    bytes: usize,
    /// Whether a flush task is scheduled.
    scheduled: bool,
}

impl PendingBatch {
    fn len(&self) -> usize {
        self.events.len()
    }
}

/// The destinations of one queued event: the project's window plus its document followers
/// (`owner` hears last, its failure is the one logged), or every window.
enum Destinations {
    EveryWindow,
    Windows { owner: String, peers: Vec<String> },
}

/// The process's queued events ([`PendingBatch`]).
static PENDING: LazyLock<Mutex<PendingBatch>> = LazyLock::new(|| Mutex::new(PendingBatch::default()));
/// Serializes flushes: two flushes running concurrently could deliver a window's newer
/// batch before its older one.
static SEND_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// How long a burst event waits for company before one WebView message carries the batch:
/// every message costs the renderer a compiled script (Tauri delivers each payload as an
/// eval'd script on WebKit), and hundreds of small events — a sync's task updates, a
/// diagnostics storm — inflate the renderer's heap, which WebKit never shrinks again for
/// an idle page (#14379). About one frame; UI showing progress repaints on the frame
/// after its last event either way.
const BATCH_WINDOW: Duration = Duration::from_millis(32);
/// Buffered events past which a batch flushes without waiting for [`BATCH_WINDOW`].
const MAX_BATCH_EVENTS: usize = 256;
/// Buffered payload bytes past which a batch flushes without waiting for [`BATCH_WINDOW`]:
/// kept small, so one flush stays a cheap eval for the renderer's main thread.
const MAX_BATCH_BYTES: usize = 128 * 1024;

/// The events that arrive in bursts and carry nothing a command's caller waits to read:
/// progress bars, diagnostics and language-server status repaint on the frame after the
/// last of a burst either way, so the whole burst rides one message. Everything else keeps
/// the old behaviour — sent at once, after the queue drains, so it cannot lag behind the
/// commands around it, and cannot jump ahead of the queued bursts either (#14740 review).
fn batches(event: &IdeEvent) -> bool {
    matches!(
        event,
        IdeEvent::Task { .. }
            | IdeEvent::Diagnostics { .. }
            | IdeEvent::LspRefresh { .. }
            | IdeEvent::LanguageServer { .. }
    )
}

/// Where an event goes: the windows that hear it. A window event goes to its project's
/// window and its document followers; a broadcast goes to every window.
enum Recipients {
    Windows { owner: String, peers: Vec<String> },
    Broadcast,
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

/// The windows a queued event is delivered to. Broadcasts expand here, at delivery, so
/// they reach the windows that exist now; sorted, so the flush order doesn't depend on
/// `webview_windows`' iteration order.
fn window_labels(app: &AppHandle, destinations: &Destinations) -> Vec<String> {
    match destinations {
        Destinations::EveryWindow => {
            let mut labels: Vec<String> = app.webview_windows().into_keys().collect();
            labels.sort();
            labels
        }
        Destinations::Windows { owner, peers } => {
            let mut labels = peers.clone();
            labels.push(owner.clone());
            labels
        }
    }
}

/// Sends the pending batch: one payload per window, its events joined into a JSON array
/// in arrival order (a lone event stays a bare object). Every payload goes to its window
/// directly, so a broadcast that was queued between two of a window's events reaches it
/// between them.
fn flush_batch(app: &AppHandle) {
    let _send = SEND_LOCK.lock();
    let entries = {
        let mut batch = PENDING.lock();
        batch.scheduled = false;
        batch.bytes = 0;
        batch
            .events
            .drain(..)
            .flat_map(|(destinations, json)| {
                window_labels(app, &destinations).into_iter().map(move |window| (window, Arc::clone(&json)))
            })
            .collect::<Vec<_>>()
    };
    for (window, payload) in payloads_per_window(entries) {
        if let Err(e) = app.emit_str_to(&window, IDE_EVENT, payload) {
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

/// One flush's events grouped per hearing window, in arrival order: each window's events
/// joined into one payload, windows in the order their first event arrived.
fn payloads_per_window(entries: Vec<(String, Arc<str>)>) -> Vec<(String, String)> {
    let mut order: Vec<String> = Vec::new();
    let mut queues: HashMap<String, Vec<Arc<str>>> = HashMap::new();
    for (window, json) in entries {
        if !queues.contains_key(&window) {
            order.push(window.clone());
        }
        queues.entry(window).or_default().push(json);
    }
    order
        .into_iter()
        .map(|window| {
            let queue = &queues[&window];
            (window.clone(), joined_payload(queue))
        })
        .collect()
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

/// Sends one event straight to its windows — the old fan-out, on an already serialised
/// payload (peers' failures ignored: a window may be closing; the owner's is logged).
fn send_now(app: &AppHandle, recipients: Recipients, json: &str) {
    match recipients {
        Recipients::Broadcast => {
            if let Err(e) = app.emit_str(IDE_EVENT, json.to_string()) {
                tracing::warn!("failed to emit ide event: {e}");
            }
        }
        Recipients::Windows { owner, peers } => {
            for peer in peers {
                let _ = app.emit_str_to(&peer, IDE_EVENT, json.to_string());
            }
            if let Err(e) = app.emit_str_to(&owner, IDE_EVENT, json.to_string()) {
                tracing::warn!("failed to emit ide event: {e}");
            }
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
        if !batches(&event) {
            // Sent at once, after the queue drains: a state event must not lag behind the
            // commands around it, and must not jump ahead of the queued bursts either.
            if !PENDING.lock().events.is_empty() {
                flush_batch(&self.app);
            }
            send_now(&self.app, recipients(&self.app, self.window.as_deref(), &event), &json);
            return;
        }
        let json_len = json.len();
        let destinations = match recipients(&self.app, self.window.as_deref(), &event) {
            Recipients::Broadcast => Destinations::EveryWindow,
            Recipients::Windows { owner, peers } => Destinations::Windows { owner, peers },
        };
        let mut pending_state = PendingState::Wait;
        {
            let mut batch = PENDING.lock();
            batch.events.push((destinations, json));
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

/// What `emit` does with the batch after queuing an event.
enum PendingState {
    /// A flush task was armed for [`BATCH_WINDOW`] from now.
    Schedule,
    /// The batch hit a cap and flushes right away.
    FlushNow,
    /// A flush is already pending; the event waits for it.
    Wait,
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Diagnostic, IpcPath, Pos, Range, Severity, TaskId};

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

    #[test]
    fn only_the_burst_events_queue() {
        assert!(batches(&task("indexing", false)));
        assert!(batches(&diagnostics("/p/a.rs", "rust-analyzer", "unused")));
        // State a command's caller can read, prompts and project settings stay immediate.
        assert!(!batches(&IdeEvent::AndroidSdkChanged { root: IpcPath::from("/p") }));
        assert!(!batches(&IdeEvent::VcsChanged { root: IpcPath::from("/p") }));
        assert!(!batches(&IdeEvent::ProjectTrustChanged { root: IpcPath::from("/p"), trusted: true }));
    }

    #[test]
    fn a_mixed_batch_reaches_each_window_in_arrival_order() {
        // A broadcast queued between two of a window's events reaches that window between
        // them: every window's stream is the events it hears, in emission order. The
        // broadcasts are expanded to concrete windows before this point.
        let entries = vec![
            ("main".to_owned(), Arc::<str>::from(r#"{"a":1}"#)),
            ("main".to_owned(), Arc::<str>::from(r#"{"b":2}"#)),
            ("main".to_owned(), Arc::<str>::from(r#"{"c":3}"#)),
            ("p2".to_owned(), Arc::<str>::from(r#"{"d":4}"#)),
            ("p2".to_owned(), Arc::<str>::from(r#"{"e":5}"#)),
        ];
        assert_eq!(
            payloads_per_window(entries),
            vec![
                ("main".to_owned(), r#"[{"a":1},{"b":2},{"c":3}]"#.to_owned()),
                ("p2".to_owned(), r#"[{"d":4},{"e":5}]"#.to_owned()),
            ]
        );
    }

    #[test]
    fn a_lone_event_payload_stays_bare() {
        let entries = vec![("project-1".to_owned(), Arc::<str>::from(r#"{"a":1}"#))];
        assert_eq!(payloads_per_window(entries), vec![("project-1".to_owned(), r#"{"a":1}"#.to_owned())]);
    }

    #[test]
    fn a_windows_events_keep_their_arrival_order_in_the_payload() {
        let queued: Vec<Arc<str>> = (0..10).map(|i| Arc::<str>::from(format!(r#"{{"i":{i}}}"#).as_str())).collect();
        let entries: Vec<(String, Arc<str>)> =
            queued.iter().map(|json| ("main".to_owned(), Arc::clone(json))).collect();
        let payloads = payloads_per_window(entries);
        let expected = format!("[{}]", queued.iter().map(|json| &**json).collect::<Vec<_>>().join(","));
        assert_eq!(payloads, vec![("main".to_owned(), expected)]);
    }
}

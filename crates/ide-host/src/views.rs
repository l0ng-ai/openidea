//! The windows a project is open in. Every window that opens a folder already open in another
//! (a desktop window and a paired phone's) is a view of the same [`crate::Project`]: one set of
//! documents, index, language servers, agents and terminals, whose events reach all of them.

use ide_core::{EventSink, IdeEvent, SharedSink, TaskId};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

pub struct ProjectViews {
    /// Identifies this project incarnation where a window label would not (terminals): a window
    /// that leaves the project may open another one under the same label.
    key: String,
    windows: RwLock<Windows>,
    /// Serialises delivery of paired lifecycle events (`Task`, `IndexState`,
    /// `LspMessageRequest`, `Askpass`) against [`Self::detach`], so a leaving window cannot
    /// receive an in-flight start after its detach cleanup.
    lifecycle_delivery: Mutex<()>,
}

#[derive(Default)]
struct Lifecycle {
    tasks: HashMap<TaskId, String>,
    message_requests: HashSet<u32>,
    askpass: HashSet<u64>,
    indexing: bool,
}

impl Lifecycle {
    fn record(&mut self, event: &IdeEvent) {
        match event {
            IdeEvent::Task { id, title, done: false, .. } => {
                self.tasks.insert(*id, title.clone());
            }
            IdeEvent::Task { id, done: true, .. } => {
                self.tasks.remove(id);
            }
            IdeEvent::LspMessageRequest { id, .. } => {
                self.message_requests.insert(*id);
            }
            IdeEvent::LspMessageRequestDone { id } => {
                self.message_requests.remove(id);
            }
            IdeEvent::Askpass { id, .. } => {
                self.askpass.insert(*id);
            }
            IdeEvent::AskpassDone { id } => {
                self.askpass.remove(id);
            }
            IdeEvent::IndexState { indexing, .. } => {
                self.indexing = *indexing;
            }
            _ => {}
        }
    }

    fn cleanup_events(&self) -> Vec<IdeEvent> {
        let mut events = Vec::with_capacity(
            self.tasks.len() + self.message_requests.len() + self.askpass.len() + usize::from(self.indexing),
        );
        for (&id, title) in &self.tasks {
            events.push(IdeEvent::Task {
                id,
                title: title.clone(),
                message: None,
                fraction: None,
                done: true,
                cancellable: false,
            });
        }
        for &id in &self.message_requests {
            events.push(IdeEvent::LspMessageRequestDone { id });
        }
        for &id in &self.askpass {
            events.push(IdeEvent::AskpassDone { id });
        }
        if self.indexing {
            events.push(IdeEvent::IndexState { scan: None, indexing: false, files: 0, symbols: 0 });
        }
        events
    }
}

fn is_lifecycle_event(event: &IdeEvent) -> bool {
    matches!(
        event,
        IdeEvent::Task { .. }
            | IdeEvent::IndexState { .. }
            | IdeEvent::LspMessageRequest { .. }
            | IdeEvent::LspMessageRequestDone { .. }
            | IdeEvent::Askpass { .. }
            | IdeEvent::AskpassDone { .. }
    )
}

#[derive(Default)]
struct Windows {
    list: Vec<(String, SharedSink)>,
    /// The last window left: the project is closing and takes no new one.
    closed: bool,
    lifecycle: Lifecycle,
}

impl ProjectViews {
    /// A project opened by `window`, whose events go to `sink`.
    pub fn new(window: &str, sink: SharedSink) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let key = format!("{window}#{}", NEXT.fetch_add(1, Ordering::Relaxed));
        Self {
            key,
            windows: RwLock::new(Windows {
                list: vec![(window.to_owned(), sink)],
                closed: false,
                lifecycle: Lifecycle::default(),
            }),
            lifecycle_delivery: Mutex::new(()),
        }
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    /// Adds `window` (again: its sink is replaced); `false` when the project's last window
    /// already left, so it is closing.
    pub fn attach(&self, window: &str, sink: SharedSink) -> bool {
        let mut windows = self.windows.write();
        if windows.closed {
            return false;
        }
        windows.list.retain(|(w, _)| w != window);
        windows.list.push((window.to_owned(), sink));
        true
    }

    /// Removes `window`; whether other windows still show the project.
    ///
    /// Emits closing events to the leaving window for every still-open project-scoped task,
    /// prompt or index state it would otherwise never see end (either because shutdown runs
    /// asynchronously after detach, or because another window keeps the project open).
    pub fn detach(&self, window: &str) -> bool {
        let _delivery = self.lifecycle_delivery.lock();
        let (detached, cleanup, has_others) = {
            let mut windows = self.windows.write();
            let detached = windows.list.iter().position(|(w, _)| w == window).map(|index| windows.list.remove(index).1);
            windows.closed = windows.list.is_empty();
            let cleanup = detached.as_ref().map(|_| windows.lifecycle.cleanup_events()).unwrap_or_default();
            (detached, cleanup, !windows.closed)
        };
        if let Some(sink) = detached {
            for event in cleanup {
                sink.emit(event);
            }
        }
        has_others
    }

    /// Sends `window` the event `current` builds from live state, if any. Lifecycle delivery is
    /// held meanwhile, so a transition that changes that state after it was read cannot reach the
    /// window first and leave it showing a state that already ended.
    pub fn replay(&self, window: &str, current: impl FnOnce() -> Option<IdeEvent>) {
        let _delivery = self.lifecycle_delivery.lock();
        let Some(event) = current() else { return };
        let sink = self.windows.read().list.iter().find(|(w, _)| w == window).map(|(_, s)| s.clone());
        if let Some(sink) = sink {
            sink.emit(event);
        }
    }

    pub fn windows(&self) -> Vec<String> {
        self.windows.read().list.iter().map(|(w, _)| w.clone()).collect()
    }

    pub fn contains(&self, window: &str) -> bool {
        self.windows.read().list.iter().any(|(w, _)| w == window)
    }

    /// Sends `event` to every window but `window`: what that window did itself and already shows.
    pub fn emit_except(&self, window: &str, event: IdeEvent) {
        let sinks: Vec<SharedSink> =
            self.windows.read().list.iter().filter(|(w, _)| w != window).map(|(_, s)| s.clone()).collect();
        emit_all(&sinks, event);
    }
}

fn emit_all(sinks: &[SharedSink], event: IdeEvent) {
    if let Some((last, rest)) = sinks.split_last() {
        for sink in rest {
            sink.emit(event.clone());
        }
        last.emit(event);
    }
}

impl EventSink for ProjectViews {
    fn emit(&self, event: IdeEvent) {
        if is_lifecycle_event(&event) {
            let _delivery = self.lifecycle_delivery.lock();
            let sinks: Vec<SharedSink> = {
                let mut windows = self.windows.write();
                windows.lifecycle.record(&event);
                windows.list.iter().map(|(_, s)| s.clone()).collect()
            };
            emit_all(&sinks, event);
            return;
        }
        let sinks: Vec<SharedSink> = self.windows.read().list.iter().map(|(_, s)| s.clone()).collect();
        emit_all(&sinks, event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn recorder() -> (SharedSink, Arc<Mutex<Vec<String>>>) {
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let into = seen.clone();
        let sink: SharedSink = Arc::new(move |event: IdeEvent| {
            if let IdeEvent::VcsChanged { root } = event {
                into.lock().unwrap().push(root.0.display().to_string());
            }
        });
        (sink, seen)
    }

    fn event(root: &str) -> IdeEvent {
        IdeEvent::VcsChanged { root: std::path::PathBuf::from(root).into() }
    }

    #[test]
    fn every_view_gets_the_project_events_and_a_window_not_its_own_edits() {
        let (desktop, desktop_seen) = recorder();
        let (phone, phone_seen) = recorder();
        let views = ProjectViews::new("main", desktop);
        assert!(views.attach("mobile-a-main", phone));
        views.emit(event("/a"));
        views.emit_except("main", event("/b"));
        assert_eq!(*desktop_seen.lock().unwrap(), ["/a"]);
        assert_eq!(*phone_seen.lock().unwrap(), ["/a", "/b"]);
        assert!(views.detach("main"));
        assert!(!views.detach("mobile-a-main"));
        views.emit(event("/c"));
        assert_eq!(phone_seen.lock().unwrap().len(), 2);
        let (late, _) = recorder();
        assert!(!views.attach("main", late), "a project whose last window left takes no new one");
    }

    #[test]
    fn each_open_has_its_own_key() {
        let (sink, _) = recorder();
        assert_ne!(ProjectViews::new("main", sink.clone()).key(), ProjectViews::new("main", sink).key());
    }

    #[test]
    fn a_replayed_state_reaches_the_window_before_the_transition_that_ends_it() {
        let seen: Arc<Mutex<Vec<bool>>> = Arc::default();
        let into = seen.clone();
        let sink: SharedSink = Arc::new(move |event: IdeEvent| {
            if let IdeEvent::IndexState { indexing, .. } = event {
                into.lock().unwrap().push(indexing);
            }
        });
        let views = Arc::new(ProjectViews::new("main", sink));
        let indexing = |indexing| IdeEvent::IndexState { scan: None, indexing, files: 0, symbols: 0 };
        let mut finishing = None;
        views.replay("main", || {
            // The scan ends right after its state was read; its event must wait for the replay.
            let views = views.clone();
            finishing = Some(std::thread::spawn(move || views.emit(indexing(false))));
            std::thread::sleep(std::time::Duration::from_millis(50));
            Some(indexing(true))
        });
        finishing.unwrap().join().unwrap();
        assert_eq!(*seen.lock().unwrap(), [true, false]);
    }

    #[test]
    fn detach_ends_active_tasks_prompts_and_indexing_for_the_leaving_window() {
        let record_all = || {
            let seen: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
            let into = seen.clone();
            let sink: SharedSink = Arc::new(move |event: IdeEvent| into.lock().unwrap().push(event));
            (sink, seen)
        };
        let (main_sink, main_seen) = record_all();
        let (other_sink, other_seen) = record_all();
        let views = ProjectViews::new("main", main_sink);
        assert!(views.attach("other", other_sink));

        let active = ide_core::TaskId::next();
        let finished = ide_core::TaskId::next();
        views.emit(IdeEvent::Task {
            id: active,
            title: "Importing project".into(),
            message: None,
            fraction: None,
            done: false,
            cancellable: false,
        });
        views.emit(IdeEvent::Task {
            id: finished,
            title: "Quick task".into(),
            message: None,
            fraction: None,
            done: false,
            cancellable: true,
        });
        views.emit(IdeEvent::Task {
            id: finished,
            title: "Quick task".into(),
            message: None,
            fraction: Some(1.0),
            done: true,
            cancellable: false,
        });
        views.emit(IdeEvent::LspMessageRequest {
            id: 10,
            server: "dart".into(),
            message: "Rename anyway?".into(),
            actions: vec!["Rename".into()],
        });
        views.emit(IdeEvent::Askpass {
            id: 20,
            prompt: "Subversion password:".into(),
            kind: ide_core::event::AskpassKind::Secret,
            remember: false,
        });
        views.emit(IdeEvent::IndexState { scan: None, indexing: true, files: 12, symbols: 34 });

        main_seen.lock().unwrap().clear();
        other_seen.lock().unwrap().clear();

        assert!(views.detach("main"));
        let leaving = main_seen.lock().unwrap().clone();
        assert!(
            leaving.iter().any(|e| matches!(
                e,
                IdeEvent::Task { id, title, done: true, cancellable: false, .. }
                    if *id == active && title == "Importing project"
            )),
            "leaving window must close active tasks: {leaving:?}"
        );
        assert!(
            !leaving.iter().any(|e| matches!(e, IdeEvent::Task { id, .. } if *id == finished)),
            "already-finished task must not be closed again"
        );
        assert!(leaving.iter().any(|e| matches!(e, IdeEvent::LspMessageRequestDone { id: 10 })));
        assert!(leaving.iter().any(|e| matches!(e, IdeEvent::AskpassDone { id: 20 })));
        assert!(leaving.iter().any(|e| matches!(e, IdeEvent::IndexState { indexing: false, .. })));
        assert!(other_seen.lock().unwrap().is_empty(), "remaining window keeps the project's live state");

        assert!(!views.detach("other"));
        let closing = other_seen.lock().unwrap().clone();
        assert!(closing.iter().any(|e| matches!(e, IdeEvent::Task { id, done: true, .. } if *id == active)));
        assert!(closing.iter().any(|e| matches!(e, IdeEvent::LspMessageRequestDone { id: 10 })));
        assert!(closing.iter().any(|e| matches!(e, IdeEvent::AskpassDone { id: 20 })));
        assert!(closing.iter().any(|e| matches!(e, IdeEvent::IndexState { indexing: false, .. })));
    }
}

//! The windows a project is open in. Every window that opens a folder already open in another
//! (a desktop window and a paired phone's) is a view of the same [`crate::Project`]: one set of
//! documents, index, language servers, agents and terminals, whose events reach all of them.

use ide_core::{EventSink, IdeEvent, SharedSink};
use parking_lot::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};

pub struct ProjectViews {
    /// Identifies this project incarnation where a window label would not (terminals): a window
    /// that leaves the project may open another one under the same label.
    key: String,
    windows: RwLock<Vec<(String, SharedSink)>>,
}

impl ProjectViews {
    /// A project opened by `window`, whose events go to `sink`.
    pub fn new(window: &str, sink: SharedSink) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let key = format!("{window}#{}", NEXT.fetch_add(1, Ordering::Relaxed));
        Self { key, windows: RwLock::new(vec![(window.to_owned(), sink)]) }
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    /// Adds `window` (again: its sink is replaced).
    pub fn attach(&self, window: &str, sink: SharedSink) {
        let mut windows = self.windows.write();
        windows.retain(|(w, _)| w != window);
        windows.push((window.to_owned(), sink));
    }

    /// Removes `window`; whether other windows still show the project.
    pub fn detach(&self, window: &str) -> bool {
        let mut windows = self.windows.write();
        windows.retain(|(w, _)| w != window);
        !windows.is_empty()
    }

    pub fn windows(&self) -> Vec<String> {
        self.windows.read().iter().map(|(w, _)| w.clone()).collect()
    }

    pub fn contains(&self, window: &str) -> bool {
        self.windows.read().iter().any(|(w, _)| w == window)
    }

    /// Sends `event` to every window but `window`: what that window did itself and already shows.
    pub fn emit_except(&self, window: &str, event: IdeEvent) {
        let sinks: Vec<SharedSink> =
            self.windows.read().iter().filter(|(w, _)| w != window).map(|(_, s)| s.clone()).collect();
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
        let sinks: Vec<SharedSink> = self.windows.read().iter().map(|(_, s)| s.clone()).collect();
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
        views.attach("mobile-a-main", phone);
        views.emit(event("/a"));
        views.emit_except("main", event("/b"));
        assert_eq!(*desktop_seen.lock().unwrap(), ["/a"]);
        assert_eq!(*phone_seen.lock().unwrap(), ["/a", "/b"]);
        assert!(views.detach("main"));
        assert!(!views.detach("mobile-a-main"));
        views.emit(event("/c"));
        assert_eq!(phone_seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn each_open_has_its_own_key() {
        let (sink, _) = recorder();
        assert_ne!(ProjectViews::new("main", sink.clone()).key(), ProjectViews::new("main", sink).key());
    }
}

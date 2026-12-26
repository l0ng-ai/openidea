//! The last console output of each session, kept past the session's end so that a caller without
//! the Debug tool window (an agent) can still read why a program stopped.

use ide_core::event::{DebugEvent, EventSink, SharedSink};
use ide_core::{DebugSessionId, IdeEvent};
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::sync::Arc;

/// Output kept per session; the oldest goes first.
const MAX_BYTES: usize = 256 * 1024;
/// Sessions kept, live ones included.
const MAX_SESSIONS: usize = 16;

/// What a session printed (its adapter's messages and the program's output) and how it ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionConsole {
    pub name: String,
    pub parent: Option<DebugSessionId>,
    pub output: String,
    /// Older output was dropped.
    pub truncated: bool,
    pub exit_code: Option<i32>,
    pub ended: bool,
}

impl SessionConsole {
    fn push(&mut self, output: &str) {
        self.output.push_str(output);
        // Dropped in large steps: each one moves what is kept.
        if self.output.len() > MAX_BYTES + MAX_BYTES / 4 {
            let cut = self.output.ceil_char_boundary(self.output.len() - MAX_BYTES);
            self.output.drain(..cut);
            self.truncated = true;
        }
    }
}

struct Entry {
    id: DebugSessionId,
    owner: String,
    console: SessionConsole,
}

#[derive(Clone, Default)]
pub(crate) struct Consoles(Arc<Mutex<VecDeque<Entry>>>);

impl Consoles {
    /// `sink`, recording the output of `owner`'s sessions on its way.
    pub fn recording(&self, owner: &str, sink: SharedSink) -> SharedSink {
        Arc::new(Recording { consoles: self.clone(), owner: owner.to_owned(), sink })
    }

    pub fn get(&self, owner: &str, id: DebugSessionId) -> Option<SessionConsole> {
        self.0.lock().iter().find(|e| e.id == id && e.owner == owner).map(|e| e.console.clone())
    }

    /// `owner`'s sessions, oldest first.
    pub fn list(&self, owner: &str) -> Vec<(DebugSessionId, String)> {
        self.0.lock().iter().filter(|e| e.owner == owner).map(|e| (e.id, e.console.name.clone())).collect()
    }

    fn record(&self, owner: &str, id: DebugSessionId, event: &DebugEvent) {
        if !matches!(
            event,
            DebugEvent::Started { .. } | DebugEvent::Output { .. } | DebugEvent::Exited { .. } | DebugEvent::Terminated
        ) {
            return;
        }
        let mut entries = self.0.lock();
        let at = entries.iter().position(|e| e.id == id).unwrap_or_else(|| {
            if entries.len() >= MAX_SESSIONS {
                let oldest = entries.iter().position(|e| e.console.ended).unwrap_or(0);
                entries.remove(oldest);
            }
            entries.push_back(Entry { id, owner: owner.to_owned(), console: SessionConsole::default() });
            entries.len() - 1
        });
        // An adapter-started child session (js-debug) prints for the session the user started too.
        if let DebugEvent::Output { category, output } = event
            && category != "telemetry"
        {
            let mut next = Some(id);
            while let Some(entry) = next.and_then(|id| entries.iter_mut().find(|e| e.id == id)) {
                entry.console.push(output);
                next = entry.console.parent.filter(|p| *p != entry.id);
            }
            return;
        }
        let console = &mut entries[at].console;
        match event {
            DebugEvent::Started { name, parent, .. } => {
                console.name.clone_from(name);
                console.parent = *parent;
            }
            DebugEvent::Exited { code, .. } => console.exit_code = Some(*code),
            DebugEvent::Terminated => console.ended = true,
            _ => {}
        }
    }
}

struct Recording {
    consoles: Consoles,
    owner: String,
    sink: SharedSink,
}

impl EventSink for Recording {
    fn emit(&self, event: IdeEvent) {
        if let IdeEvent::Debug { session, event } = &event {
            self.consoles.record(&self.owner, *session, event);
        }
        self.sink.emit(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(text: &str) -> DebugEvent {
        DebugEvent::Output { category: "stdout".into(), output: text.into() }
    }

    #[test]
    fn keeps_the_end_of_the_output_after_the_session_ended() {
        let consoles = Consoles::default();
        let id = DebugSessionId(1);
        consoles.record("main", id, &DebugEvent::Started { name: "App".into(), adapter: "a".into(), parent: None });
        for i in 0..40_000 {
            consoles.record("main", id, &output(&format!("línea {i}\n")));
        }
        consoles.record("main", id, &DebugEvent::Output { category: "telemetry".into(), output: "usage".into() });
        consoles.record("main", id, &DebugEvent::Exited { code: 1, signal: None });
        consoles.record("main", id, &DebugEvent::Terminated);
        let console = consoles.get("main", id).unwrap();
        assert!(console.output.ends_with("línea 39999\n") && console.output.len() <= MAX_BYTES + MAX_BYTES / 4);
        assert_eq!((console.truncated, console.exit_code, console.ended), (true, Some(1), true));
        assert_eq!(consoles.get("other", id), None, "another window's session");
    }

    #[test]
    fn a_child_sessions_output_shows_in_its_parent_too() {
        let consoles = Consoles::default();
        let (root, child) = (DebugSessionId(1), DebugSessionId(2));
        let started = |parent| DebugEvent::Started { name: "App".into(), adapter: "js-debug".into(), parent };
        consoles.record("main", root, &started(None));
        consoles.record("main", child, &started(Some(root)));
        consoles.record("main", child, &output("hello\n"));
        assert_eq!(consoles.get("main", root).unwrap().output, "hello\n");
        assert_eq!(consoles.get("main", child).unwrap().output, "hello\n");
    }

    #[test]
    fn drops_ended_sessions_before_live_ones() {
        let consoles = Consoles::default();
        consoles.record("main", DebugSessionId(0), &output("live"));
        for i in 1..=MAX_SESSIONS as u32 {
            consoles.record("main", DebugSessionId(i), &output("x"));
            consoles.record("main", DebugSessionId(i), &DebugEvent::Terminated);
        }
        assert!(consoles.get("main", DebugSessionId(0)).is_some());
        assert!(consoles.get("main", DebugSessionId(1)).is_none());
        assert_eq!(consoles.list("main").len(), MAX_SESSIONS);
    }
}

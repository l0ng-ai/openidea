//! The names of the last commands the pages called and events they were sent, for the log line of a
//! web engine crash: a page that runs out of memory can't say what it was doing. Names, sizes and
//! ages only, never arguments or content.

use parking_lot::Mutex;
use std::collections::VecDeque;
use std::fmt::Write;
use std::time::{Duration, Instant};

const KEPT: usize = 40;

static RECENT: Mutex<Trace> = Mutex::new(Trace(VecDeque::new()));

struct Call {
    name: String,
    bytes: usize,
    count: u32,
    last: Instant,
}

struct Trace(VecDeque<Call>);

impl Trace {
    fn note(&mut self, name: &str, bytes: usize, at: Instant) {
        if let Some(last) = self.0.back_mut().filter(|c| c.name == name) {
            last.count += 1;
            last.bytes = last.bytes.max(bytes);
            last.last = at;
            return;
        }
        if self.0.len() == KEPT {
            self.0.pop_front();
        }
        self.0.push_back(Call { name: name.to_owned(), bytes, count: 1, last: at });
    }

    /// Newest first: `lsp_hover x3 -0.2s, event:diagnostics 12 MB -1.4s`.
    fn describe(&self, now: Instant) -> String {
        let mut out = String::new();
        for call in self.0.iter().rev() {
            if !out.is_empty() {
                out.push_str(", ");
            }
            out.push_str(&call.name);
            if call.count > 1 {
                let _ = write!(out, " x{}", call.count);
            }
            if call.bytes >= 1024 * 1024 {
                let _ = write!(out, " {} MB", call.bytes / (1024 * 1024));
            }
            let age: Duration = now.saturating_duration_since(call.last);
            let _ = write!(out, " -{:.1}s", age.as_secs_f64());
        }
        out
    }
}

pub fn note_command(name: &str) {
    RECENT.lock().note(name, 0, Instant::now());
}

/// `json`: an `IdeEvent`, whose `type` tag comes first.
pub fn note_event(json: &str) {
    let name = event_name(json);
    RECENT.lock().note(&format!("event:{name}"), json.len(), Instant::now());
}

fn event_name(json: &str) -> &str {
    json.strip_prefix(r#"{"type":""#).and_then(|rest| rest.split('"').next()).unwrap_or("?")
}

/// What the pages were last doing, newest first.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn recent() -> String {
    RECENT.lock().describe(Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_the_latest_calls_newest_first() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut trace = Trace(VecDeque::new());
        trace.note("lsp_hover", 0, at(0));
        trace.note("event:diagnostics", 3 * 1024 * 1024, at(500));
        trace.note("fs_read_text", 0, at(1000));
        trace.note("fs_read_text", 0, at(1500));
        assert_eq!(trace.describe(at(2000)), "fs_read_text x2 -0.5s, event:diagnostics 3 MB -1.5s, lsp_hover -2.0s");
    }

    #[test]
    fn keeps_a_bounded_number_of_calls() {
        let mut trace = Trace(VecDeque::new());
        for i in 0..KEPT + 5 {
            trace.note(&format!("c{i}"), 0, Instant::now());
        }
        assert_eq!(trace.0.len(), KEPT);
        assert_eq!(trace.0.front().unwrap().name, "c5");
    }

    #[test]
    fn an_event_is_named_by_its_type_without_its_content() {
        let event = ide_core::IdeEvent::VcsChanged { root: ide_core::IpcPath::from("/secret") };
        assert_eq!(event_name(&serde_json::to_string(&event).unwrap()), "vcsChanged");
        assert_eq!(event_name("[1]"), "?");
    }
}

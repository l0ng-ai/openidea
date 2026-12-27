//! The names of the last commands the pages called and events they were sent, for the log line of a
//! web engine crash or a jump in its memory: a page that runs out of memory can't say what it was
//! doing. Names, sizes and ages only, never arguments or content.

use parking_lot::Mutex;
use std::collections::VecDeque;
use std::fmt::Write;
use std::time::{Duration, Instant};
use tauri::ipc::{InvokeResponseBody, IpcResponse};

const KEPT: usize = 40;
const MB: usize = 1024 * 1024;
/// Growth of the app's memory between two samples that is logged.
const JUMP: u64 = 512 * MB as u64;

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
            if call.bytes >= MB {
                let _ = write!(out, " {} MB", call.bytes / MB);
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

/// Data streamed to a page over a channel. Only large messages: terminal output would push out the rest.
pub fn note_channel(bytes: usize) {
    if bytes >= MB {
        RECENT.lock().note("channel", bytes, Instant::now());
    }
}

/// A command's result, noted under the command's name when it is serialized for the page.
pub struct Noted<T> {
    value: T,
    command: &'static str,
}

impl<T: IpcResponse> IpcResponse for Noted<T> {
    fn body(self) -> tauri::Result<InvokeResponseBody> {
        let body = self.value.body()?;
        let bytes = body_len(&body);
        if bytes >= MB {
            RECENT.lock().note(&format!("result:{}", self.command), bytes, Instant::now());
        }
        Ok(body)
    }
}

impl<T: specta::Type> specta::Type for Noted<T> {
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        T::definition(types)
    }
}

pub trait NoteResult {
    type Noted;
    fn noted(self, command: &'static str) -> Self::Noted;
}

impl<T> NoteResult for ide_core::IdeResult<T> {
    type Noted = ide_core::IdeResult<Noted<T>>;
    fn noted(self, command: &'static str) -> Self::Noted {
        self.map(|value| Noted { value, command })
    }
}

pub fn body_len(body: &InvokeResponseBody) -> usize {
    match body {
        InvokeResponseBody::Json(json) => json.len(),
        InvokeResponseBody::Raw(bytes) => bytes.len(),
    }
}

/// Logs what the pages were doing when the app's memory (its own and the web engine's) grew a lot
/// since the last sample.
pub fn note_memory(bytes: u64) {
    static LAST: Mutex<Option<u64>> = Mutex::new(None);
    let last = LAST.lock().replace(bytes);
    if let Some(before) = last.filter(|&before| jumped(before, bytes)) {
        let mb = |bytes: u64| bytes / MB as u64;
        tracing::warn!(before_mb = mb(before), after_mb = mb(bytes), recent_ipc = %recent(), "memory use jumped");
    }
}

fn jumped(before: u64, after: u64) -> bool {
    after.saturating_sub(before) >= JUMP
}

fn event_name(json: &str) -> &str {
    json.strip_prefix(r#"{"type":""#).and_then(|rest| rest.split('"').next()).unwrap_or("?")
}

/// What the pages were last doing, newest first.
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
    fn a_large_result_is_noted_with_its_command() {
        let send = |bytes: usize, command| {
            let result: ide_core::IdeResult<String> = Ok("x".repeat(bytes));
            result.noted(command).unwrap().body().unwrap()
        };
        assert_eq!(body_len(&send(3 * MB, "test_large_result")), 3 * MB + 2);
        send(10, "test_small_result");
        assert!(recent().contains("result:test_large_result 3 MB"));
        assert!(!recent().contains("test_small_result"));
    }

    #[test]
    fn only_a_large_growth_is_a_jump() {
        assert!(jumped(300 * MB as u64, 2240 * MB as u64));
        assert!(!jumped(300 * MB as u64, 700 * MB as u64));
        assert!(!jumped(2240 * MB as u64, 300 * MB as u64));
    }

    #[test]
    fn an_event_is_named_by_its_type_without_its_content() {
        let event = ide_core::IdeEvent::VcsChanged { root: ide_core::IpcPath::from("/secret") };
        assert_eq!(event_name(&serde_json::to_string(&event).unwrap()), "vcsChanged");
        assert_eq!(event_name("[1]"), "?");
    }
}

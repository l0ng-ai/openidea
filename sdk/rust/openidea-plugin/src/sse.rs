//! Server-sent events (`text/event-stream`) read from a
//! [`ResponseStream`](crate::host::ResponseStream) as they arrive (API 1.19):
//! a model's streamed reply, a build's progress.
//!
//! ```no_run
//! # use openidea_plugin::{host, HttpRequest};
//! # fn run(request: &HttpRequest) -> Result<(), openidea_plugin::Error> {
//! let mut events = host::fetch_stream(request)?.events();
//! while let Some(event) = events.next(10_000)? {
//!     if event.data == "[DONE]" {
//!         break;
//!     }
//!     // Use event.data …
//! }
//! # Ok(())
//! # }
//! ```

use crate::Error;
use crate::host::ResponseStream;
use std::collections::VecDeque;

/// Bytes asked for per read.
const READ_SIZE: u32 = 64 << 10;

/// One dispatched event.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Event {
    /// The `event:` field; `message` when the server sent none.
    pub event: String,
    /// The `data:` lines joined with `\n`.
    pub data: String,
    /// The last `id:` the stream sent, if any (it carries over to later events).
    pub id: Option<String>,
    /// The `retry:` field of this event, in milliseconds.
    pub retry: Option<u32>,
}

/// An incremental `text/event-stream` parser, for bytes from any source.
#[derive(Debug, Default)]
pub struct Parser {
    line: Vec<u8>,
    /// The previous line ended with `\r`: a `\n` right after it is part of that end.
    after_cr: bool,
    started: bool,
    event: String,
    data: String,
    has_data: bool,
    id: Option<String>,
    retry: Option<u32>,
}

impl Parser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds the next bytes; returns the events they complete.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Event> {
        let mut out = Vec::new();
        for &b in bytes {
            if self.after_cr {
                self.after_cr = false;
                if b == b'\n' {
                    continue;
                }
            }
            match b {
                b'\n' | b'\r' => {
                    self.after_cr = b == b'\r';
                    let line = std::mem::take(&mut self.line);
                    if let Some(event) = self.line_done(&line) {
                        out.push(event);
                    }
                }
                _ => self.line.push(b),
            }
        }
        out
    }

    fn line_done(&mut self, line: &[u8]) -> Option<Event> {
        let mut line = String::from_utf8_lossy(line).into_owned();
        if !self.started {
            self.started = true;
            if let Some(rest) = line.strip_prefix('\u{feff}') {
                line = rest.to_owned();
            }
        }
        if line.is_empty() {
            return self.dispatch();
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line.as_str(), ""),
        };
        match field {
            "event" => self.event = value.to_owned(),
            "data" => {
                if self.has_data {
                    self.data.push('\n');
                }
                self.data.push_str(value);
                self.has_data = true;
            }
            "id" if !value.contains('\0') => self.id = Some(value.to_owned()),
            "retry" => {
                if let Ok(ms) = value.parse() {
                    self.retry = Some(ms);
                }
            }
            _ => {}
        }
        None
    }

    fn dispatch(&mut self) -> Option<Event> {
        let event = std::mem::take(&mut self.event);
        let retry = self.retry.take();
        if !std::mem::take(&mut self.has_data) {
            return None;
        }
        Some(Event {
            event: if event.is_empty() { "message".into() } else { event },
            data: std::mem::take(&mut self.data),
            id: self.id.clone(),
            retry,
        })
    }
}

/// The events of a [`ResponseStream`], from [`ResponseStream::events`].
pub struct EventStream {
    stream: ResponseStream,
    parser: Parser,
    queued: VecDeque<Event>,
    done: bool,
}

impl EventStream {
    pub(crate) fn new(stream: ResponseStream) -> Self {
        Self { stream, parser: Parser::new(), queued: VecDeque::new(), done: false }
    }

    /// The underlying response, for its status and headers.
    pub fn response(&self) -> &ResponseStream {
        &self.stream
    }

    /// The next event. Waits up to `timeout_ms` for each read of more bytes;
    /// `None` when a read brought nothing in that time or the body ended
    /// ([`EventStream::is_done`] tells which). An event left unfinished at the
    /// end of the body is dropped, as browsers do.
    pub fn next(&mut self, timeout_ms: u32) -> Result<Option<Event>, Error> {
        loop {
            if let Some(event) = self.queued.pop_front() {
                return Ok(Some(event));
            }
            if self.done {
                return Ok(None);
            }
            let chunk = self.stream.read(READ_SIZE, timeout_ms)?;
            self.done = chunk.done;
            self.queued.extend(self.parser.push(&chunk.bytes));
            if chunk.bytes.is_empty() && !chunk.done {
                return Ok(self.queued.pop_front());
            }
        }
    }

    /// The body has ended and every event was returned.
    pub fn is_done(&self) -> bool {
        self.done && self.queued.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data(events: &[Event]) -> Vec<&str> {
        events.iter().map(|e| e.data.as_str()).collect()
    }

    #[test]
    fn events_split_across_pushes_and_line_endings() {
        let mut p = Parser::new();
        assert!(p.push(b"\xef\xbb\xbfdata: a\r").is_empty());
        // The `\n` after a `\r` ending a push belongs to that line end.
        let events = p.push(b"\ndata:b\r\n\r\nevent: delta\nid: 7\ndata: {\"x\":1}\n\n: comment\n\n");
        assert_eq!(data(&events), ["a\nb", "{\"x\":1}"]);
        assert_eq!(events[0].event, "message");
        assert_eq!((events[1].event.as_str(), events[1].id.as_deref()), ("delta", Some("7")));
        let events = p.push(b"data: next\rretry: 5\r\r");
        assert_eq!(data(&events), ["next"]);
        // The id carries over; retry belongs to its event.
        assert_eq!((events[0].id.as_deref(), events[0].retry), (Some("7"), Some(5)));
    }

    #[test]
    fn events_without_data_and_unknown_fields_are_not_dispatched() {
        let mut p = Parser::new();
        assert!(p.push(b"event: ping\n\nfoo: bar\n\n").is_empty());
        let events = p.push(b"data\n\ndata: \xe4\xbd\xa0\xe5");
        assert_eq!(data(&events), [""]);
        // A character split between pushes stays whole.
        assert_eq!(data(&p.push(b"\xa5\xbd\n\n")), ["你好"]);
    }
}

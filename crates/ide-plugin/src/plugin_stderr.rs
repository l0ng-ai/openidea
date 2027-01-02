//! Bounded WASI stderr for a plugin instance: writes never fill a lifetime
//! pipe, each call drains and clears the log buffer, and the last diagnostic
//! lines stay available for a trap message.

use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::io::{self, AsyncWrite};
use wasmtime_wasi::async_trait;
use wasmtime_wasi::cli::{IsTerminal, StdoutStream};
use wasmtime_wasi::p2::{OutputStream, Pollable, StreamError};

/// Bytes of one call's stderr kept for the IDE log.
pub(crate) const LOG_CAP: usize = 256 << 10;
/// Permit returned by `check_write`; matches a typical WASI write budget.
const WRITE_PERMIT: usize = 64 << 10;
const TAIL_LINES: usize = 16;
/// Incomplete last line kept while a call is running.
const PENDING_CAP: usize = 8 << 10;

/// What [`PluginStderr::drain`] took from the current call.
pub(crate) struct DrainedStderr {
    pub log: String,
    pub tail: Vec<String>,
}

#[derive(Clone, Default)]
pub(crate) struct PluginStderr {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Default)]
struct Inner {
    log: Vec<u8>,
    pending: Vec<u8>,
    tail: VecDeque<String>,
}

impl PluginStderr {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Bytes still held after the last drain (the per-call log buffer).
    #[cfg(test)]
    pub(crate) fn retained_len(&self) -> usize {
        let inner = self.inner.lock();
        inner.log.len() + inner.pending.len()
    }

    /// Diagnostic tail kept for a trap, even when the log buffer is capped.
    #[cfg(test)]
    pub(crate) fn tail_len(&self) -> usize {
        self.inner.lock().tail.len()
    }

    pub(crate) fn drain(&self) -> DrainedStderr {
        let mut inner = self.inner.lock();
        inner.flush_pending();
        let log = String::from_utf8_lossy(&inner.log).into_owned();
        let tail = inner.tail.iter().cloned().collect();
        inner.log.clear();
        inner.pending.clear();
        inner.tail.clear();
        DrainedStderr { log, tail }
    }

    fn push(&self, bytes: &[u8]) {
        self.inner.lock().push(bytes);
    }
}

fn clip_line(mut line: String) -> String {
    const MAX: usize = 1024;
    if line.len() > MAX {
        let mut end = MAX;
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        line.truncate(end);
    }
    line
}

impl Inner {
    fn push(&mut self, bytes: &[u8]) {
        if self.log.len() < LOG_CAP {
            let take = (LOG_CAP - self.log.len()).min(bytes.len());
            self.log.extend_from_slice(&bytes[..take]);
        }
        self.pending.extend_from_slice(bytes);
        while let Some(pos) = self.pending.iter().position(|&b| b == b'\n') {
            let line = String::from_utf8_lossy(&self.pending[..pos]).into_owned();
            self.pending.drain(..=pos);
            self.push_line(line);
        }
        if self.pending.len() > PENDING_CAP {
            let drop = self.pending.len() - PENDING_CAP;
            self.pending.drain(..drop);
        }
    }

    fn flush_pending(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let line = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        self.push_line(line);
    }

    fn push_line(&mut self, line: String) {
        if line.trim().is_empty() || line.starts_with("note:") {
            return;
        }
        if self.tail.len() == TAIL_LINES {
            self.tail.pop_front();
        }
        self.tail.push_back(clip_line(line));
    }
}

impl IsTerminal for PluginStderr {
    fn is_terminal(&self) -> bool {
        false
    }
}

impl StdoutStream for PluginStderr {
    fn p2_stream(&self) -> Box<dyn OutputStream> {
        Box::new(self.clone())
    }

    fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
        Box::new(self.clone())
    }
}

#[async_trait]
impl Pollable for PluginStderr {
    async fn ready(&mut self) {}
}

#[async_trait]
impl OutputStream for PluginStderr {
    fn write(&mut self, bytes: Bytes) -> Result<(), StreamError> {
        self.push(bytes.as_ref());
        Ok(())
    }

    fn flush(&mut self) -> Result<(), StreamError> {
        Ok(())
    }

    fn check_write(&mut self) -> Result<usize, StreamError> {
        Ok(WRITE_PERMIT)
    }
}

impl AsyncWrite for PluginStderr {
    fn poll_write(self: Pin<&mut Self>, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        self.push(buf);
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_past_the_old_pipe_capacity_succeed_and_drain_clears() {
        let stderr = PluginStderr::new();
        let mut stream = stderr.clone();
        let chunk = Bytes::from(vec![b'x'; 8 << 10]);
        for _ in 0..40 {
            stream.write(chunk.clone()).unwrap();
        }
        stream.write(Bytes::from_static(b"\nlast line\n")).unwrap();
        assert!(stderr.retained_len() <= LOG_CAP);
        assert!(stderr.retained_len() > 0);
        assert!(stderr.tail_len() <= TAIL_LINES);
        let drained = stderr.drain();
        assert_eq!(stderr.retained_len(), 0);
        assert_eq!(stderr.tail_len(), 0);
        assert_eq!(drained.log.len(), LOG_CAP);
        assert_eq!(drained.tail.last().map(String::as_str), Some("last line"));
        stream.write(Bytes::from_static(b"again\n")).unwrap();
        let again = stderr.drain();
        assert_eq!(again.log, "again\n");
        assert_eq!(again.tail, vec!["again".to_string()]);
    }
}

//! Plugin-owned HTTP response bodies read as they arrive (`net.fetch-stream`),
//! closed on resource drop and plugin shutdown.
use super::api::net_runtime;
use super::http_secrets::ResponseSecrets;
use ide_core::CancellationToken;
use ide_plugin::HostError;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Most response streams one plugin keeps open at once.
const MAX_STREAMS: usize = 8;

struct Body {
    response: reqwest::Response,
    echoes: Option<Arc<ResponseSecrets>>,
    /// Raw bytes held back in case the next chunk completes a secret match.
    unverified: Vec<u8>,
    prefixes: Vec<usize>,
    /// Redacted bytes the plugin hasn't read yet.
    pending: Vec<u8>,
    done: bool,
}

struct Stream {
    body: tokio::sync::Mutex<Body>,
    closed: CancellationToken,
}

#[derive(Default)]
pub(super) struct HttpStreams {
    next: AtomicU64,
    entries: Mutex<HashMap<(String, u64), Arc<Stream>>>,
}

impl HttpStreams {
    /// Fails when `plugin` already has the most streams open.
    pub fn check(&self, plugin: &str) -> Result<(), HostError> {
        if self.entries.lock().keys().filter(|(p, _)| p == plugin).count() >= MAX_STREAMS {
            Err(HostError::Invalid("at most eight response streams per plugin".into()))
        } else {
            Ok(())
        }
    }

    pub fn insert(
        &self,
        plugin: &str,
        response: reqwest::Response,
        echoes: Option<Arc<ResponseSecrets>>,
    ) -> Result<u64, HostError> {
        let mut entries = self.entries.lock();
        if entries.keys().filter(|(p, _)| p == plugin).count() >= MAX_STREAMS {
            return Err(HostError::Invalid("at most eight response streams per plugin".into()));
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let body =
            Body { response, echoes, unverified: Vec::new(), prefixes: Vec::new(), pending: Vec::new(), done: false };
        entries.insert(
            (plugin.into(), id),
            Arc::new(Stream { body: tokio::sync::Mutex::new(body), closed: CancellationToken::new() }),
        );
        Ok(id)
    }

    pub fn read(
        &self,
        plugin: &str,
        id: u64,
        max: usize,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(Vec<u8>, bool), HostError> {
        let entry = self
            .entries
            .lock()
            .get(&(plugin.into(), id))
            .cloned()
            .ok_or_else(|| HostError::NotFound("response stream".into()))?;
        net_runtime().block_on(async {
            let read = async {
                let body = &mut *entry.body.lock().await;
                while body.pending.is_empty() && !body.done {
                    let hold = match body.response.chunk().await {
                        Ok(Some(chunk)) => {
                            if let Some(echoes) = &body.echoes {
                                body.unverified.extend_from_slice(&chunk);
                                echoes.advance_prefixes(&mut body.prefixes, &chunk)
                            } else {
                                body.pending = chunk.to_vec();
                                0
                            }
                        }
                        Ok(None) => {
                            body.done = true;
                            0
                        }
                        Err(error) => {
                            body.done = true;
                            body.unverified.clear();
                            return Err(HostError::Failed(if body.echoes.is_some() {
                                "HTTP response stream for a request using secrets failed".into()
                            } else {
                                ide_http::client::describe(&error)
                            }));
                        }
                    };
                    if let Some(echoes) = &body.echoes {
                        match echoes.redact_prefix(&body.unverified, hold, &mut body.pending) {
                            Ok(consumed) => {
                                body.unverified.drain(..consumed);
                                echoes.retain_prefixes(&mut body.prefixes, body.unverified.len());
                            }
                            Err(error) => {
                                body.pending.clear();
                                body.unverified.clear();
                                body.done = true;
                                return Err(error);
                            }
                        }
                    }
                }
                let count = body.pending.len().min(max);
                let bytes: Vec<u8> = body.pending.drain(..count).collect();
                Ok((bytes, body.done && body.pending.is_empty()))
            };
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err(HostError::Cancelled),
                () = entry.closed.cancelled() => Err(HostError::Cancelled),
                r = read => r,
                () = tokio::time::sleep(timeout) => Ok((Vec::new(), false)),
            }
        })
    }

    pub fn close(&self, plugin: &str, id: u64) {
        if let Some(entry) = self.entries.lock().remove(&(plugin.into(), id)) {
            entry.closed.cancel();
        }
    }

    pub fn clear(&self, plugin: &str) {
        self.entries.lock().retain(|(p, _), entry| {
            if p != plugin {
                return true;
            }
            entry.closed.cancel();
            false
        });
    }
}

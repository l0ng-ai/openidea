//! Pull diagnostics (`textDocument/diagnostic`). Servers that provide them may stop pushing
//! their own analysis to a client that can pull (rust-analyzer pushes only `cargo check`
//! then): the editor pulls an open file's diagnostics when it opens, after edits and saves,
//! and when the server asks for a refresh. Pulled diagnostics are kept apart from pushed ones
//! and shown together.

use crate::server::{Running, Server};
use crate::{LspManager, virtual_doc};
use ide_core::{CancellationToken, DocId, IdeEvent};
use ide_jsonrpc::RpcError;
use lsp_types as lsp;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// How long typing must pause before a changed file is pulled again.
pub(crate) const AFTER_EDIT: Duration = Duration::from_millis(300);
const TIMEOUT: Duration = Duration::from_secs(30);
/// First compilation of a large C# solution in Roslyn (e.g. a multi-project Unity workspace)
/// can exceed 30 s; aborting the pull early cancels Roslyn's compilation before it can cache.
const ROSLYN_TIMEOUT: Duration = Duration::from_secs(300);
/// Retries of a pull the server cancelled (`ServerCancelled`, e.g. while indexing).
const RETRIES: u32 = 20;

struct PullTarget {
    server: Arc<Server>,
    run: Running,
    path: PathBuf,
    uri: lsp::Uri,
}

fn provides_pull(run: &Running) -> bool {
    let caps = run.caps.read();
    caps.restriction.diagnostics() && caps.has("diagnosticProvider")
}

fn inter_file(run: &Running) -> bool {
    run.caps.read().raw.pointer("/diagnosticProvider/interFileDependencies").and_then(Value::as_bool) == Some(true)
}

impl LspManager {
    /// Pulls `doc`'s diagnostics from its servers that provide them (`only`: from that one)
    /// after `delay`; a later pull of the same file supersedes it.
    pub(crate) fn schedule_pull(&self, doc: DocId, only: Option<&Server>, delay: Duration) {
        let targets: Vec<PullTarget> = {
            let docs = self.docs.lock();
            let Some(d) = docs.get(&doc) else { return };
            // Decompiled C# is a source view, not compilable project code (e.g. Unity's older language version).
            if virtual_doc::is_csharp_decompiled(d.uri.as_str()) {
                return;
            }
            d.servers
                .iter()
                .filter(|a| only.is_none_or(|s| s.id == a.server.id))
                .filter_map(|a| {
                    let run = a.server.running()?;
                    (a.opened_gen == Some(run.generation)
                        && provides_pull(&run)
                        && !a.server.roslyn_loading_workspace(&run))
                    .then(|| PullTarget { server: a.server.clone(), run, path: d.path.clone(), uri: d.uri.clone() })
                })
                .collect()
        };
        for t in targets {
            if t.server.suppresses_diagnostics(&t.path) {
                continue;
            }
            let (pull, cancel) = t.server.next_pull(&t.path);
            let me = self.me.clone();
            self.runtime.spawn(async move {
                if !delay.is_zero() {
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
                if let Some(me) = me.upgrade() {
                    me.pull(t, pull, cancel).await;
                }
            });
        }
    }

    /// Pulls every open file of `server` again (`workspace/diagnostic/refresh`).
    pub(crate) fn refresh_pulled_diagnostics(&self, server: &Server) {
        let docs: Vec<DocId> = self
            .docs
            .lock()
            .iter()
            .filter(|(_, d)| d.servers.iter().any(|a| a.server.id == server.id))
            .map(|(id, _)| *id)
            .collect();
        for doc in docs {
            self.schedule_pull(doc, Some(server), Duration::ZERO);
        }
    }

    /// After `doc` was saved: servers whose diagnostics depend on other files pull those
    /// open files too.
    pub(crate) fn pull_dependents(&self, doc: DocId) {
        for server in self.inter_file_servers(doc) {
            // Covers the edits before the save: the typing pause need not pull them again.
            server.dependents_pull.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.pull_others(doc, &server, false);
        }
    }

    /// After `doc` was edited: the same once typing pauses. One timer per server, so a burst
    /// of edits pulls each other open file once; a file still waiting for an answer is pulled
    /// again after it rather than superseding it (a slow server would never get to answer).
    pub(crate) fn pull_dependents_after_edit(&self, doc: DocId) {
        use std::sync::atomic::Ordering::Relaxed;
        for server in self.inter_file_servers(doc) {
            let edit = server.dependents_pull.fetch_add(1, Relaxed) + 1;
            let me = self.me.clone();
            self.runtime.spawn(async move {
                tokio::time::sleep(AFTER_EDIT).await;
                if server.dependents_pull.load(Relaxed) == edit
                    && let Some(me) = me.upgrade()
                {
                    me.pull_others(doc, &server, true);
                }
            });
        }
    }

    fn inter_file_servers(&self, doc: DocId) -> Vec<Arc<Server>> {
        let docs = self.docs.lock();
        let Some(d) = docs.get(&doc) else { return Vec::new() };
        d.servers
            .iter()
            .filter(|a| a.server.running().is_some_and(|run| provides_pull(&run) && inter_file(&run)))
            .map(|a| a.server.clone())
            .collect()
    }

    /// Pulls the open files of `server` other than `doc`; `after_answers`: a file waiting for
    /// the answer to a pull is pulled once that answer arrives.
    fn pull_others(&self, doc: DocId, server: &Server, after_answers: bool) {
        let others: Vec<(DocId, PathBuf)> = self
            .docs
            .lock()
            .iter()
            .filter(|(id, o)| **id != doc && o.servers.iter().any(|a| a.server.id == server.id))
            .map(|(id, o)| (*id, o.path.clone()))
            .collect();
        for (other, path) in others {
            if after_answers {
                let pulling = server.pulling.lock();
                if pulling.contains_key(&path) {
                    server.pull_after.lock().insert(path, other);
                    continue;
                }
            }
            self.schedule_pull(other, Some(server), Duration::ZERO);
        }
    }

    /// Drops what was pulled for a closed file and shows what remains.
    pub(crate) fn forget_pulled(&self, server: &Server, path: &std::path::Path, run: Option<&Running>) {
        if let Some(shown) = server.clear_pulled(path) {
            let enc = run.map(|r| r.caps.read().encoding).unwrap_or_default();
            self.emit_diagnostics(server, path.to_owned(), shown, enc);
        }
    }

    async fn pull(&self, t: PullTarget, pull: u64, cancel: CancellationToken) {
        let (server, path) = (t.server.clone(), t.path.clone());
        self.pull_and_show(t, pull, cancel).await;
        let again = {
            let mut pulling = server.pulling.lock();
            if pulling.get(&path) == Some(&pull) {
                pulling.remove(&path);
                server.pull_after.lock().remove(&path)
            } else {
                None
            }
        };
        // A newer pull, still to be sent, comes after the edit that asked for this one.
        if let Some(doc) = again
            && server.is_latest_pull(&path, pull)
        {
            self.schedule_pull(doc, Some(&server), Duration::ZERO);
        }
    }

    async fn pull_and_show(&self, t: PullTarget, pull: u64, cancel: CancellationToken) {
        let mut attempt = 0;
        loop {
            if cancel.is_cancelled() || !t.server.is_latest_pull(&t.path, pull) {
                return;
            }
            let mut params = json!({ "textDocument": { "uri": t.uri } });
            if let Some(id) = t.server.pulled_result_id(&t.path) {
                params["previousResultId"] = json!(id);
            }
            if let Some(identifier) = t.run.caps.read().raw.pointer("/diagnosticProvider/identifier") {
                params["identifier"] = identifier.clone();
            }
            // Ids only grow: an older pull reaching this point late does not hide a newer one.
            t.server.pulling.lock().entry(t.path.clone()).and_modify(|p| *p = (*p).max(pull)).or_insert(pull);
            let timeout = if t.server.name == crate::roslyn::NAME { ROSLYN_TIMEOUT } else { TIMEOUT };
            let request = t.run.peer.request::<Value, Value>("textDocument/diagnostic", params, Some(cancel.clone()));
            let report = match tokio::time::timeout(timeout, request).await {
                Ok(Ok(report)) => report,
                // Superseded by a newer pull or closed file: stop without retrying.
                Ok(Err(RpcError::Cancelled)) if cancel.is_cancelled() => return,
                // The server cancelled it (`ServerCancelled` while busy, which asks to be asked again).
                Ok(Err(RpcError::Cancelled)) if attempt < RETRIES => {
                    attempt += 1;
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_millis(250 * u64::from(attempt.min(8)))) => {}
                    }
                    continue;
                }
                // The server's text moved on while the request was in flight
                // (`ContentModified`, e.g. rust-analyzer mid-analysis after an edit): ask again
                // like a cancel, else an edit that interrupted the pull leaves the file stale
                // until the next edit or save.
                Ok(Err(RpcError::Server { code: ide_jsonrpc::codes::CONTENT_MODIFIED, .. }))
                    if !cancel.is_cancelled() && attempt < RETRIES =>
                {
                    attempt += 1;
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_millis(250 * u64::from(attempt.min(8)))) => {}
                    }
                    continue;
                }
                Ok(Err(e)) => {
                    tracing::debug!("{}: textDocument/diagnostic: {e}", t.server.name);
                    return;
                }
                Err(_) => {
                    tracing::debug!("{}: textDocument/diagnostic timed out", t.server.name);
                    return;
                }
            };
            // A newer pull, a closed file or a restarted server makes this report stale.
            if !t.server.is_latest_pull(&t.path, pull)
                || t.server.running().is_none_or(|r| r.generation != t.run.generation)
                || !self.docs.lock().values().any(|d| d.path == t.path)
            {
                return;
            }
            let result_id = report.get("resultId").and_then(Value::as_str).map(str::to_owned);
            let items = match report.get("kind").and_then(Value::as_str) {
                Some("unchanged") => None,
                _ => {
                    let mut items = crate::handler::lenient_diagnostics(
                        &t.server.name,
                        report.get("items").cloned().unwrap_or(json!([])),
                    );
                    self.drop_blade_markup_checks(&t.server.name, &t.path, &mut items);
                    Some(items)
                }
            };
            let shown = t.server.set_pulled(t.path.clone(), result_id, items);
            let enc = t.run.caps.read().encoding;
            self.emit_diagnostics(&t.server, t.path, shown, enc);
            return;
        }
    }

    /// Shows `items` as `server`'s diagnostics for `path`.
    pub(crate) fn emit_diagnostics(
        &self,
        server: &Server,
        path: PathBuf,
        items: Vec<lsp::Diagnostic>,
        enc: crate::text::Encoding,
    ) {
        if let Some(event) = self.diagnostics_event(server, path, items, enc) {
            server.emit(&self.sink, event);
        }
    }

    /// The UI event for `items`, or `None` when they belong to no host file.
    pub(crate) fn diagnostics_event(
        &self,
        server: &Server,
        path: PathBuf,
        items: Vec<lsp::Diagnostic>,
        enc: crate::text::Encoding,
    ) -> Option<IdeEvent> {
        self.injected_diagnostics(server, &path, enc, items).map(|(path, items)| IdeEvent::Diagnostics {
            path: path.into(),
            source: server.name.clone(),
            items,
        })
    }
}

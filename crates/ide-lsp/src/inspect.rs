//! Batch diagnostics for Inspect Code: every file of a scope is opened (through
//! the host, so the document layer stays authoritative), its diagnostics are
//! collected and the file is closed again.
//!
//! Servers that advertise `diagnosticProvider` are asked directly
//! (`textDocument/diagnostic`). The others are waited on: the first
//! `publishDiagnostics` for the file after it was opened, then a short quiet
//! period so follow-up publishes (syntax first, semantics later) are caught.

use crate::caps::SyncKind;
use crate::convert;
use crate::server::Server;
use crate::text::DocText;
use crate::{LspManager, Outcome, Target, scope};
use futures::StreamExt;
use ide_core::error::ErrorKind;
use ide_core::real_path::resolve_real;
use ide_core::{CancellationToken, Diagnostic, DocId, IdeError, IdeResult, LanguageId};
use lsp_types as lsp;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long Inspect Code waits for a server that is still starting (jdtls,
/// rust-analyzer on a large workspace).
const INSPECT_START_WAIT: Duration = Duration::from_secs(60);
/// Quiet period after a publish before a checked file counts as done (follow-up publishes:
/// syntax first, semantics later).
const CHECK_SETTLE: Duration = Duration::from_millis(500);
/// ECJ's `PublicClassMustMatchFileName` problem id (`IProblem.TypeRelated + 325`).
const ECJ_PUBLIC_CLASS_MUST_MATCH_FILE_NAME: &str = "16777541";

/// True when `d` only exists because a snapshot's generated name is not its public type's:
/// ECJ requires `Foo.java` for `public class Foo`, and a snapshot named
/// `.openidea-diagnostics-<pid>-<serial>-Foo.java` fails that check while the file it stands
/// in for passes it. A mismatch whose type is not the real file's stem (`Foo.java` holding
/// `public class Bar`) is genuine and kept. The type is the name the finding underlines in
/// `doc` (the message is translated when jdtls runs in another locale), else the message's.
fn snapshot_file_name_artifact(path: &Path, language: &LanguageId, doc: &DocText, d: &Diagnostic) -> bool {
    if language.as_str() != "java" || d.code.as_deref() != Some(ECJ_PUBLIC_CLASS_MUST_MATCH_FILE_NAME) {
        return false;
    }
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { return false };
    let (from, to) = (doc.byte_offset(d.range.start), doc.byte_offset(d.range.end));
    let underlined = doc.as_str().get(from..to).filter(|t| !t.is_empty());
    let named = underlined.or_else(|| {
        d.message.strip_prefix("The public type ").and_then(|m| m.strip_suffix(" must be defined in its own file"))
    });
    named == Some(stem)
}

/// The class java-analyzer reports as declared more than once, in the languages it speaks.
fn duplicate_class(d: &lsp::Diagnostic) -> Option<&str> {
    let code = matches!(&d.code, Some(lsp::NumberOrString::String(code)) if code == "duplicate-class");
    ["duplicate class: ", "重复的类：", "重複的類別："].iter().find_map(|p| d.message.strip_prefix(p)).filter(|_| code)
}

#[derive(Clone, Copy, Debug)]
pub struct InspectOptions {
    /// Files inspected at the same time.
    pub concurrency: usize,
    /// Longest wait for a file's diagnostics once its servers are ready.
    pub timeout: Duration,
    /// Quiet period after a publish before the file counts as done.
    pub settle: Duration,
}

impl Default for InspectOptions {
    fn default() -> Self {
        Self { concurrency: 4, timeout: Duration::from_secs(8), settle: Duration::from_millis(400) }
    }
}

/// Opens and closes documents for [`LspManager::inspect_files`]. `open` must
/// go through the document layer (whose observer calls `did_open`), taking
/// another reference when the file is already open.
pub trait InspectHost: Send + Sync + 'static {
    /// Returns the document and whether it was open before.
    fn open(&self, path: &Path) -> IdeResult<(DocId, bool)>;
    fn close(&self, doc: DocId);
}

/// One language server's part in a [`DocumentCheck`].
#[derive(Clone, Debug)]
pub struct CheckedServer {
    pub name: String,
    /// Its state when the check ended: not `Ready`/`Busy` means it could not check.
    pub status: ide_core::event::ServerStatus,
    /// Why it isn't running (not installed, misconfigured, crashed), as the status bar says.
    pub message: Option<String>,
    /// Its diagnostics are in the result.
    pub checked: bool,
    /// It was still analysing (or had not published for this change) when the wait ended.
    pub incomplete: bool,
    /// Asking it failed.
    pub error: Option<String>,
}

/// Fresh diagnostics of a document, with every language server that serves it.
#[derive(Clone, Debug, Default)]
pub struct DocumentCheck {
    pub diagnostics: Vec<Diagnostic>,
    pub servers: Vec<CheckedServer>,
}

/// What became of one file.
#[derive(Clone, Debug)]
pub enum FileInspection {
    Inspected(Vec<Diagnostic>),
    /// No language server serves the file (none configured, missing, or never ready).
    NoServer,
    Failed(String),
}

impl LspManager {
    /// Whether an installed language server that can run here is configured
    /// for `path` (by file name). Missing servers are not started, so a batch
    /// run doesn't prompt to install every language it meets.
    pub fn serves_path(&self, path: &Path) -> bool {
        let path = &*self.in_project_spelling(path);
        let lang = self.languages.detect(path, None);
        let arduino = if lang.as_str() == "arduino" {
            Some(self.servers_for(&lang, path))
        } else {
            self.arduino_servers(&lang, path)
        };
        if let Some(servers) = arduino {
            return servers.iter().any(|server| {
                let cfg = self.configured(server);
                cfg.launch_error.is_none() && self.launcher.available(&cfg, &server.root)
            });
        }
        self.language_servers(&lang).iter().any(|ls| {
            if !self.in_scope(ls, path) {
                return false;
            }
            let mut cfg = ls.clone();
            if let Some(hook) = self.config_hook.read().clone() {
                hook(&mut cfg, &self.project_root);
            }
            cfg.launch_error.is_none() && self.launcher.available(&cfg, &self.project_root)
        })
    }

    /// Inspects `files` with up to `opts.concurrency` in flight, reporting each
    /// through `on_file` as it completes. Stops early when cancelled.
    pub async fn inspect_files(
        &self,
        host: Arc<dyn InspectHost>,
        files: Vec<PathBuf>,
        opts: InspectOptions,
        cancel: CancellationToken,
        on_file: &(dyn Fn(PathBuf, FileInspection) + Send + Sync),
    ) {
        let tasks = files.into_iter().map(|path| {
            let host = host.clone();
            let cancel = cancel.clone();
            async move {
                if cancel.is_cancelled() {
                    return None;
                }
                let outcome = self.inspect_one(host, &path, opts, &cancel).await;
                (!cancel.is_cancelled()).then_some((path, outcome))
            }
        });
        let mut stream = futures::stream::iter(tasks).buffer_unordered(opts.concurrency.max(1));
        while let Some(done) = stream.next().await {
            if let Some((path, outcome)) = done {
                on_file(path, outcome);
            }
        }
    }

    async fn inspect_one(
        &self,
        host: Arc<dyn InspectHost>,
        path: &Path,
        opts: InspectOptions,
        cancel: &CancellationToken,
    ) -> FileInspection {
        let since = Instant::now();
        let opened = {
            let host = host.clone();
            let path = path.to_owned();
            tokio::task::spawn_blocking(move || host.open(&path)).await
        };
        let (doc, was_open) = match opened {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => return FileInspection::Failed(e.message),
            Err(e) => return FileInspection::Failed(e.to_string()),
        };
        // Diagnostics of a document that was already open are current.
        let result = self.document_diagnostics(doc, (!was_open).then_some(since), opts, cancel).await;
        tokio::task::spawn_blocking(move || host.close(doc)).await.ok();
        match result {
            Ok(Some(items)) => FileInspection::Inspected(items),
            Ok(None) => FileInspection::NoServer,
            Err(e) => FileInspection::Failed(e.message),
        }
    }

    /// Diagnostics of the open document `doc` from all its servers; `None`
    /// when no server for it became ready. With `since`, push-only servers
    /// must publish after that instant (the document was just opened).
    pub async fn document_diagnostics(
        &self,
        doc: DocId,
        since: Option<Instant>,
        opts: InspectOptions,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Vec<Diagnostic>>> {
        let snap = self.snapshot(doc)?;
        let ready = tokio::select! {
            r = futures::future::join_all(snap.servers.iter().map(|s| s.wait_ready(INSPECT_START_WAIT))) => r,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        let targets: Vec<Target> = snap
            .servers
            .iter()
            .zip(ready)
            .filter_map(|(s, run)| Some(Target::new(s.clone(), run?)))
            .filter(|t| t.caps().restriction.diagnostics())
            .collect();
        if targets.is_empty() {
            return Ok(None);
        }
        let per_server = targets.iter().map(|t| async {
            let raw = if t.caps().has("diagnosticProvider") {
                self.pull_diagnostics(t, &snap.uri, cancel, opts.timeout).await
            } else {
                wait_for_publish(&t.server, &snap.path, since, opts, cancel).await
            };
            raw.map(|items| {
                let conv = self.conv(t.enc());
                items.into_iter().map(|d| convert::diagnostic(&conv, &snap.path, d, &t.server.name)).collect::<Vec<_>>()
            })
        });
        let mut out = Vec::new();
        let mut error = None;
        for r in futures::future::join_all(per_server).await {
            match r {
                Ok(items) => out.extend(items),
                Err(e) => error = Some(e),
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match error {
            Some(e) if out.is_empty() && targets.len() == 1 => Err(e),
            _ => Ok(Some(out)),
        }
    }

    /// Checks a snapshot without publishing to Problems or changing the live document. `on_disk`:
    /// it is what `path` has on disk.
    pub async fn snapshot_diagnostics(
        &self,
        path: &Path,
        language: &LanguageId,
        text: &str,
        on_disk: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<Diagnostic>> {
        let snapshot = scope::snapshot_path(path, "diagnostics")?;
        let diagnoses = |c: &crate::caps::ServerCaps| c.restriction.diagnostics();
        let targets = tokio::select! {
            r = self.snapshot_targets(path, &snapshot, language, "snapshot diagnostics", diagnoses) => r?,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        // As documents have them.
        let plain = ide_text::normalize_line_endings(text);
        let doc = Arc::new(DocText::new(text));
        let mut result = Outcome::<Vec<_>>::new();
        let opts = InspectOptions { timeout: Duration::from_secs(2), ..Default::default() };
        let reports = targets.iter().map(|t| async {
            let pulls = t.caps().has("diagnosticProvider");
            let java_analyzer = pulls && crate::java_project::is_java_analyzer_server(&t.server);
            let own = if pulls {
                self.own_diagnostics(t, path, language, &plain, on_disk, opts.timeout, cancel).await
            } else {
                None
            };
            let raw = match own {
                Some(own) if !java_analyzer => own,
                own => {
                    let versions = self.versions_of(path);
                    let mut opened = scope::TransientFiles::empty(self, t);
                    let copy = if pulls {
                        if t.server.name == "eslint" {
                            opened.hold_as(path, &snapshot, language, text);
                        } else {
                            opened.hold(&snapshot, language, text);
                        }
                        self.pull_diagnostics(t, &opened.files[0].1, cancel, opts.timeout).await
                    } else {
                        let receiver = opened.hold_for_diagnostics(&snapshot, language, text);
                        let mut res = wait_for_snapshot_publish(receiver, opts, cancel).await;
                        if let Ok(ref mut items) = res
                            && crate::pydantic_field::has_candidates(&t.server.name, items)
                            && let Some((_, snapshot_uri)) = opened.files.first()
                        {
                            crate::pydantic_field::sanitize_async(self, t, &snapshot, snapshot_uri, doc.clone(), items)
                                .await;
                        }
                        res
                    };
                    if java_analyzer {
                        self.java_diagnostics(t, path, own, copy, versions, opts.timeout, cancel).await
                    } else {
                        copy
                    }
                }
            };
            raw.map(|items| {
                let conv = convert::Conv::new(t.enc(), |_| Some(doc.clone()));
                let mut items =
                    items.into_iter().map(|d| convert::diagnostic(&conv, path, d, &t.server.name)).collect::<Vec<_>>();
                items.retain(|d| !snapshot_file_name_artifact(path, language, &doc, d));
                items
            })
        });
        for report in futures::future::join_all(reports).await {
            match report {
                Ok(items) => result.value.get_or_insert_with(Vec::new).extend(items),
                Err(error) => result.fail(error),
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        result.finish(Vec::new())
    }

    /// What a server that answers for the text it has now finds in a snapshot under the file's own
    /// name. `None` unless that text is the snapshot's: an editor shows it, or the closed file has
    /// it on disk. A copy under another name is a second file to the server, which reports what
    /// the copy declares as declared twice and its types as different from the file's.
    #[allow(clippy::too_many_arguments)]
    async fn own_diagnostics(
        &self,
        t: &Target,
        path: &Path,
        language: &LanguageId,
        text: &str,
        on_disk: bool,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Option<IdeResult<Vec<lsp::Diagnostic>>> {
        // While a diff has the file swapped, the server has a revision's text.
        if self.is_swapped(path) {
            return None;
        }
        let version = self.served_version(t, path, text)?;
        // A server that takes no changes still has the text the document was opened with.
        if version.is_some() && t.caps().sync == SyncKind::None {
            return None;
        }
        let mut opened = scope::TransientFiles::empty(self, t);
        if version.is_none() && !(on_disk && opened.hold_alone(path, language, text)) {
            return None;
        }
        let raw = self.pull_diagnostics(t, &crate::uri::path_to_uri(path), cancel, timeout).await;
        // An editor may have opened, changed or closed the file meanwhile.
        let taken = version.is_none() && !t.server.suppresses_diagnostics(path);
        let same = !taken && !self.is_swapped(path) && self.served_version(t, path, text) == Some(version);
        same.then_some(raw)
    }

    /// java-analyzer's findings for a snapshot of `path`, from the file itself (`own`) when it has
    /// the snapshot's text and from the snapshot's `copy`. Of two files declaring a class it
    /// reports only one, without naming the other. The copy is always the one reported: that
    /// shows a duplicate it reports in the other file, but also the file the copy stands in for.
    #[allow(clippy::too_many_arguments)]
    async fn java_diagnostics(
        &self,
        t: &Target,
        path: &Path,
        own: Option<IdeResult<Vec<lsp::Diagnostic>>>,
        copy: IdeResult<Vec<lsp::Diagnostic>>,
        versions: HashMap<DocId, i32>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<lsp::Diagnostic>> {
        let deadline = Instant::now() + timeout;
        let own = own.and_then(Result::ok);
        let from_copy = own.is_none();
        let mut items = own.unwrap_or_default();
        // A hint alone would pass for a file without problems.
        let minor = [lsp::DiagnosticSeverity::HINT, lsp::DiagnosticSeverity::INFORMATION];
        if copy.is_err() && items.iter().any(|d| d.severity.is_none_or(|s| !minor.contains(&s))) {
            return Ok(items);
        }
        let mut dropped = Vec::new();
        let mut classes: HashSet<String> = items.iter().filter_map(duplicate_class).map(str::to_owned).collect();
        for d in copy? {
            let keep = match duplicate_class(&d) {
                Some(class) if classes.insert(class.to_owned()) => {
                    self.another_file_declares(t, path, class, deadline, cancel).await
                }
                // Also a class reported again: this text declares it twice, whatever other files do.
                _ => from_copy,
            };
            if keep {
                items.push(d);
            } else if from_copy {
                dropped.push(d);
            }
        }
        // Dropped for what the file declares now, not when the copy was checked.
        if self.versions_of(path) != versions {
            items.extend(dropped);
        }
        Ok(items)
    }

    fn versions_of(&self, path: &Path) -> HashMap<DocId, i32> {
        let docs = self.docs.lock();
        docs.iter().filter(|(_, d)| d.path == path || d.canonical == path).map(|(id, d)| (*id, d.version)).collect()
    }

    /// Whether the Java class `class`, reported as a duplicate in a copy of `path`, is one without
    /// `path`: another file of the same compilation declares it, or `path` doesn't. Only
    /// java-analyzer knows what is compiled together: one of the files must be reported for it.
    /// True when the server can't tell.
    async fn another_file_declares(
        &self,
        t: &Target,
        path: &Path,
        class: &str,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> bool {
        // java-analyzer answers with the best 128 matches.
        const TOO_MANY: usize = 100;
        let left = || deadline.saturating_duration_since(Instant::now());
        let name = class.rsplit('.').next().unwrap_or(class);
        if !t.caps().has("workspaceSymbolProvider") {
            return true;
        }
        let Ok(mut symbols) = self.target_symbols(t, name, cancel, left()).await else { return true };
        symbols.retain(|s| s.name == name && s.kind.is_type_like());
        if symbols.len() >= TOO_MANY {
            return true;
        }
        let mut files: Vec<PathBuf> = symbols
            .into_iter()
            .filter(|s| match s.container.as_deref() {
                Some(package) if !package.is_empty() => class == format!("{package}.{name}"),
                _ => class == name,
            })
            .map(|s| PathBuf::from(s.location.path))
            // A copy is neither on disk nor open in an editor.
            .filter(|f| f.exists() || self.text_for_path(f).is_some())
            .collect();
        let (all, real) = (files.len(), resolve_real(path));
        files.retain(|f| resolve_real(f) != real);
        if files.len() == all {
            return true;
        }
        if files.is_empty() {
            return false;
        }
        files.push(path.to_owned());
        for file in files {
            let uri = crate::uri::path_to_uri(&file);
            match self.pull_diagnostics(t, &uri, cancel, left()).await {
                Ok(items) if !items.iter().any(|d| duplicate_class(d) == Some(class)) => {}
                _ => return true,
            }
        }
        false
    }

    /// Fresh diagnostics of the open document `doc`, whose text the caller just synced
    /// (`changed`: at that instant, so diagnostics published before it are stale). Tells the
    /// servers the document was saved, since checks that run on save (rust-analyzer's
    /// `cargo check`) don't run for a change made outside the IDE, then waits for each server
    /// to be ready, to answer for this text and to finish the background work it started, up
    /// to `timeout`. Every server serving the document is reported, so a caller can tell "no
    /// problems" from "nothing could check".
    pub async fn check_document(
        &self,
        doc: DocId,
        changed: Option<Instant>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<DocumentCheck> {
        let snap = self.snapshot(doc)?;
        // The text may have changed before this call synced it (the file watcher reloaded it):
        // only diagnostics published after the servers got the current text are fresh.
        let changed = Some(changed.map_or(snap.changed, |c| c.max(snap.changed)));
        let deadline = tokio::time::Instant::now() + timeout;
        let left = || deadline.saturating_duration_since(tokio::time::Instant::now());
        let ready = tokio::select! {
            r = futures::future::join_all(snap.servers.iter().map(|s| s.wait_ready(left()))) => r,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        // Once the servers have the document: a save sent while one starts would not reach it.
        self.did_save(doc, snap.text.as_str());
        let per_server = snap.servers.iter().zip(ready).map(|(server, run)| async {
            let mut report = CheckedServer {
                name: server.name.clone(),
                status: server.status(),
                message: server.status_message(),
                checked: false,
                incomplete: false,
                error: None,
            };
            let Some(run) = run else { return Some((report, Vec::new())) };
            let t = Target::new(server.clone(), run);
            if !t.caps().restriction.diagnostics() {
                return None;
            }
            let pull = t.caps().has("diagnosticProvider");
            let mut since = changed;
            let raw = loop {
                // A pull asks for this text; a push server is waited on to publish for it.
                let raw = if pull {
                    server.wait_idle(left(), cancel).await;
                    self.pull_diagnostics(&t, &snap.uri, cancel, left()).await
                } else {
                    let opts = InspectOptions { concurrency: 1, timeout: left(), settle: CHECK_SETTLE };
                    wait_for_publish(server, &snap.path, since, opts, cancel).await
                };
                // The save may have started work (a `cargo check`) that publishes when it ends.
                if raw.is_err() || pull || !server.is_busy() || left().is_zero() {
                    break raw;
                }
                if !server.wait_idle(left(), cancel).await {
                    break raw.map(|_| server.diagnostics_for(&snap.path));
                }
                // Idle: its last publish is final once quiet.
                since = None;
            };
            report.status = server.status();
            match raw {
                Ok(items) => {
                    report.checked = true;
                    let fresh =
                        pull || changed.is_none_or(|c| server.last_published(&snap.path).is_some_and(|p| p >= c));
                    report.incomplete = !fresh || server.is_busy();
                    let conv = self.conv(t.enc());
                    let items = items
                        .into_iter()
                        .map(|d| convert::diagnostic(&conv, &snap.path, d, &t.server.name))
                        .collect::<Vec<_>>();
                    Some((report, items))
                }
                Err(e) => {
                    report.error = Some(e.message);
                    Some((report, Vec::new()))
                }
            }
        });
        let results = tokio::select! {
            r = futures::future::join_all(per_server) => r,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        let mut out = DocumentCheck::default();
        for (report, items) in results.into_iter().flatten() {
            out.servers.push(report);
            out.diagnostics.extend(items);
        }
        Ok(out)
    }

    /// Waits until the servers of the open document `doc` that have `capability` run and have
    /// loaded the project ([`Server::wait_loaded`]), and returns the names of those that are
    /// still starting or loading after `timeout`: their answers are not final. Servers that
    /// can't run (missing, crashed) don't count: a request says why.
    pub async fn wait_loaded(
        &self,
        doc: DocId,
        capability: &str,
        settled: bool,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<String>> {
        let snap = self.snapshot(doc)?;
        let deadline = tokio::time::Instant::now() + timeout;
        let waits = snap.servers.iter().map(|server| {
            let about = Some((&snap.language, snap.path.as_path()));
            async move {
                let Some(run) = server.wait_ready(timeout).await else {
                    return server.is_coming_up().then(|| server.name.clone());
                };
                let answers = Self::matching_target(server, run, about, |c| c.has(capability)).is_some();
                (answers && !server.wait_loaded(settled, deadline).await).then(|| server.name.clone())
            }
        });
        tokio::select! {
            waiting = futures::future::join_all(waits) => Ok(waiting.into_iter().flatten().collect()),
            () = cancel.cancelled() => Err(IdeError::cancelled()),
        }
    }

    async fn pull_diagnostics(
        &self,
        t: &Target,
        uri: &lsp::Uri,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> IdeResult<Vec<lsp::Diagnostic>> {
        let params = json!({ "textDocument": { "uri": uri } });
        let deadline = tokio::time::Instant::now() + timeout;
        let left = || deadline.saturating_duration_since(tokio::time::Instant::now());
        let report: Value = loop {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            match self.call(t, "textDocument/diagnostic", params.clone(), Some(cancel), left()).await {
                // Parallel snapshot opens and closes can withdraw an in-flight pull
                // (ContentModified/ServerCancelled). Retry within the original deadline.
                Err(e)
                    if e.kind == ErrorKind::Cancelled
                        && !cancel.is_cancelled()
                        && left() > crate::STALE_RETRY_DELAY =>
                {
                    tokio::select! {
                        _ = tokio::time::sleep(crate::STALE_RETRY_DELAY) => {},
                        () = cancel.cancelled() => return Err(IdeError::cancelled()),
                    }
                }
                result => break result?,
            }
        };
        let items = report.get("items").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(items).map_err(|e| {
            IdeError::new(ErrorKind::Protocol, format!("{}: bad textDocument/diagnostic report: {e}", t.server.name))
        })
    }
}

async fn wait_for_snapshot_publish(
    mut receiver: tokio::sync::watch::Receiver<Vec<lsp::Diagnostic>>,
    opts: InspectOptions,
    cancel: &CancellationToken,
) -> IdeResult<Vec<lsp::Diagnostic>> {
    let listen = async {
        if receiver.changed().await.is_ok() {
            while matches!(tokio::time::timeout(opts.settle, receiver.changed()).await, Ok(Ok(()))) {}
        }
    };
    tokio::select! {
        _ = tokio::time::timeout(opts.timeout, listen) => Ok(receiver.borrow().clone()),
        () = cancel.cancelled() => Err(IdeError::cancelled()),
    }
}

/// Waits until `server` published diagnostics for `path` (after `since`, if
/// given) and no further publish arrived for `opts.settle`, or `opts.timeout`
/// passed; returns the server's current diagnostics for the file.
async fn wait_for_publish(
    server: &Server,
    path: &Path,
    since: Option<Instant>,
    opts: InspectOptions,
    cancel: &CancellationToken,
) -> IdeResult<Vec<lsp::Diagnostic>> {
    let deadline = tokio::time::Instant::now() + opts.timeout;
    loop {
        // Registered before checking, so a publish in between is not missed.
        let notified = server.published_notify.notified();
        let fresh = server.last_published(path).filter(|t| since.is_none_or(|s| *t >= s));
        let wake = match fresh {
            Some(at) => {
                let quiet_until = tokio::time::Instant::from_std(at + opts.settle);
                if quiet_until <= tokio::time::Instant::now() {
                    break;
                }
                quiet_until.min(deadline)
            }
            None => deadline,
        };
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::select! {
            () = notified => {}
            () = tokio::time::sleep_until(wake) => {}
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        }
    }
    Ok(server.diagnostics_for(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Pos, Range, Severity};

    fn java_diagnostic(code: Option<&str>, message: &str) -> Diagnostic {
        Diagnostic {
            range: Range::point(Pos::new(0, 0)),
            severity: Severity::Error,
            message: message.to_owned(),
            source: None,
            code: code.map(str::to_owned),
            unnecessary: false,
            deprecated: false,
            server: None,
        }
    }

    #[test]
    fn duplicate_class_reads_every_language_of_java_analyzer() {
        for message in ["duplicate class: p.Dup", "重复的类：p.Dup", "重複的類別：p.Dup"] {
            let d = lsp::Diagnostic {
                code: Some(lsp::NumberOrString::String("duplicate-class".into())),
                message: message.into(),
                ..Default::default()
            };
            assert_eq!(duplicate_class(&d), Some("p.Dup"), "{message}");
        }
    }

    #[test]
    fn a_snapshot_file_name_finding_for_the_real_stem_is_an_artifact() {
        let path = Path::new("/proj/src/main/java/com/example/Foo.java");
        let java = LanguageId::new("java");
        let d = java_diagnostic(Some("16777541"), "The public type Foo must be defined in its own file");
        assert!(snapshot_file_name_artifact(path, &java, &DocText::new(""), &d));
    }

    #[test]
    fn a_file_name_finding_for_another_type_is_genuine() {
        let path = Path::new("/proj/Foo.java");
        let java = LanguageId::new("java");
        let d = java_diagnostic(Some("16777541"), "The public type Bar must be defined in its own file");
        assert!(!snapshot_file_name_artifact(path, &java, &DocText::new(""), &d));
    }

    #[test]
    fn a_file_name_finding_of_a_non_java_snapshot_is_kept() {
        let path = Path::new("/proj/Foo.java");
        let kotlin = LanguageId::new("kotlin");
        let d = java_diagnostic(Some("16777541"), "The public type Foo must be defined in its own file");
        assert!(!snapshot_file_name_artifact(path, &kotlin, &DocText::new(""), &d));
    }

    #[test]
    fn a_java_finding_without_the_ecj_code_is_kept() {
        let path = Path::new("/proj/Foo.java");
        let java = LanguageId::new("java");
        let d = java_diagnostic(None, "The public type Foo must be defined in its own file");
        assert!(!snapshot_file_name_artifact(path, &java, &DocText::new(""), &d));
    }

    #[test]
    fn the_underlined_type_name_decides_whatever_the_message_language() {
        let path = Path::new("/proj/Foo.java");
        let java = LanguageId::new("java");
        let doc = DocText::new("public class Foo {}\npublic class Bar {}\n");
        let mut d = java_diagnostic(Some("16777541"), "公共类型 Foo 必须在它自己的文件中定义");
        d.range = Range::new(Pos::new(0, 13), Pos::new(0, 16));
        assert!(snapshot_file_name_artifact(path, &java, &doc, &d));
        d.range = Range::new(Pos::new(1, 13), Pos::new(1, 16));
        assert!(!snapshot_file_name_artifact(path, &java, &doc, &d));
    }
}

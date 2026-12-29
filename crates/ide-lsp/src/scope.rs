//! Reference searches beyond a server's analysis scope.
//!
//! Servers answer `textDocument/references` (and rename, incoming calls) from
//! the files they analyse: their configured scope (Pyright's `include`, a
//! `tsconfig.json`, a compilation database) plus the open documents. Usages in
//! other project files are silently missing. So, as a word index would, the
//! project files of the server's languages that contain the symbol's name as a
//! whole word (found through the host's [`CandidateFn`]) and that the first
//! answer and the server's analysis scope did not cover are opened for a second
//! request, then closed again. Diagnostics the server publishes for them are dropped.

use crate::server::{Running, Server};
use crate::text::DocText;
use crate::types::{HierarchyItem, ReferencesIncomplete};
use crate::{DocSnap, LspManager, Target};
use futures::StreamExt;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId, Location, Pos};
use ide_jsonrpc::{Peer, PreparedNotify};
use lsp_types as lsp;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Files opened for one search at most.
pub const MAX_CANDIDATES: usize = 300;
/// Candidates checked against a server's analysis scope ([`COVERED_FILES`]) at most: most
/// are usually covered, so a common name only exceeds [`MAX_CANDIDATES`] after that check.
const MAX_SCOPE_CANDIDATES: usize = 5000;
/// Larger files (generated code, bundles) are not opened.
const MAX_CANDIDATE_BYTES: u64 = 1 << 20;
/// Source text serialised into one `didOpen` batch outside the documents lock.
const TRANSIENT_OPEN_BATCH_BYTES: usize = 4 << 20;
/// How long a search that found nothing waits for a server to finish indexing.
const INDEX_WAIT: Duration = Duration::from_secs(10);
/// Optional server command: candidate URIs in, already analysed candidate URIs out.
const COVERED_FILES: &str = "openidea.workspace.coveredFiles";
/// Optional server command: directories whose files of its languages it all analyses.
const COVERED_ROOTS: &str = "openidea.workspace.coveredRoots";
/// Hybrid Vue server: delegates TypeScript project ownership to its companion `vtsls`.
const VUE_SERVER: &str = "vue-language-server";

/// Project files that may mention a symbol.
#[derive(Clone, Debug)]
pub struct CandidateQuery {
    /// Matched as a whole word, case-sensitively.
    pub word: String,
    /// Only files under this directory (the server's workspace root).
    pub root: PathBuf,
    /// Only files of these languages.
    pub languages: Vec<LanguageId>,
    pub limit: usize,
    /// Directories not to look in: the server already analyses every file there.
    pub skip: Vec<PathBuf>,
}

#[derive(Clone, Debug, Default)]
pub struct CandidateFiles {
    pub files: Vec<PathBuf>,
    /// More files matched than `limit`.
    pub limit_hit: bool,
}

/// Finds [`CandidateFiles`] (honouring the project's ignore rules); runs on a
/// blocking thread and should stop early when cancelled.
pub type CandidateFn = dyn Fn(&CandidateQuery, &CancellationToken) -> CandidateFiles + Send + Sync;

/// What a Go search adds beyond gopls' own answer.
#[derive(Default)]
pub(crate) struct GoMentions {
    pub locations: Vec<Location>,
    /// The declarations containing them, as incoming calls (when asked for).
    pub callers: Vec<HierarchyItem>,
}

/// A reference-based answer and, when files were opened for it, the second one.
pub(crate) struct Widened<R> {
    pub first: R,
    pub second: Option<R>,
    pub incomplete: Option<ReferencesIncomplete>,
}

impl<R> Widened<R> {
    /// An answer from the server's analysis scope alone; `empty`: it found nothing.
    pub fn only(first: R, empty: bool, server: &Server) -> Self {
        let incomplete = (empty && server.indexing()).then_some(ReferencesIncomplete::Indexing);
        Self { first, second: None, incomplete }
    }
}

/// The name a search is about: the word at `pos` (a PHP `$` sigil dropped).
pub(crate) fn search_word(snap: &DocSnap, pos: Pos) -> Option<String> {
    let r = snap.text.word_range_at(pos)?;
    let text = snap.text.as_str();
    let word = text.get(snap.text.byte_offset(r.start)..snap.text.byte_offset(r.end))?.trim_start_matches('$');
    (!word.is_empty() && !word.chars().all(|c| c.is_ascii_digit())).then(|| word.to_owned())
}

impl LspManager {
    /// Finds the project files a references search may open (see the module docs).
    pub fn set_candidates_hook(&self, hook: Box<CandidateFn>) {
        *self.candidates_hook.write() = Some(Arc::from(hook));
    }

    async fn candidates(
        &self,
        t: &Target,
        word: String,
        limit: usize,
        skip: Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> Option<CandidateFiles> {
        let hook = self.candidates_hook.read().clone()?;
        let query = CandidateQuery { word, root: t.server.root.clone(), languages: t.server.languages(), limit, skip };
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || hook(&query, &cancel)).await.ok()
    }

    /// Runs `query` on `t`; then again with the project files that mention the
    /// symbol at `pos` outside `covered(first)` and the server's analysis scope opened.
    /// A first answer that is empty while the server indexes is retried once
    /// indexing ends. `first_found` can show the answer while candidate discovery is still running.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn widened<R, F, Fut>(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: &CancellationToken,
        query: F,
        covered: impl Fn(&R) -> Vec<PathBuf>,
        first_found: impl Fn(&R),
    ) -> IdeResult<Widened<R>>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = IdeResult<R>>,
    {
        let indexing = t.server.indexing();
        // gopls searches the view of the file asked about; files opened for it only get views of
        // their own (see `go_scope`). Roslyn with `--autoLoadProjects` already analyses the whole
        // loaded solution/projects, and transiently opening hundreds of files triggers expensive
        // FileBasedPrograms reloads and redundant references queries.
        let roslyn_workspace =
            t.server.name == crate::roslyn::NAME && t.run.workspace_projects.load(std::sync::atomic::Ordering::Acquire);
        let word = search_word(snap, pos)
            .filter(|_| t.caps().open_close && snap.language.as_str() != "go" && !roslyn_workspace);
        let tsserver_scope = self.tsserver_scope_target(t);
        let reports_scope = has_command(t, COVERED_FILES) || tsserver_scope.is_some();
        let limit = if reports_scope { MAX_SCOPE_CANDIDATES } else { MAX_CANDIDATES };
        let widening = word.is_some() && self.candidates_hook.read().is_some();
        let candidates_cancel = cancel.child_token();
        let _candidates_guard = candidates_cancel.clone().drop_guard();
        let initial = async {
            match query().await {
                Ok(first) => {
                    // A retry replaces the initial answer, including any virtual locations.
                    let retry = indexing && covered(&first).is_empty();
                    if widening && !retry && !cancel.is_cancelled() {
                        first_found(&first);
                    }
                    Ok((first, retry))
                }
                Err(e) => {
                    candidates_cancel.cancel();
                    Err(e)
                }
            }
        };
        let candidates = async {
            let w = word?;
            let skip = if reports_scope { self.covered_roots(t, &candidates_cancel).await } else { Vec::new() };
            self.candidates(t, w, limit, skip, &candidates_cancel).await
        };
        let (first, candidates) = futures::join!(initial, candidates);
        let (mut first, retry) = first?;
        if retry {
            if t.server.wait_indexed(INDEX_WAIT, cancel).await {
                first = query().await?;
            }
            if candidates.is_some() && !cancel.is_cancelled() {
                first_found(&first);
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // Servers report analysis progress often; only "nothing found" while it lasts is suspect.
        let mut incomplete =
            (t.server.indexing() && covered(&first).is_empty()).then_some(ReferencesIncomplete::Indexing);
        let Some(candidates) = candidates else { return Ok(Widened { first, second: None, incomplete }) };
        if candidates.limit_hit {
            incomplete = incomplete.or(Some(ReferencesIncomplete::TooManyFiles));
        }
        let known: HashSet<PathBuf> = covered(&first).into_iter().chain([snap.path.clone()]).collect();
        let files: Vec<PathBuf> = candidates.files.into_iter().filter(|f| !known.contains(f)).collect();
        let mut files = self.files_beyond_scope(t, &snap.path, tsserver_scope.as_ref(), files, cancel).await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if files.len() > MAX_CANDIDATES {
            files.truncate(MAX_CANDIDATES);
            incomplete = incomplete.or(Some(ReferencesIncomplete::TooManyFiles));
        }
        if files.is_empty() {
            return Ok(Widened { first, second: None, incomplete });
        }
        let opened = self.open_transient(t, files, cancel).await;
        if opened.skipped {
            incomplete = incomplete.or(Some(ReferencesIncomplete::FilesSkipped));
        }
        if opened.files.is_empty() {
            return Ok(Widened { first, second: None, incomplete });
        }
        tracing::debug!("{}: opened {} more files for a references search", t.server.name, opened.files.len());
        let second = query().await;
        drop(opened);
        match second {
            Ok(second) => {
                if !covered(&second).is_empty() && incomplete == Some(ReferencesIncomplete::Indexing) {
                    incomplete = None;
                }
                Ok(Widened { first, second: Some(second), incomplete })
            }
            Err(e) if cancel.is_cancelled() => Err(e),
            Err(e) => {
                tracing::debug!("{}: widened references search: {}", t.server.name, e.message);
                Ok(Widened { first, second: None, incomplete })
            }
        }
    }

    /// Directories whose files `t` analyses all ([`COVERED_ROOTS`]); none when it can't say.
    async fn covered_roots(&self, t: &Target, cancel: &CancellationToken) -> Vec<PathBuf> {
        if !has_command(t, COVERED_ROOTS) {
            return Vec::new();
        }
        let params = json!({ "command": COVERED_ROOTS, "arguments": [] });
        let roots: IdeResult<Vec<String>> =
            self.call(t, "workspace/executeCommand", params, Some(cancel), crate::DEFAULT_TIMEOUT).await;
        match roots {
            Ok(roots) => roots.iter().filter_map(|uri| crate::uri::uri_to_path(uri)).collect(),
            Err(e) => {
                tracing::debug!("{}: covered roots unavailable: {}", t.server.name, e.message);
                Vec::new()
            }
        }
    }

    /// Target that can answer tsserver `projectInfo` for `t`: `t` itself when it hosts a
    /// tsserver project (vtsls), or the companion vtsls at the same root for `vue-language-server`.
    fn tsserver_scope_target(&self, t: &Target) -> Option<Target> {
        if t.server.config.tsserver_project && has_command(t, crate::ts_file_moves::COMMAND) {
            return Some(Target { server: t.server.clone(), run: t.run.clone(), doc_caps: t.doc_caps.clone() });
        }
        if t.server.name != VUE_SERVER {
            return None;
        }
        let host =
            self.servers.lock().iter().find(|s| s.config.tsserver_project && s.root == t.server.root).cloned()?;
        let run = host.running()?;
        let target = Target { server: host, run, doc_caps: None };
        has_command(&target, crate::ts_file_moves::COMMAND).then_some(target)
    }

    async fn files_beyond_scope(
        &self,
        t: &Target,
        origin: &Path,
        tsserver_scope: Option<&Target>,
        files: Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> Vec<PathBuf> {
        if files.is_empty() {
            return files;
        }
        if has_command(t, COVERED_FILES) {
            let uris: Vec<String> = files.iter().map(|p| crate::uri::path_to_uri_string(p)).collect();
            let params = json!({ "command": COVERED_FILES, "arguments": [uris] });
            // An unsupported, failed or malformed scope answer must not remove candidates.
            let covered: IdeResult<Vec<String>> =
                self.call(t, "workspace/executeCommand", params, Some(cancel), crate::DEFAULT_TIMEOUT).await;
            return match covered {
                Ok(covered) => {
                    let covered: HashSet<_> = covered.into_iter().collect();
                    files.into_iter().zip(uris).filter_map(|(f, uri)| (!covered.contains(&uri)).then_some(f)).collect()
                }
                Err(e) => {
                    tracing::debug!("{}: analysis scope unavailable: {}", t.server.name, e.message);
                    files
                }
            };
        }
        let Some(ts_target) = tsserver_scope else {
            return files;
        };
        let params = json!({
            "command": crate::ts_file_moves::COMMAND,
            "arguments": ["projectInfo", { "file": origin, "needFileNameList": true }],
        });
        let info: IdeResult<Value> =
            self.call(ts_target, "workspace/executeCommand", params, Some(cancel), crate::DEFAULT_TIMEOUT).await;
        match info {
            Ok(resp) if resp.get("success").and_then(Value::as_bool) != Some(false) => {
                let Some(names) = resp
                    .pointer("/body/fileNames")
                    .or_else(|| resp.get("fileNames"))
                    .and_then(Value::as_array)
                    .filter(|a| !a.is_empty())
                else {
                    return files;
                };
                let covered: HashSet<String> = names.iter().filter_map(Value::as_str).map(normalize_ts_path).collect();
                if covered.is_empty() {
                    return files;
                }
                files.into_iter().filter(|f| !covered.contains(&normalize_ts_path(&f.to_string_lossy()))).collect()
            }
            Ok(_) => files,
            Err(e) => {
                tracing::debug!("{}: tsserver projectInfo unavailable: {}", ts_target.server.name, e.message);
                files
            }
        }
    }

    /// Go: usages of the symbol at `pos` that the search at `pos` does not reach (see
    /// `go_scope`), each mention of the name resolved in its own file's view; with `callers`,
    /// also the declarations containing them, as incoming calls.
    pub(crate) async fn go_mentions_beyond_search(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: &CancellationToken,
        callers: bool,
    ) -> GoMentions {
        if snap.language.as_str() != "go" || !t.caps().open_close {
            return GoMentions::default();
        }
        let Some(word) = search_word(snap, pos) else { return GoMentions::default() };
        let declarations: Vec<Location> = self
            .goto_in(snap, std::slice::from_ref(t), "textDocument/definition", pos, Some(cancel), None)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|l| l.uri.is_none())
            .collect();
        let Some(declaration) = declarations.first() else { return GoMentions::default() };
        let Some(candidates) = self.candidates(t, word.clone(), MAX_CANDIDATES, Vec::new(), cancel).await else {
            return GoMentions::default();
        };
        let (origin, declared) = (snap.path.clone(), declaration.path.to_path_buf());
        let single = declarations.len() == 1;
        let open: std::collections::HashMap<_, _> =
            self.docs.lock().values().map(|d| (d.canonical.clone(), d.text.clone())).collect();
        let stop = cancel.clone();
        let files = tokio::task::spawn_blocking(move || {
            let cancelled = || stop.is_cancelled();
            let read = |path: &Path| {
                if let Some(text) = ide_core::canonicalize(path).ok().and_then(|key| open.get(&key)) {
                    return Some(text.as_str().to_owned());
                }
                std::fs::read_to_string(path).ok()
            };
            let declared_package = std::cell::OnceCell::new();
            crate::go_scope::files_beyond_search(&origin, &declared, candidates.files)
                .into_iter()
                .take_while(|_| !cancelled())
                .filter_map(|f| {
                    let text = read(&f)?;
                    let ranges = crate::go_scope::word_ranges(&text, &word);
                    if ranges.is_empty() {
                        return None;
                    }
                    // Each transient file can cost gopls a new view. Only skip it
                    // when all mentions resolve locally in a different package.
                    if single
                        && let Some(declaration) = declared_package
                            .get_or_init(|| crate::go_scope::local_package(&read(&declared)?, "", &cancelled))
                        && let Some(this) = crate::go_scope::local_package(&text, &word, &cancelled)
                        && declaration != &this
                    {
                        return None;
                    }
                    Some((f, DocText::new(&text), ranges))
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        if files.is_empty() || cancel.is_cancelled() {
            return GoMentions::default();
        }
        // Open, each file gives gopls a view to resolve its mentions in (its module, its build).
        let _opened = self.open_transient(t, files.iter().map(|(f, _, _)| f.clone()).collect(), cancel).await;
        let texts: Vec<(PathBuf, Arc<DocText>)> =
            files.iter().map(|(path, text, _)| (path.clone(), Arc::new(text.clone()))).collect();
        let probes: Vec<(PathBuf, Arc<DocText>, ide_core::Range)> = files
            .into_iter()
            .zip(&texts)
            .flat_map(|((path, _, ranges), (_, text))| {
                let text = text.clone();
                ranges.into_iter().map(move |r| (path.clone(), text.clone(), r))
            })
            .collect();
        let declarations = &declarations;
        let found: Vec<Option<Location>> = futures::stream::iter(probes)
            .map(|(path, text, range)| async move {
                let params = json!({
                    "textDocument": { "uri": crate::uri::path_to_uri_string(&path) },
                    "position": text.ide_to_lsp(t.enc(), range.start),
                });
                let r = crate::loading::while_loading(
                    &t.server,
                    Some(cancel),
                    crate::loading::LOADING_WAIT,
                    crate::goto_is_empty,
                    || {
                        self.call::<_, Option<lsp::GotoDefinitionResponse>>(
                            t,
                            "textDocument/definition",
                            params.clone(),
                            Some(cancel),
                            crate::DEFAULT_TIMEOUT,
                        )
                    },
                )
                .await;
                let targets = match r {
                    Ok(Some(r)) => crate::convert::goto_response(&self.conv(t.enc()), r),
                    _ => return None,
                };
                let same = targets
                    .iter()
                    .any(|l| declarations.iter().any(|d| d.path == l.path && d.range.start == l.range.start));
                same.then(|| Location { path: path.into(), range, uri: None })
            })
            .buffer_unordered(8)
            .collect()
            .await;
        let locations: Vec<Location> = found.into_iter().flatten().collect();
        let mut out = GoMentions { callers: Vec::new(), locations };
        if callers && !cancel.is_cancelled() {
            for (path, text) in &texts {
                let here: Vec<ide_core::Range> =
                    out.locations.iter().filter(|l| l.path == *path).map(|l| l.range).collect();
                if !here.is_empty() {
                    out.callers.extend(self.go_callers_in(t, path, text, &here, cancel).await);
                }
            }
        }
        if cancel.is_cancelled() {
            return GoMentions::default();
        }
        out
    }

    /// The declarations of `path` containing `calls`, innermost first, each with its call sites.
    async fn go_callers_in(
        &self,
        t: &Target,
        path: &Path,
        text: &DocText,
        calls: &[ide_core::Range],
        cancel: &CancellationToken,
    ) -> Vec<HierarchyItem> {
        let params = json!({ "textDocument": { "uri": crate::uri::path_to_uri_string(path) } });
        let r: IdeResult<Option<lsp::DocumentSymbolResponse>> =
            self.call(t, "textDocument/documentSymbol", params, Some(cancel), crate::DEFAULT_TIMEOUT).await;
        let range =
            |r: lsp::Range| ide_core::Range::new(text.lsp_to_ide(t.enc(), r.start), text.lsp_to_ide(t.enc(), r.end));
        // (name, kind, detail, range, selection range) of every declaration.
        let mut symbols = Vec::new();
        match r {
            Ok(Some(lsp::DocumentSymbolResponse::Nested(nested))) => {
                let mut stack = nested;
                while let Some(s) = stack.pop() {
                    symbols.push((s.name, s.kind, s.detail, range(s.range), range(s.selection_range)));
                    stack.extend(s.children.unwrap_or_default());
                }
            }
            #[allow(deprecated)]
            Ok(Some(lsp::DocumentSymbolResponse::Flat(flat))) => {
                for s in flat {
                    let r = range(s.location.range);
                    symbols.push((s.name, s.kind, None, r, r));
                }
            }
            _ => return Vec::new(),
        }
        let contains =
            |outer: &ide_core::Range, inner: &ide_core::Range| outer.start <= inner.start && inner.end <= outer.end;
        let mut items: Vec<HierarchyItem> = Vec::new();
        for call in calls {
            // The innermost function or method; a package-level declaration otherwise.
            let callable = |k: lsp::SymbolKind| matches!(k, lsp::SymbolKind::FUNCTION | lsp::SymbolKind::METHOD);
            let innermost = |pick: &dyn Fn(lsp::SymbolKind) -> bool| {
                symbols
                    .iter()
                    .filter(|(_, kind, _, r, _)| pick(*kind) && contains(r, call))
                    .min_by_key(|(_, _, _, r, _)| (r.end.line - r.start.line, r.end.col.saturating_sub(r.start.col)))
            };
            let Some((name, kind, detail, r, selection)) = innermost(&callable).or_else(|| innermost(&|_| true)) else {
                continue;
            };
            match items.iter_mut().find(|i| i.range == *r && i.name == *name) {
                Some(item) => item.from_ranges.push(*call),
                None => items.push(HierarchyItem {
                    name: name.clone(),
                    kind: crate::convert::symbol_kind(*kind),
                    detail: detail.clone(),
                    path: path.to_path_buf().into(),
                    uri: None,
                    range: *r,
                    selection_range: *selection,
                    from_ranges: vec![*call],
                    from_path: None,
                }),
            }
        }
        items
    }

    /// Opens `files` on `t` (read from disk) unless the user has them open;
    /// they are closed when the returned guard drops. Files too large or not
    /// readable as text are left out and flagged on the guard.
    pub(crate) async fn open_transient(
        &self,
        t: &Target,
        files: Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> TransientFiles<'_> {
        // The server already sees the user's files, however large.
        let open: HashSet<PathBuf> = self.docs.lock().values().map(|d| d.canonical.clone()).collect();
        let (read, skipped) = {
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || {
                let mut read = Vec::new();
                let mut skipped = false;
                for f in files {
                    if cancel.is_cancelled() {
                        break;
                    }
                    let canonical = ide_core::canonicalize(&f).unwrap_or_else(|_| f.clone());
                    if open.contains(&canonical) {
                        continue;
                    }
                    // A file gone since the search no longer mentions anything.
                    let Ok(meta) = std::fs::metadata(&f) else { continue };
                    if !meta.is_file() {
                        continue;
                    }
                    match (meta.len() <= MAX_CANDIDATE_BYTES).then(|| std::fs::read_to_string(&f)) {
                        Some(Ok(text)) => read.push((f, canonical, text)),
                        _ => skipped = true,
                    }
                }
                (read, skipped)
            })
            .await
            .unwrap_or_default()
        };
        let mut guard = TransientFiles::empty(self, t);
        guard.skipped = skipped;
        if cancel.is_cancelled() {
            return guard;
        }
        let mut rest = read.into_iter();
        loop {
            if cancel.is_cancelled() || !same_generation(t) {
                return guard;
            }
            let mut batch = Vec::new();
            let mut bytes = 0usize;
            for (path, canonical, text) in rest.by_ref() {
                bytes = bytes.saturating_add(text.len());
                batch.push(prepare_transient_open(self, t, path, canonical, text));
                if bytes >= TRANSIENT_OPEN_BATCH_BYTES {
                    break;
                }
            }
            if batch.is_empty() {
                break;
            }
            // Recheck open state and generation, then enqueue the bytes prepared above.
            // Sending after releasing `docs` without this recheck could put a transient
            // `didOpen` after the user's `didClose`/`didOpen` of the same file.
            let docs = self.docs.lock();
            for prepared in batch {
                if cancel.is_cancelled() || !same_generation(t) {
                    break;
                }
                if docs.values().any(|d| d.canonical == prepared.canonical) {
                    continue;
                }
                if prepared.language.as_str() == "razor" && t.server.name == crate::razor::ROSLYN {
                    self.open_razor_document(prepared.uri.as_str(), false);
                    guard.razor.push(prepared.uri.clone());
                }
                if t.server.hold_transient(&prepared.path, t.run.generation) {
                    send_prepared_did_open(&t.run.peer, &t.server.name, prepared.message);
                }
                guard.files.push((prepared.path, prepared.uri));
            }
        }
        guard
    }
}

fn same_generation(t: &Target) -> bool {
    t.server.running().is_some_and(|run| run.generation == t.run.generation)
}

struct PreparedTransientOpen {
    path: PathBuf,
    canonical: PathBuf,
    uri: lsp::Uri,
    language: LanguageId,
    message: Result<PreparedNotify, ide_jsonrpc::RpcError>,
}

fn prepare_transient_open(
    mgr: &LspManager,
    t: &Target,
    path: PathBuf,
    canonical: PathBuf,
    text: String,
) -> PreparedTransientOpen {
    let uri = crate::uri::path_to_uri(&path);
    let language = mgr.languages.detect(&path, text.lines().next());
    let language_id = mgr.languages.server_language_id(&language, &t.server.name);
    let params = json!({
        "textDocument": { "uri": uri, "languageId": language_id, "version": 0, "text": text }
    });
    PreparedTransientOpen {
        path,
        canonical,
        uri,
        language,
        message: Peer::prepare_notify("textDocument/didOpen", params),
    }
}

fn send_prepared_did_open(peer: &Peer, server: &str, message: Result<PreparedNotify, ide_jsonrpc::RpcError>) {
    match message.and_then(|prepared| peer.send_prepared(prepared)) {
        Ok(()) => {}
        Err(e) => tracing::debug!("{server}: didOpen: {e}"),
    }
}

fn prepare_hold_open(
    files: &TransientFiles<'_>,
    uri: &lsp::Uri,
    language: &LanguageId,
    text: &str,
) -> Result<PreparedNotify, ide_jsonrpc::RpcError> {
    let language_id = files.mgr.languages.server_language_id(language, &files.server.name);
    let params = json!({ "textDocument": { "uri": uri, "languageId": language_id, "version": 0, "text": text } });
    Peer::prepare_notify("textDocument/didOpen", params)
}

/// A separate URI in the source directory, with the language's existing extension.
pub(crate) fn snapshot_path(path: &Path, purpose: &str) -> IdeResult<PathBuf> {
    use std::sync::atomic::{AtomicU64, Ordering};
    let name = path.file_name().ok_or_else(|| IdeError::invalid("a text snapshot requires a file path"))?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let mut unique = std::ffi::OsString::from(format!(".openidea-{purpose}-{}-{serial}-", std::process::id()));
        unique.push(name);
        let candidate = path.with_file_name(unique);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
}

/// Files opened by [`LspManager::open_transient`]; closed on drop.
pub(crate) struct TransientFiles<'a> {
    mgr: &'a LspManager,
    server: Arc<Server>,
    run: Running,
    pub files: Vec<(PathBuf, lsp::Uri)>,
    /// The Razor documents among `files` held on Roslyn, whose HTML Roslyn sends
    /// ([`crate::razor`]): each hold keeps the document's projection until this guard drops,
    /// whichever holder opens or closes the file on Roslyn (or an editor takes it over).
    razor: Vec<lsp::Uri>,
    /// Candidates that could not be opened.
    pub skipped: bool,
}

impl TransientFiles<'_> {
    /// Opens one file outside a references search (a file operation needs a loaded project).
    pub(crate) fn hold(&mut self, path: &Path, language: &LanguageId, text: &str) {
        self.hold_file(path, language, text, false);
    }

    /// Opens `text` as a document of its own that the server takes for `path`, whatever it has
    /// open there: ESLint picks a file's configuration by its path and ignores the URI's query.
    /// `key` is unique to the hold.
    pub(crate) fn hold_as(&mut self, path: &Path, key: &Path, language: &LanguageId, text: &str) {
        use std::str::FromStr;
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let uri = format!("{}?openidea-snapshot={serial}", crate::uri::path_to_uri_string(path));
        let uri = lsp::Uri::from_str(&uri).unwrap_or_else(|_| crate::uri::path_to_uri(key));
        let prepared = prepare_hold_open(self, &uri, language, text);
        let _docs = self.mgr.docs.lock();
        self.hold_locked(key, uri, language, prepared, false);
    }

    pub(crate) fn hold_for_diagnostics(
        &mut self,
        path: &Path,
        language: &LanguageId,
        text: &str,
    ) -> tokio::sync::watch::Receiver<Vec<lsp::Diagnostic>> {
        self.hold_file(path, language, text, true).expect("diagnostics subscription")
    }

    /// Opens `path` only when nothing else has it open on this server, so `text` is what the
    /// server sees: not held by another request (which may have sent other text) nor opened
    /// by an editor. False when it was left alone.
    pub(crate) fn hold_alone(&mut self, path: &Path, language: &LanguageId, text: &str) -> bool {
        let uri = crate::uri::path_to_uri(path);
        let prepared = prepare_hold_open(self, &uri, language, text);
        let docs = self.mgr.docs.lock();
        let opened = docs.values().any(|d| {
            d.path == path && d.servers.iter().any(|a| a.server.id == self.server.id && a.opened_gen.is_some())
        });
        if opened || self.server.holds_transient(path) {
            return false;
        }
        if self.server.running().is_none_or(|run| run.generation != self.run.generation) {
            return false;
        }
        self.hold_locked(path, uri, language, prepared, false);
        true
    }

    fn hold_file(
        &mut self,
        path: &Path,
        language: &LanguageId,
        text: &str,
        diagnostics: bool,
    ) -> Option<tokio::sync::watch::Receiver<Vec<lsp::Diagnostic>>> {
        let uri = crate::uri::path_to_uri(path);
        let prepared = prepare_hold_open(self, &uri, language, text);
        let _docs = self.mgr.docs.lock();
        self.hold_locked(path, uri, language, prepared, diagnostics)
    }

    /// [`Self::hold_file`] under the documents lock.
    fn hold_locked(
        &mut self,
        path: &Path,
        uri: lsp::Uri,
        language: &LanguageId,
        prepared: Result<PreparedNotify, ide_jsonrpc::RpcError>,
        diagnostics: bool,
    ) -> Option<tokio::sync::watch::Receiver<Vec<lsp::Diagnostic>>> {
        if self.server.running().is_none_or(|run| run.generation != self.run.generation) {
            self.files.push((path.to_owned(), uri));
            return diagnostics.then(|| self.server.watch_transient_diagnostics(path));
        }
        if language.as_str() == "razor" && self.server.name == crate::razor::ROSLYN {
            self.mgr.open_razor_document(uri.as_str(), false);
            self.razor.push(uri.clone());
        }
        let open = self.server.hold_transient(path, self.run.generation);
        let receiver = diagnostics.then(|| self.server.watch_transient_diagnostics(path));
        if open {
            send_prepared_did_open(&self.run.peer, &self.server.name, prepared);
        }
        self.files.push((path.to_owned(), uri));
        receiver
    }
}

impl<'a> TransientFiles<'a> {
    pub(crate) fn empty(mgr: &'a LspManager, t: &Target) -> Self {
        Self { mgr, server: t.server.clone(), run: t.run.clone(), files: Vec::new(), razor: Vec::new(), skipped: false }
    }
}

impl Drop for TransientFiles<'_> {
    fn drop(&mut self) {
        if !self.files.is_empty() {
            // Under the documents lock, so a user `didOpen` of the same file can't interleave.
            let _docs = self.mgr.docs.lock();
            for (path, uri) in self.files.drain(..) {
                if self.server.release_transient(&path, self.run.generation)
                    && let Err(e) =
                        self.run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": uri } }))
                {
                    tracing::debug!("{}: didClose: {e}", self.server.name);
                }
            }
        }
        // After Roslyn's `didClose`, if this was the last holder of the file.
        for uri in self.razor.drain(..) {
            self.mgr.close_razor_document(uri.as_str(), std::slice::from_ref(&self.server));
        }
    }
}

fn has_command(t: &Target, command: &str) -> bool {
    t.caps().commands().iter().any(|c| c == command)
}

fn normalize_ts_path(raw: &str) -> String {
    let mut s = raw.replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_owned();
    }
    if cfg!(target_os = "macos")
        && let Some(rest) = s.strip_prefix("/private/")
    {
        s = format!("/{rest}");
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    s
}

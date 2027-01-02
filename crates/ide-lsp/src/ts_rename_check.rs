//! TypeScript rename error check: after a rename is applied, compares the
//! project's errors with those from before it by temporarily putting the
//! renamed files back to their original text in tsserver's memory.
//!
//! A rename captures its original and renamed text before the edit is applied
//! (`rename_baseline`). Once the edit is applied, `rename_check_after` collects
//! the post-rename diagnostics, briefly reverts the edited files in tsserver
//! (without touching editor documents), collects the earlier diagnostics and
//! puts the current text back. A failed or timed-out check is reported as an
//! error to the caller, which stays silent.

use crate::ts_file_moves::COMMAND;
use crate::types::{RenameCheck, RenameCheckBaseline, RenameCheckError};
use crate::{DocState, LspManager, Target, rpc_err};
use futures::StreamExt;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, FileEdit, IdeError, IdeResult, IpcPath, TextEdit, WorkspaceEdit};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use tokio::time::Instant;

/// Longest the post-rename check may take.
pub(crate) const CHECK_TIMEOUT: Duration = Duration::from_secs(3);
/// Project files diagnosed at the same time.
const DIAGNOSTIC_CONCURRENCY: usize = 8;
/// Restoring the server after the in-memory revert must not wait forever.
const RESTORE_TIMEOUT: Duration = Duration::from_secs(5);
/// Leave this much of the timeout for the in-memory revert and restore; otherwise
/// skip the revert so tsserver's documents stay untouched.
const MIN_REVERT_TIME: Duration = Duration::from_millis(500);
/// How long a baseline waits for its rename edit to be applied.
const BASELINE_AGE: Duration = Duration::from_secs(60);
/// Baselines kept at once; older ones are dropped.
const MAX_BASELINES: usize = 8;

fn timed_out() -> IdeError {
    IdeError::new(ErrorKind::TimedOut, "TypeScript rename check timed out")
}

fn remaining(deadline: Instant) -> IdeResult<Duration> {
    let now = Instant::now();
    if now >= deadline { Err(timed_out()) } else { Ok(deadline - now) }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct TsError {
    path: PathBuf,
    /// 0-based.
    line: u32,
    /// 0-based UTF-16 column.
    column: u32,
    code: Option<String>,
    message: String,
}

#[derive(Deserialize)]
struct TsLocation {
    line: u32,
    offset: u32,
}

#[derive(Deserialize)]
struct TsDiagnostic {
    start: Option<TsLocation>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    code: Option<Value>,
    #[serde(default)]
    category: Option<String>,
}

/// A file a rename changes: its text before the rename and as renamed.
#[derive(Clone, Debug)]
pub(crate) struct BaselineFile {
    path: PathBuf,
    original: String,
    new_text: String,
}

/// A rename captured before its edit was applied, waiting for the post-rename check.
#[derive(Clone, Debug)]
pub(crate) struct PendingBaseline {
    pub(crate) files: Vec<BaselineFile>,
    pub(crate) created: Instant,
}

impl LspManager {
    /// Captures the text of every file `edit` changes, before the rename is
    /// applied. Only the project's own `vtsls` tsserver is used; other servers
    /// and languages are ignored.
    pub async fn rename_baseline(&self, doc: DocId, edit: WorkspaceEdit) -> IdeResult<RenameCheckBaseline> {
        let snap = self.snapshot(doc)?;
        let servers: Vec<_> = snap.servers.iter().filter(|s| s.config.tsserver_project).cloned().collect();
        let targets =
            self.doc_ready_now_targets(&snap, &servers, |c| c.commands().iter().any(|command| command == COMMAND));
        if targets.is_empty() {
            return Err(IdeError::unavailable("TypeScript rename check needs the vtsls TypeScript language server"));
        }
        if edit.files.iter().any(|file| !matches!(file, FileEdit::Edit { .. })) {
            return Err(IdeError::unavailable("TypeScript rename check only handles text edits"));
        }
        let files = self.baseline_files(&edit).await?;
        let token = self.rename_baseline_next.fetch_add(1, Ordering::Relaxed);
        let now = Instant::now();
        let mut baselines = self.rename_baselines.lock();
        baselines.retain(|_, baseline| now.duration_since(baseline.created) < BASELINE_AGE);
        while baselines.len() >= MAX_BASELINES {
            let Some(oldest) = baselines.iter().min_by_key(|(_, baseline)| baseline.created).map(|(key, _)| *key)
            else {
                break;
            };
            baselines.remove(&oldest);
        }
        baselines.insert(token, PendingBaseline { files, created: now });
        Ok(RenameCheckBaseline { token })
    }

    /// After the rename `token` was captured for has been applied, returns the
    /// errors it added. Leaves tsserver holding the current text again.
    pub async fn rename_check_after(&self, doc: DocId, token: u32) -> IdeResult<RenameCheck> {
        let baseline = {
            let mut baselines = self.rename_baselines.lock();
            baselines.remove(&token)
        };
        let Some(baseline) = baseline else {
            return Err(IdeError::unavailable("the TypeScript rename baseline is no longer available"));
        };
        if baseline.files.is_empty() {
            return Ok(RenameCheck::default());
        }
        let cancel = CancellationToken::new();
        let deadline = Instant::now() + CHECK_TIMEOUT;
        let snap = self.snapshot(doc)?;
        let servers: Vec<_> = snap.servers.iter().filter(|s| s.config.tsserver_project).cloned().collect();
        let targets =
            self.doc_ready_now_targets(&snap, &servers, |c| c.commands().iter().any(|command| command == COMMAND));
        let Some(t) = targets.first().cloned() else {
            return Err(IdeError::unavailable("TypeScript rename check needs the vtsls TypeScript language server"));
        };
        let current = self.current_texts(&baseline.files).await?;
        if let Some(path) = changed_file(&baseline.files, &current) {
            return Err(changed_error(path));
        }

        let mut project_files = self.project_files(&t, &snap.path, deadline, &cancel).await?;
        for file in &baseline.files {
            if !project_files.contains(&file.path) {
                project_files.push(file.path.clone());
            }
        }
        let after = self.diagnostics_for(&t, &project_files, deadline, &cancel).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // Text typed while the diagnostics were collected: they no longer tell what the rename did.
        if let Some(path) = changed_file(&baseline.files, &self.current_texts(&baseline.files).await?) {
            return Err(changed_error(path));
        }
        // Do not start changing tsserver's memory unless there is time to put the
        // current text back well within the timeout.
        let timeout = remaining(deadline)?;
        if timeout < MIN_REVERT_TIME {
            return Err(timed_out());
        }
        let opened: Vec<bool> = {
            let docs = self.docs.lock();
            baseline.files.iter().map(|file| text_on_target(&docs, &t, &file.path).is_some()).collect()
        };
        // Files open in the editor keep reporting: an edit or Undo right after the check must reach Problems.
        let held: Vec<PathBuf> =
            baseline.files.iter().zip(&opened).filter(|(_, open)| !**open).map(|(file, _)| file.path.clone()).collect();
        for path in &held {
            t.server.hold_transient(path, t.run.generation);
        }
        if let Err(error) = self.ts_update_open(&t, revert_update(&baseline.files), timeout).await {
            self.release_trial(&t, &held);
            // The revert may or may not have reached tsserver; a restart drops it.
            let _ = self.restart(t.server.id).await;
            return Err(error);
        }
        let before = self.diagnostics_for(&t, &project_files, deadline, &cancel).await;
        let restored = self.restore_after_check(&t, &baseline.files, &opened).await;
        self.release_trial(&t, &held);
        if restored.is_err() {
            // The original text may still be in tsserver; a restart drops it.
            let _ = self.restart(t.server.id).await;
        } else {
            self.request_diagnostics(&t);
        }
        let before = before?;
        restored?;
        if let Some(path) = changed_file(&baseline.files, &self.current_texts(&baseline.files).await?) {
            return Err(changed_error(path));
        }
        Ok(RenameCheck { errors: new_errors(&before, &after) })
    }

    fn release_trial(&self, t: &Target, paths: &[PathBuf]) {
        for path in paths {
            // No didClose: the files were opened/changed through tsserver requests,
            // not LSP documents. Only the diagnostics hold is dropped.
            t.server.release_transient(path, t.run.generation);
        }
    }

    /// Has vtsls diagnose its open files again: what it reported while tsserver held the original
    /// text may be missing errors. A `didChange` without changes does that and leaves the text alone.
    fn request_diagnostics(&self, t: &Target) {
        for d in self.docs.lock().values().filter(|d| is_open_on(d, t)) {
            let params = json!({ "textDocument": { "uri": d.uri, "version": d.version }, "contentChanges": [] });
            if let Err(e) = t.run.peer.notify("textDocument/didChange", params) {
                tracing::debug!("{}: didChange: {e}", t.server.name);
            }
        }
    }

    /// Original and renamed text of every file the edit changes.
    async fn baseline_files(&self, edit: &WorkspaceEdit) -> IdeResult<Vec<BaselineFile>> {
        let open: Vec<(PathBuf, PathBuf, String)> = self
            .docs
            .lock()
            .values()
            .map(|d| (d.path.clone(), d.canonical.clone(), d.text.as_str().to_owned()))
            .collect();
        let mut out = Vec::new();
        for file in &edit.files {
            let FileEdit::Edit { path, edits, .. } = file else { continue };
            let path: &Path = path.as_ref();
            let known = open
                .iter()
                .find(|(open_path, canonical, _)| open_path.as_path() == path || canonical.as_path() == path)
                .or_else(|| {
                    ide_core::canonicalize(path)
                        .ok()
                        .and_then(|canonical| open.iter().find(|(_, open_canonical, _)| *open_canonical == canonical))
                });
            let original = match known {
                Some((_, _, text)) => text.clone(),
                None => {
                    let read_path = path.to_owned();
                    tokio::task::spawn_blocking(move || std::fs::read_to_string(&read_path))
                        .await
                        .map_err(|e| IdeError::internal(e.to_string()))?
                        .map_err(|e| IdeError::unavailable(format!("couldn't read {}: {e}", path.display())))?
                }
            };
            let Some(new_text) = apply_edits_to_text(&original, edits) else {
                return Err(IdeError::invalid(format!("rename edit doesn't apply to {}", path.display())));
            };
            if new_text != original {
                out.push(BaselineFile { path: path.to_owned(), original, new_text });
            }
        }
        Ok(out)
    }

    async fn current_texts(&self, files: &[BaselineFile]) -> IdeResult<Vec<String>> {
        let open: Vec<(PathBuf, PathBuf, String)> = self
            .docs
            .lock()
            .values()
            .map(|d| (d.path.clone(), d.canonical.clone(), d.text.as_str().to_owned()))
            .collect();
        let mut out = Vec::with_capacity(files.len());
        for file in files {
            if let Some((_, _, text)) = open
                .iter()
                .find(|(path, canonical, _)| {
                    path.as_path() == file.path.as_path() || canonical.as_path() == file.path.as_path()
                })
                .or_else(|| {
                    ide_core::canonicalize(&file.path)
                        .ok()
                        .and_then(|canonical| open.iter().find(|(_, open_canonical, _)| *open_canonical == canonical))
                })
            {
                out.push(text.clone());
                continue;
            }
            let read_path = file.path.clone();
            let text = tokio::task::spawn_blocking(move || std::fs::read_to_string(&read_path))
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?
                .map_err(|e| IdeError::unavailable(format!("couldn't read {}: {e}", file.path.display())))?;
            out.push(text);
        }
        Ok(out)
    }

    /// Gives tsserver the editor's text of its open files again and closes the files the check opened,
    /// those not `opened` in the editor before it.
    async fn restore_after_check(&self, t: &Target, files: &[BaselineFile], opened: &[bool]) -> IdeResult<()> {
        const METHOD: &str = "workspace/executeCommand";
        let request = |command: &str, args: Value| {
            t.run.peer.request::<_, Value>(METHOD, json!({ "command": COMMAND, "arguments": [command, args] }), None)
        };
        let (mut sent, first) = {
            // Typed text and opened files are sent under this lock: they reach vtsls either before these
            // requests or after them. Only `didClose` is sent just after the lock is released.
            let docs = self.docs.lock();
            let latest: Vec<Option<&str>> = files.iter().map(|file| text_on_target(&docs, t, &file.path)).collect();
            let close = files.iter().zip(opened).zip(&latest).filter(|((_, opened), text)| !**opened && text.is_none());
            let close: Vec<&PathBuf> = close.map(|((file, _), _)| &file.path).collect();
            let mut sent = Box::pin(futures::future::join3(
                // vtsls passes what the editor sent on before any request but `updateOpen`. Left until after
                // that, typed text would be inserted a second time.
                request("status", json!({})),
                request("updateOpen", restore_update(files, opened, &latest)),
                // Closing a file that isn't open fails an assertion in tsserver and ends vtsls; an editor may
                // have opened and closed one of these. The request before has opened them all.
                request("updateOpen", json!({ "closedFiles": close })),
            ));
            // The first poll writes the requests; the answers are awaited below.
            let first = sent.as_mut().poll(&mut Context::from_waker(Waker::noop()));
            (sent, first)
        };
        let (status, text, close) = match first {
            Poll::Ready(answers) => answers,
            Poll::Pending => tokio::time::timeout(RESTORE_TIMEOUT, &mut sent).await.map_err(|_| timed_out())?,
        };
        for answer in [status, text, close] {
            let answer = answer.map_err(|e| rpc_err(&t.server.name, METHOD, e))?;
            if answer.get("success").and_then(Value::as_bool) == Some(false) {
                return Err(IdeError::unavailable("tsserver couldn't put the text back after the rename check"));
            }
        }
        Ok(())
    }

    async fn project_files(
        &self,
        t: &Target,
        anchor: &Path,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<PathBuf>> {
        let args = json!({ "file": anchor, "needFileNameList": true });
        let body = self.ts_command(t, "projectInfo", args, cancel, remaining(deadline)?).await?;
        let Some(names) = body.get("fileNames").and_then(Value::as_array) else {
            return Err(IdeError::unavailable("tsserver returned no project files"));
        };
        let mut files: Vec<PathBuf> =
            names.iter().filter_map(Value::as_str).map(PathBuf::from).filter(|path| is_project_source(path)).collect();
        files.sort();
        files.dedup();
        Ok(files)
    }

    async fn diagnostics_for(
        &self,
        t: &Target,
        files: &[PathBuf],
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<TsError>> {
        let collect = futures::stream::iter(files.iter().cloned().map(|path| async move {
            let mut errors = Vec::new();
            for command in ["semanticDiagnosticsSync", "syntacticDiagnosticsSync"] {
                let timeout = remaining(deadline)?;
                let body = self.ts_command(t, command, json!({ "file": &path }), cancel, timeout).await?;
                errors.extend(parse_ts_errors(&path, &body));
            }
            Ok::<_, IdeError>(errors)
        }))
        .buffer_unordered(DIAGNOSTIC_CONCURRENCY)
        .collect::<Vec<_>>();
        let errors = tokio::select! {
            results = collect => {
                let mut out = Vec::new();
                for result in results {
                    out.extend(result?);
                }
                out
            }
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            () = tokio::time::sleep_until(deadline) => return Err(timed_out()),
        };
        Ok(errors)
    }

    async fn ts_command(
        &self,
        t: &Target,
        command: &str,
        args: Value,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> IdeResult<Value> {
        let params = json!({ "command": COMMAND, "arguments": [command, args] });
        let result: Value = self.call(t, "workspace/executeCommand", params, Some(cancel), timeout).await?;
        ts_body(&result).cloned().ok_or_else(|| IdeError::unavailable(format!("tsserver {command} failed")))
    }

    async fn ts_update_open(&self, t: &Target, args: Value, timeout: Duration) -> IdeResult<()> {
        let params = json!({ "command": COMMAND, "arguments": ["updateOpen", args] });
        let result: Value = self.call(t, "workspace/executeCommand", params, None, timeout).await?;
        if result.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(IdeError::unavailable("tsserver couldn't apply the rename check text"));
        }
        Ok(())
    }
}

/// The text of the file at `path` if an editor has it open on the server.
fn text_on_target<'a>(docs: &'a HashMap<DocId, DocState>, t: &Target, path: &Path) -> Option<&'a str> {
    let d = docs.values().find(|d| (d.path == path || d.canonical == path) && is_open_on(d, t))?;
    Some(d.text.as_str())
}

fn is_open_on(d: &DocState, t: &Target) -> bool {
    d.servers.iter().any(|a| a.server.id == t.server.id && a.opened_gen == Some(t.run.generation))
}

fn ts_body(result: &Value) -> Option<&Value> {
    if result.get("success").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    Some(result.get("body").or_else(|| result.get("response")).unwrap_or(result))
}

fn code_string(code: Option<Value>) -> Option<String> {
    match code? {
        Value::Null => None,
        Value::String(s) => Some(s),
        other => Some(other.to_string()),
    }
}

fn parse_ts_errors(path: &Path, body: &Value) -> Vec<TsError> {
    let Some(items) = body.as_array() else { return Vec::new() };
    items
        .iter()
        .filter_map(|item| {
            let diagnostic: TsDiagnostic = serde_json::from_value(item.clone()).ok()?;
            if diagnostic.category.as_deref() != Some("error") {
                return None;
            }
            let start = diagnostic.start?;
            let message = diagnostic.text.or(diagnostic.message).unwrap_or_default();
            Some(TsError {
                path: path.to_owned(),
                line: start.line.saturating_sub(1),
                column: start.offset.saturating_sub(1),
                code: code_string(diagnostic.code),
                message,
            })
        })
        .collect()
}

/// The first file whose `current` text is no longer the renamed one.
fn changed_file<'a>(files: &'a [BaselineFile], current: &[String]) -> Option<&'a Path> {
    files.iter().zip(current).find(|(file, text)| **text != file.new_text).map(|(file, _)| file.path.as_path())
}

fn changed_error(path: &Path) -> IdeError {
    IdeError::unavailable(format!("{} changed after the rename was applied", path.display()))
}

/// Errors of `after` that `before` lacks. A rename keeps the lines but moves columns and changes the
/// names in messages, even the code when the message suggested the old name, so the errors of a line
/// are only counted.
fn new_errors(before: &[TsError], after: &[TsError]) -> Vec<RenameCheckError> {
    let mut counts: HashMap<(&Path, u32), usize> = HashMap::new();
    for error in before.iter().collect::<BTreeSet<_>>() {
        *counts.entry((&error.path, error.line)).or_default() += 1;
    }
    let mut out = Vec::new();
    for error in after.iter().collect::<BTreeSet<_>>() {
        match counts.get_mut(&(error.path.as_path(), error.line)) {
            Some(count) if *count > 0 => *count -= 1,
            _ => out.push(RenameCheckError {
                path: IpcPath::from(error.path.clone()),
                line: error.line,
                message: error.message.clone(),
                code: error.code.clone(),
            }),
        }
    }
    out
}

/// TypeScript or JavaScript source that tsserver diagnoses by file.
fn is_ts_source(path: &Path) -> bool {
    matches!(script_kind(path), Some("TS" | "TSX" | "JS" | "JSX"))
}

/// A project's own source: not a library under `node_modules`.
fn is_project_source(path: &Path) -> bool {
    is_ts_source(path)
        && !path
            .components()
            .any(|component| matches!(component, Component::Normal(name) if name.eq_ignore_ascii_case("node_modules")))
}

/// `text` with `edits` applied, or `None` when they overlap or are inverted.
fn apply_edits_to_text(text: &str, edits: &[TextEdit]) -> Option<String> {
    if edits.is_empty() {
        return Some(text.to_owned());
    }
    let doc = crate::text::DocText::new(text);
    let mut ranges: Vec<(usize, usize, usize)> = Vec::with_capacity(edits.len());
    for (index, edit) in edits.iter().enumerate() {
        if edit.range.start > edit.range.end {
            return None;
        }
        let from = doc.byte_offset(edit.range.start);
        let to = doc.byte_offset(edit.range.end);
        if from > to || to > text.len() {
            return None;
        }
        ranges.push((from, to, index));
    }
    ranges.sort_unstable_by_key(|&(from, to, index)| (from, to, index));
    for pair in ranges.windows(2) {
        if pair[0].1 > pair[1].0 {
            return None;
        }
    }
    let mut out = text.to_owned();
    for (from, to, index) in ranges.into_iter().rev() {
        out.replace_range(from..to, &edits[index].new_text);
    }
    Some(out)
}

fn script_kind(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "ts" | "mts" | "cts" => Some("TS"),
        "tsx" => Some("TSX"),
        "js" | "mjs" | "cjs" => Some("JS"),
        "jsx" => Some("JSX"),
        "json" => Some("JSON"),
        _ => None,
    }
}

/// An `openFiles` entry of tsserver's `updateOpen`: replaces the whole text of a file, open or not.
fn open_file(path: &Path, text: &str) -> Value {
    let mut entry = json!({ "file": path, "fileContent": text });
    if let Some(kind) = script_kind(path) {
        entry["scriptKindName"] = json!(kind);
    }
    entry
}

/// `updateOpen` arguments reverting the rename in tsserver's memory; files closed in the editor are
/// opened for the check.
fn revert_update(files: &[BaselineFile]) -> Value {
    json!({ "openFiles": files.iter().map(|file| open_file(&file.path, &file.original)).collect::<Vec<_>>() })
}

/// `updateOpen` arguments after the check: files open in the editor get their `latest` text back, the
/// ones the check opened the renamed text. A file closed in the editor meanwhile is closed in tsserver too.
fn restore_update(files: &[BaselineFile], opened: &[bool], latest: &[Option<&str>]) -> Value {
    let mut open_files = Vec::new();
    for ((file, opened), latest) in files.iter().zip(opened).zip(latest) {
        match latest {
            Some(text) => open_files.push(open_file(&file.path, text)),
            None if !opened => open_files.push(open_file(&file.path, &file.new_text)),
            None => {}
        }
    }
    json!({ "openFiles": open_files })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Pos, Range};

    fn edit(start: (u32, u32), end: (u32, u32), text: &str) -> TextEdit {
        TextEdit { range: Range::new(Pos::new(start.0, start.1), Pos::new(end.0, end.1)), new_text: text.into() }
    }

    #[test]
    fn applies_utf16_edits_in_any_order() {
        let text = "const telephone = 1;\nconst a = telephone;";
        let edits = vec![edit((1, 10), (1, 19), "phone"), edit((0, 6), (0, 15), "phone")];
        let applied = apply_edits_to_text(text, &edits).unwrap();
        assert_eq!(applied, "const phone = 1;\nconst a = phone;");
        let astral = "const 😀x = 1; const y = x;";
        let edits = vec![edit((0, 25), (0, 26), "z")];
        assert_eq!(apply_edits_to_text(astral, &edits).unwrap(), "const 😀x = 1; const y = z;");
    }

    #[test]
    fn rejects_overlapping_and_inverted_edits() {
        let text = "abcdef";
        assert!(apply_edits_to_text(text, &[edit((0, 0), (0, 3), "x"), edit((0, 2), (0, 4), "y")]).is_none());
        assert!(apply_edits_to_text(text, &[edit((0, 4), (0, 2), "x")]).is_none());
    }

    #[test]
    fn keeps_only_errors_the_rename_adds() {
        let body = json!([
            { "start": { "line": 5, "offset": 3 }, "end": { "line": 5, "offset": 9 },
              "text": "Conversion of type", "code": 2352, "category": "error" },
            { "start": { "line": 2, "offset": 1 }, "end": { "line": 2, "offset": 2 },
              "text": "Unused variable", "code": 6133, "category": "warning" }
        ]);
        let path = PathBuf::from("/p/a.ts");
        let before = parse_ts_errors(&path, &json!([]));
        let after = parse_ts_errors(&path, &body);
        assert_eq!(after.len(), 1);
        let new = new_errors(&before, &after);
        assert_eq!(new.len(), 1);
        assert_eq!(new[0].line, 4);
        assert_eq!(new[0].message, "Conversion of type");
        assert_eq!(new[0].code.as_deref(), Some("2352"));
        assert!(new_errors(&after, &after).is_empty(), "existing errors are not new");
    }

    #[test]
    fn skips_node_modules_library_files() {
        assert!(is_project_source(Path::new("/p/src/a.ts")));
        assert!(is_project_source(Path::new("/p/src/A.tsx")));
        assert!(!is_project_source(Path::new("/p/node_modules/pkg/index.d.ts")));
        #[cfg(windows)]
        assert!(!is_project_source(Path::new(r"C:\p\NODE_MODULES\pkg\index.js")));
        assert!(!is_project_source(Path::new("/p/src/a.css")));
    }

    #[test]
    fn an_error_that_names_the_symbol_is_not_new_after_the_rename() {
        let error = |column: u32, name: &str| TsError {
            path: "/p/a.ts".into(),
            line: 3,
            column,
            code: Some("2551".into()),
            message: format!("Property '{name}' does not exist on type 'Owner'."),
        };
        assert!(new_errors(&[error(9, "telephone")], &[error(5, "phone")]).is_empty());
        assert_eq!(new_errors(&[error(9, "telephone")], &[error(5, "phone"), error(20, "phone")]).len(), 1);
    }

    #[test]
    fn puts_whole_texts_back() {
        let file = |path: &str, original: &str, new_text: &str| BaselineFile {
            path: path.into(),
            original: original.into(),
            new_text: new_text.into(),
        };
        let files = [
            file("/p/open.ts", "let telephone = 1;", "let phone = 1;"),
            file("/p/closed.tsx", "telephone();", "phone();"),
        ];
        let ts = |text: &str| json!({ "file": "/p/open.ts", "fileContent": text, "scriptKindName": "TS" });
        let tsx = |text: &str| json!({ "file": "/p/closed.tsx", "fileContent": text, "scriptKindName": "TSX" });
        assert_eq!(revert_update(&files), json!({ "openFiles": [ts("let telephone = 1;"), tsx("telephone();")] }));
        assert_eq!(
            restore_update(&files, &[true, false], &[Some("let phone = 12;"), None]),
            json!({ "openFiles": [ts("let phone = 12;"), tsx("phone();")] })
        );
    }
}

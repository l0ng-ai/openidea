//! TypeScript rename error check: after a rename is applied, compares the
//! project's errors with those from before it by temporarily putting the
//! renamed files back to their original text in tsserver's memory.
//!
//! A rename captures its original and renamed text before the edit is applied
//! (`rename_baseline`). Once the edit is applied, `rename_check_after` collects
//! the post-rename diagnostics, briefly reverts the edited files through
//! tsserver's `updateOpen` (without touching editor documents), collects the
//! earlier diagnostics and puts the current text back. A failed or timed-out
//! check is reported as an error to the caller, which stays silent.

use crate::ts_file_moves::COMMAND;
use crate::types::{RenameCheck, RenameCheckBaseline, RenameCheckError};
use crate::{LspManager, Target};
use futures::StreamExt;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, FileEdit, IdeError, IdeResult, IpcPath, TextEdit, WorkspaceEdit};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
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
        for (file, text) in baseline.files.iter().zip(&current) {
            if text != &file.new_text {
                return Err(IdeError::unavailable(format!(
                    "{} changed after the rename was applied",
                    file.path.display()
                )));
            }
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
        // Edits typed while the diagnostics were collected make the recorded text
        // stale: a full-text revert computed from it would leave the typed text
        // behind in tsserver. Leave tsserver untouched and stay silent instead.
        let current = self.current_texts(&baseline.files).await?;
        if let Some(path) = renamed_text_changed(&baseline.files, &current) {
            return Err(IdeError::unavailable(format!(
                "{} changed while the rename check was running",
                path.display()
            )));
        }
        // Do not start changing tsserver's memory unless there is time to put the
        // current text back well within the timeout.
        let timeout = remaining(deadline)?;
        if timeout < MIN_REVERT_TIME {
            return Err(timed_out());
        }
        let opened: Vec<bool> = baseline.files.iter().map(|file| self.opened_on_target(&t, &file.path)).collect();
        // Only files this check opens transiently are held: their whole-file
        // diagnostics must not reach Problems. User-open files keep receiving
        // diagnostics (an edit or Undo during or right after the check would
        // otherwise be dropped for TRANSIENT_GRACE).
        let held = transient_hold_paths(&baseline.files, &opened);
        for path in &held {
            t.server.hold_transient(path, t.run.generation);
        }
        if let Err(error) = self.ts_update_open(&t, revert_update(&baseline.files, &opened), timeout).await {
            self.release_trial(&t, &held);
            // The revert may or may not have reached tsserver; a restart drops it.
            let _ = self.restart(t.server.id).await;
            return Err(error);
        }
        let before = self.diagnostics_for(&t, &project_files, deadline, &cancel).await;
        // A user-open file edited while tsserver held the original text may have
        // received a `didChange` for the renamed text on top of it. Restart so
        // tsserver drops that text instead of restoring over a mixed copy.
        let latest = self.current_texts(&baseline.files).await;
        let edited_during_check = match &latest {
            Ok(texts) => opened_file_changed(&baseline.files, &opened, texts).is_some(),
            Err(_) => true,
        };
        if edited_during_check {
            self.release_trial(&t, &held);
            let _ = self.restart(t.server.id).await;
            return Err(IdeError::unavailable("a renamed file changed while the TypeScript rename check was running"));
        }
        let restored = self.restore_after_check(&t, &baseline.files, &opened).await;
        self.release_trial(&t, &held);
        if restored.is_err() {
            // The original text may still be in tsserver; a restart drops it.
            let _ = self.restart(t.server.id).await;
        }
        let before = before?;
        restored?;
        Ok(RenameCheck { errors: new_errors(&before, after) })
    }

    fn release_trial(&self, t: &Target, paths: &[PathBuf]) {
        for path in paths {
            // No didClose: the files were opened/changed through tsserver requests,
            // not LSP documents. Only the diagnostics hold is dropped.
            t.server.release_transient(path, t.run.generation);
        }
    }

    fn opened_on_target(&self, t: &Target, path: &Path) -> bool {
        self.docs.lock().values().any(|d| {
            (d.path == path || d.canonical == path)
                && d.servers
                    .iter()
                    .any(|a| a.server.id == t.server.id && a.opened_gen.is_some_and(|g| g == t.run.generation))
        })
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

    async fn restore_after_check(&self, t: &Target, files: &[BaselineFile], opened: &[bool]) -> IdeResult<()> {
        let open: Vec<(PathBuf, PathBuf, String)> = self
            .docs
            .lock()
            .values()
            .map(|d| (d.path.clone(), d.canonical.clone(), d.text.as_str().to_owned()))
            .collect();
        let latest: Vec<Option<String>> = files
            .iter()
            .map(|file| {
                open.iter()
                    .find(|(path, canonical, _)| {
                        path == &file.path || canonical == &file.path || *canonical == file.path
                    })
                    .map(|(_, _, text)| text.clone())
            })
            .collect();
        let args = restore_update(files, opened, &latest);
        self.ts_update_open(t, args, RESTORE_TIMEOUT).await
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
        if args.as_object().is_some_and(|object| object.is_empty()) {
            return Ok(());
        }
        let params = json!({ "command": COMMAND, "arguments": ["updateOpen", args] });
        let result: Value = self.call(t, "workspace/executeCommand", params, None, timeout).await?;
        if result.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(IdeError::unavailable("tsserver couldn't apply the rename check text"));
        }
        Ok(())
    }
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

fn new_errors(before: &[TsError], after: Vec<TsError>) -> Vec<RenameCheckError> {
    let mut counts: HashMap<TsError, usize> = HashMap::new();
    for error in before {
        *counts.entry(error.clone()).or_default() += 1;
    }
    let mut seen: BTreeSet<TsError> = BTreeSet::new();
    let mut out = Vec::new();
    for error in after {
        if !seen.insert(error.clone()) {
            continue;
        }
        let remaining = counts.get_mut(&error);
        match remaining {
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

/// Paths the check opens transiently in tsserver (files the user does not have
/// open); only their diagnostics are withheld from Problems.
fn transient_hold_paths(files: &[BaselineFile], opened: &[bool]) -> Vec<PathBuf> {
    files.iter().zip(opened).filter(|(_, opened)| !**opened).map(|(file, _)| file.path.clone()).collect()
}

/// First file whose current `text` is no longer the renamed text recorded in
/// its baseline.
fn renamed_text_changed<'a>(files: &'a [BaselineFile], current: &[String]) -> Option<&'a Path> {
    files.iter().zip(current).find(|(file, text)| *text != &file.new_text).map(|(file, _)| file.path.as_path())
}

/// First user-open file edited while the check held the original text.
fn opened_file_changed<'a>(files: &'a [BaselineFile], opened: &[bool], current: &[String]) -> Option<&'a Path> {
    files
        .iter()
        .zip(opened)
        .zip(current)
        .find(|((file, opened), text)| **opened && *text != &file.new_text)
        .map(|((file, _), _)| file.path.as_path())
}

/// tsserver's 1-based UTF-16 end position of `text`.
fn end_position(text: &str) -> (u32, u32) {
    let lines: Vec<&str> = text.split('\n').collect();
    let line = lines.len() as u32;
    let last = lines.last().copied().unwrap_or("");
    (line, last.encode_utf16().count() as u32 + 1)
}

fn full_replace(from: &str, to: &str) -> Value {
    let (line, offset) = end_position(from);
    json!([{
        "start": { "line": 1, "offset": 1 },
        "end": { "line": line, "offset": offset },
        "newText": to,
    }])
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

/// `updateOpen` arguments reverting the rename in tsserver's memory: open
/// documents are changed back with `changedFiles` (`fileName` entries), closed
/// files are transiently opened with their original text.
fn revert_update(files: &[BaselineFile], opened: &[bool]) -> Value {
    let mut open_files = Vec::new();
    let mut changed_files = Vec::new();
    for (index, file) in files.iter().enumerate() {
        if opened.get(index).copied().unwrap_or(false) {
            changed_files.push(json!({
                "fileName": file.path,
                "textChanges": full_replace(&file.new_text, &file.original),
            }));
        } else {
            let mut entry = json!({ "file": file.path, "fileContent": file.original });
            if let Some(kind) = script_kind(&file.path) {
                entry["scriptKindName"] = json!(kind);
            }
            open_files.push(entry);
        }
    }
    let mut args = serde_json::Map::new();
    if !open_files.is_empty() {
        args.insert("openFiles".into(), json!(open_files));
    }
    if !changed_files.is_empty() {
        args.insert("changedFiles".into(), json!(changed_files));
    }
    Value::Object(args)
}

/// `updateOpen` arguments putting the current text back after the in-memory
/// revert: open documents go back to `latest` (or their renamed text), and
/// files this check opened transiently are closed again.
fn restore_update(files: &[BaselineFile], opened: &[bool], latest: &[Option<String>]) -> Value {
    let mut changed_files = Vec::new();
    let mut closed_files = Vec::new();
    for (index, file) in files.iter().enumerate() {
        if opened.get(index).copied().unwrap_or(false) {
            let current = latest.get(index).and_then(|text| text.as_deref()).unwrap_or(&file.new_text);
            if current != file.original {
                changed_files.push(json!({
                    "fileName": file.path,
                    "textChanges": full_replace(&file.original, current),
                }));
            }
        } else {
            closed_files.push(json!(file.path));
        }
    }
    let mut args = serde_json::Map::new();
    if !changed_files.is_empty() {
        args.insert("changedFiles".into(), json!(changed_files));
    }
    if !closed_files.is_empty() {
        args.insert("closedFiles".into(), json!(closed_files));
    }
    Value::Object(args)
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
        let new = new_errors(&before, after.clone());
        assert_eq!(new.len(), 1);
        assert_eq!(new[0].line, 4);
        assert_eq!(new[0].message, "Conversion of type");
        assert_eq!(new[0].code.as_deref(), Some("2352"));
        assert!(new_errors(&after, after.clone()).is_empty(), "existing errors are not new");
    }

    #[test]
    fn skips_node_modules_library_files() {
        assert!(is_project_source(Path::new("/p/src/a.ts")));
        assert!(is_project_source(Path::new("/p/src/A.tsx")));
        assert!(!is_project_source(Path::new("/p/node_modules/pkg/index.d.ts")));
        assert!(!is_project_source(Path::new(r"C:\p\NODE_MODULES\pkg\index.js")));
        assert!(!is_project_source(Path::new("/p/src/a.css")));
    }

    #[test]
    fn skips_the_check_when_a_file_changed_after_the_rename() {
        let files = vec![BaselineFile {
            path: PathBuf::from("/p/a.ts"),
            original: "let a = 1;\n".into(),
            new_text: "let b = 1;\n".into(),
        }];
        let renamed = vec!["let b = 1;\n".to_owned()];
        assert!(renamed_text_changed(&files, &renamed).is_none());
        let typed = vec!["let b = 1;\n// typed while checking\n".to_owned()];
        assert_eq!(renamed_text_changed(&files, &typed), Some(Path::new("/p/a.ts")));
    }

    #[test]
    fn holds_only_files_the_check_opens_transiently() {
        let files = vec![
            BaselineFile { path: PathBuf::from("/p/open.ts"), original: "a".into(), new_text: "b".into() },
            BaselineFile { path: PathBuf::from("/p/closed.tsx"), original: "a".into(), new_text: "b".into() },
        ];
        assert_eq!(transient_hold_paths(&files, &[true, false]), vec![PathBuf::from("/p/closed.tsx")]);
        assert!(transient_hold_paths(&files, &[true, true]).is_empty());
    }

    #[test]
    fn restarts_when_a_user_open_file_is_edited_while_reverted() {
        let files = vec![
            BaselineFile { path: PathBuf::from("/p/open.ts"), original: "a".into(), new_text: "b".into() },
            BaselineFile { path: PathBuf::from("/p/closed.ts"), original: "a".into(), new_text: "b".into() },
        ];
        let opened = [true, false];
        assert!(opened_file_changed(&files, &opened, &["b".to_owned(), "b".to_owned()]).is_none());
        assert_eq!(
            opened_file_changed(&files, &opened, &["b\nnew line".to_owned(), "b".to_owned()]),
            Some(Path::new("/p/open.ts"))
        );
        assert!(opened_file_changed(&files, &opened, &["b".to_owned(), "b\nnew line".to_owned()]).is_none());
    }

    #[test]
    fn builds_update_open_requests_with_file_name_entries() {
        let files = vec![
            BaselineFile {
                path: PathBuf::from("/p/open.ts"),
                original: "let telephone = 1;\n".into(),
                new_text: "let phone = 1;\n".into(),
            },
            BaselineFile {
                path: PathBuf::from("/p/closed.tsx"),
                original: "telephone();".into(),
                new_text: "phone();".into(),
            },
        ];
        let opened = [true, false];
        let revert = revert_update(&files, &opened);
        assert_eq!(revert["changedFiles"][0]["fileName"], json!("/p/open.ts"));
        assert!(revert["changedFiles"][0].get("file").is_none(), "changedFiles entries use fileName");
        assert_eq!(
            revert["changedFiles"][0]["textChanges"][0],
            json!({
                "start": { "line": 1, "offset": 1 },
                "end": { "line": 2, "offset": 1 },
                "newText": "let telephone = 1;\n",
            })
        );
        assert_eq!(revert["openFiles"][0]["file"], json!("/p/closed.tsx"));
        assert_eq!(revert["openFiles"][0]["fileContent"], json!("telephone();"));
        assert_eq!(revert["openFiles"][0]["scriptKindName"], json!("TSX"));

        let restore = restore_update(&files, &opened, &[Some("let phone = 1;\n".into()), None]);
        assert_eq!(restore["changedFiles"][0]["fileName"], json!("/p/open.ts"));
        assert!(restore["changedFiles"][0].get("file").is_none(), "changedFiles entries use fileName");
        assert_eq!(restore["changedFiles"][0]["textChanges"][0]["end"], json!({ "line": 2, "offset": 1 }));
        assert_eq!(restore["changedFiles"][0]["textChanges"][0]["newText"], json!("let phone = 1;\n"));
        assert_eq!(restore["closedFiles"], json!(["/p/closed.tsx"]));
    }
}

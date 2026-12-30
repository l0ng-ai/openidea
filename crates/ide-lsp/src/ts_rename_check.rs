//! TypeScript rename preflight: tries a rename in tsserver's memory, compares
//! the project's errors before and after, and puts the server's text back.
//!
//! The trial speaks to tsserver through vtsls' `typescript.tsserverRequest`
//! (`updateOpen`, `semanticDiagnosticsSync`, `syntacticDiagnosticsSync`)
//! instead of the document layer, so editors never receive the trial text and
//! Problems does not publish its diagnostics.

use crate::ts_file_moves::COMMAND;
use crate::types::{RenameCheck, RenameCheckError};
use crate::{LspManager, Target};
use futures::StreamExt;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, FileEdit, IdeError, IdeResult, IpcPath, TextEdit, WorkspaceEdit};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::time::Instant;

/// Longest the check may take before the preview gives up.
pub(crate) const CHECK_TIMEOUT: Duration = Duration::from_secs(3);
/// Project files diagnosed at the same time.
const DIAGNOSTIC_CONCURRENCY: usize = 8;
/// Restoring the server after a trial must not wait forever.
const RESTORE_TIMEOUT: Duration = Duration::from_secs(5);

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

#[derive(Clone, Debug)]
struct TrialFile {
    path: PathBuf,
    original: String,
    new_text: String,
    /// The server already had this file open as a user document.
    open: bool,
}

impl LspManager {
    /// Checks whether applying `edit` would introduce TypeScript errors, without
    /// changing any open document. Only the project's own `vtsls` tsserver is used;
    /// other servers and languages are ignored.
    pub async fn rename_check(
        &self,
        doc: DocId,
        edit: &WorkspaceEdit,
        cancel: &CancellationToken,
    ) -> IdeResult<RenameCheck> {
        let snap = self.snapshot(doc)?;
        let servers: Vec<_> = snap.servers.iter().filter(|s| s.config.tsserver_project).cloned().collect();
        let targets =
            self.doc_ready_now_targets(&snap, &servers, |c| c.commands().iter().any(|command| command == COMMAND));
        let Some(t) = targets.first().cloned() else {
            return Err(IdeError::unavailable("TypeScript rename check needs the vtsls TypeScript language server"));
        };
        if edit.files.iter().any(|file| !matches!(file, FileEdit::Edit { .. })) {
            return Err(IdeError::unavailable("TypeScript rename check only handles text edits"));
        }
        let files = self.trial_files(&t, edit).await?;
        if files.is_empty() {
            return Ok(RenameCheck::default());
        }

        let deadline = Instant::now() + CHECK_TIMEOUT;
        let mut project_files = self.project_files(&t, &snap.path, deadline, cancel).await?;
        for file in &files {
            if !project_files.contains(&file.path) {
                project_files.push(file.path.clone());
            }
        }
        let before = self.diagnostics_for(&t, &project_files, deadline, cancel).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // The trial request is not cancelled: once sent it must finish so the
        // following restore knows what the server holds.
        let timeout = remaining(deadline)?;
        let trial = trial_update(&files);
        let held: Vec<PathBuf> = files.iter().map(|file| file.path.clone()).collect();
        for path in &held {
            t.server.hold_transient(path, t.run.generation);
        }
        if let Err(error) = self.ts_update_open(&t, trial, timeout).await {
            self.release_trial(&t, &held);
            return Err(error);
        }

        let after = self.diagnostics_for(&t, &project_files, deadline, cancel).await;
        let restored = self.restore_trial(&t, &files).await;
        self.release_trial(&t, &held);
        if restored.is_err() {
            // The trial text may still be in tsserver; a restart drops it.
            let _ = self.restart(t.server.id).await;
        }
        let after = after?;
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

    /// Original and trial text of every file the edit changes.
    async fn trial_files(&self, t: &Target, edit: &WorkspaceEdit) -> IdeResult<Vec<TrialFile>> {
        let open: Vec<(PathBuf, PathBuf, String, bool)> = self
            .docs
            .lock()
            .values()
            .map(|d| {
                let opened = d
                    .servers
                    .iter()
                    .any(|a| a.server.id == t.server.id && a.opened_gen.is_some_and(|g| g == t.run.generation));
                (d.path.clone(), d.canonical.clone(), d.text.as_str().to_owned(), opened)
            })
            .collect();
        let mut out = Vec::new();
        for file in &edit.files {
            let FileEdit::Edit { path, edits, .. } = file else { continue };
            let path: &Path = path.as_ref();
            let known = open
                .iter()
                .find(|(open_path, canonical, _, _)| open_path.as_path() == path || canonical.as_path() == path)
                .or_else(|| {
                    ide_core::canonicalize(path).ok().and_then(|canonical| {
                        open.iter().find(|(_, open_canonical, _, _)| *open_canonical == canonical)
                    })
                });
            let (original, opened) = match known {
                Some((_, _, text, opened)) => (text.clone(), *opened),
                None => {
                    let read_path = path.to_owned();
                    let text = tokio::task::spawn_blocking(move || std::fs::read_to_string(&read_path))
                        .await
                        .map_err(|e| IdeError::internal(e.to_string()))?
                        .map_err(|e| IdeError::unavailable(format!("couldn't read {}: {e}", path.display())))?;
                    (text, false)
                }
            };
            let Some(new_text) = apply_edits_to_text(&original, edits) else {
                return Err(IdeError::invalid(format!("rename edit doesn't apply to {}", path.display())));
            };
            if new_text != original {
                out.push(TrialFile { path: path.to_owned(), original, new_text, open: opened });
            }
        }
        Ok(out)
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
            names.iter().filter_map(Value::as_str).map(PathBuf::from).filter(|path| is_ts_source(path)).collect();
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
        let collect = futures::stream::iter(files.iter().map(|path| async move {
            let mut errors = Vec::new();
            for command in ["semanticDiagnosticsSync", "syntacticDiagnosticsSync"] {
                let timeout = remaining(deadline)?;
                let body = self.ts_command(t, command, json!({ "file": path }), cancel, timeout).await?;
                errors.extend(parse_ts_errors(path, &body));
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
            return Err(IdeError::unavailable("tsserver couldn't apply the trial text"));
        }
        Ok(())
    }

    /// Puts the server's documents back to what the editor shows now. A file the
    /// user edited during the check gets that text; a trial-opened closed file is
    /// closed again.
    async fn restore_trial(&self, t: &Target, files: &[TrialFile]) -> IdeResult<()> {
        let open: Vec<(PathBuf, PathBuf, String, bool)> = self
            .docs
            .lock()
            .values()
            .map(|d| {
                let opened = d
                    .servers
                    .iter()
                    .any(|a| a.server.id == t.server.id && a.opened_gen.is_some_and(|g| g == t.run.generation));
                (d.path.clone(), d.canonical.clone(), d.text.as_str().to_owned(), opened)
            })
            .collect();
        let current: Vec<Option<String>> = files
            .iter()
            .map(|file| {
                open.iter()
                    .find(|(path, canonical, _, opened)| *opened && (path == &file.path || canonical == &file.path))
                    .map(|(_, _, text, _)| text.clone())
            })
            .collect();
        let args = restore_update(files, &current);
        self.ts_update_open(t, args, RESTORE_TIMEOUT).await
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

fn trial_update(files: &[TrialFile]) -> Value {
    let mut open_files = Vec::new();
    let mut changed_files = Vec::new();
    for file in files {
        if file.open {
            changed_files.push(json!({
                "file": file.path,
                "textChanges": full_replace(&file.original, &file.new_text),
            }));
        } else {
            let mut entry = json!({ "file": file.path, "fileContent": file.new_text });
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

/// `updateOpen` arguments undoing the trial: `current[i]` is the text the editor
/// shows now when the file is open on the server, `None` when it is not.
fn restore_update(files: &[TrialFile], current: &[Option<String>]) -> Value {
    let mut changed_files = Vec::new();
    let mut closed_files = Vec::new();
    for (index, file) in files.iter().enumerate() {
        match current.get(index).and_then(|text| text.as_ref()) {
            Some(text) if *text != file.new_text => changed_files.push(json!({
                "file": file.path,
                "textChanges": full_replace(&file.new_text, text),
            })),
            Some(_) => {}
            None => closed_files.push(json!(file.path)),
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
    fn builds_update_open_requests_for_edited_and_trial_opened_files() {
        let files = vec![
            TrialFile {
                path: PathBuf::from("/p/open.ts"),
                original: "let telephone = 1;\n".into(),
                new_text: "let phone = 1;\n".into(),
                open: true,
            },
            TrialFile {
                path: PathBuf::from("/p/closed.tsx"),
                original: "telephone();".into(),
                new_text: "phone();".into(),
                open: false,
            },
        ];
        let trial = trial_update(&files);
        assert_eq!(trial["changedFiles"][0]["file"], json!("/p/open.ts"));
        assert_eq!(
            trial["changedFiles"][0]["textChanges"][0],
            json!({
                "start": { "line": 1, "offset": 1 },
                "end": { "line": 2, "offset": 1 },
                "newText": "let phone = 1;\n",
            })
        );
        assert_eq!(trial["openFiles"][0]["file"], json!("/p/closed.tsx"));
        assert_eq!(trial["openFiles"][0]["fileContent"], json!("phone();"));
        assert_eq!(trial["openFiles"][0]["scriptKindName"], json!("TSX"));

        let restore = restore_update(&files, &[Some("let telephone = 1;\n".into()), None]);
        assert_eq!(restore["changedFiles"][0]["file"], json!("/p/open.ts"));
        assert_eq!(restore["changedFiles"][0]["textChanges"][0]["end"], json!({ "line": 2, "offset": 1 }));
        assert_eq!(restore["closedFiles"], json!(["/p/closed.tsx"]));
    }
}

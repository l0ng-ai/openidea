//! Apply one chosen fix across a scope of files, as one undoable action.

use crate::Host;
use crate::ops::analysis::files_in_scope;
use crate::ops::{Channel, blocking};
use ide_command::command;
use ide_core::{
    CancellationToken, Diagnostic, DocId, FileEdit, IdeError, IdeResult, IpcPath, Range, RequestId, WorkspaceEdit,
};
use ide_lsp::InspectOptions;
use ide_lsp::types::CodeAction;
use ide_search::SearchScope;
use ide_workspace::Documents;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ScopedFixScope {
    File { path: IpcPath },
    Folder { path: IpcPath },
    Project,
    Directories { paths: Vec<IpcPath> },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ScopedFixProgress {
    pub done: u32,
    pub total: u32,
    pub path: Option<IpcPath>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ScopedRenameCandidate {
    pub path: IpcPath,
    pub range: Range,
    pub old_name: String,
    pub new_name: String,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ScopedFixOutcome {
    Applied { fixed: u32, skipped: u32, files_changed: u32 },
    Rename { candidates: Vec<ScopedRenameCandidate>, skipped: u32 },
}

/// Whether two diagnostics are the same inspection rule.
pub(crate) fn same_rule(a: &Diagnostic, b: &Diagnostic) -> bool {
    let Some(code) = a.code.as_deref().filter(|code| !code.is_empty()) else { return false };
    if b.code.as_deref() != Some(code) {
        return false;
    }
    fn producer(d: &Diagnostic) -> Option<&str> {
        d.server.as_deref().or(d.source.as_deref())
    }
    producer(a) == producer(b)
        && (a.source.is_none() || b.source.is_none() || a.source == b.source)
        && (a.server.is_none() || b.server.is_none() || a.server == b.server)
}

/// Whether a candidate action title is the same action as the trigger's title.
pub(crate) fn title_matches(
    trigger_title: &str,
    trigger_text: &str,
    candidate_title: &str,
    candidate_text: &str,
) -> bool {
    if trigger_title == candidate_title {
        return true;
    }
    !trigger_text.is_empty()
        && trigger_title.contains(trigger_text)
        && trigger_title.replace(trigger_text, candidate_text) == candidate_title
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else { return false };
    if !(first == '_' || first.is_alphabetic()) || !chars.all(|c| c == '_' || c.is_alphanumeric()) {
        return false;
    }
    !matches!(
        value,
        "var"
            | "void"
            | "const"
            | "let"
            | "new"
            | "class"
            | "struct"
            | "return"
            | "null"
            | "true"
            | "false"
            | "int"
            | "string"
            | "bool"
            | "if"
            | "else"
            | "for"
            | "while"
            | "switch"
            | "case"
            | "break"
            | "continue"
            | "public"
            | "private"
            | "protected"
            | "static"
            | "readonly"
            | "async"
            | "await"
            | "function"
            | "def"
            | "fn"
            | "type"
            | "auto"
    )
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || ide_core::canonicalize(a).ok().zip(ide_core::canonicalize(b).ok()).is_some_and(|(a, b)| a == b)
}

/// The identifier replacing the trigger symbol in a rename-shaped action edit.
pub(crate) fn identifier_replacement(
    edit: &WorkspaceEdit,
    path: &Path,
    range: Range,
    old_text: &str,
) -> Option<String> {
    for file in &edit.files {
        let FileEdit::Edit { path: edit_path, edits, .. } = file else { continue };
        if !same_path(edit_path.as_ref(), path) {
            continue;
        }
        for edit in edits {
            let overlaps = edit.range.start <= range.end && range.start <= edit.range.end;
            if !overlaps {
                continue;
            }
            let new_text = edit.new_text.trim();
            if new_text != old_text && is_identifier(new_text) {
                return Some(new_text.to_owned());
            }
        }
    }
    None
}

/// Whether an action is a naming/rename quick fix rather than an ordinary edit.
pub(crate) fn is_rename_fix(
    title: &str,
    diagnostic_message: &str,
    edit: &WorkspaceEdit,
    path: &Path,
    range: Range,
    old_text: &str,
) -> bool {
    let text = format!("{title} {diagnostic_message}").to_ascii_lowercase();
    let naming = ["rename", "naming", "name violation", "naming rule", "naming style"]
        .iter()
        .any(|needle| text.contains(needle));
    naming && identifier_replacement(edit, path, range, old_text).is_some()
}

fn slice_range(text: &str, range: Range) -> String {
    let doc = ide_text::Document::new(text);
    let start = doc.pos_to_byte(range.start).min(text.len());
    let end = doc.pos_to_byte(range.end).min(text.len());
    if end < start {
        return String::new();
    }
    text.get(start..end).unwrap_or_default().to_owned()
}

fn diag_key(path: &Path, d: &Diagnostic) -> String {
    format!(
        "{}:{}:{}:{}:{}",
        path.display(),
        d.range.start.line,
        d.range.start.col,
        d.code.as_deref().unwrap_or(""),
        d.message
    )
}

fn edit_paths(edit: &WorkspaceEdit) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for file in &edit.files {
        match file {
            FileEdit::Edit { path, .. } | FileEdit::Create { path, .. } | FileEdit::Delete { path, .. } => {
                out.push(path.to_path_buf())
            }
            FileEdit::Rename { from, to } => {
                out.push(from.to_path_buf());
                out.push(to.to_path_buf());
            }
        }
    }
    out
}

struct Trigger {
    action: CodeAction,
    diagnostic: Diagnostic,
    text: String,
}

async fn open_document(documents: Arc<Documents>, path: PathBuf) -> IdeResult<(DocId, bool)> {
    blocking(move || {
        let already_open = documents.by_path(&path).is_some();
        let doc = documents.open(&path)?.id;
        Ok((doc, !already_open))
    })
    .await
}

async fn close_document(documents: Arc<Documents>, doc: DocId) {
    let _ = blocking(move || {
        documents.close(doc);
        Ok::<(), IdeError>(())
    })
    .await;
}

async fn document_text(documents: Arc<Documents>, doc: DocId) -> IdeResult<String> {
    blocking(move || Ok(documents.text_snapshot(doc)?.text)).await
}

async fn select_action_edit(
    lsp: &ide_lsp::LspManager,
    doc: DocId,
    trigger: &Trigger,
    candidate: &Diagnostic,
    candidate_text: &str,
    cancel: &CancellationToken,
) -> IdeResult<Option<WorkspaceEdit>> {
    let actions = lsp.code_action_query(doc, candidate.range, Vec::new(), cancel.clone()).await?.actions;
    let matching: Vec<_> = actions
        .into_iter()
        .filter(|action| {
            action.server == trigger.action.server
                && action.disabled_reason.is_none()
                && action.command.is_none()
                && title_matches(&trigger.action.title, &trigger.text, &action.title, candidate_text)
        })
        .collect();
    if matching.len() != 1 {
        return Ok(None);
    }
    let mut action = matching.into_iter().next().expect("one action");
    if action.edit.is_none() && action.data.is_some() {
        action = lsp.resolve_code_action(doc, action).await?;
    }
    if action.disabled_reason.is_some() || action.command.is_some() {
        return Ok(None);
    }
    Ok(action.edit.filter(|edit| !edit.files.is_empty()))
}

async fn resolve_scope(
    project: Arc<crate::Project>,
    scope: ScopedFixScope,
    cancel: CancellationToken,
) -> IdeResult<Vec<PathBuf>> {
    blocking(move || {
        let searches: Vec<SearchScope> = match scope {
            ScopedFixScope::File { path } => vec![SearchScope::Files { paths: vec![path] }],
            ScopedFixScope::Folder { path } => vec![SearchScope::Directory { path }],
            ScopedFixScope::Project => vec![SearchScope::Project],
            ScopedFixScope::Directories { paths } => {
                paths.into_iter().map(|path| SearchScope::Directory { path }).collect()
            }
        };
        let mut files: Vec<PathBuf> = Vec::new();
        for search in searches {
            for file in files_in_scope(&project, &search, &cancel)? {
                if project.lsp.serves_path(&file.path) && !files.contains(&file.path) {
                    files.push(file.path);
                }
            }
        }
        files.sort();
        Ok(files)
    })
    .await
}

async fn apply_direct(
    project: Arc<crate::Project>,
    files: Vec<PathBuf>,
    trigger: Trigger,
    cancel: CancellationToken,
    on_progress: Channel<ScopedFixProgress>,
) -> IdeResult<ScopedFixOutcome> {
    let documents = project.documents.clone();
    let lsp = project.lsp.clone();
    let tx = documents.begin_workspace_edit_transaction();
    let total = files.len() as u32;
    let mut fixed = 0u32;
    let mut skipped = 0u32;
    let mut changed_files = HashSet::new();
    let result: IdeResult<()> = async {
        for (index, path) in files.iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let (doc, opened) = open_document(documents.clone(), path.clone()).await?;
            let initial_since = opened.then(Instant::now);
            let per_file: IdeResult<(u32, u32, HashSet<PathBuf>)> = async {
                let mut fixed = 0u32;
                let mut skipped = 0u32;
                let mut changed = HashSet::new();
                let mut skipped_keys = HashSet::new();
                for iteration in 0..100 {
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let since = if iteration == 0 { initial_since } else { Some(Instant::now()) };
                    let Some(diagnostics) =
                        lsp.document_diagnostics(doc, since, InspectOptions::default(), &cancel).await?
                    else {
                        break;
                    };
                    let matching: Vec<_> =
                        diagnostics.into_iter().filter(|d| same_rule(&trigger.diagnostic, d)).collect();
                    if matching.is_empty() {
                        break;
                    }
                    let text = document_text(documents.clone(), doc).await?;
                    let mut chosen: Option<WorkspaceEdit> = None;
                    for d in matching {
                        let key = diag_key(path, &d);
                        if skipped_keys.contains(&key) {
                            continue;
                        }
                        let candidate_text = slice_range(&text, d.range);
                        match select_action_edit(&lsp, doc, &trigger, &d, &candidate_text, &cancel).await {
                            Ok(Some(edit)) => {
                                chosen = Some(edit);
                                break;
                            }
                            Ok(None) => {
                                skipped += 1;
                                skipped_keys.insert(key);
                            }
                            Err(error) if cancel.is_cancelled() => return Err(error),
                            Err(_) => {
                                skipped += 1;
                                skipped_keys.insert(key);
                            }
                        }
                    }
                    let Some(edit) = chosen else { break };
                    for path in edit_paths(&edit) {
                        changed.insert(path);
                    }
                    let docs = documents.clone();
                    let tx = tx.clone();
                    blocking(move || docs.apply_workspace_edit_in_transaction(&tx, &edit)).await?;
                    fixed += 1;
                }
                Ok((fixed, skipped, changed))
            }
            .await;
            if opened {
                close_document(documents.clone(), doc).await;
            }
            let (file_fixed, file_skipped, file_changed) = per_file?;
            fixed += file_fixed;
            skipped += file_skipped;
            changed_files.extend(file_changed);
            let _ = on_progress.send(ScopedFixProgress {
                done: (index + 1) as u32,
                total,
                path: Some(path.clone().into()),
            });
        }
        Ok(())
    }
    .await;
    match result {
        Ok(()) => {
            let docs = documents.clone();
            let tx = tx.clone();
            let _ = blocking(move || docs.commit_workspace_edit_transaction(&tx)).await?;
            Ok(ScopedFixOutcome::Applied { fixed, skipped, files_changed: changed_files.len() as u32 })
        }
        Err(error) => {
            let docs = documents.clone();
            let tx = tx.clone();
            let _ = blocking(move || docs.rollback_workspace_edit_transaction(&tx)).await;
            Err(error)
        }
    }
}

async fn collect_rename_candidates(
    project: Arc<crate::Project>,
    files: Vec<PathBuf>,
    trigger: Trigger,
    cancel: CancellationToken,
    on_progress: Channel<ScopedFixProgress>,
) -> IdeResult<ScopedFixOutcome> {
    let documents = project.documents.clone();
    let lsp = project.lsp.clone();
    let total = files.len() as u32;
    let mut candidates = Vec::new();
    let mut skipped = 0u32;
    for (index, path) in files.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let (doc, opened) = open_document(documents.clone(), path.clone()).await?;
        let initial_since = opened.then(Instant::now);
        let per_file: IdeResult<()> = async {
            let Some(diagnostics) =
                lsp.document_diagnostics(doc, initial_since, InspectOptions::default(), &cancel).await?
            else {
                return Ok(());
            };
            let matching: Vec<_> = diagnostics.into_iter().filter(|d| same_rule(&trigger.diagnostic, d)).collect();
            if matching.is_empty() {
                return Ok(());
            }
            let text = document_text(documents.clone(), doc).await?;
            for d in matching {
                let candidate_text = slice_range(&text, d.range);
                if candidate_text.is_empty() {
                    skipped += 1;
                    continue;
                }
                match select_action_edit(&lsp, doc, &trigger, &d, &candidate_text, &cancel).await {
                    Ok(Some(edit)) => {
                        if let Some(new_name) = identifier_replacement(&edit, path, d.range, &candidate_text) {
                            candidates.push(ScopedRenameCandidate {
                                path: path.clone().into(),
                                range: d.range,
                                old_name: candidate_text,
                                new_name,
                                label: d.message.clone(),
                            });
                        } else {
                            skipped += 1;
                        }
                    }
                    Ok(None) => skipped += 1,
                    Err(error) if cancel.is_cancelled() => return Err(error),
                    Err(_) => skipped += 1,
                }
            }
            Ok(())
        }
        .await;
        if opened {
            close_document(documents.clone(), doc).await;
        }
        per_file?;
        let _ =
            on_progress.send(ScopedFixProgress { done: (index + 1) as u32, total, path: Some(path.clone().into()) });
    }
    candidates.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then_with(|| a.range.start.line.cmp(&b.range.start.line))
            .then_with(|| a.range.start.col.cmp(&b.range.start.col))
    });
    Ok(ScopedFixOutcome::Rename { candidates, skipped })
}

fn empty_if_missing(edit: &Option<WorkspaceEdit>) -> WorkspaceEdit {
    edit.clone().unwrap_or_default()
}

#[command(trust = trusted_file)]
pub async fn lsp_scoped_fix(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    diagnostic: Diagnostic,
    action: CodeAction,
    scope: ScopedFixScope,
    on_progress: Channel<ScopedFixProgress>,
) -> IdeResult<ScopedFixOutcome> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = async {
        if diagnostic.code.as_deref().is_none_or(str::is_empty) {
            return Err(IdeError::invalid("this fix needs a diagnostic code to apply in a scope"));
        }
        if action.disabled_reason.is_some() {
            return Err(IdeError::invalid("this fix is disabled"));
        }
        if action.command.is_some() {
            return Err(IdeError::invalid("this fix needs an interactive command and cannot run in a scope"));
        }
        let documents = project.documents.clone();
        let path = blocking({
            let documents = documents.clone();
            move || Ok::<_, IdeError>(documents.identity(doc)?.0)
        })
        .await?;
        let text = document_text(documents.clone(), doc).await?;
        let trigger_text = slice_range(&text, diagnostic.range);
        let mut trigger_action = action;
        if trigger_action.edit.is_none() && trigger_action.data.is_some() {
            trigger_action = project.lsp.resolve_code_action(doc, trigger_action).await?;
        }
        let trigger_edit = empty_if_missing(&trigger_action.edit);
        let rename_mode = is_rename_fix(
            &trigger_action.title,
            &diagnostic.message,
            &trigger_edit,
            &path,
            diagnostic.range,
            &trigger_text,
        );
        let trigger = Trigger { action: trigger_action, diagnostic, text: trigger_text };
        let files = resolve_scope(project.clone(), scope, cancel.clone()).await?;
        if rename_mode {
            collect_rename_candidates(project, files, trigger, cancel, on_progress).await
        } else {
            apply_direct(project, files, trigger, cancel, on_progress).await
        }
    }
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted_file)]
pub async fn lsp_scoped_fix_renames(
    host: &Host,
    window: &str,
    request: RequestId,
    candidates: Vec<ScopedRenameCandidate>,
    on_progress: Channel<ScopedFixProgress>,
) -> IdeResult<ScopedFixOutcome> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = async {
        let documents = project.documents.clone();
        let tx = documents.begin_workspace_edit_transaction();
        let total = candidates.len() as u32;
        let mut fixed = 0u32;
        let mut skipped = 0u32;
        let mut changed_files = HashSet::new();
        let loop_result: IdeResult<()> = async {
            for (index, candidate) in candidates.iter().enumerate() {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let path = candidate.path.to_path_buf();
                let (doc, opened) = open_document(documents.clone(), path.clone()).await?;
                let per_candidate: IdeResult<Option<Vec<PathBuf>>> = async {
                    let text = document_text(documents.clone(), doc).await?;
                    if slice_range(&text, candidate.range) != candidate.old_name {
                        return Ok(None);
                    }
                    let renamed = crate::ops::lsp::scoped_rename_edit(
                        host,
                        window,
                        doc,
                        candidate.range.start,
                        candidate.new_name.clone(),
                        cancel.clone(),
                    )
                    .await?;
                    if renamed.edit.files.is_empty() {
                        return Ok(None);
                    }
                    let paths = edit_paths(&renamed.edit);
                    let docs = documents.clone();
                    let tx = tx.clone();
                    let edit = renamed.edit.clone();
                    blocking(move || docs.apply_workspace_edit_in_transaction(&tx, &edit)).await?;
                    Ok(Some(paths))
                }
                .await;
                if opened {
                    close_document(documents.clone(), doc).await;
                }
                match per_candidate {
                    Ok(Some(paths)) => {
                        fixed += 1;
                        changed_files.extend(paths);
                    }
                    Ok(None) => skipped += 1,
                    Err(error) if cancel.is_cancelled() => return Err(error),
                    Err(_) => skipped += 1,
                }
                let _ = on_progress.send(ScopedFixProgress {
                    done: (index + 1) as u32,
                    total,
                    path: Some(candidate.path.clone()),
                });
            }
            Ok(())
        }
        .await;
        match loop_result {
            Ok(()) => {
                let docs = documents.clone();
                let tx = tx.clone();
                let _ = blocking(move || docs.commit_workspace_edit_transaction(&tx)).await?;
                Ok(ScopedFixOutcome::Applied { fixed, skipped, files_changed: changed_files.len() as u32 })
            }
            Err(error) => {
                let docs = documents.clone();
                let tx = tx.clone();
                let _ = blocking(move || docs.rollback_workspace_edit_transaction(&tx)).await;
                Err(error)
            }
        }
    }
    .await;
    host.end_request(request);
    result
}

ide_command::domain!(
    scoped_fix:
    lsp_scoped_fix,
    lsp_scoped_fix_renames,
);

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Pos, Severity, TextEdit};

    fn diag(server: &str, source: &str, code: Option<&str>) -> Diagnostic {
        Diagnostic {
            range: Range::default(),
            severity: Severity::Warning,
            message: "message".into(),
            source: Some(source.into()),
            code: code.map(str::to_owned),
            unnecessary: false,
            deprecated: false,
            server: Some(server.into()),
        }
    }

    fn range(line: u32, start: u32, end: u32) -> Range {
        Range::new(Pos::new(line, start), Pos::new(line, end))
    }

    fn replace_edit(range: Range, new_text: &str) -> WorkspaceEdit {
        WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: Path::new("/p/A.cs").into(),
                version: None,
                edits: vec![TextEdit { range, new_text: new_text.into() }],
            }],
            preconditions: Vec::new(),
        }
    }

    #[test]
    fn rule_identity_requires_a_code_and_matching_producer() {
        assert!(same_rule(&diag("mock", "mock", Some("r")), &diag("mock", "mock", Some("r"))));
        assert!(!same_rule(&diag("mock", "mock", Some("r")), &diag("mock", "mock", Some("other"))));
        assert!(!same_rule(&diag("mock", "mock", None), &diag("mock", "mock", None)));
        assert!(!same_rule(&diag("mock", "mock", Some("r")), &diag("other", "mock", Some("r"))));
    }

    #[test]
    fn action_titles_match_exactly_or_with_the_trigger_symbol_substituted() {
        assert!(title_matches("Fix it", "old", "Fix it", "new"));
        assert!(title_matches("Fix name violation: m_old", "m_old", "Fix name violation: m_new", "m_new"));
        assert!(!title_matches("Fix name violation: m_old", "m_old", "Use var", "m_new"));
    }

    #[test]
    fn identifier_replacement_accepts_a_rename_and_rejects_a_keyword_or_unrelated_edit() {
        assert_eq!(
            identifier_replacement(
                &replace_edit(range(0, 4, 7), "m_new"),
                Path::new("/p/A.cs"),
                range(0, 4, 7),
                "m_old"
            ),
            Some("m_new".into())
        );
        assert_eq!(
            identifier_replacement(&replace_edit(range(0, 4, 7), "var"), Path::new("/p/A.cs"), range(0, 4, 7), "old"),
            None
        );
        assert_eq!(
            identifier_replacement(
                &replace_edit(range(0, 4, 7), "two words"),
                Path::new("/p/A.cs"),
                range(0, 4, 7),
                "old"
            ),
            None
        );
        assert_eq!(
            identifier_replacement(&replace_edit(range(0, 9, 12), "new"), Path::new("/p/A.cs"), range(0, 4, 7), "old"),
            None
        );
        assert_eq!(
            identifier_replacement(&replace_edit(range(0, 4, 7), "old"), Path::new("/p/A.cs"), range(0, 4, 7), "old"),
            None
        );
    }

    #[test]
    fn naming_actions_are_rename_fixes_but_ordinary_fixes_are_not() {
        let edit = replace_edit(range(0, 4, 7), "m_new");
        assert!(is_rename_fix(
            "Fix name violation: m_old",
            "Naming rule violation: wrong prefix",
            &edit,
            Path::new("/p/A.cs"),
            range(0, 4, 7),
            "m_old"
        ));
        let ordinary = replace_edit(range(0, 0, 3), "var");
        assert!(!is_rename_fix(
            "Use var",
            "Use preferred var style",
            &ordinary,
            Path::new("/p/A.cs"),
            range(0, 0, 3),
            "int"
        ));
    }
}

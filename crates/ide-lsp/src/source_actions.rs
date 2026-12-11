use crate::convert::Conv;
use crate::text::DocText;
use crate::types::CompletionItem;
use crate::{COMPLETION_TIMEOUT, DEFAULT_TIMEOUT, LspManager, Outcome, Target, convert, scope};
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId, Pos, TextEdit};
use lsp_types as lsp;
use serde_json::json;
use std::path::Path;
use std::sync::Arc;

impl LspManager {
    /// Completion at `pos` in an isolated text snapshot of `path`, such as a breakpoint condition
    /// spliced into its line; the open document and its diagnostics stay untouched.
    pub async fn snapshot_completion(
        &self,
        path: &Path,
        language: &LanguageId,
        text: &str,
        pos: Pos,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<CompletionItem>> {
        let snapshot = scope::snapshot_path(path, "completion")?;
        let targets = self
            .snapshot_targets(path, &snapshot, language, "snapshot completion", |c| c.has("completionProvider"))
            .await?;
        let doc = Arc::new(DocText::new(text));
        let requests = targets.iter().map(|t| {
            let (snapshot, doc) = (&snapshot, &doc);
            async move {
                let mut opened = scope::TransientFiles::empty(self, t);
                opened.hold(snapshot, language, text);
                let params = json!({
                    "textDocument": { "uri": opened.files[0].1 },
                    "position": doc.ide_to_lsp(t.enc(), pos),
                    "context": { "triggerKind": 1 },
                });
                let r = self.call(t, "textDocument/completion", params, Some(cancel), COMPLETION_TIMEOUT).await;
                r.map(|v| {
                    let conv = Conv::new(t.enc(), |_| Some(doc.clone()));
                    let items = convert::parse_completion_response(v).1.into_iter();
                    items.map(|i| convert::completion_item(&conv, path, i, t.server.id)).collect::<Vec<_>>()
                })
            }
        });
        let mut out = Outcome::<Vec<_>>::new();
        for result in futures::future::join_all(requests).await {
            match result {
                Ok(items) => out.value.get_or_insert_with(Vec::new).extend(items),
                Err(error) if cancel.is_cancelled() => return Err(error),
                Err(error) => out.fail(error),
            }
        }
        out.finish(Vec::new())
    }

    /// Reads a source action for an isolated text snapshot. The caller owns the text and applies the edits.
    pub async fn source_action_text(
        &self,
        path: &Path,
        language: &LanguageId,
        text: &str,
        kind: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<TextEdit>> {
        if !kind.starts_with("source.") {
            return Err(IdeError::invalid("a text snapshot requires a source action"));
        }
        let snapshot = scope::snapshot_path(path, "source")?;
        let targets = self
            .snapshot_targets(path, &snapshot, language, "snapshot source actions", |c| c.has("codeActionProvider"))
            .await?;
        let path = snapshot;
        let mut out = Outcome::new();
        for target in &targets {
            match self.snapshot_action(target, &path, language, text, kind, cancel).await {
                Ok(edits) if !edits.is_empty() => return Ok(edits),
                Ok(edits) => out.value = Some(edits),
                Err(error) if cancel.is_cancelled() => return Err(error),
                Err(error) => out.fail(error),
            }
        }
        out.finish(Vec::new())
    }

    async fn snapshot_action(
        &self,
        target: &Target,
        path: &Path,
        language: &LanguageId,
        text: &str,
        kind: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<TextEdit>> {
        let mut opened = scope::TransientFiles::empty(self, target);
        opened.hold(path, language, text);
        let uri = &opened.files[0].1;
        let doc = Arc::new(DocText::new(text));
        let last = doc.line_count() - 1;
        let end = doc.ide_to_lsp(target.enc(), Pos::new(last as u32, doc.line(last).encode_utf16().count() as u32));
        let params = json!({
            "textDocument": { "uri": uri },
            "range": lsp::Range::new(lsp::Position::new(0, 0), end),
            "context": { "diagnostics": [], "only": [kind], "triggerKind": 1 },
        });
        let actions: Option<Vec<lsp::CodeActionOrCommand>> =
            self.call(target, "textDocument/codeAction", params, Some(cancel), DEFAULT_TIMEOUT).await?;
        let (restriction, resolve) = {
            let caps = target.caps();
            (caps.restriction.clone(), caps.has_sub("codeActionProvider", "resolveProvider"))
        };
        let mut actions: Vec<_> = actions
            .unwrap_or_default()
            .into_iter()
            .filter_map(|action| match action {
                lsp::CodeActionOrCommand::CodeAction(action)
                    if action.disabled.is_none()
                        && only_notifies(action.command.as_ref())
                        && action.kind.as_ref().is_some_and(|k| {
                            let value = k.as_str();
                            restriction.keeps_action(Some(value))
                                && (value == kind || value.strip_prefix(kind).is_some_and(|rest| rest.starts_with('.')))
                        }) =>
                {
                    Some(action)
                }
                _ => None,
            })
            .collect();
        actions.sort_by_key(|action| action.is_preferred != Some(true));
        for mut action in actions {
            if action.edit.is_none() && action.data.is_some() && resolve {
                action = self.call(target, "codeAction/resolve", action, Some(cancel), DEFAULT_TIMEOUT).await?;
            }
            if action.disabled.is_none()
                && only_notifies(action.command.as_ref())
                && let Some(edits) = action.edit.and_then(|edit| snapshot_edits(edit, uri))
                && !edits.is_empty()
            {
                return Ok(Conv::new(target.enc(), |_| Some(doc.clone())).text_edits(path, edits));
            }
        }
        Ok(Vec::new())
    }
}

/// Whether an action's command, run after its edit, changes nothing: there is none, or it is a
/// server-internal notification (`_typescript.didOrganizeImports` after vtsls organizes
/// imports). A snapshot can't run commands, so an action needing one is skipped.
fn only_notifies(command: Option<&lsp::Command>) -> bool {
    command.is_none_or(|command| command.command.starts_with('_'))
}

fn snapshot_edits(edit: lsp::WorkspaceEdit, uri: &lsp::Uri) -> Option<Vec<lsp::TextEdit>> {
    match (edit.changes, edit.document_changes) {
        (Some(mut changes), None) if changes.len() == 1 => changes.remove(uri),
        (None, Some(lsp::DocumentChanges::Edits(mut edits))) if edits.len() == 1 => {
            let edit = edits.pop()?;
            if edit.text_document.uri != *uri || edit.text_document.version.is_some_and(|version| version != 0) {
                return None;
            }
            Some(
                edit.edits
                    .into_iter()
                    .map(|edit| match edit {
                        lsp::OneOf::Left(edit) => edit,
                        lsp::OneOf::Right(edit) => edit.text_edit,
                    })
                    .collect(),
            )
        }
        _ => None,
    }
}

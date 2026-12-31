use super::{Channel, blocking};
mod nearest;
mod shorthands;

use crate::Host;
use crate::plugins::{ProviderKind, editor_providers_for as editor_providers};
use ide_command::command;
use ide_core::error::ErrorKind;
use ide_core::{
    CancellationToken, DocId, IdeError, IdeResult, Location, Pos, Range, RequestId, ServerId, TextEdit, WorkspaceEdit,
};
use ide_lsp::types::*;
use ide_plugin::ProviderDocument;
use std::path::Path;

/// Select an embedded server only for point requests; formatting and rename keep the host.
async fn position_document(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<DocId> {
    let lsp = host.project(window)?.lsp.clone();
    lsp.refresh_injections(doc).await?;
    Ok(lsp.injected_document(doc, pos))
}

async fn begin_position_request(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<(DocId, ide_core::CancellationToken)> {
    let cancel = host.begin_request(request);
    let target = tokio::select! {
        result = position_document(host, window, doc, pos) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    match target {
        Ok(target) => Ok((target, cancel)),
        Err(e) => {
            host.end_request(request);
            Err(e)
        }
    }
}

async fn prepare_actions(
    project: std::sync::Arc<crate::Project>,
    doc: DocId,
    version: u32,
    mut actions: Vec<CodeAction>,
) -> IdeResult<Vec<CodeAction>> {
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing code actions; request them again",
            ));
        }
        for action in &mut actions {
            if let Some(edit) = &mut action.edit {
                project.documents.prepare_workspace_edit(edit)?;
            }
        }
        Ok(actions)
    })
    .await
}

/// How long the language server may take before the plugins' items are shown without its own.
const EARLY_COMPLETION: std::time::Duration = std::time::Duration::from_millis(100);

/// Trigger characters the language servers and completion plugins for `doc` declare, so the
/// completion popup follows them (for example Lua's `:` or XIDL's `"`), not only the editor's fixed set.
#[command(trust = trusted_file)]
pub async fn lsp_completion_triggers(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<String>> {
    let project = host.project(window)?;
    let mut triggers = match project.lsp.completion_triggers(doc).await {
        Ok(triggers) => triggers,
        Err(error) if matches!(error.kind, ErrorKind::NotFound | ErrorKind::Unavailable) => Vec::new(),
        Err(error) => return Err(error),
    };
    if let (Some(plugins), Ok(language)) = (crate::plugins::editor_plugin_host(), project.documents.language(doc)) {
        triggers.extend(plugins.completion_triggers(&language.0));
        triggers.sort();
        triggers.dedup();
    }
    Ok(triggers)
}

/// `on_early` receives the plugins' items when the language server is slower than they are; the
/// answer that follows holds them again, merged with the server's.
#[command(trust = trusted_file)]
pub async fn lsp_completion(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    trigger: Option<String>,
    on_early: Channel<CompletionList>,
) -> IdeResult<CompletionList> {
    let early = |mut items: Vec<CompletionItem>| {
        nearest::annotate(host, window, doc, pos.line, &mut items);
        let _ = on_early.send(CompletionList { is_incomplete: true, items });
    };
    let mut list = completion_answer(host, window, request, doc, pos, trigger, early).await?;
    // The relevance order ranks the list client-side; it needs where each candidate is declared,
    // which only the index knows. One lookup for the whole list, not one per candidate.
    nearest::annotate(host, window, doc, pos.line, &mut list.items);
    Ok(list)
}

async fn completion_answer(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    trigger: Option<String>,
    early: impl Fn(Vec<CompletionItem>) + Send + Sync,
) -> IdeResult<CompletionList> {
    let project = host.project(window)?;
    // Typing on in a word whose list only some plugins marked incomplete: ask those plugins
    // again and keep the rest (the language server's list, the other plugins' items).
    let word = project
        .documents
        .line(doc, pos.line)
        .ok()
        .flatten()
        .and_then(|line| CompletionWord::at_line(&line, pos.line, pos.col));
    let resumed = match (&word, trigger.is_none()) {
        (Some(word), true) => project
            .completion_session
            .lock()
            .as_ref()
            .filter(|s| s.resumes(doc, word))
            .map(|s| (s.kept.clone(), s.incomplete.clone())),
        _ => None,
    };
    if let Some((kept, only)) = resumed {
        let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Completion) else {
            *project.completion_session.lock() = None;
            return Ok(CompletionList { is_incomplete: false, items: kept });
        };
        let asked = only.clone();
        let answer = plugin_call(move || plugins.provide_completion_for_editor(&d, pos, None, Some(&asked)))
            .await
            .unwrap_or_default();
        let mut items = kept;
        items.extend(answer.items.into_iter().map(|(plugin, item, data)| plugin_completion(plugin, item, data)));
        let mut session = project.completion_session.lock();
        if let Some(s) = session.as_mut().filter(|s| s.incomplete == only) {
            s.incomplete = answer.incomplete.clone();
        }
        return Ok(CompletionList { is_incomplete: !answer.incomplete.is_empty(), items });
    }
    *project.completion_session.lock() = None;

    let lsp = project.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let resources = super::android_resources::completions(host, window, doc, pos, cancel.clone()).await;
    // Ask the language server and plugin providers concurrently. A cold language server takes
    // seconds; what the plugins already know doesn't wait for it.
    let (mut result, answer) = if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Completion)
    {
        let mut server = std::pin::pin!(lsp.completion(target, pos, trigger.clone(), cancel.clone()));
        let mut plugin = std::pin::pin!(async {
            let ask = move || plugins.provide_completion_for_editor(&d, pos, trigger.as_deref(), None);
            plugin_call(ask).await.unwrap_or_default()
        });
        let (result, answer) = tokio::select! {
            result = &mut server => (result, plugin.await),
            answer = &mut plugin => match tokio::time::timeout(EARLY_COMPLETION, &mut server).await {
                Ok(result) => (result, answer),
                Err(_) => {
                    if !answer.items.is_empty() && !cancel.is_cancelled() {
                        let items = answer.items.iter().cloned();
                        let items = items.map(|(plugin, item, data)| plugin_completion(plugin, item, data));
                        early(resources.iter().cloned().chain(items).collect());
                    }
                    (server.await, answer)
                }
            },
        };
        (result, Some(answer))
    } else {
        (lsp.completion(target, pos, trigger, cancel).await, None)
    };
    host.end_request(request);
    if !resources.is_empty() {
        let mut list = result.unwrap_or(CompletionList { is_incomplete: false, items: Vec::new() });
        list.items.extend(resources);
        result = Ok(list);
    }
    // Plugin providers (`[[contributes.providers]]`) add theirs.
    let Some(answer) = answer else { return result };
    if answer.items.is_empty() && answer.incomplete.is_empty() {
        return if answer.covered {
            Ok(result.unwrap_or(CompletionList { is_incomplete: true, items: Vec::new() }))
        } else {
            result
        };
    }
    let mut list = result.unwrap_or(CompletionList { is_incomplete: false, items: Vec::new() });
    let server_complete = !list.is_incomplete;
    let mut fresh = Vec::new();
    for (id, item, data) in answer.items {
        let incomplete_plugin = answer.incomplete.contains(&id);
        let item = plugin_completion(id, item, data);
        if incomplete_plugin { fresh.push(item) } else { list.items.push(item) }
    }
    if !answer.incomplete.is_empty() {
        // Only a complete server list can be kept; else typing on asks everyone, as before.
        if let (true, Some(word)) = (server_complete, word) {
            *project.completion_session.lock() =
                Some(CompletionSession { doc, word, kept: list.items.clone(), incomplete: answer.incomplete });
        }
        list.is_incomplete = true;
    }
    list.items.extend(fresh);
    Ok(list)
}

/// The word completion is asked in: its line and the line's text before the word.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CompletionWord {
    line: u32,
    before: String,
}

impl CompletionWord {
    /// The identifier ending at `col` of `line` (possibly empty, right after a `.`).
    fn at_line(line: &str, line_number: u32, col: u32) -> Option<Self> {
        let mut col_seen = 0u32;
        let mut end = line.len();
        for (i, c) in line.char_indices() {
            if col_seen >= col {
                end = i;
                break;
            }
            col_seen += c.len_utf16() as u32;
        }
        if col_seen < col {
            return None;
        }
        let head = &line[..end];
        let word_len: usize =
            head.chars().rev().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$').map(char::len_utf8).sum();
        let before = &head[..head.len() - word_len];
        Some(Self { line: line_number, before: before.to_owned() })
    }
}

/// A completion whose list some plugins marked incomplete (API 1.16): while the user types on in
/// the same word, only those plugins are asked again.
pub(crate) struct CompletionSession {
    doc: DocId,
    word: CompletionWord,
    /// The language server's list (complete) and the other plugins' items.
    kept: Vec<CompletionItem>,
    /// The plugins asked again.
    incomplete: std::collections::BTreeSet<String>,
}

impl CompletionSession {
    fn resumes(&self, doc: DocId, word: &CompletionWord) -> bool {
        self.doc == doc && &self.word == word && !self.incomplete.is_empty()
    }
}

/// The plugin host and the document, when some plugin provides `kind`.
pub(crate) fn plugin_providers(
    host: &Host,
    window: &str,
    doc: DocId,
    kind: ProviderKind,
) -> Option<(std::sync::Arc<crate::plugins::PluginHost>, ProviderDocument)> {
    let plugins = crate::plugins::editor_plugin_host()?;
    let project = host.project(window).ok()?;
    let language = project.documents.language(doc).ok()?;
    if !plugins.provides_for(kind, &language.0) {
        return None;
    }
    let snap = project.documents.snapshot(doc).ok()?;
    let d = ProviderDocument {
        path: snap.path.0,
        language: snap.language.0,
        version: u64::from(snap.version),
        text: snap.text,
    };
    Some((plugins, d))
}

/// A call about the document at `path`: a loose file's project is its own folder.
fn plugin_invocation(host: &Host, window: &str, path: &Path) -> ide_plugin::Invocation {
    ide_plugin::Invocation {
        client: Some(window.to_owned()),
        workspace_root: host.project(window).ok().map(|p| p.tool_root(path)),
        ..Default::default()
    }
}

/// Plugin calls block (the plugin's actor thread does the work).
pub(crate) async fn plugin_call<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

fn provider_server<T: Default>(server: IdeResult<T>) -> IdeResult<T> {
    match server {
        Ok(v) => Ok(v),
        Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable) => Ok(T::default()),
        Err(e) => Err(e),
    }
}

fn merge_language_locations(mut server: Vec<Location>, plugin: Vec<ide_plugin::Location>) -> Vec<Location> {
    let mut seen: std::collections::HashSet<_> = server.iter().cloned().collect();
    for l in plugin {
        let loc = Location::file(l.path, l.range);
        if seen.insert(loc.clone()) {
            server.push(loc);
        }
    }
    server
}
fn merge_language_highlights(
    mut server: Vec<Highlight>,
    plugin: Vec<ide_plugin::language_features::Highlight>,
) -> Vec<Highlight> {
    let mut seen: std::collections::HashSet<_> = server.iter().map(|h| h.range).collect();
    for h in plugin {
        if seen.insert(h.range) {
            server.push(Highlight {
                range: h.range,
                kind: match h.kind.as_str() {
                    "read" => HighlightKind::Read,
                    "write" => HighlightKind::Write,
                    _ => HighlightKind::Text,
                },
            });
        }
    }
    server
}

/// Items from plugins (and the host's own Ruff Optimize Imports) carry no server: commands don't apply, and a code
/// action is resolved by the plugin named in its `data` ([`PluginActionRef`]).
pub(crate) const PLUGIN_SERVER: ServerId = ServerId(0);

/// `data` of a plugin's code action whose edits it computes when picked.
#[derive(serde::Serialize, serde::Deserialize)]
struct PluginActionRef {
    plugin: String,
    data: Option<String>,
    /// Opened once the action is applied.
    open: Option<ide_core::IpcPath>,
    /// Listed by the plugin's `file-actions` export, which resolves it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    file: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PluginCompletionRef {
    plugin: String,
    data: String,
}

/// A plugin's `completion-item.kind` (wit/providers.wit lists them).
fn plugin_completion_kind(kind: &str) -> Option<CompletionKind> {
    Some(match kind {
        "text" => CompletionKind::Text,
        "method" => CompletionKind::Method,
        "function" => CompletionKind::Function,
        "constructor" => CompletionKind::Constructor,
        "field" => CompletionKind::Field,
        "variable" => CompletionKind::Variable,
        "class" => CompletionKind::Class,
        "interface" => CompletionKind::Interface,
        "module" => CompletionKind::Module,
        "property" => CompletionKind::Property,
        "unit" => CompletionKind::Unit,
        "value" => CompletionKind::Value,
        "enum" => CompletionKind::Enum,
        "keyword" => CompletionKind::Keyword,
        "snippet" => CompletionKind::Snippet,
        "color" => CompletionKind::Color,
        "file" => CompletionKind::File,
        "reference" => CompletionKind::Reference,
        "folder" => CompletionKind::Folder,
        "enum-member" => CompletionKind::EnumMember,
        "constant" => CompletionKind::Constant,
        "struct" => CompletionKind::Struct,
        "event" => CompletionKind::Event,
        "operator" => CompletionKind::Operator,
        "type-parameter" => CompletionKind::TypeParameter,
        _ => return None,
    })
}

fn completion_kind_to_plugin(kind: CompletionKind) -> &'static str {
    match kind {
        CompletionKind::Text => "text",
        CompletionKind::Method => "method",
        CompletionKind::Function => "function",
        CompletionKind::Constructor => "constructor",
        CompletionKind::Field => "field",
        CompletionKind::Variable => "variable",
        CompletionKind::Class => "class",
        CompletionKind::Interface => "interface",
        CompletionKind::Module => "module",
        CompletionKind::Property => "property",
        CompletionKind::Unit => "unit",
        CompletionKind::Value => "value",
        CompletionKind::Enum => "enum",
        CompletionKind::Keyword => "keyword",
        CompletionKind::Snippet => "snippet",
        CompletionKind::Color => "color",
        CompletionKind::File => "file",
        CompletionKind::Reference => "reference",
        CompletionKind::Folder => "folder",
        CompletionKind::EnumMember => "enum-member",
        CompletionKind::Constant => "constant",
        CompletionKind::Struct => "struct",
        CompletionKind::Event => "event",
        CompletionKind::Operator => "operator",
        CompletionKind::TypeParameter => "type-parameter",
    }
}

fn plugin_completion(plugin: String, item: ide_plugin::CompletionItem, data: Option<String>) -> CompletionItem {
    let kind = item.kind.as_deref().and_then(plugin_completion_kind);
    CompletionItem {
        label: item.label,
        label_detail: None,
        label_description: None,
        detail: item.detail,
        kind,
        documentation: item.documentation.map(|value| Markup { kind: "markdown".into(), value }),
        sort_text: item.sort_text,
        filter_text: item.filter_text,
        preselect: false,
        deprecated: false,
        insert_text: item.insert_text,
        is_snippet: item.snippet,
        replace_range: item.replace,
        replace_range_tab: None,
        additional_edits: item.additional_edits,
        commit_characters: Vec::new(),
        command: None,
        data: data.and_then(|d| serde_json::to_value(PluginCompletionRef { plugin, data: d }).ok()),
        server: PLUGIN_SERVER,
        distance: None,
    }
}

/// Inline (ghost text) suggestions at `pos`; `automatic` when triggered by typing.
#[command(trust = trusted_file)]
pub async fn lsp_inline_completion(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    automatic: bool,
) -> IdeResult<Vec<InlineCompletionItem>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    // Plugins are asked alongside the servers; cancelled (cooperatively) when the
    // editor cancels the request, or when they are late and the servers have some.
    let plugins = plugin_providers(host, window, doc, ProviderKind::InlineCompletion).map(|(plugins, d)| {
        let token = cancel.child_token();
        let asked = token.clone();
        let answer = tokio::task::spawn_blocking(move || {
            let offered = plugins.offers_inline_completion(&d.language);
            (offered, plugins.provide_inline_completion(&d, pos, &asked))
        });
        (answer, token)
    });
    let result = lsp.inline_completion(doc, pos, automatic, cancel.clone()).await;
    let plugin = match plugins {
        Some((answer, token)) if matches!(&result, Ok(items) if !items.is_empty()) => {
            let late = tokio::time::timeout(INLINE_PLUGIN_GRACE, answer).await;
            if late.is_err() {
                token.cancel();
            }
            late.ok().and_then(Result::ok)
        }
        Some((answer, _)) => answer.await.ok(),
        None => None,
    };
    host.end_request(request);
    inline_items(result, plugin)
}

/// How long plugins' ghost text may take after the servers answered with some.
const INLINE_PLUGIN_GRACE: std::time::Duration = std::time::Duration::from_millis(500);

/// The servers' variants, then the plugins' (in provider order) without the
/// ones already listed. When a plugin offers ghost text for the document, "no
/// server supports inline completion" is not returned: the editor would stop
/// asking while typing for 30 s, and a plugin that had nothing this time
/// (cancelled by the next keystroke) may have some next time.
fn inline_items(
    servers: IdeResult<Vec<InlineCompletionItem>>,
    plugin: Option<(bool, Vec<(String, ide_plugin::InlineSuggestion)>)>,
) -> IdeResult<Vec<InlineCompletionItem>> {
    let Some((offered, suggestions)) = plugin else { return servers };
    if suggestions.is_empty() {
        return if offered { provider_server(servers) } else { servers };
    }
    let mut items = servers.unwrap_or_default();
    for (_, s) in suggestions {
        if !items.iter().any(|i| i.insert_text == s.insert_text && i.range == s.replace) {
            items.push(InlineCompletionItem {
                insert_text: s.insert_text,
                range: s.replace,
                filter_text: None,
                command: None,
                server: PLUGIN_SERVER,
            });
        }
    }
    Ok(items)
}

#[command(trust = trusted_file)]
pub async fn lsp_resolve_completion(
    host: &Host,
    window: &str,
    doc: DocId,
    item: CompletionItem,
) -> IdeResult<CompletionItem> {
    if item.server == PLUGIN_SERVER {
        let Some(r) = item.data.clone().and_then(|d| serde_json::from_value::<PluginCompletionRef>(d).ok()) else {
            return Ok(item);
        };
        let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Completion) else {
            return Ok(item);
        };
        let item_ref = ide_plugin::PluginCompletionItemRef {
            item: ide_plugin::CompletionItem {
                label: item.label.clone(),
                detail: item.detail.clone(),
                kind: item.kind.map(completion_kind_to_plugin).map(str::to_owned),
                insert_text: item.insert_text.clone(),
                snippet: item.is_snippet,
                replace: item.replace_range,
                sort_text: item.sort_text.clone(),
                filter_text: item.filter_text.clone(),
                documentation: item.documentation.as_ref().map(|m| m.value.clone()),
                additional_edits: item.additional_edits.clone(),
            },
            data: Some(r.data),
        };
        let plugin = r.plugin.clone();
        let invocation = plugin_invocation(host, window, &d.path);
        let resolved = blocking(move || plugins.resolve_completion_item(&plugin, &d, item_ref, invocation)).await?;
        // Like LSP `completionItem/resolve`: only the details are filled in; what the item inserts
        // stays as listed, since the user may already be choosing it.
        let resolved = plugin_completion(r.plugin, resolved, None);
        return Ok(CompletionItem {
            detail: resolved.detail.or(item.detail),
            documentation: resolved.documentation.or(item.documentation),
            additional_edits: if resolved.additional_edits.is_empty() {
                item.additional_edits
            } else {
                resolved.additional_edits
            },
            // Resolved: nothing left to ask the plugin for.
            data: None,
            ..item
        });
    }
    host.project(window)?.lsp.resolve_completion(doc, item).await
}

#[command(trust = trusted_file)]
pub async fn lsp_hover(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<Hover>> {
    Ok(hover_at(host, window, request, doc, pos, false).await?.0)
}

const MAX_HOVER_APPEND_INPUT: usize = 16 << 10;

/// Mouse quick documentation and, when relevant, the original unmerged
/// markup and its document revision for a later hover append request.
#[command(trust = trusted_file)]
pub async fn lsp_mouse_hover(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<(Option<Hover>, Option<(u32, Markup)>)> {
    hover_at(host, window, request, doc, pos, true).await
}

async fn hover_at(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    allow_append: bool,
) -> IdeResult<(Option<Hover>, Option<(u32, Markup)>)> {
    let project = host.project(window)?;
    let lsp = project.lsp.clone();
    let revision = if allow_append
        && let Some(plugins) = editor_providers(ProviderKind::HoverAppend)
        && let Ok((path, revision)) = project.documents.identity(doc)
        && let Ok(language) = project.documents.language(doc)
        && plugins.has_hover_append(&path, &language.0)
    {
        Some(revision)
    } else {
        None
    };
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    // The append provider is selected for the outer document's language.
    // Don't hand it documentation from an injected language's virtual file.
    let revision = revision.filter(|_| target == doc);
    let (result, hovers) = if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Hover) {
        tokio::join!(lsp.hover(target, pos, cancel), plugin_call(move || plugins.provide_hover(&d, pos)))
    } else {
        (lsp.hover(target, pos, cancel).await, None)
    };
    host.end_request(request);
    let hovers = hovers.unwrap_or_default();
    let server = match result {
        Ok(server) => server,
        Err(e) if !hovers.is_empty() && matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable) => None,
        Err(e) => return Err(e),
    };
    let original = revision.and_then(|revision| {
        server.as_ref().and_then(|hover| {
            let markup = &hover.contents;
            (markup.value.len() <= MAX_HOVER_APPEND_INPUT && !markup.value.trim().is_empty())
                .then(|| (revision, markup.clone()))
        })
    });
    Ok((crate::plugins::merge_hover(server, hovers), original))
}

/// Requests bounded background contributions for a mounted mouse tooltip.
#[command(trust = trusted_file)]
pub async fn lsp_hover_append(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    revision: u32,
    markup: Markup,
) -> IdeResult<Vec<String>> {
    if markup.value.len() > MAX_HOVER_APPEND_INPUT
        || markup.value.trim().is_empty()
        || !matches!(markup.kind.as_str(), "markdown" | "plaintext")
    {
        return Ok(Vec::new());
    }
    let Some(plugins) = editor_providers(ProviderKind::HoverAppend) else {
        return Ok(Vec::new());
    };
    let project = host.project(window)?;
    let (path, current_revision) = project.documents.identity(doc)?;
    if current_revision != revision {
        return Ok(Vec::new());
    }
    let language = project.documents.language(doc)?;
    let invocation = ide_plugin::Invocation {
        workspace_root: Some(project.tool_root(&path)),
        client: Some(window.to_owned()),
        ..Default::default()
    };
    let cancel = host.begin_project_read_request(window, request);
    let answers = plugin_call(move || plugins.provide_hover_append(&path, &language.0, markup, invocation, &cancel))
        .await
        .unwrap_or_default();
    host.end_request(request);
    if project.documents.version(doc).is_ok_and(|current| current == revision) { Ok(answers) } else { Ok(Vec::new()) }
}

#[command(trust = trusted_file)]
pub async fn lsp_signature_help(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Option<SignatureHelp>> {
    let target = position_document(host, window, doc, pos).await?;
    let server = host.project(window)?.lsp.signature_help(target, pos).await;
    if matches!(&server,Ok(Some(h)) if !h.signatures.is_empty()) {
        return server;
    }
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::SignatureHelp) else {
        return server;
    };
    let help = plugin_call(move || plugins.language_signature_help(&d, pos)).await.flatten();
    match help {
        Some(h) => {
            let _ = provider_server(server)?;
            Ok(Some(crate::plugins::language_features::signature_help(h)))
        }
        None => server,
    }
}

/// The XML documentation comment stub for the `///` typed just before `pos` (Roslyn).
#[command(trust = trusted_file)]
pub async fn lsp_doc_comment_stub(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    tab_size: u32,
    insert_spaces: bool,
) -> IdeResult<Option<TextEdit>> {
    host.project(window)?.lsp.doc_comment_stub(doc, pos, tab_size, insert_spaces).await
}

/// The Flutter Property Editor's arguments of the call at `pos`.
#[command(trust = trusted_file)]
pub async fn lsp_editable_arguments(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<EditableArguments>> {
    host.project(window)?.lsp.editable_arguments(doc, pos).await
}

/// Sets an argument of the call at `pos`; the edit reaches the document as the server's
/// `workspace/applyEdit`, undoable like any other.
#[command(trust = trusted_file)]
pub async fn lsp_edit_argument(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    name: String,
    value: Option<ArgumentValue>,
) -> IdeResult<()> {
    host.project(window)?.lsp.edit_argument(doc, pos, name, value).await
}

/// Whether `doc` is a Git revision's blob (a `git-revision:` document).
fn is_revision_document(host: &Host, window: &str, doc: DocId) -> Option<String> {
    let (path, _) = host.project(window).ok()?.documents.identity(doc).ok()?;
    let uri = path.to_string_lossy();
    uri.starts_with("git-revision:").then(|| uri.into_owned())
}

/// The working copy's text of `path`: the open document's (unsaved edits
/// included), else the file on disk.
fn working_text(project: &crate::Project, path: &Path) -> Option<String> {
    project
        .documents
        .text_of(path)
        .or_else(|| std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
}

/// One diff of two texts: maps a line of `from` onto `to`. Built once per
/// request and reused for every line it maps, so answering several targets
/// does not re-run the diff per target.
struct LineMap {
    to: Vec<String>,
    ops: Vec<similar::DiffOp>,
}

impl LineMap {
    fn new(from: &str, to: &str) -> Self {
        let from: Vec<String> = from.lines().map(str::to_owned).collect();
        let to: Vec<String> = to.lines().map(str::to_owned).collect();
        let ops = similar::capture_diff_slices(similar::Algorithm::Myers, &from, &to);
        Self { to, ops }
    }

    /// The line of `to` that corresponds to 0-based `line` of `from`. A line
    /// that only `from` has lands on the line that replaced it.
    fn map(&self, line: u32) -> u32 {
        let target = line as usize;
        let (mut o, mut n) = (0usize, 0usize);
        for op in &self.ops {
            let (old_len, new_len) = (op.old_range().len(), op.new_range().len());
            if target < o + old_len {
                let offset = target - o;
                let mapped = if op.tag() == similar::DiffTag::Equal {
                    n + offset
                } else {
                    n + offset.min(new_len.saturating_sub(1))
                };
                return mapped.min(self.to.len().saturating_sub(1)) as u32;
            }
            o += old_len;
            n += new_len;
        }
        self.to.len().saturating_sub(1) as u32
    }
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The identifier containing `pos` in `text`. `pos.col` is a UTF-16 column,
/// the convention the frontend sends (CodeMirror offsets are UTF-16 too).
fn word_at(text: &str, pos: Pos) -> Option<String> {
    let line = text.split_inclusive('\n').nth(pos.line as usize)?;
    let chars: Vec<char> = line.chars().collect();
    let mut units = 0u32;
    let mut caret = chars.len();
    for (i, ch) in chars.iter().enumerate() {
        if units >= pos.col {
            caret = i;
            break;
        }
        units += ch.len_utf16() as u32;
    }
    // The caret may sit on the character right after a word: the word ending
    // there still counts, punctuation does not.
    let mut at = caret;
    if at >= chars.len() || !is_ident(chars[at]) {
        if at == 0 || !is_ident(chars[at - 1]) {
            return None;
        }
        at -= 1;
    }
    let mut start = at;
    while start > 0 && is_ident(chars[start - 1]) {
        start -= 1;
    }
    let mut end = at + 1;
    while end < chars.len() && is_ident(chars[end]) {
        end += 1;
    }
    Some(chars[start..end].iter().collect())
}

/// The UTF-16 column of the whole-identifier occurrence of `word` in `line`
/// nearest to `near`; `None` when the word is not there.
fn identifier_col(line: &str, word: &str, near: u32) -> Option<u32> {
    if word.is_empty() {
        return None;
    }
    let mut best: Option<(u32, u32)> = None;
    let mut from = 0;
    while from < line.len() {
        let Some(rel) = line[from..].find(word) else { break };
        let s = from + rel;
        let e = s + word.len();
        let before = line[..s].chars().next_back();
        let after = line.get(e..).and_then(|t| t.chars().next());
        if before.is_none_or(|c| !is_ident(c)) && after.is_none_or(|c| !is_ident(c)) {
            let col: u32 = line[..s].chars().map(|c| c.len_utf16() as u32).sum();
            if best.is_none_or(|(d, _)| col.abs_diff(near) < d) {
                best = Some((col.abs_diff(near), col));
            }
        }
        // Advance one character: `s + 1` could land inside a multi-byte char.
        from = match line[s..].chars().next() {
            Some(c) => s + c.len_utf8(),
            None => break,
        };
    }
    best.map(|(_, col)| col)
}

/// A single whole identifier in a changed segment. Repeated occurrences
/// (even on one line) do not establish a correspondence.
fn unique_identifier<'a>(lines: impl Iterator<Item = &'a str>, word: &str) -> Option<Pos> {
    let mut found = None;
    let ident = |c| is_ident(c) || c == '$';
    for (line, text) in lines.enumerate() {
        for (at, _) in text.match_indices(word) {
            if text[..at].chars().next_back().is_some_and(ident)
                || text[at + word.len()..].chars().next().is_some_and(ident)
            {
                continue;
            }
            if found.is_some() {
                return None;
            }
            found = Some(Pos::new(line as u32, text[..at].encode_utf16().count() as u32));
        }
    }
    found
}

impl LineMap {
    /// Refine only nearby, unambiguous replacements. A deletion has no
    /// replacement rows, so the following equal row is never a candidate.
    fn replacement(&self, revision: &str, range: Range, anchor: u32) -> Option<Pos> {
        let pos = range.start;
        let op = self.ops.iter().find(|op| op.old_range().contains(&(pos.line as usize)))?;
        if op.tag() != similar::DiffTag::Replace || range.end.line != pos.line {
            return None;
        }
        let word = word_at(revision, pos)?;
        if range.end.col != pos.col + word.encode_utf16().count() as u32 {
            return None;
        }
        let old = op.old_range();
        let source = unique_identifier(revision.lines().skip(old.start).take(old.len()), &word)?;
        if source.line + old.start as u32 != pos.line || source.col != pos.col {
            return None;
        }
        let new = op.new_range();
        let mut target = unique_identifier(self.to[new.clone()].iter().map(String::as_str), &word)?;
        target.line += new.start as u32;
        // A large rewrite can contain an unrelated occurrence far from this hit.
        (target.line.abs_diff(anchor) <= 3).then_some(target)
    }

    fn map_range(&self, revision: &str, range: &mut Range) {
        let anchor = self.map(range.start.line);
        if let Some(pos) = self.replacement(revision, *range, anchor) {
            let width = range.end.col - range.start.col;
            *range = Range::new(pos, Pos::new(pos.line, pos.col + width));
            return;
        }
        let delta = i64::from(anchor) - i64::from(range.start.line);
        range.start.line = anchor;
        range.end.line = (i64::from(range.end.line) + delta).max(0) as u32;
    }
}

/// The editor opens the working copy of every target, while a server answers
/// in the text it holds for that file — its revision's when a diff panel's
/// session swapped it (this click's or another panel's). Each target checks
/// its own file and translates its line through that file's diff; a file the
/// servers hold on the working copy already carries working-copy lines.
fn reconcile_targets(project: &crate::Project, targets: &mut [Location]) {
    for target in targets.iter_mut() {
        let path: &Path = target.path.as_ref();
        if !project.lsp.is_swapped(path) {
            continue;
        }
        let Some((held, working)) = project.lsp.swapped_texts(path) else { continue };
        LineMap::new(&held, &working).map_range(&held, &mut target.range);
    }
}

/// Only an equal diff run has a counterpart for this line. `str::lines`
/// excludes LF and CRLF, preserving all other bytes and the UTF-16 column.
fn shared_position(revision: &str, working: &str, pos: Pos) -> Option<Pos> {
    let map = LineMap::new(revision, working);
    let line = pos.line as usize;
    let op = map.ops.iter().find(|op| op.old_range().contains(&line))?;
    (op.tag() == similar::DiffTag::Equal)
        .then(|| Pos::new((op.new_range().start + (line - op.old_range().start)) as u32, pos.col))
}

/// Navigates inside a Git revision's blob. Exact when the servers already hold
/// the revision's text, or when the gesture is exact (a click, which flips them
/// to it); a hover never flips — it maps its position into whatever text the
/// servers hold, and stays silent where the mapping cannot stand in for a
/// difference word the working copy lacks.
async fn revision_targets(host: &Host, window: &str, uri: &str, pos: Pos, exact: bool) -> IdeResult<Vec<Location>> {
    let project = host.project(window)?;
    let path = crate::ops::vcs::revision_blob_path(uri)?;
    // The pane that sent this request already holds the blob's text as an open
    // document (`is_revision_document` resolved its DocId), so reading it here
    // is free and is exactly the text the pane shows — it moves with the pane's
    // text, with nothing to invalidate. No document, no answer: the pane is
    // what asks, and the pane is a document.
    let Some(head) = project.documents.text_of(std::path::Path::new(uri)).filter(|t| !t.is_empty()) else {
        return Ok(Vec::new());
    };
    // Without a working copy there is nothing to swap and nothing to map onto.
    let Some(working_doc) = project.documents.by_path(&path) else {
        return Ok(Vec::new());
    };
    let working = working_text(&project, &path);

    // A left session is active: the servers hold the revision's text, so hover
    // and click both answer natively (the ensure-swap is a no-op).
    if project.lsp.is_swapped(&path) {
        let mut targets = project.lsp.revision_definition(working_doc, &head, pos).await?;
        reconcile_targets(&project, &mut targets);
        // A click lands the editor on the working copy, so the servers go back
        // with it before anything else is analysed: a held revision poisons
        // the diagnostics of every file that references this one. A click
        // without an answer goes back too: it stays on the diff.
        if exact {
            project.lsp.restore_revision_path(&path, false, None);
        }
        return Ok(targets);
    }

    // The servers hold the working copy. A click flips them only when the
    // clicked line differs from the other side's — that difference is what the
    // working copy cannot answer, and the flip re-analyses the whole file. A
    // line both texts share is asked where it already is: in the working copy,
    // at the position the diff maps it to.
    let shared = working.as_deref().and_then(|w| shared_position(&head, w, pos));
    if exact && shared.is_none() {
        let mut targets = project.lsp.revision_definition(working_doc, &head, pos).await?;
        reconcile_targets(&project, &mut targets);
        // The flip exists only to answer this click. With targets in hand the
        // editor leaves the diff for the working copy, so the servers follow
        // it back at once — the same tab would otherwise be analysed against
        // the revision's text it does not show. A click without an answer
        // goes back too: it stays on the diff, and a held revision poisons
        // the diagnostics of every file that references this one.
        project.lsp.restore_revision_path(&path, false, None);
        return Ok(targets);
    }

    // A hover on a differing line stays silent.
    let Some(mapped) = shared else { return Ok(Vec::new()) };
    if exact {
        let mut targets = project.lsp.goto_with(working_doc, mapped, GotoKind::Definition, false).await?;
        reconcile_targets(&project, &mut targets);
        return Ok(targets);
    }
    let Some(word) = word_at(&head, pos) else { return Ok(Vec::new()) };
    let mapped_line = mapped.line;
    let line = head.lines().nth(pos.line as usize).unwrap_or("");
    let Some(col) = identifier_col(line, &word, pos.col) else {
        // The word is not in the working copy's line: a difference the mapping
        // cannot stand in for. The hover stays silent rather than flipping the
        // servers for an unintended gesture.
        return Ok(Vec::new());
    };
    // Answered against the working copy: already working-copy coordinates.
    let mut targets =
        project.lsp.goto_with(working_doc, Pos { line: mapped_line, col }, GotoKind::Definition, false).await?;
    reconcile_targets(&project, &mut targets);
    Ok(targets)
}

/// Answers a hover while the servers hold a revision's text for `path`: the
/// working position maps into that text instead of putting the working copy
/// back mid-query. Each target's line is translated through its own file's
/// diff for display.
async fn mapped_working_goto(project: &crate::Project, doc: DocId, path: &Path, pos: Pos) -> IdeResult<Vec<Location>> {
    let Some((head, working)) = project.lsp.swapped_texts(path) else {
        // The state changed under us (a restore slipped in): a hover may miss.
        return Ok(Vec::new());
    };
    let Some(word) = word_at(&working, pos) else { return Ok(Vec::new()) };
    let map = LineMap::new(&working, &head);
    let mapped_line = map.map(pos.line);
    let line = head.split_inclusive('\n').nth(mapped_line as usize).unwrap_or("");
    let Some(col) = identifier_col(line, &word, pos.col) else {
        // The word is not in the revision's line: a difference the mapping
        // cannot stand in for. The hover stays silent rather than flipping.
        return Ok(Vec::new());
    };
    let mut targets = project.lsp.goto_with(doc, Pos { line: mapped_line, col }, GotoKind::Definition, false).await?;
    reconcile_targets(project, &mut targets);
    Ok(targets)
}

/// A revision's hits in the file itself carry the revision's line numbers,
/// while the editor opens the working copy: translate them through the file's
/// own diff, as [`revision_targets`] does for a jump.
fn map_revision_references(refs: &mut References, revision: &str, working: &str, path: &Path) {
    // One diff of the file's two texts, shared by every hit: re-running it per
    // location would diff the whole file again for each result.
    let lines = LineMap::new(revision, working);
    let revision_lines = lines.ops.last().map_or(0, |op| op.old_range().end);
    let map = |location: &mut Location| {
        if location.path.as_ref() != path {
            return true;
        }
        // A server can also return hits from the on-disk file. A row beyond
        // the blob cannot be a revision hit. Clamping it invents a usage.
        if location.range.start.line as usize >= revision_lines {
            return false;
        }
        lines.map_range(revision, &mut location.range);
        true
    };
    refs.locations.retain_mut(map);
    refs.classified.retain_mut(|hit| map(&mut hit.location));
}

/// Find Usages inside a Git revision's blob. A line both texts share is asked
/// in the working copy the servers already hold, exactly as a click on it is
/// (see [`revision_targets`]) — nothing to swap, nothing to translate. Any
/// other line needs the blob's text swapped onto the working document, so the
/// servers answer as if the file already read that way, and every hit mapped
/// back. The working document not being open leaves nothing to swap and no
/// results; the ordinary path would only ask the servers with a URI they reject.
#[allow(clippy::too_many_arguments)]
async fn revision_references(
    host: &Host,
    window: &str,
    uri: &str,
    pos: Pos,
    include_declaration: bool,
    project_wide: bool,
    libraries: bool,
    cancel: CancellationToken,
    on_partial: &super::Channel<References>,
) -> IdeResult<References> {
    let project = host.project(window)?;
    let path = crate::ops::vcs::revision_blob_path(uri)?;
    let Some(target) = project.documents.by_path(&path) else {
        return Ok(References::default());
    };
    // The pane already holds the blob's text as an open document: exactly what
    // it shows, decoded the way its encoding was reloaded. Reading it here (as
    // [`revision_targets`] does) keeps the search on the text the user sees.
    let Some(revision) = project.documents.text_of(std::path::Path::new(uri)).filter(|t| !t.is_empty()) else {
        return Ok(References::default());
    };
    let working = working_text(&project, &path);

    // A line both texts share is the working copy's line too, and the working
    // copy is the text the servers already hold: ask it there, at the position
    // the diff maps this one to, and the answer is already in working-copy
    // coordinates. A held revision (another pane's session) leaves the servers
    // on a text this position does not belong to, so that case still swaps.
    if !project.lsp.is_swapped(&path)
        && let Some(shared) = working.as_deref().and_then(|working| shared_position(&revision, working, pos))
    {
        return project
            .lsp
            .references_streaming(
                target,
                shared,
                include_declaration,
                project_wide,
                libraries,
                cancel,
                Some(&|refs| {
                    let _ = on_partial.send(refs);
                }),
            )
            .await;
    }

    let partial = |mut refs: References| {
        if let Some(working) = &working {
            map_revision_references(&mut refs, &revision, working, &path);
        }
        let _ = on_partial.send(refs);
    };
    let outcome = project
        .lsp
        .revision_references(
            target,
            &revision,
            pos,
            include_declaration,
            project_wide,
            libraries,
            cancel,
            Some(&partial),
        )
        .await;
    // The search is over, with or without an answer: the working copy goes
    // back at once, as a click's jump does, instead of leaving the servers
    // on the revision until the next request or edit needs it. `check_busy`
    // keeps a concurrent revision search on its text — the last one out
    // restores.
    project.lsp.restore_revision_path(&path, true, None);
    let mut result = outcome?;
    if let Some(working) = &working {
        map_revision_references(&mut result, &revision, working, &path);
    }
    Ok(result)
}

#[command(trust = trusted_file)]
pub async fn lsp_goto(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    kind: GotoKind,
    exact: Option<bool>,
) -> IdeResult<Vec<Location>> {
    let exact = exact.unwrap_or(false);
    if kind == GotoKind::Definition
        && let Some(uri) = is_revision_document(host, window, doc)
    {
        return revision_targets(host, window, &uri, pos, exact).await;
    }
    // `R.string.x` and `@string/x` are declared in `res/`, not in a generated class.
    if kind == GotoKind::Definition
        && let Some(found) = super::android_resources::definition(host, window, doc, pos).await
    {
        return Ok(found);
    }
    let target = position_document(host, window, doc, pos).await?;
    // ⌘B on a declaration shows its usages, also when a plugin's index links the name elsewhere
    // (a MyBatis mapper method to its XML statement): the server's answer comes along for the
    // editor to tell.
    if target == doc
        && kind == GotoKind::Definition
        && let Some(plugins) = crate::plugins::editor_plugin_host()
        && !on_declaration_name(host, window, doc, pos).await
    {
        let project = host.project(window)?;
        // A notebook cell is a language-server document only: no plugin navigates in it.
        if let Ok((path, version)) = project.documents.identity(doc)
            && let Some(found) = plugins.navigation_at(&project.root, &path, version, pos, Some(window), |p| {
                project.documents.by_path(p).and_then(|id| project.documents.version(id).ok())
            })
        {
            return Ok(found.targets);
        }
    }
    let project = host.project(window)?;
    // The servers hold a revision's text for this working document. A hover
    // answers from that text, its position mapped into it. A click puts the
    // working copy back first: the query and the jump describe the copy it
    // points at, not the text the servers were left holding.
    if kind == GotoKind::Definition
        && let Ok((path, _)) = project.documents.identity(target)
        && project.lsp.is_swapped(&path)
    {
        if exact {
            project.lsp.restore_revision_path(&path, false, None);
        } else {
            return mapped_working_goto(&project, target, &path, pos).await;
        }
    }
    let mut result = project.lsp.goto(target, pos, kind).await;
    // An answer carries the lines of the text the servers hold per file — a
    // target's own file may sit on its revision's side in another panel's
    // session, so every target is reconciled with the text it came from.
    if let Ok(targets) = &mut result {
        reconcile_targets(&project, targets);
    }
    if matches!(kind, GotoKind::Implementation | GotoKind::TypeDefinition) {
        let k =
            if kind == GotoKind::Implementation { ProviderKind::Implementation } else { ProviderKind::TypeDefinition };
        let Some((plugins, d)) = plugin_providers(host, window, doc, k) else {
            return result;
        };
        let locations = plugin_call(move || {
            if kind == GotoKind::Implementation {
                plugins.language_implementation(&d, pos)
            } else {
                plugins.language_type_definition(&d, pos)
            }
        })
        .await
        .unwrap_or_default();
        return Ok(merge_language_locations(provider_server(result)?, locations));
    }
    if kind != GotoKind::Definition {
        return result;
    }
    // A Maven placeholder (`@profileActive@` in `application.yml` or `.properties`) navigates to its pom.
    let maven = super::maven_placeholder::definition(host, window, doc, pos).await;
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Definition) else {
        return match maven {
            None => result,
            Some(found) => {
                let in_string = in_string_literal(host, window, doc, pos).await;
                definition_targets(result, vec![found], in_string)
            }
        };
    };
    let found = plugin_call(move || plugins.provide_definition(&d, pos)).await.unwrap_or_default();
    let found: Vec<Location> = maven
        .into_iter()
        .chain(found.into_iter().map(|l| Location { path: l.path.into(), range: l.range, uri: None }))
        .collect();
    let in_string = !found.is_empty() && in_string_literal(host, window, doc, pos).await;
    definition_targets(result, found, in_string)
}

/// Whether the syntax tree puts the identifier at `pos` as a declaration's name (`int f()`'s `f`).
async fn on_declaration_name(host: &Host, window: &str, doc: DocId, pos: Pos) -> bool {
    let Ok(project) = host.project(window) else { return false };
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(false);
        }
        let s = ide_syntax::Snapshot::doc(doc, snap.version, &snap.language, &snap.text);
        let cancel = ide_core::CancellationToken::new();
        let Ok(Some(at)) = project.structure.node_at(&s, Range::new(pos, pos), &cancel) else { return Ok(false) };
        Ok(is_declaration_name(&at))
    })
    .await
    .unwrap_or(false)
}

fn is_declaration_name(at: &ide_syntax::NodeAt) -> bool {
    at.node.field.as_deref() == Some("name")
        && at.ancestors.first().is_some_and(|parent| {
            ["declaration", "definition", "declarator"].iter().any(|kind| parent.kind.ends_with(kind))
        })
}

async fn in_string_literal(host: &Host, window: &str, doc: DocId, pos: Pos) -> bool {
    let Ok(project) = host.project(window) else { return false };
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(false);
        }
        let s = ide_syntax::Snapshot::doc(doc, snap.version, &snap.language, &snap.text);
        Ok(string_at(&project.structure, &s, pos))
    })
    .await
    .unwrap_or(false)
}

fn string_at(structure: &ide_syntax::StructureService, snap: &ide_syntax::Snapshot, pos: Pos) -> bool {
    let cancel = ide_core::CancellationToken::new();
    let Ok(Some(at)) = structure.node_at(snap, Range::new(pos, pos), &cancel) else { return false };
    let stringy = |kind: &str| kind.contains("string") || kind.contains("heredoc") || kind.contains("nowdoc");
    let part = |kind: &str| kind.contains("content") || kind.contains("fragment") || kind.contains("escape");
    stringy(&at.node.kind) || (part(&at.node.kind) && at.ancestors.first().is_some_and(|parent| stringy(&parent.kind)))
}

fn identifier_at(
    structure: &ide_syntax::StructureService,
    snap: &ide_syntax::Snapshot,
    range: Range,
    cancel: &ide_core::CancellationToken,
) -> bool {
    let Ok(Some(at)) = structure.node_at(snap, range, cancel) else { return false };
    at.node.kind.contains("identifier")
        || matches!(
            at.node.kind.as_str(),
            "name"
                | "constant"
                | "label_name"
                | "variable_name"
                | "instance_variable"
                | "class_variable"
                | "global_variable"
        )
}

fn definition_targets(
    server: IdeResult<Vec<Location>>,
    plugin: Vec<Location>,
    in_string: bool,
) -> IdeResult<Vec<Location>> {
    if plugin.is_empty() {
        return server.map(without_generated_helpers);
    }
    if in_string {
        return Ok(plugin);
    }
    let same_place = |l: &Location| plugin.iter().any(|p| p.path == l.path && p.range.start.line == l.range.start.line);
    let server: Vec<Location> =
        without_generated_helpers(server.unwrap_or_default()).into_iter().filter(|l| !same_place(l)).collect();
    let mut out = plugin;
    out.extend(server);
    Ok(out)
}

fn without_generated_helpers(locations: Vec<Location>) -> Vec<Location> {
    let generated = |l: &Location| {
        let path = l.path.to_string_lossy().replace('\\', "/");
        let file = path.rsplit('/').next().unwrap_or(&path);
        file.starts_with("_ide_helper") || file == ".phpstorm.meta.php" || path.contains("/vendor/_laravel_ide")
    };
    if locations.iter().all(generated) {
        return locations;
    }
    locations.into_iter().filter(|l| !generated(l)).collect()
}

/// Gutter markers of plugin `line-markers` providers for an open document.
#[command(trust = trusted_file)]
pub async fn plugin_line_markers(host: &Host, window: &str, doc: DocId) -> IdeResult<crate::plugins::LineMarkers> {
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::LineMarkers) else {
        return Ok(Default::default());
    };
    let (markers, late) = plugin_call(move || plugins.provide_line_markers(&d)).await.unwrap_or_default();
    let markers = markers
        .into_iter()
        .map(|(plugin_id, m)| crate::plugins::LineMarkerInfo {
            plugin_id,
            line: m.line,
            icon: m.icon,
            tooltip: m.tooltip,
            target: m.target.map(|l| Location { path: l.path.into(), range: l.range, uri: None }),
        })
        .collect();
    Ok(crate::plugins::LineMarkers { markers, late })
}

/// Optional plugin label and tooltip. The editor shows the normal title while this runs.
#[command(trust = trusted)]
pub async fn plugin_editor_tab_title(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<Option<ide_plugin::EditorTabPresentation>> {
    let project = host.project(window)?;
    let Some(plugins) = crate::plugins::editor_plugin_host() else { return Ok(None) };
    let root = project.root.clone();
    let invocation = ide_plugin::Invocation {
        workspace_root: Some(root.clone()),
        client: Some(window.to_owned()),
        ..Default::default()
    };
    let cancel = ide_core::CancellationToken::new();
    Ok(plugin_call(move || plugins.provide_editor_tab_title(&root, &path, invocation, &cancel)).await.flatten())
}

/// Alternate rendered HTML for one doc comment, from plugin `rendered-doc` providers (API 1.25).
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_rendered_doc(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    language: String,
    style: String,
    start: u32,
    end: u32,
    text: String,
    html: String,
) -> IdeResult<Option<String>> {
    const MAX_INPUT: usize = 256 << 10;
    if text.len() > MAX_INPUT || html.len() > MAX_INPUT || !matches!(style.as_str(), "block" | "line") || start > end {
        return Ok(None);
    }
    let Some(plugins) = editor_providers(ProviderKind::RenderedDoc) else { return Ok(None) };
    let project = host.project(window)?;
    let invocation = ide_plugin::Invocation {
        workspace_root: Some(project.root.clone()),
        client: Some(window.to_owned()),
        ..Default::default()
    };
    let doc = ide_plugin::RenderedDoc { path: path.clone(), language, style, start, end, text, html };
    let cancel = ide_core::CancellationToken::new();
    Ok(plugin_call(move || plugins.provide_rendered_doc(&path, &doc, invocation, &cancel)).await.flatten())
}

/// The languages whose plugin line markers a save of `path` can change: those a plugin declares for
/// `line-markers` along with the file's language (`"*"` for every language). Does not load plugin
/// code. By path, not document: closing a tab saves it and then closes its document.
#[command(trust = trusted)]
pub async fn plugin_line_marker_languages(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<Vec<String>> {
    let Some(plugins) = editor_providers(ProviderKind::LineMarkers) else {
        return Ok(Vec::new());
    };
    let project = host.project(window)?;
    let language = blocking(move || Ok(project.documents.language_of(&path, None).language.0)).await?;
    Ok(plugins.line_marker_languages_with(&language))
}

/// Where other files import the document's file (Find Usages on a file, a Vue component's
/// usages); for a Svelte component, also its tags and script references. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_file_references(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.file_references(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The header of the document's source file or the source of its header (C, C++,
/// Objective-C) as clangd finds it; `None` without clangd or an answer. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_switch_source_header(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<String>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.switch_source_header(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    Ok(result?.map(|path| path.to_string_lossy().into_owned()))
}

/// The document's Spring bean markers (injection points and bean declarations with their
/// targets); `None` when no server attached to it provides them. Cancel with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_spring_bean_markers(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<Vec<SpringBeanMarker>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_bean_markers(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The document's Spring AOP markers (advised methods with their advices, advice methods with
/// the number of the methods they advise); `None` when no server attached to it provides them.
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_spring_aop_markers(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<Vec<SpringAopMarker>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_aop_markers(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The methods an advice at `pos` (its name) advises, fetched lazily when its marker is clicked;
/// `None` when no server attached to the document provides them. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_spring_aop_advised(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<Vec<SpringAopTarget>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_aop_advised(doc, pos, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The document's Spring event markers (publishing calls with their listeners, listeners with the
/// places that publish their event); `None` when no server attached to it provides them. Cancel
/// with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_spring_event_markers(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<Vec<SpringEventMarker>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_event_markers(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// Go to Source Definition (vtsls): the JavaScript implementation of the symbol at `pos`
/// instead of its `.d.ts`. Cancel with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_source_definition(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.source_definition(doc, pos, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// Has vtsls open the document's `tsconfig.json` / `jsconfig.json` or the TS Server log.
#[command(trust = trusted_file)]
pub async fn lsp_open_typescript_file(host: &Host, window: &str, doc: DocId, what: TypeScriptFile) -> IdeResult<()> {
    let lsp = host.project(window)?.lsp.clone();
    lsp.open_typescript_file(doc, what).await
}

/// The files tsserver suggests for vtsls' Move to File code action `command`. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_move_to_file_targets(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    command: Command,
) -> IdeResult<Vec<ide_core::IpcPath>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.move_to_file_targets(doc, command, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    Ok(result?.into_iter().map(ide_core::IpcPath::from).collect())
}

/// One `kind` of go-to request at each of `positions` (grouped by the document that answers
/// them), one list per position. Cancel with `cancel_request(request)`.
async fn goto_each(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: GotoKind,
    positions: &[Pos],
) -> IdeResult<Vec<Vec<Location>>> {
    let lsp = host.project(window)?.lsp.clone();
    let (_, cancel) =
        begin_position_request(host, window, request, doc, positions.first().copied().unwrap_or_default()).await?;
    let mut groups = std::collections::BTreeMap::<DocId, Vec<(usize, Pos)>>::new();
    for (index, pos) in positions.iter().copied().enumerate() {
        groups.entry(lsp.injected_document(doc, pos)).or_default().push((index, pos));
    }
    if groups.is_empty() {
        groups.insert(doc, Vec::new());
    }
    let results = futures::future::join_all(groups.into_iter().map(|(target, entries)| {
        let (lsp, cancel) = (lsp.clone(), cancel.clone());
        async move {
            let positions: Vec<_> = entries.iter().map(|(_, p)| *p).collect();
            (entries, lsp.goto_each(kind, target, &positions, cancel).await)
        }
    }))
    .await;
    let mut out = vec![Vec::new(); positions.len()];
    let mut error = None;
    let mut succeeded = false;
    for (entries, result) in results {
        match result {
            Ok(found) => {
                succeeded = true;
                for ((index, _), locations) in entries.into_iter().zip(found) {
                    out[index] = locations;
                }
            }
            Err(e) => {
                error.get_or_insert(e);
            }
        }
    }
    let result = if cancel.is_cancelled() {
        Err(ide_core::IdeError::cancelled())
    } else if succeeded {
        Ok(out)
    } else {
        Err(error.expect("at least one request"))
    };
    host.end_request(request);
    result
}

/// Implementations of the symbols at `positions`, one list per position (the
/// editor's "is implemented / overridden" gutter markers). Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_implementations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    positions: Vec<Pos>,
) -> IdeResult<Vec<Vec<Location>>> {
    let result = goto_each(host, window, request, doc, GotoKind::Implementation, &positions).await;
    if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Implementation) {
        let count = positions.len();
        let found = plugin_call(move || {
            positions.into_iter().map(|pos| plugins.language_implementation_markers(&d, pos)).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        let mut out = provider_server(result)?;
        out.resize_with(count, Vec::new);
        for (items, found) in out.iter_mut().zip(found) {
            *items = merge_language_locations(std::mem::take(items), found);
        }
        return Ok(out);
    }
    result
}

/// Go-to `kind` (declaration, definition) of the symbols at `positions`, one list per position:
/// the editor's "implements" gutter markers for languages without a type hierarchy (Rust).
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_gotos(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: GotoKind,
    positions: Vec<Pos>,
) -> IdeResult<Vec<Vec<Location>>> {
    goto_each(host, window, request, doc, kind, &positions).await
}

/// Refines the implementations `targets` of the method at `pos` to their declarations (Java
/// dependencies' class files point at the start of the class). Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_implementation_locations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    targets: Vec<Location>,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let (_, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp.implementation_locations(doc, pos, targets, cancel).await;
    host.end_request(request);
    result
}

/// Go to Implementation of the symbol at `pos`. Implementations found before a
/// slower search for the rest arrive on `on_partial`; the result has them all.
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted_file)]
pub async fn lsp_goto_implementation(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    on_partial: super::Channel<Vec<Location>>,
) -> IdeResult<Vec<Location>> {
    // Java: the project's implementations arrive before the dependencies'.
    let lsp = host.project(window)?.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp
        .goto_implementation(target, pos, cancel, &|locs| {
            let _ = on_partial.send(locs);
        })
        .await;
    host.end_request(request);
    if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Implementation) {
        let found = plugin_call(move || plugins.language_implementation(&d, pos)).await.unwrap_or_default();
        return Ok(merge_language_locations(provider_server(result)?, found));
    }
    result
}

/// Contents of a read-only language-server document, including JDT library
/// classes and disk class files. Cached per project.
#[command(trust = trusted)]
pub async fn lsp_virtual_document(host: &Host, window: &str, uri: String) -> IdeResult<VirtualDocument> {
    virtual_document_content(host, window, &uri).await.map(|content| content.document)
}

pub(super) async fn virtual_document_content(
    host: &Host,
    window: &str,
    uri: &str,
) -> IdeResult<ide_lsp::VirtualDocumentContent> {
    if uri.starts_with("git-revision:") {
        let document = crate::ops::vcs::revision_virtual_document(host, window, uri, None).await?;
        return Ok(ide_lsp::VirtualDocumentContent { document, provider: None });
    }
    if uri.starts_with("effective-pom:") {
        let document = crate::ops::build::effective_pom_virtual_document(host, window, uri).await?;
        return Ok(ide_lsp::VirtualDocumentContent { document, provider: None });
    }
    if crate::ops::java::bytecode::is_bytecode_uri(uri) {
        let document = crate::ops::java::bytecode::bytecode_virtual_document(host, window, uri).await?;
        return Ok(ide_lsp::VirtualDocumentContent { document, provider: None });
    }
    host.project(window)?.lsp.virtual_document_with_provider(uri).await
}

const JAVA_SOURCE_ATTACHMENTS_FILE: &str = "java-source-attachments.json";

pub(crate) fn load_java_source_attachments(
    cache_dir: &Path,
) -> std::collections::HashMap<std::path::PathBuf, std::path::PathBuf> {
    let path = cache_dir.join(JAVA_SOURCE_ATTACHMENTS_FILE);
    let Ok(bytes) = std::fs::read(path) else { return Default::default() };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_java_source_attachments(
    cache_dir: &Path,
    attachments: &std::collections::HashMap<std::path::PathBuf, std::path::PathBuf>,
) {
    if std::fs::create_dir_all(cache_dir).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec_pretty(attachments) else { return };
    let _ = std::fs::write(cache_dir.join(JAVA_SOURCE_ATTACHMENTS_FILE), bytes);
}

async fn download_maven_sources(
    host: &Host,
    project: &std::sync::Arc<crate::project::Project>,
    jar: std::path::PathBuf,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<Option<std::path::PathBuf>> {
    let project = project.clone();
    let cancel = cancel.clone();
    host.blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo)
            .ok_or_else(|| IdeError::unavailable("Maven local repository is unavailable"))?;
        let artifact = ide_build::maven::sources::artifact(&jar, &repository)
            .ok_or_else(|| IdeError::invalid("not an artifact in the Maven local repository"))?;
        let model = super::build::load(&super::build::workspace::window_scope(&project));
        let maven = model.maven.ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let owns = |p: &&ide_build::maven::MavenProject| {
            p.dependencies.iter().any(|d| d.group_id == artifact.group && d.artifact_id == artifact.name)
        };
        let mut owner = maven
            .projects
            .iter()
            .find(owns)
            .or_else(|| maven.projects.first())
            .cloned()
            .ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let profiles = settings.languages.java.maven.profiles(&ide_build::maven_profiles(&project.build_cache_dir()));
        if !profiles.is_empty() {
            owner.options.push(format!("-P{}", profiles.join(",")));
        }
        ide_build::maven::sources::download(&project.root, &owner, &artifact, &repository, &cancel)
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_can_download_sources(host: &Host, window: &str, uri: String) -> IdeResult<bool> {
    // Whether this class belongs to the project's Maven local repository.
    let project = host.project(window)?;
    if !project.is_trusted() {
        return Ok(false);
    }
    let jar = match ide_lsp::LspManager::library_archive(&uri) {
        Some(jar) => jar,
        None => match project.lsp.java_source_origin(Path::new(&uri)).await? {
            Some(origin) => match origin.binary_jar() {
                Some(jar) => jar,
                None => return Ok(false),
            },
            None => return Ok(false),
        },
    };
    host.blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo);
        Ok(repository.is_some_and(|repo| ide_build::maven::sources::artifact(&jar, &repo).is_some())
            && super::build::has_maven_projects(&project.root, &settings))
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_library_sources(
    host: &Host,
    window: &str,
    request: RequestId,
    uri: String,
    pos: Pos,
    sources: Option<std::path::PathBuf>,
) -> IdeResult<Option<Location>> {
    // Download with the project's Maven configuration, or attach an archive selected by the user.
    host.require_trust(window)?;
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = async {
        if let Some(jar) = ide_lsp::LspManager::library_archive(&uri) {
            let sources = match sources {
                Some(sources) => Some(sources),
                None => download_maven_sources(host, &project, jar, &cancel).await?,
            };
            return match sources {
                Some(sources) => project.lsp.library_source_location(&uri, sources, pos, &cancel).await,
                None => Ok(None),
            };
        }
        let path = Path::new(&uri);
        let jar = project
            .lsp
            .java_source_origin(path)
            .await?
            .and_then(|origin| origin.binary_jar())
            .ok_or_else(|| IdeError::invalid("not a library class"))?;
        let attached = match sources {
            Some(chosen) => project.lsp.java_attach_library_sources(path, Some(chosen), pos, &cancel).await?,
            None => {
                // Attach an already-local sources jar immediately before invoking Maven.
                match project.lsp.java_attach_library_sources(path, None, pos, &cancel).await? {
                    Some(found) => Some(found),
                    None => match download_maven_sources(host, &project, jar, &cancel).await? {
                        Some(downloaded) => {
                            project.lsp.java_attach_library_sources(path, Some(downloaded), pos, &cancel).await?
                        }
                        None => None,
                    },
                }
            }
        };
        if let Some((location, _, _)) = attached {
            let cache_dir = project.build_cache_dir();
            let attachments = project.lsp.java_source_attachments();
            let _ = host
                .blocking(move || {
                    save_java_source_attachments(&cache_dir, &attachments);
                    Ok(())
                })
                .await;
            Ok(Some(location))
        } else {
            Ok(None)
        }
    }
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_resolve_class_file(host: &Host, window: &str, path: std::path::PathBuf) -> IdeResult<String> {
    let archive = ide_vfs::split_archive_path(&path);
    let project = host.project(window)?;
    // Its tab may show the class as it was before a build outside the IDE.
    super::build::refresh_changed_classes(&project.lsp, &project.documents, Default::default()).await;
    project.lsp.java_class_file(&path, archive, read_internal_class_name(&path)).await
}

/// The Java server's document for a `.java` entry of a library archive (`src.zip`, a sources jar).
/// The entry itself is no file a server knows, so nothing in it can be navigated.
#[command(trust = trusted)]
pub async fn lsp_resolve_library_source(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<LibrarySourceDocument> {
    let (archive, entry) = ide_vfs::split_archive_path(&path)
        .ok_or_else(|| IdeError::invalid(format!("not an archive entry: {}", path.display())))?;
    let (uri, used) = host.project(window)?.lsp.java_library_source(&archive, &entry).await?;
    let used = used.as_deref().and_then(src_zip_jdk);
    let asked = used.as_ref().and_then(|_| src_zip_jdk(&archive));
    let other_java = used.map(|jdk| jdk.major).filter(|used| asked.is_some_and(|asked| asked.major != *used));
    Ok(LibrarySourceDocument { uri, other_java })
}

/// A library source as the Java server shows it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySourceDocument {
    /// A path, or a `jdt://` URI.
    pub uri: String,
    /// The Java version it is from, when the server uses another one than the JDK asked for.
    pub other_java: Option<u32>,
}

/// The JDK whose sources are `src_zip` (`<home>/lib/src.zip`, `<home>/src.zip` in JDK 8).
fn src_zip_jdk(src_zip: &Path) -> Option<ide_sdk::java::Jdk> {
    src_zip.ancestors().skip(1).take(2).find_map(ide_sdk::java::jdk_at)
}

/// The archive entry behind a library file in java-analyzer's cache, for selecting it under
/// External Libraries. `None` for other files and servers without the request.
#[command(trust = trusted)]
pub async fn lsp_library_source_origin(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<Option<LibrarySourceOrigin>> {
    host.project(window)?.lsp.java_source_origin(&path).await
}

async fn read_internal_class_name(path: &Path) -> IdeResult<String> {
    let bytes = tokio::fs::read(path).await?;
    ide_build::jbuild::class_file_name(&bytes)
        .ok_or_else(|| IdeError::not_found(format!("invalid class file: {}", path.display())))
}

/// References of the symbol at `pos`. `project_wide` also searches project files
/// outside the language server's analysis scope; bulk scans over many symbols
/// leave it off. Java, `project_wide`: without `libraries`, the dependencies and the JDK
/// are not searched; with it, those found in the sources arrive on `on_partial` before
/// the slower search for the rest, and the result has them all. `count_only` is for a number
/// that is only shown: the server may leave out usages that are expensive to find, so never
/// decide with it whether code can be deleted or changed. Cancel with `cancel_request(request)`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted_file)]
pub async fn lsp_references(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    include_declaration: bool,
    project_wide: bool,
    libraries: bool,
    #[default] count_only: bool,
    on_partial: super::Channel<References>,
) -> IdeResult<References> {
    // The revision pane's document: its `git-revision:` URI never reaches the
    // servers (they reject it), so the search runs through the working copy
    // swapped to the blob's text instead — the same isolation as a jump.
    if let Some(uri) = is_revision_document(host, window, doc) {
        let cancel = host.begin_request(request);
        let result = revision_references(
            host,
            window,
            &uri,
            pos,
            include_declaration,
            project_wide,
            libraries,
            cancel,
            &on_partial,
        )
        .await;
        host.end_request(request);
        return result;
    }
    // An Android resource: its uses in code and XML, which no language server sees together.
    if let Some(locations) =
        super::android_resources::references(host, window, request, doc, pos, include_declaration).await?
    {
        return Ok(References { locations, ..Default::default() });
    }
    // Java: without `libraries`, the dependencies and the JDK are not searched.
    let project = host.project(window)?;
    let lsp = project.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = async {
        let symbol = if target == doc { indexed_symbol(host, window, doc, pos).await? } else { None };
        if let Some(symbol) = &symbol {
            let project = project.clone();
            let snapshot = symbol.clone();
            let cancellation = cancel.clone();
            blocking(move || validate_indexed_symbol(&project, &snapshot, Some(&cancellation))).await?;
            let _ = on_partial.send(merge_indexed_references(References::default(), symbol, include_declaration));
        }
        let result = lsp
            .references_or_count(
                target,
                pos,
                include_declaration,
                project_wide,
                libraries,
                count_only,
                cancel.clone(),
                Some(&|refs| {
                    let refs = symbol.as_ref().map_or_else(
                        || refs.clone(),
                        |s| merge_indexed_references(refs.clone(), s, include_declaration),
                    );
                    let _ = on_partial.send(refs);
                }),
            )
            .await;
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        match symbol {
            None => result,
            Some(symbol) => {
                let server = match result {
                    Ok(server) => server,
                    Err(e) => References { incomplete: indexed_lsp_error(e)?, ..Default::default() },
                };
                blocking(move || {
                    validate_indexed_symbol(&project, &symbol, Some(&cancel))?;
                    Ok(merge_indexed_references(server, &symbol, include_declaration))
                })
                .await
            }
        }
    }
    .await;
    host.end_request(request);
    result
}

/// Native servers can decline names owned by indexers. A failed native query
/// keeps the graph usable but must not look like a complete merged result.
fn indexed_lsp_error(error: ide_core::IdeError) -> IdeResult<Option<ReferencesIncomplete>> {
    match error.kind {
        ErrorKind::NotFound | ErrorKind::Unavailable => Ok(None),
        ErrorKind::Protocol => Ok(Some(ReferencesIncomplete::ServerFailed)),
        _ => Err(error),
    }
}

async fn indexed_symbol(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<crate::plugins::navigation::IndexedSymbol>> {
    let Some(plugins) = crate::plugins::editor_plugin_host() else { return Ok(None) };
    let project = host.project(window)?;
    let client = window.to_owned();
    blocking(move || {
        let Ok((path, _)) = project.documents.identity(doc) else { return Ok(None) };
        let path = ide_plugin::resolve_real(&path);
        Ok(plugins.indexed_symbol_at(&project.root, &path, pos, Some(&client)))
    })
    .await
}

fn validate_indexed_symbol(
    project: &crate::Project,
    symbol: &crate::plugins::navigation::IndexedSymbol,
    cancel: Option<&ide_core::CancellationToken>,
) -> IdeResult<()> {
    for file in &symbol.files {
        if cancel.is_some_and(|cancel| cancel.is_cancelled()) {
            return Err(ide_core::IdeError::cancelled());
        }
        let stale = || {
            ide_core::IdeError::new(ErrorKind::OutOfSync, "indexed document changed; wait for indexing and try again")
        };
        let path = dunce::simplified(&file.path);
        if ide_plugin::resolve_in_root(&project.root, &path.to_string_lossy()).ok().as_deref() != Some(path) {
            return Err(stale());
        }
        let text = if let Some(doc) = project.documents.by_path(path) {
            let snapshot = project.documents.text_snapshot(doc)?;
            if snapshot.large || file.version.is_some_and(|v| v != snapshot.version) {
                return Err(stale());
            }
            snapshot.text
        } else {
            let loaded = project
                .documents
                .load_file_bounded(path, crate::plugins::navigation::MAX_DOCUMENT_BYTES)
                .map_err(|_| stale())?;
            if loaded.binary || loaded.large {
                return Err(stale());
            }
            loaded.text
        };
        if text.len() > crate::plugins::navigation::MAX_DOCUMENT_BYTES
            || crate::plugins::navigation::snapshot_hash(&text) != file.hash
        {
            return Err(stale());
        }
        let text = ide_text::Document::new(&text);
        for range in &file.ranges {
            if [range.start, range.end].into_iter().any(|pos| text.offset_to_pos(text.pos_to_offset(pos)) != pos) {
                return Err(ide_core::IdeError::invalid("indexed name is not on a UTF-16 character boundary"));
            }
        }
    }
    Ok(())
}

/// `include_declaration` off: the ranges a plugin indexed as definitions are left out, as the
/// language server leaves out its own declaration.
fn merge_indexed_references(
    mut server: References,
    symbol: &crate::plugins::navigation::IndexedSymbol,
    include_declaration: bool,
) -> References {
    let key =
        |location: &Location| (dunce::simplified(&location.path).to_path_buf(), location.range, location.uri.clone());
    let mut seen: std::collections::HashSet<_> = server.locations.iter().map(key).collect();
    for file in &symbol.files {
        for range in file.ranges.iter().filter(|r| include_declaration || !file.definitions.contains(r)) {
            let location = Location::file(file.path.clone(), *range);
            if seen.insert(key(&location)) {
                server.locations.push(location);
            }
        }
    }
    server
}

#[command(trust = trusted_file)]
pub async fn lsp_document_highlights(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Vec<Highlight>> {
    let target = position_document(host, window, doc, pos).await?;
    let server = host.project(window)?.lsp.document_highlights(target, pos).await;
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::DocumentHighlights) else {
        return server;
    };
    let items = plugin_call(move || plugins.language_document_highlights(&d, pos)).await.unwrap_or_default();
    Ok(merge_language_highlights(provider_server(server)?, items))
}

#[command(trust = trusted)]
pub async fn lsp_workspace_symbols(
    host: &Host,
    window: &str,
    request: RequestId,
    query: String,
) -> IdeResult<Vec<WorkspaceSymbol>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.workspace_symbols(&query, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted_file)]
pub async fn lsp_code_actions(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Range,
    only: Vec<String>,
) -> IdeResult<Vec<CodeAction>> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let target = position_document(host, window, doc, range.start).await?;
    let range = project.lsp.injected_request_range(target, range);
    let result = project.lsp.code_actions(target, range, only.clone()).await;
    let result = with_ruff_organize_imports(host, window, doc, &only, result, CancellationToken::new()).await;
    let actions = with_plugin_code_actions(host, window, &project, doc, range, &only, result).await?;
    prepare_actions(project, doc, version, actions).await
}

/// The plugin code actions for `range`, merged with the servers' answer; `only` filters the
/// plugin actions too. Plugin actions still answer when no server offers any.
async fn with_plugin_code_actions(
    host: &Host,
    window: &str,
    project: &crate::Project,
    doc: DocId,
    range: Range,
    only: &[String],
    result: IdeResult<Vec<CodeAction>>,
) -> IdeResult<Vec<CodeAction>> {
    let plugin_actions = match plugin_providers(host, window, doc, ProviderKind::CodeActions) {
        Some((plugins, d)) => plugin_call(move || plugins.provide_code_actions(&d, range)).await.unwrap_or_default(),
        None => Vec::new(),
    };
    let path = project.documents.identity(doc)?.0;
    let plugin_actions: Vec<CodeAction> = plugin_actions
        .into_iter()
        .map(|(plugin, a)| plugin_code_action_in(&plugin, &plugin_edit_roots(project, &path), a))
        .filter(|a| {
            only.is_empty()
                || a.kind.as_ref().is_some_and(|k| only.iter().any(|o| k == o || k.starts_with(&format!("{o}."))))
        })
        .collect();
    if plugin_actions.is_empty() {
        result
    } else {
        let mut out = provider_server(result)?;
        out.extend(plugin_actions);
        Ok(out)
    }
}

const ORGANIZE_IMPORTS: &str = "source.organizeImports";
pub(crate) const RUFF_ORGANIZE_IMPORTS: &str = "source.organizeImports.ruff";

/// `result` and, when organize imports is asked for and no server offers it, Ruff's Optimize
/// Imports for a Python file: for the editor and for the MCP tools alike.
async fn with_ruff_organize_imports(
    host: &Host,
    window: &str,
    doc: DocId,
    only: &[String],
    result: IdeResult<Vec<CodeAction>>,
    cancel: CancellationToken,
) -> IdeResult<Vec<CodeAction>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if !only.iter().any(|k| k == ORGANIZE_IMPORTS) || result.as_ref().is_ok_and(|a| a.iter().any(organizes_imports)) {
        return result;
    }
    // A missing provider permits a fallback. Stale, invalid and cancelled requests must still fail.
    if result.as_ref().is_err_and(|e| !matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable)) {
        return result;
    }
    match ruff_organize_imports(host, window, doc, cancel).await? {
        Some(action) => {
            let mut actions = result.unwrap_or_default();
            actions.push(action);
            Ok(actions)
        }
        None => result,
    }
}

fn organizes_imports(action: &CodeAction) -> bool {
    action.kind.as_deref().is_some_and(|k| k == ORGANIZE_IMPORTS || k.starts_with("source.organizeImports."))
}

/// Optimize Imports with Ruff's CLI for a Python file no language server organizes; a missing Ruff
/// is a disabled action that says so. Like a plugin's, the action carries its edit and is applied as is.
async fn ruff_organize_imports(
    host: &Host,
    window: &str,
    doc: DocId,
    cancel: CancellationToken,
) -> IdeResult<Option<CodeAction>> {
    let (edit, disabled_reason) = match crate::formatter::python_import_edits(host, window, doc, cancel).await {
        Ok(None) => return Ok(None),
        Ok(Some((path, edits))) => {
            let files = vec![ide_core::FileEdit::Edit { path, edits, version: None }];
            (Some(WorkspaceEdit { files, preconditions: Vec::new() }), None)
        }
        Err(e) if matches!(e.data, Some(ide_core::error::ErrorData::Tool { missing: true, .. })) => {
            (None, Some("Install Ruff to optimize imports in Python files".to_owned()))
        }
        Err(e) => return Err(e),
    };
    Ok(Some(CodeAction {
        title: "Optimize Imports (Ruff)".into(),
        diagnostics: Vec::new(),
        original_diagnostics: None,
        kind: Some(RUFF_ORGANIZE_IMPORTS.into()),
        is_preferred: true,
        disabled_reason,
        edit,
        command: None,
        data: None,
        server: PLUGIN_SERVER,
    }))
}

/// Where a plugin's code action on the file at `path` may change or open files: the project root
/// and its content roots (a group's members, extra Project Structure folders), or a loose file's
/// own folder; never git's own files.
fn plugin_edit_roots(project: &crate::Project, path: &Path) -> Vec<std::path::PathBuf> {
    if project.light {
        return vec![project.tool_root(path)];
    }
    std::iter::once(project.root.clone()).chain(project.content_roots()).collect()
}

#[cfg(test)]
fn plugin_code_action(plugin: &str, root: &Path, a: ide_plugin::CodeAction) -> CodeAction {
    plugin_code_action_in(plugin, &[root.to_path_buf()], a)
}

fn plugin_code_action_in(plugin: &str, roots: &[std::path::PathBuf], a: ide_plugin::CodeAction) -> CodeAction {
    // With `data` and nothing to apply, the plugin computes the edits when the action is picked.
    let lazy = a.edits.is_empty() && a.operations.is_empty() && a.data.is_some();
    let (files, open, disabled_reason) = match plugin_file_edits(roots, &a) {
        Ok((files, open)) => (files, open, None),
        Err(reason) => (Vec::new(), None, Some(reason)),
    };
    let data = (lazy || open.is_some())
        .then(|| PluginActionRef {
            plugin: plugin.to_owned(),
            data: a.data.filter(|_| lazy),
            open: open.map(Into::into),
            file: a.file_action,
        })
        .and_then(|r| serde_json::to_value(r).ok());
    CodeAction {
        title: a.title,
        diagnostics: Vec::new(),
        original_diagnostics: None,
        kind: a.kind,
        is_preferred: a.preferred,
        disabled_reason,
        edit: (!lazy).then(|| WorkspaceEdit { files, preconditions: Vec::new() }),
        command: None,
        data,
        server: PLUGIN_SERVER,
    }
}

/// The action's file operations, then its text edits, as one workspace edit's files, and the
/// file to open. Every path stays inside `roots` (the project root first) and off git's own
/// files: one that does not disables the action.
fn plugin_file_edits(
    roots: &[std::path::PathBuf],
    a: &ide_plugin::CodeAction,
) -> Result<(Vec<ide_core::FileEdit>, Option<std::path::PathBuf>), String> {
    use ide_core::FileEdit;
    use ide_plugin::FileOperation;
    let confined = |path: &Path| ide_plugin::resolve_new_in_roots(roots, &path.to_string_lossy());
    let writable = |path: &Path| ide_plugin::resolve_writable_in_roots(roots, &path.to_string_lossy());
    let mut files = Vec::new();
    let mut created_with_text = Vec::new();
    for operation in &a.operations {
        match operation {
            FileOperation::Create { path, text, overwrite } => {
                let path = writable(path)?;
                files.push(FileEdit::Create { path: path.clone().into(), overwrite: *overwrite });
                if !text.is_empty() {
                    let start = Range::point(Pos::new(0, 0));
                    files.push(FileEdit::Edit {
                        path: path.clone().into(),
                        edits: vec![TextEdit { range: start, new_text: text.clone() }],
                        version: None,
                    });
                    created_with_text.push(path);
                }
            }
            FileOperation::Rename { from, to } => {
                files.push(FileEdit::Rename { from: confined(from)?.into(), to: confined(to)?.into() });
            }
            FileOperation::Delete { path } => {
                files.push(FileEdit::Delete { path: confined(path)?.into(), recursive: false });
            }
        }
    }
    for (path, edits) in &a.edits {
        let path = writable(path)?;
        if created_with_text.contains(&path) {
            return Err("put the text of a created file in its `create`, not in an edit".into());
        }
        files.push(FileEdit::Edit { path: path.into(), edits: edits.clone(), version: None });
    }
    // Opening a file hands its text to the plugin, so a link is judged by the file it leads to.
    let open = a.open.as_deref().map(writable).transpose()?;
    Ok((files, open))
}

/// A code action resolved by whoever offered it: its language server, or
/// the plugin its `data` names.
async fn resolve_action(host: &Host, window: &str, doc: DocId, action: CodeAction) -> IdeResult<CodeAction> {
    if action.server != PLUGIN_SERVER {
        return host.project(window)?.lsp.resolve_code_action(doc, action).await;
    }
    let Some(r) = action.data.clone().and_then(|d| serde_json::from_value::<PluginActionRef>(d).ok()) else {
        return Ok(action);
    };
    let (plugins, d) = plugin_providers(host, window, doc, ProviderKind::CodeActions)
        .ok_or_else(|| ide_core::IdeError::unavailable("the plugin that offered this action is gone"))?;
    let pending = ide_plugin::CodeAction {
        title: action.title.clone(),
        kind: action.kind.clone(),
        preferred: action.is_preferred,
        edits: Vec::new(),
        operations: Vec::new(),
        open: None,
        data: r.data,
        file_action: r.file,
    };
    let plugin = r.plugin.clone();
    let invocation = ide_plugin::Invocation { client: Some(window.to_owned()), ..Default::default() };
    let path = d.path.clone();
    let resolved = blocking(move || plugins.resolve_code_action(&plugin, &d, pending, invocation)).await?;
    let project = host.project(window)?;
    let roots = plugin_edit_roots(&project, &path);
    Ok(plugin_code_action_in(&r.plugin, &roots, ide_plugin::CodeAction { data: None, ..resolved }))
}

/// Cancellable code actions with the kinds the servers advertise (Refactor This, refactoring availability).
#[command(trust = trusted_file)]
pub async fn lsp_code_action_query(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    range: Range,
    only: Vec<String>,
) -> IdeResult<CodeActionQuery> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let (target, cancel) = begin_position_request(host, window, request, doc, range.start).await?;
    let range = project.lsp.injected_request_range(target, range);
    let result = async {
        let result = project.lsp.code_action_query(target, range, only.clone(), cancel.clone()).await;
        let (actions, advertised_kinds) = match result {
            Ok(query) => (Ok(query.actions), query.advertised_kinds),
            Err(e) => (Err(e), None),
        };
        let actions = with_ruff_organize_imports(host, window, doc, &only, actions, cancel.clone()).await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let actions = with_plugin_code_actions(host, window, &project, doc, range, &only, actions).await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let actions = prepare_actions(project, doc, version, actions?).await?;
        Ok(CodeActionQuery { actions, advertised_kinds })
    }
    .await;
    host.end_request(request);
    result
}

/// Resolves a code action's edit without applying it (intention preview).
#[command(trust = trusted_file)]
pub async fn lsp_resolve_code_action(
    host: &Host,
    window: &str,
    doc: DocId,
    action: CodeAction,
) -> IdeResult<CodeAction> {
    if action.edit.is_some() {
        return Ok(action);
    }
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let action = resolve_action(host, window, doc, action).await?;
    Ok(prepare_actions(project, doc, version, vec![action]).await?.remove(0))
}

/// Resolves (if needed), applies the edit, then runs the command of a code action.
#[command(trust = trusted_file)]
pub async fn lsp_apply_code_action(host: &Host, window: &str, doc: DocId, action: CodeAction) -> IdeResult<()> {
    let project = host.project(window)?;
    // A lazy action may carry a follow-up command beside its unresolved edit (vtsls' refactorings).
    let action = if action.edit.is_none() && (action.command.is_none() || action.data.is_some()) {
        let documents = project.documents.clone();
        let version = blocking(move || documents.version(doc)).await?;
        let action = resolve_action(host, window, doc, action).await?;
        prepare_actions(project.clone(), doc, version, vec![action]).await?.remove(0)
    } else {
        action
    };
    if let Some(reason) = &action.disabled_reason {
        return Err(ide_core::IdeError::invalid(reason.clone()));
    }
    if let Some(edit) = &action.edit {
        let documents = project.documents.clone();
        let edit = edit.clone();
        blocking(move || documents.apply_workspace_edit(&edit)).await?;
    }
    open_plugin_action_target(&action, window);
    if let Some(command) = &action.command
        && let Some(result) = run_plugin_server_command(host, window, doc, None, command).await
    {
        return result;
    }
    if let Some(command) = action.command
        && !(action.edit.is_some() && is_client_follow_up(&project, doc, None, &command).await)
    {
        project.lsp.execute_command(doc, command).await?;
    }
    Ok(())
}

/// The plugin and the file its action asks to show once applied.
fn plugin_action_open(action: &CodeAction) -> Option<(String, ide_core::IpcPath)> {
    if action.server != PLUGIN_SERVER {
        return None;
    }
    let r = action.data.clone().and_then(|d| serde_json::from_value::<PluginActionRef>(d).ok())?;
    Some((r.plugin, r.open?))
}

/// Opens the file a plugin's action asked to show, now that the action is applied.
fn open_plugin_action_target(action: &CodeAction, window: &str) {
    let (Some((plugin, path)), Some(plugins)) = (plugin_action_open(action), crate::plugins::editor_plugin_host())
    else {
        return;
    };
    plugins.open_file(&plugin, window, path);
}

/// A command after a code action's edit that no server provides: what other editors'
/// extensions do once the edit is applied (vtsls' `_typescript.didOrganizeImports`). The edit
/// is the action; there is nothing to run.
async fn is_client_follow_up(
    project: &crate::project::Project,
    doc: DocId,
    server: Option<ide_core::ServerId>,
    command: &Command,
) -> bool {
    let provided = project.lsp.provides_command(doc, server, &command.command).await;
    if !provided {
        tracing::debug!("skipping `{}` after the code action's edit: no server provides it", command.command);
    }
    !provided
}

/// A plugin can opt into rename policy for the document and anchor, including
/// an indexed symbol whose edits are provided by the host rather than the plugin.
#[command(trust = trusted_file)]
pub async fn lsp_rename_policy(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    new_name: Option<String>,
) -> IdeResult<crate::plugins::RenamePolicyCheck> {
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::RenamePolicy) else {
        return Ok(Default::default());
    };
    let project = host.project(window)?;
    let version = d.version;
    let invocation = plugin_invocation(host, window, &d.path);
    let symbol = indexed_symbol(host, window, doc, pos).await?;
    blocking(move || {
        let mut check = plugins.check_rename_policy(&d, pos, new_name.as_deref(), invocation.clone())?;
        if check.reason.is_some() {
            return Ok(check);
        }

        // A reference can be in a different language/file from its indexed
        // declaration. The policies of the actual definition must also run;
        // a user must not bypass a catalog policy by renaming from a usage.
        if let Some(symbol) = symbol {
            let mut checks = 0;
            for file in symbol.files.iter().filter(|file| !file.definitions.is_empty()) {
                let path = dunce::simplified(&file.path);
                let resolved = ide_plugin::resolve_in_root(&project.root, &path.to_string_lossy())
                    .map_err(|_| IdeError::new(ErrorKind::OutOfSync, "indexed rename target is no longer available"))?;
                if resolved != path {
                    return Err(IdeError::new(ErrorKind::OutOfSync, "indexed rename target changed"));
                }
                let (text, language, def_version, large) = if let Some(id) = project.documents.by_path(path) {
                    let snap = project.documents.text_snapshot(id)?;
                    (snap.text, snap.language, Some(snap.version), snap.large)
                } else {
                    let loaded =
                        project.documents.load_file_bounded(path, crate::plugins::navigation::MAX_DOCUMENT_BYTES)?;
                    let language = project.languages.detect(path, loaded.text.lines().next());
                    (loaded.text, language, None, loaded.large || loaded.binary)
                };
                let target = ProviderDocument {
                    path: path.to_path_buf(),
                    language: language.0,
                    version: u64::from(def_version.unwrap_or_default()),
                    text,
                };
                if !plugins.has_rename_policy_for(&target) {
                    continue;
                }
                if large
                    || file.version.zip(def_version).is_some_and(|(expected, actual)| expected != actual)
                    || crate::plugins::navigation::snapshot_hash(&target.text) != file.hash
                {
                    return Err(IdeError::new(
                        ErrorKind::OutOfSync,
                        "indexed rename target changed; wait for indexing",
                    ));
                }
                let def_invocation =
                    ide_plugin::Invocation { workspace_root: Some(project.tool_root(path)), ..invocation.clone() };
                for definition in &file.definitions {
                    if dunce::simplified(&target.path) == dunce::simplified(&d.path)
                        && definition.start <= pos
                        && pos < definition.end
                    {
                        // The current definition was checked already.
                        continue;
                    }
                    checks += 1;
                    if checks > 32 {
                        return Err(IdeError::invalid("Too many indexed definitions to check rename policy safely"));
                    }
                    let decision = plugins.check_rename_policy(
                        &target,
                        definition.start,
                        new_name.as_deref(),
                        def_invocation.clone(),
                    )?;
                    check.applies |= decision.applies;
                    if decision.reason.is_some() {
                        return Ok(decision);
                    }
                }
            }
        }
        if u64::from(project.documents.version(doc)?) != version {
            return Err(IdeError::new(ErrorKind::OutOfSync, "document changed while checking rename policy"));
        }
        Ok(check)
    })
    .await
}

async fn require_rename_policy(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    new_name: Option<String>,
) -> IdeResult<()> {
    if let Some(reason) = lsp_rename_policy(host, window, doc, pos, new_name).await?.reason {
        return Err(IdeError::invalid(reason));
    }
    Ok(())
}

#[command(trust = trusted_file)]
pub async fn lsp_prepare_rename(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Option<Range>> {
    require_rename_policy(host, window, doc, pos, None).await?;
    if let Some(symbol) = indexed_symbol(host, window, doc, pos).await? {
        let project = host.project(window)?;
        if let Some(refusal) = indexed_code_identifier(host, window, doc, symbol.range, None).await?
            && let Err(e) = project.lsp.prepare_rename(doc, pos).await
            && indexed_lsp_error(e)?.is_none()
        {
            return Err(refusal);
        }
        return blocking(move || {
            validate_indexed_symbol(&project, &symbol, None)?;
            Ok(Some(symbol.range))
        })
        .await;
    }
    let result = host.project(window)?.lsp.prepare_rename(doc, pos).await;
    let should_query_plugin = matches!(&result, Ok(None))
        || matches!(
            &result,
            Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable | ErrorKind::Protocol)
        );
    if should_query_plugin && let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Rename) {
        let invocation = plugin_invocation(host, window, &d.path);
        let found = plugin_call(move || plugins.provide_prepare_rename(&d, pos, invocation)).await.unwrap_or_default();
        if let Some((_, first)) = found.into_iter().next() {
            return Ok(Some(first.range));
        }
    }
    result
}

/// The Throwable class the caret at `pos` names, for the exception breakpoint intention.
#[command(trust = trusted_file)]
pub async fn lsp_exception_class_at(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<ExceptionClassRef>> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.exception_class_at(doc, pos, cancel).await;
    host.end_request(request);
    result
}

/// The class at `pos` and the members Pull Members Up / Push Members Down can move.
#[command(trust = trusted_file)]
pub async fn lsp_hierarchy_members(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: HierarchyRefactoring,
) -> IdeResult<HierarchyMembers> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.hierarchy_members(doc, pos, kind, cancel).await;
    host.end_request(request);
    result
}

/// Checks Pull Members Up / Push Members Down and computes the edit without applying it.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted_file)]
pub async fn lsp_hierarchy_refactor(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: HierarchyRefactoring,
    target: Option<String>,
    choices: Vec<HierarchyChoice>,
) -> IdeResult<HierarchyRefactored> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = project.lsp.hierarchy_refactor(doc, pos, kind, target, choices, cancel).await;
    host.end_request(request);
    let mut refactored = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut refactored.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(refactored)
    })
    .await
}

/// What can move at `pos` and where it can go (java-analyzer's `moveInfo`).
#[command(trust = trusted_file)]
pub async fn lsp_move_info(host: &Host, window: &str, request: RequestId, doc: DocId, pos: Pos) -> IdeResult<MoveInfo> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_move_info(doc, pos, cancel).await;
    host.end_request(request);
    result
}

/// Checks the chosen move of `kind` and computes its edit (java-analyzer's `move`).
#[command(trust = trusted_file)]
pub async fn lsp_move_edit(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: MoveKind,
    destination: MoveChoice,
) -> IdeResult<ServerRefactored> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_move_refactor(doc, pos, kind, destination, cancel).await;
    host.end_request(request);
    let mut refactored = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut refactored.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(refactored)
    })
    .await
}

#[command(trust = trusted_file)]
pub async fn lsp_signature_info(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<MethodSignature> {
    // The signature of the method at `pos`, for Change Signature.
    let project = host.project(window)?;
    let python = project.documents.language(doc)?.as_str() == "python";
    let cancel = host.begin_request(request);
    let result = if python {
        crate::python_signature::signature_info(host, window, doc, pos, cancel).await
    } else {
        project.lsp.change_signature_info(doc, pos, cancel).await
    };
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted_file)]
pub async fn lsp_change_signature(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    signature: MethodSignature,
    delegate: bool,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks changing the method at `pos` to `signature` and computes the edit without applying it.
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let python = project.documents.language(doc)?.as_str() == "python";
    let cancel = host.begin_request(request);
    let result = if python {
        crate::python_signature::change_signature(host, window, doc, pos, signature, confirmation, cancel).await
    } else {
        project.lsp.change_signature(doc, pos, signature, delegate, confirmation, cancel).await
    };
    host.end_request(request);
    let mut changed = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut changed.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(changed)
    })
    .await
}

fn json_argument(args: &str) -> IdeResult<serde_json::Value> {
    serde_json::from_str(args).map_err(|e| IdeError::invalid(format!("invalid refactoring arguments: {e}")))
}

fn json_strings(values: Vec<serde_json::Value>) -> Vec<String> {
    values.iter().map(serde_json::Value::to_string).collect()
}

#[command(trust = trusted_file)]
pub async fn lsp_java_move_destinations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: String,
    args: String,
) -> IdeResult<Vec<String>> {
    // Where a Java Move code action of `kind` can go; `args` (JSON) carries the code action's own
    // arguments back unchanged, and each destination comes back as JSON.
    // For Python (`python_move`), the movable names of the module.
    let args = json_argument(&args)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    if project.documents.language(doc)?.as_str() == "python" {
        let found = crate::python_move::symbols(host, window, doc, args, cancel).await;
        host.end_request(request);
        return found.map(json_strings);
    }
    let result = project.lsp.java_move_destinations(doc, kind, args, cancel).await;
    host.end_request(request);
    result.map(json_strings)
}

#[command(trust = trusted_file)]
pub async fn lsp_java_source_types(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    project_name: Option<String>,
) -> IdeResult<Vec<String>> {
    // The project's Java source types, for moving a member or type into a class.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_source_types(doc, project_name, cancel).await;
    host.end_request(request);
    result.map(json_strings)
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted_file)]
pub async fn lsp_java_move(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: String,
    args: String,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks a Java move and computes its edit without applying it.
    let args = json_argument(&args)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = if project.documents.language(doc)?.as_str() == "python" {
        crate::python_move::move_symbols(host, window, doc, args, confirmation, cancel).await
    } else {
        project.lsp.java_move(doc, kind, args, confirmation, cancel).await
    };
    host.end_request(request);
    let mut moved = result?;
    blocking(move || {
        if let Some(edit) = &mut moved.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(moved)
    })
    .await
}

#[command(trust = trusted_file)]
pub async fn lsp_extract_interface_info(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<ExtractInterfaceInfo> {
    // The Java class to extract an interface from: its members and the packages for the interface.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.extract_interface_info(doc, pos, cancel).await;
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted_file)]
pub async fn lsp_extract_interface(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    members: Vec<String>,
    name: String,
    destination: String,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks extracting a Java interface and computes its edit without applying it; `destination`
    // is one of the info's packages.
    let destination = json_argument(&destination)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.extract_interface(doc, pos, members, name, destination, confirmation, cancel).await;
    host.end_request(request);
    let mut extracted = result?;
    blocking(move || {
        if let Some(edit) = &mut extracted.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(extracted)
    })
    .await
}

/// Computes the rename edit without applying it, so the UI can preview conflicts.
#[command(trust = trusted_file)]
pub async fn lsp_rename(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    new_name: String,
) -> IdeResult<Renamed> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = async {
        require_rename_policy(host, window, doc, pos, Some(new_name.clone())).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let symbol = indexed_symbol(host, window, doc, pos).await?;
        let mut native_owned = false;
        let result = async {
            if let Some(symbol) = &symbol {
                let range = tokio::select! {
                    _ = cancel.cancelled() => return Err(ide_core::IdeError::cancelled()),
                    range = project.lsp.prepare_rename(doc, pos) => range?,
                };
                if range != Some(symbol.range) {
                    return Ok(Renamed::default());
                }
                native_owned = true;
            }
            project.lsp.rename(doc, pos, new_name.clone(), cancel.clone()).await
        }
        .await;
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        let mut renamed = match result {
            Ok(renamed) => renamed,
            Err(e) if symbol.is_some() && !native_owned => {
                let incomplete = indexed_lsp_error(e)?;
                if incomplete.is_none()
                    && let Some(symbol) = &symbol
                    && let Some(refusal) =
                        indexed_code_identifier(host, window, doc, symbol.range, Some(cancel.clone())).await?
                {
                    return Err(refusal);
                }
                Renamed { incomplete, ..Default::default() }
            }
            Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable | ErrorKind::Protocol) => {
                if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Rename) {
                    let cancel_ref = cancel.clone();
                    let name_clone = new_name.clone();
                    let invocation = ide_plugin::Invocation {
                        client: Some(window.to_owned()),
                        workspace_root: Some(project.tool_root(&d.path)),
                        ..Default::default()
                    };
                    let plugin_answers =
                        plugin_call(move || plugins.provide_rename(&d, pos, &name_clone, invocation, &cancel_ref))
                            .await
                            .unwrap_or_default();
                    let mut plugin_renamed = Renamed::default();
                    let path = project.documents.identity(doc)?.0;
                    if merge_plugin_rename(&project, &path, &mut plugin_renamed, plugin_answers)? {
                        let plugin_docs = project.clone();
                        let cancel_post = cancel.clone();
                        return blocking(move || {
                            if plugin_docs.documents.version(doc)? != version {
                                return Err(ide_core::IdeError::new(
                                    ErrorKind::OutOfSync,
                                    "document changed while computing rename; request it again",
                                ));
                            }
                            plugin_docs.documents.prepare_workspace_edit(&mut plugin_renamed.edit)?;
                            if cancel_post.is_cancelled() {
                                return Err(ide_core::IdeError::cancelled());
                            }
                            Ok(plugin_renamed)
                        })
                        .await;
                    }
                }
                return Err(e);
            }
            Err(e) => return Err(e),
        };
        if native_owned
            && !renamed.edit.files.iter().any(|file| match file {
                ide_core::FileEdit::Edit { edits, .. } => !edits.is_empty(),
                _ => true,
            })
        {
            return Err(ide_core::IdeError::invalid("Native server declined rename"));
        }
        let plugin_answers = if let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::Rename) {
            let cancel_ref = cancel.clone();
            let name_clone = new_name.clone();
            let invocation = ide_plugin::Invocation {
                client: Some(window.to_owned()),
                workspace_root: Some(project.tool_root(&d.path)),
                ..Default::default()
            };
            plugin_call(move || plugins.provide_rename(&d, pos, &name_clone, invocation, &cancel_ref))
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        blocking(move || {
            if project.documents.version(doc)? != version {
                return Err(ide_core::IdeError::new(
                    ErrorKind::OutOfSync,
                    "document changed while computing rename; request it again",
                ));
            }
            if let Some(symbol) = &symbol {
                merge_indexed_rename(&mut renamed, symbol, &new_name, &project.documents);
            }
            let path = project.documents.identity(doc)?.0;
            merge_plugin_rename(&project, &path, &mut renamed, plugin_answers)?;
            project.documents.prepare_workspace_edit(&mut renamed.edit)?;
            if !shorthands::split(&project, (&path, pos), &new_name, &mut renamed.edit, &cancel)? {
                renamed.preview = true;
            }
            if let Some(symbol) = &symbol {
                validate_indexed_symbol(&project, symbol, Some(&cancel))?;
            }
            if cancel.is_cancelled() {
                return Err(ide_core::IdeError::cancelled());
            }
            Ok(renamed)
        })
        .await
    }
    .await;
    host.end_request(request);
    result
}

/// Captures a TypeScript rename's original text before the rename is applied,
/// so its new errors can be found afterwards.
#[command(trust = trusted_file)]
pub async fn lsp_rename_baseline(
    host: &Host,
    window: &str,
    doc: DocId,
    edit: WorkspaceEdit,
) -> IdeResult<RenameCheckBaseline> {
    let project = host.project(window)?;
    project.lsp.rename_baseline(doc, edit).await
}

/// Lists the TypeScript errors a just-applied rename added compared with the
/// baseline captured before it. Leaves tsserver holding the current text.
#[command(trust = trusted_file)]
pub async fn lsp_rename_check(host: &Host, window: &str, doc: DocId, token: u32) -> IdeResult<RenameCheck> {
    let project = host.project(window)?;
    project.lsp.rename_check_after(doc, token).await
}

async fn indexed_code_identifier(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Range,
    cancel: Option<ide_core::CancellationToken>,
) -> IdeResult<Option<ide_core::IdeError>> {
    let project = host.project(window)?;
    let cancel = cancel.unwrap_or_default();
    blocking(move || {
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(None);
        }
        let s = ide_syntax::Snapshot::doc(doc, snap.version, &snap.language, &snap.text);
        let identifier = identifier_at(&project.structure, &s, range, &cancel);
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        if !identifier {
            return Ok(None);
        }
        let language = project.languages.get(&snap.language).map_or_else(|| snap.language.to_string(), |l| l.name);
        Ok(Some(ide_core::IdeError::invalid(format!(
            "The {language} language server can't rename this symbol; renaming only the plugin's indexed names would leave it half renamed"
        ))))
    })
    .await
}

fn merge_plugin_rename(
    project: &crate::Project,
    path: &Path,
    renamed: &mut Renamed,
    answers: Vec<(String, crate::plugins::RenameEdits)>,
) -> IdeResult<bool> {
    use ide_core::FileEdit;
    let roots = plugin_edit_roots(project, path);
    let had_existing = !renamed.edit.files.is_empty();
    let mut added = false;
    for (_plugin, files) in answers {
        for (raw_path, edits) in files {
            if edits.is_empty() {
                continue;
            }
            let path = ide_plugin::resolve_writable_in_roots(&roots, &raw_path.to_string_lossy())
                .map_err(IdeError::invalid)?;
            let simplified = dunce::simplified(&path).to_path_buf();
            if let Some(FileEdit::Edit { edits: existing, .. }) = renamed.edit.files.iter_mut().find(|op| {
                matches!(op, FileEdit::Edit { path: target, .. } if dunce::simplified(target) == simplified.as_path())
            }) {
                for edit in edits {
                    let overlaps = existing.iter().any(|e| {
                        edit.range.start < e.range.end && e.range.start < edit.range.end || (edit.range == e.range)
                    });
                    if !overlaps {
                        existing.push(edit);
                        added = true;
                    }
                }
            } else {
                renamed.edit.files.push(FileEdit::Edit { path: path.into(), edits, version: None });
                added = true;
            }
        }
    }
    if added && (had_existing || renamed.edit.files.len() > 1) {
        renamed.preview = true;
    }
    Ok(added)
}

fn merge_indexed_rename(
    renamed: &mut Renamed,
    symbol: &crate::plugins::navigation::IndexedSymbol,
    new_name: &str,
    documents: &ide_workspace::Documents,
) {
    use ide_core::FileEdit;
    renamed.preview = true;
    let server = std::mem::take(&mut renamed.edit.files);
    let mut additions: Vec<Vec<FileEdit>> = vec![vec![]; server.len() + 1];
    for file in &symbol.files {
        if ide_core::real_path::names_git_dir(&file.path) {
            continue;
        }
        let mut path = dunce::simplified(&file.path).to_path_buf();
        let mut at = server.len();
        for (index, operation) in server.iter().enumerate() {
            match operation {
                FileEdit::Edit { path: target, .. } if dunce::simplified(target) == path.as_path() => {
                    at = index;
                    break;
                }
                FileEdit::Rename { from, to } => {
                    if let Ok(suffix) = path.strip_prefix(dunce::simplified(from)) {
                        path = dunce::simplified(to).join(suffix);
                    }
                }
                _ => {}
            }
        }
        let covered: Vec<_> = server[at..]
            .iter()
            .take_while(|operation| matches!(operation, FileEdit::Edit { .. }))
            .filter_map(|operation| match operation {
                FileEdit::Edit { path: target, edits, .. } if dunce::simplified(target) == path.as_path() => {
                    Some(edits)
                }
                _ => None,
            })
            .flatten()
            .collect();
        let edits: Vec<_> = file
            .ranges
            .iter()
            .filter(|range| {
                !covered.iter().any(|native| {
                    native.range == **range || (native.range.start < range.end && range.start < native.range.end)
                })
            })
            .map(|range| TextEdit { range: *range, new_text: new_name.to_owned() })
            .collect();
        if edits.is_empty() {
            continue;
        }
        additions[at].push(FileEdit::Edit {
            path: path.into(),
            version: documents
                .by_path(&file.path)
                .and_then(|id| documents.version(id).ok())
                .and_then(|v| i32::try_from(v).ok()),
            edits,
        });
    }
    for (index, operation) in server.into_iter().enumerate() {
        renamed.edit.files.push(operation);
        renamed.edit.files.append(&mut additions[index]);
    }
    renamed.edit.files.append(additions.last_mut().expect("one trailing batch"));
    renamed.edit.deduplicate();
}

#[command(trust = trusted_file)]
pub async fn lsp_format(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::format(host, window, doc, range, options).await
}

#[command(trust = trusted)]
pub async fn lsp_format_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::format_text(host, window, path, text, options).await
}

/// Apply Ruff's safe lint fixes (`ruff check --fix-only`) to the current unsaved Python document.
#[command(trust = trusted_file)]
pub async fn ruff_fix(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::ruff_fix(host, window, doc).await
}

/// Apply Ruff's safe lint fixes to a Python text snapshot without writing the file.
#[command(trust = trusted)]
pub async fn ruff_fix_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::ruff_fix_text(host, window, path, text).await
}

/// The edits `go fix` makes to a Go text snapshot, without writing the file.
#[command(trust = trusted)]
pub async fn go_fix_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    request: RequestId,
) -> IdeResult<Vec<TextEdit>> {
    crate::go_fix::go_fix_text(host, window, path, text, request).await
}

#[command(trust = trusted)]
pub async fn lsp_source_action_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    kind: String,
    request: RequestId,
) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let result = project.lsp.source_action_text(&path, &language, &text, &kind, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_snapshot_diagnostics(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    request: RequestId,
) -> IdeResult<Vec<ide_core::Diagnostic>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let on_disk = if project.documents.by_path(&path).is_none() {
        let (documents, path) = (project.documents.clone(), path.clone());
        let max = documents.max_code_insight_bytes() as usize;
        let loaded = blocking(move || documents.load_file_bounded(&path, max)).await;
        loaded.is_ok_and(|disk| {
            !disk.binary && ide_text::normalize_line_endings(&disk.text) == ide_text::normalize_line_endings(&text)
        })
    } else {
        false
    };
    let result = project.lsp.snapshot_diagnostics(&path, &language, &text, on_disk, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_snapshot_completion(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    pos: Pos,
    request: RequestId,
) -> IdeResult<Vec<CompletionItem>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let result = project.lsp.snapshot_completion(&path, &language, &text, pos, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted_file)]
pub async fn lsp_inlay_hints(host: &Host, window: &str, doc: DocId, range: Range) -> IdeResult<Vec<InlayHint>> {
    let lsp = host.project(window)?.lsp.clone();
    let android = super::android_resources::inlay_hints(host, window, doc, range);
    let providers = plugin_providers(host, window, doc, ProviderKind::InlayHints);
    let plugin = async {
        let Some((plugins, d)) = providers else { return Vec::new() };
        plugin_call(move || plugins.provide_inlay_hints(&d, range)).await.unwrap_or_default()
    };
    let (result, hints, android) = tokio::join!(lsp.inlay_hints(doc, range), plugin, android);
    if hints.is_empty() && android.is_empty() {
        return result;
    }
    let server = match result {
        Ok(server) => server,
        Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable) => Vec::new(),
        Err(e) => return Err(e),
    };
    let mut merged = crate::plugins::merge_inlay_hints(server, hints, range);
    merged.extend(android);
    Ok(merged)
}

/// Puts the working copy back on `path`'s servers when a revision pane goes away, so the pane's session never outlives it (a file nobody else has open closes with the pane and needs no restore).
#[command(trust = trusted)]
pub fn lsp_restore_revision(host: &Host, window: &str, path: String) -> IdeResult<bool> {
    let project = host.project(window)?;
    Ok(project.lsp.restore_revision_path(std::path::Path::new(&path), false, None))
}

#[command(trust = trusted_file)]
pub async fn lsp_semantic_tokens(host: &Host, window: &str, doc: DocId) -> IdeResult<Option<SemanticTokens>> {
    // A revision pane's colours would need the server's revision token request;
    // until it exists, no tokens is the honest answer (not an error).
    if is_revision_document(host, window, doc).is_some() {
        return Ok(None);
    }
    let lsp = host.project(window)?.lsp.clone();
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::SemanticTokens) else {
        return lsp.semantic_tokens(doc).await;
    };
    let (result, tokens) =
        tokio::join!(lsp.semantic_tokens(doc), plugin_call(move || plugins.provide_semantic_tokens(&d)));
    let tokens = tokens.unwrap_or_default();
    if tokens.is_empty() {
        return result;
    }
    let server = match result {
        Ok(server) => server,
        Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable) => None,
        Err(e) => return Err(e),
    };
    Ok(Some(crate::plugins::merge_semantic_tokens(server, tokens)))
}

/// The semantic tokens of `range`, for a document whose `lsp_semantic_tokens` answer came back
/// `by_range` (a file too large for the server's whole-file answer); cancellable while scrolling.
#[command(trust = trusted_file)]
pub async fn lsp_semantic_tokens_range(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    range: Range,
) -> IdeResult<Option<SemanticTokens>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        r = lsp.semantic_tokens_range(doc, range, cancel.clone()) => r,
        _ = cancel.cancelled() => Err(IdeError::cancelled()),
    };
    host.end_request(request);
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::SemanticTokens) else {
        return result;
    };
    let server = result?;
    let lines = range.start.line..=range.end.line;
    let tokens: Vec<_> = plugin_call(move || plugins.provide_semantic_tokens(&d))
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|t| lines.contains(&t.range.start.line))
        .collect();
    if tokens.is_empty() {
        return Ok(server);
    }
    Ok(Some(crate::plugins::merge_semantic_tokens(server, tokens)))
}

#[command(trust = trusted_file)]
pub async fn lsp_code_lens(host: &Host, window: &str, doc: DocId, implementations: bool) -> IdeResult<Vec<CodeLens>> {
    let server = host.project(window)?.lsp.code_lens(doc, implementations).await;
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::CodeLenses) else {
        return server;
    };
    let items = plugin_call(move || plugins.language_code_lenses(&d)).await.unwrap_or_default();
    let mut out = provider_server(server)?;
    out.extend(items.into_iter().map(|(plugin, i)| CodeLens {
        range: i.range,
        command: Some(Command {
            title: i.title,
            command: format!("openidea.plugin-language:{plugin}:{}", i.command),
            arguments: vec![serde_json::json!(serde_json::to_string(&i.argument).unwrap_or_default())],
        }),
    }));
    Ok(out)
}

/// Links in a document (`href`s, Markdown links, `#include`s…) from its language servers.
#[command(trust = trusted_file)]
pub async fn lsp_document_links(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<DocumentLink>> {
    let server = host.project(window)?.lsp.document_links(doc).await;
    let Some((plugins, d)) = plugin_providers(host, window, doc, ProviderKind::DocumentLinks) else {
        return server;
    };
    let root = host.project(window)?.tool_root(&d.path);
    let items = plugin_call(move || plugins.language_document_links(&d)).await.unwrap_or_default();
    let mut out = provider_server(server)?;
    out.extend(items.into_iter().filter_map(|i| {
        let url = i.target.starts_with("https://") || i.target.starts_with("http://");
        if !url && ide_core::is_virtual_uri(&i.target) {
            return None;
        }
        Some(DocumentLink {
            range: i.range,
            path: (!url).then(|| {
                {
                    let path = std::path::PathBuf::from(&i.target);
                    if path.is_absolute() { path } else { root.join(path) }
                }
                .into()
            }),
            url: url.then_some(i.target),
            fragment: None,
            tooltip: None,
        })
    }));
    Ok(out)
}

/// URLs of the JSON schemas a JSON or YAML document is checked against.
#[command(trust = trusted_file)]
pub async fn lsp_document_schemas(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<String>> {
    host.project(window)?.lsp.document_schemas(doc).await
}

/// Colors in a document from its language servers (Tailwind classes, CSS values…).
#[command(trust = trusted_file)]
pub async fn lsp_document_colors(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<DocumentColor>> {
    let lsp = host.project(window)?.lsp.clone();
    let (result, resources) =
        tokio::join!(lsp.document_colors(doc), super::android_resources::colors(host, window, doc));
    if resources.is_empty() {
        return result;
    }
    let mut colors = result.unwrap_or_default();
    colors.extend(resources);
    Ok(colors)
}

/// How the server that reported `color` writes it with new components.
#[command(trust = trusted_file)]
pub async fn lsp_color_presentations(
    host: &Host,
    window: &str,
    doc: DocId,
    color: DocumentColor,
) -> IdeResult<Vec<ColorPresentation>> {
    host.project(window)?.lsp.color_presentations(doc, color).await
}

#[command(trust = trusted_file)]
pub async fn lsp_call_hierarchy(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
) -> IdeResult<CallHierarchy> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.call_hierarchy(doc, pos, direction, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted_file)]
pub async fn lsp_type_hierarchy(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
) -> IdeResult<Vec<HierarchyItem>> {
    type_hierarchy_at(host, window, request, doc, pos, direction, false).await.map(|h| h.items)
}

/// [`lsp_type_hierarchy`] with the type it is for. A command of its own: clients and servers of
/// other builds expect the list from that one.
#[command(trust = trusted_file)]
pub async fn lsp_rooted_type_hierarchy(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
) -> IdeResult<TypeHierarchy> {
    type_hierarchy_at(host, window, request, doc, pos, direction, true).await
}

async fn type_hierarchy_at(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
    rooted: bool,
) -> IdeResult<TypeHierarchy> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.type_hierarchy(doc, pos, direction, rooted, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = always)]
pub fn lsp_servers(host: &Host, window: &str) -> IdeResult<Vec<ServerInfo>> {
    Ok(host.project(window)?.lsp.used_servers())
}

#[command(trust = always)]
pub fn lsp_document_servers(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<ServerId>> {
    Ok(host.project(window)?.lsp.document_servers(doc))
}

/// Answers a server's `window/showMessageRequest` question (`null`: dismissed). It runs where the
/// language server runs: the question waits in that process, a remote project's server included.
#[command(trust = outside_project)]
pub fn lsp_message_request_answer(id: u32, choice: Option<String>) -> IdeResult<()> {
    ide_lsp::answer_message_request(id, choice);
    Ok(())
}

/// Re-emits the language servers' current diagnostics (the UI loaded after they arrived).
#[command(trust = always)]
pub fn lsp_resend_diagnostics(host: &Host, window: &str) -> IdeResult<()> {
    host.project(window)?.lsp.resend_diagnostics();
    Ok(())
}

#[command(trust = outside_project)]
pub async fn lsp_restart(host: &Host, window: &str, server: ServerId) -> IdeResult<()> {
    let project = host.project(window)?;
    let java = project.lsp.servers().iter().any(|s| s.id == server && s.name == "jdtls");
    project.lsp.restart(server).await?;
    if java && let Some(bridge) = &project.kotlin_bridge {
        bridge.schedule();
    }
    Ok(())
}

/// Stops a language server; it starts again when a file it serves is opened.
#[command(trust = outside_project)]
pub async fn lsp_stop(host: &Host, window: &str, server: ServerId) -> IdeResult<()> {
    host.project(window)?.lsp.stop(server).await
}

/// Restarts the language servers named `name` in every open project, so a tool installed or
/// updated from one window is what all of them run (not only that window's project).
#[command(trust = trusted)]
pub async fn lsp_restart_named(host: &Host, name: String) -> IdeResult<()> {
    for project in host.projects() {
        let ids: Vec<ServerId> = project.lsp.servers().into_iter().filter(|s| s.name == name).map(|s| s.id).collect();
        if ids.is_empty() {
            continue;
        }
        for id in ids {
            if let Err(e) = project.lsp.restart(id).await {
                tracing::warn!(server = %name, root = %project.root.display(), "restart after a tool update: {e}");
            }
        }
        if name == "jdtls"
            && let Some(bridge) = &project.kotlin_bridge
        {
            bridge.schedule();
        }
    }
    Ok(())
}

/// Applies a (previewed) workspace edit, e.g. after rename confirmation.
/// Returns the history id that undoes it.
#[command(trust = always)]
pub async fn apply_workspace_edit(host: &Host, window: &str, edit: WorkspaceEdit) -> IdeResult<Option<u32>> {
    let project = host.project(window)?;
    blocking(move || {
        record_before_multi_file_edit(&project, &edit);
        project.documents.apply_workspace_edit_recorded(&edit)
    })
    .await
}

/// [`apply_workspace_edit`] for the MCP server's tools: undoable the same way, but the UI does
/// not announce it as a refactoring.
pub async fn apply_agent_workspace_edit(host: &Host, window: &str, edit: WorkspaceEdit) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        record_before_multi_file_edit(&project, &edit);
        project.documents.apply_agent_workspace_edit(&edit)
    })
    .await
}

/// Multi-file edits leave a Local History point to go back to.
fn record_before_multi_file_edit(project: &crate::Project, edit: &WorkspaceEdit) {
    let paths: Vec<&std::path::Path> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            ide_core::FileEdit::Edit { path, .. } => Some(&**path),
            _ => None,
        })
        .collect();
    if edit.files.len() > 1 {
        project.record_before_refactoring(&paths, "Apply changes");
    }
}

#[command(trust = always)]
pub async fn prepare_workspace_edit(host: &Host, window: &str, mut edit: WorkspaceEdit) -> IdeResult<WorkspaceEdit> {
    let project = host.project(window)?;
    blocking(move || {
        project.documents.prepare_workspace_edit(&mut edit)?;
        Ok(edit)
    })
    .await
}

#[command(trust = always)]
pub async fn undo_workspace_edit(host: &Host, window: &str, id: u32) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || project.documents.undo_workspace_edit(id)).await
}

#[command(trust = always)]
pub async fn redo_workspace_edit(host: &Host, window: &str, id: u32) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || project.documents.redo_workspace_edit(id)).await
}

/// Runs a server command (`workspace/executeCommand`), e.g. a completion item's
/// follow-up command. Edits the server requests arrive via `workspace/applyEdit`.
#[command(trust = trusted_file)]
pub async fn lsp_execute_command(host: &Host, window: &str, doc: DocId, command: Command) -> IdeResult<()> {
    if let Some(rest) = command.command.strip_prefix("openidea.plugin-language:") {
        let (plugin, command_id) =
            rest.split_once(':').ok_or_else(|| ide_core::IdeError::invalid("Invalid plugin command"))?;
        let plugins = crate::plugins::editor_plugin_host()
            .ok_or_else(|| ide_core::IdeError::not_found("Plugin host unavailable"))?;
        let argument = command
            .arguments
            .first()
            .and_then(|a| a.as_str())
            .and_then(|s| serde_json::from_str::<Option<String>>(s).ok())
            .flatten();
        let project = host.project(window)?;
        let snap = project.documents.snapshot(doc)?;
        let invocation = ide_plugin::Invocation {
            client: Some(window.into()),
            workspace_root: Some(project.tool_root(&snap.path)),
            editor: Some(ide_plugin::EditorContext {
                path: snap.path.0.clone(),
                language: snap.language.0,
                selections: vec![],
                visible_lines: None,
            }),
            selected_paths: vec![snap.path.0],
            ..Default::default()
        };
        let (plugin, command_id) = (plugin.to_owned(), command_id.to_owned());
        return blocking(move || plugins.run_language_command(&plugin, &command_id, argument.as_deref(), invocation))
            .await;
    }
    if let Some(result) = run_plugin_server_command(host, window, doc, None, &command).await {
        return result;
    }
    host.project(window)?.lsp.execute_command(doc, command).await
}

/// Runs `command` through the plugin that claims it (`[[contributes.serverCommands]]`)
/// when no server of the document executes it itself: a code lens, code action or inlay
/// hint may carry a command the server leaves to the client. `None` when no plugin does.
async fn run_plugin_server_command(
    host: &Host,
    window: &str,
    doc: DocId,
    server: Option<ServerId>,
    command: &Command,
) -> Option<IdeResult<()>> {
    let plugins = crate::plugins::editor_plugin_host()?;
    let project = host.project(window).ok()?;
    if project.lsp.provides_command(doc, server, &command.command).await {
        return None;
    }
    let (plugin, run) = plugins.server_command(&project.lsp.server_names(doc, server), &command.command)?;
    let snap = match project.documents.snapshot(doc) {
        Ok(snap) => snap,
        Err(e) => return Some(Err(e)),
    };
    let invocation = ide_plugin::Invocation {
        client: Some(window.into()),
        workspace_root: Some(project.tool_root(&snap.path)),
        editor: Some(ide_plugin::EditorContext {
            path: snap.path.0.clone(),
            language: snap.language.0,
            selections: vec![],
            visible_lines: None,
        }),
        selected_paths: vec![snap.path.0],
        ..Default::default()
    };
    let arguments = serde_json::Value::Array(command.arguments.clone()).to_string();
    Some(blocking(move || plugins.run_language_command(&plugin, &run, Some(&arguments), invocation)).await)
}

#[command(trust = trusted_file)]
pub async fn lsp_resolve_command(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    server: ServerId,
    command: Command,
    answers: Vec<FormAnswer>,
) -> IdeResult<Option<CommandForm>> {
    // Resolves an interactive command without applying edits or executing it.
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.resolve_command(doc, server, command, answers, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted_file)]
pub async fn lsp_resolve_enum(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    server: ServerId,
    query: EnumQuery,
) -> IdeResult<Vec<FormEnumEntry>> {
    // Lists a lazyEnum form field's entries for the user's query; never applies edits.
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.resolve_enum(doc, server, query, cancel).await;
    host.end_request(request);
    result
}
#[command(trust = trusted_file)]
pub async fn lsp_execute_code_action(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    action: CodeAction,
    answers: Vec<FormAnswer>,
) -> IdeResult<Vec<ide_core::IpcPath>> {
    // Applies an explicitly invoked action after the interactive answers have been validated.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = async {
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        let edited = action.edit.is_some();
        // A plugin's action may name a file to show once applied; the caller opens it.
        let open = plugin_action_open(&action).map(|(_, path)| path);
        if let Some(edit) = action.edit {
            let documents = project.documents.clone();
            tokio::task::spawn_blocking(move || documents.apply_workspace_edit(&edit))
                .await
                .map_err(|e| ide_core::IdeError::internal(e.to_string()))??;
        }
        if let Some(command) = &action.command
            && let Some(result) = run_plugin_server_command(host, window, doc, Some(action.server), command).await
        {
            return result.map(|()| Vec::new());
        }
        match action.command {
            Some(command) if edited && is_client_follow_up(&project, doc, Some(action.server), &command).await => {
                Ok(Vec::new())
            }
            Some(command) => project
                .lsp
                .execute_action_command(doc, action.server, command, answers, cancel)
                .await
                .map(|paths| paths.into_iter().map(ide_core::IpcPath::from).collect()),
            None => Ok(open.into_iter().collect()),
        }
    }
    .await;
    host.end_request(request);
    result
}

/// Commands of this module the remote server answers.
/// Versioned plugin visuals, refreshed after the editor synchronizes its buffer.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginLanguageVisuals {
    pub version: u64,
    pub injections: Vec<ide_plugin::language_features::Injection>,
    pub colors: Vec<(String, ide_plugin::language_features::ColorInfo)>,
    pub gutter_actions: Vec<(String, ide_plugin::language_features::GutterAction)>,
    pub hover_actions: Vec<(String, ide_plugin::language_features::HoverAction)>,
    /// Plugins whose gutter-actions call ran past the edit-path budget and was dropped: they
    /// gave no answer, so the editor asks again.
    pub late_gutter_actions: Vec<String>,
}
#[command(trust = trusted_file)]
pub async fn plugin_language_visuals(host: &Host, window: &str, doc: DocId) -> IdeResult<PluginLanguageVisuals> {
    let project = host.project(window)?;
    let language = project.documents.language(doc)?;
    let plugins = crate::plugins::editor_plugin_host().filter(|plugins| {
        [ProviderKind::Injections, ProviderKind::Colors, ProviderKind::GutterActions, ProviderKind::HoverActions]
            .into_iter()
            .any(|kind| plugins.provides_for(kind, &language.0))
    });
    let snap = if plugins.is_some() { Some(project.documents.snapshot(doc)?) } else { None };
    let root = snap.as_ref().map(|snap| project.tool_root(&snap.path));
    let version = match &snap {
        Some(snap) => snap.version,
        None => project.documents.version(doc)?,
    };
    let generation = project.lsp.injection_generation();
    blocking(move || {
        let mut out = PluginLanguageVisuals {
            version: u64::from(version),
            injections: vec![],
            colors: vec![],
            gutter_actions: vec![],
            hover_actions: vec![],
            late_gutter_actions: vec![],
        };
        if let (Some(snap), Some(plugins), Some(root)) = (snap, plugins, root) {
            let d = ProviderDocument {
                path: snap.path.0,
                language: snap.language.0,
                version: u64::from(snap.version),
                text: snap.text,
            };
            if d.text.len() <= crate::plugins::navigation::MAX_DOCUMENT_BYTES {
                out.injections = plugins.provide_injections(&d);
                out.colors = plugins.language_colors(&d);
                (out.gutter_actions, out.late_gutter_actions) = plugins.language_gutter_actions(&d, Some(&root));
                out.hover_actions = plugins.language_hover_actions(&d, Some(&root));
            }
        }
        project.lsp.set_injections_at(
            doc,
            version,
            out.injections
                .iter()
                .map(|i| ide_lsp::InjectedRange {
                    range: i.range,
                    language: ide_core::LanguageId::new(i.language.clone()),
                })
                .collect(),
            generation,
        );
        Ok(out)
    })
    .await
}
/// The gutter actions of plugin language visuals alone: asking again for the plugins that were
/// too late leaves the document's injections, colors and hover actions as they are.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginGutterActions {
    pub actions: Vec<(String, ide_plugin::language_features::GutterAction)>,
    /// As [`PluginLanguageVisuals::late_gutter_actions`].
    pub late: Vec<String>,
}
#[command(trust = trusted_file)]
pub async fn plugin_gutter_actions(host: &Host, window: &str, doc: DocId) -> IdeResult<PluginGutterActions> {
    let project = host.project(window)?;
    let language = project.documents.language(doc)?;
    let plugins = crate::plugins::editor_plugin_host()
        .filter(|plugins| plugins.provides_for(ProviderKind::GutterActions, &language.0));
    let Some(plugins) = plugins else {
        return Ok(PluginGutterActions { actions: vec![], late: vec![] });
    };
    let snap = project.documents.snapshot(doc)?;
    let root = project.tool_root(&snap.path);
    blocking(move || {
        let d = ProviderDocument {
            path: snap.path.0,
            language: snap.language.0,
            version: u64::from(snap.version),
            text: snap.text,
        };
        let (actions, late) = if d.text.len() <= crate::plugins::navigation::MAX_DOCUMENT_BYTES {
            plugins.language_gutter_actions(&d, Some(&root))
        } else {
            Default::default()
        };
        Ok(PluginGutterActions { actions, late })
    })
    .await
}
#[command(trust = trusted_file)]
pub async fn plugin_color_presentations(
    host: &Host,
    window: &str,
    doc: DocId,
    plugin: String,
    color: ide_plugin::language_features::ColorInfo,
) -> IdeResult<Vec<String>> {
    let snap = host.project(window)?.documents.snapshot(doc)?;
    blocking(move || {
        let d = ProviderDocument {
            path: snap.path.0,
            language: snap.language.0,
            version: u64::from(snap.version),
            text: snap.text,
        };
        if !crate::plugins::language_features::valid_range(&d, color.range) {
            return Err(ide_core::IdeError::invalid("Invalid color range"));
        }
        Ok(crate::plugins::editor_plugin_host()
            .map(|p| p.language_color_presentations(&plugin, &d, color))
            .unwrap_or_default())
    })
    .await
}
#[command(trust = trusted)]
pub fn plugin_formatters() -> IdeResult<Vec<crate::plugins::language_features::FormatterChoice>> {
    Ok(crate::plugins::editor_plugin_host().map(|p| p.formatter_choices()).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    #[tokio::test(flavor = "multi_thread")]
    async fn plugins_edit_next_to_a_loose_file_not_next_to_the_windows_first_one() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(&base.join("app")));
        for dir in ["first", "second"] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
            std::fs::write(base.join(dir).join("a.txt"), "x\n").unwrap();
        }
        let light = host.open_light("main", &base.join("first/a.txt")).unwrap();
        assert_eq!(super::plugin_edit_roots(&light, &base.join("second/a.txt")), [base.join("second")]);
        let invocation_root = || super::plugin_invocation(&host, "main", &base.join("second/a.txt")).workspace_root;
        assert_eq!(invocation_root(), Some(base.join("second")));
        let mut renamed = super::Renamed::default();
        let edit = ide_core::TextEdit { range: super::Range::default(), new_text: "y".into() };
        let answers = vec![("p".to_owned(), vec![(base.join("second/b.txt"), vec![edit])])];
        std::fs::write(base.join("second/b.txt"), "x\n").unwrap();
        assert!(super::merge_plugin_rename(&light, &base.join("second/a.txt"), &mut renamed, answers.clone()).unwrap());
        assert!(super::merge_plugin_rename(&light, &base.join("first/a.txt"), &mut renamed, answers).is_err());
        let project = host.open_project("main", &base.join("first")).unwrap();
        assert!(super::plugin_edit_roots(&project, &base.join("second/a.txt")).contains(&base.join("first")));
        assert_eq!(invocation_root(), Some(base.join("first")));
        host.shutdown().await;
    }

    #[tokio::test]
    async fn disk_class_name_comes_from_bytecode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("moved.class");
        // Class header, UTF-8 and Class constants, then access_flags and this_class.
        let bytes = b"\xca\xfe\xba\xbe\0\0\0\x3d\0\x03\x01\0\x0d\x70/Outer$Inner\x07\0\x01\0\x21\0\x02";
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(read_internal_class_name(&path).await.unwrap(), "p/Outer$Inner");
        std::fs::write(&path, b"invalid").unwrap();
        assert_eq!(read_internal_class_name(&path).await.unwrap_err().kind, ErrorKind::NotFound);
    }

    #[test]
    fn a_plugin_offering_ghost_text_keeps_the_editor_asking() {
        use super::*;
        let none = || Err(ide_core::IdeError::unavailable("No server supports inline completion"));
        // Nothing this time (cancelled by the next keystroke): an empty answer, not "unavailable".
        assert!(inline_items(none(), Some((true, Vec::new()))).unwrap().is_empty());
        // No plugin for this language: the servers' answer as it is.
        assert!(inline_items(none(), Some((false, Vec::new()))).is_err());
        assert!(inline_items(none(), None).is_err());
        let s = |plugin: &str, text: &str| {
            (plugin.to_owned(), ide_plugin::InlineSuggestion { insert_text: text.into(), replace: None })
        };
        let texts = |items: IdeResult<Vec<InlineCompletionItem>>| {
            items.unwrap().into_iter().map(|i| (i.insert_text, i.server == PLUGIN_SERVER)).collect::<Vec<_>>()
        };
        assert_eq!(texts(inline_items(none(), Some((true, vec![s("p", "a + b")])))), [("a + b".into(), true)]);

        let server = |text: &str| InlineCompletionItem {
            insert_text: text.into(),
            range: None,
            filter_text: None,
            command: None,
            server: ServerId(1),
        };
        let servers = || Ok(vec![server("x"), server("y")]);
        // The servers' variants first, then each plugin's, without repeats.
        assert_eq!(
            texts(inline_items(servers(), Some((true, vec![s("p", "y"), s("p", "z"), s("q", "z"), s("q", "w")])))),
            [("x".into(), false), ("y".into(), false), ("z".into(), true), ("w".into(), true)]
        );
        // Plugins with nothing (or late): the servers' variants unchanged.
        assert_eq!(
            texts(inline_items(servers(), Some((true, Vec::new())))),
            [("x".into(), false), ("y".into(), false)]
        );
        assert_eq!(texts(inline_items(servers(), None)), [("x".into(), false), ("y".into(), false)]);
    }

    #[test]
    fn a_completion_word_is_its_line_and_what_precedes_it() {
        use super::*;
        let word = |text: &str, line: u32, col: u32| {
            let line_text = text.split('\n').nth(line as usize)?.trim_end_matches('\r');
            CompletionWord::at_line(line_text, line, col)
        };
        let before = |text: &str, line: u32, col: u32| word(text, line, col).map(|w| w.before);
        assert_eq!(before("Book.findByTitle", 0, 16).as_deref(), Some("Book."));
        // Typing on in the word, or deleting back into it, is the same word.
        assert_eq!(word("Book.findByTitleA", 0, 17), word("Book.findBy", 0, 11));
        assert_eq!(word("Book.findBy", 0, 5), word("Book.findBy", 0, 11));
        // Another line, or a change before the word, is another one.
        assert_ne!(word("a\nBook.find", 1, 9), word("Book.find\na", 0, 9));
        assert_ne!(word("Book.find", 0, 9), word("Look.find", 0, 9));
        // Columns count UTF-16 units; CRLF line ends don't count.
        assert_eq!(before("😀 x.ab", 0, 7).as_deref(), Some("😀 x."));
        assert_eq!(before("x.ab\r\nnext", 0, 4).as_deref(), Some("x."));
        assert_eq!(word("short", 0, 9), None);
        assert_eq!(word("short", 3, 0), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn python_optimize_imports_without_a_server_runs_ruff_on_the_unsaved_text() {
        use super::*;
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("main.py");
        std::fs::write(&file, "import os\n").unwrap();
        std::fs::write(root.join("notes.txt"), "import sys\n").unwrap();
        // A stand-in Ruff that checks its arguments and removes the unused import.
        let ruff = base.join("ruff");
        std::fs::write(
            &ruff,
            "#!/bin/sh\n[ \"$1 $2 $3 $4 $5\" = \"check --extend-select I --fixable I,F401\" ] || exit 2\nsed '/^import sys$/d'\n",
        )
        .unwrap();
        std::fs::set_permissions(&ruff, std::fs::Permissions::from_mode(0o755)).unwrap();
        let host = crate::Host::new(crate::HostConfig {
            config_dir: base.join("config"),
            data_dir: base.join("data"),
            local_data_dir: base.join("local"),
            languages: std::sync::Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: std::sync::Arc::default(),
            sink_for: Box::new(|_| std::sync::Arc::new(|_| {})),
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        project
            .settings
            .set(
                ide_workspace::settings::SettingsScope::Project,
                "languages.ruff.path",
                ruff.to_string_lossy().into_owned().into(),
            )
            .unwrap();
        let doc = project.documents.open(&file).unwrap().id;
        project
            .documents
            .apply_edits(
                doc,
                &[TextEdit { range: Range::new(Pos::default(), Pos::default()), new_text: "import sys\n".into() }],
            )
            .unwrap();
        let cancel = CancellationToken::new();
        let only = [ORGANIZE_IMPORTS.to_owned()];
        // A server that offers organize imports keeps the request to itself.
        let server = CodeAction { kind: Some(ORGANIZE_IMPORTS.into()), ..action_stub() };
        let kept =
            with_ruff_organize_imports(&host, "main", doc, &only, Ok(vec![server]), cancel.clone()).await.unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].server, ServerId(7));
        // No server: the Ruff action, for the editor and the MCP tools alike.
        let no_server = Err(ide_core::IdeError::unavailable("no server"));
        let mut actions =
            with_ruff_organize_imports(&host, "main", doc, &only, no_server, cancel.clone()).await.unwrap();
        assert_eq!(actions.len(), 1);
        let action = actions.remove(0);
        assert_eq!(action.kind.as_deref(), Some("source.organizeImports.ruff"));
        assert!(organizes_imports(&action) && action.disabled_reason.is_none());
        let Some(ide_core::FileEdit::Edit { edits, .. }) = action.edit.unwrap().files.into_iter().next() else {
            panic!("no edit")
        };
        // "import sys\nimport os\n" loses "sys\nimport " and keeps "import os\n".
        assert_eq!(edits, [TextEdit { range: Range::new(Pos::new(0, 7), Pos::new(1, 7)), new_text: String::new() }]);
        assert_eq!(std::fs::read_to_string(file).unwrap(), "import os\n");
        let imports_only = root.join("imports_only.py");
        std::fs::write(&imports_only, "import sys\n").unwrap();
        let imports_only = project.documents.open(&imports_only).unwrap().id;
        let (_, edits) =
            crate::formatter::python_import_edits(&host, "main", imports_only, cancel.clone()).await.unwrap().unwrap();
        assert_eq!(edits, [TextEdit { range: Range::new(Pos::default(), Pos::new(1, 0)), new_text: String::new() }]);
        let text = project.documents.open(&root.join("notes.txt")).unwrap().id;
        assert!(ruff_organize_imports(&host, "main", text, cancel.clone()).await.unwrap().is_none());
        assert!(
            with_ruff_organize_imports(&host, "main", doc, &[], Ok(Vec::new()), cancel.clone())
                .await
                .unwrap()
                .is_empty()
        );
        for kind in [ErrorKind::Cancelled, ErrorKind::OutOfSync, ErrorKind::InvalidInput] {
            let error = IdeError::new(kind, "must propagate");
            let result = with_ruff_organize_imports(&host, "main", doc, &only, Err(error), cancel.clone()).await;
            assert_eq!(result.unwrap_err().kind, kind);
        }
        cancel.cancel();
        let result = with_ruff_organize_imports(&host, "main", doc, &only, Ok(Vec::new()), cancel).await;
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[cfg(unix)]
    fn action_stub() -> CodeAction {
        CodeAction {
            title: String::new(),
            diagnostics: Vec::new(),
            original_diagnostics: None,
            kind: None,
            is_preferred: false,
            disabled_reason: None,
            edit: None,
            command: None,
            data: None,
            server: ServerId(7),
        }
    }

    #[test]
    fn language_features_merge_without_overwriting_lsp_ranges_or_masking_errors() {
        use super::*;
        let range = Range::new(Pos::default(), Pos::new(0, 1));
        let existing = Location::file("/p/a".into(), range);
        let merged = merge_language_locations(
            vec![existing.clone()],
            vec![
                ide_plugin::Location { path: "/p/a".into(), range },
                ide_plugin::Location { path: "/p/b".into(), range },
            ],
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0], existing);
        let merged = merge_language_highlights(
            vec![Highlight { range, kind: HighlightKind::Read }],
            vec![ide_plugin::language_features::Highlight { range, kind: "write".into() }],
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].kind, HighlightKind::Read);
        assert!(
            provider_server::<Vec<Location>>(Err(ide_core::IdeError::unavailable("no server"))).unwrap().is_empty()
        );
        assert!(provider_server::<Vec<Location>>(Err(ide_core::IdeError::cancelled())).is_err());
    }

    use super::*;

    #[test]
    fn indexed_names_survive_native_refusal_without_hiding_cancellation_or_staleness() {
        use ide_core::IdeError;
        for kind in [ErrorKind::NotFound, ErrorKind::Unavailable] {
            assert_eq!(indexed_lsp_error(IdeError::new(kind, "no native provider")).unwrap(), None);
        }
        assert_eq!(
            indexed_lsp_error(IdeError::new(ErrorKind::Protocol, "not a native identifier")).unwrap(),
            Some(ReferencesIncomplete::ServerFailed)
        );
        for kind in [ErrorKind::Cancelled, ErrorKind::OutOfSync, ErrorKind::InvalidInput] {
            assert_eq!(indexed_lsp_error(IdeError::new(kind, "must propagate")).unwrap_err().kind, kind);
        }
    }

    #[test]
    fn indexed_results_merge_with_lsp_locations_edits_and_incompleteness() {
        use crate::plugins::navigation::{IndexedAnchors, IndexedSymbol};
        use ide_core::{FileEdit, LanguageId};
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let shared = root.join("shared.idx");
        let native = root.join("native.txt");
        std::fs::write(&shared, "old old").unwrap();
        std::fs::write(&native, "old").unwrap();
        // Exercise legacy verbatim index paths alongside ordinary native URI paths.
        let shared = std::fs::canonicalize(shared).unwrap();
        let range = Range::new(Pos::new(0, 0), Pos::new(0, 3));
        let other = Range::new(Pos::new(0, 4), Pos::new(0, 7));
        let symbol = IndexedSymbol {
            range,
            files: vec![IndexedAnchors {
                path: shared.clone(),
                version: None,
                hash: blake3::hash(b"old old"),
                ranges: vec![range, other],
                definitions: vec![range],
            }],
        };
        let server_shared = dunce::simplified(&shared).to_path_buf();
        let server_native = dunce::simplified(&native).to_path_buf();
        #[cfg(windows)]
        assert_ne!(shared, server_shared);
        let location = Location::file(server_shared.clone(), range);
        let native_location = Location::file(server_native.clone(), range);
        let merged = merge_indexed_references(
            References {
                locations: vec![location.clone(), native_location.clone()],
                incomplete: Some(ReferencesIncomplete::Indexing),
                libraries_skipped: true,
                ..Default::default()
            },
            &symbol,
            true,
        );
        assert_eq!(merged.locations, vec![location, native_location, Location::file(shared.clone(), other)]);
        // Without the declaration (Find Usages), a range the plugin indexed as a definition is
        // left out, as the server leaves out its own (#9487).
        let usages = merge_indexed_references(References::default(), &symbol, false);
        assert_eq!(usages.locations, vec![Location::file(shared.clone(), other)]);
        let with_declaration = merge_indexed_references(References::default(), &symbol, true);
        assert_eq!(with_declaration.locations.len(), 2);
        assert_eq!(merged.incomplete, Some(ReferencesIncomplete::Indexing));
        assert!(merged.libraries_skipped);
        let edit = |path, range| FileEdit::Edit {
            path,
            version: None,
            edits: vec![TextEdit { range, new_text: "new".into() }],
        };
        let mut renamed = Renamed {
            edit: WorkspaceEdit {
                files: vec![edit(server_shared.clone().into(), range), edit(server_native.into(), range)],
                ..Default::default()
            },
            incomplete: Some(ReferencesIncomplete::FilesSkipped),
            ..Default::default()
        };
        let docs = ide_workspace::Documents::new(
            std::sync::Arc::new(ide_core::NullSink),
            Box::new(|_: &Path, _: Option<&str>| LanguageId::plain_text()),
        );
        merge_indexed_rename(&mut renamed, &symbol, "new", &docs);
        assert!(renamed.preview);
        assert_eq!(renamed.incomplete, Some(ReferencesIncomplete::FilesSkipped));
        assert_eq!(renamed.edit.files.len(), 2);
        docs.prepare_workspace_edit(&mut renamed.edit).unwrap();
        docs.apply_workspace_edit(&renamed.edit).unwrap();
        assert_eq!(std::fs::read_to_string(&shared).unwrap(), "new new");
        assert_eq!(std::fs::read_to_string(&native).unwrap(), "new");

        // Native rewrites preserve syntax (for example a shorthand property key).
        std::fs::write(&shared, "old old").unwrap();
        let mut rewritten = Renamed {
            edit: WorkspaceEdit {
                files: vec![FileEdit::Edit {
                    path: shared.clone().into(),
                    version: None,
                    edits: vec![TextEdit { range, new_text: "old: new".into() }],
                }],
                ..Default::default()
            },
            ..Default::default()
        };
        merge_indexed_rename(&mut rewritten, &symbol, "new", &docs);
        docs.prepare_workspace_edit(&mut rewritten.edit).unwrap();
        docs.apply_workspace_edit(&rewritten.edit).unwrap();
        assert_eq!(std::fs::read_to_string(&shared).unwrap(), "old: new new");
        std::fs::write(&shared, "new new").unwrap();

        // A class rename may move its file before editing the new path. Indexed
        // anchors still describe the original file and must join that text batch.
        let moved = root.join("moved.idx");
        let server_moved = dunce::simplified(&moved).to_path_buf();
        let mut renamed = Renamed {
            edit: WorkspaceEdit {
                files: vec![
                    FileEdit::Rename { from: server_shared.into(), to: server_moved.clone().into() },
                    FileEdit::Edit {
                        path: server_moved.into(),
                        version: None,
                        edits: vec![TextEdit { range, new_text: "moved".into() }],
                    },
                ],
                ..Default::default()
            },
            ..Default::default()
        };
        merge_indexed_rename(&mut renamed, &symbol, "moved", &docs);
        docs.prepare_workspace_edit(&mut renamed.edit).unwrap();
        docs.apply_workspace_edit(&renamed.edit).unwrap();
        assert!(!shared.exists());
        assert_eq!(std::fs::read_to_string(&moved).unwrap(), "moved moved");
    }

    #[test]
    fn indexed_edits_yield_to_native_intersections_but_keep_boundary_insertions() {
        use crate::plugins::navigation::{IndexedAnchors, IndexedSymbol};
        use ide_core::{FileEdit, LanguageId};
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("shared.idx");
        std::fs::write(&path, "old old").unwrap();
        let range = Range::new(Pos::new(0, 0), Pos::new(0, 3));
        let symbol = IndexedSymbol {
            range,
            files: vec![IndexedAnchors {
                path: path.clone(),
                version: None,
                hash: blake3::hash(b"old old"),
                ranges: vec![range],
                definitions: vec![],
            }],
        };
        let docs = ide_workspace::Documents::new(
            std::sync::Arc::new(ide_core::NullSink),
            Box::new(|_: &Path, _: Option<&str>| LanguageId::plain_text()),
        );
        for (start, end, expected) in [
            (0, 3, "native old"),
            (0, 4, "nativeold"),
            (1, 4, "onativeold"),
            (1, 2, "onatived old"),
            (1, 1, "onativeld old"),
            (0, 0, "nativeindexed old"),
            (3, 3, "indexednative old"),
            (3, 4, "indexednativeold"),
            (4, 7, "indexed native"),
        ] {
            let native =
                TextEdit { range: Range::new(Pos::new(0, start), Pos::new(0, end)), new_text: "native".into() };
            let mut renamed = Renamed {
                edit: WorkspaceEdit {
                    files: vec![FileEdit::Edit {
                        path: path.clone().into(),
                        version: None,
                        edits: vec![native.clone()],
                    }],
                    ..Default::default()
                },
                ..Default::default()
            };
            merge_indexed_rename(&mut renamed, &symbol, "indexed", &docs);
            let edits: Vec<_> = renamed
                .edit
                .files
                .iter()
                .flat_map(|file| match file {
                    FileEdit::Edit { edits, .. } => edits.clone(),
                    _ => vec![],
                })
                .collect();
            assert!(edits.contains(&native));
            let mut text = ide_text::Document::new("old old");
            text.apply_edits(&edits).unwrap();
            assert_eq!(text.text(), expected, "native range {start}..{end}");
        }
    }

    #[test]
    fn a_plugin_action_with_data_and_no_edits_is_resolved_by_its_plugin() {
        let action = |edits: Vec<(std::path::PathBuf, Vec<TextEdit>)>, data: Option<&str>| ide_plugin::CodeAction {
            title: "Fix".into(),
            kind: None,
            preferred: false,
            edits,
            operations: Vec::new(),
            open: None,
            data: data.map(str::to_owned),
            file_action: false,
        };
        let root = Path::new("/p");
        let lazy = plugin_code_action("acme.x", root, action(Vec::new(), Some("ref")));
        assert!(lazy.edit.is_none());
        let r: PluginActionRef = serde_json::from_value(lazy.data.unwrap()).unwrap();
        assert_eq!((r.plugin.as_str(), r.data.as_deref()), ("acme.x", Some("ref")));
        // With edits, `data` is the plugin's business: applied as is.
        let edit = TextEdit { range: Range::default(), new_text: "x".into() };
        let eager = plugin_code_action("acme.x", root, action(vec![("/a".into(), vec![edit])], Some("ref")));
        assert!(eager.edit.is_some() && eager.data.is_none());
    }

    #[test]
    fn plugin_definitions_own_strings_and_join_the_server_elsewhere() {
        let at = |path: &str, line: u32| Location {
            path: path.into(),
            range: Range::new(Pos::new(line, 0), Pos::new(line, 4)),
            uri: None,
        };
        let paths = |found: IdeResult<Vec<Location>>| {
            found.unwrap().into_iter().map(|l| l.path.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let xml = at("/p/src/main/resources/UserMapper.xml", 3);
        let java = at("/p/src/main/java/UserMapper.java", 7);
        let helper = at("/p/_ide_helper.php", 1);
        let route = at("/p/routes/web.php", 2);
        let guess = at("/p/app/helpers.php", 9);

        assert_eq!(
            paths(definition_targets(Ok(vec![java.clone(), helper.clone()]), vec![xml.clone()], false)),
            ["/p/src/main/resources/UserMapper.xml", "/p/src/main/java/UserMapper.java"]
        );
        assert_eq!(
            paths(definition_targets(Ok(vec![xml.clone(), java.clone()]), vec![xml.clone()], false)),
            ["/p/src/main/resources/UserMapper.xml", "/p/src/main/java/UserMapper.java"]
        );
        assert_eq!(
            paths(definition_targets(Ok(vec![guess.clone(), helper.clone()]), vec![route.clone()], true)),
            ["/p/routes/web.php"]
        );
        assert_eq!(
            paths(definition_targets(Err(ide_core::IdeError::unavailable("no server")), vec![route.clone()], false)),
            ["/p/routes/web.php"]
        );
        assert_eq!(paths(definition_targets(Ok(vec![helper, guess]), Vec::new(), false)), ["/p/app/helpers.php"]);
    }

    #[test]
    fn declaration_names_are_told_apart_from_uses() {
        let syntax = std::sync::Arc::new(ide_language::Syntax::new());
        let structure = ide_syntax::StructureService::new(std::sync::Arc::new(ide_language::SyntaxCache::new(syntax)));
        let java = ide_core::LanguageId::new("java");
        let text = "interface ShareMapper {\n    int batchCancel(List<Long> ids);\n}\nclass S { int f(ShareMapper m) { return m.batchCancel(null); } }\n";
        let snap = ide_syntax::Snapshot::text(&java, text);
        let cancel = ide_core::CancellationToken::new();
        let at = |line, col| {
            let pos = Pos::new(line, col);
            is_declaration_name(&structure.node_at(&snap, Range::new(pos, pos), &cancel).unwrap().unwrap())
        };
        assert!(at(1, 10), "the mapper method's name");
        assert!(at(0, 12), "the interface's name");
        assert!(!at(3, 45), "a call of the method");
        assert!(!at(1, 4), "its return type");
    }

    #[test]
    fn positions_inside_string_literals_are_told_apart() {
        let syntax = std::sync::Arc::new(ide_language::Syntax::new());
        let structure = ide_syntax::StructureService::new(std::sync::Arc::new(ide_language::SyntaxCache::new(syntax)));
        let php = ide_core::LanguageId::new("php");
        let text = "<?php\nreturn to_route('users.show', $user);\necho \"Hi {$name}\";\n";
        let snap = ide_syntax::Snapshot::text(&php, text);
        assert!(string_at(&structure, &snap, Pos::new(1, 20)), "inside 'users.show'");
        assert!(!string_at(&structure, &snap, Pos::new(1, 9)), "on to_route");
        assert!(!string_at(&structure, &snap, Pos::new(1, 35)), "on $user");
        assert!(!string_at(&structure, &snap, Pos::new(2, 12)), "on an interpolated variable");
        let java = ide_core::LanguageId::new("java");
        let text = "class A {\n    User find(long id) { return mapper.selectById(\"users\"); }\n}\n";
        let snap = ide_syntax::Snapshot::text(&java, text);
        assert!(!string_at(&structure, &snap, Pos::new(1, 9)), "on a method name");
        assert!(string_at(&structure, &snap, Pos::new(1, 53)), "inside \"users\"");
    }

    #[test]
    fn indexed_names_on_code_identifiers_are_told_apart_from_strings_and_comments() {
        let syntax = std::sync::Arc::new(ide_language::Syntax::new());
        let structure = ide_syntax::StructureService::new(std::sync::Arc::new(ide_language::SyntaxCache::new(syntax)));
        let cancel = ide_core::CancellationToken::new();
        let anchor = |text: &str, line: u32, name: &str| {
            let col = text.lines().nth(line as usize).unwrap().find(name).unwrap() as u32;
            Range::new(Pos::new(line, col), Pos::new(line, col + name.len() as u32))
        };
        for (language, text, name) in [
            ("java", "class Order {}", "Order"),
            ("kotlin", "class Order", "Order"),
            ("typescript", "class Order {}", "Order"),
            ("python", "class Order:\n    pass", "Order"),
            ("go", "package app\ntype Order struct {}", "Order"),
            ("rust", "struct Order {}", "Order"),
            ("cpp", "class Order {};", "Order"),
            ("go", "package app\nfunc f() { retry: goto retry }", "retry"),
            ("ruby", "@order = 1", "@order"),
            ("ruby", "@@order = 1", "@@order"),
            ("ruby", "$order = 1", "$order"),
            ("php", "<?php $order = 1;", "$order"),
        ] {
            let language = ide_core::LanguageId::new(language);
            let snap = ide_syntax::Snapshot::text(&language, text);
            let line = u32::from(text.starts_with("package"));
            assert!(identifier_at(&structure, &snap, anchor(text, line, name), &cancel), "{language}: {name}");
        }
        for (language, text, name) in [
            ("java", "class App { String route = \"orders.index\"; }", "orders.index"),
            ("kotlin", "val route = \"orders.index\"", "orders.index"),
            ("typescript", "const route = \"orders.index\";", "orders.index"),
            ("python", "route = \"orders.index\"", "orders.index"),
            ("go", "package app\nvar route = \"orders.index\"", "orders.index"),
            ("rust", "const ROUTE: &str = \"orders.index\";", "orders.index"),
            ("cpp", "const char* route = \"orders.index\";", "orders.index"),
            ("json", "{\"orders.index\": \"orders.index\"}", "orders.index"),
            ("yaml", "orders.index: orders.index", "orders.index"),
            ("xml", "<select id=\"orders.index\" />", "id"),
        ] {
            let language = ide_core::LanguageId::new(language);
            let snap = ide_syntax::Snapshot::text(&language, text);
            let line = u32::from(text.starts_with("package"));
            assert!(!identifier_at(&structure, &snap, anchor(text, line, name), &cancel), "{language}: {name}");
        }
        let php = ide_core::LanguageId::new("php");
        let text = "<?php\nuse App\\Models\\Order;\nclass Order {}\n// Order is a model\n\
                    return route('users.show', Order::query());\n";
        let snap = ide_syntax::Snapshot::text(&php, text);
        assert!(identifier_at(&structure, &snap, anchor(text, 1, "Order"), &cancel), "an imported class");
        assert!(identifier_at(&structure, &snap, anchor(text, 2, "Order"), &cancel), "a class declaration");
        assert!(identifier_at(&structure, &snap, anchor(text, 4, "Order"), &cancel), "a static call's class");
        assert!(!identifier_at(&structure, &snap, anchor(text, 4, "users.show"), &cancel), "a route name");
        assert!(!identifier_at(&structure, &snap, anchor(text, 3, "Order"), &cancel), "a comment");
        let ruby = ide_core::LanguageId::new("ruby");
        let text = "class Order\nend\nOrder.where(status: \"paid\")\n";
        let snap = ide_syntax::Snapshot::text(&ruby, text);
        assert!(identifier_at(&structure, &snap, anchor(text, 0, "Order"), &cancel), "a Ruby class name");
        assert!(identifier_at(&structure, &snap, anchor(text, 2, "Order"), &cancel), "a Ruby constant reference");
        assert!(!identifier_at(&structure, &snap, anchor(text, 2, "paid"), &cancel), "a Ruby string");
        let xml = ide_core::LanguageId::new("xml");
        let text = "<mapper>\n  <select id=\"selectById\">select 1</select>\n</mapper>\n";
        let snap = ide_syntax::Snapshot::text(&xml, text);
        assert!(!identifier_at(&structure, &snap, anchor(text, 1, "selectById"), &cancel), "a MyBatis statement id");
        let idx = ide_core::LanguageId::new("idx");
        let text = "def route\n";
        let snap = ide_syntax::Snapshot::text(&idx, text);
        assert!(!identifier_at(&structure, &snap, anchor(text, 0, "route"), &cancel), "a language without a grammar");
    }

    #[test]
    fn generated_ide_helpers_give_way_to_real_declarations() {
        let at = |path: &str| Location { path: path.into(), range: Range::default(), uri: None };
        let paths =
            |found: Vec<Location>| found.into_iter().map(|l| l.path.to_string_lossy().into_owned()).collect::<Vec<_>>();
        let real = at("/app/app/Models/User.php");
        let helper = at("/app/_ide_helper_models.php");
        let meta = at("/app/.phpstorm.meta.php");
        let vendor = at("/app/vendor/_laravel_idea/_ide_helper.php");
        assert_eq!(
            paths(without_generated_helpers(vec![helper.clone(), real.clone(), meta.clone(), vendor])),
            ["/app/app/Models/User.php"]
        );
        assert_eq!(
            paths(without_generated_helpers(vec![helper.clone(), meta.clone()])),
            ["/app/_ide_helper_models.php", "/app/.phpstorm.meta.php"]
        );
        assert!(without_generated_helpers(Vec::new()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn plugins_file_actions_confine_content_writes_and_preserve_link_entries() {
        use ide_core::FileEdit;
        use ide_plugin::{CodeAction, FileOperation};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&outside, "unchanged").unwrap();
        std::fs::write(root.join("target.txt"), "inside").unwrap();
        for (name, target) in [
            ("outside", outside.clone()),
            ("dangling", tmp.path().join("missing.txt")),
            ("inside", root.join("target.txt")),
        ] {
            std::os::unix::fs::symlink(target, root.join(name)).unwrap();
        }
        let action = |operations, edits| CodeAction {
            title: "Update files".into(),
            kind: None,
            preferred: false,
            edits,
            operations,
            open: Some(root.join("target.txt")),
            data: None,
            file_action: true,
        };
        for name in ["outside", "dangling"] {
            let create = FileOperation::Create { path: root.join(name), text: "text".into(), overwrite: true };
            assert!(plugin_file_edits(std::slice::from_ref(&root), &action(vec![create], Vec::new())).is_err());
            let edits = vec![(root.join(name), vec![TextEdit { range: Range::default(), new_text: "text".into() }])];
            assert!(plugin_file_edits(std::slice::from_ref(&root), &action(Vec::new(), edits)).is_err());
        }
        let create = FileOperation::Create { path: root.join("inside"), text: "text".into(), overwrite: true };
        let (files, _) = plugin_file_edits(std::slice::from_ref(&root), &action(vec![create], Vec::new())).unwrap();
        assert!(matches!(&files[0], FileEdit::Create { path, .. } if **path == root.join("target.txt")));
        let operations = vec![
            FileOperation::Rename { from: root.join("outside"), to: root.join("dangling") },
            FileOperation::Delete { path: root.join("outside") },
        ];
        let (files, _) = plugin_file_edits(std::slice::from_ref(&root), &action(operations, Vec::new())).unwrap();
        assert!(matches!(&files[0], FileEdit::Rename { from, to }
            if **from == root.join("outside") && **to == root.join("dangling")));
        assert!(matches!(&files[1], FileEdit::Delete { path, .. } if **path == root.join("outside")));
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "unchanged");
    }

    #[test]
    fn a_plugin_action_maps_its_file_operations_before_its_edits_and_stays_in_the_project() {
        use ide_core::FileEdit;
        use ide_plugin::FileOperation;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(&root).unwrap();
        let root = ide_core::canonicalize(&root).unwrap();
        let action = |operations: Vec<FileOperation>| ide_plugin::CodeAction {
            title: "Create view".into(),
            kind: Some("quickfix".into()),
            preferred: false,
            edits: vec![(root.join("a.txt"), vec![TextEdit { range: Range::default(), new_text: "x".into() }])],
            operations,
            open: Some(root.join("views/home.html")),
            data: None,
            file_action: true,
        };

        let created = plugin_code_action(
            "acme.x",
            &root,
            action(vec![
                FileOperation::Create { path: "views/home.html".into(), text: "<h1/>".into(), overwrite: false },
                FileOperation::Rename { from: root.join("old.txt"), to: root.join("new.txt") },
                FileOperation::Delete { path: root.join("gone.txt") },
            ]),
        );
        assert_eq!(created.disabled_reason, None);
        let files = created.edit.unwrap().files;
        let home = root.join("views/home.html");
        assert!(matches!(&files[0], FileEdit::Create { path, overwrite: false } if **path == home));
        assert!(
            matches!(&files[1], FileEdit::Edit { path, edits, .. } if **path == home && edits[0].new_text == "<h1/>")
        );
        assert!(matches!(&files[2], FileEdit::Rename { to, .. } if **to == root.join("new.txt")));
        assert!(matches!(&files[3], FileEdit::Delete { recursive: false, .. }));
        assert!(matches!(&files[4], FileEdit::Edit { path, .. } if **path == root.join("a.txt")));
        let r: PluginActionRef = serde_json::from_value(created.data.unwrap()).unwrap();
        assert_eq!(r.data, None);
        assert!(r.file, "resolved by the file-actions export");
        let opened = r.open.unwrap().to_path_buf();
        assert!(opened.components().eq(dunce::simplified(&home).components()), "{opened:?}");

        let outside = tmp.path().join("evil.txt");
        let mut open_outside = action(Vec::new());
        open_outside.open = Some(outside.clone());
        assert!(plugin_code_action("acme.x", &root, open_outside).disabled_reason.is_some());
        let mut edit_outside = action(vec![FileOperation::Delete { path: root.join("gone.txt") }]);
        edit_outside.edits.push((outside, Vec::new()));
        assert!(plugin_code_action("acme.x", &root, edit_outside).disabled_reason.is_some());
        let mut edit_created =
            action(vec![FileOperation::Create { path: root.join("n.txt"), text: "x".into(), overwrite: false }]);
        edit_created.edits = vec![(root.join("n.txt"), Vec::new())];
        assert!(plugin_code_action("acme.x", &root, edit_created).disabled_reason.is_some());

        for outside in [tmp.path().join("evil.txt"), "../evil.txt".into()] {
            for operation in [
                FileOperation::Create { path: outside.clone(), text: String::new(), overwrite: false },
                FileOperation::Rename { from: root.join("old.txt"), to: outside.clone() },
                FileOperation::Delete { path: outside.clone() },
            ] {
                let rejected = plugin_code_action("acme.x", &root, action(vec![operation]));
                assert!(rejected.disabled_reason.is_some_and(|r| r.contains("outside the project root")));
                assert!(rejected.edit.unwrap().files.is_empty());
            }
        }

        // `data` and nothing to apply: the file-actions export computes it when picked.
        let mut lazy = action(Vec::new());
        (lazy.edits, lazy.open, lazy.data) = (Vec::new(), None, Some("ref".into()));
        let lazy = plugin_code_action("acme.x", &root, lazy);
        assert!(lazy.edit.is_none());
        let r: PluginActionRef = serde_json::from_value(lazy.data.unwrap()).unwrap();
        assert_eq!((r.data.as_deref(), r.file), (Some("ref"), true));
    }

    /// Advisory #4b: an action carrying only text edits (no file operation, no `open`) must still
    /// be confined to the project root and kept off git's own files. A plugin needs no grant to
    /// offer a quick fix, so this is decided here.
    #[test]
    fn a_plugin_edits_only_action_stays_in_the_project_and_off_git() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n").unwrap();
        std::fs::write(root.join("a.txt"), "a").unwrap();
        let root = ide_core::canonicalize(&root).unwrap();
        let edits_only = |path: std::path::PathBuf| ide_plugin::CodeAction {
            title: "Add import".into(),
            kind: Some("quickfix".into()),
            preferred: false,
            edits: vec![(path, vec![TextEdit { range: Range::default(), new_text: "x".into() }])],
            operations: Vec::new(),
            open: None,
            data: None,
            file_action: false,
        };
        // In the project root: allowed.
        assert_eq!(plugin_code_action("acme.x", &root, edits_only(root.join("a.txt"))).disabled_reason, None);
        // Outside the root: disabled (previously an edits-only action was not confined).
        let outside = plugin_code_action("acme.x", &root, edits_only(tmp.path().join("evil.txt")));
        assert!(
            outside.disabled_reason.as_deref().is_some_and(|r| r.contains("outside the project root")),
            "{outside:?}"
        );
        assert!(outside.edit.unwrap().files.is_empty());
        // Into .git: disabled.
        let git = plugin_code_action("acme.x", &root, edits_only(root.join(".git/config")));
        assert!(git.disabled_reason.as_deref().is_some_and(|r| r.contains("git's own files")), "{git:?}");
    }

    /// A project window group's files live in its members, outside the container root: a quick
    /// fix reaches them, and their `.git` stays out of reach.
    #[test]
    fn a_plugin_action_reaches_the_content_roots_but_not_their_git() {
        use ide_plugin::FileOperation::Create;
        let tmp = tempfile::tempdir().unwrap();
        for dir in ["group/.openidea", "member/.git", "member/src", "elsewhere"] {
            std::fs::create_dir_all(tmp.path().join(dir)).unwrap();
        }
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(base.join("member/src/a.txt"), "a").unwrap();
        std::fs::write(base.join("member/.git/config"), "[core]\n").unwrap();
        let roots = [base.join("group"), base.join("member")];
        let action =
            |edits: Vec<std::path::PathBuf>, operations: Vec<ide_plugin::FileOperation>| ide_plugin::CodeAction {
                title: "Fix".into(),
                kind: Some("quickfix".into()),
                preferred: false,
                edits: edits
                    .into_iter()
                    .map(|path| (path, vec![TextEdit { range: Range::default(), new_text: "x".into() }]))
                    .collect(),
                operations,
                open: None,
                data: None,
                file_action: false,
            };
        let offer = |a| plugin_code_action_in("acme.x", &roots, a);
        assert_eq!(offer(action(vec![base.join("member/src/a.txt")], Vec::new())).disabled_reason, None);
        let created = Create { path: base.join("member/src/b.txt"), text: String::new(), overwrite: false };
        assert_eq!(offer(action(Vec::new(), vec![created])).disabled_reason, None);
        for refused in [base.join("member/.git/config"), base.join("elsewhere/c.txt")] {
            let offered = offer(action(vec![refused.clone()], Vec::new()));
            assert!(offered.disabled_reason.is_some(), "{refused:?}: {offered:?}");
            assert!(offered.edit.unwrap().files.is_empty());
        }
        let hook = Create { path: base.join("member/.git/hooks/pre-commit"), text: "x".into(), overwrite: false };
        assert!(offer(action(Vec::new(), vec![hook])).disabled_reason.is_some());
    }

    /// Advisory #4b: a quick fix's file operations and its `open` are held to the same rule as its
    /// edits, under every name that reaches git's own files.
    #[test]
    fn a_plugin_action_cannot_change_or_open_git_files() {
        use ide_plugin::FileOperation::{Create, Delete, Rename};
        let tmp = tempfile::tempdir().unwrap();
        for dir in ["proj/.git/hooks", "worktree"] {
            std::fs::create_dir_all(tmp.path().join(dir)).unwrap();
        }
        let root = ide_core::canonicalize(tmp.path().join("proj")).unwrap();
        let worktree = ide_core::canonicalize(tmp.path().join("worktree")).unwrap();
        std::fs::write(
            root.join(".git/config"),
            "[core]
",
        )
        .unwrap();
        std::fs::write(root.join("a.txt"), "a").unwrap();
        std::fs::write(
            worktree.join(".git"),
            "gitdir: elsewhere
",
        )
        .unwrap();
        std::fs::write(tmp.path().join("profile.txt"), "outside").unwrap();
        let action =
            |edits: Vec<std::path::PathBuf>, operations: Vec<ide_plugin::FileOperation>| ide_plugin::CodeAction {
                title: "Add import".into(),
                kind: Some("quickfix".into()),
                preferred: false,
                edits: edits
                    .into_iter()
                    .map(|path| (path, vec![TextEdit { range: Range::default(), new_text: "x".into() }]))
                    .collect(),
                operations,
                open: None,
                data: None,
                file_action: false,
            };
        let refused = |root: &Path, action: ide_plugin::CodeAction, why: &str| {
            let offered = plugin_code_action("acme.x", root, action);
            assert!(offered.disabled_reason.as_deref().is_some_and(|r| r.contains(why)), "{offered:?}");
            assert!(offered.edit.unwrap().files.is_empty());
        };

        for git in [root.join(".git/config"), root.join(".GIT/config"), ".git/hooks/pre-commit".into()] {
            refused(&root, action(vec![git], Vec::new()), "git's own files");
        }
        for operation in [
            Create {
                path: root.join(".git/hooks/pre-commit"),
                text: "#!/bin/sh
"
                .into(),
                overwrite: false,
            },
            Rename { from: root.join("a.txt"), to: root.join(".git/config") },
            Rename { from: root.join(".git/config"), to: root.join("b.txt") },
            Delete { path: root.join(".git/config") },
        ] {
            refused(&root, action(Vec::new(), vec![operation]), "git's own files");
        }
        // Opening a file hands its text to the plugin's providers.
        let opens =
            |path: std::path::PathBuf| ide_plugin::CodeAction { open: Some(path), ..action(Vec::new(), Vec::new()) };
        refused(&root, opens(root.join(".git/config")), "git's own files");
        // An edit lands in the file a link leads to, and `open` shows that file: both are judged by it.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path().join("profile.txt"), root.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(root.join(".git/config"), root.join("alias")).unwrap();
            refused(&root, action(vec![root.join("link.txt")], Vec::new()), "outside the project root");
            refused(&root, action(vec![root.join("alias")], Vec::new()), "git's own files");
            refused(&root, opens(root.join("link.txt")), "outside the project root");
            refused(&root, opens(root.join("alias")), "git's own files");
        }
        // A linked worktree's `.git` file, under the short name Windows opens it by as well.
        if cfg!(windows) && worktree.join("GIT~1").exists() {
            for operation in [
                Delete { path: worktree.join("GIT~1") },
                Create {
                    path: worktree.join("GIT~1"),
                    text: "gitdir: other
"
                    .into(),
                    overwrite: true,
                },
            ] {
                refused(&worktree, action(Vec::new(), vec![operation]), "git's own files");
            }
            refused(&worktree, action(vec![worktree.join("GIT~1")], Vec::new()), "git's own files");
            refused(&worktree, opens(worktree.join("GIT~1")), "git's own files");
        } else {
            eprintln!("short name not tried: this volume keeps none");
        }
    }

    #[test]
    fn every_completion_kind_the_plugin_api_documents_is_understood() {
        let wit = include_str!("../../../../wit/providers.wit");
        let doc: String = wit
            .lines()
            .map(|l| l.trim().trim_start_matches("///").trim())
            .skip_while(|l| !l.starts_with("Icon and sort group:"))
            .take_while(|l| !l.starts_with("kind:"))
            .collect::<Vec<_>>()
            .join(" ");
        let list = doc.strip_prefix("Icon and sort group:").unwrap().split(". Unknown").next().unwrap();
        let list = list.replace(" or ", ", ");
        let kinds: Vec<&str> = list.split(',').map(str::trim).filter(|k| !k.is_empty()).collect();
        assert_eq!(kinds.len(), 25, "{kinds:?}");
        for k in kinds {
            assert!(plugin_completion_kind(k).is_some(), "{k:?}");
        }
        assert_eq!(plugin_completion_kind("nonsense"), None);
    }
}

#[cfg(test)]
mod revision_tests {
    #[test]
    fn revision_lines_map_to_the_working_copy() {
        let head = "a\nb\nc\nd\ne\n";
        let working = "a\nb\nX\nY\nc\nD1\nD2\ne\n";
        let map = super::LineMap::new(head, working);
        assert_eq!(map.map(0), 0);
        assert_eq!(map.map(1), 1);
        assert_eq!(map.map(2), 4);
        assert_eq!(map.map(3), 5);
        assert_eq!(map.map(4), 7);
    }

    #[test]
    fn unchanged_files_keep_their_lines() {
        let text = "a\nb\nc\n";
        assert_eq!(super::LineMap::new(text, text).map(2), 2);
    }

    #[test]
    fn word_at_reads_the_identifier_around_the_caret() {
        let text = "let alpha = beta;\n";
        assert_eq!(super::word_at(text, super::Pos::new(0, 4)), Some("alpha".into()));
        assert_eq!(super::word_at(text, super::Pos::new(0, 6)), Some("alpha".into()));
        // The caret right after the word still belongs to it.
        assert_eq!(super::word_at(text, super::Pos::new(0, 9)), Some("alpha".into()));
        // On the separator: no word.
        assert_eq!(super::word_at(text, super::Pos::new(0, 10)), None);
        assert_eq!(super::word_at(text, super::Pos::new(3, 0)), None);
    }

    #[test]
    fn identifier_col_picks_the_whole_identifier_nearest_the_caret() {
        assert_eq!(super::identifier_col("foo.bar foo", "foo", 8), Some(8));
        assert_eq!(super::identifier_col("foo.bar foo", "foo", 0), Some(0));
        assert_eq!(super::identifier_col("foo.bar foo", "baz", 0), None);
        // A substring inside a longer identifier is not a whole identifier.
        assert_eq!(super::identifier_col("xfoox", "foo", 1), None);
    }

    #[test]
    fn line_map_lands_deleted_lines_on_their_replacement() {
        let map = super::LineMap::new("a\nb\nc\n", "a\nc\n");
        assert_eq!(map.map(0), 0);
        assert_eq!(map.map(1), 1);
        assert_eq!(map.map(2), 1);
    }

    #[test]
    fn shared_lines_need_no_switch() {
        use super::*;
        let pos = Pos::new(1, 1);
        let head = "a\r\nb\r\nc\r\n";
        assert_eq!(shared_position(head, "a\nb\nc", pos), Some(pos));
        assert_eq!(shared_position(head, "new\na\nb\nc", pos), Some(Pos::new(2, 1)));
        assert_eq!(shared_position(head, "a\nb\nc", Pos::new(2, 0)), Some(Pos::new(2, 0)));
        for other in ["a\nb \nc", "a\n b\nc", "a\nb\t\nc", "a\nb\r\r\nc", "a\nB\nc", "a\nc", ""] {
            assert_eq!(shared_position(head, other, pos), None, "{other:?}");
        }
        assert_eq!(shared_position(head, head, Pos::new(9, 0)), None);
        // A deleted duplicate must not borrow the identical surviving row.
        let duplicate = "b\nb\n";
        let matches = (0..2).filter(|&line| shared_position(duplicate, "b\n", Pos::new(line, 0)).is_some()).count();
        assert_eq!(matches, 1);
    }

    #[test]
    fn a_shared_line_is_asked_in_the_working_copy() {
        let revision = "head\nb.do(work)\ntail\n";
        let working = "head\nnow := clock()\nb.do(work)\ntail\n";
        // `b.do(work)` sits on line 1 of the revision and line 2 of the working
        // copy; the same bytes, so the same column answers for it there.
        assert_eq!(super::shared_position(revision, working, super::Pos::new(1, 2)), Some(super::Pos::new(2, 2)));
        assert_eq!(super::shared_position(revision, working, super::Pos::new(2, 0)), Some(super::Pos::new(3, 0)));
        // Lines only one side has stay on the revision's text: the working copy
        // has no identifier there to ask about.
        assert_eq!(
            super::shared_position("head\nb.do(work)\ntail\n", "head\nb.speak(work)\ntail\n", super::Pos::new(1, 2)),
            None
        );
    }

    #[test]
    fn revision_hits_map_onto_the_working_copy() {
        use super::*;
        let revision = "a\nb\nc\n";
        let working = "a\nX\nb\nc\n";
        let path = std::path::PathBuf::from("C:/repo/src/Main.java");
        let mut refs = References::default();
        refs.locations.push(Location {
            path: path.clone().into(),
            range: Range { start: Pos::new(1, 0), end: Pos::new(1, 3) },
            uri: None,
        });
        refs.locations.push(Location {
            path: std::path::PathBuf::from("C:/repo/src/Other.java").into(),
            range: Range { start: Pos::new(1, 0), end: Pos::new(1, 3) },
            uri: None,
        });
        map_revision_references(&mut refs, revision, working, &path);
        // Line 1 ("b") moved down by the inserted line; the other file's hit stands.
        assert_eq!(refs.locations[0].range.start.line, 2);
        assert_eq!(refs.locations[0].range.end.line, 2);
        assert_eq!(refs.locations[1].range.start.line, 1);
    }

    #[test]
    fn a_changed_line_lands_on_the_line_that_still_holds_the_word() {
        use super::*;
        let revision = "head\n_ = b.Handle(request)\ntail\n";
        let working = "head\nstarted := clock()\nif err := b.Handle(request); err != nil {\n}\ntail\n";
        let path = std::path::PathBuf::from("C:/repo/src/service.go");
        let mut refs = References::default();
        refs.locations.push(Location {
            path: path.clone().into(),
            range: Range { start: Pos::new(1, 6), end: Pos::new(1, 12) },
            uri: None,
        });
        refs.classified.push(ClassifiedReference {
            location: refs.locations[0].clone(),
            kind: ReferenceKind::Unknown,
            access: None,
            text: None,
        });
        map_revision_references(&mut refs, revision, working, &path);
        assert_eq!(refs.classified[0].location.range, refs.locations[0].range);
        // The segment's first line is a pure insertion without the word; the
        // rewrite below it still calls `b.Handle`.
        assert_eq!(refs.locations.len(), 1);
        assert_eq!(refs.locations[0].range.start.line, 2);
        assert_eq!(refs.locations[0].range, Range::new(Pos::new(2, 12), Pos::new(2, 18)));
    }

    #[test]
    fn a_hit_beyond_the_revision_cannot_be_mapped_to_its_last_row() {
        use super::*;
        let revision = "b.Handle()\n";
        let working = "intro\nstart()\nreturn b.Handle()\nend\n";
        let path = Path::new("service.go");
        let mut refs = References::default();
        for line in [0, 1, 4] {
            let location = Location {
                path: path.to_path_buf().into(),
                range: Range::new(Pos::new(line, 2), Pos::new(line, 8)),
                uri: None,
            };
            refs.locations.push(location.clone());
            refs.classified.push(ClassifiedReference {
                location,
                kind: ReferenceKind::Unknown,
                access: None,
                text: None,
            });
        }
        map_revision_references(&mut refs, revision, working, path);
        assert_eq!(refs.locations.len(), 1);
        assert_eq!(refs.classified.len(), 1);
        assert_eq!(refs.locations[0].range, Range::new(Pos::new(2, 9), Pos::new(2, 15)));
        assert_eq!(refs.classified[0].location.range, refs.locations[0].range);
    }

    #[test]
    fn ambiguous_or_missing_words_keep_the_previous_landing() {
        use super::*;
        let revision = "head\n_ = b.Handle(request)\ntail\n";
        for segment in [
            "new()\nother()\n",
            "new()\nHandleMore()\n$Handle()\n",
            "new()\nb.Handle(request)\nc.Handle(other)\n",
            "new()\nb.Handle(Handle())\n",
            "new()\na()\nb()\nc()\nd.Handle()\n",
            "",
        ] {
            let working = format!("head\n{segment}tail\nHandle()\n");
            let original = Range::new(Pos::new(1, 6), Pos::new(1, 12));
            let mut range = original;
            LineMap::new(revision, &working).map_range(revision, &mut range);
            assert_eq!(range, original, "{segment:?}");
        }
    }

    #[test]
    fn a_unique_match_preserves_utf16_width_and_a_repeated_source_stays_put() {
        use super::*;
        let working = "intro\nlog()\n/*𐐀*/ Handle()\nend\n";
        for (revision, expected) in
            [("intro\nb.Handle()\nend\n", Pos::new(2, 7)), ("intro\nb.Handle()\nc.Handle()\nend\n", Pos::new(1, 2))]
        {
            let mut range = Range::new(Pos::new(1, 2), Pos::new(1, 8));
            LineMap::new(revision, working).map_range(revision, &mut range);
            assert_eq!(range, Range::new(expected, Pos::new(expected.line, expected.col + 6)));
        }
    }
}

ide_command::domain!(
    lsp:
    apply_workspace_edit,
    lsp_apply_code_action,
    lsp_call_hierarchy,
    lsp_can_download_sources,
    lsp_change_signature,
    lsp_code_action_query,
    lsp_code_actions,
    lsp_code_lens,
    lsp_color_presentations,
    lsp_completion,
    lsp_completion_triggers,
    lsp_document_colors,
    lsp_document_highlights,
    lsp_edit_argument,
    lsp_doc_comment_stub,
    lsp_editable_arguments,
    lsp_document_links,
    lsp_document_schemas,
    lsp_exception_class_at,
    lsp_execute_code_action,
    lsp_execute_command,
    lsp_extract_interface,
    lsp_extract_interface_info,
    lsp_format,
    lsp_format_text,
    ruff_fix,
    ruff_fix_text,
    go_fix_text,
    lsp_snapshot_completion,
    lsp_snapshot_diagnostics,
    lsp_source_action_text,
    lsp_goto,
    lsp_goto_implementation,
    lsp_gotos,
    lsp_hierarchy_members,
    lsp_hierarchy_refactor,
    lsp_move_info,
    lsp_move_edit,
    lsp_hover,
    lsp_hover_append,
    lsp_mouse_hover,
    lsp_implementation_locations,
    lsp_file_references,
    lsp_spring_bean_markers,
    lsp_spring_aop_markers,
    lsp_spring_aop_advised,
    lsp_spring_event_markers,
    lsp_switch_source_header,
    lsp_source_definition,
    lsp_open_typescript_file,
    lsp_move_to_file_targets,
    lsp_implementations,
    lsp_inlay_hints,
    lsp_inline_completion,
    lsp_java_move,
    lsp_java_move_destinations,
    lsp_java_source_types,
    lsp_library_source_origin,
    lsp_library_sources,
    lsp_message_request_answer,
    lsp_prepare_rename,
    lsp_rename_policy,
    lsp_references,
    lsp_rename,
    lsp_rename_baseline,
    lsp_rename_check,
    lsp_resend_diagnostics,
    lsp_resolve_class_file,
    lsp_resolve_library_source,
    lsp_resolve_code_action,
    lsp_resolve_command,
    lsp_resolve_enum,
    lsp_resolve_completion,
    lsp_restart,
    lsp_restart_named,
    lsp_restore_revision,
    lsp_rooted_type_hierarchy,
    lsp_stop,
    lsp_semantic_tokens,
    lsp_semantic_tokens_range,
    lsp_servers,
    lsp_document_servers,
    lsp_signature_help,
    lsp_signature_info,
    lsp_type_hierarchy,
    lsp_virtual_document,
    lsp_workspace_symbols,
    plugin_color_presentations,
    plugin_formatters,
    plugin_language_visuals,
    plugin_gutter_actions,
    plugin_line_marker_languages,
    plugin_line_markers,
    plugin_editor_tab_title,
    plugin_rendered_doc,
    prepare_workspace_edit,
    redo_workspace_edit,
    undo_workspace_edit,
);

use crate::Host;
use crate::ops::blocking;
use crate::project::Project;
use ide_command::command;
use ide_core::{DocId, IdeEvent, IdeResult, OutlineItem, Range, TextEdit};
use ide_language::{FoldRange, SyntaxHighlights};
use ide_text::LineEnding;
use ide_workspace::settings::SettingsScope;
use ide_workspace::{DocumentEncoding, DocumentInfo, DocumentLanguage, FileDefaults, HistoryEntry};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Opens a read-only virtual document (see `lsp_virtual_document`) as an
/// editor buffer, so syntax features and language-server requests work in it.
#[command(trust = always)]
pub async fn doc_open_virtual(host: &Host, window: &str, uri: String) -> IdeResult<DocumentInfo> {
    let project = host.project(window)?;
    let revisions = project.revision_documents.clone();
    // A repository change published while a revision is read finds no document to refresh yet.
    let changes = uri.starts_with("git-revision:").then(|| revisions.changes());
    let content = crate::ops::lsp::virtual_document_content(host, window, &uri).await?;
    let opened = blocking(move || {
        let vd = content.document;
        project.documents.open_virtual_from(
            &vd.uri,
            vd.language_id,
            &vd.text,
            &vd.encoding,
            vd.has_bom,
            vd.can_reload_encoding,
            content.provider,
        )
    })
    .await?;
    if let Some(changes) = changes {
        revisions.refresh_if_changed_since(changes);
    }
    Ok(opened)
}

/// The language and CodeMirror mode `path` is shown with in an editor, without opening
/// it: previews of closed files and diffs. `first_line` is the shown text's (a revision's)
/// for hashbang detection; without it the file's on disk counts.
#[command(trust = always)]
pub async fn doc_language(
    host: &Host,
    window: &str,
    path: PathBuf,
    first_line: Option<String>,
) -> IdeResult<DocumentLanguage> {
    let project = host.project(window)?;
    blocking(move || Ok(project.documents.language_of(&path, first_line.as_deref()))).await
}

/// "Reload with Encoding" (`reload`) or "Convert to Encoding"; returns the new encoding and BOM state.
#[command(trust = always)]
pub async fn doc_set_encoding(
    host: &Host,
    window: &str,
    doc: DocId,
    encoding: String,
    reload: bool,
) -> IdeResult<DocumentEncoding> {
    // Virtual documents re-read their origin (archive, language server, Git blob)
    // instead of a disk file; converting them would write to it, so it stays refused.
    let project = host.project(window)?;
    if reload
        && !project.documents.is_untitled(doc)?
        && let Some(uri) = project.documents.virtual_uri(doc)?
    {
        let (vd, provider) = if uri.starts_with("git-revision:") {
            (crate::ops::vcs::revision_virtual_document(host, window, &uri, Some(&encoding)).await?, None)
        } else {
            let content = project.lsp.reload_virtual_with_provider(&uri, &encoding, Some(doc)).await?;
            (content.document, content.provider)
        };
        return host
            .blocking(move || {
                project.documents.reload_virtual_with_encoding(doc, &vd.text, &vd.encoding, vd.has_bom, provider)
            })
            .await;
    }
    host.blocking(move || project.documents.set_encoding(doc, &encoding, reload)).await
}

/// Keeps the encoding the user chose for a project file in the project's File Encodings
/// mappings, so the file opens in it again. A converted document is kept once it is saved:
/// until then its file is still in the old encoding. Nothing is kept for a document without
/// a file in the project.
#[command(trust = always)]
pub async fn doc_remember_encoding(host: &Host, window: &str, doc: DocId) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let info = project.documents.snapshot(doc)?;
        if info.uri.is_some() || project.documents.keep_encoding_when_saved(doc)? {
            return Ok(());
        }
        remember_encoding(&project, &info.path, &info.encoding)
    })
    .await
}

/// Keeps the encodings of the converted documents a save has just written.
pub(super) fn remember_saved_encodings(project: &Project) {
    for (path, encoding) in project.documents.take_saved_encodings() {
        if let Err(e) = remember_encoding(project, &path, &encoding) {
            tracing::warn!("the encoding of {} was not kept: {e}", path.display());
        }
    }
}

fn remember_encoding(project: &Project, path: &Path, encoding: &str) -> IdeResult<()> {
    const MAPPINGS: &str = "editor.encodings.mappings";
    if project.light {
        return Ok(());
    }
    let Some(file) = ide_workspace::file_defaults::mapping_key(&project.root, path) else {
        return Ok(());
    };
    if project.settings.effective().editor.encodings.mappings.get(&file).is_some_and(|kept| kept == encoding) {
        return Ok(());
    }
    let settings = project.settings.set_map_entry(SettingsScope::Project, MAPPINGS, &file, encoding.into())?;
    project.documents.set_settings_defaults(FileDefaults::from_settings(&settings, Some(&project.root)));
    project.sink.emit(IdeEvent::SettingsChanged { key: MAPPINGS.into() });
    Ok(())
}

#[command(trust = always)]
pub async fn doc_set_bom(host: &Host, window: &str, doc: DocId, has_bom: bool) -> IdeResult<DocumentEncoding> {
    // Adds or removes the BOM on a UTF-8 document; the change is written on save.
    let project = host.project(window)?;
    host.blocking(move || project.documents.set_bom(doc, has_bom)).await
}

#[command(trust = always)]
pub async fn doc_set_line_ending(host: &Host, window: &str, doc: DocId, line_ending: LineEnding) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || project.documents.set_line_ending(doc, line_ending)).await
}

/// Structure view: LSP document symbols when available (with tree-sitter
/// visibility and type-alias kinds), tree-sitter otherwise.
/// Normal files reuse the per-document tree cache. Large Markdown files use
/// the syntax parser's size limit for heading outlines.
#[command(trust = always)]
pub async fn doc_outline(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<OutlineItem>> {
    let project = host.project(window)?;
    let lsp = project.lsp.document_symbols(doc).await.ok().flatten();
    let lsp = if lsp.as_ref().is_none_or(|v| v.is_empty()) {
        if let Some((plugins, d)) =
            crate::ops::lsp::plugin_providers(host, window, doc, crate::plugins::ProviderKind::DocumentSymbols)
        {
            let items =
                crate::ops::lsp::plugin_call(move || plugins.language_document_symbols(&d)).await.unwrap_or_default();
            if items.is_empty() { lsp } else { Some(crate::plugins::language_features::outline(items)) }
        } else {
            lsp
        }
    } else {
        lsp
    };
    let lsp = lsp.filter(|v| !v.is_empty());
    blocking(move || {
        let snap = match project.documents.text_snapshot(doc) {
            Ok(snap) => snap,
            Err(e) => return lsp.ok_or(e),
        };
        let syntax = || project.syntax.outline(doc, &snap.language, snap.version, &snap.text);
        Ok(match lsp {
            // Server symbols carry no visibility, nor a kind for type aliases; borrow them from
            // the syntax tree.
            Some(mut items) => {
                if !snap.large {
                    let syntax = syntax();
                    ide_language::merge_visibility(&mut items, &syntax);
                    ide_language::merge_kinds(&mut items, &syntax);
                    ide_language::merge_flavors(&mut items, &syntax);
                    ide_language::merge_impl_traits(&mut items, &syntax);
                }
                items
            }
            None if snap.large && !matches!(snap.language.as_str(), "markdown" | "mdx") => Vec::new(),
            None => Arc::unwrap_or_clone(syntax()),
        })
    })
    .await
}

/// Structure view of a Flutter file: its declarations with the widgets they build. `None`
/// when the Dart server published no widgets for it; `doc_outline` then applies.
#[command(trust = always)]
pub async fn doc_flutter_outline(host: &Host, window: &str, doc: DocId) -> IdeResult<Option<Vec<OutlineItem>>> {
    Ok(host.project(window)?.lsp.flutter_outline(doc))
}

#[command(trust = always)]
pub async fn doc_folding(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<FoldRange>> {
    let project = host.project(window)?;
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(Vec::new());
        }
        let mut folds = Arc::unwrap_or_clone(project.syntax.folding(doc, &snap.language, snap.version, &snap.text));
        if let Some(plugins) = crate::plugins::editor_providers_for(crate::plugins::ProviderKind::Folding) {
            let d = ide_plugin::ProviderDocument {
                path: project.documents.identity(doc)?.0,
                language: snap.language.0,
                version: u64::from(snap.version),
                text: snap.text,
            };
            folds.extend(plugins.language_folding(&d).into_iter().map(|f| FoldRange {
                start_line: f.start_line,
                end_line: f.end_line,
                kind: match f.kind.as_str() {
                    "comment" => ide_language::FoldKind::Comment,
                    "imports" => ide_language::FoldKind::Imports,
                    _ => ide_language::FoldKind::Region,
                },
            }));
            folds.sort_by_key(|f| (f.start_line, f.end_line));
            folds.dedup_by_key(|f| (f.start_line, f.end_line));
        }
        Ok(folds)
    })
    .await
}

/// `[from, to]` UTF-16 offset pairs, flattened, of the parts of a document written in a script
/// language inside another (CFScript in a CFML page); empty for every other document.
#[command(trust = always)]
pub async fn doc_script_ranges(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<u32>> {
    let project = host.project(window)?;
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(Vec::new());
        }
        Ok(project.syntax.script_ranges(doc, &snap.language, snap.version, &snap.text))
    })
    .await
}

/// Tree-sitter/built-in highlighting for languages the UI has no CodeMirror
/// mode for (or supplements); empty without a query/parser or on large documents.
#[command(trust = always)]
pub async fn doc_highlights(host: &Host, window: &str, doc: DocId) -> IdeResult<SyntaxHighlights> {
    let project = host.project(window)?;
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(SyntaxHighlights::default());
        }
        Ok(project.syntax.highlights(doc, &snap.language, snap.version, &snap.text))
    })
    .await
}

/// Highlighting of a text that is not an open document (a diff side, another revision), as
/// an editor of `path` colours it: the language detected for `path` and the text's first
/// line, then its grammar, a plugin's syntax provider or the built-in parser.
#[command(trust = always)]
pub async fn text_highlights(host: &Host, window: &str, path: PathBuf, text: String) -> IdeResult<SyntaxHighlights> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        if text.len() > ide_language::MAX_PARSE_BYTES {
            return Ok(SyntaxHighlights::default());
        }
        let language = project.documents.language_of(&path, Some(text.lines().next().unwrap_or_default())).language;
        Ok(syntax.highlights(&language, &text).unwrap_or_default())
    })
    .await
}

/// Python class facts for the inheritance inspections: tree-sitter, no language server.
#[command(trust = always)]
pub async fn doc_python_facts(host: &Host, window: &str, doc: DocId) -> IdeResult<ide_language::PythonFacts> {
    // Base names as written, a method's parameters, decorator semantics and its body shape.
    let project = host.project(window)?;
    let syntax = host.syntax();
    let snap = project.documents.text_snapshot(doc)?;
    blocking(move || Ok(syntax.python_facts(&snap.language, &snap.text))).await
}

/// Rearrange Code: the edits that put the document's class members in arrangement order (Python,
/// TypeScript and JavaScript); none when they already are or the language has no arrangement.
#[command(trust = always)]
pub async fn doc_rearrange(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    let snap = project.documents.text_snapshot(doc)?;
    blocking(move || {
        let Some(rearranged) = syntax.rearranged(&snap.language, &snap.text) else { return Ok(Vec::new()) };
        let text = ide_text::Document::new(&snap.text);
        Ok(text
            .diff(&rearranged)
            .changes
            .into_iter()
            .map(|c| TextEdit {
                range: Range::new(text.offset_to_pos(c.from), text.offset_to_pos(c.to)),
                new_text: c.insert,
            })
            .collect())
    })
    .await
}

/// Extend Selection (⌥↑): syntax ranges around `offset`, innermost first.
/// Large documents fall back to word / line / document ranges.
#[command(trust = always)]
pub async fn doc_selection_ranges(host: &Host, window: &str, doc: DocId, offset: u32) -> IdeResult<Vec<Range>> {
    let project = host.project(window)?;
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if !snap.large
            && let Some(plugins) = crate::plugins::editor_providers_for(crate::plugins::ProviderKind::SelectionRanges)
        {
            let at = ide_text::Document::new(&snap.text).offset_to_pos(offset);
            let d = ide_plugin::ProviderDocument {
                path: project.documents.identity(doc)?.0,
                language: snap.language.0.clone(),
                version: u64::from(snap.version),
                text: snap.text.clone(),
            };
            let ranges = plugins.language_selection_ranges(&d, at);
            if !ranges.is_empty() {
                return Ok(ranges);
            }
        }
        let language = if snap.large { ide_core::LanguageId::plain_text() } else { snap.language };
        Ok(project.syntax.selection_ranges(doc, &language, snap.version, &snap.text, offset))
    })
    .await
}

#[command(trust = always)]
pub async fn history_list(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<HistoryEntry>> {
    let project = host.project(window)?;
    blocking(move || project.history.list(&path)).await
}

#[command(trust = always)]
pub async fn history_content(host: &Host, window: &str, id: String) -> IdeResult<String> {
    let project = host.project(window)?;
    blocking(move || project.history.content(&id)).await
}

ide_command::domain!(
    doc_commands:
    doc_flutter_outline,
    doc_folding,
    doc_highlights,
    doc_language,
    doc_open_virtual,
    doc_outline,
    doc_python_facts,
    doc_rearrange,
    doc_remember_encoding,
    doc_script_ranges,
    doc_selection_ranges,
    doc_set_bom,
    doc_set_encoding,
    doc_set_line_ending,
    history_content,
    history_list,
    text_highlights,
);

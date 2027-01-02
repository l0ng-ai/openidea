use crate::Host;
use crate::ops::blocking;
use crate::project::Project;
use ide_command::command;
use ide_core::{DocId, IdeEvent, IdeResult, LanguageId, OutlineItem, Range, TextEdit};
use ide_language::{FoldRange, SyntaxHighlights};
use ide_text::LineEnding;
use ide_workspace::settings::SettingsScope;
use ide_workspace::{DocumentEncoding, DocumentInfo, DocumentLanguage, FileDefaults, HistoryEntry};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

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

/// Outline of an open Python document from its syntax tree at the current version; `None` for
/// a large document, whose outline stays on the language-server path.
fn open_python_outline(project: &Project, doc: DocId) -> IdeResult<Option<Vec<OutlineItem>>> {
    let view = project.documents.text_view(doc)?;
    if view.large {
        return Ok(None);
    }
    Ok(Some(Arc::unwrap_or_clone(project.syntax.outline(doc, &python_language(), view.version, view.text.as_str()))))
}

/// Structure view: an open Python document answers directly from its syntax tree unless it is
/// large; other documents and large Python documents use LSP document symbols when available
/// (with tree-sitter visibility and type-alias kinds), tree-sitter otherwise. Normal files reuse
/// the per-document tree cache. Large Markdown files use the syntax parser's size limit for
/// heading outlines.
#[command(trust = always)]
pub async fn doc_outline(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<OutlineItem>> {
    let project = host.project(window)?;
    if project.documents.language(doc)? == python_language() {
        let python = Arc::clone(&project);
        if let Some(items) = blocking(move || open_python_outline(&python, doc)).await? {
            return Ok(items);
        }
    }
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
        let view = match project.documents.text_view(doc) {
            Ok(view) => view,
            Err(e) => return lsp.ok_or(e),
        };
        let syntax = || project.syntax.outline(doc, &view.language, view.version, view.text.as_str());
        Ok(match lsp {
            // Server symbols carry no visibility, nor a kind for type aliases; borrow them from
            // the syntax tree.
            Some(mut items) => {
                if !view.large {
                    let syntax = syntax();
                    ide_language::merge_visibility(&mut items, &syntax);
                    ide_language::merge_kinds(&mut items, &syntax);
                    ide_language::merge_flavors(&mut items, &syntax);
                    ide_language::merge_impl_traits(&mut items, &syntax);
                }
                items
            }
            None if view.large && !matches!(view.language.as_str(), "markdown" | "mdx") => Vec::new(),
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
        let view = project.documents.text_view(doc)?;
        if view.large {
            return Ok(Vec::new());
        }
        let mut folds =
            Arc::unwrap_or_clone(project.syntax.folding(doc, &view.language, view.version, view.text.as_str()));
        if let Some(plugins) = crate::plugins::editor_providers_for(crate::plugins::ProviderKind::Folding) {
            let d = ide_plugin::ProviderDocument {
                path: project.documents.identity(doc)?.0,
                language: view.language.0,
                version: u64::from(view.version),
                text: view.text.as_str().to_owned(),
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
        let view = project.documents.text_view(doc)?;
        if view.large {
            return Ok(Vec::new());
        }
        Ok(project.syntax.script_ranges(doc, &view.language, view.version, view.text.as_str()))
    })
    .await
}

/// Tree-sitter/built-in highlighting for languages the UI has no CodeMirror
/// mode for (or supplements); empty without a query/parser or on large documents.
#[command(trust = always)]
pub async fn doc_highlights(host: &Host, window: &str, doc: DocId) -> IdeResult<SyntaxHighlights> {
    let project = host.project(window)?;
    blocking(move || {
        let view = project.documents.text_view(doc)?;
        if view.large {
            return Ok(SyntaxHighlights::default());
        }
        Ok(project.syntax.highlights(doc, &view.language, view.version, view.text.as_str()))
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

/// PythonFacts parsed for a document version; the Python inspections all ask for the same
/// document's facts after each edit, so one parse serves every request for that version.
const MAX_CACHED_PYTHON_FACTS: usize = 32;
type PythonFactsKey = (DocId, u32);
static PYTHON_FACTS: LazyLock<Mutex<HashMap<PythonFactsKey, ide_language::PythonFacts>>> =
    LazyLock::new(Default::default);

/// Facts for `doc` at its current version, parsed only on a cache miss. The lock is held across
/// the version read and the parse so the burst of requests after one edit is single-flight: one
/// parses and the rest hit the cache. No caller holds the documents lock while taking this one.
fn cached_python_facts(
    doc: DocId,
    cache: &Mutex<HashMap<PythonFactsKey, ide_language::PythonFacts>>,
    version: impl FnOnce() -> IdeResult<u32>,
    parse: impl FnOnce() -> IdeResult<(u32, ide_language::PythonFacts)>,
) -> IdeResult<ide_language::PythonFacts> {
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    let current = version()?;
    if let Some(facts) = cache.get(&(doc, current)) {
        return Ok(facts.clone());
    }
    let (actual, facts) = parse()?;
    let key = (doc, actual);
    if cache.len() >= MAX_CACHED_PYTHON_FACTS && !cache.contains_key(&key) {
        cache.clear();
    }
    cache.insert(key, facts.clone());
    Ok(facts)
}

/// Python class facts for the inheritance inspections: tree-sitter, no language server.
#[command(trust = always)]
pub async fn doc_python_facts(host: &Host, window: &str, doc: DocId) -> IdeResult<ide_language::PythonFacts> {
    // Base names as written, a method's parameters, decorator semantics and its body shape.
    let project = host.project(window)?;
    blocking(move || {
        cached_python_facts(
            doc,
            &PYTHON_FACTS,
            || project.documents.version(doc),
            || {
                let view = project.documents.text_view(doc)?;
                let facts = project.syntax.python_facts(doc, &view.language, view.version, view.text.as_str());
                Ok((view.version, facts))
            },
        )
    })
    .await
}

/// Python facts and outlines of closed files read by path: parsed once per path, length and
/// modification time. Upgraded packages in site-packages or the standard library are outside
/// the watchers, so the stamp — not a file event — tells the next read to parse the file again.
const MAX_CACHED_FILE_PARSES: usize = 32;

type FileParseKey = (PathBuf, SystemTime, u64);

static FILE_PYTHON_FACTS: LazyLock<Mutex<HashMap<FileParseKey, ide_language::PythonFacts>>> =
    LazyLock::new(Default::default);
static FILE_PYTHON_OUTLINES: LazyLock<Mutex<HashMap<FileParseKey, Vec<OutlineItem>>>> = LazyLock::new(Default::default);

fn python_language() -> LanguageId {
    LanguageId::new("python")
}

/// Length and modification time of a file on disk, when the filesystem reports both.
fn file_stamp(path: &Path) -> Option<(u64, SystemTime)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

/// A value parsed from a closed file, kept per path, length and modification time. `read`
/// returns the file's text (`None` when it is binary or over the code-insight limit), `build`
/// parses the text and `empty` answers for a file without text. A file over `limit` is not
/// read or cached; a file without a stamp (an archive entry) is parsed without caching.
fn cached_file_parse<T: Clone>(
    cache: &Mutex<HashMap<FileParseKey, T>>,
    max: usize,
    path: &Path,
    limit: u64,
    read: impl FnOnce() -> IdeResult<Option<String>>,
    build: impl FnOnce(&str) -> T,
    empty: impl FnOnce() -> T,
) -> IdeResult<T> {
    let stamp = file_stamp(path);
    if let Some((len, _)) = stamp
        && len > limit
    {
        return Ok(empty());
    }
    let key = stamp.map(|(len, modified)| (path.to_path_buf(), modified, len));
    if let Some(key) = &key
        && let Some(value) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(key)
    {
        return Ok(value.clone());
    }
    let Some(text) = read()? else { return Ok(empty()) };
    let value = build(&text);
    if let Some(key) = key {
        let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= max && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(key, value.clone());
    }
    Ok(value)
}

/// Text of a closed file for parsing: decoded as opening it would, with line endings normalized.
fn closed_file_text(project: &Project, path: &Path) -> IdeResult<Option<String>> {
    let loaded = project.documents.load_file(path)?;
    if loaded.binary || loaded.large {
        return Ok(None);
    }
    Ok(Some(ide_text::normalize_line_endings(&loaded.text).into_owned()))
}

/// Python class facts of the file at `path`: the live document's facts when an editor has it
/// open, otherwise the file on disk parsed once per length and modification time.
#[command(trust = always)]
pub async fn doc_python_facts_at(host: &Host, window: &str, path: PathBuf) -> IdeResult<ide_language::PythonFacts> {
    let project = host.project(window)?;
    if let Some(doc) = project.documents.by_path(&path) {
        return doc_python_facts(host, window, doc).await;
    }
    let syntax = host.syntax();
    blocking(move || {
        let limit = project.documents.max_code_insight_bytes();
        cached_file_parse(
            &FILE_PYTHON_FACTS,
            MAX_CACHED_FILE_PARSES,
            &path,
            limit,
            || closed_file_text(&project, &path),
            |text| syntax.python_facts(&python_language(), text),
            ide_language::PythonFacts::default,
        )
    })
    .await
}

/// Python outline of the file at `path`: the live document's tree-sitter outline when an editor
/// has it open, otherwise the file on disk parsed once per length and modification time. Unlike
/// `doc_outline` it never asks a language server, so reading another file's outline is cheap.
#[command(trust = always)]
pub async fn doc_python_outline_at(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<OutlineItem>> {
    let project = host.project(window)?;
    if let Some(doc) = project.documents.by_path(&path) {
        return blocking(move || open_python_outline(&project, doc).map(|outline| outline.unwrap_or_default())).await;
    }
    let syntax = host.syntax();
    blocking(move || {
        let limit = project.documents.max_code_insight_bytes();
        cached_file_parse(
            &FILE_PYTHON_OUTLINES,
            MAX_CACHED_FILE_PARSES,
            &path,
            limit,
            || closed_file_text(&project, &path),
            |text| syntax.outline(&python_language(), text),
            Vec::new,
        )
    })
    .await
}

/// Rearrange Code: the edits that put the document's class members in arrangement order (Python,
/// TypeScript and JavaScript); none when they already are or the language has no arrangement.
#[command(trust = always)]
pub async fn doc_rearrange(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    let view = project.documents.text_view(doc)?;
    blocking(move || {
        let Some(rearranged) = syntax.rearranged(&view.language, view.text.as_str()) else { return Ok(Vec::new()) };
        let text = ide_text::Document::new(view.text.as_str());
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
        let view = project.documents.text_view(doc)?;
        if !view.large
            && let Some(plugins) = crate::plugins::editor_providers_for(crate::plugins::ProviderKind::SelectionRanges)
        {
            let at = ide_text::Document::new(view.text.as_str()).offset_to_pos(offset);
            let d = ide_plugin::ProviderDocument {
                path: project.documents.identity(doc)?.0,
                language: view.language.0.clone(),
                version: u64::from(view.version),
                text: view.text.to_string(),
            };
            let ranges = plugins.language_selection_ranges(&d, at);
            if !ranges.is_empty() {
                return Ok(ranges);
            }
        }
        let language = if view.large { ide_core::LanguageId::plain_text() } else { view.language.clone() };
        Ok(project.syntax.selection_ranges(doc, &language, view.version, view.text.as_str(), offset))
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
    doc_python_facts_at,
    doc_python_outline_at,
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

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{ChangeSet, IdeError, TextChange};
    use std::cell::Cell;

    fn facts_with(n: u32) -> ide_language::PythonFacts {
        ide_language::PythonFacts {
            suppressions: vec![ide_language::PythonSuppression {
                ids: vec![format!("id{n}")],
                range: Range::default(),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn same_document_and_version_is_parsed_once() {
        let cache = Mutex::new(HashMap::new());
        let doc = DocId(7);
        let versions = Cell::new(0);
        let parses = Cell::new(0);
        let first = cached_python_facts(
            doc,
            &cache,
            || {
                versions.set(versions.get() + 1);
                Ok(1)
            },
            || {
                parses.set(parses.get() + 1);
                Ok((1, facts_with(1)))
            },
        )
        .unwrap();
        let second = cached_python_facts(
            doc,
            &cache,
            || {
                versions.set(versions.get() + 1);
                Ok(1)
            },
            || {
                parses.set(parses.get() + 1);
                Ok((1, facts_with(1)))
            },
        )
        .unwrap();
        assert_eq!(first, facts_with(1));
        assert_eq!(second, first);
        assert_eq!(parses.get(), 1);
        assert_eq!(versions.get(), 2);
    }

    #[test]
    fn edited_version_is_parsed_again() {
        let cache = Mutex::new(HashMap::new());
        let doc = DocId(7);
        let first = cached_python_facts(doc, &cache, || Ok(1), || Ok((1, facts_with(1)))).unwrap();
        let edited = cached_python_facts(doc, &cache, || Ok(2), || Ok((2, facts_with(2)))).unwrap();
        assert_eq!(first, facts_with(1));
        assert_eq!(edited, facts_with(2));
        // The older version is still a cache hit of its own.
        let cached = cached_python_facts(doc, &cache, || Ok(1), || panic!("must not parse")).unwrap();
        assert_eq!(cached, facts_with(1));
    }

    #[test]
    fn different_documents_do_not_share_entries() {
        let cache = Mutex::new(HashMap::new());
        let first = cached_python_facts(DocId(7), &cache, || Ok(1), || Ok((1, facts_with(1)))).unwrap();
        let second = cached_python_facts(DocId(8), &cache, || Ok(1), || Ok((1, facts_with(2)))).unwrap();
        assert_eq!(first, facts_with(1));
        assert_eq!(second, facts_with(2));
        assert_eq!(cache.lock().unwrap().len(), 2);
    }

    #[test]
    fn errors_are_propagated_and_not_cached() {
        let cache = Mutex::new(HashMap::new());
        let doc = DocId(7);
        let error = cached_python_facts(doc, &cache, || Err(IdeError::invalid("missing")), || panic!("must not parse"))
            .unwrap_err();
        assert_eq!(error.message, "missing");
        let parses = Cell::new(0);
        let error = cached_python_facts(
            doc,
            &cache,
            || Ok(1),
            || {
                parses.set(parses.get() + 1);
                Err(IdeError::internal("parse failed"))
            },
        )
        .unwrap_err();
        assert_eq!(error.message, "parse failed");
        assert!(cache.lock().unwrap().is_empty());
        let facts = cached_python_facts(
            doc,
            &cache,
            || Ok(1),
            || {
                parses.set(parses.get() + 1);
                Ok((1, facts_with(1)))
            },
        )
        .unwrap();
        assert_eq!(facts, facts_with(1));
        assert_eq!(parses.get(), 2);
    }

    #[test]
    fn cache_size_is_bounded() {
        let cache = Mutex::new(HashMap::new());
        let doc = DocId(7);
        for version in 1..=(MAX_CACHED_PYTHON_FACTS as u32 + 5) {
            let facts = cached_python_facts(
                doc,
                &cache,
                || Ok(version),
                || Ok((version, ide_language::PythonFacts::default())),
            )
            .unwrap();
            assert_eq!(facts, ide_language::PythonFacts::default());
        }
        let cache = cache.lock().unwrap();
        assert!(cache.len() <= MAX_CACHED_PYTHON_FACTS);
        assert_eq!(cache.len(), 5);
        assert!(!cache.contains_key(&(doc, 1)));
        assert!(cache.contains_key(&(doc, MAX_CACHED_PYTHON_FACTS as u32 + 5)));
    }

    /// Rewrites `path` and moves its modification time `seconds` forward, as upgrading a package does.
    fn rewrite_with_newer_mtime(path: &Path, text: &str, seconds: u64) {
        std::fs::write(path, text).unwrap();
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() + std::time::Duration::from_secs(seconds)).unwrap();
    }

    /// A `Host` with an open project in `base/project`.
    fn test_host(base: &Path) -> (Host, Arc<Project>) {
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = Host::new(crate::HostConfig::for_test(base));
        let project = host.open_project("main", &root).unwrap();
        (host, project)
    }

    #[test]
    fn a_closed_file_parse_is_reused_until_its_size_or_modification_time_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mod.py");
        std::fs::write(&path, "one").unwrap();
        let cache: Mutex<HashMap<FileParseKey, usize>> = Mutex::new(HashMap::new());
        let reads = Cell::new(0);
        let read = || {
            reads.set(reads.get() + 1);
            Ok(Some(std::fs::read_to_string(&path).unwrap()))
        };
        let parse = |text: &str| text.len();
        let first = cached_file_parse(&cache, 4, &path, 1024, read, parse, || 0).unwrap();
        let second = cached_file_parse(&cache, 4, &path, 1024, read, parse, || 0).unwrap();
        assert_eq!((first, second), (3, 3));
        assert_eq!(reads.get(), 1);
        // Same length, newer modification time: the file is read again under its new stamp.
        rewrite_with_newer_mtime(&path, "two", 10);
        assert_eq!(cached_file_parse(&cache, 4, &path, 1024, read, parse, || 0).unwrap(), 3);
        assert_eq!(reads.get(), 2);
        // Over the limit: no read and no cache entry.
        assert_eq!(cached_file_parse(&cache, 4, &path, 2, read, parse, || 0).unwrap(), 0);
        assert_eq!(reads.get(), 2);
        // A path without a stamp (an archive entry) is parsed each time and never cached.
        let unstamped = dir.path().join("missing.py");
        for _ in 0..2 {
            let parsed = cached_file_parse(
                &cache,
                4,
                &unstamped,
                1024,
                || {
                    reads.set(reads.get() + 1);
                    Ok(Some("text".into()))
                },
                parse,
                || 0,
            )
            .unwrap();
            assert_eq!(parsed, 4);
        }
        assert_eq!(reads.get(), 4);
        assert_eq!(cache.lock().unwrap().len(), 2);
        // The cache is bounded: past `max` entries it starts over.
        let other = dir.path().join("other.py");
        std::fs::write(&other, "four").unwrap();
        let bounded: Mutex<HashMap<FileParseKey, usize>> = Mutex::new(HashMap::new());
        cached_file_parse(&bounded, 1, &path, 1024, read, parse, || 0).unwrap();
        cached_file_parse(&bounded, 1, &other, 1024, read, parse, || 0).unwrap();
        assert_eq!(bounded.lock().unwrap().len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_python_file_outside_the_project_is_parsed_again_when_it_changes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, _project) = test_host(&base);
        // Like site-packages or the standard library: outside the project root and its watchers.
        let outside = base.join("site-packages").join("base.py");
        std::fs::create_dir_all(outside.parent().unwrap()).unwrap();
        std::fs::write(&outside, "class Base:\n    def first(self):\n        pass\n").unwrap();

        let facts = doc_python_facts_at(&host, "main", outside.clone()).await.unwrap();
        assert_eq!(facts.classes[0].methods[0].name, "first");
        let outline = doc_python_outline_at(&host, "main", outside.clone()).await.unwrap();
        assert_eq!(outline[0].children[0].name, "first");

        // An upgraded package replaces the file: no watcher event reaches the cache, the stamp does.
        rewrite_with_newer_mtime(&outside, "class Base:\n    def other(self):\n        pass\n", 10);
        let facts = doc_python_facts_at(&host, "main", outside.clone()).await.unwrap();
        assert_eq!(facts.classes[0].methods[0].name, "other");
        let outline = doc_python_outline_at(&host, "main", outside.clone()).await.unwrap();
        assert_eq!(outline[0].children[0].name, "other");
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_open_python_document_answers_from_its_live_text() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let path = project.root.join("mod.py");
        std::fs::write(&path, "class Saved:\n    pass\n").unwrap();
        // Warm the closed-file caches with the text on disk.
        assert_eq!(doc_python_outline_at(&host, "main", path.clone()).await.unwrap()[0].name, "Saved");
        assert_eq!(doc_python_facts_at(&host, "main", path.clone()).await.unwrap().classes[0].name, "Saved");

        let info = project.documents.open(&path).unwrap();
        let edit =
            ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "class Unsaved:\n    pass\n".into() }] };
        project.documents.edit(info.id, info.version, edit).unwrap();
        assert_eq!(doc_python_outline_at(&host, "main", path.clone()).await.unwrap()[0].name, "Unsaved");
        assert_eq!(doc_python_facts_at(&host, "main", path.clone()).await.unwrap().classes[0].name, "Unsaved");

        project.documents.close(info.id);
        // Once the editor closes, the file on disk answers again.
        assert_eq!(doc_python_outline_at(&host, "main", path.clone()).await.unwrap()[0].name, "Saved");
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_python_outline_includes_attributes_assigned_on_self() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let path = project.root.join("model.py");
        std::fs::write(&path, "class Model:\n    def __init__(self):\n        self.size = 0\n").unwrap();

        let outline = doc_python_outline_at(&host, "main", path.clone()).await.unwrap();
        let field = outline[0].children.iter().find(|child| child.name == "size").unwrap();
        assert_eq!(field.kind, ide_core::SymbolKind::Field);
        assert_eq!(field.range.start, ide_core::Pos::new(2, 8));
        assert_eq!(field.selection_range.start, ide_core::Pos::new(2, 13));
        assert_eq!(field.selection_range.end, ide_core::Pos::new(2, 17));

        // An open editor answers from its live text: edits add and move attributes.
        let info = project.documents.open(&path).unwrap();
        let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "# live\n".into() }] };
        project.documents.edit(info.id, info.version, edit).unwrap();
        let outline = doc_python_outline_at(&host, "main", path.clone()).await.unwrap();
        let field = outline[0].children.iter().find(|child| child.name == "size").unwrap();
        assert_eq!(field.selection_range.start, ide_core::Pos::new(3, 13));
        crate::ops::project::close_project(&host, "main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_open_python_document_answers_python_facts_from_the_cached_tree() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let path = project.root.join("mod.py");
        std::fs::write(&path, "class Base:\n    pass\n").unwrap();
        let info = project.documents.open(&path).unwrap();

        let before = project.syntax.stats();
        let facts = doc_python_facts(&host, "main", info.id).await.unwrap();
        let snap = project.documents.text_snapshot(info.id).unwrap();
        assert_eq!(facts, project.syntax.syntax().python_facts(&snap.language, &snap.text));
        assert_eq!(facts.classes[0].name, "Base");
        let after = project.syntax.stats();
        assert_eq!((after.full_parses, after.incremental_parses), (before.full_parses + 1, before.incremental_parses));

        // An edit is re-parsed incrementally from the cached tree, not from scratch.
        let edit = ChangeSet {
            changes: vec![TextChange {
                from: 0,
                to: 0,
                insert: "class Child(Base):\n    def m(self):\n        self.x = 1\n".into(),
            }],
        };
        project.documents.edit(info.id, info.version, edit).unwrap();
        let facts = doc_python_facts(&host, "main", info.id).await.unwrap();
        let snap = project.documents.text_snapshot(info.id).unwrap();
        assert_eq!(facts, project.syntax.syntax().python_facts(&snap.language, &snap.text));
        assert_eq!(facts.classes.len(), 2);
        let after = project.syntax.stats();
        assert_eq!(
            (after.full_parses, after.incremental_parses),
            (before.full_parses + 1, before.incremental_parses + 1)
        );
        crate::ops::project::close_project(&host, "main");
    }

    struct OutlineServer {
        requests: Mutex<Vec<String>>,
    }

    impl ide_jsonrpc::Handler for OutlineServer {
        fn on_notification(&self, _: &str, _: serde_json::Value) {}

        fn on_request(&self, method: &str, _: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
            self.requests.lock().unwrap().push(method.to_owned());
            let range = serde_json::json!({
                "start": {"line": 0, "character": 0},
                "end": {"line": 0, "character": 5}
            });
            Ok(match method {
                "initialize" => serde_json::json!({"capabilities": {
                    "textDocumentSync": {"openClose": true, "change": 1},
                    "documentSymbolProvider": true
                }}),
                "textDocument/documentSymbol" => serde_json::json!([{
                    "name": "FromServer",
                    "kind": 5,
                    "range": range,
                    "selectionRange": range
                }]),
                _ => serde_json::Value::Null,
            })
        }
    }

    /// Installs a language server for the project and returns its recorded requests.
    async fn outline_server(project: &Project) -> (Arc<OutlineServer>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Arc::new(OutlineServer { requests: Mutex::new(Vec::new()) });
        let peers = Arc::new(Mutex::new(Vec::<ide_jsonrpc::Peer>::new()));
        let state = server.clone();
        let accept = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (reader, writer) = stream.into_split();
                peers.lock().unwrap().push(ide_jsonrpc::Peer::connect(reader, writer, state.clone()));
            }
        });
        let config: ide_language::LanguageServerConfig = toml::from_str(&format!(
            "name='outline-server'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'"
        ))
        .unwrap();
        project.lsp.set_servers_hook(Box::new(move |_, _| vec![config.clone()]));
        (server, accept)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn doc_outline_answers_open_python_documents_from_the_syntax_tree() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let (server, accept) = outline_server(&project).await;
        crate::ops::project::project_trust_set(&host, project.root.clone(), true, false).await.unwrap();

        let python = project.root.join("app.py");
        std::fs::write(
            &python,
            concat!(
                "class Task:\n",
                "    def __init__(self):\n",
                "        self.title = \"\"\n",
                "\n",
                "    def run(self):\n",
                "        pass\n",
                "\n",
                "def helper():\n",
                "    pass\n",
            ),
        )
        .unwrap();
        let info = crate::ops::doc::doc_open(&host, "main", python).await.unwrap();
        let outline = doc_outline(&host, "main", info.id).await.unwrap();
        assert_eq!(
            outline.iter().map(|item| (item.kind, item.name.as_str())).collect::<Vec<_>>(),
            [(ide_core::SymbolKind::Class, "Task"), (ide_core::SymbolKind::Function, "helper")]
        );
        let task = &outline[0];
        assert!(
            task.children.iter().any(|item| item.kind == ide_core::SymbolKind::Constructor && item.name == "__init__")
        );
        assert!(task.children.iter().any(|item| item.kind == ide_core::SymbolKind::Method && item.name == "run"));
        let title = task.children.iter().find(|item| item.name == "title").unwrap();
        assert_eq!(title.kind, ide_core::SymbolKind::Field);
        assert_eq!(title.selection_range.start, ide_core::Pos::new(2, 13));
        assert_eq!(title.selection_range.end, ide_core::Pos::new(2, 18));
        assert!(!server.requests.lock().unwrap().iter().any(|method| method == "textDocument/documentSymbol"));

        // An edit refreshes the outline from the new version's text.
        let edit =
            ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "def added():\n    pass\n\n".into() }] };
        project.documents.edit(info.id, info.version, edit).unwrap();
        let outline = doc_outline(&host, "main", info.id).await.unwrap();
        assert_eq!(outline.first().map(|item| item.name.as_str()), Some("added"));
        assert!(!server.requests.lock().unwrap().iter().any(|method| method == "textDocument/documentSymbol"));

        // A non-Python open document still asks the language server for its symbols.
        let notes = project.root.join("notes.txt");
        std::fs::write(&notes, "notes\n").unwrap();
        let notes = crate::ops::doc::doc_open(&host, "main", notes).await.unwrap();
        let outline = doc_outline(&host, "main", notes.id).await.unwrap();
        assert_eq!(outline.len(), 1);
        assert_eq!(outline[0].name, "FromServer");
        assert_eq!(outline[0].kind, ide_core::SymbolKind::Class);
        assert_eq!(
            server.requests.lock().unwrap().iter().filter(|method| *method == "textDocument/documentSymbol").count(),
            1
        );

        crate::ops::project::close_project(&host, "main");
        accept.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_large_python_document_keeps_the_language_server_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (host, project) = test_host(&base);
        let settings = project
            .settings
            .set(SettingsScope::Project, "editor.maxCodeInsightFileSizeMb", serde_json::json!(1))
            .unwrap();
        project.documents.set_settings_defaults(FileDefaults::from_settings(&settings, Some(&project.root)));
        let mut text = String::from("class Big:\n    pass\n");
        text.push_str(&"# padding\n".repeat(120_000));
        let doc =
            project.documents.open_virtual("untitled:big.py", python_language(), &text, "utf-8", false, false).unwrap();
        assert!(project.documents.text_snapshot(doc.id).unwrap().large);

        // The syntax outline would list `Big`: a large document keeps the existing fallback instead.
        let outline = doc_outline(&host, "main", doc.id).await.unwrap();
        assert!(outline.is_empty());
        project.documents.close(doc.id);
        crate::ops::project::close_project(&host, "main");
    }
}

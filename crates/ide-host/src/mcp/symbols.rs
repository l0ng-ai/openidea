//! Symbol information and navigation through the project's language services.
use super::language::{Patience, ask, ask_within, not_final, stoppable, timeout_param};
use super::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Location, OutlineItem, Pos, Range, SymbolKind};
use ide_lsp::types::{
    CallHierarchy, ClassifiedReference, GotoKind, HierarchyDirection, HierarchyItem, Hover, ReferenceAccess,
    ReferenceKind, References, ReferencesIncomplete,
};
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub fn get_symbol_info() -> Tool {
    Tool::new("get_symbol_info", "Retrieves information about the symbol at the specified position in the specified file.
Provides the same information as the Quick Documentation feature of the IDE does (the language server's hover).

This tool is useful for getting information about the symbol at the specified position in the specified file.
The information may include the symbol's name, signature, type, documentation, etc. It depends on a particular language.

If the position has a reference to a symbol the tool will return a piece of code with the declaration of the symbol if possible.

Use this tool to understand symbols declaration, semantics, where it's declared, etc.", get_info)
    .param(Param::required("filePath", ParamType::String, "Path relative to the project root"))
    .param(Param::required("line", ParamType::Integer, "1-based line number"))
    .param(Param::required("column", ParamType::Integer, "1-based UTF-16 column number"))
    .param(timeout_param())
}

async fn get_info(call: Call) -> IdeResult<Output> {
    let path = call.resolve_readable(&call.str("filePath")?).await?;
    let line = call.opt_i64("line")?.ok_or_else(|| IdeError::invalid("missing line"))?;
    let col = call.opt_i64("column")?.ok_or_else(|| IdeError::invalid("missing column"))?;
    let project = call.project.clone();
    let p = path.clone();
    struct Document(std::sync::Arc<crate::Project>, ide_core::DocId);
    impl Drop for Document {
        fn drop(&mut self) {
            self.0.documents.close(self.1);
        }
    }
    let (text, document) = call
        .host
        .blocking(move || {
            let text = project.text_of(&p)?;
            let doc = project.documents.open(&p)?;
            Ok((text, Document(project, doc.id)))
        })
        .await?;
    let doc = document.1;
    if line < 1 || line > u32::MAX as i64 {
        return Err(IdeError::invalid("line is out of bounds"));
    }
    let line_text = usize::try_from(line.saturating_sub(1))
        .ok()
        .and_then(|l| text.split('\n').nth(l))
        .ok_or_else(|| IdeError::invalid("Line number is out of bounds of the document"))?;
    if col < 1 || col as usize > line_text.encode_utf16().count() + 1 {
        return Err(IdeError::invalid("Column number is out of bounds of the document"));
    }
    let pos = Pos::new((line - 1) as u32, (col - 1) as u32);
    let word = word_at(line_text, char_column(line_text, col as u32));
    let mut output = json!({"documentation":""});
    let lsp = &call.project.lsp;
    let nothing = |(hover, definitions): &(Option<Hover>, Vec<Location>)| hover.is_none() && definitions.is_empty();
    let (hover, definitions) = ask(&call, doc, "hoverProvider", nothing, |stop| async move {
        let work = async {
            let hover = or_nothing(lsp.hover(doc, pos, stop.clone()).await)?;
            Ok((hover, or_nothing(lsp.goto(doc, pos, GotoKind::Definition).await)?))
        };
        tokio::select! {
            found = work => found,
            () = stop.cancelled() => Err(IdeError::cancelled()),
        }
    })
    .await?;
    if let Some(hover) = hover {
        output["documentation"] = hover.contents.value.into();
    }
    if let Some(location) = definitions.iter().find(|l| l.uri.is_none())
        && let Some(info) = symbol_info(&call, &location.path, word.clone(), location.range, 1)
    {
        output["symbolInfo"] = serde_json::to_value(info).map_err(|e| IdeError::internal(e.to_string()))?;
    }
    if output.get("symbolInfo").is_none()
        && let Some(word) = word
    {
        let project = call.project.clone();
        let path = path.clone();
        let found = call
            .host
            .blocking(move || {
                let mut symbols = project.index.symbols_named(&word, None, 50);
                symbols.sort_by_key(|s| s.path != path);
                Ok(symbols.into_iter().next())
            })
            .await?;
        if let Some(symbol) = found
            && let Some(info) = symbol_info(&call, &symbol.path, Some(symbol.name), symbol.range, 1)
        {
            output["symbolInfo"] = serde_json::to_value(info).map_err(|e| IdeError::internal(e.to_string()))?;
        }
    }
    if call.project.index.status().indexing {
        output["partialResultReason"] = super::util::INDEXING_PARTIAL_RESULT_REASON.into();
    }
    Ok(Output::text(output.to_string()))
}

/// Nothing for a server that can't answer (none for the file, no such feature), which leaves the
/// IDE's index to answer; the error of an answer that is not final.
fn or_nothing<T: Default>(found: IdeResult<T>) -> IdeResult<T> {
    found.or_else(|e| if not_final(&e) { Err(e) } else { Ok(T::default()) })
}

/// The 1-based character index of 1-based UTF-16 `column` in `line`.
fn char_column(line: &str, column: u32) -> u32 {
    let mut units = 0u32;
    let mut chars = 0u32;
    for c in line.chars() {
        if units + 1 >= column {
            break;
        }
        units += c.len_utf16() as u32;
        chars += 1;
    }
    chars + 1
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// The identifier at (or just before) 1-based character `column` of `line`.
fn word_at(line: &str, column: u32) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut at = (column as usize).saturating_sub(1).min(chars.len());
    if !chars.get(at).is_some_and(|c| is_word(*c)) {
        if at > 0 && is_word(chars[at - 1]) {
            at -= 1;
        } else {
            return None;
        }
    }
    let start = (0..=at).rev().take_while(|i| is_word(chars[*i])).last()?;
    let end = (at..chars.len()).take_while(|i| is_word(chars[*i])).last()? + 1;
    Some(chars[start..end].iter().collect())
}

/// Lines of comments and annotations above a declaration that count as part of it.
const MAX_LEADING_LINES: usize = 30;

/// JetBrains' `SymbolInfo`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SymbolInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    declaration_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    declaration_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    declaration_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
}

/// JetBrains' `getElementSymbolInfo` over a declaration's name range: from the comments and
/// annotations right above it to the line where the name ends, plus `extra_lines`.
fn symbol_info(
    call: &Call,
    path: &Path,
    name: Option<String>,
    name_range: Range,
    extra_lines: u32,
) -> Option<SymbolInfo> {
    let project = call.project();
    let text = project.text_of(path).ok()?;
    let text = text.replace("\r\n", "\n");
    let lines: Vec<&str> = text.split('\n').collect();
    let name_line = name_range.start.line as usize;
    if name_line >= lines.len() {
        return None;
    }
    let language = project.languages.detect(path, lines.first().copied());
    let config = project.languages.get(&language);
    let line_comment = config.as_ref().and_then(|c| c.line_comment.clone());
    let mut start = name_line;
    while start > 0
        && name_line - start < MAX_LEADING_LINES
        && leads_declaration(lines[start - 1], line_comment.as_deref())
    {
        start -= 1;
    }
    let end = (name_range.end.line.max(name_range.start.line) as usize + extra_lines as usize).min(lines.len() - 1);
    Some(SymbolInfo {
        name,
        declaration_text: format!("<…>\n{}\n<…>", lines[start..=end].join("\n")),
        declaration_file: Some(call.display(path)),
        declaration_line: Some(name_line as u32 + 1),
        language: config.map(|c| c.name),
    })
}

/// Doc comments, comments and annotations / attributes / decorators belong to the declaration below.
fn leads_declaration(line: &str, line_comment: Option<&str>) -> bool {
    let t = line.trim_start();
    if t.is_empty() {
        return false;
    }
    ["//", "/*", "*", "#[", "#![", "@"].iter().any(|p| t.starts_with(p))
        || line_comment.is_some_and(|c| !c.is_empty() && t.starts_with(c))
}

pub fn find_references() -> Tool {
    Tool::new(
        "find_references",
        "Find references using the language service and the IDE's project index. Each item gives the \
         range (1-based UTF-16, exclusive end), `lineText` when readable, and, when known, `access` \
         (read, write or readWrite) and `kind` (getter, setter or field). Library items show a URI as filePath.",
        references,
    )
    .param(Param::required("filePath", ParamType::String, "Path relative to the project root"))
    .param(Param::required("line", ParamType::Integer, "1-based line"))
    .param(Param::required("column", ParamType::Integer, "1-based UTF-16 column"))
    .param(Param::optional("includeDeclaration", ParamType::Boolean, "Include declarations (default true)"))
    .param(super::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "References to return at most (default 100)"))
    .param(Param::optional("offset", ParamType::Integer, super::page::OFFSET))
    .param(timeout_param())
}

/// References `find_references` lists by default.
const REFERENCES_LIMIT: usize = 100;

/// A usage, with what the language service says it does.
#[derive(Serialize)]
struct ReferenceItem {
    #[serde(flatten)]
    at: Place,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<ReferenceKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<ReferenceAccess>,
}

async fn references(call: Call) -> IdeResult<Output> {
    let path = call.resolve_readable(&call.str("filePath")?).await?;
    let page = super::page::Page::of(&call, REFERENCES_LIMIT)?;
    let paths = super::search::PathScope::of(&call)?;
    let declarations = call.flag("includeDeclaration", true)?;
    let opened = open_at(&call, path).await?;
    let (asked, at) = (&call, &opened);
    let nothing = |found: &References| found.locations.is_empty();
    let found = ask(&call, opened.doc, "referencesProvider", nothing, |stop| async move {
        let request = super::tool::request_id();
        let work = crate::ops::lsp::lsp_references(
            &asked.host,
            &asked.window,
            request,
            at.doc,
            at.pos,
            declarations,
            true,
            false,
            false,
            crate::ops::Channel::new(|_| {}),
        );
        stoppable(asked, &stop, request, work).await
    })
    .await?;
    drop(opened);
    let incomplete = other_than_indexing(found.incomplete);
    let libraries = [("librariesSkipped", found.libraries_skipped), ("librariesSearched", found.libraries_searched)];
    let (call, mut items, mut out) = call
        .host
        .clone()
        .blocking(move || {
            let in_scope = |l: &Location| paths.is_unset() || paths.matches_path(&l.path.0);
            let items = reference_items(found, in_scope, |p| call.display(p), &call.cancel)?;
            let mut out = serde_json::Map::new();
            Ok((call, page.take(items, &mut out), out))
        })
        .await?;
    fill_snippets(&call, &mut items.iter_mut().map(|i| &mut i.at).collect::<Vec<_>>()).await?;
    out.insert("items".into(), json!(items));
    if let Some(reason) = incomplete {
        out.insert("incomplete".into(), json!(reason));
    }
    for (key, _) in libraries.into_iter().filter(|(_, set)| *set) {
        out.insert(key.into(), true.into());
    }
    Output::json(out)
}

/// The usages in scope, sorted by file and position.
fn reference_items(
    found: References,
    mut in_scope: impl FnMut(&Location) -> bool,
    display: impl Fn(&Path) -> String,
    cancel: &CancellationToken,
) -> IdeResult<Vec<ReferenceItem>> {
    // Not every location is classified: those of configuration files are added afterwards.
    let mut classified: HashMap<Location, ClassifiedReference> =
        found.classified.into_iter().map(|c| (c.location.clone(), c)).collect();
    let mut sorted = BTreeMap::new();
    for location in found.locations {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !in_scope(&location) {
            continue;
        }
        let Range { start, end } = location.range;
        if [start.line, start.col, end.line, end.col].contains(&u32::MAX) {
            return Err(IdeError::invalid("reference position exceeds the 1-based range"));
        }
        let (file, shown) = target(&location.path.0, location.uri.as_ref(), &display);
        sorted.entry((shown, location.range)).or_insert_with(|| (file, classified.remove(&location)));
    }
    Ok(sorted
        .into_iter()
        .map(|((shown, range), (file, known))| {
            let mut at = place((file, shown), range);
            let Some(known) = known else { return ReferenceItem { at, kind: None, access: None } };
            // The only text there is of a library class.
            let col = range.start.col as usize;
            at.line_text = known.text.map(|text| super::search::snippet(&text, col, col));
            ReferenceItem {
                at,
                kind: Some(known.kind).filter(|k| !matches!(k, ReferenceKind::Unknown)),
                access: known.access.filter(|a| !matches!(a, ReferenceAccess::Unknown)),
            }
        })
        .collect())
}

/// Why a final answer ([`ask`]) is incomplete: background work the server reports is no reason.
fn other_than_indexing(incomplete: Option<ReferencesIncomplete>) -> Option<ReferencesIncomplete> {
    incomplete.filter(|reason| *reason != ReferencesIncomplete::Indexing)
}

/// A document a tool opened for the language services and the position it asked about;
/// dropping it closes the document.
#[must_use]
struct Opened {
    project: Arc<crate::Project>,
    doc: DocId,
    pos: Pos,
}

impl Drop for Opened {
    fn drop(&mut self) {
        self.project.documents.close(self.doc);
    }
}

/// Opens `path` at the call's 1-based `line` and `column`.
async fn open_at(call: &Call, path: PathBuf) -> IdeResult<Opened> {
    let line = call.opt_i64("line")?.ok_or_else(|| IdeError::invalid("missing line"))?;
    let column = call.opt_i64("column")?.ok_or_else(|| IdeError::invalid("missing column"))?;
    let project = call.project.clone();
    let (doc, text) = call
        .host
        .blocking(move || {
            let text = project.text_of(&path)?;
            let doc = project.documents.open(&path)?;
            Ok((doc.id, text))
        })
        .await?;
    let mut opened = Opened { project: call.project.clone(), doc, pos: Pos::default() };
    opened.pos = mcp_position(&text, line, column)?;
    Ok(opened)
}

pub fn find_implementations() -> Tool {
    Tool::new(
        "find_implementations",
        "Find implementations of the type or method at a position using Go to Implementation. \
         Each item gives the provider's range (1-based UTF-16, exclusive end) and, when readable, \
         a snippet of the first line.",
        implementations,
    )
    .param(Param::required("filePath", ParamType::String, "Project-relative or absolute file path"))
    .param(Param::required("line", ParamType::Integer, "1-based line"))
    .param(Param::required("column", ParamType::Integer, "1-based UTF-16 column"))
    .param(super::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "Items to return at most (default 100, maximum 1000)"))
    .param(Param::optional("offset", ParamType::Integer, super::page::OFFSET))
    .param(timeout_param())
}

async fn implementations(call: Call) -> IdeResult<Output> {
    let page = super::page::Page::of(&call, 100)?;
    let paths = super::search::PathScope::of(&call)?;
    let path = call.resolve_readable(&call.str("filePath")?).await?;
    let opened = open_at(&call, path).await?;
    let (asked, at) = (&call, &opened);
    let nothing = |found: &Vec<Location>| found.is_empty();
    let found = ask(&call, opened.doc, "implementationProvider", nothing, |stop| async move {
        let request = super::tool::request_id();
        let work = crate::ops::lsp::lsp_goto_implementation(
            &asked.host,
            &asked.window,
            request,
            at.doc,
            at.pos,
            crate::ops::Channel::new(|_| {}),
        );
        stoppable(asked, &stop, request, work).await
    })
    .await?;
    drop(opened);
    let (call, mut items, mut out) = call
        .host
        .clone()
        .blocking(move || {
            let in_scope = |l: &Location| paths.is_unset() || (l.uri.is_none() && paths.matches_path(&l.path.0));
            let places = implementation_items(found, in_scope, |p| call.display(p), &call.cancel)?;
            let mut out = serde_json::Map::new();
            Ok((call, page.take(places, &mut out), out))
        })
        .await?;
    fill_snippets(&call, &mut items.iter_mut().collect::<Vec<_>>()).await?;
    out.insert("items".into(), json!(items));
    Output::json(out)
}

/// Fills `lineText` of `items`, which are sorted by file and position: each file is read once.
async fn fill_snippets(call: &Call, items: &mut [&mut Place]) -> IdeResult<()> {
    // A provider may return a location outside the roots the client can read.
    for group in items.chunk_by_mut(|a, b| a.file == b.file) {
        if call.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Some(file) = group[0].file.as_deref().and_then(Path::to_str) else { continue };
        let Ok(path) = call.resolve_readable(file).await else { continue };
        let project = call.project.clone();
        let cancel = call.cancel.clone();
        let positions: Vec<_> = group.iter().map(|p| (p.start_line - 1, p.start_column - 1)).collect();
        let snippets = call
            .host
            .blocking(move || {
                let Ok(text) = project.text_of(&path) else { return Ok(Vec::new()) };
                let mut lines = text.split('\n').enumerate().peekable();
                let mut snippets = Vec::with_capacity(positions.len());
                for (row, col) in positions {
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    while lines.next_if(|(n, _)| *n < row as usize).is_some() {}
                    let Some((_, line)) = lines.peek() else { break };
                    // Even a range spanning an entire line only needs context around its start.
                    snippets.push(super::search::snippet(line.trim_end_matches('\r'), col as usize, col as usize));
                }
                Ok(snippets)
            })
            .await?;
        for (place, snippet) in group.iter_mut().zip(snippets) {
            place.line_text = Some(snippet);
        }
    }
    Ok(())
}

fn implementation_items(
    locations: impl IntoIterator<Item = Location>,
    mut in_scope: impl FnMut(&Location) -> bool,
    display: impl Fn(&Path) -> String,
    cancel: &CancellationToken,
) -> IdeResult<Vec<Place>> {
    let mut sorted = BTreeMap::new();
    for location in locations {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !in_scope(&location) {
            continue;
        }
        let Range { start, end } = location.range;
        if [start.line, start.col, end.line, end.col].contains(&u32::MAX) {
            return Err(IdeError::invalid("implementation position exceeds the 1-based range"));
        }
        let (file, shown) = target(&location.path.0, location.uri.as_ref(), &display);
        sorted.insert((shown, location.range), file);
    }
    Ok(sorted.into_iter().map(|((shown, r), file)| place((file, shown), r)).collect())
}

pub fn get_type_hierarchy() -> Tool {
    Tool::new(
        "get_type_hierarchy",
        "List direct subtypes or supertypes of the type at the position. Each item gives the name's \
         range (1-based UTF-16, exclusive end). For another level, call again with a readable item's \
         filePath, startLine and startColumn. Virtual URIs cannot be expanded. Results depend on \
         language server support.",
        type_hierarchy,
    )
    .param(Param::required("filePath", ParamType::String, "Project-relative or absolute file path"))
    .param(Param::required("line", ParamType::Integer, "1-based line"))
    .param(Param::required("column", ParamType::Integer, "1-based UTF-16 column"))
    .param(Param::optional("direction", ParamType::String, "subtypes (default) or supertypes"))
    .param(super::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "Items to return at most (default 100, maximum 1000)"))
    .param(Param::optional("offset", ParamType::Integer, super::page::OFFSET))
    .param(timeout_param())
}

#[derive(Serialize, Debug)]
struct TypeItem {
    name: String,
    kind: SymbolKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(flatten)]
    at: Place,
}

async fn type_hierarchy(call: Call) -> IdeResult<Output> {
    let direction = match call.opt_str("direction")?.as_deref() {
        None | Some("subtypes") => HierarchyDirection::Outgoing,
        Some("supertypes") => HierarchyDirection::Incoming,
        Some(_) => return Err(IdeError::invalid("direction must be subtypes or supertypes")),
    };
    let page = super::page::Page::of(&call, 100)?;
    let paths = super::search::PathScope::of(&call)?;
    let path = call.resolve_readable(&call.str("filePath")?).await?;
    let opened = open_at(&call, path).await?;
    let (asked, at) = (&call, &opened);
    let nothing = |found: &Vec<HierarchyItem>| found.is_empty();
    let found = ask(&call, opened.doc, "typeHierarchyProvider", nothing, |stop| async move {
        let request = super::tool::request_id();
        let work = crate::ops::lsp::lsp_type_hierarchy(&asked.host, &asked.window, request, at.doc, at.pos, direction);
        stoppable(asked, &stop, request, work).await
    })
    .await?;
    drop(opened);
    call.host
        .clone()
        .blocking(move || {
            let in_scope = |i: &HierarchyItem| paths.is_unset() || (i.uri.is_none() && paths.matches_path(&i.path.0));
            let items = type_items(found, in_scope, |p| call.display(p), &call.cancel)?;
            let mut out = serde_json::Map::new();
            let items = page.take(items, &mut out);
            out.insert("items".into(), json!(items));
            Output::json(out)
        })
        .await
}

fn type_items(
    items: impl IntoIterator<Item = HierarchyItem>,
    mut in_scope: impl FnMut(&HierarchyItem) -> bool,
    display: impl Fn(&Path) -> String,
    cancel: &CancellationToken,
) -> IdeResult<Vec<TypeItem>> {
    let mut sorted = BTreeMap::new();
    for item in items {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !in_scope(&item) {
            continue;
        }
        let Range { start, end } = item.selection_range;
        if [start.line, start.col, end.line, end.col].contains(&u32::MAX) {
            return Err(IdeError::invalid("type position exceeds the 1-based range"));
        }
        let (file, shown) = target(&item.path.0, item.uri.as_ref(), &display);
        sorted.entry((shown, item.selection_range, item.name)).or_insert((file, item.kind, item.detail));
    }
    Ok(sorted
        .into_iter()
        .map(|((shown, range, name), (file, kind, detail))| TypeItem {
            name,
            kind,
            detail,
            at: place((file, shown), range),
        })
        .collect())
}

pub fn get_call_hierarchy() -> Tool {
    Tool::new(
        "get_call_hierarchy",
        "Callers (incoming) or callees (outgoing) of the function or method at the position, from \
         the language server's call hierarchy. A position inside a function body means that function. \
         One level per call: to go deeper, call again with an item's filePath, startLine and startColumn \
         (items in libraries show a URI as filePath and cannot be expanded). \
         Positions are 1-based UTF-16. `root` is the symbol the hierarchy is for; each item's callSites \
         are where the call happens.",
        call_hierarchy,
    )
    .param(Param::required("filePath", ParamType::String, "Path relative to the project root"))
    .param(Param::required("line", ParamType::Integer, "1-based line"))
    .param(Param::required("column", ParamType::Integer, "1-based UTF-16 column"))
    .param(Param::optional("direction", ParamType::String, "incoming (callers, default) or outgoing (callees)"))
    .param(super::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "Items to return at most (default 100)"))
    .param(Param::optional("offset", ParamType::Integer, super::page::OFFSET))
    .param(timeout_param())
}

/// Items `get_call_hierarchy` lists by default.
const CALLS_LIMIT: usize = 100;
/// Call sites shown per item; `callSiteCount` gives the total when there are more.
const MAX_CALL_SITES: usize = 20;

async fn call_hierarchy(call: Call) -> IdeResult<Output> {
    let direction = match call.opt_str("direction")?.as_deref() {
        None | Some("incoming") => HierarchyDirection::Incoming,
        Some("outgoing") => HierarchyDirection::Outgoing,
        Some(_) => return Err(IdeError::invalid("direction must be incoming or outgoing")),
    };
    let page = super::page::Page::of(&call, CALLS_LIMIT)?;
    let paths = super::search::PathScope::of(&call)?;
    let path = call.resolve_readable(&call.str("filePath")?).await?;
    let opened = open_at(&call, path).await?;
    let asked = &call;
    let doc = opened.doc;
    // Shared by both questions: the call ends in time also when it asks for the enclosing function.
    let patience = &Patience::of(&call)?;
    let hierarchy_at = |pos| {
        let nothing = |found: &CallHierarchy| found.items.is_empty();
        ask_within(patience, asked, doc, "callHierarchyProvider", nothing, move |stop| async move {
            let request = super::tool::request_id();
            let work = crate::ops::lsp::lsp_call_hierarchy(&asked.host, &asked.window, request, doc, pos, direction);
            stoppable(asked, &stop, request, work).await
        })
    };
    let mut found = match hierarchy_at(opened.pos).await {
        // IDEA: inside a function body the hierarchy is the enclosing function's.
        Err(e) if e.kind == ErrorKind::NotFound => {
            let outline = tokio::select! {
                outline = patience.within(crate::ops::doc::doc_outline(&call.host, &call.window, opened.doc)) => outline??,
                _ = call.cancel.cancelled() => return Err(IdeError::cancelled()),
            };
            let at = enclosing_callable(&outline, opened.pos).map(|f| f.selection_range.start);
            let Some(at) = at.filter(|at| *at != opened.pos) else {
                let Pos { line, col } = opened.pos;
                return Err(IdeError::not_found(format!("no function or method at {}:{}", line + 1, col + 1)));
            };
            hierarchy_at(at).await?
        }
        result => result?,
    };
    if !paths.is_unset() {
        found.items.retain(|i| i.uri.is_none() && paths.matches_path(&i.path.0));
    }
    let incomplete = other_than_indexing(found.incomplete);
    let (mut root, items) = call_items(found, |p| call.display(p));
    let mut out = serde_json::Map::new();
    let mut items = page.take(items, &mut out);
    // One file in memory at a time, as `search::fill_lines` reads them.
    let mut places: Vec<&mut Place> = root
        .iter_mut()
        .chain(&mut items)
        .flat_map(|i| std::iter::once(&mut i.at).chain(&mut i.call_sites))
        .filter(|place| place.file.is_some())
        .collect();
    places.sort_by(|a, b| a.file.cmp(&b.file));
    for in_file in places.chunk_by_mut(|a, b| a.file == b.file) {
        if call.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Some(path) = in_file[0].file.clone() else { continue };
        if let Ok(text) = crate::ops::fs::fs_read_text(&call.host, call.window(), path).await {
            fill_line_texts(in_file, &text);
        }
    }
    Output::json(CallHierarchyOutput { root, items, page: out, incomplete })
}

#[derive(Serialize)]
struct CallHierarchyOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    root: Option<CallItem>,
    items: Vec<CallItem>,
    /// `total`, and `more` and `nextOffset` when items follow.
    #[serde(flatten)]
    page: serde_json::Map<String, serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    incomplete: Option<ReferencesIncomplete>,
}

/// A function or method in the call hierarchy, at its name.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CallItem {
    name: String,
    kind: SymbolKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(flatten)]
    at: Place,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    call_sites: Vec<Place>,
    #[serde(skip_serializing_if = "Option::is_none")]
    call_site_count: Option<usize>,
}

/// A range as the tools show it: 1-based UTF-16, with the text of its first line.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Place {
    file_path: String,
    start_line: u32,
    start_column: u32,
    end_line: u32,
    end_column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    line_text: Option<String>,
    /// The file `line_text` is read from; none in a library.
    #[serde(skip)]
    file: Option<PathBuf>,
}

fn target(path: &Path, uri: Option<&String>, display: impl Fn(&Path) -> String) -> (Option<PathBuf>, String) {
    match uri {
        Some(uri) => (None, uri.clone()),
        None => (Some(path.to_path_buf()), display(path)),
    }
}

fn place((file, file_path): (Option<PathBuf>, String), r: Range) -> Place {
    Place {
        file_path,
        start_line: r.start.line + 1,
        start_column: r.start.col + 1,
        end_line: r.end.line + 1,
        end_column: r.end.col + 1,
        line_text: None,
        file,
    }
}

/// The root and the items of `h`, sorted by file and position, with call sites in source
/// order, at most [`MAX_CALL_SITES`] per item. Library items show their URI.
fn call_items(h: CallHierarchy, display: impl Fn(&Path) -> String) -> (Option<CallItem>, Vec<CallItem>) {
    let CallHierarchy { root, items, .. } = h;
    let convert = |i: HierarchyItem| {
        let at = target(&i.path.0, i.uri.as_ref(), &display);
        let sites_in = match &i.from_path {
            Some(p) => {
                let shown = p.0.to_string_lossy();
                target(&p.0, ide_core::is_virtual_uri(&shown).then(|| shown.into_owned()).as_ref(), &display)
            }
            None => at.clone(),
        };
        let mut sites = i.from_ranges;
        sites.sort();
        sites.dedup();
        let count = sites.len();
        CallItem {
            call_sites: sites.into_iter().take(MAX_CALL_SITES).map(|r| place(sites_in.clone(), r)).collect(),
            call_site_count: (count > MAX_CALL_SITES).then_some(count),
            at: place(at, i.selection_range),
            name: i.name,
            kind: i.kind,
            detail: i.detail,
        }
    };
    let mut items: Vec<CallItem> = items.into_iter().map(&convert).collect();
    items.sort_by(|a, b| {
        (&a.at.file_path, a.at.start_line, a.at.start_column).cmp(&(
            &b.at.file_path,
            b.at.start_line,
            b.at.start_column,
        ))
    });
    (root.map(convert), items)
}

/// Fills `lineText` of `places`, which are all in the file whose text is `text`.
fn fill_line_texts(places: &mut [&mut Place], text: &str) {
    let lines: Vec<&str> = text.split('\n').collect();
    for place in places {
        let Some(line) = lines.get(place.start_line as usize - 1) else { continue };
        let line = line.strip_suffix('\r').unwrap_or(line);
        let start = place.start_column as usize - 1;
        let end = if place.end_line == place.start_line { place.end_column as usize - 1 } else { start };
        place.line_text = Some(super::search::snippet(line, start, end));
    }
}

/// The innermost function, method or constructor of `outline` whose extent holds `pos`,
/// as the IDE's Call Hierarchy finds it.
fn enclosing_callable(outline: &[OutlineItem], pos: Pos) -> Option<&OutlineItem> {
    let item = outline.iter().find(|i| i.range.start <= pos && pos <= i.range.end)?;
    enclosing_callable(&item.children, pos).or_else(|| {
        matches!(item.kind, SymbolKind::Function | SymbolKind::Method | SymbolKind::Constructor).then_some(item)
    })
}

fn mcp_position(text: &str, line: i64, column: i64) -> IdeResult<Pos> {
    if line < 1 || line > u32::MAX as i64 || column < 1 || column > u32::MAX as i64 {
        return Err(IdeError::invalid("line and column must be positive 1-based positions"));
    }
    let row = text.split('\n').nth((line - 1) as usize).ok_or_else(|| IdeError::invalid("line is out of bounds"))?;
    if column as usize > row.encode_utf16().count() + 1 {
        return Err(IdeError::invalid("column is out of bounds"));
    }
    Ok(Pos::new((line - 1) as u32, (column - 1) as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(line: u32, col: u32, end_line: u32, end_col: u32) -> Range {
        Range::new(Pos::new(line, col), Pos::new(end_line, end_col))
    }

    fn item(name: &str, path: &str, line: u32, from_ranges: Vec<Range>) -> HierarchyItem {
        HierarchyItem {
            name: name.into(),
            kind: SymbolKind::Function,
            detail: Some(format!("fn {name}()")),
            path: PathBuf::from(path).into(),
            uri: None,
            range: range(line, 0, line + 2, 1),
            selection_range: range(line, 3, line, 3 + name.len() as u32),
            from_ranges,
            from_path: None,
        }
    }

    fn shown(path: &Path) -> String {
        path.strip_prefix("/p").unwrap_or(path).to_string_lossy().into_owned()
    }

    #[test]
    fn type_hierarchy_checks_cancellation_before_filtering_each_item() {
        let cancel = CancellationToken::new();
        let mut visited = 0;
        let items = (0..3).map(|line| item("Rate", "/p/rates.rs", line, vec![]));
        let result = type_items(
            items,
            |_| {
                visited += 1;
                cancel.cancel();
                false
            },
            shown,
            &cancel,
        );
        assert_eq!(visited, 1);
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[test]
    fn type_hierarchy_rejects_unrepresentable_name_positions() {
        let max = u32::MAX;
        for selection_range in [range(max, 0, 0, 0), range(0, max, 0, 0), range(0, 0, max, 0), range(0, 0, 0, max)] {
            let mut ty = item("Rate", "/p/rates.rs", 0, vec![]);
            ty.selection_range = selection_range;
            let result = type_items([ty], |_| true, shown, &CancellationToken::new());
            assert_eq!(result.unwrap_err().message, "type position exceeds the 1-based range");
        }
    }

    #[test]
    fn references_carry_their_classification_without_what_is_unknown() {
        let at = |line| Location::file("/p/App.java".into(), range(line, 4, line, 9));
        let uri = "jdt://contents/lib.jar/Lib.class";
        let library = Location { path: PathBuf::from(uri).into(), uri: Some(uri.into()), range: range(2, 4, 2, 9) };
        let classified = |location, kind, access, text: Option<&str>| ClassifiedReference {
            location,
            kind,
            access: Some(access),
            text: text.map(Into::into),
        };
        let found = References {
            locations: vec![at(7), at(1), library.clone()],
            classified: vec![
                classified(library, ReferenceKind::Unknown, ReferenceAccess::Unknown, Some("    count();")),
                classified(at(1), ReferenceKind::Field, ReferenceAccess::ReadWrite, None),
            ],
            ..Default::default()
        };
        let items = reference_items(found, |_| true, shown, &CancellationToken::new()).unwrap();
        assert_eq!(
            serde_json::to_value(items).unwrap(),
            json!([
                {"filePath":"App.java","startLine":2,"startColumn":5,"endLine":2,"endColumn":10,
                    "kind":"field","access":"readWrite"},
                {"filePath":"App.java","startLine":8,"startColumn":5,"endLine":8,"endColumn":10},
                {"filePath":uri,"startLine":3,"startColumn":5,"endLine":3,"endColumn":10,"lineText":"    count();"},
            ])
        );
    }

    #[test]
    fn implementations_stop_filtering_when_cancelled_even_if_nothing_matches() {
        let cancel = CancellationToken::new();
        let locations = (0..3).map(|line| Location::file("/p/lib.rs".into(), Range::point(Pos::new(line, 0))));
        let mut visited = 0;
        let in_scope = |_: &Location| {
            visited += 1;
            cancel.cancel();
            false
        };
        let result = implementation_items(locations, in_scope, shown, &cancel);
        assert_eq!(visited, 1);
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[test]
    fn implementations_compare_entire_ranges_and_reject_unrepresentable_positions() {
        let items = |ranges: Vec<Range>| {
            let locations = ranges.into_iter().map(|r| Location::file("/p/lib.rs".into(), r));
            implementation_items(locations, |_| true, shown, &CancellationToken::new())
        };
        let short = range(0, 1, 0, 2);
        let long = range(0, 1, 0, 3);
        let places = items(vec![long, short, long]).unwrap();
        assert_eq!(places.iter().map(|p| p.end_column).collect::<Vec<_>>(), [3, 4]);
        let max = u32::MAX;
        assert_eq!(items(vec![range(0, 0, 0, max - 1)]).unwrap()[0].end_column, max);
        for bad in [range(max, 0, max, 0), range(0, max, 1, 0), range(0, 0, max, 0), range(0, 0, 0, max)] {
            assert_eq!(items(vec![bad]).unwrap_err().kind, ErrorKind::InvalidInput);
        }
    }

    fn hierarchy(root: HierarchyItem, items: Vec<HierarchyItem>) -> CallHierarchy {
        CallHierarchy { root: Some(root), items, incomplete: None }
    }

    #[test]
    fn incoming_call_sites_are_in_the_callers_file_one_based() {
        let h = hierarchy(
            item("price", "/p/src/lib.rs", 10, Vec::new()),
            vec![item("main", "/p/src/main.rs", 2, vec![range(4, 8, 4, 13)])],
        );
        let (root, items) = call_items(h, shown);
        let root = serde_json::to_value(root.unwrap()).unwrap();
        assert_eq!(
            root,
            json!({"name":"price","kind":"function","detail":"fn price()","filePath":"src/lib.rs",
                   "startLine":11,"startColumn":4,"endLine":11,"endColumn":9})
        );
        assert_eq!(
            serde_json::to_value(&items).unwrap(),
            json!([{"name":"main","kind":"function","detail":"fn main()","filePath":"src/main.rs",
                    "startLine":3,"startColumn":4,"endLine":3,"endColumn":8,
                    "callSites":[{"filePath":"src/main.rs","startLine":5,"startColumn":9,"endLine":5,"endColumn":14}]}])
        );
    }

    #[test]
    fn outgoing_call_sites_are_in_the_file_ide_lsp_names() {
        let mut price = item("price", "/p/src/lib.rs", 10, vec![range(4, 8, 4, 13)]);
        price.from_path = Some(PathBuf::from("/p/src/main.rs").into());
        let (_, items) = call_items(hierarchy(item("main", "/p/src/main.rs", 2, Vec::new()), vec![price]), shown);
        assert_eq!(items[0].at.file_path, "src/lib.rs");
        assert_eq!(items[0].call_sites[0].file_path, "src/main.rs");
        assert_eq!(items[0].call_sites[0].file.as_deref(), Some(Path::new("/p/src/main.rs")));
    }

    #[test]
    fn library_items_show_their_uri() {
        let mut library = item("len", "/virtual", 0, vec![range(4, 8, 4, 11)]);
        library.uri = Some("jar:file:///lib.jar!/Str.class".into());
        library.from_path = Some(PathBuf::from("/p/src/main.rs").into());
        let mut called_from_library = item("parse", "/p/src/a.rs", 3, vec![range(1, 0, 1, 4)]);
        called_from_library.from_path = Some(PathBuf::from("jdt://contents/lib.jar/Caller.class").into());
        let h = hierarchy(item("main", "/p/src/main.rs", 2, Vec::new()), vec![library, called_from_library]);
        let (_, items) = call_items(h, shown);
        assert_eq!(items[0].at.file_path, "jar:file:///lib.jar!/Str.class");
        assert_eq!(items[0].at.file, None, "no line text for a library item");
        assert_eq!(items[0].call_sites[0].file_path, "src/main.rs");
        assert_eq!(items[1].call_sites[0].file_path, "jdt://contents/lib.jar/Caller.class");
        assert_eq!(items[1].call_sites[0].file, None);
    }

    #[test]
    fn call_items_are_sorted_by_file_and_line() {
        let h = hierarchy(
            item("price", "/p/src/lib.rs", 10, Vec::new()),
            vec![
                item("c", "/p/src/main.rs", 9, Vec::new()),
                item("b", "/p/src/main.rs", 2, Vec::new()),
                item("a", "/p/src/a.rs", 5, Vec::new()),
            ],
        );
        let (_, items) = call_items(h, shown);
        assert_eq!(items.iter().map(|i| i.name.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
    }

    #[test]
    fn call_sites_are_capped_with_their_count() {
        let sites = (0..MAX_CALL_SITES as u32 + 5).map(|l| range(l, 0, l, 1)).collect();
        let h = hierarchy(item("price", "/p/src/lib.rs", 10, Vec::new()), vec![item("main", "/p/a.rs", 0, sites)]);
        let (_, items) = call_items(h, shown);
        assert_eq!(items[0].call_sites.len(), MAX_CALL_SITES);
        assert_eq!(items[0].call_site_count, Some(MAX_CALL_SITES + 5));
        let one = hierarchy(
            item("price", "/p/src/lib.rs", 10, Vec::new()),
            vec![item("main", "/p/a.rs", 0, vec![range(1, 0, 1, 1)])],
        );
        assert_eq!(call_items(one, shown).1[0].call_site_count, None);
    }

    #[test]
    fn call_sites_are_in_source_order_without_duplicates() {
        let sites = vec![range(5, 0, 5, 1), range(1, 4, 1, 5), range(5, 0, 5, 1), range(1, 2, 1, 3)];
        let h = hierarchy(item("price", "/p/src/lib.rs", 10, Vec::new()), vec![item("main", "/p/a.rs", 0, sites)]);
        let (_, items) = call_items(h, shown);
        let at: Vec<_> = items[0].call_sites.iter().map(|s| (s.start_line, s.start_column)).collect();
        assert_eq!(at, [(2, 3), (2, 5), (6, 1)]);
        assert_eq!(items[0].call_site_count, None);
    }

    #[test]
    fn line_text_is_cut_from_the_line_of_each_place() {
        let h = hierarchy(item("price", "/p/src/lib.rs", 3, vec![range(0, 4, 0, 9), range(1, 0, 3, 1)]), Vec::new());
        let mut root = call_items(h, shown).0.unwrap();
        let mut places: Vec<&mut Place> = std::iter::once(&mut root.at).chain(&mut root.call_sites).collect();
        fill_line_texts(&mut places, "    price();\r\nfn other() {\n\nfn price() {}");
        assert_eq!(root.at.line_text.as_deref(), Some("fn price() {}"));
        assert_eq!(root.call_sites[0].line_text.as_deref(), Some("    price();"));
        assert_eq!(root.call_sites[1].line_text.as_deref(), Some("fn other() {"), "a range over lines");
    }

    #[test]
    fn enclosing_callable_is_the_innermost_function() {
        let outline = |name: &str, kind, range, children| OutlineItem {
            name: name.into(),
            detail: None,
            kind,
            range,
            selection_range: Range::new(range.start, range.start),
            children,
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        };
        let method = outline(
            "total",
            SymbolKind::Method,
            range(2, 4, 8, 5),
            vec![outline("add", SymbolKind::Function, range(3, 8, 5, 9), Vec::new())],
        );
        let items = vec![outline("Cart", SymbolKind::Struct, range(0, 0, 9, 1), vec![method])];
        let name = |pos| enclosing_callable(&items, pos).map(|i| i.name.as_str());
        assert_eq!(name(Pos::new(4, 0)), Some("add"));
        assert_eq!(name(Pos::new(5, 9)), Some("add"), "the end is inside");
        assert_eq!(name(Pos::new(7, 0)), Some("total"));
        assert_eq!(name(Pos::new(0, 3)), None, "a struct is not callable");
        assert_eq!(name(Pos::new(12, 0)), None);
    }
}

//! Tree-sitter structure queries (`ide-syntax`): the fallback editor features
//! use when the language server is unavailable, not ready or failing.
//!
//! All positions are 0-based lines / UTF-16 columns. Document queries run on
//! the blocking pool against the document's cached, incrementally re-parsed
//! tree; an optional `request` id makes them cancellable via `cancel_request`.
//! Languages without a grammar (and documents too large to parse) reject with
//! `unavailable`.
use crate::Host;
use crate::Project;
use ide_command::command;

use super::blocking;
use ide_core::{
    CancellationToken, DocId, IdeError, IdeResult, LanguageId, OutlineItem, Pos, Range, RequestId, SymbolKind,
};
use ide_syntax::{
    ExpressionAt, FileIdentifiers, IdentifierOccurrence, Locals, NodeAt, Snapshot, StructuralRanges, StructureResult,
    StructureService, StructureSupport, SyntaxErrors, SyntaxRewrite,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

/// Runs `f` on the current snapshot of `doc` off the command thread.
async fn on_doc<T: Send + 'static>(
    host: &Host,
    window: &str,
    doc: DocId,
    request: Option<RequestId>,
    f: impl FnOnce(&StructureService, &Snapshot, &CancellationToken) -> StructureResult<T> + Send + 'static,
) -> IdeResult<T> {
    let project: Arc<Project> = host.project(window)?;
    let cancel = request.map_or_else(CancellationToken::new, |id| host.begin_request(id));
    let result = blocking(move || {
        let view = project.documents.text_view(doc)?;
        if view.large {
            return Err(IdeError::unavailable("file is too large for syntax analysis"));
        }
        let s = Snapshot::doc(doc, view.version, &view.language, view.text.as_str());
        Ok(f(&project.structure, &s, &cancel)?)
    })
    .await;
    if let Some(id) = request {
        host.end_request(id);
    }
    result
}

/// What the structure service supports for a language (`tree`: every query,
/// `locals`: scope analysis).
#[command(trust = always)]
pub fn syntax_support(host: &Host, window: &str, language: LanguageId) -> IdeResult<StructureSupport> {
    Ok(host.project(window)?.structure.support(&language))
}

/// The smallest named node covering `range`, with its ancestors (parent first).
#[command(trust = always)]
pub async fn syntax_node_at(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Range,
    request: Option<RequestId>,
) -> IdeResult<Option<NodeAt>> {
    on_doc(host, window, doc, request, move |s, snap, c| s.node_at(snap, range, c)).await
}

/// The expression a selection denotes (exact or minimally enclosing), with its
/// statement, block and caret candidates.
#[command(trust = always)]
pub async fn syntax_expression_at(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Range,
    request: Option<RequestId>,
) -> IdeResult<ExpressionAt> {
    on_doc(host, window, doc, request, move |s, snap, c| s.expression_at(snap, range, c)).await
}

/// `ERROR` / `MISSING` nodes (e.g. a missing `;`) in document order.
#[command(trust = always)]
pub async fn syntax_errors(
    host: &Host,
    window: &str,
    doc: DocId,
    request: Option<RequestId>,
) -> IdeResult<SyntaxErrors> {
    on_doc(host, window, doc, request, |s, snap, c| s.syntax_errors(snap, c)).await
}

/// Scope analysis of the identifier at `pos`: its local definition and
/// references, or why it is not a local.
#[command(trust = always)]
pub async fn syntax_locals(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    request: Option<RequestId>,
) -> IdeResult<Locals> {
    on_doc(host, window, doc, request, move |s, snap, c| s.locals(snap, pos, c)).await
}

/// Identifier tokens spelled `name` in a document, excluding comments and strings.
#[command(trust = always)]
pub async fn syntax_identifiers(
    host: &Host,
    window: &str,
    doc: DocId,
    name: String,
    request: Option<RequestId>,
) -> IdeResult<Vec<IdentifierOccurrence>> {
    on_doc(host, window, doc, request, move |s, snap, c| s.identifiers_named(snap, &name, c)).await
}

/// [`syntax_identifiers`] over files (open buffers win over disk); files
/// without occurrences or without a grammar are left out. Cancellable.
#[command(trust = always)]
pub async fn syntax_identifiers_in_files(
    host: &Host,
    window: &str,
    paths: Vec<PathBuf>,
    name: String,
    request: RequestId,
) -> IdeResult<Vec<FileIdentifiers>> {
    let project = host.project(window)?;
    let languages = project.languages.clone();
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let load = |path: &std::path::Path| {
            if let Some(doc) = project.documents.by_path(path) {
                let snap = project.documents.text_snapshot(doc).ok()?;
                return (!snap.large).then_some((snap.language, Some((doc, snap.version)), snap.text));
            }
            let text = project.text_of(path).ok()?;
            let first_line = text.lines().next();
            Some((languages.detect(path, first_line), None, text))
        };
        Ok(project.structure.identifiers_in_files(&paths, &name, load, &cancel)?)
    })
    .await;
    host.end_request(request);
    result
}

/// A function or method of a file and its whole extent.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct FunctionExtent {
    pub name: String,
    pub range: Range,
}

/// Closed-file functions, cached by language, path, modification time and length. Search
/// result rows ask for the same visible files on every query edit, so a closed file is not
/// re-read and re-parsed each time. Bounded: cleared when full.
const MAX_CACHED_FUNCTION_FILES: usize = 32;

type FunctionFileKey = (LanguageId, PathBuf, SystemTime, u64);

static FUNCTION_FILES: LazyLock<Mutex<HashMap<FunctionFileKey, Vec<FunctionExtent>>>> = LazyLock::new(Default::default);

/// The functions, methods and constructors `path` declares, an enclosing one before those nested in
/// it, from the syntax tree: which function a search result is in. An open buffer wins over disk;
/// a file without a grammar, or too large to parse, has none.
#[command(trust = always)]
pub async fn syntax_functions(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<FunctionExtent>> {
    let project = host.project(window)?;
    let syntax = host.syntax();
    blocking(move || {
        let mut found = Vec::new();
        if let Some(doc) = project.documents.by_path(&path) {
            let view = project.documents.text_view(doc)?;
            if !view.large {
                push_functions(
                    &project.syntax.outline(doc, &view.language, view.version, view.text.as_str()),
                    &mut found,
                );
            }
            return Ok(found);
        }
        let meta = std::fs::metadata(&path)?;
        if meta.len() > project.documents.max_code_insight_bytes() {
            return Ok(found);
        }
        let quick_language = project.languages.detect(&path, None);
        let key = meta.modified().ok().map(|modified| (quick_language, path.clone(), modified, meta.len()));
        if let Some(key) = &key
            && let Some(cached) = FUNCTION_FILES.lock().unwrap_or_else(|e| e.into_inner()).get(key)
        {
            return Ok(cached.clone());
        }
        let text = project.text_of(&path)?;
        let language = project.languages.detect(&path, text.lines().next());
        push_functions(&syntax.outline(&language, &text), &mut found);
        if let Some(key) = key {
            let mut cache = FUNCTION_FILES.lock().unwrap_or_else(|e| e.into_inner());
            if cache.len() >= MAX_CACHED_FUNCTION_FILES && !cache.contains_key(&key) {
                cache.clear();
            }
            cache.insert(key, found.clone());
        }
        Ok(found)
    })
    .await
}

fn push_functions(items: &[OutlineItem], found: &mut Vec<FunctionExtent>) {
    for item in items {
        if matches!(item.kind, SymbolKind::Function | SymbolKind::Method | SymbolKind::Constructor) {
            found.push(FunctionExtent { name: item.name.clone(), range: item.range });
        }
        push_functions(&item.children, found);
    }
}

/// Extend Selection chain plus statement / declaration ranges at `pos`
/// (Move Statement, Complete Statement for languages without a Lezer grammar).
#[command(trust = always)]
pub async fn syntax_structural_ranges(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    request: Option<RequestId>,
) -> IdeResult<StructuralRanges> {
    on_doc(host, window, doc, request, move |s, snap, c| s.structural_ranges(snap, pos, c)).await
}

/// The code at `pos` written the other way (Ruby's `if !a` as `unless a`, `{ }` as `do end`), or
/// nothing.
#[command(trust = always)]
pub async fn syntax_rewrite_at(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    request: Option<RequestId>,
) -> IdeResult<Option<SyntaxRewrite>> {
    on_doc(host, window, doc, request, move |s, snap, c| s.rewrite_at(snap, pos, c)).await
}

ide_command::domain!(
    syntax:
    syntax_errors,
    syntax_expression_at,
    syntax_functions,
    syntax_identifiers,
    syntax_identifiers_in_files,
    syntax_locals,
    syntax_node_at,
    syntax_rewrite_at,
    syntax_structural_ranges,
    syntax_support,
);

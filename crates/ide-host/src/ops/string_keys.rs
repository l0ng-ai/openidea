//! Properties a JavaScript / TypeScript string may name when the language server connects it to
//! none (`['key1']` and `{ key1: 1 }` elsewhere), found by their name in the project's code.

use crate::Project;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, LanguageId, Location, SymbolKind};
use ide_language::{PropertyKey, Syntax};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// Files read at most, and declarations returned at most.
const MAX_FILES: usize = 500;
const MAX_TARGETS: usize = 200;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StringKeyTarget {
    pub kind: SymbolKind,
    /// The variable, property, type or function the declaration is in.
    pub container: Option<String>,
    pub location: Location,
}

/// The property name a string holds and the declarations of that name.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StringKeys {
    pub name: String,
    pub targets: Vec<StringKeyTarget>,
    /// There may be more declarations: too many were found, or a file with the name was not read.
    pub limit_hit: bool,
}

/// Declarations of `name` in `from` (whose current text is `text`) and in the other JavaScript
/// and TypeScript files of the roots it may navigate into.
pub(super) fn string_keys(
    project: &Project,
    syntax: &Syntax,
    (from, language, text): (&Path, &LanguageId, &str),
    name: String,
    cancel: &CancellationToken,
) -> IdeResult<StringKeys> {
    let mut files: Vec<PathBuf> = Vec::new();
    let mut limit_hit = false;
    for root in crate::project::navigation_roots(project, from) {
        let query = ide_lsp::CandidateQuery {
            word: name.clone(),
            root,
            languages: Syntax::PROPERTY_KEY_LANGUAGES.map(LanguageId::new).to_vec(),
            limit: MAX_FILES,
            skip: Vec::new(),
        };
        let found = project.reference_candidates(&query, cancel);
        limit_hit |= found.limit_hit;
        files.extend(found.files);
    }
    files.retain(|f| f != from);
    files.sort();
    files.dedup();
    let own = syntax.property_keys(language, text, &name);
    let unread = AtomicBool::new(false);
    let others: Vec<(PathBuf, Vec<PropertyKey>)> = files
        .into_par_iter()
        .filter(|_| !cancel.is_cancelled())
        .filter_map(|path| {
            let Some(text) = text_of(project, &path) else {
                unread.store(true, Ordering::Relaxed);
                return None;
            };
            let keys = syntax.property_keys(&project.languages.detect(&path, None), &text, &name);
            (!keys.is_empty()).then_some((path, keys))
        })
        .collect();
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut targets: Vec<StringKeyTarget> = std::iter::once((from.to_path_buf(), own))
        .chain(others)
        .flat_map(|(path, keys)| {
            keys.into_iter().map(move |key| StringKeyTarget {
                kind: key.kind,
                container: key.container,
                location: Location { path: IpcPath::from(path.clone()), range: key.range, uri: None },
            })
        })
        .collect();
    limit_hit |= unread.into_inner() || targets.len() > MAX_TARGETS;
    targets.truncate(MAX_TARGETS);
    Ok(StringKeys { name, targets, limit_hit })
}

/// The open document's text, or the file's.
fn text_of(project: &Project, path: &Path) -> Option<String> {
    if let Some(text) = project.documents.text_of(path) {
        return Some(text);
    }
    let len = std::fs::metadata(path).ok().filter(|m| m.is_file())?.len();
    if len > project.documents.max_code_insight_bytes() {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    Some(ide_text::normalize_line_endings(text).into_owned())
}

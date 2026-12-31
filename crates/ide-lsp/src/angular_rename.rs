//! Renames in component templates that the Angular server leaves out.
//!
//! It renames nothing in projects without `strictTemplates`, though it still finds references
//! there, except inside `@if` and the other blocks. So where it refuses, the templates are renamed
//! at the references it finds, and the rename is reported as incomplete when the template of a
//! component it changes still names the symbol.

use crate::angular::{self, Template};
use crate::text::DocText;
use crate::{DEFAULT_TIMEOUT, DocSnap, LONG_TIMEOUT, LspManager, Target, convert};
use ide_core::{CancellationToken, FileEdit, IdeError, IdeResult, Location, Pos, Range, TextEdit, WorkspaceEdit};
use lsp_types as lsp;
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Who renames the templates of a rename asked for in a TypeScript file.
pub(crate) enum Templates<'t> {
    /// Nobody has to, or the Angular server does with its own edit.
    Covered,
    /// The Angular server can't rename the symbol.
    Refused(&'t Target),
    /// It didn't answer: the templates may still name the symbol.
    Unchecked,
}

/// Whether the Angular server is asked along with others about TypeScript code at `pos`.
pub(crate) fn beside_typescript(snap: &DocSnap, targets: &[Target], pos: Pos) -> bool {
    targets.len() > 1
        && targets.iter().any(|t| t.server.name == angular::SERVER)
        && snap.language.as_str() == "typescript"
        && !angular::serves_position("typescript", snap.text.as_str(), snap.text.byte_offset(pos))
}

impl LspManager {
    pub(crate) fn open_texts(&self) -> Texts {
        let docs = self.docs.lock();
        let open =
            docs.values().map(|d| (d.canonical.clone(), (d.text.clone(), self.editor_version(&d.path, d.version))));
        Texts { open: open.collect(), used: Default::default() }
    }

    /// Whether a file that `edit` changes or `texts` was read for has other text in the editor now.
    pub(crate) fn changed_since(&self, texts: &Texts, edit: &WorkspaceEdit) -> bool {
        let now = self.open_texts();
        let edited = edit.files.iter().filter_map(|f| match f {
            FileEdit::Edit { path, .. } => ide_core::canonicalize(path).ok(),
            _ => None,
        });
        // The version too: a change that was undone may still have been what a server answered about.
        let key = |(text, version): &(Arc<DocText>, i32)| (text.as_str().to_owned(), *version);
        edited
            .chain(texts.used.lock().iter().cloned())
            .any(|p| texts.open.get(&p).map(key) != now.open.get(&p).map(key))
    }

    /// Whether a template may name the symbol at `pos`; so unless the TypeScript server says it can't.
    pub(crate) async fn may_be_in_templates(
        &self,
        snap: &DocSnap,
        targets: &[Target],
        pos: Pos,
        cancel: &CancellationToken,
    ) -> bool {
        let Some(t) = targets.iter().find(|t| t.server.name != angular::SERVER && t.caps().has("hoverProvider")) else {
            return true;
        };
        let info: IdeResult<Option<lsp::Hover>> =
            self.call(t, "textDocument/hover", snap.pos_params(t, pos), Some(cancel), DEFAULT_TIMEOUT).await;
        let info = info.ok().flatten().and_then(|h| convert::hover(&self.conv(t.enc()), &snap.path, h));
        // Inside the constructor, a parameter that is also a member is only called a parameter.
        !info.is_some_and(|h| angular::only_in_code(&h.contents.value))
            || name_at(snap, pos).is_some_and(|name| angular::is_parameter_property(snap.text.as_str(), name))
    }

    /// Adds to `edit` the template usages of the symbol at `pos` that the Angular server `t` finds.
    /// `false`: a template of the components in `edit` may still name it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn rename_in_templates(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        new_name: &str,
        edit: &mut WorkspaceEdit,
        texts: Arc<Texts>,
        cancel: &CancellationToken,
    ) -> IdeResult<bool> {
        let Some(name) = name_at(snap, pos).map(str::to_owned) else { return Ok(false) };
        let mut params = snap.pos_params(t, pos);
        params["context"] = json!({ "includeDeclaration": false });
        let found: IdeResult<Option<Vec<lsp::Location>>> =
            self.call(t, "textDocument/references", params, Some(cancel), LONG_TIMEOUT).await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let answered = found.is_ok();
        let conv = self.conv(t.enc());
        let usages: Vec<Location> =
            found.ok().flatten().unwrap_or_default().iter().filter_map(|l| conv.location(l)).collect();
        let (new_name, mut merged) = (new_name.to_owned(), std::mem::take(edit));
        let scan = tokio::task::spawn_blocking(move || {
            let complete = edit_templates(&texts, usages, &name, &new_name, &mut merged);
            (merged, complete)
        });
        let (merged, complete) = tokio::select! {
            _ = cancel.cancelled() => return Err(IdeError::cancelled()),
            r = scan => r.map_err(|e| IdeError::internal(e.to_string()))?,
        };
        *edit = merged;
        Ok(answered && complete)
    }
}

/// The identifier at `pos`.
fn name_at(snap: &DocSnap, pos: Pos) -> Option<&str> {
    let word = snap.text.word_range_at(pos)?;
    snap.text.as_str().get(snap.text.byte_offset(word.start)..snap.text.byte_offset(word.end))
}

/// The text of files: open documents' with the editor's version, all taken at one time, else what is on disk.
pub(crate) struct Texts {
    open: HashMap<PathBuf, (Arc<DocText>, i32)>,
    /// The files read.
    used: parking_lot::Mutex<HashSet<PathBuf>>,
}

impl Texts {
    fn read(&self, path: &Path) -> Option<(Arc<DocText>, Option<i32>)> {
        let key = ide_core::canonicalize(path).ok()?;
        self.used.lock().insert(key.clone());
        if let Some((text, version)) = self.open.get(&key) {
            return Some((text.clone(), Some(*version)));
        }
        Some((Arc::new(DocText::new(&std::fs::read_to_string(path).ok()?)), None))
    }
}

/// Renames `usages` in templates that read `name`; whether the templates of the components
/// `edit` changes don't name it any more.
fn edit_templates(texts: &Texts, usages: Vec<Location>, name: &str, new_name: &str, edit: &mut WorkspaceEdit) -> bool {
    let changed: Vec<PathBuf> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            FileEdit::Edit { path, .. } if is_typescript(path) => Some(path.to_path_buf()),
            _ => None,
        })
        .collect();
    let mut by_file: BTreeMap<PathBuf, Vec<Range>> = BTreeMap::new();
    for usage in usages.into_iter().filter(|l| l.uri.is_none()) {
        by_file.entry(usage.path.to_path_buf()).or_default().push(usage.range);
    }
    let mut complete = true;
    let mut files = Vec::new();
    for (path, ranges) in by_file {
        let typescript = is_typescript(&path);
        if !typescript && !path.extension().is_some_and(|e| e == "html" || e == "svg") {
            continue;
        }
        let Some((text, version)) = texts.read(&path) else {
            complete = false;
            continue;
        };
        let edits: Vec<TextEdit> = ranges
            .into_iter()
            .filter(|r| {
                let (start, end) = (text.byte_offset(r.start), text.byte_offset(r.end));
                text.as_str().get(start..end) == Some(name)
                    && (!typescript || angular::serves_position("typescript", text.as_str(), start))
            })
            .map(|range| TextEdit { range, new_text: new_name.to_owned() })
            .collect();
        if !edits.is_empty() {
            files.push(FileEdit::Edit { path: path.into(), edits, version });
        }
    }
    convert::merge_workspace_edit(edit, WorkspaceEdit { files, ..Default::default() });
    complete && changed.iter().all(|component| templates_renamed(texts, component, name, edit))
}

/// Whether `edit` leaves no `name` in the templates of the components in the file `component`.
fn templates_renamed(texts: &Texts, component: &Path, name: &str, edit: &WorkspaceEdit) -> bool {
    let Some((source, _)) = texts.read(component) else { return false };
    angular::component_templates(source.as_str()).into_iter().all(|template| {
        let (path, text, part) = match template {
            Template::Inline(part) => (component.to_path_buf(), source.clone(), part),
            Template::File(url) => {
                let path = component.with_file_name(url);
                // A template that isn't there names nothing.
                let Some((text, _)) = texts.read(&path) else { return !path.exists() };
                let part = 0..text.as_str().len();
                (path, text, part)
            }
        };
        let names = angular::names_in_template(&text.as_str()[part.clone()], name);
        if names.is_empty() {
            return true;
        }
        let key = ide_core::canonicalize(&path).ok();
        let renamed: Vec<usize> = edit
            .files
            .iter()
            .filter_map(|f| match f {
                FileEdit::Edit { path, edits, .. } if ide_core::canonicalize(path).ok() == key => Some(edits),
                _ => None,
            })
            .flatten()
            .map(|e| text.byte_offset(e.range.start))
            .collect();
        names.iter().all(|at| renamed.contains(&(part.start + at)))
    })
}

fn is_typescript(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "ts" || e == "mts" || e == "cts")
}

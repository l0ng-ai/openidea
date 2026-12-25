//! File move / rename refactoring: reference updates from the language
//! servers, the move itself (one undoable step) and its undo.
use crate::Host;
use ide_command::command;

use ide_core::event::NotifyLevel;
use ide_core::{
    CancellationToken, FileEdit, IdeError, IdeEvent, IdeResult, IpcPath, Range, RequestId, SharedSink, TextEdit,
    WorkspaceEdit,
};
use ide_language::Syntax;
use ide_lsp::types::FileRenameEdits;
use ide_search::{SearchContext, SearchQuery, SearchScope};
use ide_text::{LineEnding, normalize_line_endings};
use ide_workspace::Documents;
use ide_workspace::file_moves::{moved_path, read_text};
use ide_workspace::roots::{PYTHON_FILES, ProjectRoots, RootKind, SourceFolder};
use ide_workspace::{DocumentInfo, FileMove, UndoOutcome};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::fs::CopyProgress;
use super::{Channel, blocking};

fn pairs(moves: &[FileMove]) -> Vec<(PathBuf, PathBuf)> {
    moves.iter().map(|m| (m.from.to_path_buf(), m.to.to_path_buf())).collect()
}

/// Tells the version control backend of each destination about the moves: a checkout
/// (Subversion) records them so history follows the files, Git moves their index entries when
/// both ends are in the same repository (a nested one owns its files, not the enclosing one).
/// `companions` (a Unity asset's `.meta`) reach Git only. With `only`, Git moves just the entries
/// at those paths. Returns where Git's entries went.
pub(crate) fn record_moves(
    project: &crate::Project,
    moves: &[(PathBuf, PathBuf)],
    companions: &[(PathBuf, PathBuf)],
    only: Option<&HashSet<PathBuf>>,
) -> HashSet<PathBuf> {
    let mut moved = HashSet::new();
    let all = moves.iter().map(|m| (m, false)).chain(companions.iter().map(|m| (m, true)));
    for ((from, to), companion) in all {
        let source = project.with_backend_of(from, |r| Ok(r.root().to_path_buf())).ok();
        let Ok(recorded) = project.with_backend_of(to, |r| {
            Ok(match r.as_git() {
                Some(git) if project.is_trusted() && source.as_deref() == Some(r.root()) => {
                    git.move_index_entries(from, to, only)
                }
                Some(_) => Ok(Vec::new()),
                None if companion => Ok(Vec::new()),
                None => r.file_moved(from, to).map(|()| Vec::new()),
            })
        }) else {
            continue;
        };
        match recorded {
            Ok(paths) => moved.extend(paths),
            Err(e) => {
                tracing::warn!("vcs file_moved {} → {}: {e}", from.display(), to.display());
                project.sink.emit(ide_core::IdeEvent::Notify {
                    level: ide_core::event::NotifyLevel::Error,
                    title: "Could not update version control for the moved files".into(),
                    body: Some(e.message),
                });
            }
        }
    }
    moved
}

/// The files that go along with `moves` (a Unity asset's `.meta`), read before the move.
pub(crate) fn companions(moves: &[FileMove]) -> Vec<(PathBuf, PathBuf)> {
    let expanded = ide_workspace::file_ops::expand_moves(moves).unwrap_or_default();
    let primary = pairs(moves);
    pairs(&expanded).into_iter().filter(|m| !primary.iter().any(|o| o.0 == m.0)).collect()
}

/// `workspace/willRenameFiles` on every interested server (before the move), plus the
/// Python import updates the IDE makes itself. Cancellable.
#[command(trust = always)]
pub async fn refactor_file_move_edits(
    host: &Host,
    window: &str,
    request: RequestId,
    moves: Vec<FileMove>,
) -> IdeResult<FileRenameEdits> {
    let project = host.project(window)?;
    let token = host.begin_request(request);
    let syntax = host.syntax();
    let result = async {
        let mut result = project.lsp.will_rename_files(&pairs(&moves), token.clone()).await?;
        blocking(move || {
            // basedpyright has no `workspace/willRenameFiles`; a Python server that answered wins.
            if !result.edit.files.iter().any(|f| matches!(f, FileEdit::Edit { path, .. } if is_python(path))) {
                let python = python_import_edits(
                    &project.root,
                    &project.roots(),
                    &project.exclude_globs(),
                    &project.documents,
                    &syntax,
                    &moves,
                    &|| token.is_cancelled(),
                );
                result.edit.files.extend(python.files);
            }
            if token.is_cancelled() {
                return Err(ide_core::IdeError::cancelled());
            }
            project.documents.prepare_workspace_edit(&mut result.edit)?;
            Ok(result)
        })
        .await
    }
    .await;
    host.end_request(request);
    result
}

pub(crate) fn is_python(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "py" || e == "pyi")
}

/// The folders Python imports modules from: source and test roots of Python projects (or marked
/// by the user), else the project root. Other languages' roots (`frontend/src`) don't count.
fn python_root<'a>(roots: &'a ProjectRoots, rel: &str) -> &'a str {
    let python = |r: &&SourceFolder| {
        matches!(r.kind, RootKind::Source | RootKind::Test)
            && r.detected_from.as_deref().is_none_or(|f| PYTHON_FILES.iter().any(|p| f.rsplit('/').next() == Some(*p)))
    };
    let inside = |r: &&SourceFolder| r.path.is_empty() || rel == r.path || rel.starts_with(&format!("{}/", r.path));
    roots.roots.iter().filter(python).filter(inside).max_by_key(|r| r.path.len()).map_or("", |r| r.path.as_str())
}

fn rel_path(root: &Path, path: &Path) -> Option<String> {
    Some(path.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/"))
}

/// The dotted name of a Python module file or package folder and the root it is imported from
/// (`src/a/b.py` → `a.b` from `src` in a `src` layout).
pub(crate) fn python_module(root: &Path, roots: &ProjectRoots, path: &Path, is_dir: bool) -> Option<(String, String)> {
    let rel = rel_path(root, path)?;
    let base = python_root(roots, &rel);
    let inner = if base.is_empty() { rel.as_str() } else { rel.strip_prefix(base)?.trim_start_matches('/') };
    let inner = if is_dir { inner } else { inner.strip_suffix(".py").or_else(|| inner.strip_suffix(".pyi"))? };
    let inner = inner.strip_suffix("/__init__").unwrap_or(inner);
    let valid = |s: &str| {
        s.chars().next().is_some_and(|c| !c.is_ascii_digit()) && s.chars().all(|c| c == '_' || c.is_alphanumeric())
    };
    (!inner.is_empty() && inner.split('/').all(valid)).then(|| (inner.replace('/', "."), base.to_owned()))
}

/// The package relative imports in `file` start from.
pub(crate) fn python_package(root: &Path, roots: &ProjectRoots, file: &Path) -> String {
    let Some((module, _)) = python_module(root, roots, file, false) else { return String::new() };
    if file.file_stem().is_some_and(|s| s == "__init__") {
        module
    } else {
        module.rsplit_once('.').map_or(String::new(), |(p, _)| p.to_owned())
    }
}

/// Whether `dir` holds Python modules (a package or namespace package), at any depth.
fn has_python(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| {
        let path = e.path();
        let name = e.file_name();
        let name = name.to_string_lossy();
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            !name.starts_with('.') && !matches!(name.as_ref(), "node_modules" | "__pycache__") && has_python(&path)
        } else {
            is_python(&path)
        }
    })
}

/// Import updates in the project's Python files for `moves` (paths before the move).
fn python_import_edits(
    root: &Path,
    roots: &ProjectRoots,
    excludes: &[String],
    documents: &Documents,
    syntax: &Syntax,
    moves: &[FileMove],
    cancelled: &(dyn Fn() -> bool + Sync),
) -> WorkspaceEdit {
    // (old, new, root the old module is imported from)
    let mut renames: Vec<(String, String, String)> = Vec::new();
    for m in moves {
        let is_dir = m.from.is_dir();
        let module = if is_dir {
            has_python(&m.from)
        } else {
            let stub_only = m.from.extension().is_some_and(|e| e == "pyi")
                && !moves.iter().any(|o| *o.from == m.from.with_extension("py"));
            // A stub may describe a compiled module that stays where it is.
            is_python(&m.from) && !stub_only && m.from.file_stem().is_some_and(|s| s != "__init__")
        };
        if !module {
            continue;
        }
        let (Some((old, base)), Some((new, _))) =
            (python_module(root, roots, &m.from, is_dir), python_module(root, roots, &m.to, is_dir))
        else {
            continue;
        };
        if old != new && !renames.iter().any(|r| r.0 == old) {
            renames.push((old, new, base));
        }
    }
    if renames.is_empty() {
        return WorkspaceEdit::default();
    }
    // `import utils` in `backend/app.py` means `backend/utils.py`, not `backend/tests/utils.py`.
    let shadowed = |base: &str, module: &str| {
        let p = root.join(base).join(module.replace('.', "/"));
        p.with_extension("py").is_file() || p.with_extension("pyi").is_file() || p.is_dir()
    };
    let names: Vec<&str> = renames.iter().map(|(old, ..)| old.rsplit('.').next().unwrap_or(old)).collect();
    let found: Mutex<Vec<(PathBuf, Vec<ide_core::TextEdit>)>> = Mutex::new(Vec::new());
    ide_vfs::walk_files(root, excludes, |path| {
        if cancelled() || !is_python(path) {
            return;
        }
        let moved = moved_path(path, moves);
        if moved == path {
            let Ok(bytes) = std::fs::read(path) else { return };
            let raw = String::from_utf8_lossy(&bytes);
            if !names.iter().any(|n| raw.contains(n)) {
                return;
            }
        }
        // Through the documents layer: unsaved edits, BOM and encodings as the edits will see them.
        let Ok(text) = read_text(documents, path) else { return };
        let Some(rel) = rel_path(root, path) else { return };
        let base = python_root(roots, &rel);
        let visible: Vec<(String, String)> = renames
            .iter()
            .filter(|(old, _, from)| from == base || !shadowed(base, old))
            .map(|(old, new, _)| (old.clone(), new.clone()))
            .collect();
        let edits = syntax.python_import_edits(
            &text,
            &python_package(root, roots, path),
            &python_package(root, roots, &moved),
            &visible,
        );
        if !edits.is_empty() {
            found.lock().push((path.to_path_buf(), edits));
        }
    });
    let mut files = found.into_inner();
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let files = files.into_iter().map(|(path, edits)| FileEdit::Edit { path: path.into(), edits, version: None });
    WorkspaceEdit { files: files.collect(), ..Default::default() }
}

/// Applies `edit` (from [`refactor_file_move_edits`], possibly empty), moves the
/// files and notifies the servers. Returns the id for [`refactor_undo_file_move`].
#[command(trust = always)]
pub async fn refactor_move_files(
    host: &Host,
    window: &str,
    moves: Vec<FileMove>,
    edit: WorkspaceEdit,
    label: String,
) -> IdeResult<u32> {
    let project = host.project(window)?;
    let p = project.clone();
    let moved = moves.clone();
    let primary = pairs(&moves);
    let companions = companions(&moves);
    let id = blocking(move || {
        let apply = |e: &WorkspaceEdit| p.documents.apply_file_move_edits(e);
        p.moves.perform(&p.documents, Some(&p.history), &moved, &edit, &label, &apply)
    })
    .await?;
    let p = project.clone();
    blocking(move || {
        let moved = record_moves(&p, &primary, &companions, None);
        let mut index_moves = p.index_moves.lock();
        index_moves.insert(id, moved);
        index_moves.retain(|id, _| p.moves.can_undo(*id));
        Ok(())
    })
    .await?;
    project.lsp.did_rename_files(&pairs(&moves));
    Ok(id)
}

fn is_java(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "java")
}

/// The Java files `path` is or contains, as [`has_python`] walks them. Links are copied as links.
fn java_files(path: &Path, out: &mut Vec<PathBuf>) {
    let Ok(meta) = path.symlink_metadata() else { return };
    if meta.is_file() && is_java(path) {
        out.push(path.to_path_buf());
    }
    if !meta.is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(path) else { return };
    for e in entries.flatten() {
        let name = e.file_name();
        if !name.to_string_lossy().starts_with('.') && name != "node_modules" {
            java_files(&e.path(), out);
        }
    }
}

/// What a move of the copied Java files would edit in them (packages, imports).
#[derive(Default)]
pub(crate) struct CopyEdits {
    /// The copies the edits are for.
    copies: Vec<FileMove>,
    edit: WorkspaceEdit,
    /// The Java files of `copies` with the text and encoding their copies have.
    originals: HashMap<PathBuf, (String, String)>,
}

/// A copy of more Java files or text keeps their packages: the servers get every one of them.
const MAX_EDITED_COPIES: usize = 200;
const MAX_EDITED_COPY_BYTES: usize = 4 * 1024 * 1024;

/// Asks for the edits of `copies`, before the copy. Empty when no server runs: the copies then
/// stay as the originals are. `buffer`: the open document that is copied instead of its file.
pub(crate) async fn copy_edits(
    project: &Arc<crate::Project>,
    copies: &[FileMove],
    buffer: Option<DocumentInfo>,
) -> IdeResult<CopyEdits> {
    let (p, copies) = (project.clone(), copies.to_vec());
    let (copies, originals) = blocking(move || {
        let mut java = Vec::new();
        let mut files = Vec::new();
        for mut c in copies {
            // Servers know the files without the links on the way to them.
            for path in [&mut c.from, &mut c.to] {
                if let (Some(Ok(dir)), Some(name)) = (path.parent().map(ide_core::canonicalize), path.file_name()) {
                    *path = dir.join(name).into();
                }
            }
            // A file copied beside itself stays in its package. Under another name its type is renamed
            // too, which the servers don't know: references could end up at another type.
            if !c.from.is_dir() && (c.from.parent() == c.to.parent() || c.from.file_name() != c.to.file_name()) {
                continue;
            }
            let before = files.len();
            java_files(&c.from, &mut files);
            if files.len() > before {
                java.push(c);
            }
        }
        if files.is_empty() || !p.lsp.has_java_server(&files) {
            return Ok(Default::default());
        }
        let many = || IdeError::invalid("There are too many Java files to update in one copy.");
        if files.len() > MAX_EDITED_COPIES {
            return Err(many());
        }
        let mut originals = HashMap::new();
        let mut bytes = 0;
        for file in files {
            let original = match &buffer {
                Some(open) => (open.text.clone(), open.encoding.clone()),
                None => {
                    let loaded = p.documents.load_file(&file)?;
                    if loaded.binary || loaded.large || loaded.too_large {
                        return Err(IdeError::invalid(format!("{} is too large or not text", file.display())));
                    }
                    (normalize_line_endings(&loaded.text).into_owned(), loaded.encoding)
                }
            };
            bytes += original.0.len();
            if bytes > MAX_EDITED_COPY_BYTES {
                return Err(many());
            }
            originals.insert(file, original);
        }
        Ok((java, originals))
    })
    .await?;
    if copies.is_empty() {
        return Ok(CopyEdits::default());
    }
    let texts: Vec<_> = originals.iter().map(|(path, (text, _))| (path.clone(), text.clone())).collect();
    let found = project.lsp.java_copy_edits(&pairs(&copies), &texts).await?;
    if !found.errors.is_empty() {
        return Err(IdeError::invalid(found.errors.join("\n")));
    }
    Ok(CopyEdits { copies, edit: found.edit, originals })
}

/// Makes the edits of [`copy_edits`] in the copies, and tells the user when that wasn't possible.
pub(crate) fn update_copies(edits: IdeResult<CopyEdits>, sink: &SharedSink) {
    if let Err(e) = edits.and_then(edit_copies) {
        tracing::warn!("copied Java files keep their package: {e}");
        sink.emit(IdeEvent::Notify {
            level: NotifyLevel::Warning,
            title: "Some references may not have been updated".into(),
            body: Some(format!(
                "The files were copied, but their packages and imports were not changed. {}",
                e.message
            )),
        });
    }
}

/// Makes the edits that fall in the copied files in the copies, and leaves every other byte as it
/// is. When one copy, edited or not, hasn't the text the servers had, all of them stay as they are.
fn edit_copies(CopyEdits { copies, edit, originals }: CopyEdits) -> IdeResult<()> {
    let mut edits: HashMap<PathBuf, Vec<TextEdit>> = HashMap::new();
    for file in edit.files {
        if let FileEdit::Edit { path, edits: found, .. } = file
            && originals.contains_key(&*path)
        {
            edits.entry(path.into_path_buf()).or_default().extend(found);
        }
    }
    if edits.is_empty() {
        return Ok(());
    }
    let mut changed = Vec::new();
    for (path, (text, encoding)) in &originals {
        let Some(copied) = copies.iter().find(|c| path.starts_with(&c.from)) else { continue };
        let copy = moved_path(path, std::slice::from_ref(copied));
        let edits = edits.remove(path).unwrap_or_default();
        let Some((before, after)) = edited(&copy, edits, text, encoding) else {
            return Err(IdeError::invalid(format!(
                "{} is read-only, was changed meanwhile or can't be edited in its encoding",
                path.display()
            )));
        };
        if before != after {
            changed.push((copy, before, after));
        }
    }
    for (i, (copy, _, after)) in changed.iter().enumerate() {
        if let Err(e) = ide_vfs::save_file(copy, after) {
            for (copy, before, _) in &changed[..i] {
                let _ = ide_vfs::save_file(copy, before);
            }
            return Err(e);
        }
    }
    Ok(())
}

/// The bytes of `copy` before and after `edits`. `None` when it doesn't read as `expected`, or when
/// the edits can't be made without touching anything else.
fn edited(copy: &Path, mut edits: Vec<TextEdit>, expected: &str, encoding: &str) -> Option<(Vec<u8>, Vec<u8>)> {
    let before = std::fs::read(copy).ok()?;
    let loaded = ide_vfs::load_text_as(copy, encoding).ok()?;
    if normalize_line_endings(&loaded.text) != expected {
        return None;
    }
    if edits.is_empty() {
        return Some((before.clone(), before));
    }
    let encode = |text: &str| ide_vfs::encode(text, &loaded.encoding, loaded.has_bom).ok();
    edits.sort_by_key(|e| e.range.start);
    if copy.metadata().ok()?.permissions().readonly()
        || encode(&loaded.text)? != before
        || edits.windows(2).any(|e| e[1].range.start < e[0].range.end)
    {
        return None;
    }
    let plain = ide_search::apply_edits(expected, &edits);
    let line_ending = LineEnding::detect(&loaded.text).as_str();
    for e in &mut edits {
        e.new_text = normalize_line_endings(&e.new_text).replace('\n', line_ending);
    }
    let text = ide_search::apply_edits(&loaded.text, &edits);
    // A lone `\r` ends a line for the server but not for `apply_edits`.
    let same = normalize_line_endings(&text) == normalize_line_endings(&plain);
    Some((before, encode(&text).filter(|_| same)?))
}

/// Copies files and folders. Java files among them get the package of their new folder and the
/// imports it takes, as a move would; the originals and every other file stay as they are.
/// Returns why each one could not be copied, in order. Cancelling `request` removes the one being
/// copied and leaves out the rest.
#[command(trust = always)]
pub async fn refactor_copy_files(
    host: &Host,
    window: &str,
    copies: Vec<FileMove>,
    request: RequestId,
    on_progress: Channel<CopyProgress>,
) -> IdeResult<Vec<Option<IdeError>>> {
    let cancel = host.begin_request(request);
    let result = copy_files(host, window, copies, cancel, on_progress).await;
    host.end_request(request);
    result
}

async fn copy_files(
    host: &Host,
    window: &str,
    copies: Vec<FileMove>,
    cancel: CancellationToken,
    on_progress: Channel<CopyProgress>,
) -> IdeResult<Vec<Option<IdeError>>> {
    let project = host.project(window).ok();
    let edit = match &project {
        Some(project) => copy_edits(project, &copies, None).await,
        None => Ok(CopyEdits::default()),
    };
    let sink = host.window_sink(window);
    blocking(move || {
        let failed = super::fs::copy_items(&copies, &cancel, &on_progress);
        let Some(project) = project else { return Ok(failed) };
        // The edits expect all of them in the new place.
        if failed.iter().all(Option::is_none) {
            update_copies(edit, &sink);
        }
        for (copy, _) in copies.iter().zip(&failed).filter(|(_, error)| error.is_none()) {
            super::fs::notify_vcs_of_created_file(&project, &copy.to);
        }
        Ok(failed)
    })
    .await
}

/// Undoes a file move: moves back and reverts the reference updates.
#[command(trust = always)]
pub async fn refactor_undo_file_move(host: &Host, window: &str, id: u32) -> IdeResult<UndoOutcome> {
    let project = host.project(window)?;
    let p = project.clone();
    let outcome = blocking(move || {
        let outcome = p.moves.undo(&p.documents, id)?;
        // The moves made to take them back (`from` is where the refactoring put the file). Only
        // the index entries the refactoring carried go back: one already at `from` stays.
        let carried = p.index_moves.lock().remove(&id).unwrap_or_default();
        record_moves(&p, &pairs(&outcome.moves), &[], Some(&carried));
        Ok(outcome)
    })
    .await?;
    project.lsp.did_rename_files(&pairs(&outcome.moves));
    Ok(outcome)
}

/// "Search in comments and strings": textual occurrences of the moved files'
/// names, qualified names and paths (before the move). Cancellable.
#[command(trust = always)]
pub async fn refactor_file_move_text_edits(
    host: &Host,
    window: &str,
    request: RequestId,
    moves: Vec<FileMove>,
) -> IdeResult<WorkspaceEdit> {
    let project = host.project(window)?;
    let token = host.begin_request(request);
    let cancel = token.clone();
    let result = blocking(move || {
        let replacements = ide_workspace::text_refs::move_replacements(&project.root, &project.roots(), &moves);
        let mut edit = ide_workspace::text_refs::find_text_occurrences(
            &project.root,
            &project.exclude_globs(),
            &replacements,
            &|| cancel.is_cancelled(),
        );
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        project.documents.prepare_workspace_edit(&mut edit)?;
        Ok(edit)
    })
    .await;
    host.end_request(request);
    result
}

/// A comment or string match added to a rename, with its line for the preview.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonMention {
    pub path: IpcPath,
    pub range: Range,
    pub line: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct PythonMentionEdits {
    /// The server's edit with the mentions merged in.
    pub edit: WorkspaceEdit,
    /// What was merged in, so the preview can show and drop each one.
    pub mentions: Vec<PythonMention>,
}

/// Rename's "Search in comments and strings" for Python: adds the whole-word mentions of
/// `old_name` to the server's rename `edit`, so they preview, apply and undo with it. A local
/// symbol or parameter is searched in its function, anything else in the project's Python files.
#[command(trust = always)]
pub async fn refactor_python_mention_edits(
    host: &Host,
    window: &str,
    request: RequestId,
    old_name: String,
    new_name: String,
    edit: WorkspaceEdit,
) -> IdeResult<PythonMentionEdits> {
    let project = host.project(window)?;
    let syntax = host.syntax().clone();
    let token = host.begin_request(request);
    let cancel = token.clone();
    let result = blocking(move || {
        let mut edit = edit;
        let found = python_mention_edits(
            &project.root,
            &project.exclude_globs(),
            &project.documents,
            &syntax,
            &old_name,
            &edit,
            &|| cancel.is_cancelled(),
        );
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        let mut mentions = Vec::new();
        for file in found {
            let path = IpcPath::from(file.path);
            let mut existing = edit.files.iter_mut().find_map(|f| match f {
                FileEdit::Edit { path: p, edits, .. } if **p == *path => Some(edits),
                _ => None,
            });
            let lines: Vec<&str> = file.text.split('\n').collect();
            let mut added = Vec::new();
            for range in file.ranges {
                // The server may have renamed it already (`__all__`, a quoted annotation).
                let renamed = existing
                    .as_ref()
                    .is_some_and(|e| e.iter().any(|e| e.range.start < range.end && range.start < e.range.end));
                if !renamed {
                    let line = lines.get(range.start.line as usize).copied().unwrap_or_default().to_owned();
                    mentions.push(PythonMention { path: path.clone(), range, line });
                    added.push(ide_core::TextEdit { range, new_text: new_name.clone() });
                }
            }
            if added.is_empty() {
                continue;
            }
            match &mut existing {
                Some(existing) => existing.extend(added),
                None => edit.files.push(FileEdit::Edit { path, edits: added, version: None }),
            }
            // Apply refuses when a searched file changed after it was read.
            edit.preconditions.extend(file.preconditions);
        }
        Ok(PythonMentionEdits { edit, mentions })
    })
    .await;
    host.end_request(request);
    result
}

struct Mentions {
    path: PathBuf,
    text: String,
    ranges: Vec<Range>,
    /// Captured before `text` was read.
    preconditions: Vec<ide_core::WorkspaceEditPrecondition>,
}

fn python_mention_edits(
    root: &Path,
    excludes: &[String],
    documents: &Documents,
    syntax: &Syntax,
    old: &str,
    edit: &WorkspaceEdit,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> Vec<Mentions> {
    let renamed: Vec<(PathBuf, Vec<Range>)> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            FileEdit::Edit { path, edits, .. } => Some((path.to_path_buf(), edits.iter().map(|e| e.range).collect())),
            _ => None,
        })
        .collect();
    if old.is_empty() || !renamed.iter().any(|(path, _)| is_python(path)) {
        return Vec::new();
    }
    let local: Vec<(PathBuf, Vec<Range>)> = renamed
        .iter()
        .filter(|(path, _)| is_python(path))
        .filter_map(|(path, ranges)| {
            let text = read_text(documents, path).ok()?;
            let scopes = syntax.python_rename_scope(&text, old, ranges, renamed.len() == 1);
            (!scopes.is_empty()).then(|| (path.clone(), scopes))
        })
        .collect();
    let Ok(real_root) = ide_core::canonicalize(root) else { return Vec::new() };
    let found: Mutex<Vec<Mentions>> = Mutex::new(Vec::new());
    let search = |path: &Path, within: &[Range]| {
        // A symlink may lead out of the project.
        if !ide_core::canonicalize(path).is_ok_and(|p| p.starts_with(&real_root)) {
            return;
        }
        // Cheap look first: most files never mention the name.
        let mentions = match documents.text_of(path) {
            Some(text) => text.contains(old),
            None => std::fs::read(path).is_ok_and(|b| String::from_utf8_lossy(&b).contains(old)),
        };
        if !mentions {
            return;
        }
        let mut guard = WorkspaceEdit {
            files: vec![FileEdit::Edit { path: path.into(), edits: Vec::new(), version: None }],
            ..Default::default()
        };
        if documents.prepare_workspace_edit(&mut guard).is_err() {
            return;
        }
        let Ok(text) = read_text(documents, path) else { return };
        let ranges = syntax.python_mentions(&text, old, within);
        if !ranges.is_empty() {
            let preconditions = guard.preconditions;
            found.lock().push(Mentions { path: path.to_path_buf(), text, ranges, preconditions });
        }
    };
    if local.is_empty() {
        ide_vfs::walk_files(root, excludes, |path| {
            if !cancelled() && is_python(path) {
                search(path, &[]);
            }
        });
    } else {
        for (path, scopes) in &local {
            search(path, scopes);
        }
    }
    let mut files = found.into_inner();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// A whole-word text occurrence added to a rename, with its line for the preview.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TextOccurrence {
    pub path: IpcPath,
    pub range: Range,
    pub line: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct TextOccurrenceEdits {
    /// The rename's edit with the text occurrences merged in.
    pub edit: WorkspaceEdit,
    /// What was merged in, so the preview can show and drop each one.
    pub occurrences: Vec<TextOccurrence>,
}

/// Occurrences reported at most, so a project full of the name stays responsive.
const MAX_TEXT_OCCURRENCES: usize = 5000;

/// Rename's "Search for text occurrences": adds whole-word, case-sensitive occurrences of
/// `old_name` in the project's non-code files to the rename `edit`, so they preview, apply
/// and undo with it.
#[command(trust = always)]
pub async fn refactor_text_occurrence_edits(
    host: &Host,
    window: &str,
    request: RequestId,
    old_name: String,
    new_name: String,
    edit: WorkspaceEdit,
) -> IdeResult<TextOccurrenceEdits> {
    let project = host.project(window)?;
    let token = host.begin_request(request);
    let cancel = token.clone();
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        text_occurrence_edits(&project, &old_name, &new_name, edit, &|| cancel.is_cancelled())
    })
    .await;
    host.end_request(request);
    result
}

fn text_occurrence_edits(
    project: &crate::Project,
    old_name: &str,
    new_name: &str,
    mut edit: WorkspaceEdit,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> IdeResult<TextOccurrenceEdits> {
    let unchanged = |edit: WorkspaceEdit| TextOccurrenceEdits { edit, occurrences: Vec::new() };
    if old_name.is_empty()
        || old_name == new_name
        || project.light
        || !edit.files.iter().any(|f| matches!(f, FileEdit::Edit { .. }))
    {
        return Ok(unchanged(edit));
    }
    // Files the rename already edits (server, notebooks, Python mentions) are not searched again.
    let covered: HashSet<PathBuf> = edit
        .files
        .iter()
        .flat_map(|f| match f {
            FileEdit::Edit { path, .. } | FileEdit::Create { path, .. } | FileEdit::Delete { path, .. } => {
                vec![path.to_path_buf()]
            }
            FileEdit::Rename { from, to } => vec![from.to_path_buf(), to.to_path_buf()],
        })
        .flat_map(|path| {
            let resolved = ide_core::canonicalize(&path).unwrap_or_else(|_| path.clone());
            [path, resolved]
        })
        .collect();
    let Ok(real_root) = ide_core::canonicalize(&project.root) else { return Ok(unchanged(edit)) };
    let classifier = super::search::CodeFileClassifier::new(&project.languages);
    let documents = &project.documents;
    let candidates: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    ide_vfs::walk_files(&project.root, &project.exclude_globs(), |path| {
        // Code files (their comments and strings too), notebooks and binaries are not text files.
        if cancelled()
            || classifier.matches_path(path)
            || path.extension().is_some_and(|e| e.eq_ignore_ascii_case("ipynb"))
            || ide_search::is_known_binary_file(path)
        {
            return;
        }
        // A symlink may lead out of the project.
        let Ok(resolved) = ide_core::canonicalize(path) else { return };
        if !resolved.starts_with(&real_root) || covered.contains(path) || covered.contains(&resolved) {
            return;
        }
        candidates.lock().push(path.to_path_buf());
    });
    let mut candidates = candidates.into_inner();
    if cancelled() {
        return Err(IdeError::cancelled());
    }
    candidates.sort();
    let query = SearchQuery {
        pattern: old_name.to_owned(),
        is_regex: false,
        case_sensitive: true,
        whole_word: true,
        include: Vec::new(),
        exclude: Vec::new(),
        scope: SearchScope::Project,
        max_matches: u32::MAX,
        context: SearchContext::Any,
        include_excluded: false,
        skip_large_files: false,
    };
    let mut occurrences = Vec::new();
    for path in candidates {
        if cancelled() {
            return Err(IdeError::cancelled());
        }
        if occurrences.len() >= MAX_TEXT_OCCURRENCES {
            break;
        }
        // Cheap look first: most files never mention the name.
        let mentioned = match documents.text_of(&path) {
            Some(text) => text.len() as u64 <= ide_search::MAX_CODE_INSIGHT_FILE_BYTES && text.contains(old_name),
            None => {
                if std::fs::metadata(&path).map_or(true, |m| m.len() > ide_search::MAX_CODE_INSIGHT_FILE_BYTES) {
                    false
                } else {
                    std::fs::read(&path).is_ok_and(|b| String::from_utf8_lossy(&b).contains(old_name))
                }
            }
        };
        if !mentioned {
            continue;
        }
        // Apply refuses when a searched file changed after it was read.
        let mut guard = WorkspaceEdit {
            files: vec![FileEdit::Edit { path: path.clone().into(), edits: Vec::new(), version: None }],
            ..Default::default()
        };
        if documents.prepare_workspace_edit(&mut guard).is_err() {
            continue;
        }
        let Ok(text) = read_text(documents, &path) else { continue };
        let normalized = normalize_line_endings(&text);
        if normalized.len() as u64 > ide_search::MAX_CODE_INSIGHT_FILE_BYTES {
            continue;
        }
        let Ok(ranges) = ide_search::match_ranges(normalized.as_ref(), &query) else { continue };
        if ranges.is_empty() {
            continue;
        }
        let document = ide_text::Document::new(normalized.as_ref());
        let lines: Vec<&str> = normalized.split('\n').collect();
        let ipc = IpcPath::from(path.clone());
        let mut added = Vec::new();
        let mut last_end = 0;
        for (start, end) in ranges {
            if start < last_end {
                continue;
            }
            if occurrences.len() >= MAX_TEXT_OCCURRENCES {
                break;
            }
            last_end = end;
            let range = Range::new(document.byte_to_pos(start), document.byte_to_pos(end));
            let line = lines.get(range.start.line as usize).copied().unwrap_or_default().to_owned();
            occurrences.push(TextOccurrence { path: ipc.clone(), range, line });
            added.push(TextEdit { range, new_text: new_name.to_owned() });
        }
        if added.is_empty() {
            continue;
        }
        let existing = edit.files.iter().position(|f| match f {
            FileEdit::Edit { path: p, .. } => *p == ipc,
            _ => false,
        });
        match existing {
            Some(index) => {
                if let FileEdit::Edit { edits, .. } = &mut edit.files[index] {
                    edits.extend(added);
                }
            }
            None => edit.files.push(FileEdit::Edit { path: ipc, edits: added, version: None }),
        }
        edit.preconditions.extend(guard.preconditions);
    }
    occurrences.sort_by(|a, b| a.path.cmp(&b.path).then(a.range.start.cmp(&b.range.start)));
    Ok(TextOccurrenceEdits { edit, occurrences })
}

ide_command::domain!(
    refactor:
    refactor_copy_files,
    refactor_file_move_edits,
    refactor_file_move_text_edits,
    refactor_move_files,
    refactor_python_mention_edits,
    refactor_python_notebook_rename,
    refactor_text_occurrence_edits,
    refactor_undo_file_move,
);

/// Rename's notebook half for Python: a language server renames the `.py` files only (basedpyright
/// leaves a notebook cell's import use out of its rename edit, without reporting it incomplete), so
/// the code cells of the project's notebooks are renamed here and merged into the rename's `edit`.
/// A notebook is replaced whole, because a cell's ranges are not the file's JSON coordinates.
#[command(trust = always)]
pub async fn refactor_python_notebook_rename(
    host: &Host,
    window: &str,
    request: RequestId,
    old_name: String,
    new_name: String,
    edit: WorkspaceEdit,
) -> IdeResult<WorkspaceEdit> {
    let project = host.project(window)?;
    let syntax = host.syntax().clone();
    let token = host.begin_request(request);
    let cancel = token.clone();
    let result = blocking(move || {
        let mut edit = edit;
        // Loose files have no project: the notebooks around them are not part of the rename.
        if project.light
            || old_name.is_empty()
            || !edit.files.iter().any(|f| matches!(f, FileEdit::Edit { path, .. } if is_python(path)))
        {
            return Ok(edit);
        }
        let excludes = project.exclude_globs();
        // A notebook whose edit the server already carries is left to the server: adding a second
        // whole-file edit would overlap it and make the whole rename fail.
        let covered: Vec<PathBuf> = edit
            .files
            .iter()
            .filter_map(|f| match f {
                FileEdit::Edit { path, .. } => Some(path.to_path_buf()),
                _ => None,
            })
            .collect();
        let notebooks: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
        ide_vfs::walk_files(&project.root, &excludes, |path| {
            if !cancel.is_cancelled()
                && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("ipynb"))
                && !covered.iter().any(|c| c == path)
            {
                notebooks.lock().push(path.to_path_buf());
            }
        });
        for path in notebooks.into_inner() {
            if cancel.is_cancelled() {
                return Err(ide_core::IdeError::cancelled());
            }
            if let Some(renamed) = notebook_rename(&syntax, &path, &old_name, &new_name) {
                edit.files.push(renamed);
            }
        }
        edit.deduplicate();
        project.documents.prepare_workspace_edit(&mut edit)?;
        Ok(edit)
    })
    .await;
    host.end_request(request);
    result
}

/// One notebook with every reference to the module-level `old` renamed to `new`: a whole-file
/// replacement, since a cell's ranges are not the file's JSON coordinates. `None` when no code
/// cell imports the name, or the result would no longer parse as a notebook.
fn notebook_rename(syntax: &Syntax, path: &Path, old: &str, new: &str) -> Option<FileEdit> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut notebook = ide_notebook::NotebookDocument::from_text(path.to_owned(), text.clone()).ok()?;
    let snapshot = notebook.snapshot();
    let mut touched = false;
    for cell in snapshot.cells.iter().filter(|c| c.cell_type == "code") {
        let ranges = syntax.python_symbol_uses(&cell.source, old);
        if ranges.is_empty() {
            continue;
        }
        let mut source = ide_text::Document::new(&cell.source);
        let edits: Vec<ide_core::TextEdit> =
            ranges.iter().map(|range| ide_core::TextEdit { range: *range, new_text: new.to_owned() }).collect();
        source.apply_edits(&edits).ok()?;
        let version = notebook.version();
        notebook
            .edit(version, ide_notebook::NotebookEdit::SetSource { cell: cell.id.clone(), source: source.text() })
            .ok()?;
        touched = true;
    }
    if !touched {
        return None;
    }
    let after = notebook.to_text();
    // Never write a file that would no longer open as a notebook.
    ide_notebook::NotebookDocument::from_text(path.to_owned(), after.clone()).ok()?;
    let original = ide_text::Document::new(&text);
    let end = original.offset_to_pos(original.len_utf16());
    Some(FileEdit::Edit {
        path: path.into(),
        edits: vec![ide_core::TextEdit { range: ide_core::Range::new(ide_core::Pos::default(), end), new_text: after }],
        version: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn python_module_names_follow_the_roots() {
        let root = Path::new("/p");
        let folder = |path: &str, kind| SourceFolder { path: path.into(), kind, detected_from: None };
        let roots = ProjectRoots::compute(
            vec![folder("src", RootKind::Source), folder("tests", RootKind::Test)],
            &Default::default(),
        );
        let name = |p: &str, dir| python_module(root, &roots, &root.join(p), dir).map(|(m, _)| m);
        assert_eq!(name("src/tasks/models.py", false).as_deref(), Some("tasks.models"));
        assert_eq!(name("src/tasks/__init__.py", false).as_deref(), Some("tasks"));
        assert_eq!(name("src/tasks", true).as_deref(), Some("tasks"));
        assert_eq!(name("tests/test_models.py", false).as_deref(), Some("test_models"));
        assert_eq!(name("scripts/run.pyi", false).as_deref(), Some("scripts.run"));
        assert_eq!(name("my-scripts/run.py", false), None);
        assert_eq!(name("src/tasks/notes.txt", false), None);
        assert_eq!(python_package(root, &roots, &root.join("src/tasks/cli.py")), "tasks");
        assert_eq!(python_package(root, &roots, &root.join("src/tasks/__init__.py")), "tasks");
    }

    #[test]
    fn python_imports_in_a_mixed_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let write = |p: &str, text: &str| {
            let path = root.join(p);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("backend/pyproject.toml", "[project]\nname = \"b\"\n");
        write("backend/utils.py", "");
        write("backend/app.py", "import utils\nfrom api import routes\n");
        write("backend/api/__init__.py", "");
        write("backend/api/routes.py", "");
        write("backend/bom.py", "\u{feff}from api import routes\n");
        write("backend/tests/utils.py", "");
        write("backend/tests/test_a.py", "import utils\n");
        write("backend/native/_ext.pyi", "");
        write("backend/uses_ext.py", "from native import _ext\n");
        write("frontend/package.json", "{}");
        write("frontend/src/api/index.js", "");
        let roots = ProjectRoots::compute(ide_workspace::roots::detect(root), &Default::default());
        let documents = Documents::new(
            std::sync::Arc::new(|_| {}),
            Box::new(|_: &Path, _: Option<&str>| ide_core::LanguageId::new("python")),
        );
        let edits = |from: &str, to: &str| {
            let moves = vec![FileMove { from: root.join(from).into(), to: root.join(to).into() }];
            let edit = python_import_edits(root, &roots, &[], &documents, &Syntax::new(), &moves, &|| false);
            edit.files
                .into_iter()
                .filter_map(|f| match f {
                    FileEdit::Edit { path, edits, .. } => Some((rel_path(root, &path).unwrap(), edits)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // Not Python: a JavaScript folder of the same name.
        assert!(edits("frontend/src/api", "frontend/src/client").is_empty());
        // Same-named modules of different roots.
        let files = edits("backend/tests/utils.py", "backend/tests/helpers.py");
        assert_eq!(files.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["backend/tests/test_a.py"]);
        // A BOM doesn't shift the edit.
        let files = edits("backend/api", "backend/web");
        assert_eq!(files.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["backend/app.py", "backend/bom.py"]);
        assert_eq!(files[1].1[0].range.start, ide_core::Pos { line: 0, col: 5 });
        // A stub without its module.
        assert!(edits("backend/native/_ext.pyi", "backend/native/_ext2.pyi").is_empty());
    }

    /// A notebook whose code cells are `cells` (`id`, `source`).
    fn notebook(dir: &Path, cells: &[(&str, &str)]) -> PathBuf {
        let path = dir.join("nb.ipynb");
        let cells: Vec<serde_json::Value> = cells
            .iter()
            .map(|(id, source)| {
                json!({
                    "cell_type": "code", "execution_count": 1, "id": id, "metadata": {},
                    "outputs": [], "source": source.lines().map(|l| format!("{l}\n")).collect::<Vec<_>>(),
                })
            })
            .collect();
        let text = json!({ "cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5 });
        std::fs::write(&path, serde_json::to_vec(&text).unwrap()).unwrap();
        path
    }

    fn renamed_sources(edit: &FileEdit) -> Vec<String> {
        let FileEdit::Edit { edits, .. } = edit else { panic!("expected a whole-file edit") };
        assert_eq!(edits.len(), 1, "a notebook is replaced whole");
        let document = ide_notebook::NotebookDocument::from_text(PathBuf::from("/nb.ipynb"), edits[0].new_text.clone())
            .expect("the result still parses as a notebook");
        document.snapshot().cells.iter().map(|c| c.source.clone()).collect()
    }

    #[test]
    fn a_notebook_rename_rewrites_only_the_cells_that_import_the_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = notebook(
            dir.path(),
            &[
                ("a", "from my_model import db_url\nprint(db_url)"),
                // A cell that never imports it: its `db_url` is something else.
                ("b", "db_url = 1\nprint(db_url)"),
            ],
        );
        let edit = notebook_rename(&Syntax::new(), &path, "db_url", "langchain_db_url").unwrap();
        let sources = renamed_sources(&edit);
        assert_eq!(sources[0], "from my_model import langchain_db_url\nprint(langchain_db_url)\n");
        assert_eq!(sources[1], "db_url = 1\nprint(db_url)\n", "a cell without the import is left alone");
    }

    #[test]
    fn a_notebook_without_the_name_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = notebook(dir.path(), &[("a", "print('unrelated')")]);
        assert!(notebook_rename(&Syntax::new(), &path, "db_url", "langchain_db_url").is_none());
    }
}

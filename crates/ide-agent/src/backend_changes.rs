//! A task's changes in a working copy of another version control system (Subversion), read
//! through [`ide_vcs::Backend`]. There is no index and no worktree. A turn is compared with the
//! copies saved as it started, and the task with its baseline: the files changed already as it
//! started, and every other one as the first turn to change it found it. The committed content
//! (`BASE`) moves with an update or a commit, so it only stands for files not in either.
//! What the Git path does in [`crate::worktree`] is mirrored here.

use crate::model::AgentChange;
use crate::worktree::{self, PutBack, Stamp, TurnStart};
use ide_core::{IdeError, IdeResult, IpcPath};
use ide_vcs::{Backend, ChangeKind, FileStatus, Repo};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The working copy a folder is in, if it is another version control system's. An error means
/// it couldn't be told, which is not the same as there being none.
pub type WorkingCopyHook = Arc<dyn Fn(&Path) -> IdeResult<Option<Arc<dyn Backend>>> + Send + Sync>;

/// A folder in a Git repository (with Git integration on) is Git's.
pub(crate) fn find(hook: &WorkingCopyHook, git: bool, cwd: &Path) -> IdeResult<Option<Arc<dyn Backend>>> {
    if git && Repo::discover(cwd).is_ok_and(|repo| repo.is_some()) {
        return Ok(None);
    }
    hook(cwd)
}

/// The entry of a task's `before` saying that the changes already there couldn't be read as it
/// started: what the task changed can't be told from what was there, so none of it is put back.
const UNREAD: &str = "";

pub(crate) fn unread() -> BTreeMap<String, Stamp> {
    BTreeMap::from([(UNREAD.to_owned(), None)])
}

/// The text svn keeps for a symbolic link: `link <target>`.
fn link_text(path: &Path) -> Option<Vec<u8>> {
    let target = std::fs::read_link(path).ok()?;
    Some([b"link ", target.as_os_str().as_encoded_bytes()].concat())
}

/// What is at `path` as svn keeps it: a link is its [`link_text`], never what it points to.
fn on_disk(path: &Path) -> Option<Option<Vec<u8>>> {
    link_text(path).map_or_else(|| worktree::existing(path), |text| Some(Some(text)))
}

/// A folder itself, not a link to one.
fn is_folder(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

/// Something is at `path`, if only a link to nowhere.
fn is_there(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// A link is stamped itself: what it points to may be anywhere, or nowhere.
fn stamp(path: &Path) -> Stamp {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_symlink() => {
            let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
            Some((meta.len(), modified.as_nanos()))
        }
        _ => worktree::stamp(path),
    }
}

/// Writes the links among `planned` as links, and takes away one standing where a file goes, so
/// nothing is written through a link. What is left to write stays in `planned`.
#[cfg(unix)]
fn put_links(wc: &dyn Backend, planned: &mut Vec<PutBack>) -> IdeResult<()> {
    let mut rest = Vec::with_capacity(planned.len());
    for file in planned.drain(..) {
        let linked = file.path.is_symlink();
        let target = file.content.as_deref().and_then(|content| content.strip_prefix(b"link "));
        // A file that is gone can only be told to have been a link by what is to be written.
        let target = match target.filter(|t| !t.contains(&b'\n')) {
            Some(target) if linked => Some(target),
            Some(target) if !is_there(&file.path) => {
                let mode = wc.file_mode_at(&file.path, Some("BASE")).ok().flatten();
                (!matches!(mode.as_deref(), Some("100644" | "100755"))).then_some(target)
            }
            _ => None,
        };
        match target {
            Some(target) => {
                use std::os::unix::ffi::OsStrExt;
                let target = Path::new(std::ffi::OsStr::from_bytes(target));
                if std::fs::read_link(&file.path).is_ok_and(|now| now == target) {
                    continue;
                }
                if linked {
                    std::fs::remove_file(&file.path)?;
                }
                if let Some(parent) = file.path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::os::unix::fs::symlink(target, &file.path)?;
            }
            None => {
                if linked && file.content.is_some() {
                    std::fs::remove_file(&file.path)?;
                }
                rest.push(file);
            }
        }
    }
    *planned = rest;
    Ok(())
}

/// svn checks a link out as a plain file here: it is written like one.
#[cfg(not(unix))]
fn put_links(_wc: &dyn Backend, _planned: &mut Vec<PutBack>) -> IdeResult<()> {
    Ok(())
}

/// Makes the copies in `dir` of the links among `before` hold the links, not what they point to.
/// `name` is the copy's file name. The links it saved.
fn save_links(
    root: &Path,
    before: &BTreeMap<String, Stamp>,
    dir: &Path,
    name: impl Fn(&str, &Stamp) -> String,
) -> IdeResult<Vec<String>> {
    let mut saved = Vec::new();
    for (rel, stamp) in before {
        let Some(text) = stamp.and_then(|_| link_text(&root.join(rel))) else { continue };
        std::fs::create_dir_all(dir)?;
        std::fs::write(dir.join(name(rel, stamp)), text)?;
        saved.push(rel.clone());
    }
    Ok(saved)
}

/// Copies the files a task finds changed as it starts into `dir`; whether anything was saved.
pub(crate) fn save_before(wc: &dyn Backend, before: &BTreeMap<String, Stamp>, dir: &Path) -> IdeResult<bool> {
    let files = worktree::save_files(wc.root(), before, dir)?;
    let links = save_links(wc.root(), before, dir, |rel, _| worktree::saved_name(rel))?;
    Ok(files || !links.is_empty())
}

/// Gives a fork its own copy of the baseline it was handed, before it adds to it.
pub(crate) fn own_copies(inherited: &Path, own: &Path) -> IdeResult<()> {
    std::fs::create_dir_all(own)?;
    let entries = match std::fs::read_dir(inherited) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let entry = entry?;
        std::fs::copy(entry.path(), own.join(entry.file_name()))?;
    }
    Ok(())
}

/// The working copy's status as files, the way Git lists them. A folder row stands for no file
/// of its own unless the folder itself was copied or moved (an empty or very large unversioned
/// folder and a property change are left out), and what was deleted is listed by its files.
fn status_files(wc: &dyn Backend) -> IdeResult<Vec<FileStatus>> {
    Ok(read_status(wc)?.0)
}

/// [`status_files`], and which of the deleted files are only gone from disk.
fn read_status(wc: &dyn Backend) -> IdeResult<(Vec<FileStatus>, BTreeSet<String>)> {
    let mut out = Vec::new();
    let mut deleted = Vec::new();
    for status in wc.status()? {
        // A folder `svn rm` took can come as a plain entry: it is only gone from disk.
        if status.unstaged == Some(ChangeKind::Deleted) && (status.dir || !is_there(&status.path.0)) {
            deleted.push(status.path.0);
        } else if !status.dir || matches!(status.unstaged, Some(ChangeKind::Added | ChangeKind::Renamed)) {
            out.push(status);
        }
    }
    let mut missing = BTreeSet::new();
    if !deleted.is_empty() {
        for (path, only_gone) in wc.deleted_files(&deleted)? {
            let rel_path = worktree::rel_in(wc.root(), &path)?;
            if only_gone {
                missing.insert(rel_path.clone());
            }
            out.push(FileStatus {
                rel_path,
                path: IpcPath(path),
                staged: None,
                unstaged: Some(ChangeKind::Deleted),
                renamed_from: None,
                dir: false,
            });
        }
    }
    Ok((out, missing))
}

/// The files already changed, stamped. One `status` and no file contents: a turn reads this
/// as it starts and as it ends.
pub(crate) fn snapshot(wc: &dyn Backend) -> IdeResult<BTreeMap<String, Stamp>> {
    Ok(stamped(status_files(wc)?))
}

fn stamped(files: Vec<FileStatus>) -> BTreeMap<String, Stamp> {
    let mut out = BTreeMap::new();
    for status in files {
        out.insert(status.rel_path, stamp(&status.path.0));
        if let Some(old) = status.renamed_from {
            out.entry(old).or_insert(None);
        }
    }
    out
}

/// Marks the entries of a task's `before` that name a file only gone from disk as it started:
/// no path holds this character.
const MISSING: char = '\0';

/// A task's baseline as it starts: its [`snapshot`], and which files were gone from disk.
pub(crate) fn task_start(wc: &dyn Backend) -> IdeResult<BTreeMap<String, Stamp>> {
    let (files, missing) = read_status(wc)?;
    let mut before = stamped(files);
    before.extend(missing.into_iter().map(|rel| (format!("{MISSING}{rel}"), None)));
    Ok(before)
}

/// The bytes of `path` as committed; `None` when it isn't (new, or unversioned).
fn base_bytes(wc: &dyn Backend, path: &Path) -> IdeResult<Option<Vec<u8>>> {
    wc.file_bytes_at(path, Some("BASE"))
}

/// What `status` lists, by file.
fn statuses_by_file(wc: &dyn Backend) -> IdeResult<BTreeMap<String, FileStatus>> {
    Ok(status_files(wc)?.into_iter().map(|s| (s.rel_path.clone(), s)).collect())
}

/// The files scheduled as new here (added, copied or moved, and all that is below such a
/// folder): `BASE` of a copy or a move is its source's text, but there was no file here before.
/// A folder that `since` has already was there then, with what it held.
fn new_here(statuses: &BTreeMap<String, FileStatus>, since: &BTreeMap<String, Stamp>) -> BTreeSet<String> {
    let new = |s: &FileStatus| matches!(s.unstaged, Some(ChangeKind::Added | ChangeKind::Renamed));
    let folders: Vec<&str> = statuses
        .values()
        .filter(|s| s.dir && new(s) && !matches!(since.get(&s.rel_path), Some(Some(_))))
        .map(|s| s.rel_path.as_str())
        .collect();
    statuses
        .values()
        .filter(|s| new(s) || folders.iter().any(|dir| *dir != s.rel_path && within(&s.rel_path, dir)))
        .map(|s| s.rel_path.clone())
        .collect()
}

/// A folder above `rel` wasn't there when the task started, by its baseline: nothing in it was.
fn below_absent(rel: &str, before: &BTreeMap<String, Stamp>) -> bool {
    rel.match_indices('/').any(|(end, _)| before.get(&rel[..end]) == Some(&None))
}

/// Every file below `dir`.
fn files_below(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if !is_folder(&path) {
            out.push(path);
        } else if entry.file_name() != ".svn" {
            files_below(&path, out);
        }
    }
}

/// The committed files of the folders the task made that `status` has no row for any more: a
/// commit since leaves nothing else to say they are the task's.
fn committed_since(
    wc: &dyn Backend,
    statuses: &BTreeMap<String, FileStatus>,
    before: &BTreeMap<String, Stamp>,
    rels: &BTreeSet<&String>,
) -> IdeResult<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    for rel in rels.iter().filter(|rel| before.get(**rel) == Some(&None) && !statuses.contains_key(**rel)) {
        let path = wc.root().join(rel);
        if !is_folder(&path) {
            continue;
        }
        let mut files = Vec::new();
        files_below(&path, &mut files);
        for file in files {
            if base_bytes(wc, &file)?.is_some() {
                out.insert(worktree::rel_in(wc.root(), &file)?);
            }
        }
    }
    Ok(out)
}

/// The content of `rel` as the task found it: its copy in the baseline, else the committed one.
/// `new` is what is [`new_here`].
fn at_task_start(
    wc: &dyn Backend,
    rel: &str,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    new: &BTreeSet<String>,
) -> IdeResult<Option<Vec<u8>>> {
    match before.get(rel) {
        Some(None) => Ok(None),
        Some(Some(_)) => saved.and_then(|dir| worktree::saved_copy(dir, rel)).map(Some).ok_or_else(|| {
            IdeError::invalid(format!(
                "{rel} as the task found it wasn't saved; roll it back in the Commit view instead"
            ))
        }),
        None if new.contains(rel) || below_absent(rel, before) => Ok(None),
        None => base_bytes(wc, &wc.root().join(rel)),
    }
}

/// The files among those the task's turns changed that differ from how the task found them (and
/// those `status` lists that it has no copy of: a property change has the same content).
pub(crate) fn changes(
    wc: &dyn Backend,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    touched: Option<&BTreeSet<String>>,
) -> IdeResult<Vec<AgentChange>> {
    if touched.is_some_and(BTreeSet::is_empty) {
        return Ok(Vec::new());
    }
    let statuses = statuses_by_file(wc)?;
    let new = new_here(&statuses, before);
    let mut rels: BTreeSet<&String> = match touched {
        Some(touched) => touched.iter().collect(),
        None => {
            statuses.keys().chain(before.keys().filter(|rel| *rel != UNREAD && !rel.starts_with(MISSING))).collect()
        }
    };
    let committed = committed_since(wc, &statuses, before, &rels)?;
    rels.extend(&committed);
    let mut out = Vec::new();
    for rel in rels {
        let status = statuses.get(rel);
        // Without a baseline, only what `status` lists can be told.
        if status.is_none() && before.contains_key(UNREAD) {
            continue;
        }
        let path = wc.root().join(rel);
        // A move shows as one where there was nothing at the start.
        let moved_from =
            status.and_then(|s| s.renamed_from.clone()).filter(|_| !matches!(before.get(rel), Some(Some(_))));
        let change = |kind, (added, removed), old_path| AgentChange {
            path: IpcPath(path.clone()),
            rel_path: rel.clone(),
            kind,
            added,
            removed,
            old_path,
            repo: None,
        };
        if is_folder(&path) {
            // A folder copied or moved here is one row.
            if let Some(kind) = status.and_then(|s| s.unstaged) {
                out.push(change(kind, (0, 0), moved_from));
            }
            continue;
        }
        let Some(now) = on_disk(&path) else { continue };
        let Ok(then) = at_task_start(wc, rel, before, saved, &new) else {
            // Its start wasn't saved: listed, without counts.
            out.push(change(ChangeKind::Modified, (0, 0), moved_from));
            continue;
        };
        if then == now && (status.is_none() || before.contains_key(rel) || below_absent(rel, before)) {
            continue;
        }
        let kind = match (&then, &now) {
            _ if status.is_some_and(|s| s.unstaged == Some(ChangeKind::Conflicted)) => ChangeKind::Conflicted,
            _ if moved_from.is_some() => ChangeKind::Renamed,
            (None, Some(_)) => ChangeKind::Added,
            (_, None) => ChangeKind::Deleted,
            _ => ChangeKind::Modified,
        };
        // A moved file is counted against its source.
        let compared = match &moved_from {
            Some(from) => at_task_start(wc, from, before, saved, &new).ok().flatten(),
            None => then,
        };
        out.push(change(kind, worktree::line_stats(compared.as_deref(), now.as_deref()), moved_from));
    }
    // A move is one row, not also its source's deletion.
    let sources: BTreeSet<String> = out.iter().filter_map(|c| c.old_path.clone()).collect();
    out.retain(|c| c.kind != ChangeKind::Deleted || !sources.contains(&c.rel_path));
    Ok(out)
}

/// The text of `path` as the task found it (for a moved file, its source's), `None` when there
/// was no file.
pub(crate) fn base_text(
    wc: &dyn Backend,
    path: &Path,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Option<String>> {
    let statuses = statuses_by_file(wc)?;
    let mut rel = worktree::rel_in(wc.root(), path)?;
    if let Some(from) = statuses.get(&rel).and_then(|s| s.renamed_from.clone())
        && !matches!(before.get(&rel), Some(Some(_)))
    {
        rel = from;
    }
    let then = at_task_start(wc, &rel, before, saved, &new_here(&statuses, before))?;
    Ok(then.map(|bytes| worktree::decode(path, &bytes)))
}

/// Adds to the task's baseline the files a turn changed that it has no copy of yet, as the turn
/// found them: what to add to `before`, the copies saved in `into`.
pub(crate) fn keep_task_start(
    wc: &dyn Backend,
    start: &TurnStart,
    turn_dir: &Path,
    changed: &BTreeSet<String>,
    before: &BTreeMap<String, Stamp>,
    into: &Path,
) -> IdeResult<Vec<(String, Stamp)>> {
    let mut out = Vec::new();
    if before.contains_key(UNREAD) {
        return Ok(out);
    }
    let statuses = statuses_by_file(wc)?;
    let (new_in_turn, new_in_task) = (new_here(&statuses, &start.before), new_here(&statuses, before));
    for rel in changed.iter().filter(|rel| !before.contains_key(*rel)) {
        let path = wc.root().join(rel);
        // A folder made here has no content to copy: that it wasn't there is what is kept.
        if is_folder(&path) {
            if new_in_task.contains(rel) {
                out.push((rel.clone(), None));
            }
            continue;
        }
        // Below a folder the task made there was nothing at its start, whatever a later turn found.
        let then = if new_in_task.contains(rel) || below_absent(rel, before) {
            Ok(None)
        } else {
            at_turn_start(wc, rel, start, turn_dir, &new_in_turn)
        };
        let (Some(now), Ok(then)) = (on_disk(&path), then) else { continue };
        if then == now {
            continue;
        }
        let stamp = match then {
            // Too large to copy, it is recorded all the same: with no copy, the file is refused
            // rather than taken from a later `BASE`.
            Some(bytes) => {
                worktree::save_copy(into, rel, &bytes)?;
                Some((bytes.len() as u64, 0))
            }
            None => None,
        };
        out.push((rel.clone(), stamp));
    }
    Ok(out)
}

/// Records the working copy as a turn starts, with copies of its changed files in `dir`.
pub(crate) fn start_turn(wc: &dyn Backend, dir: &Path) -> IdeResult<TurnStart> {
    let (files, missing) = read_status(wc)?;
    let before = stamped(files);
    let mut saved = worktree::copy_for_turn(wc.root(), &before, dir)?;
    saved.extend(save_links(wc.root(), &before, dir, worktree::turn_copy_name)?);
    Ok(TurnStart { before, saved, missing, stamped: true, ..Default::default() })
}

/// The files that changed since the turn `start` began.
pub(crate) fn changed_in_turn(wc: &dyn Backend, start: &TurnStart) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    let changed = worktree::changed_between(&start.before, &snapshot(wc)?);
    let all = changed.iter().cloned().collect();
    Ok((changed, all))
}

/// The content of `rel` as the turn began: its saved copy, or the committed one when it was
/// unchanged then.
fn at_turn_start(
    wc: &dyn Backend,
    rel: &str,
    start: &TurnStart,
    dir: &Path,
    new: &BTreeSet<String>,
) -> IdeResult<Option<Vec<u8>>> {
    match worktree::saved_at_turn_start(rel, start, dir)? {
        Some(content) => Ok(content),
        None if new.contains(rel) => Ok(None),
        None => base_bytes(wc, &wc.root().join(rel)),
    }
}

pub(crate) fn turn_changes(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
) -> IdeResult<Vec<AgentChange>> {
    let new = new_here(&statuses_by_file(wc)?, &start.before);
    let then = |rel: &str| at_turn_start(wc, rel, start, dir, &new);
    let mut out = worktree::compare_turn(wc.root(), changed, on_disk, then);
    // A folder copied or moved there has no content to compare: it is one row, as in the whole
    // task's list.
    for status in status_files(wc)? {
        let new = status.dir && changed.contains(&status.rel_path) && !start.before.contains_key(&status.rel_path);
        let Some(kind) = status.unstaged.filter(|_| new) else { continue };
        out.push(AgentChange {
            path: status.path,
            rel_path: status.rel_path,
            kind,
            added: 0,
            removed: 0,
            old_path: status.renamed_from,
            repo: None,
        });
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

pub(crate) fn turn_text(wc: &dyn Backend, path: &Path, start: &TurnStart, dir: &Path) -> IdeResult<Option<String>> {
    let rel = worktree::rel_in(wc.root(), path)?;
    let then = at_turn_start(wc, &rel, start, dir, &new_here(&statuses_by_file(wc)?, &start.before))?;
    Ok(then.map(|bytes| worktree::decode(path, &bytes)))
}

/// What to put back so that the files among `rels` are as the turn `start` began.
pub(crate) fn rewind(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    rels: &BTreeSet<String>,
) -> IdeResult<Vec<PutBack>> {
    let new = new_here(&statuses_by_file(wc)?, &start.before);
    let then = |rel: &str| at_turn_start(wc, rel, start, dir, &new);
    let mut out = Vec::new();
    for rel in rels {
        let path = wc.root().join(rel);
        // A folder is only here when it was copied or moved to: not one to write.
        let content = match is_folder(&path) {
            true if start.before.contains_key(rel) => continue,
            true => None,
            false => then(rel)?,
        };
        out.push(PutBack { rel: rel.clone(), path, content, missing: false });
    }
    complete(wc, out, &start.before, &start.missing, then)
}

/// Removes the folders left empty by taking away `removed`, unless the system has them: a new
/// folder would stay behind as an unversioned one.
fn prune_new_folders(wc: &dyn Backend, removed: &[PathBuf]) {
    for path in removed {
        for dir in path.ancestors().skip(1).take_while(|dir| *dir != wc.root()) {
            if !matches!(wc.file_bytes_at(dir, Some("BASE")), Ok(None)) || std::fs::remove_dir(dir).is_err() {
                break;
            }
        }
    }
}

/// Writes what was planned, first reverting what was scheduled since.
pub(crate) fn put_back(
    wc: &dyn Backend,
    mut planned: Vec<PutBack>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Vec<(String, Stamp)>> {
    let reverts = scheduled(wc, &planned, before)?;
    if !reverts.is_empty() {
        wc.discard(&reverts.iter().map(|r| r.path.clone()).collect::<Vec<_>>())?;
    }
    // Reverting a folder also brings back what had been deleted in it before: deleted again.
    let deleted: Vec<PathBuf> = planned
        .iter()
        .filter(|f| f.content.is_none() && !f.missing && is_there(&f.path) && !is_folder(&f.path))
        .filter(|f| reverts.iter().any(|r| r.restores.as_ref().is_some_and(|name| within(&f.rel, name))))
        .map(|f| f.path.clone())
        .collect();
    // A folder that is there now is not written over.
    planned.retain(|f| !is_folder(&f.path));
    put_links(wc, &mut planned)?;
    let removed: Vec<PathBuf> = planned.iter().filter(|f| f.content.is_none()).map(|f| f.path.clone()).collect();
    let restamped = worktree::put_back(planned, before, saved)?;
    if !deleted.is_empty() {
        wc.files_deleted(&deleted)?;
    }
    prune_new_folders(wc, &removed);
    Ok(restamped)
}

/// What to put back to undo the task's changes among `selected` (all with `None`): each file's
/// copy saved as the task started, or the committed content. Fails, changing nothing, when one
/// can't be put back.
pub(crate) fn plan_restore(
    wc: &dyn Backend,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    touched: Option<&BTreeSet<String>>,
    selected: Option<&[String]>,
) -> IdeResult<Vec<PutBack>> {
    if before.contains_key(UNREAD) {
        return Err(IdeError::invalid(
            "the changes already there when the task started couldn't be read; roll back in the Commit view instead",
        ));
    }
    let new = new_here(&statuses_by_file(wc)?, before);
    let then = |rel: &str| at_task_start(wc, rel, before, saved, &new);
    let mut out = Vec::new();
    for change in changes(wc, before, saved, touched)? {
        if selected.is_some_and(|paths| !paths.contains(&change.rel_path)) {
            continue;
        }
        // A moved file goes back to its old name too.
        for rel in std::iter::once(&change.rel_path).chain(&change.old_path) {
            let path = wc.root().join(rel);
            let content = match is_folder(&path) {
                true if matches!(before.get(rel), Some(Some(_))) => continue,
                true => None,
                false => then(rel)?,
            };
            out.push(PutBack { rel: rel.clone(), path, content, missing: false });
        }
    }
    let missing = before.keys().filter_map(|key| key.strip_prefix(MISSING)).map(str::to_owned).collect();
    complete(wc, out, before, &missing, then)
}

/// A path to `svn revert` before writing: writing files alone would leave them scheduled.
struct Revert {
    path: PathBuf,
    /// The file or folder that reverting brings back, whatever of it was asked for.
    restores: Option<String>,
    /// The folder that reverting takes away.
    removes: Option<String>,
}

/// What `svn add`, `cp`, `mv` and `rm` scheduled that stands in the way of `planned`, and what
/// is gone from disk with its folder.
fn scheduled(wc: &dyn Backend, planned: &[PutBack], before: &BTreeMap<String, Stamp>) -> IdeResult<Vec<Revert>> {
    let wanted: BTreeMap<&str, &PutBack> = planned.iter().map(|file| (file.rel.as_str(), file)).collect();
    let comes_back = |name: &str| planned.iter().any(|f| f.content.is_some() && within(&f.rel, name));
    let statuses = status_files(wc)?;
    let mut out = Vec::new();
    for status in &statuses {
        let path = status.path.0.clone();
        let asked = wanted.get(status.rel_path.as_str());
        match status.unstaged {
            // New here: taken away when there was nothing at the start, or when what it was
            // moved from is coming back.
            Some(ChangeKind::Added | ChangeKind::Renamed)
                if asked.is_some_and(|file| file.content.is_none())
                    || status.renamed_from.as_deref().is_some_and(comes_back) =>
            {
                let removes = is_folder(&path).then(|| status.rel_path.clone());
                out.push(Revert { path, restores: status.renamed_from.clone(), removes });
            }
            Some(ChangeKind::Deleted) => {
                let Some(content) = asked.and_then(|file| file.content.as_ref()) else { continue };
                if !is_there(&path) {
                    // A file of a folder that is gone too can't be reverted alone.
                    let top = path.ancestors().take_while(|p| *p != wc.root() && !is_there(p)).last();
                    let top = top.unwrap_or(&path).to_path_buf();
                    let name = worktree::rel_in(wc.root(), &top)?;
                    // Reverting the folder would bring back more than was asked for.
                    let left = statuses.iter().find(|other| {
                        top != path
                            && other.unstaged == Some(ChangeKind::Deleted)
                            && within(&other.rel_path, &name)
                            && !wanted.contains_key(other.rel_path.as_str())
                            && before.get(&other.rel_path) != Some(&None)
                    });
                    if let Some(left) = left {
                        return Err(IdeError::invalid(format!(
                            "{} was removed with the folder {name}: roll back all of its files together",
                            left.rel_path
                        )));
                    }
                    out.push(Revert { path: top, restores: Some(name), removes: None });
                } else if !before.contains_key(&status.rel_path) && base_bytes(wc, &path)?.as_ref() == Some(content) {
                    // Scheduled for deletion with the file kept.
                    out.push(Revert { path, restores: None, removes: None });
                }
            }
            _ => {}
        }
    }
    Ok(out)
}

/// `rel` is `name`, or below the folder `name`.
fn within(rel: &str, name: &str) -> bool {
    rel.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Fits `planned` to what reverting will do: files below a folder that is going away go with it,
/// and files that had changes of their own in what is coming back are written again. Those among
/// `missing` were only gone from disk, and are left so.
fn complete(
    wc: &dyn Backend,
    mut planned: Vec<PutBack>,
    before: &BTreeMap<String, Stamp>,
    missing: &BTreeSet<String>,
    then: impl Fn(&str) -> IdeResult<Option<Vec<u8>>>,
) -> IdeResult<Vec<PutBack>> {
    let reverts = scheduled(wc, &planned, before)?;
    for rel in before.keys() {
        if reverts.iter().any(|r| r.restores.as_ref().is_some_and(|name| within(rel, name)))
            && !planned.iter().any(|f| &f.rel == rel)
        {
            let path = wc.root().join(rel);
            planned.push(PutBack { rel: rel.clone(), path, content: then(rel)?, missing: false });
        }
    }
    planned.retain(|f| !reverts.iter().any(|r| r.removes.as_ref().is_some_and(|d| &f.rel != d && within(&f.rel, d))));
    for file in &mut planned {
        file.missing = missing.contains(&file.rel);
    }
    Ok(planned)
}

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
        if status.unstaged == Some(ChangeKind::Deleted) && (status.dir || !status.path.0.exists()) {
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
        out.insert(status.rel_path, worktree::stamp(&status.path.0));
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
fn new_here(statuses: &BTreeMap<String, FileStatus>) -> BTreeSet<String> {
    let new = |s: &FileStatus| matches!(s.unstaged, Some(ChangeKind::Added | ChangeKind::Renamed));
    let folders: Vec<&str> = statuses.values().filter(|s| s.dir && new(s)).map(|s| s.rel_path.as_str()).collect();
    statuses
        .values()
        .filter(|s| new(s) || folders.iter().any(|dir| *dir != s.rel_path && within(&s.rel_path, dir)))
        .map(|s| s.rel_path.clone())
        .collect()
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
                "{rel} had changes of yours when the task started that weren't saved; roll it back in the Commit \
                 view instead"
            ))
        }),
        None if new.contains(rel) => Ok(None),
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
    let new = new_here(&statuses);
    let rels: BTreeSet<&String> = match touched {
        Some(touched) => touched.iter().collect(),
        None => {
            statuses.keys().chain(before.keys().filter(|rel| *rel != UNREAD && !rel.starts_with(MISSING))).collect()
        }
    };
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
        if path.is_dir() {
            // A folder copied or moved here is one row.
            if let Some(kind) = status.and_then(|s| s.unstaged) {
                out.push(change(kind, (0, 0), moved_from));
            }
            continue;
        }
        let Some(now) = worktree::existing(&path) else { continue };
        let Ok(then) = at_task_start(wc, rel, before, saved, &new) else {
            // Its start wasn't saved: listed, without counts.
            out.push(change(ChangeKind::Modified, (0, 0), moved_from));
            continue;
        };
        if then == now && (status.is_none() || before.contains_key(rel)) {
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
    let then = at_task_start(wc, &rel, before, saved, &new_here(&statuses))?;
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
    let new = new_here(&statuses_by_file(wc)?);
    for rel in changed.iter().filter(|rel| !before.contains_key(*rel)) {
        let path = wc.root().join(rel);
        let (false, Some(now), Ok(then)) =
            (path.is_dir(), worktree::existing(&path), at_turn_start(wc, rel, start, turn_dir, &new))
        else {
            continue;
        };
        if then == now {
            continue;
        }
        let stamp = match then {
            Some(bytes) => {
                if !worktree::save_copy(into, rel, &bytes)? {
                    continue;
                }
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
    let saved = worktree::copy_for_turn(wc.root(), &before, dir)?;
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
    let new = new_here(&statuses_by_file(wc)?);
    let mut out = worktree::compare_turn(wc.root(), changed, |rel| at_turn_start(wc, rel, start, dir, &new));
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
    let then = at_turn_start(wc, &rel, start, dir, &new_here(&statuses_by_file(wc)?))?;
    Ok(then.map(|bytes| worktree::decode(path, &bytes)))
}

/// What to put back so that the files among `rels` are as the turn `start` began.
pub(crate) fn rewind(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    rels: &BTreeSet<String>,
) -> IdeResult<Vec<PutBack>> {
    let new = new_here(&statuses_by_file(wc)?);
    let then = |rel: &str| at_turn_start(wc, rel, start, dir, &new);
    let mut out = Vec::new();
    for rel in rels {
        let path = wc.root().join(rel);
        // A folder is only here when it was copied or moved to: not one to write.
        let content = match path.is_dir() {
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
        .filter(|f| f.content.is_none() && !f.missing && f.path.is_file())
        .filter(|f| reverts.iter().any(|r| r.restores.as_ref().is_some_and(|name| within(&f.rel, name))))
        .map(|f| f.path.clone())
        .collect();
    // A folder that is there now is not written over.
    planned.retain(|f| !f.path.is_dir());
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
    let new = new_here(&statuses_by_file(wc)?);
    let then = |rel: &str| at_task_start(wc, rel, before, saved, &new);
    let mut out = Vec::new();
    for change in changes(wc, before, saved, touched)? {
        if selected.is_some_and(|paths| !paths.contains(&change.rel_path)) {
            continue;
        }
        // A moved file goes back to its old name too.
        for rel in std::iter::once(&change.rel_path).chain(&change.old_path) {
            let path = wc.root().join(rel);
            let content = match path.is_dir() {
                true if before.contains_key(rel) => continue,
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
                let removes = path.is_dir().then(|| status.rel_path.clone());
                out.push(Revert { path, restores: status.renamed_from.clone(), removes });
            }
            Some(ChangeKind::Deleted) => {
                let Some(content) = asked.and_then(|file| file.content.as_ref()) else { continue };
                if !path.exists() {
                    // A file of a folder that is gone too can't be reverted alone.
                    let top = path.ancestors().take_while(|p| *p != wc.root() && !p.exists()).last();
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

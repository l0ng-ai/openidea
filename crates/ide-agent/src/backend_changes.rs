//! A task's changes in a working copy of another version control system (Subversion), read
//! through [`ide_vcs::Backend`]. There is no index and no worktree: a change is what the working
//! copy lists against its base revision, and a turn is compared with the copies saved as it
//! started. What the Git path does in [`crate::worktree`] is mirrored here.

use crate::model::AgentChange;
use crate::worktree::{self, PutBack, Stamp, TurnStart};
use ide_core::{IdeError, IdeResult, IpcPath};
use ide_vcs::{Backend, ChangeKind, FileStatus, Repo};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The working copy a folder is in, if it is another version control system's.
pub type WorkingCopyHook = Arc<dyn Fn(&Path) -> Option<Arc<dyn Backend>> + Send + Sync>;

/// A folder in a Git repository (with Git integration on) is Git's.
pub(crate) fn find(hook: &WorkingCopyHook, git: bool, cwd: &Path) -> Option<Arc<dyn Backend>> {
    if git && Repo::discover(cwd).is_ok_and(|repo| repo.is_some()) {
        return None;
    }
    hook(cwd)
}

/// The working copy's status as files, the way Git lists them. A folder row stands for no file
/// of its own unless the folder itself was copied or moved (an empty or very large unversioned
/// folder and a property change are left out), and a deleted folder is listed by its files.
fn status_files(wc: &dyn Backend) -> IdeResult<Vec<FileStatus>> {
    let mut out = Vec::new();
    for status in wc.status()? {
        if !status.dir {
            out.push(status);
        } else if status.unstaged == Some(ChangeKind::Deleted) {
            for path in wc.deleted_files(&status.path.0)? {
                out.push(FileStatus {
                    rel_path: worktree::rel_in(wc.root(), &path)?,
                    path: IpcPath(path),
                    staged: None,
                    unstaged: Some(ChangeKind::Deleted),
                    renamed_from: None,
                    dir: false,
                });
            }
        } else if matches!(status.unstaged, Some(ChangeKind::Added | ChangeKind::Renamed)) {
            out.push(status);
        }
    }
    Ok(out)
}

/// The files already changed, stamped. One `status` and no file contents: a turn reads this
/// as it starts and as it ends.
pub(crate) fn snapshot(wc: &dyn Backend) -> IdeResult<BTreeMap<String, Stamp>> {
    let mut out = BTreeMap::new();
    for status in status_files(wc)? {
        out.insert(status.rel_path, worktree::stamp(&status.path.0));
        if let Some(old) = status.renamed_from {
            out.entry(old).or_insert(None);
        }
    }
    Ok(out)
}

/// The bytes of `path` as committed; `None` when it isn't (new, or unversioned).
fn base_bytes(wc: &dyn Backend, path: &Path) -> IdeResult<Option<Vec<u8>>> {
    wc.file_bytes_at(path, Some("BASE"))
}

/// The task's uncommitted changes, as `TaskBase::changes` lists a Git checkout's.
pub(crate) fn changes(
    wc: &dyn Backend,
    before: &BTreeMap<String, Stamp>,
    touched: Option<&BTreeSet<String>>,
) -> IdeResult<Vec<AgentChange>> {
    if touched.is_some_and(BTreeSet::is_empty) {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for status in status_files(wc)? {
        let Some(kind) = status.unstaged else { continue };
        let kind = if kind == ChangeKind::Untracked { ChangeKind::Added } else { kind };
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
    let mut out = worktree::made_by_task(worktree::without_untouched(out, before), touched);
    // Counted last: only the task's files are read.
    for change in &mut out {
        let path = &change.path.0;
        if path.is_dir() {
            continue;
        }
        let old = if change.kind == ChangeKind::Added { None } else { base_bytes(wc, path)? };
        (change.added, change.removed) = worktree::line_stats(old.as_deref(), std::fs::read(path).ok().as_deref());
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

/// The text of `path` as committed, `None` when it isn't.
pub(crate) fn base_text(wc: &dyn Backend, path: &Path) -> IdeResult<Option<String>> {
    Ok(base_bytes(wc, path)?.map(|bytes| worktree::decode(path, &bytes)))
}

/// Records the working copy as a turn starts, with copies of its changed files in `dir`.
pub(crate) fn start_turn(wc: &dyn Backend, dir: &Path) -> IdeResult<TurnStart> {
    let before = snapshot(wc)?;
    let saved = worktree::copy_for_turn(wc.root(), &before, dir)?;
    Ok(TurnStart { before, saved, stamped: true, ..Default::default() })
}

/// The files that changed since the turn `start` began.
pub(crate) fn changed_in_turn(wc: &dyn Backend, start: &TurnStart) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    let changed = worktree::changed_between(&start.before, &snapshot(wc)?);
    let all = changed.iter().cloned().collect();
    Ok((changed, all))
}

/// The files that are somewhere else by a move: `BASE` of one is its source's text, but there
/// was no file there before the move.
fn move_targets(wc: &dyn Backend) -> IdeResult<BTreeSet<String>> {
    Ok(status_files(wc)?.into_iter().filter(|s| s.renamed_from.is_some()).map(|s| s.rel_path).collect())
}

/// The content of `rel` as the turn began: its saved copy, or the committed one when it was
/// unchanged then.
fn at_turn_start(
    wc: &dyn Backend,
    rel: &str,
    start: &TurnStart,
    dir: &Path,
    moved: &BTreeSet<String>,
) -> IdeResult<Option<Vec<u8>>> {
    match worktree::saved_at_turn_start(rel, start, dir)? {
        Some(content) => Ok(content),
        None if moved.contains(rel) => Ok(None),
        None => base_bytes(wc, &wc.root().join(rel)),
    }
}

pub(crate) fn turn_changes(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
) -> IdeResult<Vec<AgentChange>> {
    let moved = move_targets(wc)?;
    Ok(worktree::compare_turn(wc.root(), changed, |rel| at_turn_start(wc, rel, start, dir, &moved)))
}

pub(crate) fn turn_text(wc: &dyn Backend, path: &Path, start: &TurnStart, dir: &Path) -> IdeResult<Option<String>> {
    let rel = worktree::rel_in(wc.root(), path)?;
    let then = at_turn_start(wc, &rel, start, dir, &move_targets(wc)?)?;
    Ok(then.map(|bytes| worktree::decode(path, &bytes)))
}

/// What to put back so that the files among `rels` are as the turn `start` began.
pub(crate) fn rewind(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    rels: &BTreeSet<String>,
) -> IdeResult<Vec<PutBack>> {
    let moved = move_targets(wc)?;
    let mut out = Vec::new();
    for rel in rels {
        let path = wc.root().join(rel);
        if path.is_dir() {
            continue;
        }
        let content = at_turn_start(wc, rel, start, dir, &moved)?;
        out.push(PutBack { rel: rel.clone(), path, content });
    }
    Ok(out)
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

/// Writes what was planned, taking back what was scheduled since (see [`unschedule`]).
pub(crate) fn put_back(
    wc: &dyn Backend,
    planned: Vec<PutBack>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Vec<(String, Stamp)>> {
    unschedule(wc, &planned)?;
    let removed: Vec<PathBuf> = planned.iter().filter(|f| f.content.is_none()).map(|f| f.path.clone()).collect();
    let restamped = worktree::put_back(planned, before, saved)?;
    prune_new_folders(wc, &removed);
    Ok(restamped)
}

/// What to put back to undo the task's changes: each file's copy saved as the task started, or
/// the committed content. Fails, changing nothing, when one can't be put back.
pub(crate) fn plan_restore(
    wc: &dyn Backend,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    touched: Option<&BTreeSet<String>>,
) -> IdeResult<Vec<PutBack>> {
    let mut out = Vec::new();
    for change in changes(wc, before, touched)? {
        // A moved file goes back to its old name too.
        for rel in std::iter::once(&change.rel_path).chain(&change.old_path) {
            let path = wc.root().join(rel);
            if path.is_dir() {
                continue;
            }
            let content = match before.get(rel) {
                Some(None) => None,
                Some(Some(_)) => Some(saved.and_then(|dir| worktree::saved_copy(dir, rel)).ok_or_else(|| {
                    IdeError::invalid(format!(
                        "{rel} had changes of yours when the task started that weren't saved; roll it back in the \
                         Commit view instead"
                    ))
                })?),
                None if change.old_path.is_some() && *rel == change.rel_path => None,
                None => base_bytes(wc, &path)?,
            };
            out.push(PutBack { rel: rel.clone(), path, content });
        }
    }
    Ok(out)
}

/// Takes back what `svn add`, `mv` and `rm` scheduled for files that are going back to not
/// being there, or to the committed content: writing the files alone would leave them scheduled.
fn unschedule(wc: &dyn Backend, planned: &[PutBack]) -> IdeResult<()> {
    let status: BTreeMap<String, Option<ChangeKind>> =
        status_files(wc)?.into_iter().map(|s| (s.rel_path, s.unstaged)).collect();
    let mut paths = Vec::new();
    for file in planned {
        let scheduled = match status.get(&file.rel).copied().flatten() {
            Some(ChangeKind::Added | ChangeKind::Renamed) => file.content.is_none(),
            Some(ChangeKind::Deleted) => file.content.is_some() && file.content == base_bytes(wc, &file.path)?,
            _ => false,
        };
        if scheduled {
            paths.push(file.path.clone());
        }
    }
    if !paths.is_empty() {
        wc.discard(&paths)?;
    }
    Ok(())
}

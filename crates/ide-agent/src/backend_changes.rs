//! A task's changes in a working copy of another version control system (Subversion), read
//! through [`ide_vcs::Backend`]. There is no index and no worktree. A turn is compared with the
//! copies saved as it started, and the task with its baseline: the files changed already as it
//! started, and every other one as the first turn to change it found it. The committed content
//! (`BASE`) moves with an update or a commit, so it only stands for files not in either.
//! What the Git path does in [`crate::worktree`] is mirrored here.

use crate::model::AgentChange;
use crate::worktree::{self, CheckoutSnapshot, Entry, PutBack, Stamp, TurnSnapshot, TurnStart};
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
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

/// A folder itself, not a link to one.
fn is_folder(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

/// Something is at `path`, if only a link to nowhere.
fn is_there(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// Copies the files a task finds changed as it starts into `dir`; whether anything was saved.
pub(crate) fn save_before(wc: &dyn Backend, snapshot: &CheckoutSnapshot, dir: &Path) -> IdeResult<bool> {
    let name = |rel: &str, _: &Stamp, _: bool| worktree::saved_name(rel);
    let (saved, _) = worktree::save_checkpoint_copies(wc.root(), &snapshot.before, &snapshot.untracked, dir, name)?;
    Ok(!saved.is_empty())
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

/// The folder in the working copy root where a rollback keeps the links it takes out of the way.
const ASIDE: &str = ".openidea-revert-";

/// The outermost link at or above `rel`.
fn link_at(root: &Path, rel: &str) -> Option<String> {
    let ends = rel.match_indices('/').map(|(end, _)| end).chain([rel.len()]);
    ends.map(|end| &rel[..end]).find(|at| root.join(at).is_symlink()).map(str::to_owned)
}

/// The links at or above what `files` lists.
fn linked(root: &Path, files: &[FileStatus]) -> BTreeSet<String> {
    files.iter().filter_map(|status| link_at(root, &status.rel_path)).collect()
}

/// Whether svn has something at `path`, whatever is there on disk.
fn versioned(wc: &dyn Backend, path: &Path) -> IdeResult<bool> {
    let Some(folder) = path.parent() else { return Ok(false) };
    Ok(wc.versioned_files(folder)?.iter().any(|file| file == path))
}

/// Of the links the task made among `listed`, those this rollback takes away: the ones asked
/// for that lead to a folder, or have files listed below them (a link to a file with nothing
/// below it is written over like any file). `was_link` tells the ones that were links already,
/// which stay. A file behind a link is not rolled back without it.
fn made_links(
    wc: &dyn Backend,
    listed: &BTreeSet<String>,
    selected: Option<&[String]>,
    was_link: impl Fn(&str) -> bool,
) -> Vec<String> {
    let asked = |rel: &str| selected.is_none_or(|selected| selected.iter().any(|path| path == rel));
    let made = listed.iter().filter(|rel| link_at(wc.root(), rel).as_ref() == Some(rel) && !was_link(rel));
    made.filter(|link| {
        let path = wc.root().join(link);
        let leads = path.is_dir() || !path.exists() || listed.iter().any(|rel| rel != *link && within(rel, link));
        asked(link) && leads
    })
    .cloned()
    .collect()
}

/// Takes `links` out of the way, has svn put back what it has where they stood, and runs `roll`.
/// The links are deleted once that succeeds, and put back where they were when it fails.
fn without_links<T>(wc: &dyn Backend, links: &[String], roll: impl FnOnce() -> IdeResult<T>) -> IdeResult<T> {
    if links.is_empty() {
        return roll();
    }
    // In the working copy, for a rename to move them; not removed with what may still be in it.
    let aside = tempfile::Builder::new().prefix(ASIDE).tempdir_in(wc.root())?.keep();
    // Where each link is, where it waits, and whether svn has something in its place.
    let mut parked: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
    let result = (|| {
        for (i, link) in links.iter().enumerate() {
            let (path, waits) = (wc.root().join(link), aside.join(i.to_string()));
            let restore = versioned(wc, &path)?;
            std::fs::rename(&path, &waits)?;
            parked.push((path.clone(), waits, restore));
            if restore {
                wc.discard(&[path])?;
            }
        }
        roll()
    })();
    for (path, waits, restored) in &parked {
        if result.is_ok() {
            // Windows removes a link to a folder as a folder. Neither follows the link.
            let _ = std::fs::remove_file(waits).or_else(|_| std::fs::remove_dir(waits));
        } else {
            // What svn put back was not there before: it makes way for the link again.
            if *restored && !path.is_symlink() {
                let _ = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
            }
            let _ = std::fs::rename(waits, path);
        }
    }
    // Only when empty: a link that could not go back stays here.
    let _ = std::fs::remove_dir(&aside);
    result
}

/// The files to restamp in a task's baseline after a rollback.
type Restamped = Vec<(String, Stamp)>;

/// Rolls the task's changes among `selected` (all with `None`) back to how it found them: the
/// files to restamp, and those put back.
pub(crate) fn roll_back_task(
    wc: &dyn Backend,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    touched: Option<&BTreeSet<String>>,
    selected: Option<&[String]>,
) -> IdeResult<(Restamped, Vec<String>)> {
    let listed: BTreeSet<String> = changes(wc, before, saved, touched)?.into_iter().map(|c| c.rel_path).collect();
    let was_link =
        |rel: &str| saved.and_then(|dir| worktree::saved_copy(dir, rel)).is_some_and(|entry| entry.is_link());
    let links = made_links(wc, &listed, selected, was_link);
    // What was below a link goes back with its folder, the user's own changes there included.
    let below = |rel: &str| links.iter().any(|link| within(rel, link));
    let mine = before.keys().filter(|rel| *rel != UNREAD && below(rel.trim_start_matches(MISSING)));
    let mine: Vec<String> = mine.map(|rel| rel.trim_start_matches(MISSING).to_owned()).collect();
    let touched = touched.map(|touched| touched.iter().chain(&mine).cloned().collect::<BTreeSet<_>>());
    let selected = selected.map(|selected| {
        let below = listed.iter().chain(&mine).filter(|rel| below(rel));
        selected.iter().chain(below).cloned().collect::<Vec<_>>()
    });
    without_links(wc, &links, || {
        let planned = plan_restore(wc, before, saved, touched.as_ref(), selected.as_deref())?;
        let restored = planned.iter().map(|file| file.rel.clone()).chain(links.iter().cloned()).collect();
        Ok((put_back(wc, planned, before, saved)?, restored))
    })
}

/// Puts the files among `changed` (and `selected`) back as the turn `start` began; those to
/// restamp in the task's baseline.
pub(crate) fn roll_back_turn(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
    selected: Option<&[String]>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Vec<(String, Stamp)>> {
    let was_link =
        |rel: &str| start.linked.contains(rel) || start.saved_copy(rel, dir).is_some_and(|entry| entry.is_link());
    let links = made_links(wc, changed, selected, was_link);
    let below = |rel: &str| links.iter().any(|link| within(rel, link));
    let mut rels: BTreeSet<String> = changed.clone();
    if let Some(selected) = selected {
        rels.retain(|rel| selected.contains(rel) || below(rel));
    }
    // What the user had changed there as the turn began goes back with the folder.
    rels.extend(start.before.keys().filter(|rel| below(rel)).cloned());
    rels.retain(|rel| !links.contains(rel));
    without_links(wc, &links, || {
        let planned = rewind(wc, start, dir, &rels)?;
        put_back(wc, planned, before, saved)
    })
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
        if status.rel_path.starts_with(ASIDE) {
            continue;
        }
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
                staged_version: None,
            });
        }
    }
    Ok((out, missing))
}

/// The unversioned files among `files`: their copies are saved after the others'.
fn untracked(files: &[FileStatus]) -> BTreeSet<String> {
    files.iter().filter(|s| s.unstaged == Some(ChangeKind::Untracked)).map(|s| s.rel_path.clone()).collect()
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
pub(crate) fn task_start(wc: &dyn Backend) -> IdeResult<CheckoutSnapshot> {
    let (files, missing) = read_status(wc)?;
    let untracked = untracked(&files);
    let mut before = stamped(files);
    before.extend(missing.into_iter().map(|rel| (format!("{MISSING}{rel}"), None)));
    Ok(CheckoutSnapshot { base: Some(wc.root().to_path_buf()), before, untracked, unknown: BTreeSet::new() })
}

/// The content of `path` as committed; `None` when it isn't (new, or unversioned).
fn base_entry(wc: &dyn Backend, path: &Path) -> IdeResult<Option<Entry>> {
    let Some(mut bytes) = wc.file_bytes_at(path, Some("BASE"))? else { return Ok(None) };
    // svn keeps a link as `link <target>` and, where it makes links, checks it out as one.
    // Elsewhere it is a plain file holding that text.
    let link =
        cfg!(unix) && bytes.starts_with(b"link ") && wc.file_mode_at(path, Some("BASE"))?.as_deref() == Some("120000");
    if link {
        bytes.drain(..b"link ".len());
    }
    Ok(Some(Entry::new(link, bytes)))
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
        // Asked in one go: an ignored tree in there would else cost a process a file.
        for file in wc.versioned_files(&path)?.into_iter().filter(|file| !is_folder(file)) {
            out.insert(worktree::rel_in(wc.root(), &file)?);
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
) -> IdeResult<Option<Entry>> {
    match before.get(rel) {
        Some(None) => Ok(None),
        Some(Some(_)) => saved.and_then(|dir| worktree::saved_copy(dir, rel)).map(Some).ok_or_else(|| {
            IdeError::invalid(format!(
                "{rel} as the task found it wasn't saved; roll it back in the Commit view instead"
            ))
        }),
        None if new.contains(rel) || below_absent(rel, before) => Ok(None),
        None => base_entry(wc, &wc.root().join(rel)),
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
            read_only: false,
            accept: None,
        };
        if is_folder(&path) {
            // A folder copied or moved here is one row.
            if let Some(kind) = status.and_then(|s| s.unstaged) {
                out.push(change(kind, (0, 0), moved_from));
            }
            continue;
        }
        let Some(now) = worktree::on_disk(&path, rel) else { continue };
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
        let bytes = |entry: &'_ Option<Entry>| entry.as_ref().map(|e| e.bytes.clone());
        let counts = worktree::line_stats(bytes(&compared).as_deref(), bytes(&now).as_deref());
        out.push(change(kind, counts, moved_from));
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
    Ok(then.map(|entry| worktree::decode(path, &entry.bytes)))
}

/// Pre-task content of `path` for recorded-change inspection in a non-Git working copy: returns
/// only the saved baseline copy when present (never fails on expired/missing checkpoints).
pub(crate) fn before_text(
    wc: &dyn Backend,
    path: &Path,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Option<String>> {
    let abs = worktree::normalize_lexical(path);
    let rel = worktree::rel_in(wc.root(), &abs)?;
    if matches!(before.get(&rel), Some(Some(_))) {
        return Ok(saved
            .and_then(|dir| worktree::saved_copy(dir, &rel))
            .filter(|entry| !entry.is_link())
            .map(|entry| worktree::decode(&abs, &entry.bytes)));
    }
    Ok(None)
}

/// Checks whether a pre-task saved copy exists for each `rel` in a non-Git working copy.
pub(crate) fn before_availability(
    rel_paths: &[String],
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> BTreeMap<String, bool> {
    rel_paths
        .iter()
        .map(|rel| {
            let has =
                matches!(before.get(rel), Some(Some(_))) && saved.is_some_and(|dir| worktree::has_saved_copy(dir, rel));
            (rel.clone(), has)
        })
        .collect()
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
        // Nothing below a link the turn made is copied: svn has it, for when the link goes. The
        // link itself is new only where svn has nothing.
        if let Some(link) = link_at(wc.root(), rel).filter(|link| !start.linked.contains(link)) {
            if link == *rel && !versioned(wc, &path)? {
                out.push((rel.clone(), None));
            }
            continue;
        }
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
        // What it was can't be told: recorded with no copy, so that it is refused rather than
        // read from `BASE` later.
        let (Some(now), Ok(then)) = (worktree::on_disk(&path, rel), then) else {
            out.push((rel.clone(), Some((0, 0))));
            continue;
        };
        if then == now {
            continue;
        }
        let stamp = match then {
            // Too large to copy, it is recorded all the same: with no copy, the file is refused
            // rather than taken from a later `BASE`.
            Some(entry) => {
                worktree::save_copy(into, rel, &entry)?;
                Some((entry.bytes.len() as u64, 0))
            }
            None => None,
        };
        out.push((rel.clone(), stamp));
    }
    Ok(out)
}

/// Captures one working-copy status pass for both task baseline and turn start.
pub(crate) fn capture_turn_snapshot(wc: &dyn Backend, cancel: Option<&CancellationToken>) -> IdeResult<TurnSnapshot> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let (files, missing) = read_status(wc)?;
    let untracked = untracked(&files);
    let linked = linked(wc.root(), &files);
    let before = stamped(files);
    let mut baseline_before = before.clone();
    baseline_before.extend(missing.iter().map(|rel| (format!("{MISSING}{rel}"), None)));
    Ok(TurnSnapshot {
        head: None,
        heads: BTreeMap::new(),
        snapshot: CheckoutSnapshot { base: Some(wc.root().to_path_buf()), before, untracked, unknown: BTreeSet::new() },
        missing,
        linked,
        baseline_before,
    })
}

/// Records the working copy as a turn starts, with copies of its changed files in `dir`.
pub(crate) fn start_turn(wc: &dyn Backend, dir: &Path, cancel: Option<&CancellationToken>) -> IdeResult<TurnStart> {
    let snap = capture_turn_snapshot(wc, cancel)?;
    let (saved, links) = worktree::save_checkpoint_copies_cancellable(
        wc.root(),
        &snap.snapshot.before,
        &snap.snapshot.untracked,
        dir,
        worktree::turn_copy_name,
        cancel,
    )?;
    Ok(TurnStart {
        before: snap.snapshot.before,
        saved,
        links,
        missing: snap.missing,
        linked: snap.linked,
        stamped: true,
        ..Default::default()
    })
}

/// The files that changed since the turn `start` began.
pub(crate) fn changed_in_turn(wc: &dyn Backend, start: &TurnStart) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    let files = status_files(wc)?;
    // A link the turn made may only show by what svn reads through it.
    let made = linked(wc.root(), &files);
    let mut changed = worktree::changed_between(&start.before, &stamped(files));
    changed.extend(made.difference(&start.linked).filter(|link| !start.before.contains_key(*link)).cloned());
    changed.sort();
    changed.dedup();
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
) -> IdeResult<Option<Entry>> {
    match worktree::saved_at_turn_start(rel, start, dir)? {
        Some(content) => Ok(content),
        None if new.contains(rel) => Ok(None),
        None => base_entry(wc, &wc.root().join(rel)),
    }
}

pub(crate) fn turn_reader<'a>(
    wc: &'a dyn Backend,
    start: &'a TurnStart,
    dir: &'a Path,
) -> IdeResult<impl Fn(&str) -> IdeResult<Option<Entry>> + 'a> {
    let new = new_here(&statuses_by_file(wc)?, &start.before);
    Ok(move |rel: &str| at_turn_start(wc, rel, start, dir, &new))
}

pub(crate) fn turn_changes(
    wc: &dyn Backend,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
) -> IdeResult<Vec<AgentChange>> {
    let new = new_here(&statuses_by_file(wc)?, &start.before);
    let existed = |rel: &str| start.before.get(rel).is_some_and(|stamp| stamp.is_some()) || !new.contains(rel);
    let mut out = worktree::compare_turn(wc.root(), changed, turn_reader(wc, start, dir)?, existed);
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
            read_only: false,
            accept: None,
        });
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

pub(crate) fn turn_text(wc: &dyn Backend, path: &Path, start: &TurnStart, dir: &Path) -> IdeResult<Option<String>> {
    let rel = worktree::rel_in(wc.root(), path)?;
    let then = at_turn_start(wc, &rel, start, dir, &new_here(&statuses_by_file(wc)?, &start.before))?;
    Ok(then.map(|entry| worktree::decode(path, &entry.bytes)))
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
        if path.is_symlink() && path.is_dir() && !start.linked.contains(rel) && versioned(wc, &path)? {
            return Err(IdeError::invalid(format!(
                "{rel} is now a link where there was a folder; roll it back in the Changes view first"
            )));
        }
        // A folder is only here when it was copied or moved to: not one to write.
        let content = match is_folder(&path) {
            true if start.before.contains_key(rel) => continue,
            true => None,
            false => then(rel)?,
        };
        let native = PathBuf::from(rel);
        out.push(PutBack { rel: rel.clone(), native, path, content, missing: false });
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
        .filter(|f| !worktree::under_link(&f.path, &f.native))
        .filter(|f| reverts.iter().any(|r| r.restores.as_ref().is_some_and(|name| within(&f.rel, name))))
        .map(|f| f.path.clone())
        .collect();
    // A folder that is there now is not written over.
    planned.retain(|f| !is_folder(&f.path));
    let removed: Vec<(PathBuf, PathBuf)> =
        planned.iter().filter(|f| f.content.is_none()).map(|f| (f.path.clone(), f.native.clone())).collect();
    let restamped = worktree::put_back(planned, before, saved)?;
    if !deleted.is_empty() {
        wc.files_deleted(&deleted)?;
    }
    // No folder is taken from behind a link.
    let removed: Vec<PathBuf> = removed
        .into_iter()
        .filter(|(path, native)| !worktree::under_link(path, native))
        .map(|(path, _)| path)
        .collect();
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
            let native = PathBuf::from(rel);
            out.push(PutBack { rel: rel.clone(), native, path, content, missing: false });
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
                } else if !before.contains_key(&status.rel_path) && base_entry(wc, &path)?.as_ref() == Some(content) {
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
    then: impl Fn(&str) -> IdeResult<Option<Entry>>,
) -> IdeResult<Vec<PutBack>> {
    let reverts = scheduled(wc, &planned, before)?;
    for rel in before.keys() {
        if reverts.iter().any(|r| r.restores.as_ref().is_some_and(|name| within(rel, name)))
            && !planned.iter().any(|f| &f.rel == rel)
        {
            let path = wc.root().join(rel);
            let (native, content) = (PathBuf::from(rel), then(rel)?);
            planned.push(PutBack { rel: rel.clone(), native, path, content, missing: false });
        }
    }
    planned.retain(|f| !reverts.iter().any(|r| r.removes.as_ref().is_some_and(|d| &f.rel != d && within(&f.rel, d))));
    for file in &mut planned {
        file.missing = missing.contains(&file.rel);
    }
    // Before anything is reverted or written.
    worktree::check_links(&planned)?;
    Ok(planned)
}

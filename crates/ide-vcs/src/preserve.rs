//! Local changes put aside around checkout, merge, rebase and pull, and brought back once the
//! operation is over: staged changes as staged (git's `--autostash` brings everything
//! back unstaged). An operation that stops on conflicts keeps them aside until it is
//! continued, skipped, aborted or concluded by a commit.

use crate::cli::{self, run};
use crate::shelf::SavedShelves;
use crate::write::{drop_restored_stash, selected_stash_index, unmerged_paths};
use crate::{Repo, Stash};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

/// `.git/<MARKER>` holds the saved entry to restore. Older versions stored only a stash commit id.
const MARKER: &str = "openidea-saved-changes";
/// `.git/<DELETED>` lists the [`deleted_files`] of the saved entry and, ending in `/`, the
/// folders above them that existed, NUL-separated.
const DELETED: &str = "openidea-saved-deletions";
const NOT_RESTORED: &str = "Local changes were not restored.";
/// Where the changes that were not restored wait; the UI offers to show them.
const SAVED_TO_SHELF: &str = "Your uncommitted changes were saved to the shelf.";
const SAVED_TO_STASH: &str = "Your uncommitted changes were saved to the Git stash.";

/// A failure to apply saved changes, which therefore stay where they were saved.
fn not_restored(error: IdeError) -> IdeError {
    IdeError { message: format!("{NOT_RESTORED}\n{}", error.message), ..error }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Saved {
    Shelves(SavedShelves),
    Shelf { directory: PathBuf, entry: String, snapshot: String },
    Stash(Stash),
}

/// Saves the local changes of tracked files, if any.
pub(crate) fn save(r: &Repo, message: &str) -> IdeResult<()> {
    let _stash_lock = crate::write::lock_stashes(r)?;
    save_locked(r, message).map(|_| ())
}

/// Whether an operation waits for its conflicts. A bisect only moves HEAD and keeps nothing in the index.
fn stopped_operation(r: &Repo) -> IdeResult<bool> {
    Ok(r.operation()?.is_some_and(|operation| operation != "bisect"))
}

fn save_locked(r: &Repo, message: &str) -> IdeResult<Option<Saved>> {
    // Stashing staged conflict resolutions resets the index and can erase MERGE_HEAD.
    if stopped_operation(r)? {
        return Err(IdeError::invalid("Another Git operation is in progress."));
    }
    if r.git_dir.join(MARKER).exists() {
        // Changes saved by an operation still in progress stay where they are; those of
        // one concluded outside the IDE come back first.
        restore_saved(r, None)?;
        if r.git_dir.join(MARKER).exists() {
            return Ok(None);
        }
    }
    if run(r.root(), &["status", "--porcelain", "--untracked-files=no"], None)?.stdout_str().trim().is_empty() {
        return Ok(None);
    }
    let mut deleted = deleted_files(r)?;
    // The stash removes a folder that only held such files: it was there before.
    deleted.extend(existing_folders(r, &deleted));
    let Some(stash) = stash_local_changes(r, message)? else { return Ok(None) };
    let deleted_list = r.git_dir.join(DELETED);
    if deleted.is_empty() {
        if let Err(error) = remove_saved_deletions(&deleted_list) {
            return Err(rolled_back(error, restore_entry(r, Saved::Stash(stash), false)));
        }
    } else if let Err(error) = std::fs::write(&deleted_list, deleted.join("\0")) {
        return Err(rolled_back(error.into(), restore_entry(r, Saved::Stash(stash), false)));
    }
    let saved = Saved::Stash(stash);
    if let Err(error) = write_marker(r, &saved) {
        return Err(rolled_back(error, restore_entry(r, saved, false)));
    }
    let options = r.automatic_shelf.read().unwrap_or_else(|poison| poison.into_inner()).clone();
    let (Some(options), Saved::Stash(stash)) = (options, &saved) else { return Ok(Some(saved)) };
    let shelves = match crate::shelf::capture_stash(r, options, message, stash) {
        Ok(shelves) => Saved::Shelves(shelves),
        Err(error) => return Err(rolled_back(error, restore_entry(r, saved, false))),
    };
    if let Err(error) = write_marker(r, &shelves) {
        if let Saved::Shelves(entries) = &shelves {
            entries.discard();
        }
        return Err(rolled_back(error, restore_entry(r, saved, false)));
    }
    if let Err(error) = selected_stash_index(r, stash)
        .and_then(|index| index.map_or(Ok(()), |index| crate::write::stash_drop(r, index)))
    {
        return Err(rolled_back(error, restore_entry(r, shelves, false)));
    }
    Ok(Some(shelves))
}

/// The error that stopped saving, with the rollback's error when that failed too.
fn rolled_back<T>(error: IdeError, rollback: IdeResult<T>) -> IdeError {
    match rollback {
        Ok(_) => error,
        Err(rollback) => IdeError::invalid(format!("{}\n{}", error.message, rollback.message)),
    }
}

fn write_marker(r: &Repo, saved: &Saved) -> IdeResult<()> {
    #[cfg(test)]
    if tests::fail_marker_write() {
        return Err(IdeError::internal("injected marker write failure"));
    }
    let saved = serde_json::to_vec(saved).map_err(|e| IdeError::internal(e.to_string()))?;
    let mut temporary = tempfile::NamedTempFile::new_in(&r.git_dir)?;
    temporary.write_all(&saved)?;
    ide_core::replace::persist(temporary, &r.git_dir.join(MARKER))?;
    Ok(())
}

fn remove_saved_deletions(path: &Path) -> IdeResult<()> {
    #[cfg(test)]
    if tests::fail_deleted_list_removal() {
        return Err(IdeError::internal("injected deleted-list removal failure"));
    }
    remove_if_exists(path)
}

/// Separates a failed switch from a failed restore after a successful switch.
pub(crate) fn checkout(
    r: &Repo,
    message: &str,
    switch: impl FnOnce() -> IdeResult<()>,
) -> IdeResult<IdeResult<Vec<String>>> {
    let _stash_lock = crate::write::lock_stashes(r)?;
    let saved = save_locked(r, message)?.ok_or_else(|| {
        IdeError::invalid(if r.git_dir.join(MARKER).exists() {
            "Local changes from an unfinished Git operation are still put aside. Finish or abort it first."
        } else {
            "could not save the local changes"
        })
    })?;
    let switched = switch();
    if switched.is_ok()
        && matches!(&saved, Saved::Shelves(shelves) if shelves.batch.as_deref().is_some_and(crate::shelf::is_active_batch))
    {
        return Ok(Ok(Vec::new()));
    }
    let restored = restore_entry(r, saved, switched.is_ok());
    match (switched, restored) {
        (Ok(()), restored) => Ok(restored),
        (Err(switch), Err(restore)) => Err(IdeError::invalid(format!("{}\n{}", switch.message, restore.message))),
        (Err(error), Ok(_)) => Err(error),
    }
}

/// `message` with no-break spaces, which look the same and need no quotes on a Windows command line.
/// Some endpoint security software (UniAccess) throws in the process that starts a command with a
/// quoted argument, which ends the IDE (#14373).
fn unquoted(message: &str) -> String {
    if cfg!(windows) { message.replace(' ', "\u{a0}") } else { message.to_owned() }
}

// The caller holds the common stash lock until the new entry is identified.
fn stash_local_changes(r: &Repo, message: &str) -> IdeResult<Option<Stash>> {
    let previous = r.stashes()?.into_iter().next();
    let output = run(r.root(), &["stash", "push", "-m", &unquoted(message)], None)?.stdout_str();
    // A stash that succeeds without a new entry found nothing it saves: the status above also
    // lists submodules at another commit or with changes inside, which a stash leaves in place.
    if output.lines().any(|line| line == "No local changes to save") {
        return Ok(None);
    }
    crate::conflict_resolution::clear_restore_conflicts(r);
    let error = || IdeError::invalid("Could not identify the stash containing the saved local changes");
    let message = output
        .lines()
        .find_map(|line| line.strip_prefix("Saved working directory and index state "))
        .ok_or_else(error)?;
    let mut matches = r
        .stashes()?
        .into_iter()
        .take_while(|stash| previous.as_ref().is_none_or(|prev| !prev.same_entry(stash)))
        .filter(|stash| stash.message == message);
    let stash = matches.next().ok_or_else(error)?;
    if matches.next().is_some() {
        return Err(error());
    }
    Ok(Some(stash))
}

fn apply_snapshot(r: &Repo, snapshot: &str, allow_unstaged: bool) -> IdeResult<Vec<String>> {
    let with_index = ["stash", "apply", "-q", "--index", snapshot];
    let mut out = cli::run_raw(r.root(), &with_index, None)?;
    if out.code != Some(0) {
        let conflicts = unmerged_paths(r)?;
        if !conflicts.is_empty() {
            return Ok(conflicts);
        }
        if !allow_unstaged {
            return Err(not_restored(cli::failure(&with_index, &out.stderr, &out.stdout, out.code)));
        }
        let staged = merge_saved_index(r, snapshot).unwrap_or_else(|error| {
            tracing::debug!(%error, "cannot merge saved index");
            None
        });
        let args = ["stash", "apply", "-q", snapshot];
        out = cli::run_raw(r.root(), &args, None)?;
        if out.code != Some(0) {
            let conflicts = unmerged_paths(r)?;
            return if conflicts.is_empty() {
                Err(not_restored(cli::failure(&args, &out.stderr, &out.stdout, out.code)))
            } else {
                Ok(conflicts)
            };
        }
        if let Some((before, merged)) = staged {
            // Update only the index, keeping unrelated entries and the merged working copy.
            run(r.root(), &["read-tree", "-m", "-i", &before, &merged], None)?;
        }
    }
    Ok(Vec::new())
}

/// Staged files deleted from the working tree. A stash records no such deletion when HEAD lacks
/// the path (`AD`, `RD`): its working tree keeps the staged file, which comes back on restore.
fn deleted_files(r: &Repo) -> IdeResult<Vec<String>> {
    let out = run(r.root(), &["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z"], None)?;
    Ok(out.stdout_str().split('\0').filter(|p| !p.is_empty()).map(str::to_owned).collect())
}

/// Folders above [`deleted_files`] that exist, relative and ending in `/`.
fn existing_folders(r: &Repo, gone: &[String]) -> Vec<String> {
    gone.iter()
        .flat_map(|path| path.match_indices('/').map(move |(end, _)| &path[..=end]))
        .filter(|folder| r.abs_path(folder).is_dir())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

/// The stash apply itself can remove an empty directory when replaying a tracked deletion.
/// Parents come first. Stop at a file or symlink the operation put in place of a directory.
fn restore_folders(r: &Repo, folders: &BTreeSet<PathBuf>) -> IdeResult<()> {
    let mut directories = HashSet::from([r.root()]);
    for folder in folders {
        if !folder.parent().is_some_and(|parent| directories.contains(parent)) {
            continue;
        }
        match std::fs::create_dir(folder) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if !std::fs::symlink_metadata(folder)?.is_dir() {
                    continue;
                }
            }
            Err(error) => return Err(error.into()),
        }
        directories.insert(folder.as_path());
    }
    Ok(())
}

/// The restored [`deleted_files`] that came back on disk are deleted again, unless the operation
/// changed the path, or the index entry or file differs from the saved index.
fn delete_again(r: &Repo, snapshot: &str, gone: &[String], existing: &BTreeSet<PathBuf>) -> IdeResult<()> {
    if gone.is_empty() {
        return Ok(());
    }
    let base = format!("{snapshot}^1");
    let saved_index = format!("{snapshot}^2");
    let names = |args: &[&str], paths: &[String]| -> IdeResult<HashSet<String>> {
        let mut full = vec!["--literal-pathspecs"];
        full.extend_from_slice(args);
        full.extend(["--name-only", "--no-renames", "-z", "--"]);
        let out = cli::run_paths(r.root(), &full, paths)?;
        Ok(out.stdout_str().split('\0').filter(|p| !p.is_empty()).map(str::to_owned).collect())
    };
    let keep: HashSet<String> = [
        names(&["diff", "--no-ext-diff", &base, "HEAD"], gone)?,
        names(&["diff", "--no-ext-diff", "--cached", &saved_index], gone)?,
        // Also lists a path whose file is missing, which leaves nothing to delete.
        names(&["diff", "--no-ext-diff", &saved_index], gone)?,
    ]
    .into_iter()
    .flatten()
    .collect();
    for path in gone.iter().filter(|path| !keep.contains(*path)) {
        let file = r.abs_path(path);
        std::fs::remove_file(&file)?;
        // A folder the restore created for the deleted files only does not stay behind empty.
        let mut dir = file.parent();
        while let Some(parent) = dir.filter(|dir| *dir != r.root() && !existing.contains(*dir)) {
            if std::fs::remove_dir(parent).is_err() {
                break;
            }
            dir = parent.parent();
        }
    }
    Ok(())
}

/// `stash apply --index` applies a patch without a three-way fallback. The patch
/// can fail on context even when both the staged and working changes merge cleanly.
fn merge_saved_index(r: &Repo, snapshot: &str) -> IdeResult<Option<(String, String)>> {
    let base = format!("{snapshot}^1");
    let saved = format!("{snapshot}^2");
    let patch = crate::patch::shelf_tree_patch_with_prefix(r, &base, &saved, "")?;
    if patch.is_empty() {
        return Ok(None);
    }
    let before = run(r.root(), &["write-tree"], None)?.stdout_str().trim().to_owned();
    let index = cli::TempIndex::new(r);
    let env = index.env();
    cli::run_env(r.root(), &["read-tree", &before], None, &env)?;
    let apply = [&crate::patch::APPLY[..], &["--cached", "--3way", "-"]].concat();
    cli::run_env(r.root(), &apply, Some(patch.as_bytes()), &env)?;
    let merged = cli::run_env(r.root(), &["write-tree"], None, &env)?.stdout_str().trim().to_owned();
    Ok((before != merged).then_some((before, merged)))
}

fn remove_if_exists(path: &Path) -> IdeResult<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn restore_entry(r: &Repo, saved: Saved, allow_unstaged: bool) -> IdeResult<Vec<String>> {
    let deleted_list = r.git_dir.join(DELETED);
    let record = match std::fs::read(&deleted_list) {
        Ok(record) => record,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    let (folders, deleted): (Vec<_>, Vec<_>) = String::from_utf8_lossy(&record)
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
        .partition(|path| path.ends_with('/'));
    let snapshot = match &saved {
        Saved::Stash(stash) => &stash.id,
        Saved::Shelf { snapshot, .. } => snapshot,
        Saved::Shelves(shelves) => &shelves.snapshot,
    };
    // A restore that did not run keeps the record along with the saved changes.
    let conflicts = restore_entry_files(r, &saved, allow_unstaged)?;
    remove_if_exists(&r.git_dir.join(MARKER))?;
    // With conflicts elsewhere, the other files were still restored.
    let deleted: Vec<String> = deleted.into_iter().filter(|path| !conflicts.contains(path)).collect();
    let existing = folders
        .iter()
        .filter(|folder| Path::new(folder).components().all(|part| matches!(part, Component::Normal(_))))
        .map(|folder| r.abs_path(folder.trim_end_matches('/')))
        .collect();
    if let Err(error) = delete_again(r, snapshot, &deleted, &existing).and_then(|()| restore_folders(r, &existing)) {
        tracing::warn!(%error, "could not restore the deleted files and their folders");
    }
    remove_if_exists(&deleted_list)?;
    if conflicts.is_empty()
        && let Saved::Stash(stash) = saved
    {
        drop_restored_stash(r, &stash)?;
    }
    Ok(conflicts)
}

fn restore_entry_files(r: &Repo, saved: &Saved, allow_unstaged: bool) -> IdeResult<Vec<String>> {
    restore_saved_files(r, saved, allow_unstaged).map_err(|error| saved_to(saved, error))
}

/// A restore failure also says where the changes are, so they can be found and brought back.
fn saved_to(saved: &Saved, error: IdeError) -> IdeError {
    if !error.message.starts_with(NOT_RESTORED) {
        return error;
    }
    let place = if matches!(saved, Saved::Stash(_)) { SAVED_TO_STASH } else { SAVED_TO_SHELF };
    IdeError { message: error.message.replacen(NOT_RESTORED, &format!("{NOT_RESTORED} {place}"), 1), ..error }
}

fn restore_saved_files(r: &Repo, saved: &Saved, allow_unstaged: bool) -> IdeResult<Vec<String>> {
    match saved {
        Saved::Stash(stash) => apply_snapshot(r, &stash.id, allow_unstaged),
        Saved::Shelf { directory, entry, snapshot } => {
            let restored = restore_shelf(r, directory, entry, snapshot, allow_unstaged);
            if restored.as_ref().is_ok_and(|files| !files.is_empty()) {
                crate::conflict_resolution::record_conflicts(
                    r,
                    crate::conflict_resolution::RestoreConflict::AutomaticShelf,
                );
            }
            restored
        }
        Saved::Shelves(shelves) => {
            let restored = restore_shelves(r, shelves, allow_unstaged);
            if restored.is_ok() {
                shelves.remove_archive();
            }
            if restored.as_ref().is_ok_and(|files| !files.is_empty()) {
                crate::conflict_resolution::record_conflicts(
                    r,
                    crate::conflict_resolution::RestoreConflict::AutomaticShelf,
                );
            }
            restored
        }
    }
}

fn restore_shelves(r: &Repo, shelves: &SavedShelves, allow_unstaged: bool) -> IdeResult<Vec<String>> {
    let pending = shelves.pending()?;
    if pending.is_empty() {
        return Ok(Vec::new());
    }
    let owned: Vec<_> = pending.iter().map(|entry| crate::patch::parse_patch(&entry.patch)).collect();
    if owned.iter().any(Vec::is_empty) {
        return Err(IdeError::invalid("no file changes found in the patch"));
    }
    shelves.unpack(r)?;
    let conflicts = if pending.len() == shelves.entries.len() && pending.iter().all(|entry| entry.intact) {
        apply_snapshot(r, &shelves.snapshot, allow_unstaged)?
    } else {
        let patch: String = pending.iter().map(|entry| entry.patch.as_str()).collect();
        restore_selected(r, &shelves.snapshot, &patch, &shelves.prefix, allow_unstaged)?
    };
    let local = |file: &crate::PatchFile| file.path.strip_prefix(&shelves.prefix).unwrap_or(&file.path).to_owned();
    let owned: Vec<_> = owned.iter().map(|files| files.iter().map(local).collect::<Vec<_>>()).collect();
    // A rename conflict may have a path that does not appear in any original shelf.
    if conflicts.iter().all(|path| owned.iter().flatten().any(|file| file == path)) {
        for (entry, files) in pending.iter().zip(owned) {
            if files.iter().all(|file| !conflicts.contains(file)) {
                crate::shelf::sync_restored(r.root(), files.iter().map(String::as_str))?;
                crate::shelf::delete(&shelves.directory, &entry.id)?;
            }
        }
    }
    Ok(conflicts)
}

/// Keep the index state of the remaining files when a shelf or some of its paths were removed.
fn restore_selected(
    r: &Repo,
    snapshot: &str,
    patch: &str,
    prefix: &str,
    allow_unstaged: bool,
) -> IdeResult<Vec<String>> {
    let base = format!("{snapshot}^1");
    let working = crate::patch::shelf_tree_patch_with_prefix(r, &base, snapshot, prefix)?;
    let staged = crate::patch::shelf_tree_patch_with_prefix(r, &base, &format!("{snapshot}^2"), prefix)?;
    let originals: HashMap<_, _> = crate::patch::sections(&staged)
        .into_iter()
        .chain(crate::patch::sections(&working))
        .map(|(section, file)| (file.path, section))
        .collect();
    let selected = crate::patch::sections(patch);
    if selected.iter().any(|(section, file)| originals.get(&file.path) != Some(section)) {
        return Ok(crate::patch::apply_with_prefix(r, patch, prefix).map_err(not_restored)?.conflicts);
    }
    let paths: HashSet<_> = selected.into_iter().map(|(_, file)| file.path).collect();
    let select = |source: &str| -> String {
        crate::patch::sections(source)
            .into_iter()
            .filter(|(_, file)| paths.contains(&file.path))
            .map(|(section, _)| section)
            .collect()
    };
    let indexed = snapshot_tree(r, &base, &select(&staged), prefix)?;
    let worktree = snapshot_tree(r, &base, &select(&working), prefix)?;
    let message = unquoted("Saved local changes");
    let commit = |tree: &str, parents: &[&str]| -> IdeResult<String> {
        let mut args = vec![
            "-c",
            "user.name=OpenIDEA",
            "-c",
            "user.email=openidea@localhost",
            "commit-tree",
            tree,
            "--no-gpg-sign",
            "-m",
            &message,
        ];
        for parent in parents {
            args.extend(["-p", parent]);
        }
        Ok(run(r.root(), &args, None)?.stdout_str().trim().to_owned())
    };
    let indexed = commit(&indexed, &[&base])?;
    let snapshot = commit(&worktree, &[&base, &indexed])?;
    apply_snapshot(r, &snapshot, allow_unstaged)
}

fn snapshot_tree(r: &Repo, base: &str, patch: &str, prefix: &str) -> IdeResult<String> {
    let index = cli::TempIndex::new(r);
    let env = index.env();
    cli::run_env(r.root(), &["read-tree", base], None, &env)?;
    if !patch.is_empty() {
        let strip = crate::patch::strip_option(prefix);
        let mut args = crate::patch::APPLY.to_vec();
        args.extend(strip.as_deref());
        args.extend(["--cached", "-"]);
        cli::run_env(r.root(), &args, Some(patch.as_bytes()), &env)?;
    }
    Ok(cli::run_env(r.root(), &["write-tree"], None, &env)?.stdout_str().trim().to_owned())
}

fn restore_shelf(
    r: &Repo,
    directory: &std::path::Path,
    entry: &str,
    snapshot: &str,
    allow_unstaged: bool,
) -> IdeResult<Vec<String>> {
    match crate::shelf::pending_snapshot(directory, entry, snapshot)? {
        None => Ok(Vec::new()),
        Some(false) => Ok(crate::shelf::unshelve(r, directory, entry, true).map_err(not_restored)?.conflicts),
        Some(true) => {
            crate::shelf::materialize_snapshot(r, directory, entry)?;
            let conflicts = apply_snapshot(r, snapshot, allow_unstaged)?;
            if conflicts.is_empty() {
                let files = crate::patch::parse_patch(&crate::shelf::patch_of(directory, entry)?);
                crate::shelf::sync_restored(r.root(), files.iter().map(|file| file.path.as_str()))?;
                crate::shelf::delete(directory, entry)?;
            }
            Ok(conflicts)
        }
    }
}

/// Brings the saved changes back once no operation is in progress. Fails when they come
/// back with conflicts (they then also stay in the stash).
pub(crate) fn restore(r: &Repo) -> IdeResult<()> {
    restore_locked(r, None)
}

pub(crate) fn finish_batch(r: &Repo, batch: &str) -> IdeResult<()> {
    restore_locked(r, Some(batch))
}

fn restore_locked(r: &Repo, batch: Option<&str>) -> IdeResult<()> {
    if !r.git_dir.join(MARKER).exists() {
        return Ok(());
    }
    let _stash_lock = crate::write::lock_stashes(r)?;
    restore_saved(r, batch)
}

fn restore_saved(r: &Repo, batch: Option<&str>) -> IdeResult<()> {
    let marker = r.git_dir.join(MARKER);
    let saved = match std::fs::read_to_string(&marker) {
        Ok(saved) => saved,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if stopped_operation(r)? || !unmerged_paths(r)?.is_empty() {
        return Ok(());
    }
    let saved = saved.trim();
    let parsed = if saved.starts_with('{') {
        Some(serde_json::from_str::<Saved>(saved).map_err(|e| IdeError::internal(e.to_string()))?)
    } else {
        None
    };
    let saved_batch = match &parsed {
        Some(Saved::Shelves(shelves)) => shelves.batch.as_deref(),
        _ => None,
    };
    let restore = match batch {
        Some(batch) => saved_batch == Some(batch),
        None => !saved_batch.is_some_and(crate::shelf::is_active_batch),
    };
    if !restore {
        return Ok(());
    }
    let saved = match parsed {
        Some(Saved::Stash(stash)) => selected_stash_index(r, &stash)?.map(|_| Saved::Stash(stash)),
        Some(shelf) => Some(shelf),
        None => {
            let mut matches = r.stashes()?.into_iter().filter(|stash| stash.id == saved);
            let stash = matches.next();
            if matches.next().is_some() {
                return Err(IdeError::invalid("Could not identify the stash containing the saved local changes"));
            }
            stash.map(Saved::Stash)
        }
    };
    let Some(saved) = saved else {
        std::fs::remove_file(marker)?;
        return Ok(());
    };
    let message = match &saved {
        Saved::Stash(_) => "local changes were restored with conflicts; resolve them (a copy stays in the stash)",
        Saved::Shelf { .. } | Saved::Shelves(_) => {
            "Local changes were restored with conflicts. A copy stays on the Shelf."
        }
    };
    if !restore_entry(r, saved, true)?.is_empty() {
        return Err(IdeError::invalid(message));
    }
    Ok(())
}

/// Runs `op` with the local changes put aside, and brings them back if it finished.
pub(crate) fn around<T>(r: &Repo, message: &str, op: impl FnOnce() -> IdeResult<T>) -> IdeResult<T> {
    save(r, message)?;
    let result = op();
    with_restored(result, restore(r))
}

/// `result` of an operation run with the local changes put aside, then `restored`: a failed
/// operation must not hide local changes it could not bring back (#11730).
pub(crate) fn with_restored<T>(result: IdeResult<T>, restored: IdeResult<()>) -> IdeResult<T> {
    match (result, restored) {
        (Ok(value), restored) => restored.map(|()| value),
        (Err(error), Ok(())) => Err(error),
        // Keeps the operation's kind; a cancelled one stays quiet, and the next operation
        // reports what is still put aside.
        (Err(error), Err(restore)) => {
            Err(IdeError { message: format!("{}\n{}", error.message, restore.message), ..error })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::path::Path;
    use std::process::Command;

    thread_local! {
        static FAIL_MARKER_WRITE: Cell<bool> = const { Cell::new(false) };
        static FAIL_DELETED_LIST_REMOVAL: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn fail_marker_write() -> bool {
        FAIL_MARKER_WRITE.with(Cell::get)
    }

    pub(super) fn fail_deleted_list_removal() -> bool {
        FAIL_DELETED_LIST_REMOVAL.with(Cell::get)
    }

    struct FailGuard;

    impl FailGuard {
        fn marker_write() -> Self {
            FAIL_MARKER_WRITE.with(|flag| flag.set(true));
            Self
        }

        fn deleted_list_removal() -> Self {
            FAIL_DELETED_LIST_REMOVAL.with(|flag| flag.set(true));
            Self
        }
    }

    impl Drop for FailGuard {
        fn drop(&mut self) {
            FAIL_MARKER_WRITE.with(|flag| flag.set(false));
            FAIL_DELETED_LIST_REMOVAL.with(|flag| flag.set(false));
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(dir)
            .args(["-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo_with_local_change() -> (tempfile::TempDir, Repo) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("file.txt"), "base\n").unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", "base"]);
        std::fs::write(dir.join("file.txt"), "changed\n").unwrap();
        let repo = Repo::discover(dir).unwrap().expect("repository found");
        repo.set_execution_allowed(true);
        (tmp, repo)
    }

    fn assert_local_changes_restored(repo: &Repo, dir: &Path) {
        assert_eq!(std::fs::read_to_string(dir.join("file.txt")).unwrap(), "changed\n");
        assert!(repo.stashes().unwrap().is_empty(), "stash should be dropped after rollback");
        assert!(!repo.git_dir.join(MARKER).exists());
    }

    #[test]
    fn a_restore_failure_says_where_the_changes_wait() {
        let shelf = Saved::Shelf { directory: PathBuf::from("shelf"), entry: "e".into(), snapshot: "s".into() };
        let error = saved_to(&shelf, not_restored(IdeError::invalid("would be overwritten")));
        assert_eq!(error.message, format!("{NOT_RESTORED} {SAVED_TO_SHELF}\nwould be overwritten"));
        let other = saved_to(&shelf, IdeError::invalid("index.lock exists"));
        assert_eq!(other.message, "index.lock exists");
    }

    /// The message `unquoted` gives on Windows.
    #[test]
    fn a_stash_with_no_break_spaces_in_its_message_is_found_and_restored() {
        let (tmp, repo) = repo_with_local_change();
        let message = "Local\u{a0}changes\u{a0}saved\u{a0}before\u{a0}update";
        save(&repo, message).unwrap();
        assert_eq!(repo.stashes().unwrap()[0].message, format!("On main: {message}"));
        assert_eq!(std::fs::read_to_string(tmp.path().join("file.txt")).unwrap(), "base\n");
        restore(&repo).unwrap();
        assert_local_changes_restored(&repo, tmp.path());
    }

    #[test]
    fn failed_marker_write_after_stash_restores_local_changes() {
        let (tmp, repo) = repo_with_local_change();
        let _scope = repo.execution_scope();
        let _fail = FailGuard::marker_write();
        let error = save(&repo, "Local changes saved before checkout").expect_err("marker write fails");
        assert!(error.message.contains("injected marker write failure"), "{}", error.message);
        assert_local_changes_restored(&repo, tmp.path());
    }

    #[test]
    fn failed_deleted_list_removal_after_stash_restores_local_changes() {
        let (tmp, repo) = repo_with_local_change();
        let _scope = repo.execution_scope();
        let _fail = FailGuard::deleted_list_removal();
        let error = save(&repo, "Local changes saved before checkout").expect_err("deleted-list removal fails");
        assert!(error.message.contains("injected deleted-list removal failure"), "{}", error.message);
        assert_local_changes_restored(&repo, tmp.path());
    }

    /// Something rewrites a file the operation put aside, so the saved changes no longer apply.
    fn rewrite_and_fail(dir: &Path, kind: ide_core::error::ErrorKind) -> IdeResult<()> {
        std::fs::write(dir.join("file.txt"), "rewritten\n").unwrap();
        Err(IdeError::new(kind, "merge refused"))
    }

    #[test]
    fn local_changes_a_failed_operation_could_not_restore_are_reported() {
        let (tmp, repo) = repo_with_local_change();
        let _scope = repo.execution_scope();
        let error = around(&repo, "Local changes saved before update", || {
            rewrite_and_fail(tmp.path(), ide_core::error::ErrorKind::Cancelled)
        })
        .expect_err("the operation fails");
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        assert!(error.message.contains("merge refused"), "{}", error.message);
        assert!(error.message.contains(NOT_RESTORED), "{}", error.message);
        assert!(error.message.contains(SAVED_TO_STASH), "{}", error.message);
        // Nothing is lost: the saved changes wait for the next operation.
        assert!(repo.git_dir.join(MARKER).exists());
        assert_eq!(repo.stashes().unwrap().len(), 1);

        // The next operation says why it stops instead of a bare Git refusal.
        let mut ran = false;
        let error = around(&repo, "Local changes saved before update", || {
            ran = true;
            Ok(())
        })
        .expect_err("the saved changes still do not apply");
        assert!(!ran, "the next operation ran without putting the local changes aside");
        assert!(error.message.contains(NOT_RESTORED), "{}", error.message);

        // Restored by hand: the record goes with the stash.
        git(tmp.path(), &["checkout", "--", "file.txt"]);
        git(tmp.path(), &["stash", "pop", "-q"]);
        restore(&repo).unwrap();
        assert!(!repo.git_dir.join(MARKER).exists());
        assert_eq!(std::fs::read_to_string(tmp.path().join("file.txt")).unwrap(), "changed\n");
    }

    #[test]
    fn a_restore_failure_follows_the_operation_result() {
        use ide_core::error::ErrorKind;
        let fail = |kind, message: &str| -> IdeResult<()> { Err(IdeError::new(kind, message)) };
        assert_eq!(with_restored(Ok(1), Ok(())).unwrap(), 1);
        let error = with_restored(Ok(1), fail(ErrorKind::InvalidInput, "restore")).unwrap_err();
        assert_eq!((error.kind, error.message.as_str()), (ErrorKind::InvalidInput, "restore"));
        let error = with_restored::<()>(fail(ErrorKind::Io, "op"), Ok(())).unwrap_err();
        assert_eq!((error.kind, error.message.as_str()), (ErrorKind::Io, "op"));
        let error =
            with_restored::<()>(fail(ErrorKind::Io, "op"), fail(ErrorKind::InvalidInput, "restore")).unwrap_err();
        assert_eq!((error.kind, error.message.as_str()), (ErrorKind::Io, "op\nrestore"));
    }
}

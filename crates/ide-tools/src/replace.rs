//! Reinstalling in place without losing the working copy. A tool's folder is moved aside to
//! `.previous-<name>` and the new version is installed at the final path (staging is not an
//! option: venvs and the gem and .NET wrappers hold absolute paths). The manifest every
//! installer writes last tells a finished install from an interrupted one.

use crate::{LOCKED_RETRIES, MANIFEST, is_locked, move_aside, partial, registry, retry_while_locked};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::fs::{File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

const PREVIOUS: &str = ".previous-";
const REMOVING: &str = ".removing-";

pub(crate) fn previous_dir(root: &Path, name: &str) -> PathBuf {
    root.join(format!("{PREVIOUS}{name}"))
}

/// The previous copy while a reinstall runs. Unless committed, `Drop` puts it back.
pub(crate) struct Replacement {
    dest: PathBuf,
    aside: PathBuf,
    moved: bool,
    finished: bool,
}

impl Replacement {
    pub(crate) fn begin(root: &Path, name: &str, cancel: &CancellationToken) -> IdeResult<Self> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let (dest, aside) = (root.join(name), previous_dir(root, name));
        let moved = dest.exists();
        if moved {
            // Only a superseded copy `discard` could not rename can still be here: `recover`
            // ran first, and `dest` holds the newer one.
            let _ = std::fs::remove_dir_all(&aside);
            move_aside(&dest, &aside, cancel)?;
        }
        Ok(Self { dest, aside, moved, finished: false })
    }

    /// The new copy is complete: the previous one is no longer needed.
    pub(crate) fn commit(mut self) {
        self.finished = true;
        if self.moved
            && let Some(root) = self.dest.parent()
        {
            discard(root, &self.aside);
        }
    }

    /// Removes the unfinished install. `true`: the previous copy is back.
    pub(crate) fn rollback(mut self) -> IdeResult<bool> {
        self.finished = true;
        self.restore()
    }

    fn restore(&self) -> IdeResult<bool> {
        // A fresh token: the install's own is cancelled by now when that is why we are here.
        let aside = self.moved.then_some(self.aside.as_path());
        put_back(&self.dest, aside, &CancellationToken::new())?;
        Ok(self.moved)
    }
}

impl Drop for Replacement {
    fn drop(&mut self) {
        if !self.finished
            && let Err(error) = self.restore()
        {
            tracing::warn!(dir = ?self.dest, %error, "cannot put the previous install back");
        }
    }
}

/// Removes the unfinished `dest` and moves `aside` back there. `cancel` stops the retries.
fn put_back(dest: &Path, aside: Option<&Path>, cancel: &CancellationToken) -> IdeResult<()> {
    // The manifest goes first: if the rest cannot be removed, the folder still reads as
    // unfinished and the next `recover` completes the job.
    let manifest = dest.join(MANIFEST);
    match retry_while_locked(cancel, &LOCKED_RETRIES, is_locked, || std::fs::remove_file(&manifest)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    // Renaming is instant, while deleting a large half-installed tool would hold up the
    // start-up. Deleting in place is the fallback when the folder cannot be renamed.
    if let Some(root) = dest.parent() {
        discard(root, dest);
    }
    if dest.exists() {
        retry_while_locked(cancel, &LOCKED_RETRIES, is_locked, || std::fs::remove_dir_all(dest))?;
    }
    if let Some(aside) = aside {
        retry_while_locked(cancel, &LOCKED_RETRIES, is_locked, || std::fs::rename(aside, dest))?;
    }
    Ok(())
}

/// Settles what an interrupted install of `name` left behind. Call with [`lock_tool`] held.
/// Fails only when the previous copy could not be put back: it is then the only one.
pub(crate) fn recover(root: &Path, name: &str) -> IdeResult<()> {
    recover_with(root, name, &CancellationToken::new())
}

fn recover_with(root: &Path, name: &str, cancel: &CancellationToken) -> IdeResult<()> {
    let (dest, aside) = (root.join(name), previous_dir(root, name));
    if !aside.exists() {
        return Ok(());
    }
    if dest.join(MANIFEST).is_file() {
        discard(root, &aside);
        return Ok(());
    }
    put_back(&dest, Some(&aside), cancel)
}

/// Settles interrupted installs of every tool, at start-up, before language servers start.
/// Never waits for a locked file: the desktop app runs this on its main thread.
pub fn recover_interrupted_installs(tools_root: &Path) {
    partial::prune(tools_root);
    let Ok(entries) = std::fs::read_dir(tools_root) else { return };
    let no_retries = CancellationToken::new();
    no_retries.cancel();
    let mut removing = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else { continue };
        if file_name.starts_with(REMOVING) {
            removing.push(entry.path());
            continue;
        }
        let Some(name) = file_name.strip_prefix(PREVIOUS).filter(|name| registry::find(name).is_some()) else {
            continue;
        };
        // Without the lock another process may be installing right now.
        let Ok(lock) = lock_tool(tools_root, name) else { continue };
        if lock.0.is_none() {
            continue;
        }
        if let Err(error) = recover_with(tools_root, name, &no_retries) {
            tracing::warn!(tool = name, %error, "cannot recover the interrupted install");
        }
    }
    if !removing.is_empty() {
        std::thread::spawn(move || {
            for dir in removing {
                let _ = std::fs::remove_dir_all(dir);
            }
        });
    }
}

/// One process at a time installs or removes a tool: the desktop app, `openidea-server` and
/// the scheduler share the tools folder. The OS releases the lock of a process that dies.
/// `None` inside: the file system cannot lock.
pub(crate) struct ToolLock(Option<File>);

impl Drop for ToolLock {
    fn drop(&mut self) {
        // Explicitly: a child process being spawned may briefly share the descriptor.
        if let Some(file) = &self.0 {
            let _ = file.unlock();
        }
    }
}

pub(crate) fn lock_tool(root: &Path, name: &str) -> IdeResult<ToolLock> {
    // The lock files stay: removing one would let two processes lock different files.
    let dir = root.join(".locks");
    let file = std::fs::create_dir_all(&dir)
        .and_then(|()| File::options().create(true).truncate(false).read(true).write(true).open(dir.join(name)));
    let error = match file {
        Ok(file) => match file.try_lock() {
            Ok(()) => return Ok(ToolLock(Some(file))),
            Err(TryLockError::WouldBlock) => {
                return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{name} is already being installed")));
            }
            Err(TryLockError::Error(error)) => error,
        },
        Err(error) => error,
    };
    tracing::debug!(tool = name, %error, "installing without an inter-process lock");
    Ok(ToolLock(None))
}

/// Removes a superseded copy in the background: deleting a large tool takes a while. It is
/// renamed first, because anything left under `.previous-` may be restored and must be whole.
/// If the rename fails (Windows, a file in use) the copy stays for a later `recover`.
pub(crate) fn discard(root: &Path, dir: &Path) {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let Some(name) = dir.file_name().and_then(|n| n.to_str()) else { return };
    let name = name.strip_prefix(PREVIOUS).unwrap_or(name);
    let removing =
        root.join(format!("{REMOVING}{name}-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
    if std::fs::rename(dir, &removing).is_ok() {
        std::thread::spawn(move || {
            let _ = std::fs::remove_dir_all(removing);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, file: &str, manifest: bool) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(file), "").unwrap();
        if manifest {
            std::fs::write(dir.join(MANIFEST), "{}").unwrap();
        }
    }

    fn root_with_old_copy() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let (dest, aside) = (tmp.path().join("gopls"), previous_dir(tmp.path(), "gopls"));
        write(&dest, "old", true);
        (tmp, dest, aside)
    }

    fn assert_restored(dest: &Path, aside: &Path) {
        assert!(dest.join("old").exists() && dest.join(MANIFEST).exists());
        assert!(!dest.join("new").exists() && !aside.exists());
    }

    fn begin(root: &Path) -> Replacement {
        Replacement::begin(root, "gopls", &CancellationToken::new()).unwrap()
    }

    #[test]
    fn rollback_replaces_a_new_copy_that_already_has_a_manifest() {
        let (tmp, dest, aside) = root_with_old_copy();
        let replacement = begin(tmp.path());
        assert!(!dest.exists() && aside.join("old").exists());
        write(&dest, "new", true);
        assert!(replacement.rollback().unwrap());
        assert_restored(&dest, &aside);
    }

    #[test]
    fn a_cancelled_token_changes_nothing() {
        let (tmp, dest, aside) = root_with_old_copy();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = Replacement::begin(tmp.path(), "gopls", &cancel).err().unwrap();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert_restored(&dest, &aside);
    }

    #[test]
    fn dropping_an_unfinished_replacement_puts_the_previous_copy_back() {
        let (tmp, dest, aside) = root_with_old_copy();
        let replacement = begin(tmp.path());
        write(&dest, "new", false);
        drop(replacement);
        assert_restored(&dest, &aside);
    }

    #[test]
    fn commit_keeps_the_new_copy() {
        let (tmp, dest, aside) = root_with_old_copy();
        let replacement = begin(tmp.path());
        write(&dest, "new", true);
        replacement.commit();
        assert!(dest.join("new").exists() && !dest.join("old").exists() && !aside.exists());
    }

    #[test]
    fn recover_keeps_the_complete_copy() {
        // Without a previous copy there is nothing to settle, finished or not.
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("gopls");
        write(&dest, "new", false);
        recover(tmp.path(), "gopls").unwrap();
        assert!(dest.join("new").exists());

        // A new copy with a manifest wins; without one, or with no folder at all, the previous does.
        for new_copy in [Some(true), Some(false), None] {
            let (tmp, dest, aside) = root_with_old_copy();
            std::fs::rename(&dest, &aside).unwrap();
            if let Some(manifest) = new_copy {
                write(&dest, "new", manifest);
            }
            recover(tmp.path(), "gopls").unwrap();
            if new_copy == Some(true) {
                assert!(dest.join("new").exists() && !aside.exists());
            } else {
                assert_restored(&dest, &aside);
            }
        }
    }
}

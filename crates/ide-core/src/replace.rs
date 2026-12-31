//! Replacing files atomically where another process may have the target open.

use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

static TARGETS: Mutex<BTreeSet<Arc<PathBuf>>> = Mutex::new(BTreeSet::new());
static RELEASED: Condvar = Condvar::new();

/// An exclusive in-process write to one target. Dropping it releases the target.
#[must_use]
pub struct TargetGuard(Arc<PathBuf>);

impl Drop for TargetGuard {
    fn drop(&mut self) {
        TARGETS.lock().unwrap().remove(&self.0);
        RELEASED.notify_all();
    }
}

fn target_key(path: &Path) -> Arc<PathBuf> {
    // A new file must keep the same key once created, including under a symlinked parent.
    let key = path.canonicalize().unwrap_or_else(|_| {
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        match (parent.canonicalize(), path.file_name()) {
            (Ok(parent), Some(name)) => parent.join(name),
            _ => path.to_owned(),
        }
    });
    #[cfg(windows)]
    let key = PathBuf::from(key.to_string_lossy().to_lowercase());
    Arc::new(key)
}

fn try_claim(targets: &mut BTreeSet<Arc<PathBuf>>, key: &Arc<PathBuf>) -> Option<TargetGuard> {
    targets.insert(key.clone()).then(|| TargetGuard(key.clone()))
}

/// Blocks until no other writer holds this target. Not reentrant; acquire once
/// before checking the target, and hold through publication or rollback.
/// A streaming commit holds this lock for a full read of the published file to verify its contents.
pub fn lock_target(path: &Path) -> TargetGuard {
    let key = target_key(path);
    let mut targets = TARGETS.lock().unwrap();
    loop {
        if let Some(guard) = try_claim(&mut targets, &key) {
            return guard;
        }
        targets = RELEASED.wait(targets).unwrap();
    }
}

/// On Windows a file can't be replaced while another process has it open without
/// delete sharing: an antivirus or indexer scan, a sync client, a program reading
/// its config. Those let go within moments, so the replacing rename is retried briefly.
const ATTEMPTS: u32 = 10;
const PAUSE: Duration = Duration::from_millis(100);

/// Access denied (os error 5), sharing and lock violations (32, 33) on Windows.
fn held_by_another_process(e: &io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

/// Runs `op`, again for up to a second while another process holds the file it works on.
pub fn retry_while_held(op: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    retrying(ATTEMPTS, PAUSE, held_by_another_process, op)
}

/// `std::fs::rename` over an existing file, waiting for other processes to let go of it.
pub fn rename_over(from: &Path, to: &Path) -> io::Result<()> {
    retry_while_held(|| std::fs::rename(from, to))
}

/// Moves a complete temporary file to `path`, replacing what is there.
pub fn persist(file: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    let mut file = Some(file);
    retry_while_held(|| match file.take().expect("kept on failure").persist(path) {
        Ok(_) => Ok(()),
        Err(e) => {
            file = Some(e.file);
            Err(e.error)
        }
    })
}

fn retrying(
    attempts: u32,
    pause: Duration,
    transient: impl Fn(&io::Error) -> bool,
    mut op: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    for _ in 1..attempts {
        match op() {
            Err(e) if transient(&e) => std::thread::sleep(pause),
            r => return r,
        }
    }
    op()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Error, ErrorKind, Write};

    #[test]
    fn target_lock_orders_aliases_across_file_creation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let sub = dir.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let first = lock_target(&sub.join("..").join("state.json"));
        std::fs::write(&path, b"first").unwrap();

        #[cfg(unix)]
        let alias = {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            link
        };
        #[cfg(windows)]
        let alias = dir.path().join("STATE.JSON");
        #[cfg(not(any(unix, windows)))]
        let alias = path.clone();

        let try_lock = |path: &Path| {
            let key = target_key(path);
            try_claim(&mut TARGETS.lock().unwrap(), &key)
        };
        assert!(try_lock(&alias).is_none());
        let _other = try_lock(&dir.path().join("other")).expect("unrelated write");
        drop(first);
        let _second = try_lock(&alias).expect("released after creation");
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
    }

    #[test]
    fn replacing_is_retried_only_while_a_file_is_held() {
        let transient = |e: &Error| e.raw_os_error() == Some(32);
        for (fails, outcome) in [(0, true), (3, true), (ATTEMPTS - 1, true), (ATTEMPTS, false)] {
            let mut calls = 0;
            let r = retrying(ATTEMPTS, Duration::ZERO, transient, || {
                calls += 1;
                if calls <= fails { Err(Error::from_raw_os_error(32)) } else { Ok(()) }
            });
            assert_eq!(r.is_ok(), outcome, "{fails} failures");
            assert_eq!(calls, (fails + 1).min(ATTEMPTS));
        }
        let mut calls = 0;
        let r = retrying(ATTEMPTS, Duration::ZERO, transient, || {
            calls += 1;
            Err(Error::from(ErrorKind::NotFound))
        });
        assert_eq!(r.unwrap_err().kind(), ErrorKind::NotFound);
        assert_eq!(calls, 1, "other errors fail at once");

        for code in [5, 32, 33] {
            assert_eq!(held_by_another_process(&Error::from_raw_os_error(code)), cfg!(windows), "os error {code}");
        }
        assert!(!held_by_another_process(&Error::from(ErrorKind::NotFound)));
    }

    #[test]
    fn persist_replaces_the_file_and_leaves_no_temporary_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::write(&path, "old").unwrap();
        let mut file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        file.write_all(b"new").unwrap();
        persist(file, &path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");

        let file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        assert!(persist(file, &dir.path().join("missing/state.json")).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// A reader without delete sharing blocks the replacement until it lets go.
    #[cfg(windows)]
    #[test]
    fn persist_waits_for_a_reader_to_let_go() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::write(&path, "old").unwrap();
        let reader = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&path).unwrap();
        let held = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(reader);
        });
        let mut file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        file.write_all(b"new").unwrap();
        persist(file, &path).unwrap();
        held.join().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
    }
}

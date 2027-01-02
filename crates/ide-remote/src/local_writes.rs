//! Which local files the IDE wrote itself. Automatic upload of external changes leaves them out:
//! a saved document is uploaded by its save, and a downloaded file came from the server.

use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Partial downloads beside their destination (`ide_ssh`: SFTP, FTP).
const PARTIAL_DOWNLOADS: [&str; 2] = [".openidea-download-", ".download-"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Write {
    /// A download is writing the file.
    Running,
    /// The modification time and size of the file when the IDE wrote or uploaded it.
    Done(Option<SystemTime>, u64),
}

#[derive(Default)]
pub struct LocalWrites {
    written: Mutex<HashMap<PathBuf, Write>>,
    /// External changes not uploaded yet: batches that arrive during an upload join the next one.
    pending: Mutex<HashSet<PathBuf>>,
    /// Held while external changes are uploaded.
    pub(crate) uploading: tokio::sync::Mutex<()>,
}

fn stamp(path: &Path) -> Option<Write> {
    let meta = std::fs::metadata(path).ok()?;
    Some(Write::Done(meta.modified().ok(), meta.len()))
}

impl LocalWrites {
    pub(crate) fn begin(&self, path: &Path) {
        self.written.lock().insert(path.to_path_buf(), Write::Running);
    }

    /// `path` now holds what the IDE wrote.
    pub(crate) fn finish(&self, path: &Path) {
        let mut written = self.written.lock();
        match stamp(path) {
            Some(stamp) => written.insert(path.to_path_buf(), stamp),
            None => written.remove(path),
        };
    }

    fn external(&self, path: &Path) -> bool {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if PARTIAL_DOWNLOADS.iter().any(|prefix| name.starts_with(prefix)) {
            return false;
        }
        let mut written = self.written.lock();
        match written.get(path) {
            None => true,
            Some(Write::Running) => false,
            Some(own) if stamp(path) == Some(*own) => false,
            Some(_) => {
                written.remove(path);
                true
            }
        }
    }

    /// Adds the files among `paths` that something else wrote.
    pub(crate) fn add_pending(&self, root: &Path, paths: &[PathBuf]) {
        let external: Vec<PathBuf> = paths
            .iter()
            .filter(|path| path.starts_with(root))
            .filter(|path| path.is_file() && self.external(path))
            .cloned()
            .collect();
        self.pending.lock().extend(external);
    }

    pub(crate) fn take_pending(&self, root: &Path) -> Vec<PathBuf> {
        let mut paths: Vec<PathBuf> = self.pending.lock().extract_if(|path| path.starts_with(root)).collect();
        paths.sort();
        // The watcher can report one change more than once.
        for path in &paths {
            self.finish(path);
        }
        paths
    }
}

//! Bytes of downloads the network cut off, kept in `<tools>/.partial/` so that installing again
//! continues them. A file is moved here only once nothing writes to it, and moved out before it is
//! continued, so two processes never write to the same one.

use crate::process::url_sidecar;
use crate::sources;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DIR: &str = ".partial";

/// A download nobody tried again for this long is removed at start-up.
const KEPT_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);

pub(crate) fn dir(tools_root: &Path) -> PathBuf {
    tools_root.join(DIR)
}

fn kept(dir: &Path, url: &str) -> PathBuf {
    dir.join(&sources::sha256_hex(url.as_bytes())[..32])
}

/// Keeps what `url` delivered to `archive`. When it can't, the next attempt starts from zero.
pub(crate) fn keep(dir: &Path, url: &str, archive: &Path) {
    if std::fs::metadata(archive).is_ok_and(|m| m.len() > 0) {
        let _ = std::fs::create_dir_all(dir).and_then(|()| std::fs::rename(archive, kept(dir, url)));
    }
}

/// Moves what an earlier attempt kept of `url` to `archive`, for `Http::download` to continue.
pub(crate) fn take(dir: &Path, url: &str, archive: &Path) -> bool {
    std::fs::rename(kept(dir, url), archive).is_ok() && std::fs::write(url_sidecar(archive), url).is_ok()
}

pub(crate) fn forget(dir: &Path, url: &str) {
    let _ = std::fs::remove_file(kept(dir, url));
}

/// Removes what was kept too long ago.
pub(crate) fn prune(tools_root: &Path) {
    let Ok(entries) = std::fs::read_dir(dir(tools_root)) else { return };
    for entry in entries.flatten() {
        let modified = entry.metadata().and_then(|m| m.modified());
        if modified.is_ok_and(|at| at.elapsed().is_ok_and(|age| age > KEPT_FOR)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(all(test, unix))]
mod tests;

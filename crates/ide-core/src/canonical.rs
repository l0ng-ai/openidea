//! Canonical paths that keep a mapped network drive's letter.

use std::io;
use std::path::{Path, PathBuf};

/// `dunce::canonicalize`, except that a path on a drive letter mapped to a network share stays on
/// that letter. Windows resolves `Z:\project` on such a drive to `\\?\UNC\server\share\project`,
/// which `dunce` leaves verbatim and which many programs can't use as a working directory or
/// argument (cmd, git, agents' CLIs): a project opened there stalled and its agents couldn't start
/// (#11742). Links are still resolved; only the share's prefix is spelled as its drive letter.
pub fn canonicalize(path: impl AsRef<Path>) -> io::Result<PathBuf> {
    let path = path.as_ref();
    let resolved = dunce::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(on_drive) = on_mapped_drive(path, &resolved) {
        return Ok(on_drive);
    }
    Ok(resolved)
}

/// `resolved` under the drive letter `path` was given on, when that drive maps the share
/// `resolved` landed on.
#[cfg(windows)]
fn on_mapped_drive(path: &Path, resolved: &Path) -> Option<PathBuf> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = resolved.components().next() else { return None };
    if !matches!(prefix.kind(), Prefix::VerbatimUNC(..) | Prefix::UNC(..)) {
        return None;
    }
    let absolute = std::path::absolute(path).ok()?;
    let Some(Component::Prefix(given)) = absolute.components().next() else { return None };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = given.kind() else { return None };
    let drive = PathBuf::from(format!("{}:\\", char::from(letter).to_ascii_uppercase()));
    // The share (and folder in it) the drive maps, spelled as `resolved` is.
    let share = std::fs::canonicalize(&drive).ok()?;
    let rest = resolved.strip_prefix(&share).ok()?;
    Some(drive.join(rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_path_resolves_as_dunce_does() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("a")).unwrap();
        let path = dir.path().join("a").join("..").join("a");
        assert_eq!(canonicalize(&path).unwrap(), dunce::canonicalize(&path).unwrap());
        assert!(canonicalize(dir.path().join("missing")).is_err());
    }
}

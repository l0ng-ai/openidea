//! Shared by the integration tests (each declares `mod common;`).
#![allow(dead_code)]

use std::path::{Path, PathBuf};

fn which(name: &str) -> Option<PathBuf> {
    let names = [name.to_owned(), format!("{name}.exe")];
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
}

/// Whether `tools` (`svn`, `svnadmin`, `svnserve`) are installed. Locally a test without
/// them is skipped; in CI (`CI` set) it fails, so a runner without svn cannot pass silently.
pub fn have(tools: &[&str]) -> bool {
    let missing: Vec<&str> = tools.iter().copied().filter(|t| which(t).is_none()).collect();
    if missing.is_empty() {
        return true;
    }
    if std::env::var_os("CI").is_some_and(|v| !v.is_empty() && v != "false") {
        panic!("CI must install {missing:?} for the Subversion tests");
    }
    false
}

/// `path` as a `file://` URL: `file:///srv/repo`, `file:///C:/srv/repo` on Windows.
pub fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
}

/// Copies the folder `from` to `to` with everything in it.
pub fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

//! Shared read-only Unity project model and assembly graph.
//!
//! Used by the workspace project model view and by language intelligence for
//! `.asmdef` / `.asmref` files, so both read one bounded scan.

pub mod model;

use std::io::Read;
use std::path::{Path, PathBuf};

pub const VERSION_FILE: &str = "ProjectSettings/ProjectVersion.txt";

/// Whether `root` is a Unity project (an `Assets` folder and a project version file).
pub fn is_project(root: &Path) -> bool {
    root.join("Assets").is_dir() && root.join(VERSION_FILE).is_file()
}

/// Parses `m_EditorVersion` from a Unity `ProjectVersion.txt` document.
pub fn editor_version(text: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (key, value) = line.trim_start_matches('\u{feff}').split_once(':')?;
        let value = value.trim();
        (key.trim() == "m_EditorVersion" && !value.is_empty() && value.len() <= 128).then(|| value.to_owned())
    })
}

pub fn read_editor_version(root: &Path) -> Option<String> {
    let mut text = String::new();
    let _ = std::fs::File::open(root.join(VERSION_FILE)).and_then(|f| f.take(64 * 1024).read_to_string(&mut text));
    editor_version(&text)
}

/// Path of the Unity `.meta` file beside `path`.
pub fn meta_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".meta");
    name.into()
}

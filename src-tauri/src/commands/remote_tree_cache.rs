//! The Project view of a remote window as it was last shown, kept on this desktop so that
//! reopening the project can draw it before the server answers (#8677). File names only.
//!
//! One file per remote location under `<local data>/index/remote-tree/`: File › Invalidate
//! Caches always removes `index/`, so it clears these too.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use ide_vfs::EntryKind;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::State;

/// Format of the files; another version is ignored. Exported to the frontend as
/// `REMOTE_TREE_CACHE_VERSION`.
pub const VERSION: u32 = 1;
/// Folders kept at most. Exported to the frontend as `REMOTE_TREE_CACHE_MAX_FOLDERS`, which
/// caps what it sends.
pub const MAX_FOLDERS: usize = 3000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTreeEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: f64,
    pub mtime_ms: Option<f64>,
    pub ignored: bool,
    pub excluded: bool,
    pub hidden: bool,
    #[serde(default)]
    #[specta(optional)]
    pub target_kind: Option<EntryKind>,
    /// `rwxr-xr-x`, for the Remote Host tool window's entries.
    #[serde(default)]
    #[specta(optional)]
    pub permissions: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTreeListing {
    pub path: String,
    pub entries: Vec<RemoteTreeEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTreeCache {
    pub version: u32,
    /// The location the window opened (`remoteLocation(target, path)`), the key of the file.
    pub location: String,
    /// The project root the server resolved it to.
    pub root: String,
    /// Milliseconds since the Unix epoch.
    pub saved_at_ms: f64,
    pub expanded: Vec<String>,
    /// In the order the frontend gives them (the root and expanded folders first).
    pub listings: Vec<RemoteTreeListing>,
}

fn cache_dir(local_data_dir: &Path) -> PathBuf {
    local_data_dir.join("index").join("remote-tree")
}

/// FNV-1a: stable across builds, unlike `DefaultHasher`. The file also stores the location,
/// so a collision reads as "no cache".
fn file_of(dir: &Path, location: &str) -> PathBuf {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in location.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    dir.join(format!("{hash:016x}.json"))
}

pub fn read(dir: &Path, location: &str) -> Option<RemoteTreeCache> {
    let bytes = std::fs::read(file_of(dir, location)).ok()?;
    let cache: RemoteTreeCache = serde_json::from_slice(&bytes).ok()?;
    (cache.version == VERSION && cache.location == location).then_some(cache)
}

pub fn write(dir: &Path, mut cache: RemoteTreeCache) -> IdeResult<()> {
    cache.version = VERSION;
    cache.listings.truncate(MAX_FOLDERS);
    cache.expanded.truncate(MAX_FOLDERS);
    std::fs::create_dir_all(dir)?;
    let target = file_of(dir, &cache.location);
    let json = serde_json::to_vec(&cache).map_err(|e| IdeError::internal(e.to_string()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    std::io::Write::write_all(&mut tmp, &json)?;
    tmp.persist(&target).map_err(|e| IdeError::from(e.error))?;
    Ok(())
}

pub fn delete(dir: &Path, locations: &[String]) {
    for location in locations {
        let _ = std::fs::remove_file(file_of(dir, location));
    }
}

/// Removes every cache whose location starts with `prefix` (all of a deployment server's).
pub fn delete_prefix(dir: &Path, prefix: &str) {
    /// Only the location: the listings are skipped, not built.
    #[derive(Deserialize)]
    struct Located {
        location: String,
    }
    let Ok(files) = std::fs::read_dir(dir) else { return };
    for file in files.flatten() {
        let path = file.path();
        let location = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Located>(&bytes).ok())
            .map(|v| v.location);
        if location.is_some_and(|l| l.starts_with(prefix)) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The cache of `location`; `None` when there is none, or it is unreadable or of another version.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_tree_cache_read(
    state: State<'_, AppState>,
    location: String,
) -> IdeResult<Option<RemoteTreeCache>> {
    let dir = cache_dir(&state.host.local_data_dir);
    tauri::async_runtime::spawn_blocking(move || read(&dir, &location))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

/// Replaces the cache of `cache.location`, keeping at most `MAX_FOLDERS` folders.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_tree_cache_write(state: State<'_, AppState>, cache: RemoteTreeCache) -> IdeResult<()> {
    let dir = cache_dir(&state.host.local_data_dir);
    tauri::async_runtime::spawn_blocking(move || write(&dir, cache))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Removes the caches of `locations` (missing ones are fine).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_tree_cache_delete(state: State<'_, AppState>, locations: Vec<String>) -> IdeResult<()> {
    let dir = cache_dir(&state.host.local_data_dir);
    tauri::async_runtime::spawn_blocking(move || delete(&dir, &locations))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

/// Removes the caches whose location starts with `prefix` (a deleted deployment server's).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_tree_cache_delete_prefix(state: State<'_, AppState>, prefix: String) -> IdeResult<()> {
    if prefix.is_empty() {
        return Err(IdeError::invalid("an empty prefix would remove every cache"));
    }
    let dir = cache_dir(&state.host.local_data_dir);
    tauri::async_runtime::spawn_blocking(move || delete_prefix(&dir, &prefix))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

ide_command::desktop_domain!(
    remote_tree_cache_delete,
    remote_tree_cache_delete_prefix,
    remote_tree_cache_read,
    remote_tree_cache_write
);

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str) -> RemoteTreeEntry {
        RemoteTreeEntry {
            name: name.into(),
            path: format!("/home/u/app/{name}"),
            kind: EntryKind::File,
            size: 1.0,
            mtime_ms: Some(2.0),
            ignored: false,
            excluded: false,
            hidden: false,
            target_kind: None,
            permissions: Some("rw-r--r--".into()),
        }
    }

    fn cache(location: &str, folders: usize) -> RemoteTreeCache {
        RemoteTreeCache {
            version: VERSION,
            location: location.into(),
            root: "/home/u/app".into(),
            saved_at_ms: 1.0,
            expanded: (0..folders).map(|i| format!("/home/u/app/d{i}")).collect(),
            listings: (0..folders)
                .map(|i| RemoteTreeListing { path: format!("/home/u/app/d{i}"), entries: vec![entry("a.rs")] })
                .collect(),
        }
    }

    #[test]
    fn round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let written = cache("ssh://dev/home/u/app", 2);
        write(dir.path(), written.clone()).unwrap();
        assert_eq!(read(dir.path(), "ssh://dev/home/u/app"), Some(written));
        assert_eq!(read(dir.path(), "ssh://other/home/u/app"), None);
    }

    #[test]
    fn corrupt_or_other_version_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        let location = "ssh://dev/p";
        std::fs::write(file_of(dir.path(), location), b"{not json").unwrap();
        assert_eq!(read(dir.path(), location), None);

        let mut old = serde_json::to_value(cache(location, 1)).unwrap();
        old["version"] = serde_json::json!(VERSION + 1);
        std::fs::write(file_of(dir.path(), location), serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(read(dir.path(), location), None);
    }

    #[test]
    fn caps_the_folders() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), cache("ssh://dev/big", MAX_FOLDERS + 5)).unwrap();
        let back = read(dir.path(), "ssh://dev/big").unwrap();
        assert_eq!(back.listings.len(), MAX_FOLDERS);
        assert_eq!(back.expanded.len(), MAX_FOLDERS);
        assert_eq!(back.listings[0].path, "/home/u/app/d0");
    }

    #[test]
    fn delete_removes_and_ignores_missing() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), cache("ssh://dev/a", 1)).unwrap();
        delete(dir.path(), &["ssh://dev/a".into(), "ssh://dev/missing".into()]);
        assert_eq!(read(dir.path(), "ssh://dev/a"), None);
    }

    #[test]
    fn delete_prefix_removes_only_matching_locations() {
        let dir = tempfile::tempdir().unwrap();
        for location in ["deploy:s1:aaa", "deploy:s1:bbb", "deploy:s10:aaa", "ssh://dev/p"] {
            write(dir.path(), cache(location, 1)).unwrap();
        }
        std::fs::write(dir.path().join("junk.json"), b"{not json").unwrap();
        delete_prefix(dir.path(), "deploy:s1:");
        assert_eq!(read(dir.path(), "deploy:s1:aaa"), None);
        assert_eq!(read(dir.path(), "deploy:s1:bbb"), None);
        assert!(read(dir.path(), "deploy:s10:aaa").is_some());
        assert!(read(dir.path(), "ssh://dev/p").is_some());
        assert!(dir.path().join("junk.json").exists());
    }

    #[test]
    fn optional_fields_may_be_missing() {
        // Files written before `permissions` existed (and without `targetKind`) still read.
        let dir = tempfile::tempdir().unwrap();
        let location = "ssh://dev/p";
        let mut value = serde_json::to_value(cache(location, 1)).unwrap();
        let first = value["listings"][0]["entries"][0].as_object_mut().unwrap();
        first.remove("targetKind");
        first.remove("permissions");
        std::fs::write(file_of(dir.path(), location), serde_json::to_vec(&value).unwrap()).unwrap();
        let back = read(dir.path(), location).expect("an older file reads");
        assert_eq!(back.listings[0].entries[0].permissions, None);
    }
}

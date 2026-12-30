//! Cocos Creator project identity. An ordinary web project can also have an assets folder.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::{fs, io::Read, path::Path, sync::LazyLock};

pub(crate) mod assets;
mod duplicate;
#[cfg(test)]
mod tests;
pub(crate) mod workspace_edit;

pub(crate) fn is_meta(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name.to_string_lossy().to_ascii_lowercase().ends_with(&config().meta_suffix))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub asset_root: String,
    pub extensions_root: String,
    pub editor_extensions: Vec<String>,
    pub meta_suffix: String,
    pub package_file: String,
    pub generated_types: String,
    pub minimum_version: String,
    pub unity_markers: Vec<String>,
    pub unity_settings_dir: String,
    pub unity_manifest: String,
    pub generated_dirs: Vec<String>,
    pub staging_directory: String,
    pub serialized_extensions: Vec<String>,
    pub metadata_id: String,
    pub sub_assets: String,
    pub asset_field: String,
    pub script_field: String,
    pub metadata_references: Vec<String>,
}

pub fn config() -> &'static Config {
    static CONFIG: LazyLock<Config> =
        LazyLock::new(|| serde_json::from_str(include_str!("cocos.json")).expect("valid bundled Cocos config"));
    &CONFIG
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CocosProjectInfo {
    pub editor_version: Option<String>,
    pub asset_root: String,
    pub meta_suffix: String,
    pub generated_dirs: Vec<String>,
    pub has_types: bool,
}

fn read_marker(path: &Path) -> Option<serde_json::Value> {
    const LIMIT: u64 = 1024 * 1024;
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path).ok()?.take(LIMIT + 1).read_to_string(&mut text).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

fn creator_version(root: &Path) -> Option<String> {
    // Windows resolves "assets" to Unity's "Assets". Even Creator fixtures
    // nested inside a Unity project belong to the outer project's asset rules.
    let cfg = config();
    let in_unity = |path: &Path| {
        path.ancestors().any(|dir| {
            dir.join(&cfg.unity_settings_dir).is_dir()
                && (cfg.unity_markers.iter().any(|marker| dir.join(marker).is_file())
                    || dir.join(&cfg.unity_manifest).is_file())
        })
    };
    if in_unity(root) {
        return None;
    }
    if !root.join(&cfg.asset_root).is_dir() {
        return None;
    }
    let package = read_marker(&root.join(&cfg.package_file))?;
    let version = package.pointer("/creator/version")?.as_str()?;
    let parsed = semver::Version::parse(version).ok()?;
    let minimum = semver::Version::parse(&cfg.minimum_version).expect("valid minimum Creator version");
    if !parsed.pre.is_empty() || !parsed.build.is_empty() || parsed < minimum {
        return None;
    }
    if ide_core::canonicalize(root).is_ok_and(|real| real != root && in_unity(&real)) {
        return None;
    }
    Some(version.to_owned())
}

pub fn is_project(root: &Path) -> bool {
    creator_version(root).is_some()
}

pub fn detect(root: &Path) -> Option<CocosProjectInfo> {
    let editor_version = creator_version(root)?;
    let cfg = config();
    Some(CocosProjectInfo {
        editor_version: Some(editor_version),
        asset_root: cfg.asset_root.clone(),
        meta_suffix: cfg.meta_suffix.clone(),
        generated_dirs: cfg.generated_dirs.clone(),
        has_types: root.join(&cfg.generated_types).is_file(),
    })
}

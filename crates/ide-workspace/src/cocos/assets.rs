//! Cocos assets and their adjacent metadata move as a single transaction.
use super::{config, is_meta, is_project, workspace_edit};
use crate::{file_moves::FileMove, file_ops::execute_moves};
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub(crate) fn meta_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(&config().meta_suffix);
    name.into()
}

pub(crate) fn project_root(path: &Path) -> Option<&Path> {
    let named = |p: &Path| {
        let root = config().asset_root.as_str();
        p.file_name().is_some_and(|n| if cfg!(windows) { n.eq_ignore_ascii_case(root) } else { n == root })
    };
    if is_meta(path) && named(&path.with_extension("")) && path.parent().is_some_and(is_project) {
        return path.parent();
    }
    path.ancestors().find(|p| named(p) && p.parent().is_some_and(is_project))?.parent()
}

pub(crate) fn is_cocos_asset(path: &Path) -> bool {
    project_root(path).is_some()
}

pub(crate) fn validate_new_cocos_asset(path: &Path) -> IdeResult<()> {
    validate_asset(path)?;
    if !exists(path) && exists(&meta_path(path)) {
        return Err(IdeError::invalid(format!("Orphan Cocos metadata already exists for {}", path.display())));
    }
    Ok(())
}

pub(super) fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

pub(super) fn validate_asset(path: &Path) -> IdeResult<()> {
    if let Some(root) = project_root(path) {
        if path.parent() == Some(root) {
            return Err(IdeError::invalid("The Cocos asset root cannot be moved, copied or deleted"));
        }
        if is_meta(path) {
            return Err(IdeError::invalid(
                "Select the Cocos asset instead of its metadata file. Metadata is handled together.",
            ));
        }
    }
    no_links(path)?;
    let meta = meta_path(path);
    no_links(&meta)?;
    if exists(&meta) && !meta.is_file() {
        return Err(IdeError::invalid(format!("Expected a regular metadata file: {}", meta.display())));
    }
    if project_root(path).is_none() && (is_meta(path) || exists(&meta)) {
        return Err(IdeError::invalid(format!(
            "Cannot determine ownership of external metadata for {}",
            path.display()
        )));
    }
    Ok(())
}

fn no_links(path: &Path) -> IdeResult<()> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(IdeError::invalid("Asset operations require paths without '..'"));
    }
    // Trust the opened project's location, including a linked root or parent
    // (macOS /var and /tmp). Check inside it, including Library staging paths.
    // The outermost root prevents a nested project from hiding a link.
    let root = path.ancestors().filter(|p| p.join(&config().asset_root).is_dir() && is_project(p)).last();
    for p in path.ancestors().take_while(|p| Some(*p) != root) {
        match fs::symlink_metadata(p) {
            Ok(m) if is_link(&m) => {
                return Err(IdeError::invalid(format!("Asset operations do not follow links: {}", p.display())));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

pub(super) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Also reject directory junctions and other reparse points.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub(super) fn key(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) { s.to_lowercase() } else { s }
}

fn vacant(from: &Path, to: &Path) -> IdeResult<()> {
    if exists(to) {
        if !exists(from) {
            return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{} already exists", to.display())));
        }
        ide_vfs::validate_rename(from, to)?;
    }
    Ok(())
}

/// Expand before applying reference edits, so orphan metadata conflicts cannot
/// leave a partially refactored asset. Metadata goes first on publication.
pub(crate) fn expand_moves(moves: &[FileMove]) -> IdeResult<Vec<FileMove>> {
    let mut out = Vec::new();
    for m in moves {
        if is_cocos_asset(&m.from) || is_cocos_asset(&m.to) {
            // A caller may explicitly select both an asset and its metadata.
            if is_meta(&m.from)
                && moves
                    .iter()
                    .any(|a| meta_path(&a.from) == m.from.to_path_buf() && meta_path(&a.to) == m.to.to_path_buf())
            {
                continue;
            }
            validate_asset(&m.from)?;
            validate_asset(&m.to)?;
            let from = meta_path(&m.from);
            let to = meta_path(&m.to);
            vacant(&from, &to)?;
            if exists(&from) {
                out.push(FileMove { from: from.into(), to: to.into() });
            }
        }
        out.push(m.clone());
    }
    Ok(out)
}

pub(crate) fn move_one(from: &Path, to: &Path) -> IdeResult<()> {
    if is_cocos_asset(from) || is_cocos_asset(to) {
        no_links(from)?;
        no_links(to)?;
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent)?;
        }
        // A failed cross-volume copy/delete cannot be rolled back reliably.
        // Keep paired moves atomic per entry and let rename report it.
        ide_vfs::validate_rename(from, to)?;
        fs::rename(from, to)?;
        Ok(())
    } else {
        ide_vfs::rename(from, to)
    }
}

/// The paths Local History must snapshot before an asset deletion.
pub(crate) fn deletion_paths(path: &Path) -> IdeResult<Vec<PathBuf>> {
    validate_asset(path)?;
    workspace_edit::no_nested_links(path)?;
    let meta = meta_path(path);
    let mut paths = vec![path.to_path_buf()];
    if exists(&meta) {
        paths.push(meta);
    }
    Ok(paths)
}

fn staging(root: &Path) -> IdeResult<PathBuf> {
    let parent = root.join(&config().staging_directory);
    no_links(&parent)?;
    fs::create_dir_all(&parent)?;
    let dir = parent.join(uuid::Uuid::new_v4().simple().to_string());
    fs::create_dir(&dir)?;
    Ok(dir)
}

pub(crate) fn delete(path: &Path) -> IdeResult<()> {
    delete_with(path, &ide_vfs::delete)
}

pub(crate) fn delete_permanently(path: &Path) -> IdeResult<()> {
    delete_with(path, &ide_vfs::delete_permanently)
}

pub(crate) fn delete_with(path: &Path, remove: &dyn Fn(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let paths = deletion_paths(path)?;
    let root = project_root(path).ok_or_else(|| IdeError::invalid("Expected an asset path"))?;
    let stage = staging(root)?;
    let payload = stage.join("files");
    fs::create_dir(&payload)?;
    let moves: Vec<_> = paths
        .iter()
        .map(|p| FileMove { from: p.clone().into(), to: payload.join(p.file_name().unwrap()).into() })
        .collect();
    // Recycle-bin restore returns the group to staging. Keep its destinations
    // with it so originals can also be recovered without the IDE's history.
    let manifest = stage.join("restore-paths.json");
    fs::write(&manifest, serde_json::to_vec_pretty(&paths).map_err(|e| IdeError::internal(e.to_string()))?)?;
    // Never automatically delete this staging directory on failure: it may
    // contain originals when rollback fails.
    if let Err(e) = execute_moves(&moves, &move_one) {
        if fs::remove_dir(&payload).is_ok() {
            let _ = fs::remove_file(&manifest);
            let _ = fs::remove_dir(&stage);
        }
        return Err(e);
    }
    if let Err(mut e) = remove(&stage) {
        let back: Vec<_> = moves.iter().rev().map(|m| FileMove { from: m.to.clone(), to: m.from.clone() }).collect();
        if let Err(rollback) = execute_moves(&back, &move_one) {
            e.message.push_str(&format!("; recovery files at {}: {rollback}", stage.display()));
        }
        if fs::remove_dir(&payload).is_ok() {
            let _ = fs::remove_file(&manifest);
            let _ = fs::remove_dir(&stage);
        }
        return Err(e);
    }
    Ok(())
}

pub(crate) fn copy(from: &Path, to: &Path) -> IdeResult<()> {
    copy_with(from, to, |asset| copy_tree(from, asset))
}

pub(crate) fn copy_with(from: &Path, to: &Path, write: impl FnOnce(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let root =
        project_root(to).or_else(|| project_root(from)).ok_or_else(|| IdeError::invalid("Asset project changed"))?;
    validate_asset(from)?;
    if key(from) == key(to) || key(to).starts_with(&(key(from) + "/")) {
        return Err(IdeError::invalid("Cannot copy an asset onto or into itself"));
    }
    let name = from.file_name().ok_or_else(|| IdeError::invalid("Missing asset name"))?;
    publish(root, name, to, |asset| {
        // The source can be library itself or an alias of an ancestor of staging.
        let stage = asset.parent().expect("asset in staging directory");
        if from.is_dir() {
            for ancestor in stage.ancestors() {
                if ide_vfs::same_file(from, ancestor)? {
                    return Err(IdeError::invalid("Cannot copy the Cocos staging directory into assets"));
                }
            }
        }
        write(asset)?;
        let src_meta = meta_path(from);
        if exists(&src_meta) {
            copy_tree(&src_meta, &meta_path(asset))?;
        }
        super::duplicate::regenerate(stage)
    })
}

pub(crate) fn restore_cocos(root: &Path, to: &Path, fill: impl FnOnce(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let name = to.file_name().ok_or_else(|| IdeError::invalid("Missing asset name"))?;
    publish(root, name, to, fill)
}

// Both copies and restored history snapshots are fully assembled away from
// the editor's watchers, with metadata published before the asset.
fn publish(root: &Path, name: &std::ffi::OsStr, to: &Path, fill: impl FnOnce(&Path) -> IdeResult<()>) -> IdeResult<()> {
    validate_asset(to)?;
    if exists(to) {
        return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{} already exists", to.display())));
    }
    let dst_meta = meta_path(to);
    // Never overwrite metadata, including orphan destination metadata.
    if exists(&dst_meta) {
        return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{} already exists", dst_meta.display())));
    }
    let stage = staging(root)?;
    let result = (|| {
        let asset = stage.join(name);
        fill(&asset)?;
        let meta = meta_path(&asset);
        let mut moves = Vec::new();
        if exists(&meta) {
            moves.push(FileMove { from: meta.into(), to: dst_meta.into() });
        }
        moves.push(FileMove { from: asset.into(), to: to.into() });
        execute_moves(&moves, &move_one)
    })();
    // Only disposable copies live here, never source assets.
    let _ = fs::remove_dir_all(&stage);
    result
}

fn copy_tree(from: &Path, to: &Path) -> IdeResult<()> {
    let metadata = fs::symlink_metadata(from)?;
    if is_link(&metadata) {
        return Err(IdeError::invalid(format!("Asset operations do not follow links: {}", from.display())));
    }
    if metadata.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else if metadata.is_file() {
        fs::copy(from, to)?;
    } else {
        return Err(IdeError::invalid(format!("Not a regular asset: {}", from.display())));
    }
    Ok(())
}

pub(crate) fn files(dir: &Path, out: &mut Vec<PathBuf>) -> IdeResult<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if is_link(&metadata) {
            return Err(IdeError::invalid(format!("Asset operations do not follow links: {}", path.display())));
        }
        if metadata.is_dir() {
            files(&path, out)?;
        } else {
            out.push(path);
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn dir_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let output = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link.to_string_lossy().replace('/', "\\"))
            .arg(target.to_string_lossy().replace('/', "\\"))
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
}

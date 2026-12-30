//! Include sidecars in the document transaction's preflight, recovery and undo.
use super::assets::{exists, is_cocos_asset, is_link, key, meta_path, validate_asset};
use ide_core::{FileEdit, IdeError, IdeResult, WorkspaceEdit};
use std::fs;
use std::path::Path;

pub(crate) fn validate_workspace_edit_paths(edit: &WorkspaceEdit) -> IdeResult<()> {
    for file in &edit.files {
        let validate = |path: &Path| -> IdeResult<()> {
            validate_asset(path)?;
            no_nested_links(path)
        };
        match file {
            FileEdit::Create { path, .. } if is_cocos_asset(path) => validate(path)?,
            FileEdit::Rename { from, to } if is_cocos_asset(from) || is_cocos_asset(to) => {
                validate(from)?;
                validate(to)?;
            }
            FileEdit::Delete { path, .. } if is_cocos_asset(path) => validate(path)?,
            _ => {}
        }
    }
    Ok(())
}

// Transactions snapshot directories recursively. Reject linked descendants
// before backup, including junctions and children renamed by a later operation.
pub(super) fn no_nested_links(path: &Path) -> IdeResult<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if is_link(&metadata) {
        return Err(IdeError::invalid(format!("Asset operations do not follow links: {}", path.display())));
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path)? {
            no_nested_links(&entry?.path())?;
        }
    }
    Ok(())
}

// Resolve against the state produced by earlier operations without touching disk.
// This also handles renaming a folder before renaming/deleting a child asset.
fn present(path: &Path, preceding: &[FileEdit]) -> bool {
    let mut path = path.to_path_buf();
    for op in preceding.iter().rev() {
        match op {
            FileEdit::Rename { from, to } => {
                if let Ok(relative) = path.strip_prefix(to) {
                    // Joining an empty suffix adds a separator to a file path;
                    // that makes an existing sidecar look like a missing directory.
                    path = if relative.as_os_str().is_empty() { from.to_path_buf() } else { from.join(relative) };
                } else if path.starts_with(from) {
                    return false;
                }
            }
            FileEdit::Delete { path: deleted, .. } if path.starts_with(deleted) => return false,
            FileEdit::Create { path: created, .. } if path == created.to_path_buf() => return true,
            _ => {}
        }
    }
    exists(&path)
}

pub(crate) fn expand_workspace_edit(edit: &mut WorkspaceEdit) -> IdeResult<()> {
    let mut files = Vec::new();
    for file in &edit.files {
        match file {
            FileEdit::Create { path, .. } if is_cocos_asset(path) => {
                validate_asset(path)?;
                if !present(path, &files) && present(&meta_path(path), &files) {
                    return Err(IdeError::invalid(format!(
                        "Orphan Cocos metadata already exists for {}",
                        path.display()
                    )));
                }
            }
            FileEdit::Rename { from, to } if is_cocos_asset(from) || is_cocos_asset(to) => {
                validate_asset(from)?;
                validate_asset(to)?;
                let source = meta_path(from);
                let destination = meta_path(to);
                if present(&destination, &files) && key(&source) != key(&destination) {
                    return Err(IdeError::invalid(format!("{} already exists", destination.display())));
                }
                if present(&source, &files) {
                    files.push(FileEdit::Rename { from: source.into(), to: destination.into() });
                }
            }
            FileEdit::Delete { path, .. } if is_cocos_asset(path) => {
                validate_asset(path)?;
                let meta = meta_path(path);
                if present(&meta, &files) {
                    files.push(FileEdit::Delete { path: meta.into(), recursive: false });
                }
            }
            _ => {}
        }
        files.push(file.clone());
    }
    edit.files = files;
    Ok(())
}

//! Executable paths come from either the OS or the user's explicit choice.
//! Never search PATH, a project setting or a project-local installation.
use super::signature;
use ide_core::{ipc_path::to_ipc, network_path::is_network_path};
use ide_dap::cocos_attach::config;
use std::fs::{File, OpenOptions};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf, Prefix};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
};

pub(super) fn same(a: &Path, b: &Path) -> bool {
    to_ipc(a).eq_ignore_ascii_case(&to_ipc(b))
}

fn on_disk(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        && !is_network_path(path)
        && path.components().all(|part| match part {
            Component::Normal(name) => name.to_str().is_some_and(|s| !s.contains(':') && !s.ends_with(['.', ' '])),
            Component::ParentDir | Component::CurDir => false,
            _ => true,
        })
}

pub(super) fn local(path: &Path) -> Option<PathBuf> {
    if !on_disk(path) {
        return None;
    }
    ide_core::canonicalize(path).ok().filter(|real| on_disk(real))
}

pub(super) fn project_version(root: &Path) -> Option<String> {
    if !same(root, &local(root)?) || ide_workspace::unreal::is_project(root) {
        return None;
    }
    ide_workspace::cocos::detect(root)?.editor_version
}

pub(super) fn editor_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(&config().game_view.creator_executable))
}

// Walk from the drive down, never following a junction. Deny delete sharing
// until the verified image has been passed to the OS for launch.
pub(super) fn directories(path: &Path) -> Option<Vec<File>> {
    if !on_disk(path) {
        return None;
    }
    let mut handles = Vec::new();
    for dir in path.ancestors().filter(|p| p.parent().is_some()).collect::<Vec<_>>().into_iter().rev() {
        let handle = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(dir)
            .ok()?;
        let meta = handle.metadata().ok()?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
        handles.push(handle);
    }
    Some(handles)
}

fn regular(path: &Path) -> Option<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns a live handle and info is writable for the entire call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.nNumberOfLinks != 1
        || !file.metadata().ok()?.is_file()
    {
        return None;
    }
    Some(file)
}

pub(super) fn verify(path: &Path, root: &Path, version: &str) -> Option<Vec<File>> {
    let cfg = &config().game_view;
    if !editor_name(path) || !on_disk(path) || path.ancestors().any(|p| same(p, root)) {
        return None;
    }
    let archive = path.parent()?.join(&cfg.creator_archive);
    if archive.ancestors().any(|p| same(p, root)) {
        return None;
    }
    let mut guards = directories(archive.parent()?)?;
    if !same(path, &local(path)?) || !same(&archive, &local(&archive)?) {
        return None;
    }
    let image = regular(path)?;
    guards.push(regular(&archive)?);
    if !signature::matches(path, &image, version, &cfg.creator_publisher) {
        return None;
    }
    guards.push(image);
    Some(guards)
}

//! Create / rename / delete / copy.

use ide_core::error::{ErrorData, ErrorKind};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::fs;
use std::path::Path;

fn already_exists(path: &Path) -> IdeError {
    IdeError::new(ErrorKind::AlreadyExists, format!("{} already exists", path.display()))
}

fn not_found(path: &Path) -> IdeError {
    IdeError::not_found(format!("{} does not exist", path.display()))
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn validate_destination(path: &Path) -> IdeResult<()> {
    #[cfg(windows)]
    {
        use std::path::Component;

        if matches!(path.components().next(), Some(Component::Prefix(prefix)) if prefix.kind().is_verbatim()) {
            return Ok(());
        }
        // Win32 can silently strip trailing periods and spaces when resolving a path.
        for component in path.components() {
            if let Component::Normal(name) = component
                && matches!(name.as_encoded_bytes().last(), Some(b'.' | b' '))
            {
                return Err(IdeError::invalid(format!(
                    "Windows file and folder names cannot end with a period or space ({:?})",
                    name,
                )));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

fn ensure_parent(path: &Path) -> IdeResult<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

pub(crate) fn create_file(path: &Path) -> IdeResult<()> {
    create_file_bytes(path, &[])
}

pub(crate) fn create_file_bytes(path: &Path, data: &[u8]) -> IdeResult<()> {
    use std::io::Write;
    validate_destination(path)?;
    if exists(path) {
        return Err(already_exists(path));
    }
    ensure_parent(path)?;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(data)?;
    Ok(())
}

/// Written beside `path` and renamed over it, so a failed write leaves the old file and nothing else.
pub(crate) fn replace_file_bytes(path: &Path, data: &[u8]) -> IdeResult<()> {
    use std::io::Write;
    // A link's own metadata: the link is replaced, never the file it points to.
    let Ok(existing) = fs::symlink_metadata(path) else { return create_file_bytes(path, data) };
    if existing.is_dir() {
        return Err(IdeError::invalid(format!("{} is a directory", path.display())));
    }
    // Not named after `path`: the longest names leave no room for a suffix.
    let tmp = crate::encoding::temp_path_for(&path.with_file_name("export"));
    // Windows doesn't rename over a read-only file.
    let locked = cfg!(windows) && existing.is_file() && existing.permissions().readonly();
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if existing.is_file() {
        // Not readable by others before the old file's mode is copied.
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    }
    let mut file = options.open(&tmp)?;
    let result = (|| {
        file.write_all(data)?;
        crate::encoding::sync(&file, path)?;
        drop(file);
        if existing.is_file() {
            fs::set_permissions(&tmp, existing.permissions())?;
        }
        if locked {
            set_writable(path, true)?;
        }
        Ok(ide_core::replace::rename_over(&tmp, path)?)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
        if locked {
            let _ = set_writable(path, false);
        }
    }
    result
}

/// IDEA's "Toggle Read-only Attribute": read-only clears every write bit,
/// writable adds the owner's.
pub(crate) fn set_writable(path: &Path, writable: bool) -> IdeResult<()> {
    let meta = fs::metadata(path).map_err(|_| not_found(path))?;
    let mut perms = meta.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = perms.mode();
        perms.set_mode(if writable { mode | 0o200 } else { mode & !0o222 });
    }
    #[cfg(not(unix))]
    perms.set_readonly(!writable);
    fs::set_permissions(path, perms)?;
    Ok(())
}

pub(crate) fn create_dir(path: &Path) -> IdeResult<()> {
    validate_destination(path)?;
    if exists(path) {
        return Err(already_exists(path));
    }
    fs::create_dir_all(path)?;
    Ok(())
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// Unlike [`same_file`], follows links: a link and its target are the same file.
pub(crate) fn reach_same_file(a: &Path, b: &Path) -> IdeResult<bool> {
    Ok(same_file(&fs::canonicalize(a)?, &fs::canonicalize(b)?))
}

pub(crate) fn validate_rename(from: &Path, to: &Path) -> IdeResult<()> {
    if !exists(from) {
        return Err(not_found(from));
    }
    if from == to {
        return Ok(());
    }
    validate_destination(to)?;
    // A case-only rename on a case-insensitive file system sees `to` as existing.
    if exists(to) && !same_file(from, to) {
        return Err(already_exists(to));
    }
    Ok(())
}

pub(crate) fn rename(from: &Path, to: &Path) -> IdeResult<()> {
    validate_rename(from, to)?;
    if from == to {
        return Ok(());
    }
    ensure_parent(to)?;
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
            copy_recursive(from, to, &mut |_| Ok(()))?;
            remove_permanently(from)
        }
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn remove_permanently(path: &Path) -> IdeResult<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_dir() {
        fs::remove_dir_all(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub(crate) fn has_trash() -> bool {
    cfg!(not(target_os = "android"))
}

pub(crate) fn delete(path: &Path, use_trash: bool) -> IdeResult<()> {
    delete_with(path, use_trash, move_to_trash)
}

/// Never falls back to a permanent delete: the caller promised the user a recoverable one.
pub(crate) fn delete_with(
    path: &Path,
    use_trash: bool,
    trash: impl FnOnce(&Path) -> Result<(), String>,
) -> IdeResult<()> {
    if !exists(path) {
        return Err(not_found(path));
    }
    if use_trash {
        return trash(path).map_err(|reason| {
            tracing::warn!("cannot move {} to the trash: {reason}", path.display());
            IdeError { kind: ErrorKind::Unavailable, message: reason, data: Some(ErrorData::TrashUnavailable) }
        });
    }
    remove_permanently(path)
}

/// Whether `path` is a drive's trash folder or inside one: `.Trash-<user id>` or `.Trash`, which Linux
/// makes at the root of a drive other than the home folder's.
#[cfg(not(target_os = "android"))]
fn in_trash_folder(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy();
        name.strip_prefix(".Trash").is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix('-').is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        })
    })
}

#[cfg(target_os = "android")]
fn move_to_trash(_path: &Path) -> Result<(), String> {
    Err("this system has no Trash".into())
}

#[cfg(not(target_os = "android"))]
fn move_to_trash(path: &Path) -> Result<(), String> {
    // It would get another trash folder, inside this one.
    if in_trash_folder(path) {
        return Err("it is in the Trash already".into());
    }
    #[allow(unused_mut)]
    let mut ctx = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        // No Finder scripting: no permission prompt, no sound.
        ctx.set_delete_method(DeleteMethod::NsFileManager);
    }
    ctx.delete(path).map_err(|e| match e {
        trash::Error::Unknown { description } | trash::Error::Os { description, .. } => description,
        #[cfg(all(unix, not(target_os = "macos"), not(target_os = "ios")))]
        trash::Error::FileSystem { source, .. } => source.to_string(),
        trash::Error::TargetedRoot => "a root folder cannot be moved to the Trash".into(),
        e => e.to_string(),
    })
}

pub(crate) fn copy(from: &Path, to: &Path) -> IdeResult<()> {
    copy_with(from, to, &mut |_| Ok(()))
}

/// [`copy`] that calls `before` with every item inside a copied folder. An error from it stops the
/// copy; when that error is a cancellation, what was copied so far is removed again.
pub(crate) fn copy_with(from: &Path, to: &Path, before: &mut dyn FnMut(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let meta = fs::symlink_metadata(from).map_err(|_| not_found(from))?;
    validate_destination(to)?;
    if exists(to) {
        return Err(already_exists(to));
    }
    if meta.is_dir() {
        let src = fs::canonicalize(from)?;
        let dst_parent = to.parent().map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
        if dst_parent.is_some_and(|p| p.starts_with(&src)) {
            return Err(IdeError::invalid(format!("cannot copy {} into itself", from.display())));
        }
    }
    ensure_parent(to)?;
    let result = copy_recursive(from, to, before);
    // `before` first runs once the destination folder was created here, so it is ours to remove.
    if matches!(&result, Err(e) if e.kind == ErrorKind::Cancelled) {
        remove_permanently(to)?;
    }
    result
}

pub(crate) fn count_items(path: &Path, cancel: &CancellationToken) -> IdeResult<u32> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if !fs::symlink_metadata(path)?.is_dir() {
        return Ok(0);
    }
    let mut count = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        count += 1;
        if entry.file_type()?.is_dir() {
            count += count_items(&entry.path(), cancel)?;
        }
    }
    Ok(count)
}

fn copy_recursive(from: &Path, to: &Path, before: &mut dyn FnMut(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let meta = fs::symlink_metadata(from)?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        copy_symlink(from, to, before)
    } else if ft.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            before(&entry.path())?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()), before)?;
        }
        fs::set_permissions(to, meta.permissions())?;
        Ok(())
    } else {
        fs::copy(from, to)?;
        Ok(())
    }
}

#[cfg(unix)]
fn copy_symlink(from: &Path, to: &Path, _before: &mut dyn FnMut(&Path) -> IdeResult<()>) -> IdeResult<()> {
    let target = fs::read_link(from)?;
    std::os::unix::fs::symlink(target, to)?;
    Ok(())
}

#[cfg(not(unix))]
fn copy_symlink(from: &Path, to: &Path, before: &mut dyn FnMut(&Path) -> IdeResult<()>) -> IdeResult<()> {
    if fs::metadata(from)?.is_dir() {
        copy_recursive(&fs::canonicalize(from)?, to, before)
    } else {
        fs::copy(from, to)?;
        Ok(())
    }
}

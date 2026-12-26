//! Copying a package into the plugins directory without ever leaving the
//! plugin missing. Installed plugins are versioned:
//! `<plugins>/<id>/<version>/` plus an `active` pointer file (and `previous`,
//! the package to roll back to). A new package is staged and renamed to an
//! unused directory, then made active by replacing the pointer. Reinstalls
//! use a fresh directory with a suffix after the version. [`recover`] also
//! handles swaps interrupted by an older app. Older installs used `<plugins>/<id>/` directly; they are
//! moved into the versioned layout on their next update.

use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Top-level files copied with a package besides those its declarations reference.
pub const LICENSE_FILES: &[&str] =
    &["LICENSE", "LICENSE.md", "LICENSE.txt", "NOTICE", "NOTICE.md", "NOTICE.txt", "COPYING", "README.md"];
/// Written into an installed package: the package hash the grant ledger compares.
pub const HASH_FILE: &str = ".package-hash";

const STAGING: &str = ".staging-";
const OLD: &str = ".old-";
/// `<root>/active`: the version in use.
pub const ACTIVE_FILE: &str = "active";
/// `<root>/previous`: the last confirmed package available for rollback.
pub const PREVIOUS_FILE: &str = "previous";
const AWAITING_START: &str = ".awaiting-start";

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct PendingUninstall {
    pub id: String,
    pub name: String,
    pub version: String,
    pub flat: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    pub secrets: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

impl PendingUninstall {
    fn validate(&self) -> io::Result<()> {
        if self.id.is_empty()
            || self.id.starts_with('.')
            || Path::new(&self.id).components().count() != 1
            || !matches!(Path::new(&self.id).components().next(), Some(std::path::Component::Normal(_)))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        version_dir(&self.version)?;
        if let Some(directory) = self.directory.as_deref()
            && (self.flat || stored_version(directory)? != self.version)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    }

    pub(super) fn package_dir(&self, root: &Path) -> PathBuf {
        let dir = root.join(&self.id);
        if self.flat { dir } else { dir.join(self.directory.as_deref().unwrap_or(&self.version)) }
    }
}

pub(super) fn check_not_symlink(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            let reparse = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0
            };
            #[cfg(not(windows))]
            let reparse = false;
            if meta.file_type().is_symlink() || reparse {
                Err(io::Error::other("refusing symlink in plugin cleanup path"))
            } else {
                Ok(())
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

pub(super) fn check_cleanup_parent(root: &Path, path: &Path) -> io::Result<()> {
    let relative = path.strip_prefix(root).map_err(io::Error::other)?;
    let mut parent = root.to_path_buf();
    for part in relative.parent().unwrap_or(Path::new("")).components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return Err(io::Error::other("invalid plugin cleanup path"));
        }
        parent.push(part);
        check_not_symlink(&parent)?;
    }
    Ok(())
}

fn uninstall_file(root: &Path, id: &str) -> PathBuf {
    root.join(".uninstall").join(format!("{id}.json"))
}

pub(super) fn remember_uninstall(root: &Path, pending: &PendingUninstall, dir: &Path) -> io::Result<()> {
    use std::io::Write;
    pending.validate()?;
    if pending.package_dir(root) != dir {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let file = uninstall_file(root, &pending.id);
    check_not_symlink(file.parent().unwrap())?;
    std::fs::create_dir_all(file.parent().unwrap())?;
    check_not_symlink(&file)?;
    let mut out = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
    out.write_all(&serde_json::to_vec(pending)?)?;
    out.as_file().sync_all()?;
    ide_core::replace::persist(out, &file)
}

pub(super) fn pending_uninstalls(root: &Path) -> Vec<PendingUninstall> {
    if check_not_symlink(&root.join(".uninstall")).is_err() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(root.join(".uninstall")) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                return None;
            }
            let read = || -> io::Result<PendingUninstall> {
                check_not_symlink(&path)?;
                let pending: PendingUninstall = serde_json::from_slice(&std::fs::read(&path)?)?;
                pending.validate()?;
                if path != uninstall_file(root, &pending.id) {
                    return Err(io::Error::from(io::ErrorKind::InvalidData));
                }
                Ok(pending)
            };
            match read() {
                Ok(pending) => Some(pending),
                Err(e) => {
                    tracing::warn!(path = %path.display(), "cannot recover pending plugin uninstall: {e}");
                    None
                }
            }
        })
        .collect()
}

pub(super) fn uninstall_pending(root: &Path, id: &str) -> io::Result<bool> {
    uninstall_file(root, id).try_exists()
}

pub(super) fn forget_uninstall(root: &Path, id: &str) -> io::Result<()> {
    check_not_symlink(&root.join(".uninstall"))?;
    match std::fs::remove_file(uninstall_file(root, id)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn nonce() -> String {
    let n = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    format!("{n:x}-{}", std::process::id())
}

/// Windows scanners and readers can temporarily prevent renames and deletions.
fn retry_file_operation<T>(mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION};
        for delay in [20, 40, 80, 160, 320] {
            match operation() {
                Err(e)
                    if e.raw_os_error()
                        .is_some_and(|code| matches!(code as u32, ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)) =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(delay))
                }
                result => return result,
            }
        }
    }
    operation()
}

fn rename(from: &Path, to: &Path) -> io::Result<()> {
    retry_file_operation(|| std::fs::rename(from, to))
}

#[cfg(windows)]
fn clear_readonly_tree(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    let meta = std::fs::symlink_metadata(path)?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Ok(());
    }
    let mut permissions = meta.permissions();
    if permissions.readonly() {
        #[expect(clippy::permissions_set_readonly_false, reason = "Windows only clears FILE_ATTRIBUTE_READONLY")]
        permissions.set_readonly(false);
        std::fs::set_permissions(path, permissions)?;
    }
    if meta.is_dir() {
        for entry in std::fs::read_dir(path)? {
            clear_readonly_tree(&entry?.path())?;
        }
    }
    Ok(())
}

fn remove_package_dir(path: &Path) -> io::Result<()> {
    match retry_file_operation(|| {
        #[cfg(windows)]
        clear_readonly_tree(path)?;
        std::fs::remove_dir_all(path)
    }) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && !path.try_exists()? => Ok(()),
        result => result,
    }
}

fn copy_file(src: &Path, dest: &Path) -> io::Result<()> {
    retry_file_operation(|| std::fs::copy(src, dest))?;
    #[cfg(windows)]
    retry_file_operation(|| clear_readonly_tree(dest))?;
    Ok(())
}

/// Copies `files` (plus manifest and licence files) from `src` into `target`
/// atomically, recording `hash`.
fn install_package(
    src: &Path,
    target: &Path,
    files: &[PathBuf],
    hash: &str,
    publish: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let parent = target.parent().ok_or_else(|| io::Error::other("plugin target has no parent"))?;
    let name = target.file_name().and_then(|n| n.to_str()).ok_or_else(|| io::Error::other("bad target"))?;
    std::fs::create_dir_all(parent)?;
    let staging = parent.join(format!("{STAGING}{name}-{}", nonce()));
    let result = (|| {
        std::fs::create_dir_all(&staging)?;
        copy_file(&src.join(ide_extension::MANIFEST_FILE), &staging.join(ide_extension::MANIFEST_FILE))?;
        for file in files {
            let to = staging.join(file);
            if let Some(dir) = to.parent() {
                std::fs::create_dir_all(dir)?;
            }
            copy_file(&src.join(file), &to)?;
        }
        for name in LICENSE_FILES.iter().copied().chain([ide_extension::package::SIGNATURE_FILE]) {
            if src.join(name).is_file() {
                copy_file(&src.join(name), &staging.join(name))?;
            }
        }
        std::fs::write(staging.join(HASH_FILE), hash)?;
        std::fs::File::create_new(staging.join(AWAITING_START))?;
        publish(&staging, target)
    })();
    if result.is_err() {
        let _ = remove_package_dir(&staging);
    }
    result
}

/// A version as a directory name (semver: `[0-9A-Za-z.+-]`).
fn version_dir(version: &str) -> io::Result<&str> {
    let ok = !version.is_empty()
        && version.len() <= 64
        && !version.starts_with('.')
        && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'));
    if ok { Ok(version) } else { Err(io::Error::other(format!("version {version:?} cannot name a directory"))) }
}

/// Reinstalling a version gives its new contents a fresh directory. The part after
/// `~` is a storage suffix, not part of the plugin's manifest version.
fn stored_version(directory: &str) -> io::Result<&str> {
    let Some((version, suffix)) = directory.split_once('~') else { return version_dir(directory) };
    let valid_suffix = suffix.split_once('-').is_some_and(|(time, pid)| {
        !time.is_empty()
            && time.len() <= 32
            && time.bytes().all(|b| b.is_ascii_hexdigit())
            && pid.parse::<u32>().is_ok()
    });
    if !valid_suffix {
        return Err(io::ErrorKind::InvalidData.into());
    }
    version_dir(version)
}

fn read_pointer(root: &Path, name: &str) -> Option<String> {
    read_install_pointer(root, name).ok().flatten()
}

fn read_install_pointer(root: &Path, name: &str) -> io::Result<Option<String>> {
    match retry_file_operation(|| std::fs::read_to_string(root.join(name))) {
        Ok(value) => {
            let value = value.trim();
            stored_version(value)?;
            Ok(Some(value.to_owned()))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Replaces the pointer file `name` atomically.
fn write_pointer(root: &Path, name: &str, version: &str) -> io::Result<()> {
    use std::io::Write;

    let mut tmp = tempfile::NamedTempFile::new_in(root)?;
    tmp.write_all(version.as_bytes())?;
    let tmp = tmp.into_temp_path();
    rename(&tmp, &root.join(name))
}

/// The directory of a plugin's active version under its `root`
/// (`<plugins>/<id>`): `<root>/<active>`, or `root` itself in the flat layout.
pub fn active_dir(root: &Path) -> Option<PathBuf> {
    if let Some(v) = read_pointer(root, ACTIVE_FILE) {
        let dir = root.join(v);
        return dir.join(ide_extension::MANIFEST_FILE).is_file().then_some(dir);
    }
    root.join(ide_extension::MANIFEST_FILE).is_file().then(|| root.to_path_buf())
}

/// The exact previously confirmed package. Several packages can share a manifest version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PreviousPackage {
    directory: String,
    pub version: String,
}

impl PreviousPackage {
    fn new(directory: String) -> io::Result<Self> {
        let version = stored_version(&directory)?.to_owned();
        Ok(Self { directory, version })
    }
}

pub(super) fn previous_package(root: &Path) -> Option<PreviousPackage> {
    let previous = read_pointer(root, PREVIOUS_FILE)?;
    let path = root.join(&previous);
    if active_dir(root).as_deref() == Some(path.as_path()) || !path.join(ide_extension::MANIFEST_FILE).is_file() {
        return None;
    }
    PreviousPackage::new(previous).ok()
}

pub fn previous_version(root: &Path) -> Option<String> {
    previous_package(root).map(|package| package.version)
}

/// Moves a flat install (`<root>/plugin.toml`) to `<root>/<version>/`.
fn migrate_flat(root: &Path, version_of: impl Fn(&Path) -> Option<String>) -> io::Result<()> {
    if read_install_pointer(root, ACTIVE_FILE)?.is_some() || !root.join(ide_extension::MANIFEST_FILE).is_file() {
        return Ok(());
    }
    let version = version_of(root).unwrap_or_else(|| "0.0.0".into());
    let version = version_dir(&version).map(str::to_owned).unwrap_or_else(|_| "0.0.0".into());
    let parent = root.parent().unwrap_or(Path::new("."));
    let name = root.file_name().and_then(|n| n.to_str()).ok_or_else(|| io::Error::other("bad plugin directory"))?;
    // `.old-<name>-…` is restored by `recover` if this is interrupted.
    let old = parent.join(format!("{OLD}{name}-{}", nonce()));
    rename(root, &old)?;
    if let Err(error) = std::fs::create_dir(root) {
        rename(&old, root)?;
        return Err(error);
    }
    let migrate = write_pointer(root, ACTIVE_FILE, &version).and_then(|()| rename(&old, &root.join(&version)));
    if let Err(error) = migrate {
        remove_package_dir(root)?;
        rename(&old, root)?;
        return Err(error);
    }
    Ok(())
}

pub(super) fn awaiting_start(dir: &Path) -> io::Result<bool> {
    retry_file_operation(|| dir.join(AWAITING_START).try_exists())
}

pub(super) fn confirm_start(dir: &Path) -> io::Result<()> {
    match retry_file_operation(|| std::fs::remove_file(dir.join(AWAITING_START))) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Installs `files` of `src` and makes the new directory active.
/// Returns the last confirmed package available for rollback.
pub(super) fn install_version(
    src: &Path,
    root: &Path,
    version: &str,
    files: &[PathBuf],
    hash: &str,
    version_of: impl Fn(&Path) -> Option<String>,
) -> io::Result<Option<PreviousPackage>> {
    install_version_with(src, root, version, files, hash, version_of, rename)
}

fn install_version_with(
    src: &Path,
    root: &Path,
    version: &str,
    files: &[PathBuf],
    hash: &str,
    version_of: impl Fn(&Path) -> Option<String>,
    publish: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<Option<PreviousPackage>> {
    let version = version_dir(version)?;
    std::fs::create_dir_all(root)?;
    migrate_flat(root, version_of)?;
    let mut directory = version.to_owned();
    if root.join(&directory).try_exists()? {
        directory = format!("{version}~{}", nonce());
    }
    let target = root.join(&directory);
    let current = read_install_pointer(root, ACTIVE_FILE)?;
    let previous = read_install_pointer(root, PREVIOUS_FILE)?;
    let fallback = match current {
        Some(current) => {
            let dir = root.join(&current);
            if dir.join(ide_extension::MANIFEST_FILE).try_exists()? && !awaiting_start(&dir)? {
                Some(current)
            } else {
                previous.clone().filter(|previous| previous != &current)
            }
        }
        None => None,
    }
    .map(PreviousPackage::new)
    .transpose()?;
    install_package(src, &target, files, hash, publish)?;
    let mut previous_written = false;
    let activate = (|| {
        if let Some(package) = &fallback
            && previous.as_deref() != Some(package.directory.as_str())
        {
            write_pointer(root, PREVIOUS_FILE, &package.directory)?;
            previous_written = true;
        }
        write_pointer(root, ACTIVE_FILE, &directory)
    })();
    if let Err(error) = activate {
        let restore = if previous_written {
            match previous {
                Some(v) => write_pointer(root, PREVIOUS_FILE, &v),
                None => retry_file_operation(|| std::fs::remove_file(root.join(PREVIOUS_FILE))),
            }
        } else {
            Ok(())
        };
        let _ = remove_package_dir(&target);
        return Err(match restore {
            Ok(()) => error,
            Err(restore) => io::Error::new(
                error.kind(),
                format!("{error}; could not restore the previous plugin version pointer: {restore}"),
            ),
        });
    }
    Ok(fallback)
}

/// Makes the exact previous package active again.
pub(super) fn activate_previous(root: &Path, previous: &PreviousPackage) -> io::Result<PathBuf> {
    let dir = root.join(&previous.directory);
    if read_install_pointer(root, PREVIOUS_FILE)?.as_deref() != Some(previous.directory.as_str())
        || !dir.join(ide_extension::MANIFEST_FILE).is_file()
    {
        return Err(io::Error::other("the previous plugin package is no longer installed"));
    }
    write_pointer(root, ACTIVE_FILE, &previous.directory)?;
    let _ = std::fs::remove_file(root.join(PREVIOUS_FILE));
    Ok(dir)
}

/// Which versions of a plugin are in use, to go back to if installing it with others fails.
pub(super) struct Snapshot {
    active: Option<String>,
    previous: Option<String>,
    installed: bool,
}

pub(super) fn snapshot(root: &Path) -> io::Result<Snapshot> {
    Ok(Snapshot {
        active: read_install_pointer(root, ACTIVE_FILE)?,
        previous: read_install_pointer(root, PREVIOUS_FILE)?,
        installed: active_dir(root).is_some(),
    })
}

/// Undoes [`install_version`], which put a package in `added` since `before`:
/// the versions in use then are again. Returns the active one, if any.
pub(super) fn restore(root: &Path, before: &Snapshot, added: &Path) -> io::Result<Option<PathBuf>> {
    let remove_pointer = |name: &str| match retry_file_operation(|| std::fs::remove_file(root.join(name))) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    };
    if !before.installed {
        remove_pointer(ACTIVE_FILE)?;
        remove_pointer(PREVIOUS_FILE)?;
        remove_package_dir(added)?;
        // Kept when it holds something else.
        let _ = std::fs::remove_dir(root);
        return Ok(None);
    }
    let active = match &before.active {
        Some(active) => active.clone(),
        // The flat layout: installing moved it to a version directory.
        None => read_install_pointer(root, PREVIOUS_FILE)?
            .ok_or_else(|| io::Error::other("the earlier plugin package is no longer installed"))?,
    };
    write_pointer(root, ACTIVE_FILE, &active)?;
    match &before.previous {
        Some(previous) => write_pointer(root, PREVIOUS_FILE, previous)?,
        None => remove_pointer(PREVIOUS_FILE)?,
    }
    prune(root);
    Ok(active_dir(root))
}

/// Removes versions other than the active and the previous one.
pub fn prune(root: &Path) {
    // An unreadable pointer might name an installed package. Do not prune in that case.
    let Ok(Some(active)) = read_install_pointer(root, ACTIVE_FILE) else { return };
    let Ok(previous) = read_install_pointer(root, PREVIOUS_FILE) else { return };
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for e in entries.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if path.is_dir() && name != active && previous.as_deref() != Some(name.as_str()) {
            let _ = remove_package_dir(&path);
        }
    }
}

/// Undoes interrupted installs in `dir`: restores `.old-<name>-*` when
/// `<name>` is missing, and removes leftover staging and old directories.
pub fn recover(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        // Inside a versioned plugin: staging and old versions of a version swap.
        if path.is_dir() && read_pointer(&path, ACTIVE_FILE).is_some() {
            recover(&path);
            continue;
        }
        let Some(file) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned) else { continue };
        if file.starts_with(STAGING) {
            let _ = remove_package_dir(&path);
        } else if let Some(rest) = file.strip_prefix(OLD) {
            // `<name>-<nonce>-<pid>`: the name is everything before the last two parts.
            let parts: Vec<&str> = rest.rsplitn(3, '-').collect();
            let name = parts.get(2).copied().unwrap_or_default();
            let target = dir.join(name);
            // A layout migration interrupted after creating the new root: it is still empty.
            if !name.is_empty()
                && target.is_dir()
                && active_dir(&target).is_none()
                && let Err(e) = remove_package_dir(&target)
            {
                tracing::warn!(path = %target.display(), "cannot restore interrupted plugin install: {e}");
                continue;
            }
            if !name.is_empty() && !target.exists() {
                tracing::warn!("restoring {} after an interrupted install", target.display());
                let _ = rename(&path, &target);
            } else {
                let _ = remove_package_dir(&path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_uninstall_records_reject_paths_outside_the_package() {
        let tmp = tempfile::tempdir().unwrap();
        let mut pending = PendingUninstall {
            id: "p".into(),
            name: "Plugin".into(),
            version: "1.0.0".into(),
            flat: false,
            directory: None,
            secrets: vec!["key".into()],
            error: None,
        };
        remember_uninstall(tmp.path(), &pending, &tmp.path().join("p/1.0.0")).unwrap();
        assert_eq!(pending_uninstalls(tmp.path())[0].secrets, ["key"]);
        for (id, version) in [
            ("../outside", "1"),
            ("/outside", "1"),
            (".data", "p"),
            ("other", "1"),
            ("p", "../outside"),
            ("p", "1/nested"),
        ] {
            pending.id = id.into();
            pending.version = version.into();
            std::fs::write(uninstall_file(tmp.path(), "p"), serde_json::to_vec(&pending).unwrap()).unwrap();
            assert!(pending_uninstalls(tmp.path()).is_empty(), "{id}/{version}");
        }
        pending.id = "invalid-1-0-0".into();
        assert!(remember_uninstall(tmp.path(), &pending, &tmp.path().join("other/1.0.0")).is_err());
        forget_uninstall(tmp.path(), "p").unwrap();
        assert!(pending_uninstalls(tmp.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn pending_uninstall_records_do_not_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let pending = PendingUninstall {
            id: "p".into(),
            name: "Plugin".into(),
            version: "1.0.0".into(),
            flat: false,
            directory: None,
            secrets: Vec::new(),
            error: None,
        };
        let record = outside.path().join("p.json");
        std::fs::write(&record, "untouched").unwrap();
        let parent = tmp.path().join(".uninstall");
        symlink(outside.path(), &parent).unwrap();
        assert!(remember_uninstall(tmp.path(), &pending, &tmp.path().join("p/1.0.0")).is_err());
        assert!(forget_uninstall(tmp.path(), "p").is_err());
        assert!(pending_uninstalls(tmp.path()).is_empty());
        std::fs::remove_file(&parent).unwrap();
        std::fs::create_dir(&parent).unwrap();
        symlink(&record, uninstall_file(tmp.path(), "p")).unwrap();
        assert!(remember_uninstall(tmp.path(), &pending, &tmp.path().join("p/1.0.0")).is_err());
        assert!(pending_uninstalls(tmp.path()).is_empty());
        forget_uninstall(tmp.path(), "p").unwrap();
        symlink(&record, parent.join("p.tmp")).unwrap();
        remember_uninstall(tmp.path(), &pending, &tmp.path().join("p/1.0.0")).unwrap();
        assert_eq!(pending_uninstalls(tmp.path()).len(), 1);
        assert_eq!(std::fs::read_to_string(&record).unwrap(), "untouched");
    }

    #[cfg(windows)]
    #[test]
    fn pending_uninstall_records_do_not_follow_junctions() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let record = outside.path().join("p.json");
        std::fs::write(&record, "untouched").unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(tmp.path().join(".uninstall"))
            .arg(outside.path())
            .status()
            .unwrap();
        assert!(status.success());
        let pending = PendingUninstall {
            id: "p".into(),
            name: "Plugin".into(),
            version: "1.0.0".into(),
            flat: false,
            directory: None,
            secrets: Vec::new(),
            error: None,
        };
        assert!(remember_uninstall(tmp.path(), &pending, &tmp.path().join("p/1.0.0")).is_err());
        assert!(forget_uninstall(tmp.path(), "p").is_err());
        assert!(pending_uninstalls(tmp.path()).is_empty());
        assert_eq!(std::fs::read_to_string(record).unwrap(), "untouched");
    }

    #[test]
    fn sharing_denial_cannot_move_the_active_package_even_if_restore_would_fail() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let root = tmp.path().join("installed");
        let manifest = ide_extension::MANIFEST_FILE;
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join(manifest), "old").unwrap();
        install_version(&src, &root, "1.0.0", &[], "old", |_| None).unwrap();
        let old = active_dir(&root).unwrap();
        confirm_start(&old).unwrap();
        std::fs::write(src.join(manifest), "new").unwrap();

        let attempts = std::cell::Cell::new(0);
        let result = install_version_with(
            &src,
            &root,
            "1.0.0",
            &[],
            "new",
            |_| None,
            |from, to| {
                attempts.set(attempts.get() + 1);
                // The old algorithm could move the package away, then fail both to publish
                // staging and to restore the backup. Neither rename is needed for recovery now.
                if from == old {
                    return std::fs::rename(from, to);
                }
                Err(io::ErrorKind::PermissionDenied.into())
            },
        );
        assert!(result.is_err());
        assert_eq!(active_dir(&root).as_deref(), Some(old.as_path()));
        assert_eq!(std::fs::read_to_string(old.join(manifest)).unwrap(), "old");
        assert_eq!(attempts.get(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn reinstall_keeps_locked_old_files_and_retries_the_active_pointer() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let root = tmp.path().join("plugins/p");
        let version = root.join("1.0.0");
        let manifest = ide_extension::MANIFEST_FILE;
        let component = PathBuf::from("plugin.wasm");
        let files = std::slice::from_ref(&component);
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join(manifest), "old manifest").unwrap();
        std::fs::write(src.join(&component), "old bytes").unwrap();
        install_version(&src, &root, "1.0.0", files, "old", |_| None).unwrap();

        confirm_start(&version).unwrap();
        let old = version.join(&component);
        let mut permissions = std::fs::metadata(&old).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&old, permissions.clone()).unwrap();
        let held = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(old).unwrap();
        std::fs::write(src.join(manifest), "new manifest").unwrap();
        std::fs::write(src.join(&component), "new bytes").unwrap();
        std::fs::set_permissions(src.join(&component), permissions).unwrap();

        let pointer =
            std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(root.join(ACTIVE_FILE)).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            drop(pointer);
        });
        let result = install_version(&src, &root, "1.0.0", files, "new", |_| None);
        release.join().unwrap();
        let result = result.unwrap();
        assert_eq!(result.unwrap().directory, "1.0.0");
        let active = active_dir(&root).unwrap();
        assert_ne!(active, version);
        assert_eq!(std::fs::read_to_string(active.join(&component)).unwrap(), "new bytes");
        assert!(!std::fs::metadata(active.join(&component)).unwrap().permissions().readonly());
        confirm_start(&active).unwrap();
        drop(held);
        install_version(&src, &root, "2.0.0", files, "newer", |_| None).unwrap();
        prune(&root);
        assert!(!version.exists(), "obsolete readonly package cleaned up");
        clear_readonly_tree(&src).unwrap();
    }

    #[test]
    fn rollback_returns_to_the_reinstalled_copy_of_a_version() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let root = tmp.path().join("installed");
        let manifest = ide_extension::MANIFEST_FILE;
        std::fs::create_dir(&src).unwrap();

        std::fs::write(src.join(manifest), "old").unwrap();
        install_version(&src, &root, "1.0.0", &[], "old", |_| None).unwrap();
        let old = active_dir(&root).unwrap();
        confirm_start(&old).unwrap();
        std::fs::write(src.join(manifest), "new").unwrap();
        assert_eq!(install_version(&src, &root, "1.0.0", &[], "new", |_| None).unwrap().unwrap().directory, "1.0.0");
        let replacement = active_dir(&root).unwrap();
        assert_ne!(replacement, old);
        confirm_start(&replacement).unwrap();

        std::fs::write(src.join(manifest), "updated").unwrap();
        install_version(&src, &root, "2.0.0", &[], "updated", |_| None).unwrap();
        prune(&root);
        assert!(!old.exists());
        assert_eq!(previous_version(&root).as_deref(), Some("1.0.0"));
        activate_previous(&root, &previous_package(&root).unwrap()).unwrap();
        assert_eq!(active_dir(&root), Some(replacement.clone()));
        assert_eq!(std::fs::read_to_string(replacement.join(manifest)).unwrap(), "new");
    }

    #[test]
    fn versions_are_installed_side_by_side_and_rolled_back() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        std::fs::create_dir_all(&src).unwrap();
        let root = tmp.path().join("plugins/acme.tools");
        let version_of = |_: &Path| Some("0.9.0".to_owned());
        // A flat install from before versioning.
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(ide_extension::MANIFEST_FILE), "v0.9").unwrap();
        assert_eq!(active_dir(&root), Some(root.clone()));

        std::fs::write(src.join(ide_extension::MANIFEST_FILE), "v1").unwrap();
        assert_eq!(
            install_version(&src, &root, "1.0.0", &[], "h1", version_of).unwrap().map(|p| p.version).as_deref(),
            Some("0.9.0")
        );
        assert_eq!(active_dir(&root), Some(root.join("1.0.0")));
        confirm_start(&root.join("1.0.0")).unwrap();
        std::fs::write(src.join(ide_extension::MANIFEST_FILE), "v2").unwrap();
        assert_eq!(
            install_version(&src, &root, "2.0.0", &[], "h2", version_of).unwrap().map(|p| p.version).as_deref(),
            Some("1.0.0")
        );
        assert_eq!(previous_version(&root).as_deref(), Some("1.0.0"));
        prune(&root);
        assert!(!root.join("0.9.0").exists(), "older than previous: pruned");

        activate_previous(&root, &previous_package(&root).unwrap()).unwrap();
        assert_eq!(
            std::fs::read_to_string(active_dir(&root).unwrap().join(ide_extension::MANIFEST_FILE)).unwrap(),
            "v1"
        );
        assert_eq!(previous_version(&root), None);
        assert!(install_version(&src, &root, "../x", &[], "h", version_of).is_err());
    }

    #[test]
    fn recover_restores_an_interrupted_swap() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".old-acme.tools-1a2b-77")).unwrap();
        std::fs::write(tmp.path().join(".old-acme.tools-1a2b-77/v"), "1").unwrap();
        std::fs::create_dir_all(tmp.path().join(".staging-acme.tools-1a2c-77")).unwrap();
        std::fs::create_dir_all(tmp.path().join("x")).unwrap();
        std::fs::create_dir_all(tmp.path().join(".old-x-1-2")).unwrap();
        recover(tmp.path());
        assert_eq!(std::fs::read_to_string(tmp.path().join("acme.tools/v")).unwrap(), "1");
        let mut names: Vec<_> =
            std::fs::read_dir(tmp.path()).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["acme.tools", "x"]);
    }
}

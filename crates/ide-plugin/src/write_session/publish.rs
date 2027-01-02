//! Discard a backup only after verifying both the published bytes and the displaced file.
use super::{HostError, Staged, Version, io_error, open, source_version, verify, version_of};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;

pub(super) struct Publication<'a> {
    pub target: &'a Path,
    pub verified: &'a Version,
    pub digest: &'a blake3::Hasher,
    pub check: &'a dyn Fn() -> Result<(), HostError>,
}

impl Publication<'_> {
    fn confirm(&self, id: (u64, u128)) -> Result<Version, HostError> {
        let mut file = open(self.target).map_err(io_error)?;
        if version_of(&file).map_err(io_error)?.id != id {
            return Err(HostError::Stale);
        }
        let actual = verify(&mut file, self.digest, self.check)?;
        if source_version(self.target)? != actual {
            return Err(HostError::Stale);
        }
        Ok(actual)
    }

    pub fn create(&self, output: Staged) -> Result<Option<String>, HostError> {
        (self.check)()?;
        let staged = output.retain();
        create_new(&staged, self.target).map_err(|e| {
            HostError::Failed(format!(
                "Could not create {}: {e}\nNew file: {}",
                self.target.display(),
                staged.display()
            ))
        })?;
        self.confirm(self.verified.id)?;
        Ok(None)
    }

    pub fn install(
        &self,
        output: Staged,
        old: &Version,
        private: bool,
        replace: impl FnOnce(&Path, &Path, &Path) -> io::Result<()>,
        restore: impl FnOnce(&Path, &Path) -> io::Result<()>,
    ) -> Result<Option<String>, HostError> {
        let target = self.target;
        let backup = output.path().with_extension("bak");
        if !missing(&backup) || fs::metadata(target).map_err(io_error)?.permissions().readonly() {
            return Err(HostError::Failed(format!("Cannot safely replace {}", target.display())));
        }
        let permissions = Permissions::read(target, private).map_err(io_error)?;
        #[cfg(unix)]
        let output = {
            let mut output = output;
            permissions.apply(output.file()).map_err(io_error)?;
            output
        };
        if source_version(target)? != *old || source_version(output.path())? != *self.verified {
            return Err(HostError::Stale);
        }
        (self.check)()?;
        let staged = output.retain();
        // A Windows writer's mtime can settle on close. Never use that new timestamp as proof of the content.
        let result = replace(target, &staged, &backup).map_err(io_error).and_then(|()| self.confirm(self.verified.id));
        let error = match result {
            Ok(confirmed) => return finish_overwrite(target, &confirmed, &backup, old, |path| fs::remove_file(path)),
            Err(error) => error,
        };

        // ReplaceFileW 1176 normally leaves both names, 1177 moves the old one to the backup.
        // Recover based on observed identities, never by overwriting an intervening arrival.
        let mut message = format!("Could not confirm save of {}: {error}", target.display());
        if missing(target) {
            let recovered = if source_version(&backup).as_ref() == Ok(old) {
                restore(&backup, target)
                    .map_err(io_error)
                    .and_then(|()| if source_version(target)? == *old { Ok(()) } else { Err(HostError::Stale) })
            } else if missing(&backup) {
                match self.restore_new(&staged, &permissions) {
                    Ok(()) => {
                        return Ok(Some(format!("Recovered {}. New copy: {}", target.display(), staged.display())));
                    }
                    Err(e) => Err(e),
                }
            } else {
                Err(HostError::Stale)
            };
            match recovered {
                Ok(()) => message.push_str("\nOriginal restored."),
                Err(e) => message.push_str(&format!("\nTarget not restored: {e}")),
            }
        }
        if !missing(&staged) {
            message.push_str(&format!("\nStaging path: {}", staged.display()));
        }
        if !missing(&backup) {
            message.push_str(&format!("\nOriginal backup: {}", backup.display()));
        }
        Err(HostError::Failed(message))
    }

    // Only on exceptional loss of both the target and backup. A hard link would let a
    // subsequent truncation destroy both names of the only complete copy.
    fn restore_new(&self, staged: &Path, permissions: &Permissions) -> Result<(), HostError> {
        let mut source = open(staged).map_err(io_error)?;
        if version_of(&source).map_err(io_error)?.id != self.verified.id {
            return Err(HostError::Stale);
        }
        let mut recovery = Staged::create(staged.parent().unwrap()).map_err(io_error)?;
        let mut remaining = self.digest.count();
        let mut buf = [0; 64 * 1024];
        while remaining > 0 {
            (self.check)()?;
            let n = remaining.min(buf.len() as u64) as usize;
            source.read_exact(&mut buf[..n]).map_err(io_error)?;
            io::Write::write_all(recovery.file(), &buf[..n]).map_err(io_error)?;
            remaining -= n as u64;
        }
        permissions.apply(recovery.file()).map_err(io_error)?;
        recovery.file().sync_all().map_err(io_error)?;
        let verified = verify(recovery.file(), self.digest, self.check)?;
        let copy = recovery.retain();
        create_new(&copy, self.target)
            .map_err(|e| HostError::Failed(format!("{e}; recovery copy: {}", copy.display())))?;
        self.confirm(verified.id).map(drop)
    }
}

pub(super) fn finish_overwrite(
    target: &Path,
    confirmed: &Version,
    backup: &Path,
    old: &Version,
    remove: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<Option<String>, HostError> {
    if source_version(backup).as_ref() != Ok(old) {
        return Ok(Some(format!(
            "Saved {}. Check concurrent changes in backup: {}",
            target.display(),
            backup.display()
        )));
    }
    // External writers do not share the target lock. Recheck the name before discarding the old bytes.
    if source_version(target).as_ref() != Ok(confirmed) {
        return Err(HostError::Failed(format!(
            "Could not confirm {} before cleanup. Original backup: {}",
            target.display(),
            backup.display()
        )));
    }
    Ok(remove(backup)
        .err()
        .map(|e| format!("Saved {}. Could not remove backup {}: {e}", target.display(), backup.display())))
}

fn missing(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
}

#[cfg(unix)]
struct Permissions {
    original: File,
    private: bool,
}

#[cfg(unix)]
impl Permissions {
    fn read(target: &Path, private: bool) -> io::Result<Self> {
        let original = File::options().read(true).write(true).open(target)?;
        Ok(Self { original, private })
    }

    fn apply(&self, output: &File) -> io::Result<()> {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let original = self.original.metadata()?;
        let new = output.metadata()?;
        if !self.private && (original.uid(), original.gid()) != (new.uid(), new.gid()) {
            return Err(io::Error::other("cannot preserve file ownership"));
        }
        let mode = if self.private { 0o600 } else { original.mode() & 0o777 };
        // Remove inherited entries before widening the mode. A chmod alone could
        // enable a named ACL entry that did not have access to the original.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        {
            use rustix::fs::{XattrFlags, fgetxattr, fgetxattr_query, fremovexattr, fsetxattr};
            use rustix::io::Errno;
            const ACL: &str = "system.posix_acl_access";
            match fremovexattr(output, ACL) {
                Ok(()) | Err(Errno::NODATA | Errno::OPNOTSUPP) => {}
                Err(e) => return Err(e.into()),
            }
            if !self.private {
                match fgetxattr_query(&self.original, ACL) {
                    Ok(len) => {
                        let mut bytes = vec![0; len];
                        let size = fgetxattr(&self.original, ACL, &mut bytes[..])?;
                        fsetxattr(output, ACL, &bytes[..size], XattrFlags::empty())?;
                    }
                    Err(Errno::NODATA | Errno::OPNOTSUPP) => {}
                    Err(e) => return Err(e.into()),
                }
            }
        }
        #[cfg(target_vendor = "apple")]
        if !self.private {
            use std::os::fd::AsRawFd;
            // SAFETY: both fds are live, no copy state is required for copying only the ACL.
            if unsafe {
                libc::fcopyfile(self.original.as_raw_fd(), output.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_ACL)
            } != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        output.set_permissions(fs::Permissions::from_mode(mode))
    }
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn create_new(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    Ok(renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?)
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
pub(super) fn replace(target: &Path, staged: &Path, backup: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    // Preserve exactly the entry displaced, even if a third version won the race.
    renameat_with(CWD, staged, CWD, target, RenameFlags::EXCHANGE)?;
    create_new(staged, backup)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android", target_vendor = "apple"))))]
fn create_new(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    fs::remove_file(from)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android", target_vendor = "apple"))))]
pub(super) fn replace(_: &Path, _: &Path, _: &Path) -> io::Result<()> {
    Err(io::Error::other("atomic exchange unavailable; save to a new file"))
}

#[cfg(windows)]
pub(super) fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain([0]).collect()
}

#[cfg(windows)]
struct Permissions(Vec<u8>);

#[cfg(windows)]
impl Permissions {
    fn read(target: &Path, _: bool) -> io::Result<Self> {
        use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, GetFileSecurityW};
        let path = wide(target);
        let mut size = 0;
        // SAFETY: the first call only queries the size for the NUL-terminated path.
        unsafe { GetFileSecurityW(path.as_ptr(), DACL_SECURITY_INFORMATION, std::ptr::null_mut(), 0, &mut size) };
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut descriptor = vec![0; size as usize];
        // SAFETY: the output has `size` writable bytes; both buffers live through the call.
        if unsafe {
            GetFileSecurityW(path.as_ptr(), DACL_SECURITY_INFORMATION, descriptor.as_mut_ptr().cast(), size, &mut size)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(descriptor))
    }

    // ReplaceFileW normally transfers the DACL itself. Only recovery without an original needs this.
    fn apply(&self, output: &File) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, SetKernelObjectSecurity};
        // SAFETY: the descriptor was returned by GetFileSecurityW and the file is still open.
        if unsafe {
            SetKernelObjectSecurity(
                output.as_raw_handle(),
                DACL_SECURITY_INFORMATION,
                self.0.as_ptr().cast_mut().cast(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(all(windows, test))]
#[test]
fn staged_file_is_owner_only_before_any_data_is_written() {
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::DACL_SECURITY_INFORMATION;
    let dir = tempfile::tempdir().unwrap();
    let staged = Staged::create(dir.path()).unwrap();
    let permissions = Permissions::read(staged.path(), true).unwrap();
    let mut text = std::ptr::null_mut();
    let mut len = 0;
    // SAFETY: Windows allocates a NUL-terminated string for the live descriptor.
    unsafe {
        assert_ne!(
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                permissions.0.as_ptr().cast_mut().cast(),
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                &mut len,
            ),
            0
        );
        let sddl = String::from_utf16_lossy(std::slice::from_raw_parts(text, len as usize));
        windows_sys::Win32::Foundation::LocalFree(text.cast());
        assert_eq!(sddl.trim_end_matches('\0'), "D:P(A;;FA;;;OW)");
    }
}

#[cfg(windows)]
fn create_new(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;
    // SAFETY: both paths are NUL-terminated and live through the call. MoveFileW refuses an existing destination.
    if unsafe { MoveFileW(wide(from).as_ptr(), wide(to).as_ptr()) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
pub(super) fn replace(target: &Path, staged: &Path, backup: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let (to, from, backup) = (wide(target), wide(staged), wide(backup));
    // SAFETY: all three paths are NUL-terminated and remain live for the call.
    let ok =
        unsafe { ReplaceFileW(to.as_ptr(), from.as_ptr(), backup.as_ptr(), 0, std::ptr::null(), std::ptr::null()) };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

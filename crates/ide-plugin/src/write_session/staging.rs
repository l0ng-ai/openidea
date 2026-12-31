//! A pending write owns a file, not whatever happens to be at its pathname on drop.
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

pub(super) struct Staged {
    file: Option<File>,
    path: PathBuf,
    #[cfg(unix)]
    parent: File,
}

impl Staged {
    pub fn create(parent: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        let directory = File::open(parent)?;
        let (file, path) = tempfile::Builder::new()
            .prefix(".openidea-tmp-")
            .rand_bytes(16)
            .disable_cleanup(true)
            .make_in(parent, |path| {
                #[cfg(unix)]
                {
                    use rustix::fs::{Mode, OFlags, openat};
                    let flags = OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
                    Ok(File::from(openat(&directory, path.file_name().unwrap(), flags, Mode::RUSR | Mode::WUSR)?))
                }
                #[cfg(windows)]
                create_private(path)
            })?
            .into_parts();
        Ok(Self {
            file: Some(file),
            path: path.to_path_buf(),
            #[cfg(unix)]
            parent: directory,
        })
    }

    pub fn file(&mut self) -> &mut File {
        self.file.as_mut().unwrap()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Close before ReplaceFileW. From here on only explicit recovery may move this name.
    pub fn retain(mut self) -> PathBuf {
        drop(self.file.take());
        std::mem::take(&mut self.path)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let Some(file) = &self.file else { return };
        #[cfg(unix)]
        let result = discard(&self.parent, self.path.file_name().unwrap(), file);
        #[cfg(windows)]
        let result = discard(file);
        if let Err(e) = result {
            tracing::warn!("cannot discard staged file {}: {e}", self.path.display());
        }
    }
}

#[cfg(unix)]
fn discard(parent: &File, name: &std::ffi::OsStr, file: &File) -> io::Result<()> {
    use rustix::fs::{AtFlags, Dir, statat, unlinkat};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    if meta.nlink() == 0 {
        return Ok(());
    }
    let id = rustix::fs::fstat(file)?;
    let ours = |name: &std::ffi::OsStr| {
        statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|s| (s.st_dev, s.st_ino) == (id.st_dev, id.st_ino))
    };
    if ours(name) {
        unlinkat(parent, name, AtFlags::empty())?;
    } else if meta.nlink() == 1 {
        // Only scan on a rename. Never guess between multiple hard links.
        for entry in Dir::read_from(parent)? {
            let entry = entry?;
            if entry.ino() == meta.ino() {
                let moved = std::ffi::OsStr::from_bytes(entry.file_name().to_bytes());
                if ours(moved) {
                    unlinkat(parent, moved, AtFlags::empty())?;
                    break;
                }
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CREATE_NEW, CreateFileW, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, WRITE_DAC,
    };

    let path = super::publish::wide(path);
    let sddl = "D:P(A;;FA;;;OW)\0".encode_utf16().collect::<Vec<_>>();
    let mut descriptor = std::ptr::null_mut();
    // SAFETY: the SDDL is NUL-terminated. Windows allocates the descriptor, freed after CreateFileW.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    // SAFETY: the path and descriptor remain valid until this call returns. CREATE_NEW never opens a pre-existing entry.
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &attrs,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    let result = if handle == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        // SAFETY: this is the sole owner of a newly created handle.
        Ok(unsafe { File::from_raw_handle(handle) })
    };
    // SAFETY: ConvertStringSecurityDescriptorToSecurityDescriptorW returned this allocation.
    unsafe { LocalFree(descriptor) };
    result
}

#[cfg(windows)]
fn discard(file: &File) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the buffer is a live FILE_DISPOSITION_INFO and the handle was opened with DELETE access.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

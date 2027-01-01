//! A guest describes the output in order, without ever naming the temporary file.
use crate::{HostError, sandbox::MAX_WRITE_BYTES};
use staging::Staged;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

mod publish;
mod staging;

#[cfg(test)]
mod tests;

#[derive(PartialEq, Eq)]
pub(crate) struct Version {
    pub size: u64,
    pub revision: String,
    id: (u64, u128),
}

fn io_error(error: io::Error) -> HostError {
    match error.kind() {
        io::ErrorKind::NotFound => HostError::NotFound(error.to_string()),
        io::ErrorKind::InvalidInput => HostError::Invalid(error.to_string()),
        _ => HostError::Failed(error.to_string()),
    }
}

#[cfg(windows)]
fn identity(file: &File) -> io::Result<(u64, u128)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx};
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the borrowed handle remains open and FileIdInfo writes exactly one FILE_ID_INFO.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            std::ptr::from_mut(&mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.VolumeSerialNumber, u128::from_le_bytes(info.FileId.Identifier)))
}

fn version_of(file: &File) -> io::Result<Version> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a regular file"));
    }
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), u128::from(meta.ino()))
    };
    #[cfg(windows)]
    let identity = identity(file)?;
    let size = meta.len();
    let modified = meta.modified()?.duration_since(std::time::UNIX_EPOCH);
    let nanos = match modified {
        Ok(t) => t.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    };
    let stamp = format!("{}:{}:{size}:{nanos}", identity.0, identity.1);
    Ok(Version { size, revision: blake3::hash(stamp.as_bytes()).to_hex().to_string(), id: identity })
}

// Check before opening too: opening a FIFO for reading can block indefinitely.
fn open(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a regular file"));
    }
    File::open(path)
}

pub(crate) fn source_version(path: &Path) -> Result<Version, HostError> {
    open(path).and_then(|file| version_of(&file)).map_err(io_error)
}

fn target_version(path: &Path) -> Result<Option<Version>, HostError> {
    match source_version(path) {
        Ok(version) => Ok(Some(version)),
        Err(HostError::NotFound(_)) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The latest native Save As choice for this plugin. A path alone is not overwrite consent.
pub(crate) struct SaveChoice {
    requested: String,
    real: PathBuf,
    selected: Result<Option<Version>, HostError>,
}

impl SaveChoice {
    pub fn capture(requested: String, real: PathBuf) -> Self {
        let selected = target_version(&real);
        Self { requested, real, selected }
    }

    pub fn applies(&self, requested: &str, real: &Path) -> bool {
        self.requested == requested || self.real == real
    }

    pub fn validate(self, session: &Session) -> Result<(), HostError> {
        let baseline =
            if session.target == session.source { Some(&session.original) } else { session.destination.as_ref() };
        if self.real != session.target || self.selected?.as_ref() != baseline {
            return Err(HostError::Stale);
        }
        Ok(())
    }
}

pub(crate) struct Session {
    source: PathBuf,
    target: PathBuf,
    input: File,
    original: Version,
    destination: Option<Version>,
    output: Staged,
    digest: blake3::Hasher,
}

impl Session {
    pub fn begin(source: &Path, expected: &str, target: &Path) -> Result<Self, HostError> {
        let input = open(source).map_err(io_error)?;
        let original = version_of(&input).map_err(io_error)?;
        if original.revision != expected {
            return Err(HostError::Stale);
        }
        let destination = if source == target { None } else { target_version(target)? };
        let parent = target.parent().ok_or_else(|| HostError::Invalid("missing target directory".into()))?;
        let output = Staged::create(parent).map_err(io_error)?;
        Ok(Self {
            source: source.into(),
            target: target.into(),
            input,
            original,
            destination,
            output,
            digest: blake3::Hasher::new(),
        })
    }

    pub fn copy_range(
        &mut self,
        offset: u64,
        length: u64,
        mut check: impl FnMut() -> Result<(), HostError>,
    ) -> Result<(), HostError> {
        if offset > self.original.size || length > self.original.size - offset {
            return Err(HostError::Invalid("range outside source file".into()));
        }
        self.input.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        let mut left = length;
        let mut buf = [0u8; 64 * 1024];
        while left > 0 {
            check()?;
            let n = left.min(buf.len() as u64) as usize;
            self.input
                .read_exact(&mut buf[..n])
                .map_err(|e| if e.kind() == io::ErrorKind::UnexpectedEof { HostError::Stale } else { io_error(e) })?;
            self.append(&buf[..n])?;
            left -= n as u64;
        }
        Ok(())
    }

    pub fn append(&mut self, data: &[u8]) -> Result<(), HostError> {
        if data.len() > MAX_WRITE_BYTES {
            return Err(HostError::Invalid("append exceeds 16 MiB".into()));
        }
        self.output.file().write_all(data).map_err(io_error)?;
        self.digest.update(data);
        Ok(())
    }

    /// Returns a warning if the save succeeded but a recovery file needs attention.
    pub fn commit(
        self,
        check: impl Fn() -> Result<(), HostError>,
        authorize: impl FnOnce(&Path, &Path) -> Result<bool, HostError>,
    ) -> Result<Option<String>, HostError> {
        self.commit_with(check, authorize, publish::replace)
    }

    fn commit_with(
        self,
        check: impl Fn() -> Result<(), HostError>,
        authorize: impl FnOnce(&Path, &Path) -> Result<bool, HostError>,
        replace: impl FnOnce(&Path, &Path, &Path) -> io::Result<()>,
    ) -> Result<Option<String>, HostError> {
        self.commit_with_recovery(check, authorize, replace, |from, to| fs::hard_link(from, to))
    }

    fn commit_with_recovery(
        self,
        check: impl Fn() -> Result<(), HostError>,
        authorize: impl FnOnce(&Path, &Path) -> Result<bool, HostError>,
        replace: impl FnOnce(&Path, &Path, &Path) -> io::Result<()>,
        restore: impl FnOnce(&Path, &Path) -> io::Result<()>,
    ) -> Result<Option<String>, HostError> {
        let Self { source, target, input, original, destination, mut output, digest } = self;
        drop(input);
        check()?;
        output.file().sync_all().map_err(io_error)?;
        let verified = verify(output.file(), &digest, &check)?;
        let _guard = ide_core::replace::lock_target(&target);
        check()?;
        let private = authorize(&source, &target)?;
        if source_version(output.path()).as_ref() != Ok(&verified)
            || target_version(&source)?.as_ref() != Some(&original)
            || (target != source && target_version(&target)? != destination)
        {
            return Err(HostError::Stale);
        }
        let old = if target == source { Some(&original) } else { destination.as_ref() };
        let publication = publish::Publication { target: &target, digest: &digest, verified: &verified, check: &check };
        match old {
            None => publication.create(output),
            Some(old) => publication.install(output, old, private, replace, restore),
        }
    }
}

/// Check the original byte stream, not a new metadata sample taken after a rename.
fn verify(
    file: &mut File,
    digest: &blake3::Hasher,
    check: &dyn Fn() -> Result<(), HostError>,
) -> Result<Version, HostError> {
    let before = version_of(file).map_err(io_error)?;
    if before.size != digest.count() {
        return Err(HostError::Failed("file length failed verification".into()));
    }
    let mut actual = blake3::Hasher::new();
    file.rewind().map_err(io_error)?;
    let mut buf = [0; 64 * 1024];
    let mut left = before.size;
    while left > 0 {
        check()?;
        let n = left.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..n]).map_err(io_error)?;
        actual.update(&buf[..n]);
        left -= n as u64;
    }
    if actual.finalize() != digest.finalize() || version_of(file).map_err(io_error)? != before {
        return Err(HostError::Failed("file content failed verification".into()));
    }
    Ok(before)
}

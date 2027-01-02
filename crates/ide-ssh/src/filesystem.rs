//! Filesystem operations shared by deployment and remote development bootstrap.
use crate::ftp::FtpFs;
use crate::sftp::{RemoteEntry, SftpFs};
use ide_core::remote_settings::FtpConnection;
use ide_core::{CancellationToken, IdeError, IdeResult};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

/// Boxed future returned by [`CustomRemoteFs`] implementations.
pub type FsFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Pluggable remote filesystem transport (such as iroh P2P) backed outside `ide-ssh`.
pub trait CustomRemoteFs: Send + Sync {
    fn home(&self) -> FsFuture<'_, IdeResult<String>>;
    fn resolve<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<String>>;
    fn stat<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<Option<RemoteEntry>>>;
    fn list<'a>(&'a self, dir: &'a str) -> FsFuture<'a, IdeResult<Vec<RemoteEntry>>>;
    fn read<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<Vec<u8>>>;
    fn read_bounded<'a>(&'a self, remote: &'a str, max_bytes: u64) -> FsFuture<'a, IdeResult<Vec<u8>>>;
    fn write<'a>(&'a self, path: &'a str, data: &'a [u8], mtime: Option<u32>) -> FsFuture<'a, IdeResult<()>>;
    fn upload_cancellable<'a>(
        &'a self,
        local: &'a Path,
        remote: &'a str,
        preserve_time: bool,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>>;
    fn upload_new<'a>(
        &'a self,
        local: &'a Path,
        remote: &'a str,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>>;
    fn download_cancellable<'a>(
        &'a self,
        remote: &'a str,
        local: &'a Path,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>>;
    fn symlink<'a>(&'a self, target: &'a str, link: &'a str) -> FsFuture<'a, IdeResult<()>>;
    fn create_dir<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>>;
    fn mkdir_all<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>>;
    fn remove<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>>;
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> FsFuture<'a, IdeResult<()>>;
    fn close(&self) -> FsFuture<'_, ()>;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FsConnection {
    Sftp {
        ssh: String,
    },
    /// `server`: the deployment server whose saved password is used.
    Ftp {
        server: String,
        secure: bool,
        ftp: FtpConnection,
    },
    /// Paired remote `openidea-server` reachable over iroh P2P.
    Iroh {
        host: String,
    },
    Local,
}

pub enum RemoteFs {
    Sftp(SftpFs),
    Ftp(FtpFs),
    Custom(Box<dyn CustomRemoteFs>),
    Local,
}

impl RemoteFs {
    /// Keeps SSH bootstrap callers explicitly on SFTP.
    pub fn new(sftp: SftpSession) -> Self {
        Self::Sftp(SftpFs::new(sftp))
    }

    /// Lets [`RemoteFs::tree`] list a whole folder tree with one command over `shell`.
    pub fn with_shell(self, shell: std::sync::Arc<crate::Session>) -> Self {
        match self {
            Self::Sftp(fs) => Self::Sftp(fs.with_shell(shell)),
            other => other,
        }
    }

    /// See [`SftpFs::tree`]; `None` means list folder by folder.
    pub async fn tree(&self, dir: &str, prune: &[String]) -> Option<Vec<RemoteEntry>> {
        match self {
            Self::Sftp(fs) => fs.tree(dir, prune).await,
            Self::Ftp(_) | Self::Custom(_) | Self::Local => None,
        }
    }

    pub async fn home(&self) -> IdeResult<String> {
        match self {
            Self::Sftp(fs) => fs.home().await,
            Self::Ftp(fs) => Ok(fs.home()),
            Self::Custom(fs) => fs.home().await,
            Self::Local => {
                dirs::home_dir().map(|p| path_string(&p)).ok_or_else(|| IdeError::invalid("Home folder is unavailable"))
            }
        }
    }

    pub async fn resolve(&self, path: &str) -> IdeResult<String> {
        match self {
            Self::Sftp(fs) => fs.resolve(path).await,
            Self::Ftp(fs) => Ok(fs.resolve(path)),
            Self::Custom(fs) => fs.resolve(path).await,
            Self::Local => {
                let expanded = crate::expand(path.trim());
                let path = if path.trim().is_empty() || path.trim() == "~" {
                    std::path::PathBuf::from(self.home().await?)
                } else {
                    expanded
                };
                let path = if path.is_absolute() { path } else { std::env::current_dir()?.join(path) };
                Ok(path_string(&path))
            }
        }
    }

    pub async fn stat(&self, path: &str) -> IdeResult<Option<RemoteEntry>> {
        match self {
            Self::Sftp(fs) => fs.stat(path).await,
            Self::Ftp(fs) => fs.stat(path).await,
            Self::Custom(fs) => fs.stat(path).await,
            Self::Local => match tokio::fs::metadata(path).await {
                Ok(meta) => Ok(Some(local_entry(path, meta).await?)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.into()),
            },
        }
    }

    /// Whether the regular file at `remote` has the size and, to the second, the time of `local`, as
    /// an upload that preserves times leaves it. One request; anything unclear is a no. FTP isn't
    /// asked, because its `stat` lists the whole folder. Nor does it hold for a file saved just now: two
    /// saves within a second can share their size and time.
    pub async fn up_to_date(&self, local: &Path, remote: &str) -> bool {
        let there = match self {
            Self::Ftp(_) => None,
            Self::Sftp(fs) => fs.stat_file(remote).await,
            Self::Custom(_) | Self::Local => self.stat(remote).await.ok().flatten().filter(|e| !e.is_dir),
        };
        // Only after the answer, so that a save while waiting for it counts.
        let here = Self::Local.stat(&path_string(local)).await.ok().flatten();
        let (Some(there), Some(here)) = (there, here) else { return false };
        let Some(saved) = here.mtime else { return false };
        if (there.size, there.mtime) != (here.size, here.mtime) || just_saved(saved) {
            return false;
        }
        // Only a local upload carries the permissions over, and one onto the file itself stays an error.
        let to = Path::new(remote);
        !matches!(self, Self::Local)
            || (there.permissions == here.permissions && to.is_file() && reject_same_file(local, to).await.is_ok())
    }

    pub async fn list(&self, dir: &str) -> IdeResult<Vec<RemoteEntry>> {
        match self {
            Self::Sftp(fs) => fs.list(dir).await,
            Self::Ftp(fs) => fs.list(dir).await,
            Self::Custom(fs) => fs.list(dir).await,
            Self::Local => {
                let mut read = tokio::fs::read_dir(dir).await?;
                let mut entries = Vec::new();
                while let Some(e) = read.next_entry().await? {
                    let path = path_string(&e.path());
                    entries.push(local_entry(&path, tokio::fs::symlink_metadata(e.path()).await?).await?);
                }
                entries.sort_by(|a, b| {
                    b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                });
                Ok(entries)
            }
        }
    }

    pub async fn read(&self, path: &str) -> IdeResult<Vec<u8>> {
        match self {
            Self::Sftp(fs) => fs.read(path).await,
            Self::Ftp(fs) => fs.read(path).await,
            Self::Custom(fs) => fs.read(path).await,
            Self::Local => Ok(tokio::fs::read(path).await?),
        }
    }

    pub async fn write(&self, path: &str, data: &[u8], mtime: Option<u32>) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.write(path, data, mtime).await,
            Self::Ftp(fs) => fs.write(path, data, mtime).await,
            Self::Custom(fs) => fs.write(path, data, mtime).await,
            Self::Local => {
                if let Some(parent) = Path::new(path).parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                tokio::fs::write(path, data).await?;
                if let Some(t) = mtime {
                    set_mtime(path, t).await;
                }
                Ok(())
            }
        }
    }

    pub async fn upload(&self, local: &Path, remote: &str, preserve_time: bool) -> IdeResult<()> {
        self.upload_cancellable(local, remote, preserve_time, &CancellationToken::new()).await
    }

    /// SFTP and custom transports stream into a temporary name and replace `remote` only after
    /// the file is closed. FTP and local uploads keep their existing copy.
    pub async fn upload_cancellable(
        &self,
        local: &Path,
        remote: &str,
        preserve_time: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match self {
            Self::Sftp(fs) => fs.upload_cancellable(local, remote, preserve_time, cancel).await,
            Self::Ftp(fs) => fs.upload(local, remote, preserve_time).await,
            Self::Custom(fs) => fs.upload_cancellable(local, remote, preserve_time, cancel).await,
            Self::Local => {
                reject_same_file(local, Path::new(remote)).await?;
                let mtime = preserve_time.then(|| crate::sftp::mtime_of(local)).flatten();
                copy_file(local, Path::new(remote)).await?;
                if let Some(t) = mtime {
                    set_mtime(remote, t).await;
                }
                Ok(())
            }
        }
    }

    /// Exclusive creation keeps imports from overwriting a concurrent copy.
    pub async fn upload_new(&self, local: &Path, remote: &str, cancel: &CancellationToken) -> IdeResult<()> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match self {
            Self::Sftp(fs) => fs.upload_new(local, remote, cancel).await,
            Self::Ftp(fs) => fs.upload_new(local, remote, cancel).await,
            Self::Custom(fs) => fs.upload_new(local, remote, cancel).await,
            Self::Local => {
                let mut input = tokio::fs::File::open(local).await?;
                let mut output = tokio::fs::OpenOptions::new().write(true).create_new(true).open(remote).await?;
                let result = async {
                    copy_stream(&mut input, &mut output, cancel).await?;
                    #[cfg(unix)]
                    output.set_permissions(input.metadata().await?.permissions()).await?;
                    Ok(())
                }
                .await;
                drop(output);
                if result.is_err() {
                    let _ = tokio::fs::remove_file(remote).await;
                }
                result
            }
        }
    }

    /// Creates the link itself, preserving a relative or dangling target.
    pub async fn symlink(&self, target: &str, link: &str) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.symlink(target, link).await,
            Self::Ftp(_) => Err(IdeError::invalid("Cannot create a symbolic link over FTP")),
            Self::Custom(fs) => fs.symlink(target, link).await,
            #[cfg(unix)]
            Self::Local => Ok(tokio::fs::symlink(target, link).await?),
            #[cfg(not(unix))]
            Self::Local => Err(IdeError::invalid("Cannot create a symbolic link on this client")),
        }
    }

    pub async fn create_dir(&self, path: &str) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.create_dir(path).await,
            Self::Ftp(fs) => fs.create_dir(path).await,
            Self::Custom(fs) => fs.create_dir(path).await,
            Self::Local => Ok(tokio::fs::create_dir(path).await?),
        }
    }

    pub async fn download(&self, remote: &str, local: &Path) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.download(remote, local).await,
            Self::Ftp(fs) => fs.download(remote, local).await,
            Self::Custom(fs) => fs.download_cancellable(remote, local, &CancellationToken::new()).await,
            Self::Local => {
                reject_same_file(Path::new(remote), local).await?;
                copy_file(Path::new(remote), local).await
            }
        }
    }

    /// Reads `remote` into memory up to `max_bytes`, checking live remote metadata before transfer
    /// and aborting the stream immediately if the file exceeds `max_bytes`. Never writes to disk
    /// or touches the Remote Host edit cache.
    pub async fn read_bounded(&self, remote: &str, max_bytes: u64) -> IdeResult<Vec<u8>> {
        if let Ok(Some(entry)) = self.stat(remote).await {
            if entry.is_dir {
                return Err(IdeError::invalid(format!("Cannot read folder: {remote}")));
            }
            if entry.size > max_bytes {
                return Err(IdeError::invalid(format!("File exceeds maximum size of {max_bytes} bytes")));
            }
        }
        match self {
            Self::Sftp(fs) => fs.read_bounded(remote, max_bytes).await,
            Self::Ftp(fs) => fs.read_bounded(remote, max_bytes).await,
            Self::Custom(fs) => fs.read_bounded(remote, max_bytes).await,
            Self::Local => {
                let meta = tokio::fs::metadata(remote).await?;
                if meta.is_dir() {
                    return Err(IdeError::invalid(format!("Cannot read folder: {remote}")));
                }
                if meta.len() > max_bytes {
                    return Err(IdeError::invalid(format!("File exceeds maximum size of {max_bytes} bytes")));
                }
                let mut input = tokio::fs::File::open(remote).await?;
                let mut buf = Vec::with_capacity(meta.len().min(max_bytes) as usize);
                let cancel = CancellationToken::new();
                copy_stream_bounded(&mut input, &mut buf, &cancel, Some(max_bytes)).await?;
                Ok(buf)
            }
        }
    }

    pub async fn download_cancellable(&self, remote: &str, local: &Path, cancel: &CancellationToken) -> IdeResult<()> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match self {
            Self::Sftp(fs) => fs.download_cancellable(remote, local, cancel).await,
            Self::Custom(fs) => fs.download_cancellable(remote, local, cancel).await,
            Self::Ftp(fs) => {
                let result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(IdeError::cancelled()),
                    r = fs.download(remote, local) => r,
                };
                if result.is_err() {
                    let _ = tokio::fs::remove_file(local).await;
                }
                result
            }
            Self::Local => {
                reject_same_file(Path::new(remote), local).await?;
                if let Some(parent) = local.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                let mut input = tokio::fs::File::open(remote).await?;
                let mut output = tokio::fs::File::create(local).await?;
                let copied = copy_stream(&mut input, &mut output, cancel).await;
                let closed = tokio::io::AsyncWriteExt::shutdown(&mut output).await.map_err(IdeError::from);
                drop(output);
                let result = copied.and(closed);
                if result.is_err() {
                    let _ = tokio::fs::remove_file(local).await;
                }
                result
            }
        }
    }

    pub async fn mkdir_all(&self, path: &str) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.mkdir_all(path).await,
            Self::Ftp(fs) => fs.mkdir_all(path).await,
            Self::Custom(fs) => fs.mkdir_all(path).await,
            Self::Local => Ok(tokio::fs::create_dir_all(path).await?),
        }
    }

    pub async fn remove(&self, path: &str) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.remove(path).await,
            Self::Ftp(fs) => fs.remove(path).await,
            Self::Custom(fs) => fs.remove(path).await,
            Self::Local => {
                let meta = tokio::fs::symlink_metadata(path).await?;
                if meta.is_dir() {
                    tokio::fs::remove_dir_all(path).await?;
                } else {
                    tokio::fs::remove_file(path).await?;
                }
                Ok(())
            }
        }
    }

    pub async fn rename(&self, from: &str, to: &str) -> IdeResult<()> {
        match self {
            Self::Sftp(fs) => fs.rename(from, to).await,
            Self::Ftp(fs) => fs.rename(from, to).await,
            Self::Custom(fs) => fs.rename(from, to).await,
            Self::Local => Ok(tokio::fs::rename(from, to).await?),
        }
    }

    /// Probe actual write access, including ACLs and read-only mounts.
    pub async fn test(&self, path: &str) -> IdeResult<()> {
        let path = self.resolve(path).await?;
        let entry =
            self.stat(&path).await?.ok_or_else(|| IdeError::not_found(format!("Folder does not exist: {path}")))?;
        if !entry.is_dir {
            return Err(IdeError::invalid(format!("Not a folder: {path}")));
        }
        if matches!(self, Self::Local) {
            let name = format!(
                ".openidea-write-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos()
            );
            let probe = Path::new(&path).join(name);
            let mut file =
                tokio::fs::OpenOptions::new().write(true).create_new(true).open(&probe).await.map_err(|e| {
                    IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        format!("Folder is not writable: {path}: {e}"),
                    )
                })?;
            use tokio::io::AsyncWriteExt;
            let result = file.write_all(b"test").await;
            drop(file);
            let cleanup = tokio::fs::remove_file(probe).await;
            result.and(cleanup).map_err(|e| {
                IdeError::new(
                    ide_core::error::ErrorKind::PermissionDenied,
                    format!("Folder is not writable: {path}: {e}"),
                )
            })?;
        } else {
            self.list(&path).await?;
        }
        Ok(())
    }

    pub async fn close(&self) {
        match self {
            Self::Sftp(fs) => fs.close().await,
            Self::Ftp(fs) => fs.close().await,
            Self::Custom(fs) => fs.close().await,
            Self::Local => {}
        }
    }
}

pub(crate) async fn copy_stream(
    input: &mut (impl tokio::io::AsyncRead + Unpin),
    output: &mut (impl tokio::io::AsyncWrite + Unpin),
    cancel: &CancellationToken,
) -> IdeResult<()> {
    copy_stream_bounded(input, output, cancel, None).await
}

pub(crate) async fn copy_stream_bounded(
    input: &mut (impl tokio::io::AsyncRead + Unpin),
    output: &mut (impl tokio::io::AsyncWrite + Unpin),
    cancel: &CancellationToken,
    max_bytes: Option<u64>,
) -> IdeResult<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(IdeError::cancelled()),
        result = async {
            let mut buf = vec![0; 64 * 1024];
            let mut total: u64 = 0;
            loop {
                let len = input.read(&mut buf).await?;
                if len == 0 { break; }
                total = total.saturating_add(len as u64);
                if max_bytes.is_some_and(|limit| total > limit) {
                    return Err(IdeError::invalid(format!(
                        "File exceeds maximum size of {} bytes",
                        max_bytes.unwrap_or_default()
                    )));
                }
                output.write_all(&buf[..len]).await?;
            }
            output.flush().await?;
            Ok(())
        } => result,
    }
}

/// Copies without holding the file in memory: deployments can include large archives.
async fn copy_file(from: &Path, to: &Path) -> IdeResult<()> {
    if let Some(parent) = to.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::copy(from, to).await?;
    Ok(())
}

/// Sets the time of a file on this machine; when that fails, the file only looks newer.
fn just_saved(mtime: u32) -> bool {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    now.abs_diff(u64::from(mtime)) <= 2
}

pub async fn set_mtime(path: impl AsRef<Path>, seconds: u32) {
    let path = path.as_ref();
    let result = async {
        let file = tokio::fs::OpenOptions::new().write(true).open(path).await?.into_std().await;
        file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(u64::from(seconds)))
    };
    if let Err(e) = result.await {
        tracing::debug!("Cannot set the time of {}: {e}", path.display());
    }
}

fn path_string(path: &Path) -> String {
    let path = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    path
}

async fn local_entry(path: &str, meta: std::fs::Metadata) -> IdeResult<RemoteEntry> {
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        crate::sftp::mode_string(meta.permissions().mode())
    };
    #[cfg(not(unix))]
    let permissions = if meta.permissions().readonly() { "r--r--r--" } else { "rw-rw-rw-" }.to_owned();
    let is_dir = meta.is_dir() || (meta.is_symlink() && tokio::fs::metadata(path).await.is_ok_and(|m| m.is_dir()));
    Ok(RemoteEntry {
        name: Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned(),
        path: path.to_owned(),
        is_dir,
        is_symlink: meta.is_symlink(),
        size: meta.len(),
        mtime: meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|t| t.as_secs().try_into().ok()),
        permissions,
    })
}

/// Check the original paths before staging a local transfer in a temporary file.
pub async fn reject_same_file(from: &Path, to: &Path) -> IdeResult<()> {
    let source = tokio::fs::metadata(from).await?;
    let target = match tokio::fs::metadata(to).await {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    #[cfg(unix)]
    let same = {
        use std::os::unix::fs::MetadataExt;
        source.dev() == target.dev() && source.ino() == target.ino()
    };
    #[cfg(not(unix))]
    let same = {
        let _ = (source, target);
        tokio::fs::canonicalize(from).await? == tokio::fs::canonicalize(to).await?
    };
    if same {
        Err(IdeError::invalid(format!("Source and destination are the same file: {}", from.display())))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn copy_stream_bounded_stops_immediately_once_limit_is_exceeded() {
        let cancel = CancellationToken::new();
        let mut exact_in = std::io::Cursor::new(vec![b'a'; 128]);
        let mut exact_out = Vec::new();
        copy_stream_bounded(&mut exact_in, &mut exact_out, &cancel, Some(128)).await.unwrap();
        assert_eq!(exact_out.len(), 128);

        let mut big_in = std::io::Cursor::new(vec![b'b'; 512 * 1024]);
        let mut big_out = Vec::new();
        let err = copy_stream_bounded(&mut big_in, &mut big_out, &cancel, Some(128 * 1024)).await.unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
        // Stopped at the first chunk past the limit instead of draining the whole 512 KiB stream.
        assert!(big_out.len() <= 128 * 1024);
        assert!(big_in.position() < 512 * 1024);
    }
}

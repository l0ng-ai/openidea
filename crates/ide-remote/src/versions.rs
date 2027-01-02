//! Last successful transfers, independent of the editable Remote Host copies.
use ide_core::{CancellationToken, IdeError, IdeResult, event::DeploymentConflict, ipc_path::to_ipc};
use ide_ssh::RemoteFs;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, MutexGuard};

pub struct Versions<'a> {
    pub(crate) cache: &'a Path,
    pub(crate) server: &'a str,
    pub(crate) locks: &'a [Mutex<()>],
}

pub(crate) struct FileVersion<'a> {
    _lock: MutexGuard<'a, ()>,
    key: blake3::Hash,
    path: PathBuf,
}

impl Versions<'_> {
    // Serialize the check, transfer and baseline update for overlapping saves.
    pub(crate) async fn lock(&self, root: &Path, remote: &str) -> FileVersion<'_> {
        let key = blake3::hash(format!("{}\0{}\0{remote}", to_ipc(root), self.server).as_bytes());
        let path = self.cache.join("deployment-versions").join(key.to_hex().as_str());
        FileVersion { _lock: self.locks[usize::from(key.as_bytes()[0]) % self.locks.len()].lock().await, key, path }
    }
}

fn transfer_dir() -> IdeResult<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("openidea-deployment-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    Ok(builder.tempdir()?)
}

pub(crate) struct Snapshot {
    _dir: tempfile::TempDir,
    pub path: PathBuf,
    pub hash: blake3::Hash,
}

/// Freeze the bytes used for approval and for the next baseline, even if the editor saves again.
pub(crate) async fn snapshot(path: &Path, cancel: &CancellationToken) -> IdeResult<Snapshot> {
    let dir = transfer_dir()?;
    let dest = dir.path().join("local");
    let output = tokio::fs::File::create(&dest).await?;
    let hash = digest(path, Some(output), cancel).await?;
    Ok(Snapshot { _dir: dir, path: dest, hash })
}

pub(crate) async fn digest(
    path: &Path,
    mut copy: Option<tokio::fs::File>,
    cancel: &CancellationToken,
) -> IdeResult<blake3::Hash> {
    let mut file = tokio::fs::File::open(path).await?;
    // Before the content, so that a save while it is read doesn't give these bytes its time.
    let meta = file.metadata().await?;
    let mut buf = vec![0; 64 * 1024];
    let mut hash = blake3::Hasher::new();
    loop {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let n = file.read(&mut buf).await?;
        if n == 0 {
            if let Some(mut out) = copy {
                out.flush().await?;
                #[cfg(unix)]
                out.set_permissions(meta.permissions()).await?;
                if let Ok(time) = meta.modified() {
                    out.into_std().await.set_modified(time)?;
                }
            }
            return Ok(hash.finalize());
        }
        if let Some(out) = &mut copy {
            out.write_all(&buf[..n]).await?;
        }
        hash.update(&buf[..n]);
    }
}

impl FileVersion<'_> {
    /// Timestamps can be preserved by the server, rounded to a second, or missing.
    pub(crate) async fn conflict(
        &self,
        fs: &RemoteFs,
        remote: &str,
        local: blake3::Hash,
        approval: Option<&DeploymentConflict>,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<String>> {
        let previous = match tokio::fs::read(&self.path).await {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && approval.is_none() => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let Some(entry) = fs.stat(remote).await? else {
            return if approval.is_none() { Ok(None) } else { Err(IdeError::not_found(remote)) };
        };
        const MEMORY_LIMIT: u64 = 1024 * 1024;
        let current = if entry.size <= MEMORY_LIMIT {
            tokio::select! {
                () = cancel.cancelled() => return Err(IdeError::cancelled()),
                bytes = fs.read_bounded(remote, MEMORY_LIMIT) => blake3::hash(&bytes?),
            }
        } else {
            // Keep large transfers out of memory and separate from editable remote copies.
            let dir = transfer_dir()?;
            let copy = dir.path().join("remote");
            fs.download_cancellable(remote, &copy, cancel).await?;
            digest(&copy, None, cancel).await?
        };
        if previous == current.as_bytes() && approval.is_none() {
            return Ok(None);
        }
        let mut token = blake3::Hasher::new();
        token.update(self.key.as_bytes()).update(&previous).update(current.as_bytes()).update(local.as_bytes());
        let version = token.finalize().to_hex().to_string();
        Ok(approval.is_none_or(|c| c.version != version).then_some(version))
    }

    pub(crate) async fn record(&self, hash: blake3::Hash) -> IdeResult<()> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let dir = path.parent().unwrap();
            std::fs::create_dir_all(dir)?;
            let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
            tmp.write_all(hash.as_bytes())?;
            tmp.persist(path).map_err(|e| e.error)?;
            Ok(())
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn upload_uses_the_bytes_checked_before_a_concurrent_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        let approved = vec![17; 128 * 1024 + 1];
        std::fs::write(&path, &approved).unwrap();
        let stamp = ide_ssh::sftp::mtime_of(&path);
        let copy = snapshot(&path, &CancellationToken::new()).await.unwrap();
        std::fs::write(&path, "later save").unwrap();
        assert_eq!(std::fs::read(&copy.path).unwrap(), approved);
        assert_eq!(copy.hash, blake3::hash(&approved));
        assert_eq!(ide_ssh::sftp::mtime_of(&copy.path), stamp);
    }
}

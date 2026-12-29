//! Last successful transfers, independent of the editable Remote Host copies.
use ide_core::{CancellationToken, IdeError, IdeResult, event::DeploymentConflict, ipc_path::to_ipc};
use ide_ssh::RemoteFs;
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;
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

pub(crate) async fn digest(path: &Path, cancel: &CancellationToken) -> IdeResult<blake3::Hash> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut buf = vec![0; 64 * 1024];
    let mut hash = blake3::Hasher::new();
    loop {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let n = file.read(&mut buf).await?;
        if n == 0 {
            return Ok(hash.finalize());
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
            let mut builder = tempfile::Builder::new();
            builder.prefix("openidea-deployment-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o700));
            }
            let dir = builder.tempdir()?;
            let copy = dir.path().join("remote");
            fs.download_cancellable(remote, &copy, cancel).await?;
            digest(&copy, cancel).await?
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

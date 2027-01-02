//! SSH plugin API: reuses IDE-managed SSH configurations (`SshManager`) and
//! system keychain credentials in trusted projects without exposing secrets.
use super::api::PluginApi;
use ide_core::remote_settings::{SshAuth, SshConfiguration, SshProxyKind};
use ide_core::{CancellationToken, IdeError};
use ide_plugin::{
    HostError, PluginSshAuthKind, PluginSshExecRequest, PluginSshExecResult, PluginSshHostInfo, PluginSshRemoteEntry,
    PluginSshTransferResult,
};
use ide_ssh::sftp::SftpFs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Per-stream capture cap (stdout and stderr separately) for `ssh.exec`.
pub(super) const MAX_EXEC_OUTPUT_BYTES: usize = 512 * 1024;
/// Maximum command length for `ssh.exec`.
const MAX_COMMAND_BYTES: usize = 64 * 1024;
/// Maximum stdin payload for `ssh.exec`.
const MAX_STDIN_BYTES: usize = 1024 * 1024;
/// Maximum remote path length for SFTP / `cwd` / `directory`.
const MAX_REMOTE_PATH_BYTES: usize = 4096;
/// Maximum directory entries returned by `ssh.list-dir`.
const MAX_LIST_DIR_ENTRIES: usize = 4096;

pub(super) fn error(e: IdeError) -> HostError {
    use ide_core::error::ErrorKind;
    match e.kind {
        ErrorKind::NotFound => HostError::NotFound(e.message),
        ErrorKind::InvalidInput | ErrorKind::AlreadyExists => HostError::Invalid(e.message),
        ErrorKind::PermissionDenied => HostError::Denied(e.message),
        ErrorKind::Cancelled => HostError::Cancelled,
        _ => HostError::Failed(e.message),
    }
}

pub(super) fn host_info(config: &SshConfiguration) -> PluginSshHostInfo {
    PluginSshHostInfo {
        id: config.id.clone(),
        name: config.name.clone(),
        label: config.label(),
        host: config.host.clone(),
        port: config.port,
        user: config.user.clone(),
        auth: match config.auth {
            SshAuth::Password => PluginSshAuthKind::Password,
            SshAuth::KeyPair => PluginSshAuthKind::KeyPair,
            SshAuth::OpenSsh => PluginSshAuthKind::OpenSsh,
        },
        start_directory: config.start_directory.clone(),
        has_proxy: config.proxy.kind != SshProxyKind::None,
    }
}

fn remote_entry(entry: ide_ssh::RemoteEntry) -> PluginSshRemoteEntry {
    PluginSshRemoteEntry {
        name: entry.name,
        path: entry.path,
        is_dir: entry.is_dir,
        is_symlink: entry.is_symlink,
        size: entry.size,
        mtime: entry.mtime,
        permissions: entry.permissions,
    }
}

pub(super) fn validate_host_id(host_id: &str) -> Result<(), HostError> {
    if host_id.is_empty() || host_id.len() > 256 || host_id.chars().any(char::is_control) {
        return Err(HostError::Invalid("invalid SSH host id".into()));
    }
    Ok(())
}

fn normalize_posix_path(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if matches!(parts.last(), Some(&s) if s != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    if absolute {
        if parts.is_empty() { "/".to_owned() } else { format!("/{}", parts.join("/")) }
    } else if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    }
}

fn is_root_path(path: &str) -> bool {
    path.starts_with('/') && normalize_posix_path(path) == "/"
}

fn decode_exec_output(bytes: &[u8], truncated: bool) -> String {
    let slice =
        if truncated && bytes.len() == MAX_EXEC_OUTPUT_BYTES { trim_incomplete_utf8_tail(bytes) } else { bytes };
    String::from_utf8_lossy(slice).into_owned()
}

fn trim_incomplete_utf8_tail(bytes: &[u8]) -> &[u8] {
    let start = bytes.len().saturating_sub(3);
    match std::str::from_utf8(&bytes[start..]) {
        Ok(_) => bytes,
        Err(err) if err.error_len().is_none() => &bytes[..start + err.valid_up_to()],
        Err(_) => {
            let mut i = bytes.len();
            while i > 0 && (bytes[i - 1] & 0b1100_0000) == 0b1000_0000 {
                i -= 1;
            }
            if i > 0 {
                let lead_pos = i - 1;
                if let Err(e) = std::str::from_utf8(&bytes[lead_pos..])
                    && e.valid_up_to() == 0
                    && e.error_len().is_none()
                {
                    return &bytes[..lead_pos];
                }
            }
            bytes
        }
    }
}

pub(super) fn validate_remote_path(path: &str, allow_root: bool) -> Result<&str, HostError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_REMOTE_PATH_BYTES || trimmed.contains('\0') {
        return Err(HostError::Invalid("invalid remote path".into()));
    }
    if !allow_root && is_root_path(trimmed) {
        return Err(HostError::Invalid("remote path cannot be `/`".into()));
    }
    Ok(trimmed)
}

pub(super) fn validate_optional_dir(dir: Option<&str>) -> Result<Option<&str>, HostError> {
    match dir {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else if trimmed.len() > MAX_REMOTE_PATH_BYTES || trimmed.contains('\0') {
                Err(HostError::Invalid("invalid remote directory".into()))
            } else {
                Ok(Some(trimmed))
            }
        }
    }
}

async fn run_with_timeout<T, F>(cancel: &CancellationToken, timeout: Duration, fut: F) -> Result<T, HostError>
where
    F: std::future::Future<Output = Result<T, HostError>>,
{
    if cancel.is_cancelled() {
        return Err(HostError::Cancelled);
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(HostError::Cancelled),
        res = tokio::time::timeout(timeout, fut) => match res {
            Ok(inner) => inner,
            Err(_) => Err(HostError::Failed("SSH operation timed out".into())),
        },
    }
}

async fn open_sftp(ssh: &ide_ssh::SshManager, host_id: &str) -> Result<SftpFs, HostError> {
    let session = ssh.session(host_id).await.map_err(error)?;
    let sftp = session.sftp().await.map_err(error)?;
    Ok(SftpFs::new(sftp))
}

impl PluginApi {
    /// Returns the IDE host owning `SshManager` once `root` is confirmed to be an open,
    /// trusted project.
    pub(super) fn ssh_host(&self, root: &Path, client: Option<&str>) -> Result<Arc<crate::Host>, HostError> {
        let workspace = self.shared.workspace().ok_or(HostError::Cancelled)?;
        if !workspace.projects().iter().any(|r| r == root) {
            return Err(HostError::NotFound("project is not open".into()));
        }
        if !workspace.trusted(root) {
            return Err(HostError::Denied("project is not trusted".into()));
        }
        if let Some(client) = client
            && let Some(client_root) = self.shared.project_of(client)
            && client_root != root
        {
            return Err(HostError::Denied("SSH access requires the invoking window's project".into()));
        }
        workspace.database_host().ok_or_else(|| HostError::Invalid("SSH subsystem is unavailable on this host".into()))
    }
}

pub(super) async fn upload_file(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    local_path: &Path,
    remote_path: &str,
    preserve_mtime: bool,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<PluginSshTransferResult, HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, false)?;
    let started = Instant::now();
    run_with_timeout(cancel, timeout, async {
        let meta = tokio::fs::metadata(local_path).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                HostError::NotFound(format!("{}: no such file", local_path.display()))
            } else {
                HostError::Failed(e.to_string())
            }
        })?;
        if !meta.is_file() {
            return Err(HostError::Invalid(format!("{}: not a regular file", local_path.display())));
        }
        let bytes = meta.len();
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let res = fs.upload_cancellable(local_path, &resolved, preserve_mtime, cancel).await;
        fs.close().await;
        res.map_err(error)?;
        Ok(PluginSshTransferResult {
            remote_path: resolved,
            bytes,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        })
    })
    .await
}

pub(super) async fn download_file(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    remote_path: &str,
    local_path: &Path,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<PluginSshTransferResult, HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, false)?;
    let started = Instant::now();
    run_with_timeout(cancel, timeout, async {
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let res = fs.download_cancellable(&resolved, local_path, cancel).await;
        fs.close().await;
        res.map_err(error)?;
        let bytes = tokio::fs::metadata(local_path).await.map(|m| m.len()).unwrap_or(0);
        Ok(PluginSshTransferResult {
            remote_path: resolved,
            bytes,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        })
    })
    .await
}

pub(super) async fn stat(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    remote_path: &str,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<Option<PluginSshRemoteEntry>, HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, true)?;
    run_with_timeout(cancel, timeout, async {
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let res = fs.stat(&resolved).await;
        fs.close().await;
        Ok(res.map_err(error)?.map(remote_entry))
    })
    .await
}

pub(super) async fn list_dir(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    remote_path: &str,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<Vec<PluginSshRemoteEntry>, HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, true)?;
    run_with_timeout(cancel, timeout, async {
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let res = fs.list(&resolved).await;
        fs.close().await;
        let mut entries = res.map_err(error)?;
        if entries.len() > MAX_LIST_DIR_ENTRIES {
            entries.truncate(MAX_LIST_DIR_ENTRIES);
        }
        Ok(entries.into_iter().map(remote_entry).collect())
    })
    .await
}

pub(super) async fn mkdir(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    remote_path: &str,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<(), HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, false)?;
    run_with_timeout(cancel, timeout, async {
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let res = fs.mkdir_all(&resolved).await;
        fs.close().await;
        res.map_err(error)
    })
    .await
}

pub(super) async fn remove(
    ssh: &ide_ssh::SshManager,
    host_id: &str,
    remote_path: &str,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<(), HostError> {
    validate_host_id(host_id)?;
    let remote_path = validate_remote_path(remote_path, false)?;
    if matches!(normalize_posix_path(remote_path).as_str(), "." | "~") {
        return Err(HostError::Invalid("cannot remove the remote home directory".into()));
    }
    run_with_timeout(cancel, timeout, async {
        let fs = open_sftp(ssh, host_id).await?;
        let resolved = fs.resolve(remote_path).await.map_err(error)?;
        let normalized = normalize_posix_path(&resolved);
        if normalized == "/" {
            fs.close().await;
            return Err(HostError::Invalid("cannot remove `/`".into()));
        }
        if let Ok(home) = fs.home().await
            && normalized == normalize_posix_path(&home)
        {
            fs.close().await;
            return Err(HostError::Invalid("cannot remove the remote home directory".into()));
        }
        let res = fs.remove(&resolved).await;
        fs.close().await;
        res.map_err(error)
    })
    .await
}

pub(super) async fn exec(
    ssh: &ide_ssh::SshManager,
    req: &PluginSshExecRequest,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<PluginSshExecResult, HostError> {
    validate_host_id(&req.host_id)?;
    if req.command.trim().is_empty() || req.command.len() > MAX_COMMAND_BYTES || req.command.contains('\0') {
        return Err(HostError::Invalid("command must be non-empty, without NUL, and at most 64 KiB".into()));
    }
    if req.stdin.as_ref().is_some_and(|s| s.len() > MAX_STDIN_BYTES) {
        return Err(HostError::Invalid("stdin exceeds 1 MiB".into()));
    }
    let cwd = validate_optional_dir(req.cwd.as_deref())?;
    if req.raw && cwd.is_some() {
        return Err(HostError::Invalid("`cwd` cannot be combined with `raw: true`".into()));
    }
    let command = match cwd {
        Some(dir) => format!("cd {} || exit $?\n{}", ide_ssh::shell::tilde_quote(dir), req.command),
        None => req.command.clone(),
    };
    let started = Instant::now();
    run_with_timeout(cancel, timeout, async {
        let session = ssh.session(&req.host_id).await.map_err(error)?;
        let out = session
            .exec_bounded(&command, req.stdin.as_deref(), req.raw, MAX_EXEC_OUTPUT_BYTES, cancel)
            .await
            .map_err(error)?;
        Ok(PluginSshExecResult {
            exit_code: out.code,
            stdout: decode_exec_output(&out.stdout, out.truncated),
            stderr: decode_exec_output(&out.stderr, out.truncated),
            truncated: out.truncated,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_posix_path_collapses_root_and_home_aliases() {
        assert_eq!(normalize_posix_path("/"), "/");
        assert_eq!(normalize_posix_path("///"), "/");
        assert_eq!(normalize_posix_path("/."), "/");
        assert_eq!(normalize_posix_path("/.."), "/");
        assert_eq!(normalize_posix_path("/deploy/.."), "/");
        assert_eq!(normalize_posix_path("/a/b/../c/"), "/a/c");
        assert_eq!(normalize_posix_path("."), ".");
        assert_eq!(normalize_posix_path("./a/.."), ".");
        assert_eq!(normalize_posix_path("~"), "~");
        assert_eq!(normalize_posix_path("~/"), "~");
        assert_eq!(normalize_posix_path("~/deploy/.."), "~");
        assert_eq!(normalize_posix_path("~/deploy/app"), "~/deploy/app");
    }

    #[test]
    fn validate_remote_path_rejects_root_variants_when_disallowed() {
        for bad in ["", "   ", "/", "///", "/.", "/..", "/tmp/..", "/a/b/../.."] {
            assert!(validate_remote_path(bad, false).is_err(), "expected error for {bad:?}");
        }
        assert!(validate_remote_path("/", true).is_ok());
        assert!(validate_remote_path("/deploy/file.txt", false).is_ok());
    }

    #[test]
    fn trim_incomplete_utf8_tail_drops_partial_multibyte_sequence() {
        // '中' is [0xE4, 0xB8, 0xAD]
        assert_eq!(trim_incomplete_utf8_tail(&[b'a', 0xE4, 0xB8]), b"a");
        assert_eq!(trim_incomplete_utf8_tail(&[0xB8, 0xAD, 0xE4]), &[0xB8, 0xAD]);
        assert_eq!(trim_incomplete_utf8_tail(&[0xE4, 0xB8, 0xAD]), &[0xE4, 0xB8, 0xAD]);
        // 4-byte emoji truncated to 3 bytes: [0xF0, 0x9F, 0x98]
        assert_eq!(trim_incomplete_utf8_tail(&[0x80, 0xF0, 0x9F, 0x98]), &[0x80]);
        // Genuine invalid byte stays intact for lossy replacement.
        assert_eq!(trim_incomplete_utf8_tail(&[b'a', 0xFF]), &[b'a', 0xFF]);
    }
}

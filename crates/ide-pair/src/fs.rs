//! Streaming filesystem operations over multiplexed [`crate::PeerRole::Desktop`] iroh connections.
//!
//! Each `StreamRequest::Fs` bi-stream speaks length-prefixed JSON messages for metadata
//! operations (`Home`, `Resolve`, `Stat`, `List`, `CreateDir`, `MkdirAll`, `Remove`, `Rename`,
//! `Symlink`) and length-prefixed 64 KiB raw binary chunks for streaming `Download` and `Upload`
//! transfers. Uploads stage into a sibling temporary file and atomically persist only after
//! receiving the clean EOF marker (`0u32`), and downloads stage into a local temporary file
//! beside the destination so cancellations or dropped links never corrupt existing files.

use crate::{Connection, PairError, RecvStream, SendStream, StreamRequest, open_stream};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

/// Chunk size used for streaming binary file transfers over QUIC.
const CHUNK_SIZE: usize = 64 * 1024;
/// Upper bound on a single binary chunk frame accepted from the peer.
const MAX_CHUNK_FRAME: usize = 1024 * 1024;
/// Upper bound on a metadata request JSON payload.
const MAX_REQ_BYTES: usize = 1024 * 1024;
/// Upper bound on a metadata reply JSON payload (large directory listings).
const MAX_REPLY_BYTES: usize = 64 * 1024 * 1024;
/// Binary stream sentinel: clean end of file.
const FRAME_EOF: u32 = 0;
/// Binary stream sentinel: error frame followed by a length-prefixed JSON [`FsError`].
const FRAME_ERR: u32 = u32::MAX;

/// A remote directory entry reported over an iroh filesystem stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: Option<u32>,
    pub permissions: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FsErrorKind {
    NotFound,
    PermissionDenied,
    AlreadyExists,
    InvalidInput,
    Io,
    Cancelled,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{message}")]
pub struct FsError {
    pub kind: FsErrorKind,
    pub message: String,
}

impl FsError {
    pub fn new(kind: FsErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub fn cancelled() -> Self {
        Self::new(FsErrorKind::Cancelled, "Cancelled")
    }

    fn from_io(path: Option<&str>, error: std::io::Error) -> Self {
        let kind = match error.kind() {
            std::io::ErrorKind::NotFound => FsErrorKind::NotFound,
            std::io::ErrorKind::PermissionDenied => FsErrorKind::PermissionDenied,
            std::io::ErrorKind::AlreadyExists => FsErrorKind::AlreadyExists,
            std::io::ErrorKind::InvalidInput => FsErrorKind::InvalidInput,
            _ => FsErrorKind::Io,
        };
        let message = match path {
            Some(p) => format!("{p}: {error}"),
            None => error.to_string(),
        };
        Self { kind, message }
    }

    fn from_pair(error: PairError) -> Self {
        match error {
            PairError::Refused(msg) if msg.contains("invalid stream header") => Self::new(
                FsErrorKind::Unavailable,
                "This remote openidea-server does not support P2P file browsing and transfers yet. Update openidea-server on the remote host and retry.",
            ),
            PairError::Refused(msg) => Self::new(FsErrorKind::PermissionDenied, msg),
            PairError::Connect(msg) => Self::new(FsErrorKind::Unavailable, msg),
            PairError::Ticket => Self::new(FsErrorKind::InvalidInput, "not an OpenIDEA pairing code"),
            PairError::Io(e) => Self::from_io(None, e),
        }
    }
}

pub type FsResult<T> = Result<T, FsError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum FsRequest {
    Home,
    Resolve {
        path: String,
    },
    Stat {
        path: String,
    },
    List {
        dir: String,
    },
    CreateDir {
        path: String,
    },
    MkdirAll {
        path: String,
    },
    Remove {
        path: String,
    },
    Rename {
        from: String,
        to: String,
    },
    Symlink {
        target: String,
        link: String,
    },
    /// Streams raw file bytes from server to client, optionally capped at `max_bytes`.
    Download {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u64>,
    },
    /// Streams raw file bytes from client to server.
    Upload {
        path: String,
        #[serde(default)]
        exclusive: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mtime: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<u32>,
    },
}

impl FsRequest {
    fn is_idempotent(&self) -> bool {
        matches!(self, Self::Home | Self::Resolve { .. } | Self::Stat { .. } | Self::List { .. })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum FsReply {
    Ok,
    Path { path: String },
    Stat { entry: Option<FsEntry> },
    List { entries: Vec<FsEntry> },
    DownloadReady { size: u64 },
    Err { error: FsError },
}

async fn write_json<T: Serialize>(send: &mut SendStream, value: &T) -> FsResult<()> {
    let bytes = serde_json::to_vec(value).map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    let len = u32::try_from(bytes.len()).map_err(|_| FsError::new(FsErrorKind::Io, "message too large"))?;
    send.write_all(&len.to_be_bytes()).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    send.write_all(&bytes).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    send.flush().await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    Ok(())
}

async fn read_json<T: for<'de> Deserialize<'de>>(recv: &mut RecvStream, limit: usize) -> FsResult<Option<T>> {
    let mut header = [0u8; 4];
    match recv.read_exact(&mut header).await {
        Ok(()) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(0)) => return Ok(None),
        Err(e) => return Err(FsError::new(FsErrorKind::Io, e.to_string())),
    }
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 || len > limit {
        return Err(FsError::new(FsErrorKind::Io, format!("invalid filesystem message length: {len}")));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    let value = serde_json::from_slice(&buf).map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    Ok(Some(value))
}

async fn write_chunk(send: &mut SendStream, data: &[u8]) -> FsResult<()> {
    debug_assert!(!data.is_empty() && data.len() <= MAX_CHUNK_FRAME);
    let len = u32::try_from(data.len()).map_err(|_| FsError::new(FsErrorKind::Io, "chunk too large"))?;
    send.write_all(&len.to_be_bytes()).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    send.write_all(data).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    Ok(())
}

async fn write_eof(send: &mut SendStream) -> FsResult<()> {
    send.write_all(&FRAME_EOF.to_be_bytes()).await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    send.flush().await.map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?;
    Ok(())
}

async fn write_frame_error(send: &mut SendStream, error: &FsError) {
    let _ = send.write_all(&FRAME_ERR.to_be_bytes()).await;
    let _ = write_json(send, error).await;
    let _ = send.finish();
}

enum ChunkFrame {
    Data(Vec<u8>),
    Eof,
    Err(FsError),
}

async fn read_chunk(recv: &mut RecvStream, buf: &mut Vec<u8>) -> FsResult<ChunkFrame> {
    let mut header = [0u8; 4];
    recv.read_exact(&mut header)
        .await
        .map_err(|e| FsError::new(FsErrorKind::Io, format!("stream ended early: {e}")))?;
    let len = u32::from_be_bytes(header);
    match len {
        FRAME_EOF => Ok(ChunkFrame::Eof),
        FRAME_ERR => {
            let err: FsError = read_json(recv, MAX_REQ_BYTES)
                .await?
                .unwrap_or_else(|| FsError::new(FsErrorKind::Io, "remote transfer failed"));
            Ok(ChunkFrame::Err(err))
        }
        n => {
            let size = n as usize;
            if size > MAX_CHUNK_FRAME {
                return Err(FsError::new(FsErrorKind::Io, format!("chunk exceeds limit: {size}")));
            }
            buf.resize(size, 0);
            recv.read_exact(buf).await.map_err(|e| FsError::new(FsErrorKind::Io, format!("truncated chunk: {e}")))?;
            Ok(ChunkFrame::Data(std::mem::take(buf)))
        }
    }
}

// --- Server-side stream handler -----------------------------------------------------------------

/// Serves one `StreamRequest::Fs` bi-stream for an authenticated [`crate::PeerRole::Desktop`] peer.
pub(crate) async fn serve_fs_stream(connection: Connection, mut send: SendStream, mut recv: RecvStream) {
    loop {
        let req = tokio::select! {
            _ = connection.closed() => return,
            r = read_json::<FsRequest>(&mut recv, MAX_REQ_BYTES) => match r {
                Ok(Some(req)) => req,
                Ok(None) | Err(_) => return,
            },
        };
        match req {
            FsRequest::Download { path, max_bytes } => {
                serve_download(&mut send, &path, max_bytes).await;
                return;
            }
            FsRequest::Upload { path, exclusive, mtime, mode } => {
                serve_upload(&mut send, &mut recv, &path, exclusive, mtime, mode).await;
                return;
            }
            meta_req => {
                let reply = handle_meta(meta_req).await;
                if write_json(&mut send, &reply).await.is_err() {
                    return;
                }
            }
        }
    }
}

async fn handle_meta(req: FsRequest) -> FsReply {
    match req {
        FsRequest::Home => match home_dir() {
            Ok(p) => FsReply::Path { path: path_string(&p) },
            Err(error) => FsReply::Err { error },
        },
        FsRequest::Resolve { path } => match resolve_path(&path) {
            Ok(resolved) => FsReply::Path { path: resolved },
            Err(error) => FsReply::Err { error },
        },
        FsRequest::Stat { path } => match stat_path(&path).await {
            Ok(entry) => FsReply::Stat { entry },
            Err(error) => FsReply::Err { error },
        },
        FsRequest::List { dir } => match list_dir(&dir).await {
            Ok(entries) => FsReply::List { entries },
            Err(error) => FsReply::Err { error },
        },
        FsRequest::CreateDir { path } => match tokio::fs::create_dir(&path).await {
            Ok(()) => FsReply::Ok,
            Err(e) => FsReply::Err { error: FsError::from_io(Some(&path), e) },
        },
        FsRequest::MkdirAll { path } => match tokio::fs::create_dir_all(&path).await {
            Ok(()) => FsReply::Ok,
            Err(e) => FsReply::Err { error: FsError::from_io(Some(&path), e) },
        },
        FsRequest::Remove { path } => match remove_path(&path).await {
            Ok(()) => FsReply::Ok,
            Err(error) => FsReply::Err { error },
        },
        FsRequest::Rename { from, to } => match tokio::fs::rename(&from, &to).await {
            Ok(()) => FsReply::Ok,
            Err(e) => FsReply::Err { error: FsError::from_io(Some(&from), e) },
        },
        FsRequest::Symlink { target, link } => match create_symlink(&target, &link).await {
            Ok(()) => FsReply::Ok,
            Err(error) => FsReply::Err { error },
        },
        FsRequest::Download { .. } | FsRequest::Upload { .. } => {
            FsReply::Err { error: FsError::new(FsErrorKind::InvalidInput, "unexpected transfer request") }
        }
    }
}

async fn serve_download(send: &mut SendStream, path: &str, max_bytes: Option<u64>) {
    let meta = match tokio::fs::metadata(path).await {
        Ok(m) => m,
        Err(e) => {
            let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
            let _ = send.finish();
            return;
        }
    };
    if meta.is_dir() {
        let _ = write_json(
            send,
            &FsReply::Err { error: FsError::new(FsErrorKind::InvalidInput, format!("Cannot read folder: {path}")) },
        )
        .await;
        let _ = send.finish();
        return;
    }
    if let Some(limit) = max_bytes
        && meta.len() > limit
    {
        let _ = write_json(
            send,
            &FsReply::Err {
                error: FsError::new(FsErrorKind::InvalidInput, format!("File exceeds maximum size of {limit} bytes")),
            },
        )
        .await;
        let _ = send.finish();
        return;
    }
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) => {
            let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
            let _ = send.finish();
            return;
        }
    };
    if write_json(send, &FsReply::DownloadReady { size: meta.len() }).await.is_err() {
        return;
    }
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut sent: u64 = 0;
    loop {
        match file.read(&mut buf).await {
            Ok(0) => {
                let _ = write_eof(send).await;
                let _ = send.finish();
                return;
            }
            Ok(n) => {
                sent = sent.saturating_add(n as u64);
                if let Some(limit) = max_bytes
                    && sent > limit
                {
                    write_frame_error(
                        send,
                        &FsError::new(FsErrorKind::InvalidInput, format!("File exceeds maximum size of {limit} bytes")),
                    )
                    .await;
                    return;
                }
                if write_chunk(send, &buf[..n]).await.is_err() {
                    return;
                }
            }
            Err(e) => {
                write_frame_error(send, &FsError::from_io(Some(path), e)).await;
                return;
            }
        }
    }
}

struct UploadTarget {
    path: PathBuf,
    existing_permissions: Option<std::fs::Permissions>,
}

/// Resolves symlinks (up to 16 hops) without replacing the link itself, matching `SftpFs::follow_file`.
async fn follow_upload_target(path: &str) -> FsResult<UploadTarget> {
    let mut current = PathBuf::from(path);
    for _ in 0..16 {
        match tokio::fs::symlink_metadata(&current).await {
            Ok(meta) if meta.file_type().is_symlink() => {
                let link = tokio::fs::read_link(&current)
                    .await
                    .map_err(|e| FsError::from_io(Some(&current.display().to_string()), e))?;
                current = if link.is_absolute() {
                    link
                } else {
                    match current.parent() {
                        Some(dir) if !dir.as_os_str().is_empty() => dir.join(link),
                        _ => link,
                    }
                };
            }
            Ok(meta) if meta.is_dir() => {
                return Err(FsError::new(FsErrorKind::InvalidInput, format!("{} is a folder", current.display())));
            }
            Ok(meta) => {
                return Ok(UploadTarget { path: current, existing_permissions: Some(meta.permissions()) });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(UploadTarget { path: current, existing_permissions: None });
            }
            Err(e) => return Err(FsError::from_io(Some(&current.display().to_string()), e)),
        }
    }
    Err(FsError::new(FsErrorKind::InvalidInput, format!("Too many symbolic links: {path}")))
}

async fn serve_upload(
    send: &mut SendStream,
    recv: &mut RecvStream,
    path: &str,
    exclusive: bool,
    mtime: Option<u32>,
    mode: Option<u32>,
) {
    if exclusive {
        serve_upload_exclusive(send, recv, path, mtime, mode).await;
    } else {
        serve_upload_staged(send, recv, path, mtime, mode).await;
    }
}

async fn serve_upload_exclusive(
    send: &mut SendStream,
    recv: &mut RecvStream,
    path: &str,
    mtime: Option<u32>,
    mode: Option<u32>,
) {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    let mut output = match opts.open(path).await {
        Ok(f) => f,
        Err(e) => {
            let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
            let _ = send.finish();
            return;
        }
    };
    if write_json(send, &FsReply::Ok).await.is_err() {
        drop(output);
        let _ = tokio::fs::remove_file(path).await;
        return;
    }
    let received = receive_chunks_into(recv, &mut output).await;
    let shutdown = output.shutdown().await.map_err(|e| FsError::from_io(Some(path), e));
    drop(output);
    let final_result = match received.and(shutdown) {
        Ok(()) => {
            apply_mode_and_mtime(Path::new(path), mode, None, mtime).await;
            Ok(())
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(path).await;
            Err(err)
        }
    };
    let reply = match final_result {
        Ok(()) => FsReply::Ok,
        Err(error) => FsReply::Err { error },
    };
    let _ = write_json(send, &reply).await;
    let _ = send.finish();
}

async fn serve_upload_staged(
    send: &mut SendStream,
    recv: &mut RecvStream,
    path: &str,
    mtime: Option<u32>,
    mode: Option<u32>,
) {
    let target = match follow_upload_target(path).await {
        Ok(t) => t,
        Err(error) => {
            let _ = write_json(send, &FsReply::Err { error }).await;
            let _ = send.finish();
            return;
        }
    };
    let parent = parent_dir(&target.path);
    if let Err(e) = tokio::fs::create_dir_all(parent).await {
        let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
        let _ = send.finish();
        return;
    }
    let partial = match create_staged_tempfile(parent) {
        Ok(f) => f,
        Err(e) => {
            let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
            let _ = send.finish();
            return;
        }
    };
    let reopened = match partial.reopen() {
        Ok(f) => f,
        Err(e) => {
            let _ = write_json(send, &FsReply::Err { error: FsError::from_io(Some(path), e) }).await;
            let _ = send.finish();
            return;
        }
    };
    if write_json(send, &FsReply::Ok).await.is_err() {
        return;
    }
    let mut output = tokio::fs::File::from_std(reopened);
    let received = receive_chunks_into(recv, &mut output).await;
    let shutdown = output.shutdown().await.map_err(|e| FsError::from_io(Some(path), e));
    drop(output);
    let final_result = match received.and(shutdown) {
        Ok(()) => {
            apply_mode_and_mtime(partial.path(), mode, target.existing_permissions.as_ref(), mtime).await;
            partial.persist(&target.path).map(|_| ()).map_err(|e| FsError::from_io(Some(path), e.error))
        }
        Err(err) => Err(err),
    };
    let reply = match final_result {
        Ok(()) => FsReply::Ok,
        Err(error) => FsReply::Err { error },
    };
    let _ = write_json(send, &reply).await;
    let _ = send.finish();
}

async fn receive_chunks_into(recv: &mut RecvStream, output: &mut tokio::fs::File) -> FsResult<()> {
    let mut scratch = Vec::with_capacity(CHUNK_SIZE);
    loop {
        match read_chunk(recv, &mut scratch).await? {
            ChunkFrame::Data(chunk) => {
                output.write_all(&chunk).await.map_err(|e| FsError::from_io(None, e))?;
                scratch = chunk;
            }
            ChunkFrame::Eof => return Ok(()),
            ChunkFrame::Err(err) => return Err(err),
        }
    }
}

fn create_staged_tempfile(dir: &Path) -> std::io::Result<tempfile::NamedTempFile> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(".openidea-upload-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o666));
    }
    builder.tempfile_in(dir)
}

async fn apply_mode_and_mtime(
    path: &Path,
    mode: Option<u32>,
    existing_permissions: Option<&std::fs::Permissions>,
    mtime: Option<u32>,
) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(perms) = existing_permissions {
            let _ = tokio::fs::set_permissions(path, perms.clone()).await;
        } else if let Some(bits) = mode {
            let _ = tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(bits & 0o7777)).await;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        if let Some(perms) = existing_permissions {
            let _ = tokio::fs::set_permissions(path, perms.clone()).await;
        }
    }
    if let Some(seconds) = mtime {
        let p = path.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&p) {
                let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(u64::from(seconds)));
            }
        })
        .await;
    }
}

fn home_dir() -> FsResult<PathBuf> {
    dirs::home_dir().ok_or_else(|| FsError::new(FsErrorKind::InvalidInput, "Home folder is unavailable"))
}

fn resolve_path(raw: &str) -> FsResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return Ok(path_string(&home_dir()?));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return Ok(path_string(&home_dir()?.join(rest)));
    }
    let p = PathBuf::from(trimmed);
    if p.is_absolute() { Ok(path_string(&p)) } else { Ok(path_string(&home_dir()?.join(p))) }
}

async fn stat_path(path: &str) -> FsResult<Option<FsEntry>> {
    match tokio::fs::metadata(path).await {
        Ok(meta) => {
            let sym = tokio::fs::symlink_metadata(path).await.ok();
            let is_symlink = sym.as_ref().is_some_and(|m| m.file_type().is_symlink());
            Ok(Some(entry_from_meta(path, &meta, is_symlink)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(FsError::from_io(Some(path), e)),
    }
}

async fn list_dir(dir: &str) -> FsResult<Vec<FsEntry>> {
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || list_dir_sync(&dir))
        .await
        .map_err(|e| FsError::new(FsErrorKind::Io, e.to_string()))?
}

/// Runs the entire directory scan in one blocking task to avoid per-entry `spawn_blocking` hops.
fn list_dir_sync(dir: &str) -> FsResult<Vec<FsEntry>> {
    let read = std::fs::read_dir(dir).map_err(|e| FsError::from_io(Some(dir), e))?;
    let mut entries = Vec::new();
    for item in read {
        let item = item.map_err(|e| FsError::from_io(Some(dir), e))?;
        let name = item.file_name().to_string_lossy().into_owned();
        if name == "." || name == ".." || name.contains('/') {
            continue;
        }
        let item_path = item.path();
        let sym_meta = match item.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_symlink = sym_meta.file_type().is_symlink();
        let path_str = path_string(&item_path);
        let is_dir =
            sym_meta.is_dir() || (is_symlink && std::fs::metadata(&item_path).is_ok_and(|target| target.is_dir()));
        entries.push(entry_with_name(name, path_str, &sym_meta, is_symlink, is_dir));
    }
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(entries)
}

async fn remove_path(path: &str) -> FsResult<()> {
    let meta = tokio::fs::symlink_metadata(path).await.map_err(|e| FsError::from_io(Some(path), e))?;
    if meta.is_dir() {
        tokio::fs::remove_dir_all(path).await.map_err(|e| FsError::from_io(Some(path), e))
    } else {
        tokio::fs::remove_file(path).await.map_err(|e| FsError::from_io(Some(path), e))
    }
}

async fn create_symlink(target: &str, link: &str) -> FsResult<()> {
    #[cfg(unix)]
    {
        tokio::fs::symlink(target, link).await.map_err(|e| FsError::from_io(Some(link), e))
    }
    #[cfg(not(unix))]
    {
        let _ = (target, link);
        Err(FsError::new(FsErrorKind::InvalidInput, "Cannot create a symbolic link on this host"))
    }
}

fn entry_from_meta(path: &str, meta: &std::fs::Metadata, is_symlink: bool) -> FsEntry {
    let name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned();
    entry_with_name(name, path.to_owned(), meta, is_symlink, meta.is_dir())
}

fn entry_with_name(name: String, path: String, meta: &std::fs::Metadata, is_symlink: bool, is_dir: bool) -> FsEntry {
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        mode_string(meta.permissions().mode())
    };
    #[cfg(not(unix))]
    let permissions = if meta.permissions().readonly() { "r--r--r--" } else { "rw-rw-rw-" }.to_owned();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| u32::try_from(d.as_secs()).ok());
    FsEntry { name, path, is_dir, is_symlink, size: meta.len(), mtime, permissions }
}

#[cfg(unix)]
fn mode_string(mode: u32) -> String {
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o40, 'r'),
        (0o20, 'w'),
        (0o10, 'x'),
        (0o4, 'r'),
        (0o2, 'w'),
        (0o1, 'x'),
    ];
    bits.iter().map(|&(b, c)| if mode & b != 0 { c } else { '-' }).collect()
}

fn path_string(path: &Path) -> String {
    let s = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    let s = s.replace('\\', "/");
    s
}

fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    }
}

// --- Client-side filesystem handle --------------------------------------------------------------

struct MetaStream {
    send: SendStream,
    recv: RecvStream,
}

/// Client for remote filesystem operations over a multiplexed [`Connection`].
///
/// Reuses a single bi-stream for sequential metadata calls and opens an independent bi-stream
/// for each bulk file transfer so cancellations and large files never block other operations.
pub struct FsClient {
    connection: Connection,
    meta: Mutex<Option<MetaStream>>,
}

impl FsClient {
    pub fn new(connection: Connection) -> Self {
        Self { connection, meta: Mutex::new(None) }
    }

    /// Probes that the peer accepts `StreamRequest::Fs` and primes the reusable metadata stream.
    pub async fn connect(connection: Connection) -> FsResult<Self> {
        let (send, recv) = open_stream(&connection, &StreamRequest::Fs).await.map_err(FsError::from_pair)?;
        Ok(Self { connection, meta: Mutex::new(Some(MetaStream { send, recv })) })
    }

    async fn open_fs_bi(&self) -> FsResult<(SendStream, RecvStream)> {
        open_stream(&self.connection, &StreamRequest::Fs).await.map_err(FsError::from_pair)
    }

    async fn meta_call(&self, req: FsRequest) -> FsResult<FsReply> {
        let mut guard = self.meta.lock().await;
        if let Some(stream) = guard.as_mut() {
            match write_json(&mut stream.send, &req).await {
                Ok(()) => match read_json(&mut stream.recv, MAX_REPLY_BYTES).await {
                    Ok(Some(reply)) => return Ok(reply),
                    Ok(None) | Err(_) => {
                        *guard = None;
                        if !req.is_idempotent() {
                            return Err(FsError::new(FsErrorKind::Io, "remote filesystem stream closed"));
                        }
                    }
                },
                Err(_) => {
                    *guard = None;
                }
            }
        }
        let (send, recv) = self.open_fs_bi().await?;
        let mut stream = MetaStream { send, recv };
        let reply = Self::send_meta(&mut stream, &req).await?;
        *guard = Some(stream);
        Ok(reply)
    }

    async fn send_meta(stream: &mut MetaStream, req: &FsRequest) -> FsResult<FsReply> {
        write_json(&mut stream.send, req).await?;
        read_json(&mut stream.recv, MAX_REPLY_BYTES)
            .await?
            .ok_or_else(|| FsError::new(FsErrorKind::Io, "remote filesystem stream closed"))
    }

    pub async fn home(&self) -> FsResult<String> {
        match self.meta_call(FsRequest::Home).await? {
            FsReply::Path { path } => Ok(path),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to home")),
        }
    }

    pub async fn resolve(&self, path: &str) -> FsResult<String> {
        match self.meta_call(FsRequest::Resolve { path: path.to_owned() }).await? {
            FsReply::Path { path } => Ok(path),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to resolve")),
        }
    }

    pub async fn stat(&self, path: &str) -> FsResult<Option<FsEntry>> {
        match self.meta_call(FsRequest::Stat { path: path.to_owned() }).await? {
            FsReply::Stat { entry } => Ok(entry),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to stat")),
        }
    }

    pub async fn list(&self, dir: &str) -> FsResult<Vec<FsEntry>> {
        match self.meta_call(FsRequest::List { dir: dir.to_owned() }).await? {
            FsReply::List { entries } => Ok(entries),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to list")),
        }
    }

    pub async fn create_dir(&self, path: &str) -> FsResult<()> {
        match self.meta_call(FsRequest::CreateDir { path: path.to_owned() }).await? {
            FsReply::Ok => Ok(()),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to create_dir")),
        }
    }

    pub async fn mkdir_all(&self, path: &str) -> FsResult<()> {
        match self.meta_call(FsRequest::MkdirAll { path: path.to_owned() }).await? {
            FsReply::Ok => Ok(()),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to mkdir_all")),
        }
    }

    pub async fn remove(&self, path: &str) -> FsResult<()> {
        match self.meta_call(FsRequest::Remove { path: path.to_owned() }).await? {
            FsReply::Ok => Ok(()),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to remove")),
        }
    }

    pub async fn rename(&self, from: &str, to: &str) -> FsResult<()> {
        match self.meta_call(FsRequest::Rename { from: from.to_owned(), to: to.to_owned() }).await? {
            FsReply::Ok => Ok(()),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to rename")),
        }
    }

    pub async fn symlink(&self, target: &str, link: &str) -> FsResult<()> {
        match self.meta_call(FsRequest::Symlink { target: target.to_owned(), link: link.to_owned() }).await? {
            FsReply::Ok => Ok(()),
            FsReply::Err { error } => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected reply to symlink")),
        }
    }

    pub async fn read(&self, path: &str) -> FsResult<Vec<u8>> {
        self.read_inner(path, None).await
    }

    pub async fn read_bounded(&self, path: &str, max_bytes: u64) -> FsResult<Vec<u8>> {
        self.read_inner(path, Some(max_bytes)).await
    }

    async fn read_inner(&self, path: &str, max_bytes: Option<u64>) -> FsResult<Vec<u8>> {
        let (mut send, mut recv) = self.open_fs_bi().await?;
        write_json(&mut send, &FsRequest::Download { path: path.to_owned(), max_bytes }).await?;
        let _ = send.finish();
        let size = match read_json::<FsReply>(&mut recv, MAX_REQ_BYTES).await? {
            Some(FsReply::DownloadReady { size }) => size,
            Some(FsReply::Err { error }) => return Err(error),
            _ => return Err(FsError::new(FsErrorKind::Io, "unexpected reply to download")),
        };
        if let Some(limit) = max_bytes
            && size > limit
        {
            let _ = recv.stop(0u32.into());
            return Err(FsError::new(FsErrorKind::InvalidInput, format!("File exceeds maximum size of {limit} bytes")));
        }
        let mut out = Vec::with_capacity(usize::try_from(size).unwrap_or(0).min(1024 * 1024));
        let mut scratch = Vec::with_capacity(CHUNK_SIZE);
        loop {
            match read_chunk(&mut recv, &mut scratch).await? {
                ChunkFrame::Data(chunk) => {
                    let next_total = (out.len() as u64).saturating_add(chunk.len() as u64);
                    if let Some(limit) = max_bytes
                        && next_total > limit
                    {
                        let _ = recv.stop(0u32.into());
                        return Err(FsError::new(
                            FsErrorKind::InvalidInput,
                            format!("File exceeds maximum size of {limit} bytes"),
                        ));
                    }
                    out.extend_from_slice(&chunk);
                    scratch = chunk;
                }
                ChunkFrame::Eof => return Ok(out),
                ChunkFrame::Err(err) => return Err(err),
            }
        }
    }

    /// Downloads `remote` into a temporary file beside `local` and persists it only after the
    /// remote clean-EOF sentinel arrives.
    pub async fn download_cancellable(&self, remote: &str, local: &Path, cancel: &CancellationToken) -> FsResult<()> {
        if cancel.is_cancelled() {
            return Err(FsError::cancelled());
        }
        let dest = local_download_target(local).await?;
        let (mut send, mut recv) = self.open_fs_bi().await?;
        write_json(&mut send, &FsRequest::Download { path: remote.to_owned(), max_bytes: None }).await?;
        let _ = send.finish();
        match tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = recv.stop(0u32.into());
                return Err(FsError::cancelled());
            }
            r = read_json::<FsReply>(&mut recv, MAX_REQ_BYTES) => r?,
        } {
            Some(FsReply::DownloadReady { .. }) => {}
            Some(FsReply::Err { error }) => return Err(error),
            _ => return Err(FsError::new(FsErrorKind::Io, "unexpected reply to download")),
        }

        let dir = parent_dir(&dest);
        tokio::fs::create_dir_all(dir).await.map_err(|e| FsError::from_io(Some(&dir.display().to_string()), e))?;
        let partial = {
            let mut builder = tempfile::Builder::new();
            builder.prefix(".openidea-download-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o666));
            }
            builder.tempfile_in(dir).map_err(|e| FsError::from_io(Some(&dir.display().to_string()), e))?
        };
        let mut output = tokio::fs::File::from_std(
            partial.reopen().map_err(|e| FsError::from_io(Some(&dest.display().to_string()), e))?,
        );
        let mut scratch = Vec::with_capacity(CHUNK_SIZE);
        loop {
            let frame = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    let _ = recv.stop(0u32.into());
                    return Err(FsError::cancelled());
                }
                r = read_chunk(&mut recv, &mut scratch) => r?,
            };
            match frame {
                ChunkFrame::Data(chunk) => {
                    output
                        .write_all(&chunk)
                        .await
                        .map_err(|e| FsError::from_io(Some(&dest.display().to_string()), e))?;
                    scratch = chunk;
                }
                ChunkFrame::Eof => break,
                ChunkFrame::Err(err) => return Err(err),
            }
        }
        output.shutdown().await.map_err(|e| FsError::from_io(Some(&dest.display().to_string()), e))?;
        drop(output);
        if cancel.is_cancelled() {
            return Err(FsError::cancelled());
        }
        if let Ok(existing) = tokio::fs::symlink_metadata(&dest).await
            && existing.is_file()
        {
            let _ = tokio::fs::set_permissions(partial.path(), existing.permissions()).await;
        }
        partial.persist(&dest).map_err(|e| FsError::from_io(Some(&dest.display().to_string()), e.error))?;
        Ok(())
    }

    /// Writes `data` to `remote` atomically (staging beside `remote` before rename).
    pub async fn write(&self, remote: &str, data: &[u8], mtime: Option<u32>) -> FsResult<()> {
        let (mut send, mut recv) = self.open_fs_bi().await?;
        write_json(&mut send, &FsRequest::Upload { path: remote.to_owned(), exclusive: false, mtime, mode: None })
            .await?;
        match read_json::<FsReply>(&mut recv, MAX_REQ_BYTES).await? {
            Some(FsReply::Ok) => {}
            Some(FsReply::Err { error }) => return Err(error),
            _ => return Err(FsError::new(FsErrorKind::Io, "unexpected reply to upload")),
        }
        for chunk in data.chunks(CHUNK_SIZE) {
            write_chunk(&mut send, chunk).await?;
        }
        write_eof(&mut send).await?;
        let _ = send.finish();
        match read_json::<FsReply>(&mut recv, MAX_REQ_BYTES).await? {
            Some(FsReply::Ok) => Ok(()),
            Some(FsReply::Err { error }) => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected completion reply to upload")),
        }
    }

    /// Streams `local` to `remote`. When `exclusive` is true, fails with `AlreadyExists` if
    /// `remote` already exists; otherwise stages beside `remote` and replaces atomically on EOF.
    pub async fn upload_cancellable(
        &self,
        local: &Path,
        remote: &str,
        exclusive: bool,
        preserve_time: bool,
        cancel: &CancellationToken,
    ) -> FsResult<()> {
        if cancel.is_cancelled() {
            return Err(FsError::cancelled());
        }
        let mut input =
            tokio::fs::File::open(local).await.map_err(|e| FsError::from_io(Some(&local.display().to_string()), e))?;
        let meta = input.metadata().await.map_err(|e| FsError::from_io(Some(&local.display().to_string()), e))?;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            Some(meta.permissions().mode() & 0o7777)
        };
        #[cfg(not(unix))]
        let mode = None;
        let mtime = preserve_time
            .then(|| {
                meta.modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| u32::try_from(d.as_secs()).ok())
            })
            .flatten();

        let (mut send, mut recv) = self.open_fs_bi().await?;
        write_json(&mut send, &FsRequest::Upload { path: remote.to_owned(), exclusive, mtime, mode }).await?;
        match tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = send.reset(0u32.into());
                return Err(FsError::cancelled());
            }
            r = read_json::<FsReply>(&mut recv, MAX_REQ_BYTES) => r?,
        } {
            Some(FsReply::Ok) => {}
            Some(FsReply::Err { error }) => return Err(error),
            _ => return Err(FsError::new(FsErrorKind::Io, "unexpected reply to upload")),
        }

        let mut buf = vec![0u8; CHUNK_SIZE];
        loop {
            let n = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    let _ = send.reset(0u32.into());
                    return Err(FsError::cancelled());
                }
                r = input.read(&mut buf) => r.map_err(|e| FsError::from_io(Some(&local.display().to_string()), e))?,
            };
            if n == 0 {
                break;
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    let _ = send.reset(0u32.into());
                    return Err(FsError::cancelled());
                }
                r = write_chunk(&mut send, &buf[..n]) => r?,
            }
        }
        if cancel.is_cancelled() {
            let _ = send.reset(0u32.into());
            return Err(FsError::cancelled());
        }
        write_eof(&mut send).await?;
        let _ = send.finish();
        match tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = recv.stop(0u32.into());
                return Err(FsError::cancelled());
            }
            r = read_json::<FsReply>(&mut recv, MAX_REQ_BYTES) => r?,
        } {
            Some(FsReply::Ok) => Ok(()),
            Some(FsReply::Err { error }) => Err(error),
            _ => Err(FsError::new(FsErrorKind::Io, "unexpected completion reply to upload")),
        }
    }

    pub async fn close(&self) {
        if let Some(mut stream) = self.meta.lock().await.take() {
            let _ = stream.send.finish();
        }
    }
}

async fn local_download_target(local: &Path) -> FsResult<PathBuf> {
    match tokio::fs::symlink_metadata(local).await {
        Ok(meta) if meta.file_type().is_symlink() => {
            let real = tokio::fs::canonicalize(local)
                .await
                .map_err(|e| FsError::from_io(Some(&local.display().to_string()), e))?;
            if tokio::fs::metadata(&real)
                .await
                .map_err(|e| FsError::from_io(Some(&real.display().to_string()), e))?
                .is_dir()
            {
                return Err(FsError::new(FsErrorKind::InvalidInput, format!("{} is a folder", real.display())));
            }
            Ok(real)
        }
        Ok(meta) if meta.is_dir() => {
            Err(FsError::new(FsErrorKind::InvalidInput, format!("{} is a folder", local.display())))
        }
        Ok(_) => Ok(local.to_path_buf()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(local.to_path_buf()),
        Err(e) => Err(FsError::from_io(Some(&local.display().to_string()), e)),
    }
}

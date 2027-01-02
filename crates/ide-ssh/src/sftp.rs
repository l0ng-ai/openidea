//! Remote files over SFTP. Remote paths are POSIX strings.

use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use russh_sftp::client::SftpSession;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// A remote directory entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    /// Absolute remote path.
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    /// Seconds since the Unix epoch.
    pub mtime: Option<u32>,
    /// `rwxr-xr-x`.
    pub permissions: String,
}

/// `dir/name` without doubling the separator.
pub fn join(dir: &str, name: &str) -> String {
    if name.starts_with('/') {
        return name.to_owned();
    }
    let dir = dir.trim_end_matches('/');
    if dir.is_empty() && !name.is_empty() { format!("/{name}") } else { format!("{dir}/{name}") }
}

/// The parent of a remote path (`/` for top-level entries).
pub fn parent(path: &str) -> Option<&str> {
    let trimmed = path.trim_end_matches('/');
    let i = trimmed.rfind('/')?;
    Some(if i == 0 { "/" } else { &trimmed[..i] })
}

pub(crate) fn mode_string(mode: u32) -> String {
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

fn entry(path: String, name: String, attrs: &FileAttributes, target_is_dir: bool) -> RemoteEntry {
    RemoteEntry {
        name,
        path,
        is_dir: attrs.is_dir() || target_is_dir,
        is_symlink: attrs.is_symlink(),
        size: attrs.size.unwrap_or(0),
        mtime: attrs.mtime,
        permissions: attrs.permissions.map(mode_string).unwrap_or_default(),
    }
}

struct UploadDest {
    path: String,
    permissions: Option<u32>,
    exists: bool,
}

fn not_found(e: &SftpError) -> bool {
    matches!(e, SftpError::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

fn staged_upload_name() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!(".openidea-upload-{}-{nanos}-{n}", std::process::id())
}

fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    }
}

/// `File::create` follows a symlink. Stage beside the file it points at so a failed download
/// does not replace or delete the link.
async fn local_download_target(local: &Path) -> IdeResult<PathBuf> {
    match tokio::fs::symlink_metadata(local).await {
        Ok(meta) if meta.file_type().is_symlink() => {
            let real = tokio::fs::canonicalize(local).await?;
            if tokio::fs::metadata(&real).await?.is_dir() {
                return Err(IdeError::invalid(format!("{} is a folder", real.display())));
            }
            Ok(real)
        }
        Ok(meta) if meta.is_dir() => Err(IdeError::invalid(format!("{} is a folder", local.display()))),
        Ok(_) => Ok(local.to_path_buf()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(local.to_path_buf()),
        Err(e) => Err(e.into()),
    }
}

fn err(path: &str, e: SftpError) -> IdeError {
    let kind = match &e {
        SftpError::Status(s) if s.status_code == StatusCode::NoSuchFile => ErrorKind::NotFound,
        SftpError::Status(s) if s.status_code == StatusCode::PermissionDenied => ErrorKind::PermissionDenied,
        _ => ErrorKind::Io,
    };
    IdeError::new(kind, format!("{path}: {e}"))
}

/// Higher-level operations on an [`SftpSession`].
pub struct SftpFs {
    sftp: SftpSession,
    /// The SSH session behind it, for commands that list a whole tree at once ([`SftpFs::tree`]).
    shell: Option<std::sync::Arc<crate::Session>>,
}

impl SftpFs {
    pub fn new(sftp: SftpSession) -> Self {
        Self { sftp, shell: None }
    }

    pub fn with_shell(self, shell: std::sync::Arc<crate::Session>) -> Self {
        Self { shell: Some(shell), ..self }
    }

    /// Every file and symlink below `dir` (not into folders named by `prune`) in one `find`
    /// command instead of a listing per folder. `None` when there is no shell or the host's
    /// `find` can't do it (no GNU `-printf`, an unreadable folder): list folder by folder then.
    pub async fn tree(&self, dir: &str, prune: &[String]) -> Option<Vec<RemoteEntry>> {
        let shell = self.shell.as_ref()?;
        let out = shell.exec(&tree_command(dir, prune), None).await.ok()?;
        if !out.success() {
            return None;
        }
        parse_tree(&out.stdout)
    }

    /// The login directory.
    pub async fn home(&self) -> IdeResult<String> {
        self.sftp.canonicalize(".").await.map_err(|e| err(".", e))
    }

    /// Absolute form of `path`; `~` and `~/…` are relative to the login directory.
    pub async fn resolve(&self, path: &str) -> IdeResult<String> {
        let path = path.trim();
        if path.is_empty() || path == "~" {
            return self.home().await;
        }
        if let Some(rest) = path.strip_prefix("~/") {
            return Ok(join(&self.home().await?, rest));
        }
        if let Some(path) = crate::windows::drive_path(path) {
            return Ok(path);
        }
        if path.starts_with('/') {
            return Ok(path.to_owned());
        }
        Ok(join(&self.home().await?, path))
    }

    pub async fn stat(&self, path: &str) -> IdeResult<Option<RemoteEntry>> {
        match self.sftp.metadata(path).await {
            Ok(a) => {
                let name = path.rsplit('/').next().unwrap_or(path).to_owned();
                Ok(Some(entry(path.to_owned(), name, &a, false)))
            }
            Err(e) if err(path, e.clone()).kind == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(err(path, e)),
        }
    }

    /// The regular file at `path`, when the server tells its size.
    pub(crate) async fn stat_file(&self, path: &str) -> Option<RemoteEntry> {
        let attrs = self.sftp.metadata(path).await.ok().filter(|a| a.is_regular() && a.size.is_some())?;
        Some(entry(path.to_owned(), String::new(), &attrs, false))
    }

    /// Entries of `dir`, folders first, then by name; symlinks to folders count as folders.
    pub async fn list(&self, dir: &str) -> IdeResult<Vec<RemoteEntry>> {
        let read = self.sftp.read_dir(dir).await.map_err(|e| err(dir, e))?;
        let mut out = Vec::new();
        for e in read {
            let name = e.file_name();
            // A name with `/` (from a hostile server) would point elsewhere once joined.
            if name == "." || name == ".." || name.contains('/') {
                continue;
            }
            let path = join(dir, &name);
            let attrs = e.metadata();
            let target_is_dir =
                attrs.is_symlink() && self.sftp.metadata(path.as_str()).await.map(|m| m.is_dir()).unwrap_or(false);
            out.push(entry(path, name, &attrs, target_is_dir));
        }
        out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        Ok(out)
    }

    pub async fn read(&self, path: &str) -> IdeResult<Vec<u8>> {
        let mut file = self.sftp.open(path).await.map_err(|e| err(path, e))?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf).await?;
        Ok(buf)
    }

    /// An empty file at `path` to write to, creating missing parent folders.
    pub async fn create(&self, path: &str) -> IdeResult<russh_sftp::client::fs::File> {
        if let Some(dir) = parent(path) {
            self.mkdir_all(dir).await?;
        }
        self.sftp.create(path).await.map_err(|e| err(path, e))
    }

    /// Writes `data`, creating missing parent folders.
    pub async fn write(&self, path: &str, data: &[u8], mtime: Option<u32>) -> IdeResult<()> {
        let mut file = self.create(path).await?;
        file.write_all(data).await?;
        file.shutdown().await?;
        if let Some(t) = mtime {
            let attrs = FileAttributes { atime: Some(t), mtime: Some(t), ..FileAttributes::empty() };
            if let Err(e) = self.sftp.set_metadata(path, attrs).await {
                tracing::debug!("SFTP: cannot set the time of {path}: {e}");
            }
        }
        Ok(())
    }

    pub async fn upload(&self, local: &Path, remote: &str, preserve_time: bool) -> IdeResult<()> {
        self.upload_cancellable(local, remote, preserve_time, &CancellationToken::new()).await
    }

    /// Streams `local` to a new file beside `remote` and renames it into place only after it is
    /// closed. The previous file is not removed first, so a failed rename leaves it unchanged.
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
        let dest = self.follow_file(remote).await?;
        let folder = parent(&dest.path).unwrap_or(".");
        if !matches!(folder, "/" | "." | "") {
            self.mkdir_all(folder).await?;
        }
        let temp = if folder == "." { staged_upload_name() } else { join(folder, &staged_upload_name()) };
        // Read before the content: a save during the upload must not pass for what was sent.
        let mtime = preserve_time.then(|| mtime_of(local)).flatten();
        let mut input = tokio::fs::File::open(local).await?;
        let opened = self
            .sftp
            .open_with_flags(&temp, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE)
            .await
            .map_err(|e| err(&temp, e));
        let mut output = match opened {
            Ok(file) => file,
            Err(e) => return Err(e),
        };
        let copied = crate::filesystem::copy_stream(&mut input, &mut output, cancel).await;
        let closed = output.shutdown().await.map_err(IdeError::from);
        drop(output);
        let result = async {
            copied.and(closed)?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if let Some(mode) = dest.permissions {
                self.sftp
                    .set_metadata(&temp, FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() })
                    .await
                    .map_err(|e| err(&temp, e))?;
            }
            if let Some(t) = mtime {
                let attrs = FileAttributes { atime: Some(t), mtime: Some(t), ..FileAttributes::empty() };
                if let Err(e) = self.sftp.set_metadata(&temp, attrs).await {
                    tracing::debug!("SFTP: cannot set the time of {temp}: {e}");
                }
            }
            // SFTP v3 rename refuses an existing destination (OpenSSH): move the old file aside
            // first, and put it back if the completed upload cannot take its name.
            let backup = dest
                .exists
                .then(|| if folder == "." { staged_upload_name() } else { join(folder, &staged_upload_name()) });
            if let Some(backup) = &backup {
                self.rename(&dest.path, backup).await?;
            }
            if let Err(error) = self.rename(&temp, &dest.path).await {
                if let Some(backup) = &backup
                    && self.rename(backup, &dest.path).await.is_err()
                {
                    return Err(IdeError::invalid(format!("{error}; the original file is preserved at {backup}")));
                }
                return Err(error);
            }
            if let Some(backup) = backup
                && let Err(e) = self.sftp.remove_file(&backup).await
            {
                tracing::debug!("SFTP: cannot remove the replaced file {backup}: {e}");
            }
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = self.sftp.remove_file(&temp).await;
        }
        result
    }

    /// The file `create` would truncate: a symlink is followed, so the link itself stays.
    async fn follow_file(&self, remote: &str) -> IdeResult<UploadDest> {
        let mut path = remote.to_owned();
        for _ in 0..16 {
            match self.sftp.symlink_metadata(&path).await {
                Ok(attrs) if attrs.is_symlink() => {
                    let link = self.sftp.read_link(&path).await.map_err(|e| err(&path, e))?;
                    path = if link.starts_with('/') {
                        link
                    } else {
                        match parent(&path) {
                            Some(dir) => join(dir, &link),
                            None => link,
                        }
                    };
                }
                Ok(attrs) if attrs.is_dir() => return Err(IdeError::invalid(format!("{path} is a folder"))),
                Ok(attrs) => return Ok(UploadDest { path, permissions: attrs.permissions, exists: true }),
                Err(e) if not_found(&e) => return Ok(UploadDest { path, permissions: None, exists: false }),
                Err(e) => return Err(err(&path, e)),
            }
        }
        Err(IdeError::invalid(format!("Too many symbolic links: {remote}")))
    }

    /// Imports a local file without replacing an existing remote entry.
    pub async fn upload_new(&self, local: &Path, remote: &str, cancel: &CancellationToken) -> IdeResult<()> {
        let mut input = tokio::fs::File::open(local).await?;
        let mut output = self
            .sftp
            .open_with_flags(remote, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE)
            .await
            .map_err(|e| err(remote, e))?;
        let result = crate::filesystem::copy_stream(&mut input, &mut output, cancel).await;
        let closed = output.shutdown().await.map_err(IdeError::from);
        drop(output);
        let result = async {
            result.and(closed)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = input.metadata().await?.permissions().mode() & 0o7777;
                self.sftp
                    .set_metadata(remote, FileAttributes { permissions: Some(mode), ..FileAttributes::empty() })
                    .await
                    .map_err(|e| err(remote, e))?;
            }
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = self.sftp.remove_file(remote).await;
        }
        result
    }

    pub async fn symlink(&self, target: &str, link: &str) -> IdeResult<()> {
        self.sftp.symlink(target, link).await.map_err(|e| err(link, e))
    }

    pub async fn create_dir(&self, path: &str) -> IdeResult<()> {
        self.sftp.create_dir(path).await.map_err(|e| err(path, e))
    }

    pub async fn download(&self, remote: &str, local: &Path) -> IdeResult<()> {
        self.download_cancellable(remote, local, &CancellationToken::new()).await
    }

    /// Reads `remote` into memory up to `max_bytes`, stopping immediately if the stream exceeds the cap.
    pub async fn read_bounded(&self, remote: &str, max_bytes: u64) -> IdeResult<Vec<u8>> {
        let mut input = self.sftp.open(remote).await.map_err(|e| err(remote, e))?;
        let mut buf = Vec::new();
        let cancel = CancellationToken::new();
        crate::filesystem::copy_stream_bounded(&mut input, &mut buf, &cancel, Some(max_bytes)).await?;
        Ok(buf)
    }

    /// Streams `remote` into a new file beside `local` and replaces `local` only after the
    /// transfer is closed. A cancel or error removes that partial file and leaves the previous one.
    pub async fn download_cancellable(&self, remote: &str, local: &Path, cancel: &CancellationToken) -> IdeResult<()> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let dest = local_download_target(local).await?;
        let mut input = self.sftp.open(remote).await.map_err(|e| err(remote, e))?;
        let dir = parent_dir(&dest);
        tokio::fs::create_dir_all(dir).await?;
        let partial = {
            let mut builder = tempfile::Builder::new();
            builder.prefix(".openidea-download-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // `0o666` is masked by the process umask, matching `File::create`.
                builder.permissions(std::fs::Permissions::from_mode(0o666));
            }
            builder.tempfile_in(dir)?
        };
        let mut output = tokio::fs::File::from_std(partial.reopen()?);
        let copied = crate::filesystem::copy_stream(&mut input, &mut output, cancel).await;
        let closed = output.shutdown().await.map_err(IdeError::from);
        drop(output);
        async {
            copied.and(closed)?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if let Ok(existing) = tokio::fs::symlink_metadata(&dest).await
                && existing.is_file()
            {
                tokio::fs::set_permissions(partial.path(), existing.permissions()).await?;
            }
            partial.persist(&dest).map_err(|e| IdeError::from(e.error))?;
            Ok(())
        }
        .await
    }

    /// `mkdir -p`.
    pub async fn mkdir_all(&self, dir: &str) -> IdeResult<()> {
        if dir.is_empty() || dir == "/" {
            return Ok(());
        }
        match self.sftp.metadata(dir).await {
            Ok(a) if a.is_dir() => return Ok(()),
            Ok(_) => return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{dir} is not a folder"))),
            Err(_) => {}
        }
        if let Some(p) = parent(dir) {
            Box::pin(self.mkdir_all(p)).await?;
        }
        match self.sftp.create_dir(dir).await {
            Ok(()) => Ok(()),
            // Created meanwhile by a concurrent upload.
            Err(_) if self.sftp.metadata(dir).await.is_ok_and(|a| a.is_dir()) => Ok(()),
            Err(e) => Err(err(dir, e)),
        }
    }

    /// Deletes a file, or a folder with its contents.
    pub async fn remove(&self, path: &str) -> IdeResult<()> {
        let attrs = self.sftp.symlink_metadata(path).await.map_err(|e| err(path, e))?;
        if attrs.is_dir() {
            for e in self.list(path).await? {
                if e.is_dir && !e.is_symlink {
                    Box::pin(self.remove(&e.path)).await?;
                } else {
                    self.sftp.remove_file(e.path.as_str()).await.map_err(|x| err(&e.path, x))?;
                }
            }
            self.sftp.remove_dir(path).await.map_err(|e| err(path, e))
        } else {
            self.sftp.remove_file(path).await.map_err(|e| err(path, e))
        }
    }

    pub async fn rename(&self, from: &str, to: &str) -> IdeResult<()> {
        self.sftp.rename(from, to).await.map_err(|e| err(from, e))
    }

    pub async fn close(&self) {
        let _ = self.sftp.close().await;
    }
}

/// Seconds since the epoch of a local file's modification.
pub fn mtime_of(path: &Path) -> Option<u32> {
    let t = std::fs::metadata(path).ok()?.modified().ok()?;
    u32::try_from(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs()).ok()
}

/// `find` listing the files and symlinks below `dir` as `type\tsize\tmtime\tpath\0` records.
fn tree_command(dir: &str, prune: &[String]) -> String {
    let mut cmd = format!("LC_ALL=C find {} -mindepth 1 ", crate::shell::quote(dir));
    if !prune.is_empty() {
        let names: Vec<String> = prune.iter().map(|p| format!("-name {}", crate::shell::quote(p))).collect();
        cmd.push_str(&format!("\\( {} \\) -prune -o ", names.join(" -o ")));
    }
    cmd.push_str("\\( -type f -o -type l \\) -printf '%y\\t%s\\t%T@\\t%p\\0'");
    cmd
}

fn parse_tree(out: &[u8]) -> Option<Vec<RemoteEntry>> {
    let mut entries = Vec::new();
    for record in out.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let record = std::str::from_utf8(record).ok()?;
        let mut fields = record.splitn(4, '\t');
        let (kind, size, mtime, path) = (fields.next()?, fields.next()?, fields.next()?, fields.next()?);
        let mtime = mtime.split('.').next()?.parse::<u64>().ok()?;
        entries.push(RemoteEntry {
            name: path.rsplit('/').next().unwrap_or(path).to_owned(),
            path: path.to_owned(),
            is_dir: false,
            is_symlink: kind == "l",
            size: size.parse().ok()?,
            mtime: u32::try_from(mtime).ok(),
            permissions: String::new(),
        });
    }
    Some(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_a_tree_with_one_find() {
        assert_eq!(
            tree_command("/srv/my app", &[".git".into(), "*.pyc".into()]),
            "LC_ALL=C find '/srv/my app' -mindepth 1 \\( -name .git -o -name '*.pyc' \\) -prune -o \
             \\( -type f -o -type l \\) -printf '%y\\t%s\\t%T@\\t%p\\0'"
        );
        let out = b"f\t12\t1700000000.5000000000\t/srv/a b\ttab.txt\0l\t7\t1700000001.0\t/srv/link\0";
        let entries = parse_tree(out).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(
            (entries[0].path.as_str(), entries[0].name.as_str(), entries[0].size, entries[0].mtime),
            ("/srv/a b\ttab.txt", "a b\ttab.txt", 12, Some(1_700_000_000))
        );
        assert!(entries[1].is_symlink && !entries[1].is_dir);
        assert!(parse_tree(b"").unwrap().is_empty());
        // Not `find -printf` output (BusyBox, an error message): list folder by folder instead.
        assert!(parse_tree(b"find: unrecognized: -printf\n").is_none());
    }

    #[test]
    fn joins_and_splits_paths() {
        assert_eq!(join("/srv/app/", "a.txt"), "/srv/app/a.txt");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/x", "/abs"), "/abs");
        assert_eq!(parent("/srv/app/a.txt"), Some("/srv/app"));
        assert_eq!(parent("/etc"), Some("/"));
        assert_eq!(parent("rel"), None);
        assert_eq!(mode_string(0o755), "rwxr-xr-x");
    }
}

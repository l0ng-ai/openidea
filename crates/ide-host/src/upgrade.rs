//! Self-upgrade support for a running `openidea-server` daemon over desktop P2P RPC.
//!
//! Only authenticated desktop peers may invoke these operations (phones are rejected by the
//! server's command dispatcher). A new binary is either downloaded and verified directly on
//! the host (`upgrade_release`) or streamed from the desktop (`upload_begin` / `upload_chunk` /
//! `upload_apply`), smoke-tested with `--version`, atomically installed under
//! `<base>/server/<version>/<build>/openidea-server`, and activated by `exec`ing into the new
//! executable after the current daemon cleanly flushes peers, closes its iroh endpoint, and
//! removes its socket. Windows cannot replace a running process's image, so there the new
//! executable starts as another process.

use crate::Host;
use base64::Engine as _;
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

/// Upper bound on an uploaded or unpacked server binary (512 MiB).
const MAX_BINARY_BYTES: u64 = 512 * 1024 * 1024;
/// Maximum time allowed for the `--version` smoke test of a staged server binary.
const SMOKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Delay before cancelling shutdown so the RPC reply flushes to the desktop caller first.
const RESTART_DELAY: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeReply {
    pub version: String,
    pub build: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBeginReply {
    pub upload_id: u64,
}

#[derive(Debug, Clone)]
pub struct UpgradeExec {
    pub bin: PathBuf,
    pub build: String,
    pub socket_path: PathBuf,
    pub serve_mode: bool,
}

struct PendingUpload {
    version: String,
    expected_build: String,
    compressed: bool,
    path: PathBuf,
    written: u64,
    file: Option<File>,
}

impl Drop for PendingUpload {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.path);
    }
}

pub struct HostUpgrade {
    base: PathBuf,
    data_dir: PathBuf,
    socket_path: PathBuf,
    serve_mode: bool,
    shutdown: CancellationToken,
    host: Weak<Host>,
    next_upload: AtomicU64,
    uploads: Mutex<HashMap<u64, Arc<tokio::sync::Mutex<PendingUpload>>>>,
    pending_exec: Mutex<Option<UpgradeExec>>,
}

impl HostUpgrade {
    pub fn new(
        base: &Path,
        data_dir: &Path,
        socket_path: &Path,
        serve_mode: bool,
        shutdown: CancellationToken,
        host: Weak<Host>,
    ) -> Arc<Self> {
        Arc::new(Self {
            base: base.to_path_buf(),
            data_dir: data_dir.to_path_buf(),
            socket_path: socket_path.to_path_buf(),
            serve_mode,
            shutdown,
            host,
            next_upload: AtomicU64::new(1),
            uploads: Mutex::new(HashMap::new()),
            pending_exec: Mutex::new(None),
        })
    }

    /// The scheduled handoff, if any. Unfinished uploads are dropped (removing their staging
    /// files) first, as `exec` runs no destructors.
    pub fn take_pending_exec(&self) -> Option<UpgradeExec> {
        self.uploads.lock().clear();
        self.pending_exec.lock().take()
    }

    fn ensure_not_restarting(&self) -> IdeResult<()> {
        if self.pending_exec.lock().is_some() {
            return Err(IdeError::unavailable("an openidea-server upgrade is already in progress"));
        }
        Ok(())
    }

    /// Downloads and verifies the published release server for `version` directly on this host,
    /// installs it, and schedules an in-place `exec` handoff.
    pub async fn upgrade_release(
        self: &Arc<Self>,
        version: String,
        prefer_mirror: bool,
        updater_pubkey: Option<String>,
    ) -> IdeResult<UpgradeReply> {
        validate_version(&version)?;
        self.ensure_not_restarting()?;
        let data_dir = self.data_dir.clone();
        let base = self.base.clone();
        let ver = version.clone();
        let source = ide_tools::server::ReleaseSource { prefer_mirror, updater_pubkey };
        let (bin, build) = tokio::task::spawn_blocking(move || -> IdeResult<(PathBuf, String)> {
            let fetched = ide_tools::server::fetch(
                &data_dir,
                &ver,
                std::env::consts::OS,
                std::env::consts::ARCH,
                &source,
                &CancellationToken::new(),
                &|_| {},
            )?;
            install_from_file(&base, &ver, &fetched, None, false)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        self.schedule_restart(bin, build.clone())?;
        Ok(UpgradeReply { version, build })
    }

    /// Starts a desktop-pushed binary upload for `version` with expected blake3 build prefix/hash.
    pub fn upload_begin(
        &self,
        version: String,
        expected_build: String,
        compressed: bool,
    ) -> IdeResult<UploadBeginReply> {
        validate_version(&version)?;
        let expected_build = validate_build(&expected_build)?;
        self.ensure_not_restarting()?;
        let dir = self.base.join("server").join(&version);
        std::fs::create_dir_all(&dir)?;
        let upload_id = self.next_upload.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(".upload-{}-{upload_id}.part", std::process::id()));
        let file = OpenOptions::new().create_new(true).write(true).open(&path)?;
        let entry = Arc::new(tokio::sync::Mutex::new(PendingUpload {
            version,
            expected_build,
            compressed,
            path,
            written: 0,
            file: Some(file),
        }));
        self.uploads.lock().insert(upload_id, entry);
        Ok(UploadBeginReply { upload_id })
    }

    /// Appends a base64-encoded chunk to an active upload.
    pub async fn upload_chunk(&self, upload_id: u64, data_b64: String) -> IdeResult<()> {
        self.ensure_not_restarting()?;
        let entry = self
            .uploads
            .lock()
            .get(&upload_id)
            .cloned()
            .ok_or_else(|| IdeError::not_found(format!("unknown server upload id {upload_id}")))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_b64.as_bytes())
            .map_err(|e| IdeError::invalid(format!("invalid upload chunk encoding: {e}")))?;
        let mut guard = entry.lock().await;
        let next = guard.written.saturating_add(bytes.len() as u64);
        if next > MAX_BINARY_BYTES {
            return Err(IdeError::invalid("server binary upload exceeds maximum allowed size"));
        }
        let mut file = guard.file.take().ok_or_else(|| IdeError::invalid("upload is no longer open"))?;
        let result = tokio::task::spawn_blocking(move || -> std::io::Result<File> {
            file.write_all(&bytes)?;
            Ok(file)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?;
        match result {
            Ok(file) => {
                guard.file = Some(file);
                guard.written = next;
                Ok(())
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Finalizes, verifies, smoke-tests, and installs an uploaded binary, then schedules `exec`.
    pub async fn upload_apply(self: &Arc<Self>, upload_id: u64) -> IdeResult<UpgradeReply> {
        self.ensure_not_restarting()?;
        let entry = self
            .uploads
            .lock()
            .remove(&upload_id)
            .ok_or_else(|| IdeError::not_found(format!("unknown server upload id {upload_id}")))?;
        let mut guard = entry.lock().await;
        if let Some(mut file) = guard.file.take() {
            file.flush()?;
        }
        let version = guard.version.clone();
        let expected_build = guard.expected_build.clone();
        let compressed = guard.compressed;
        let source_path = guard.path.clone();
        let base = self.base.clone();
        let install_result = tokio::task::spawn_blocking(move || {
            install_from_file(&base, &version, &source_path, Some(&expected_build), compressed)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?;
        let version = guard.version.clone();
        drop(guard);
        drop(entry);
        let (bin, build) = install_result?;
        self.schedule_restart(bin, build.clone())?;
        Ok(UpgradeReply { version, build })
    }

    /// Aborts an in-progress upload and removes its staging file.
    pub fn upload_cancel(&self, upload_id: u64) {
        self.uploads.lock().remove(&upload_id);
    }

    fn schedule_restart(&self, bin: PathBuf, build: String) -> IdeResult<()> {
        let mut slot = self.pending_exec.lock();
        if slot.is_some() {
            return Err(IdeError::unavailable("an openidea-server upgrade is already in progress"));
        }
        *slot = Some(UpgradeExec { bin, build, socket_path: self.socket_path.clone(), serve_mode: self.serve_mode });
        drop(slot);
        let shutdown = self.shutdown.clone();
        let host = self.host.clone();
        tokio::spawn(async move {
            tokio::time::sleep(RESTART_DELAY).await;
            if let Some(host) = host.upgrade() {
                host.set_agent_shutdown_reason(ide_agent::AgentShutdownReason::BackendUpgrade);
            }
            shutdown.cancel();
        });
        Ok(())
    }
}

/// Replaces the current `openidea-server` process in-place with the newly staged binary.
/// Must only be called after the tokio runtime has shut down, the iroh endpoint is closed,
/// and the previous socket has been removed.
pub fn exec_replacement(upgrade: &UpgradeExec) -> ! {
    let apply_args = |cmd: &mut Command| {
        if upgrade.serve_mode {
            cmd.arg("--serve");
        } else {
            cmd.arg("--daemon").arg(&upgrade.socket_path).arg(&upgrade.build);
        }
    };
    let mut cmd = Command::new(&upgrade.bin);
    apply_args(&mut cmd);
    let err = replace_process(&mut cmd, upgrade.serve_mode);
    eprintln!("openidea-server upgrade exec {} failed: {err}; restoring previous executable", upgrade.bin.display());
    if let Ok(current) = std::env::current_exe() {
        let mut fallback = Command::new(&current);
        if upgrade.serve_mode {
            fallback.arg("--serve");
        } else if let Ok((_, build)) = crate::daemon::current_build_id() {
            fallback.arg("--daemon").arg(&upgrade.socket_path).arg(build);
        }
        let fallback_err = replace_process(&mut fallback, upgrade.serve_mode);
        eprintln!("openidea-server fallback exec {} failed: {fallback_err}", current.display());
    }
    std::process::exit(1);
}

/// Returns only when `cmd` cannot start.
#[cfg(unix)]
fn replace_process(cmd: &mut Command, _foreground: bool) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    cmd.exec()
}

/// Returns only when `cmd` cannot start. In the `foreground` this process stays to hold the
/// console until the new one ends.
#[cfg(windows)]
fn replace_process(cmd: &mut Command, foreground: bool) -> std::io::Error {
    if !foreground {
        ide_core::process::prepare(cmd);
    }
    match cmd.spawn() {
        Ok(mut child) if foreground => {
            std::process::exit(child.wait().ok().and_then(|status| status.code()).unwrap_or(1))
        }
        Ok(_) => std::process::exit(0),
        Err(e) => e,
    }
}

fn validate_version(version: &str) -> IdeResult<()> {
    let valid = !version.is_empty()
        && version.len() <= 64
        && !version.starts_with('.')
        && !version.contains("..")
        && version.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'));
    if !valid {
        return Err(IdeError::invalid(format!("invalid openidea-server version: {version}")));
    }
    Ok(())
}

fn validate_build(build: &str) -> IdeResult<String> {
    let trimmed = build.trim().to_ascii_lowercase();
    if (trimmed.len() != 16 && trimmed.len() != 64) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(IdeError::invalid(format!("invalid openidea-server build id: {build}")));
    }
    Ok(trimmed)
}

/// Unpacks (if gzipped), hashes, smoke-tests (`--version`), and atomically installs a server
/// binary into `<base>/server/<version>/<build_16>/openidea-server`.
fn install_from_file(
    base: &Path,
    version: &str,
    source: &Path,
    expected_build: Option<&str>,
    compressed: bool,
) -> IdeResult<(PathBuf, String)> {
    let version_dir = base.join("server").join(version);
    std::fs::create_dir_all(&version_dir)?;
    static NONCE: AtomicU64 = AtomicU64::new(1);
    let nonce = NONCE.fetch_add(1, Ordering::Relaxed);
    let staged = version_dir.join(format!(".staged-{}-{nonce}.part", std::process::id()));
    let result = (|| -> IdeResult<(PathBuf, String)> {
        let hash = copy_and_hash(source, &staged, compressed)?;
        let full_hex = hash.to_hex();
        let full_str = full_hex.as_str();
        if let Some(expected) = expected_build
            && !full_str.starts_with(expected)
        {
            return Err(IdeError::invalid(format!(
                "server binary hash mismatch: expected {expected}, got {}",
                &full_str[..expected.len().min(full_str.len())]
            )));
        }
        let build_16 = full_str[..16].to_owned();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
        }
        smoke_test_binary(&staged)?;
        let dest_dir = version_dir.join(&build_16);
        std::fs::create_dir_all(&dest_dir)?;
        let dest = dest_dir.join(format!("openidea-server{}", std::env::consts::EXE_SUFFIX));
        if cfg!(windows) && dest.is_file() && crate::daemon::build_id_of(&dest).is_ok_and(|id| id == build_16) {
            // This very build, which Windows doesn't let anyone replace while it runs.
            std::fs::remove_file(&staged)?;
        } else {
            std::fs::rename(&staged, &dest)?;
        }
        prune_other_builds(&version_dir, &build_16);
        Ok((dest, build_16))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result
}

fn copy_and_hash(source: &Path, dest: &Path, compressed: bool) -> IdeResult<blake3::Hash> {
    let input = File::open(source)?;
    let mut output = OpenOptions::new().create_new(true).write(true).open(dest)?;
    let mut hasher = blake3::Hasher::new();
    let mut reader: Box<dyn Read> =
        if compressed { Box::new(flate2::read::MultiGzDecoder::new(input)) } else { Box::new(input) };
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_BINARY_BYTES {
            return Err(IdeError::invalid("unpacked server binary exceeds maximum allowed size"));
        }
        hasher.update(&buf[..n]);
        output.write_all(&buf[..n])?;
    }
    if total == 0 {
        return Err(IdeError::invalid("uploaded server binary is empty"));
    }
    output.flush()?;
    Ok(hasher.finalize())
}

fn smoke_test_binary(path: &Path) -> IdeResult<()> {
    let mut child = Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| IdeError::invalid(format!("staged server binary cannot execute: {e}")))?;
    let deadline = Instant::now() + SMOKE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(IdeError::invalid("staged server binary timed out during --version check"));
            }
            Err(e) => return Err(IdeError::invalid(format!("failed checking staged server binary: {e}"))),
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| IdeError::invalid(format!("failed reading staged server binary output: {e}")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(IdeError::invalid(format!(
            "staged server binary exited with {} during --version check: {}",
            out.status,
            stderr.trim()
        )));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !stdout.trim().starts_with("openidea-server ") {
        return Err(IdeError::invalid(format!(
            "staged server binary reported unexpected version output: {}",
            stdout.trim()
        )));
    }
    Ok(())
}

/// Removes the version's other builds, except the running one: it is the fallback if `exec`
/// of the new build fails.
fn prune_other_builds(version_dir: &Path, keep_build: &str) {
    let Ok(entries) = std::fs::read_dir(version_dir) else { return };
    let running = std::env::current_exe().ok();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == keep_build || name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if running.as_deref().is_some_and(|exe| exe.starts_with(&path)) {
            continue;
        }
        if path.is_dir() {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use flate2::{Compression, write::GzEncoder};

    #[cfg(unix)]
    fn fake_server_script(version: &str) -> Vec<u8> {
        format!("#!/bin/sh\necho 'openidea-server {version} (protocol 5)'\n").into_bytes()
    }

    #[test]
    fn validates_versions_and_build_hashes_against_path_traversal() {
        assert!(validate_version("0.1.60").is_ok());
        assert!(validate_version("0.1.61-nightly.20261216").is_ok());
        assert!(validate_version("").is_err());
        assert!(validate_version("../0.1.60").is_err());
        assert!(validate_version("0.1.60/evil").is_err());
        assert!(validate_version(".hidden").is_err());

        assert!(validate_build("0123456789abcdef").is_ok());
        assert!(validate_build("0123456789ABCDEF").is_ok());
        assert!(validate_build("short").is_err());
        assert!(validate_build("../0123456789abc").is_err());
        assert!(validate_build("zzzzzzzzzzzzzzzz").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn install_verifies_gzip_hash_smoke_tests_and_prunes_older_builds() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let old_dir = base.join("server/0.1.60/0000000000000000");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::write(old_dir.join("openidea-server"), b"old").unwrap();

        let script = fake_server_script("0.1.60");
        let expected = blake3::hash(&script).to_hex()[..16].to_owned();
        let gz_path = base.join("upload.gz");
        let mut enc = GzEncoder::new(File::create(&gz_path).unwrap(), Compression::fast());
        enc.write_all(&script).unwrap();
        enc.finish().unwrap();

        // Wrong hash is rejected without leaving staged files or deleting the old build.
        let err = install_from_file(base, "0.1.60", &gz_path, Some("ffffffffffffffff"), true).unwrap_err();
        assert!(err.message.contains("hash mismatch"), "{}", err.message);
        assert!(old_dir.exists());

        // Matching hash succeeds, passes `--version`, installs atomically, and prunes old builds.
        let (dest, build) = install_from_file(base, "0.1.60", &gz_path, Some(&expected), true).unwrap();
        assert_eq!(build, expected);
        assert!(dest.is_file());
        assert!(!old_dir.exists());
    }

    #[cfg(unix)]
    #[test]
    fn install_rejects_binaries_that_fail_version_smoke_test() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let bad_script = b"#!/bin/sh\necho 'not openidea'\n";
        let expected = blake3::hash(bad_script).to_hex()[..16].to_owned();
        let src = base.join("bad");
        std::fs::write(&src, bad_script).unwrap();

        let err = install_from_file(base, "0.1.60", &src, Some(&expected), false).unwrap_err();
        assert!(err.message.contains("unexpected version output"), "{}", err.message);
        assert!(!base.join("server/0.1.60").join(&expected).exists());
    }

    #[tokio::test]
    async fn upload_cancel_cleans_up_temporary_file() {
        let tmp = tempfile::tempdir().unwrap();
        let shutdown = CancellationToken::new();
        let upgrade = HostUpgrade::new(
            tmp.path(),
            &tmp.path().join("data"),
            &tmp.path().join("run/h.sock"),
            false,
            shutdown,
            Weak::new(),
        );
        let begin = upgrade.upload_begin("0.1.60".into(), "0123456789abcdef".into(), true).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"partial");
        upgrade.upload_chunk(begin.upload_id, encoded).await.unwrap();
        let part = tmp.path().join(format!("server/0.1.60/.upload-{}-{}.part", std::process::id(), begin.upload_id));
        assert!(part.exists());
        upgrade.upload_cancel(begin.upload_id);
        assert!(!part.exists());

        // An upload abandoned by a disconnected desktop is removed before the `exec` handoff.
        let begin = upgrade.upload_begin("0.1.60".into(), "0123456789abcdef".into(), true).unwrap();
        let part = tmp.path().join(format!("server/0.1.60/.upload-{}-{}.part", std::process::id(), begin.upload_id));
        assert!(part.exists());
        assert!(upgrade.take_pending_exec().is_none());
        assert!(!part.exists());
    }
}

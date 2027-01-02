//! Streams a single remote file to the device's Downloads folder without buffering
//! the whole payload in the webview.

use super::{Failure, Phone, Reply, failure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures::stream::{FuturesOrdered, StreamExt};
use ide_jsonrpc::Peer;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::io::AsyncWriteExt;

/// 256 KiB raw chunks (~342 KiB base64 JSON): keeps frames well below the 10 s daemon write
/// timeout on slow relays while letting small interactive replies interleave cleanly.
const CHUNK_SIZE: u32 = 256 * 1024;
/// Concurrent `fs_read_range` requests in flight (~1.5 MiB window) to keep QUIC/SSH pipes full.
const MAX_IN_FLIGHT: usize = 6;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(60);
const MAX_FILENAME_CHARS: usize = 200;
#[cfg(any(not(target_os = "android"), test))]
const MAX_COLLISION_ATTEMPTS: usize = 10_000;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct PhoneDownloadProgress {
    pub done: u64,
    pub total: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct PhoneDownloadResult {
    pub name: String,
    pub location: String,
    pub bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteProbe {
    size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteByteRange {
    data: String,
}

struct CancelSignal {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

impl CancelSignal {
    fn new() -> Self {
        Self { cancelled: AtomicBool::new(false), notify: tokio::sync::Notify::new() }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Default)]
pub(super) struct DownloadCancels(Mutex<HashMap<u64, Arc<CancelSignal>>>);

impl DownloadCancels {
    fn register(&self, request: u64) -> Arc<CancelSignal> {
        let signal = Arc::new(CancelSignal::new());
        if let Some(previous) = self.0.lock().insert(request, signal.clone()) {
            previous.cancel();
        }
        signal
    }

    fn cancel(&self, request: u64) {
        if let Some(signal) = self.0.lock().get(&request) {
            signal.cancel();
        }
    }

    fn finish(&self, request: u64, signal: &Arc<CancelSignal>) {
        let mut map = self.0.lock();
        if map.get(&request).is_some_and(|current| Arc::ptr_eq(current, signal)) {
            map.remove(&request);
        }
    }
}

struct ActiveDownload {
    app: AppHandle,
    request: u64,
    signal: Arc<CancelSignal>,
}

impl Drop for ActiveDownload {
    fn drop(&mut self) {
        self.app.state::<DownloadCancels>().finish(self.request, &self.signal);
    }
}

struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn cancelled_error() -> Failure {
    failure("cancelled", "Download cancelled")
}

fn map_remote_error(err: ide_jsonrpc::RpcError) -> Failure {
    match err {
        ide_jsonrpc::RpcError::Server { message, .. } => {
            #[derive(Deserialize)]
            struct WireError {
                kind: Option<String>,
                message: Option<String>,
            }
            if let Ok(parsed) = serde_json::from_str::<WireError>(&message) {
                let kind = match parsed.kind.as_deref() {
                    Some("notFound") => "notFound",
                    Some("permissionDenied") => "permissionDenied",
                    Some("invalidInput") => "invalidInput",
                    Some("alreadyExists") => "alreadyExists",
                    Some("cancelled") => "cancelled",
                    Some("io") => "io",
                    Some("unavailable") => "unavailable",
                    Some("protocol") => "protocol",
                    _ => "unavailable",
                };
                return failure(kind, parsed.message.unwrap_or(message));
            }
            failure("protocol", message)
        }
        other => failure("unavailable", other),
    }
}

async fn invoke_remote<T: serde::de::DeserializeOwned>(
    peer: &Peer,
    window: &str,
    cmd: &str,
    args: Value,
    signal: &CancelSignal,
) -> Reply<T> {
    if signal.is_cancelled() {
        return Err(cancelled_error());
    }
    let request = peer.request::<_, T>("invoke", json!({ "window": window, "cmd": cmd, "args": args }), None);
    tokio::select! {
        biased;
        _ = signal.cancelled() => Err(cancelled_error()),
        result = request => result.map_err(map_remote_error),
    }
}

fn split_stem_ext(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, &name[stem.len()..]),
        _ => (name, ""),
    }
}

/// Derives a safe single-segment filename from a remote Unix, Windows, or archive path.
pub(super) fn sanitize_file_name(path: &str) -> String {
    let target = path.rsplit_once("!/").map_or(path, |(_, entry)| entry);
    let raw = target.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or("");
    let cleaned: String =
        raw.trim().chars().filter(|&c| !c.is_control() && c != '/' && c != '\\' && c != '\0').collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return "download".to_owned();
    }
    if cleaned.chars().count() <= MAX_FILENAME_CHARS {
        return cleaned;
    }
    let (stem, ext) = split_stem_ext(&cleaned);
    let ext_chars = ext.chars().count();
    if ext_chars > 0 && ext_chars < MAX_FILENAME_CHARS / 2 {
        let keep = MAX_FILENAME_CHARS - ext_chars;
        let truncated: String = stem.chars().take(keep).collect();
        return format!("{truncated}{ext}");
    }
    cleaned.chars().take(MAX_FILENAME_CHARS).collect()
}

#[cfg(any(target_os = "android", test))]
fn mime_type_for_name(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        Some("gz") => "application/gzip",
        Some("tar") => "application/x-tar",
        Some("json") => "application/json",
        Some("xml") => "application/xml",
        Some("html" | "htm") => "text/html",
        Some("css") => "text/css",
        Some("js" | "mjs") => "text/javascript",
        Some("md" | "txt" | "log" | "csv") => "text/plain",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("apk") => "application/vnd.android.package-archive",
        _ => "application/octet-stream",
    }
}

async fn stream_remote_file(
    peer: &Peer,
    window: &str,
    remote_path: &str,
    dest: &Path,
    signal: &CancelSignal,
    mut on_progress: impl FnMut(PhoneDownloadProgress),
) -> Reply<u64> {
    let probe: RemoteProbe = invoke_remote(peer, window, "fs_probe", json!({ "path": remote_path }), signal).await?;
    // What an application appends meanwhile, as to a log, is left out.
    let total = probe.size;
    let mut file = tokio::fs::File::create(dest).await.map_err(|e| failure("io", e))?;
    let mut written = 0u64;
    let mut next_offset = 0u64;
    on_progress(PhoneDownloadProgress { done: 0, total });

    let mut in_flight = FuturesOrdered::new();
    let schedule = |queue: &mut FuturesOrdered<_>, next_offset: &mut u64, total: u64| {
        while queue.len() < MAX_IN_FLIGHT && *next_offset < total {
            let offset = *next_offset;
            let len = (total - offset).min(u64::from(CHUNK_SIZE)) as u32;
            *next_offset += u64::from(len);
            queue.push_back(async move {
                let range: RemoteByteRange = invoke_remote(
                    peer,
                    window,
                    "fs_read_range",
                    json!({ "path": remote_path, "offset": offset, "len": len }),
                    signal,
                )
                .await?;
                Ok::<(u32, RemoteByteRange), Failure>((len, range))
            });
        }
    };

    schedule(&mut in_flight, &mut next_offset, total);
    while let Some(step) = in_flight.next().await {
        let (expected_len, range) = step?;
        let chunk = STANDARD.decode(&range.data).map_err(|e| failure("protocol", e))?;
        if chunk.is_empty() {
            break;
        }
        file.write_all(&chunk).await.map_err(|e| failure("io", e))?;
        written += chunk.len() as u64;
        on_progress(PhoneDownloadProgress { done: written, total });
        if chunk.len() != expected_len as usize {
            break;
        }
        schedule(&mut in_flight, &mut next_offset, total);
    }
    drop(in_flight);
    if written != total {
        return Err(failure("io", "The file changed while it was being downloaded"));
    }
    file.flush().await.map_err(|e| failure("io", e))?;
    drop(file);
    if signal.is_cancelled() {
        return Err(cancelled_error());
    }
    Ok(written)
}

#[cfg(any(not(target_os = "android"), test))]
fn save_to_directory(temp_path: &Path, dir: &Path, file_name: &str) -> Reply<String> {
    use std::fs::{self, OpenOptions};
    use std::io::ErrorKind;

    fs::create_dir_all(dir).map_err(|e| failure("io", e))?;
    let (stem, ext) = split_stem_ext(file_name);
    for attempt in 0..MAX_COLLISION_ATTEMPTS {
        let candidate = if attempt == 0 { file_name.to_owned() } else { format!("{stem} ({attempt}){ext}") };
        let dest_path = dir.join(&candidate);
        match OpenOptions::new().write(true).create_new(true).open(&dest_path) {
            Ok(mut dst) => {
                let result = (|| -> std::io::Result<()> {
                    let mut src = fs::File::open(temp_path)?;
                    std::io::copy(&mut src, &mut dst)?;
                    dst.sync_all()?;
                    Ok(())
                })();
                if let Err(err) = result {
                    let _ = fs::remove_file(&dest_path);
                    return Err(failure("io", err));
                }
                return Ok(candidate);
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(failure("io", e)),
        }
    }
    Err(failure("alreadyExists", format!("Too many files named {file_name} in Downloads")))
}

#[cfg(target_os = "android")]
struct FileDownloader(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub(super) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("file-download")
        .setup(|app, api| {
            app.manage(FileDownloader(api.register_android_plugin("ai.l0ng.openidea.mobile", "FileDownloadPlugin")?));
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
async fn save_to_downloads(app: &AppHandle, temp_path: &Path, file_name: &str) -> Reply<(String, String)> {
    #[derive(Deserialize)]
    struct Saved {
        name: String,
        location: String,
    }
    let handle = app
        .try_state::<FileDownloader>()
        .ok_or_else(|| failure("unavailable", "Download plugin is unavailable"))?
        .inner()
        .0
        .clone();
    let saved: Saved = handle
        .run_mobile_plugin_async(
            "saveToDownloads",
            json!({
                "tempPath": temp_path.to_string_lossy(),
                "fileName": file_name,
                "mimeType": mime_type_for_name(file_name),
            }),
        )
        .await
        .map_err(|e| failure("io", e))?;
    Ok((saved.name, saved.location))
}

#[cfg(target_os = "ios")]
async fn save_to_downloads(app: &AppHandle, temp_path: &Path, file_name: &str) -> Reply<(String, String)> {
    let dir = app.path().document_dir().map_err(|e| failure("io", e))?.join("Downloads");
    let src = temp_path.to_path_buf();
    let name = file_name.to_owned();
    let saved = tokio::task::spawn_blocking(move || save_to_directory(&src, &dir, &name))
        .await
        .map_err(|e| failure("io", e))??;
    Ok((saved, "Downloads".to_owned()))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn save_to_downloads(app: &AppHandle, temp_path: &Path, file_name: &str) -> Reply<(String, String)> {
    let dir = app.path().download_dir().map_err(|e| failure("io", e))?;
    let src = temp_path.to_path_buf();
    let name = file_name.to_owned();
    let saved = tokio::task::spawn_blocking(move || save_to_directory(&src, &dir, &name))
        .await
        .map_err(|e| failure("io", e))??;
    Ok((saved, "Downloads".to_owned()))
}

fn temp_download_path(app: &AppHandle) -> Reply<PathBuf> {
    let dir = app.path().app_cache_dir().unwrap_or_else(|_| std::env::temp_dir()).join("downloads");
    std::fs::create_dir_all(&dir).map_err(|e| failure("io", e))?;
    Ok(dir.join(format!("download-{}.tmp", uuid::Uuid::new_v4())))
}

/// Streams a single file from the connected host into the device's Downloads folder.
#[tauri::command]
pub(super) async fn phone_download_file(
    app: AppHandle,
    connection: u64,
    view: u32,
    path: String,
    request: u64,
    on_progress: Channel<PhoneDownloadProgress>,
) -> Reply<PhoneDownloadResult> {
    let conn = app
        .state::<Phone>()
        .connection(connection)
        .ok_or_else(|| failure("unavailable", "not connected to this host"))?;
    let window = format!("{}{view}", conn.scope);
    let file_name = sanitize_file_name(&path);
    let signal = app.state::<DownloadCancels>().register(request);
    let _active = ActiveDownload { app: app.clone(), request, signal: signal.clone() };
    let temp = TempFile(temp_download_path(&app)?);

    let mut last_sent: Option<Instant> = None;
    let bytes = stream_remote_file(&conn.peer, &window, &path, &temp.0, &signal, |progress| {
        let terminal = progress.done == 0 || progress.done >= progress.total;
        if terminal || last_sent.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL) {
            last_sent = Some(Instant::now());
            let _ = on_progress.send(progress);
        }
    })
    .await?;

    let (name, location) = save_to_downloads(&app, &temp.0, &file_name).await?;
    Ok(PhoneDownloadResult { name, location, bytes })
}

/// Cancels an active single-file download started by `phone_download_file`.
#[tauri::command]
pub(super) fn phone_cancel_download(cancels: State<'_, DownloadCancels>, request: u64) {
    cancels.cancel(request);
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_jsonrpc::Handler;
    use std::sync::atomic::AtomicUsize;

    struct FakeFs {
        content: Vec<u8>,
        chunk_delay_ms: u64,
        first_chunk_extra_delay_ms: u64,
        reads: AtomicUsize,
        active_reads: AtomicUsize,
        max_concurrent_reads: AtomicUsize,
        fail_probe: Option<String>,
        /// The size the probe reports, when the file changes after it.
        probed_size: Option<u64>,
    }

    impl FakeFs {
        fn new(content: Vec<u8>) -> Self {
            Self {
                content,
                chunk_delay_ms: 0,
                first_chunk_extra_delay_ms: 0,
                reads: AtomicUsize::new(0),
                active_reads: AtomicUsize::new(0),
                max_concurrent_reads: AtomicUsize::new(0),
                fail_probe: None,
                probed_size: None,
            }
        }
    }

    impl Handler for FakeFs {
        fn on_notification(&self, _: &str, _: Value) {}

        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            assert_eq!(method, "invoke");
            let cmd = params.get("cmd").and_then(Value::as_str).unwrap_or("");
            let args = params.get("args").cloned().unwrap_or(Value::Null);
            match cmd {
                "fs_probe" => {
                    if let Some(err) = &self.fail_probe {
                        return Err((-32000, err.clone()));
                    }
                    let size = self.probed_size.unwrap_or(self.content.len() as u64);
                    Ok(json!({ "size": size, "binary": true, "tooLarge": false }))
                }
                "fs_read_range" => {
                    self.reads.fetch_add(1, Ordering::SeqCst);
                    let current = self.active_reads.fetch_add(1, Ordering::SeqCst) + 1;
                    self.max_concurrent_reads.fetch_max(current, Ordering::SeqCst);
                    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let delay = self.chunk_delay_ms + if offset == 0 { self.first_chunk_extra_delay_ms } else { 0 };
                    if delay > 0 {
                        std::thread::sleep(std::time::Duration::from_millis(delay));
                    }
                    self.active_reads.fetch_sub(1, Ordering::SeqCst);
                    let len = args.get("len").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let total = self.content.len();
                    let start = offset.min(total);
                    let end = (start + len.min(CHUNK_SIZE as usize)).min(total);
                    Ok(json!({
                        "offset": start as u64,
                        "data": STANDARD.encode(&self.content[start..end]),
                        "total": total as u64,
                    }))
                }
                other => Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("unexpected {other}"))),
            }
        }
    }

    fn connected_peers(handler: Arc<dyn Handler>) -> (Peer, Peer) {
        let (a, b) = tokio::io::duplex(256 * 1024);
        let (a_read, a_write) = tokio::io::split(a);
        let (b_read, b_write) = tokio::io::split(b);
        let client = Peer::connect(a_read, a_write, Arc::new(ide_jsonrpc::NoopHandler));
        let server = Peer::connect(b_read, b_write, handler);
        (client, server)
    }

    #[test]
    fn sanitize_handles_unix_windows_archive_and_invalid_names() {
        assert_eq!(sanitize_file_name("/srv/project/report.pdf"), "report.pdf");
        assert_eq!(sanitize_file_name(r"C:\Users\dev\docs\notes.md"), "notes.md");
        assert_eq!(sanitize_file_name("/libs/app.jar!/com/example/Main.class"), "Main.class");
        assert_eq!(sanitize_file_name(".."), "download");
        assert_eq!(sanitize_file_name("/"), "download");
        assert_eq!(sanitize_file_name("a\nb\0.txt"), "ab.txt");
        let long = format!("{}.txt", "a".repeat(250));
        let trimmed = sanitize_file_name(&long);
        assert!(trimmed.ends_with(".txt"));
        assert_eq!(trimmed.chars().count(), MAX_FILENAME_CHARS);
    }

    #[test]
    fn mime_type_maps_known_extensions_and_falls_back() {
        assert_eq!(mime_type_for_name("photo.PNG"), "image/png");
        assert_eq!(mime_type_for_name("doc.pdf"), "application/pdf");
        assert_eq!(mime_type_for_name("unknown.xyz"), "application/octet-stream");
    }

    #[test]
    fn save_to_directory_avoids_overwriting_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("tmp.bin");
        let downloads = dir.path().join("Downloads");
        std::fs::write(&src, b"first").unwrap();
        assert_eq!(save_to_directory(&src, &downloads, "report.pdf").unwrap(), "report.pdf");

        std::fs::write(&src, b"second").unwrap();
        assert_eq!(save_to_directory(&src, &downloads, "report.pdf").unwrap(), "report (1).pdf");

        std::fs::write(&src, b"third").unwrap();
        assert_eq!(save_to_directory(&src, &downloads, ".env").unwrap(), ".env");
        assert_eq!(save_to_directory(&src, &downloads, ".env").unwrap(), ".env (1)");

        assert_eq!(std::fs::read(downloads.join("report.pdf")).unwrap(), b"first");
        assert_eq!(std::fs::read(downloads.join("report (1).pdf")).unwrap(), b"second");
        assert_eq!(std::fs::read(downloads.join(".env")).unwrap(), b"third");
        assert_eq!(std::fs::read(downloads.join(".env (1)")).unwrap(), b"third");
    }

    #[tokio::test]
    async fn streams_multi_chunk_file_and_reports_progress() {
        let payload: Vec<u8> = (0..(CHUNK_SIZE as usize + 12345)).map(|i| (i % 251) as u8).collect();
        let fs = Arc::new(FakeFs::new(payload.clone()));
        let (client, _server) = connected_peers(fs.clone());
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.bin");
        let signal = CancelSignal::new();
        let mut updates = Vec::new();

        let written = stream_remote_file(&client, "phone:1", "/srv/app/big.bin", &dest, &signal, |p| updates.push(p))
            .await
            .unwrap();

        assert_eq!(written as usize, payload.len());
        assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert_eq!(
            updates,
            vec![
                PhoneDownloadProgress { done: 0, total: payload.len() as u64 },
                PhoneDownloadProgress { done: u64::from(CHUNK_SIZE), total: payload.len() as u64 },
                PhoneDownloadProgress { done: payload.len() as u64, total: payload.len() as u64 },
            ]
        );
    }

    #[tokio::test]
    async fn pipelines_concurrent_chunks_and_preserves_order() {
        let payload: Vec<u8> = (0..(CHUNK_SIZE as usize * 5 + 777)).map(|i| ((i * 31) % 251) as u8).collect();
        let fs =
            Arc::new(FakeFs { chunk_delay_ms: 25, first_chunk_extra_delay_ms: 60, ..FakeFs::new(payload.clone()) });
        let (client, _server) = connected_peers(fs.clone());
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("pipelined.bin");
        let signal = CancelSignal::new();

        let written =
            stream_remote_file(&client, "phone:1", "/srv/app/pipelined.bin", &dest, &signal, |_| {}).await.unwrap();

        assert_eq!(written as usize, payload.len());
        assert_eq!(fs.reads.load(Ordering::SeqCst), 6);
        assert!(fs.max_concurrent_reads.load(Ordering::SeqCst) > 1);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
    }

    #[tokio::test]
    async fn a_file_that_grows_is_cut_at_its_first_size_and_one_that_shrinks_fails() {
        let payload = vec![7u8; CHUNK_SIZE as usize + 10];
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("app.log");
        let signal = CancelSignal::new();
        for (probed, expected) in [(100, Ok(100)), (CHUNK_SIZE as usize * 3, Err("io"))] {
            let fs = Arc::new(FakeFs { probed_size: Some(probed as u64), ..FakeFs::new(payload.clone()) });
            let (client, _server) = connected_peers(fs);
            let result = stream_remote_file(&client, "phone:1", "/srv/app.log", &dest, &signal, |_| {}).await;
            assert_eq!(result.map_err(|e| e.kind), expected);
        }
    }

    #[tokio::test]
    async fn streams_empty_file_without_range_reads() {
        let fs = Arc::new(FakeFs::new(Vec::new()));
        let (client, _server) = connected_peers(fs.clone());
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("empty.txt");
        let signal = CancelSignal::new();

        let written =
            stream_remote_file(&client, "phone:1", "/srv/app/empty.txt", &dest, &signal, |_| {}).await.unwrap();
        assert_eq!(written, 0);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 0);
        assert_eq!(std::fs::read(&dest).unwrap(), b"");
    }

    #[tokio::test]
    async fn forwards_remote_ide_error_kinds() {
        let fs = Arc::new(FakeFs {
            fail_probe: Some(json!({ "kind": "invalidInput", "message": "/srv/app is a directory" }).to_string()),
            ..FakeFs::new(Vec::new())
        });
        let (client, _server) = connected_peers(fs);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dir.bin");
        let signal = CancelSignal::new();

        let err = stream_remote_file(&client, "phone:1", "/srv/app", &dest, &signal, |_| {}).await.unwrap_err();
        assert_eq!(err.kind, "invalidInput");
        assert_eq!(err.message, "/srv/app is a directory");
    }

    #[tokio::test]
    async fn cancelling_stops_download_and_cleans_up_temp_file() {
        let payload = vec![7u8; CHUNK_SIZE as usize * 2];
        let fs = Arc::new(FakeFs { chunk_delay_ms: 80, ..FakeFs::new(payload) });
        let (client, _server) = connected_peers(fs);
        let dir = tempfile::tempdir().unwrap();
        let temp_path = dir.path().join("cancel.tmp");
        let cancels = DownloadCancels::default();
        let signal = cancels.register(42);
        let cancel_handle = signal.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            cancel_handle.cancel();
        });

        let err = {
            let temp = TempFile(temp_path.clone());
            stream_remote_file(&client, "phone:1", "/srv/app/slow.bin", &temp.0, &signal, |_| {}).await.unwrap_err()
        };
        assert_eq!(err.kind, "cancelled");
        assert!(!temp_path.exists());
    }
}

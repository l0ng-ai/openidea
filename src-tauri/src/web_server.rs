//! The web IDE server the desktop app starts (Settings › Tools › Web Server): runs
//! `ide_host::web_server` in this process with a profile of its own.

use ide_core::settings::{WebServerSettings, WebServerStatus};
use ide_core::{IdeError, IdeResult};
use ide_host::web_server::{self, RunningWebServer, WebCredentials, WebServerConfig};
use parking_lot::Mutex;
use std::borrow::Cow;
use std::hash::{Hash, Hasher};
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

struct Running {
    server: RunningWebServer,
    /// The access token of this run, for the browser link Open in Browser uses.
    token: String,
}

#[derive(Clone, Default)]
pub struct DesktopWebServer {
    running: Arc<Mutex<Option<Running>>>,
    error: Arc<Mutex<Option<String>>>,
    /// Guards start against check-then-act races across the launch await.
    starting: Arc<AtomicBool>,
    /// A stop that arrived while `starting` was up; the start applies it before returning.
    stop_requested: Arc<AtomicBool>,
}

/// Delays the launch in tests so a stop can arrive while a start is observably in flight.
#[cfg(test)]
static TEST_SLOW_START: AtomicBool = AtomicBool::new(false);

impl DesktopWebServer {
    pub fn is_running(&self) -> bool {
        self.running.lock().is_some()
    }

    pub fn status(&self) -> WebServerStatus {
        let url = self.running.lock().as_ref().map(|r| browser_url(r.server.addr));
        WebServerStatus { running: url.is_some(), url, error: self.error.lock().clone() }
    }

    /// The running server's URL with its access token: opening it signs the browser in.
    pub fn access_url(&self) -> Option<String> {
        self.running.lock().as_ref().map(|r| format!("{}?token={}", browser_url(r.server.addr), r.token))
    }

    /// Starts the server from `settings` with its profile (config, data) under `profile`,
    /// serving the web UI in `web_dir`. Starting a running server returns its status.
    pub async fn start(
        &self,
        settings: &WebServerSettings,
        profile: &Path,
        web_dir: &Path,
    ) -> IdeResult<WebServerStatus> {
        if self.is_running() {
            return Ok(self.status());
        }
        if self.starting.swap(true, Ordering::SeqCst) {
            // Another start is under way: report what it ends with.
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while self.starting.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            return Ok(self.status());
        }
        let result = self.launch(settings, profile, web_dir).await;
        // A pending stop is applied before `starting` clears, so a Stop waiting on
        // that flag cannot return while the shutdown it requested is still running.
        let stopped = self.apply_pending_stop().await;
        self.starting.store(false, Ordering::SeqCst);
        if stopped { Ok(self.status()) } else { result }
    }

    /// Applies a stop requested while a start was in flight. Returns whether there was one.
    async fn apply_pending_stop(&self) -> bool {
        if !self.stop_requested.swap(false, Ordering::SeqCst) {
            return false;
        }
        let running = self.running.lock().take();
        if let Some(running) = running {
            running.server.shutdown().await;
            *self.error.lock() = None;
            tracing::info!("web server stopped (stop requested during start)");
        }
        true
    }

    async fn launch(&self, settings: &WebServerSettings, profile: &Path, web_dir: &Path) -> IdeResult<WebServerStatus> {
        #[cfg(test)]
        if TEST_SLOW_START.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let token = if settings.token.is_empty() { web_server::generate_token() } else { settings.token.clone() };
        let config = Self::config(settings, web_dir.to_owned(), token.clone());
        match web_server::start(config, profile.to_owned()).await {
            Ok(server) => {
                *self.error.lock() = None;
                tracing::info!("web server listening on http://{}", server.addr);
                *self.running.lock() = Some(Running { server, token });
                Ok(self.status())
            }
            Err(e) => {
                *self.error.lock() = Some(e.to_string());
                Err(e)
            }
        }
    }

    /// Records a start that failed before the launch (no web UI to serve).
    pub fn fail(&self, error: IdeError) -> IdeError {
        *self.error.lock() = Some(error.to_string());
        error
    }

    /// Stops the server; stopping when not running is fine. A stop that arrives while a
    /// start is in flight is applied by that start before it returns; the wait is bounded.
    pub async fn stop(&self) -> IdeResult<()> {
        if self.starting.load(Ordering::SeqCst) {
            self.stop_requested.store(true, Ordering::SeqCst);
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while self.starting.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if self.starting.load(Ordering::SeqCst) {
                // The start still applies the stop when it finishes.
                return Err(IdeError::internal("the web server is still starting; it stops as soon as it has started"));
            }
        }
        self.stop_requested.store(false, Ordering::SeqCst);
        // Bind first: an `if let` scrutinee temporary would hold the guard across the await.
        let running = self.running.lock().take();
        if let Some(running) = running {
            running.server.shutdown().await;
            tracing::info!("web server stopped");
        }
        *self.error.lock() = None;
        Ok(())
    }

    /// Synchronous, bounded stop for the quit path: a stuck shutdown never blocks exit.
    pub fn stop_within(&self, runtime: &tokio::runtime::Handle, timeout: Duration) {
        self.stop_requested.store(self.starting.load(Ordering::SeqCst), Ordering::SeqCst);
        if let Some(running) = self.running.lock().take()
            && runtime.block_on(async { tokio::time::timeout(timeout, running.server.shutdown()).await }).is_err()
        {
            tracing::warn!("web server did not stop within {}s", timeout.as_secs());
        }
    }

    fn config(settings: &WebServerSettings, web_dir: PathBuf, token: String) -> WebServerConfig {
        WebServerConfig {
            host: settings.host_or_default().to_owned(),
            port: settings.port_or_default(),
            base_path: None,
            web_dir,
            project: None,
            trust_project: false,
            auth_token: Some(token),
            credentials: settings.credentials().map(|(username, password)| WebCredentials { username, password }),
            allowed_hosts: Vec::new(),
        }
    }
}

/// The URL a browser on this machine opens: unspecified interfaces (`0.0.0.0`) are reached
/// via `localhost`; IPv6 literals need brackets.
fn browser_url(addr: std::net::SocketAddr) -> String {
    let ip = addr.ip();
    let host = if ip.is_unspecified() {
        "localhost".to_owned()
    } else if ip.is_ipv6() {
        format!("[{ip}]")
    } else {
        ip.to_string()
    };
    format!("http://{host}:{}/", addr.port())
}

/// Where the server serves the web UI from: `OPENIDEA_WEB_DIR`, else the frontend embedded
/// in this app unpacked to `<profile>/web`, else (dev builds, which embed none) the
/// worktree's `dist/` from `pnpm build`.
pub fn web_dir<'a>(
    profile: &Path,
    embedded: impl Iterator<Item = (Cow<'a, str>, Cow<'a, [u8]>)>,
) -> IdeResult<PathBuf> {
    if let Some(dir) = std::env::var_os("OPENIDEA_WEB_DIR").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    let assets: Vec<_> = embedded.collect();
    if assets.iter().any(|(path, _)| path.trim_start_matches('/') == "index.html") {
        let dest = profile.join("web");
        unpack(&assets, &dest)?;
        return Ok(dest);
    }
    if let Some(dist) = dev_dist_dir()
        && dist.join("index.html").is_file()
    {
        return Ok(dist);
    }
    Err(IdeError::invalid("this build has no web UI to serve (run `pnpm build` or set OPENIDEA_WEB_DIR)"))
}

/// Writes the embedded assets under `dest`, unless the last unpack wrote these same bytes.
/// Embedded assets are Brotli-compressed when Tauri's `compression` feature is on.
fn unpack(assets: &[(Cow<'_, str>, Cow<'_, [u8]>)], dest: &Path) -> IdeResult<()> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for (path, bytes) in assets {
        path.hash(&mut hasher);
        bytes.hash(&mut hasher);
    }
    let stamp = format!("{:016x}", hasher.finish());
    let stamp_file = dest.join(".openidea-assets");
    if std::fs::read_to_string(&stamp_file).is_ok_and(|s| s == stamp) && dest.join("index.html").is_file() {
        return Ok(());
    }
    let io = |e: std::io::Error| IdeError::internal(format!("cannot unpack the web UI to {}: {e}", dest.display()));
    let staging = dest.with_extension("unpacking");
    let _ = std::fs::remove_dir_all(&staging);
    for (path, bytes) in assets {
        let rel = Path::new(path.trim_start_matches('/'));
        if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
            continue;
        }
        let target = staging.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        std::fs::write(&target, decompress(bytes)).map_err(io)?;
    }
    std::fs::write(staging.join(".openidea-assets"), &stamp).map_err(io)?;
    let _ = std::fs::remove_dir_all(dest);
    std::fs::rename(&staging, dest).map_err(io)
}

fn decompress(bytes: &[u8]) -> Cow<'_, [u8]> {
    let mut out = Vec::new();
    match brotli_decompressor::Decompressor::new(bytes, 4096).read_to_end(&mut out) {
        Ok(_) => Cow::Owned(out),
        Err(_) => Cow::Borrowed(bytes),
    }
}

/// The worktree checkout's `dist/` (dev builds; see `build.rs`).
#[cfg(debug_assertions)]
fn dev_dist_dir() -> Option<PathBuf> {
    Some(PathBuf::from(env!("OPENIDEA_WORKTREE_ROOT")).join("dist"))
}

#[cfg(not(debug_assertions))]
fn dev_dist_dir() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn web_ui(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html><html><head></head><body>openidea</body></html>")
            .unwrap();
    }

    fn settings() -> WebServerSettings {
        WebServerSettings { port: Some(0), ..WebServerSettings::default() }
    }

    async fn http(addr: std::net::SocketAddr, req: String) -> (u16, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8(buf).unwrap();
        (text.split_whitespace().nth(1).unwrap().parse().unwrap(), text)
    }

    #[test]
    fn config_follows_the_settings() {
        let config = DesktopWebServer::config(&WebServerSettings::default(), PathBuf::from("dist"), "t".into());
        assert_eq!((config.host.as_str(), config.port), ("127.0.0.1", 8080));
        assert_eq!(config.auth_token.as_deref(), Some("t"));
        assert_eq!(config.credentials, None, "no password, no password sign-in");
        assert!(!config.trust_project);

        let s = WebServerSettings {
            username: "alice".into(),
            password: "secret".into(),
            port: Some(9999),
            host: Some("0.0.0.0".into()),
            ..WebServerSettings::default()
        };
        let config = DesktopWebServer::config(&s, PathBuf::from("web"), "t".into());
        assert_eq!((config.host.as_str(), config.port), ("0.0.0.0", 9999));
        assert_eq!(config.credentials, Some(WebCredentials { username: "alice".into(), password: "secret".into() }));
    }

    #[test]
    fn browser_url_reaches_unspecified_and_ipv6_hosts() {
        assert_eq!(browser_url("0.0.0.0:8787".parse().unwrap()), "http://localhost:8787/");
        assert_eq!(browser_url("127.0.0.1:1".parse().unwrap()), "http://127.0.0.1:1/");
        assert_eq!(browser_url("[::1]:2".parse().unwrap()), "http://[::1]:2/");
    }

    #[test]
    fn unpacks_compressed_and_plain_assets_once() {
        let tmp = tempfile::tempdir().unwrap();
        let mut compressed = Vec::new();
        {
            let mut w = brotli::CompressorWriter::new(&mut compressed, 4096, 9, 22);
            w.write_all(b"<html>app</html>").unwrap();
        }
        let assets: Vec<(Cow<str>, Cow<[u8]>)> = vec![
            ("/index.html".into(), compressed.into()),
            ("/assets/a.js".into(), Cow::Borrowed(b"plain" as &[u8])),
            ("/../escape.txt".into(), Cow::Borrowed(b"x" as &[u8])),
        ];
        let dir = web_dir(tmp.path(), assets.clone().into_iter()).unwrap();
        assert_eq!(dir, tmp.path().join("web"));
        assert_eq!(std::fs::read_to_string(dir.join("index.html")).unwrap(), "<html>app</html>");
        assert_eq!(std::fs::read_to_string(dir.join("assets/a.js")).unwrap(), "plain");
        assert!(!tmp.path().join("escape.txt").exists());

        // Same assets: left as they are. Changed assets: replaced, stale files gone.
        std::fs::write(dir.join("marker"), "").unwrap();
        web_dir(tmp.path(), assets.into_iter()).unwrap();
        assert!(dir.join("marker").exists());
        let changed: Vec<(Cow<str>, Cow<[u8]>)> =
            vec![("/index.html".into(), Cow::Borrowed(b"<html>2</html>" as &[u8]))];
        web_dir(tmp.path(), changed.into_iter()).unwrap();
        assert!(!dir.join("marker").exists());
        assert_eq!(std::fs::read_to_string(dir.join("index.html")).unwrap(), "<html>2</html>");
    }

    #[tokio::test]
    async fn serves_with_a_per_run_token_and_password_sign_in() {
        let tmp = tempfile::tempdir().unwrap();
        let web = tmp.path().join("dist");
        web_ui(&web);
        let server = DesktopWebServer::default();
        let s = WebServerSettings { password: "secret".into(), ..settings() };
        let status = server.start(&s, &tmp.path().join("profile"), &web).await.unwrap();
        assert!(status.running);
        let addr = server.running.lock().as_ref().unwrap().server.addr;
        // The profile is the server's own, not the desktop app's.
        assert!(tmp.path().join("profile/config").is_dir());

        let (code, _) = http(addr, format!("GET / HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")).await;
        assert_eq!(code, 401);
        // Open in Browser's link carries the token: it signs the browser in.
        let access = server.access_url().unwrap();
        let query = access.split_once('?').unwrap().1;
        let (code, head) =
            http(addr, format!("GET /?{query} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")).await;
        assert_eq!(code, 302, "{head}");
        // The password signs in too.
        let body = r#"{"username":"user","password":"secret"}"#;
        let (code, _) = http(
            addr,
            format!(
                "POST /api/auth HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ),
        )
        .await;
        assert_eq!(code, 200);

        // A second start leaves the running server alone; a new start gets a new token.
        assert_eq!(server.start(&s, &tmp.path().join("profile"), &web).await.unwrap(), status);
        server.stop().await.unwrap();
        assert_eq!(server.status(), WebServerStatus::default());
        assert_eq!(server.access_url(), None);
        server.start(&s, &tmp.path().join("profile"), &web).await.unwrap();
        assert_ne!(server.access_url().unwrap(), access);
        server.stop().await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_start_shows_its_error_until_the_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        let server = DesktopWebServer::default();
        let missing = tmp.path().join("no-dist");
        assert!(server.start(&settings(), tmp.path(), &missing).await.is_err());
        let status = server.status();
        assert!(!status.running && status.error.is_some());
        web_ui(&missing);
        server.start(&settings(), tmp.path(), &missing).await.unwrap();
        assert_eq!(server.status().error, None);
        server.stop().await.unwrap();
    }

    #[tokio::test]
    async fn concurrent_starts_share_one_listener() {
        let tmp = tempfile::tempdir().unwrap();
        let web = tmp.path().join("dist");
        web_ui(&web);
        let server = DesktopWebServer::default();
        let s = settings();
        let (a, b) = tokio::join!(server.start(&s, tmp.path(), &web), server.start(&s, tmp.path(), &web));
        let (a, b) = (a.unwrap(), b.unwrap());
        assert!(a.running);
        assert_eq!(a, b);
        server.stop().await.unwrap();
    }

    #[tokio::test]
    async fn stop_during_start_stops_the_server() {
        let tmp = tempfile::tempdir().unwrap();
        let web = tmp.path().join("dist");
        web_ui(&web);
        let server = DesktopWebServer::default();
        TEST_SLOW_START.store(true, Ordering::SeqCst);
        let starter = tokio::spawn({
            let server = server.clone();
            let (profile, web) = (tmp.path().to_owned(), web.clone());
            async move { server.start(&settings(), &profile, &web).await }
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !server.starting.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(server.starting.load(Ordering::SeqCst), "start must still be in flight");
        server.stop().await.unwrap();
        TEST_SLOW_START.store(false, Ordering::SeqCst);

        let status = starter.await.unwrap().unwrap();
        assert!(!status.running, "a stop during start must not leave the server running");
        assert!(!server.is_running());
        assert!(!server.stop_requested.load(Ordering::SeqCst));
    }

    #[test]
    fn stop_within_stops_a_running_server_synchronously() {
        let tmp = tempfile::tempdir().unwrap();
        let web = tmp.path().join("dist");
        web_ui(&web);
        // Multi-thread, like the quit path's runtime: workers keep polling while
        // `block_on` drives only the shutdown future.
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let server = DesktopWebServer::default();
        assert!(runtime.block_on(server.start(&settings(), tmp.path(), &web)).unwrap().running);
        server.stop_within(runtime.handle(), Duration::from_secs(3));
        assert!(!server.is_running());
        server.stop_within(runtime.handle(), Duration::from_secs(3));
    }
}

//! Embedded web IDE server: starts/stops `ide_host::web_server` in this process.

use ide_core::settings::{WebServerSettings, WebServerStatus};
use ide_core::{IdeError, IdeResult};
use ide_host::web_server::{self, RunningWebServer, WebCredentials, WebServerConfig};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

#[derive(Clone, Default)]
pub struct DesktopWebServer {
    running: Arc<Mutex<Option<RunningWebServer>>>,
    error: Arc<Mutex<Option<String>>>,
    /// Guards start against check-then-act races across the launch await.
    starting: Arc<AtomicBool>,
    /// A stop that arrived while `starting` was up; `start_at` applies it before returning.
    stop_requested: Arc<AtomicBool>,
}

/// Delays `launch` in tests so a stop can arrive while a start is observably in flight.
#[cfg(test)]
static TEST_SLOW_START: AtomicBool = AtomicBool::new(false);

impl DesktopWebServer {
    pub fn is_running(&self) -> bool {
        self.running.lock().is_some()
    }

    pub fn status(&self) -> WebServerStatus {
        let running = self.running.lock();
        let addr = running.as_ref().map(|r| r.addr);
        let host = addr.map(|a| display_host(a.ip()).to_owned());
        WebServerStatus {
            running: addr.is_some(),
            port: addr.map(|a| a.port()),
            url: addr.map(|a| format!("http://{}:{}/", display_host(a.ip()), a.port())),
            host,
            error: self.error.lock().clone(),
        }
    }

    /// Starts the embedded server from `settings`. Idempotent: starting an already running
    /// server returns its current status without touching it. `resources` is the app's
    /// resource directory, when the frontend is bundled next to the binary.
    pub async fn start(
        &self,
        settings: &WebServerSettings,
        base: &Path,
        resources: Option<&Path>,
    ) -> IdeResult<WebServerStatus> {
        self.start_at(settings, base, &desktop_web_dir(resources)).await
    }

    /// [`Self::start`] with the identifier-scoped config and data directories the desktop
    /// app uses, so the embedded server never falls back to a shared OS-level profile.
    pub async fn start_with_dirs(
        &self,
        settings: &WebServerSettings,
        base: &Path,
        config_dir: &Path,
        data_dir: &Path,
        resources: Option<&Path>,
    ) -> IdeResult<WebServerStatus> {
        self.start_at_with_dirs(settings, base, config_dir, data_dir, &desktop_web_dir(resources)).await
    }

    /// [`Self::start`] with an explicit web assets directory.
    pub async fn start_at(
        &self,
        settings: &WebServerSettings,
        base: &Path,
        web_dir: &Path,
    ) -> IdeResult<WebServerStatus> {
        self.start_at_with_dirs(settings, base, &base.join("config"), &base.join("data"), web_dir).await
    }

    /// [`Self::start_at`] with explicit config/data directories.
    async fn start_at_with_dirs(
        &self,
        settings: &WebServerSettings,
        base: &Path,
        config_dir: &Path,
        data_dir: &Path,
        web_dir: &Path,
    ) -> IdeResult<WebServerStatus> {
        if self.is_running() || self.starting.swap(true, Ordering::SeqCst) {
            return Ok(self.status());
        }
        let result = self.launch(settings, base, config_dir, data_dir, web_dir).await;
        // A pending stop is applied before `starting` clears, so a Stop waiting on
        // that flag cannot return while the shutdown it requested is still running.
        if self.apply_pending_stop().await {
            self.starting.store(false, Ordering::SeqCst);
            return Ok(self.status());
        }
        self.starting.store(false, Ordering::SeqCst);
        result
    }

    /// Applies a stop requested while a start was in flight, so it cannot be lost.
    /// Returns whether a stop had been requested.
    async fn apply_pending_stop(&self) -> bool {
        if !self.stop_requested.swap(false, Ordering::SeqCst) {
            return false;
        }
        let server = self.running.lock().take();
        if let Some(server) = server {
            server.shutdown().await;
            *self.error.lock() = None;
            tracing::info!("embedded web server stopped (stop requested during start)");
        }
        true
    }

    /// The launch itself; the caller clears `starting` on every exit path.
    async fn launch(
        &self,
        settings: &WebServerSettings,
        base: &Path,
        config_dir: &Path,
        data_dir: &Path,
        web_dir: &Path,
    ) -> IdeResult<WebServerStatus> {
        #[cfg(test)]
        if TEST_SLOW_START.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if !web_dir.join("index.html").is_file() {
            let message = format!(
                "built web UI assets not found at {} (build the frontend with `pnpm build` or set OPENIDEA_WEB_DIR)",
                web_dir.display()
            );
            *self.error.lock() = Some(message.clone());
            return Err(IdeError::invalid(message));
        }
        let config = Self::config(settings, web_dir.to_owned());
        match web_server::start(config, base.to_owned(), Some(config_dir.to_owned()), Some(data_dir.to_owned())).await {
            Ok(server) => {
                *self.error.lock() = None;
                tracing::info!("embedded web server listening on http://{}", server.addr);
                *self.running.lock() = Some(server);
                Ok(self.status())
            }
            Err(e) => {
                *self.error.lock() = Some(e.to_string());
                Err(e)
            }
        }
    }

    /// Stops the embedded server. Idempotent: stopping when not running is fine. A stop
    /// that arrives while a start is in flight is recorded and applied by the start before
    /// it returns; the wait is bounded so this always returns, and it fails when the
    /// stop could not be confirmed within the bounds (the start is still in flight).
    pub async fn stop(&self) -> IdeResult<()> {
        if self.starting.load(Ordering::SeqCst) {
            self.stop_requested.store(true, Ordering::SeqCst);
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while self.starting.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            // Start finished (or is about to apply the stop itself): the flag must not leak
            // into a future start. A timed-out wait leaves it set for `start_at` to apply.
            if !self.starting.load(Ordering::SeqCst) {
                self.stop_requested.store(false, Ordering::SeqCst);
            } else {
                // `start_at` is still applying the pending stop: wait again (bounded) so
                // this Stop returns only once the shutdown has completed.
                let apply_deadline = std::time::Instant::now() + Duration::from_secs(10);
                while self.starting.load(Ordering::SeqCst) && std::time::Instant::now() < apply_deadline {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                if self.starting.load(Ordering::SeqCst) {
                    // The launch never finished: the requested stop stays pending so
                    // `start_at` still applies it; this Stop cannot confirm the server stopped.
                    return Err(IdeError::internal(
                        "web server start still in flight; stop stays pending and will be applied when it finishes",
                    ));
                }
                self.stop_requested.store(false, Ordering::SeqCst);
            }
        } else {
            self.stop_requested.store(false, Ordering::SeqCst);
        }
        // Bind first: an `if let` scrutinee temporary would hold the guard across the await.
        let server = self.running.lock().take();
        if let Some(server) = server {
            server.shutdown().await;
            *self.error.lock() = None;
            tracing::info!("embedded web server stopped");
        }
        Ok(())
    }

    /// Synchronous stop for the quit path: the process is exiting, so shutdown is bounded
    /// and a timeout is logged and survived rather than blocking exit.
    pub fn stop_within(&self, runtime: &tokio::runtime::Handle, timeout: Duration) {
        if self.starting.load(Ordering::SeqCst) {
            self.stop_requested.store(true, Ordering::SeqCst);
            let deadline = std::time::Instant::now() + Duration::from_secs(1);
            while self.starting.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            if !self.starting.load(Ordering::SeqCst) {
                self.stop_requested.store(false, Ordering::SeqCst);
            }
        } else {
            self.stop_requested.store(false, Ordering::SeqCst);
        }
        if let Some(server) = self.running.lock().take() {
            // Bounded: quit must not hang on a stuck shutdown; the runtime drops with the process.
            if runtime.block_on(async { tokio::time::timeout(timeout, server.shutdown()).await }).is_err() {
                tracing::warn!("embedded web server did not stop within {}s", timeout.as_secs());
            }
        }
    }

    /// The config for the embedded server: sign-in credentials from settings, plus a
    /// token. Both paths (sign-in form and `?token=`/Bearer) authenticate against the
    /// token; a per-run random token is generated when none is configured. `OPENIDEA_HOST` /
    /// `OPENIDEA_PORT` override the settings, matching the standalone server's chain.
    fn config(settings: &WebServerSettings, web_dir: PathBuf) -> WebServerConfig {
        if let Ok(raw) = std::env::var("OPENIDEA_PORT")
            && !raw.trim().is_empty()
            && raw.trim().parse::<u16>().is_err()
        {
            tracing::warn!("invalid OPENIDEA_PORT value {raw:?}; using the configured port");
        }
        WebServerConfig {
            host: settings.host_effective(),
            port: settings.port_effective(),
            base_path: None,
            web_dir,
            project: None,
            trust_project: false,
            auth_token: Some(if settings.token.is_empty() {
                web_server::generate_token()
            } else {
                settings.token.clone()
            }),
            credentials: WebCredentials {
                username: settings.username_or_default().into(),
                password: settings.password_or_default().into(),
            },
        }
    }
}

/// The host a browser should open: unspecified interfaces (`0.0.0.0`) are reached via
/// `localhost`, like `web_server::run` displays them; IPv6 literals need brackets
/// to form a valid URL authority.
fn display_host(ip: std::net::IpAddr) -> String {
    if ip.is_unspecified() {
        "localhost".into()
    } else if ip.is_ipv6() {
        format!("[{ip}]")
    } else {
        ip.to_string()
    }
}

/// Where the embedded web server serves its web UI from: the `OPENIDEA_WEB_DIR` override,
/// the frontend bundled into the app resources (`web/`), the worktree checkout's `dist/`
/// (dev builds), then [`web_server::default_web_dir`]'s exe-relative discovery.
pub(crate) fn desktop_web_dir(resources: Option<&Path>) -> PathBuf {
    let bundled = resources.map(|dir| dir.join("web"));
    pick_web_dir(std::env::var_os("OPENIDEA_WEB_DIR").map(PathBuf::from), bundled.as_deref(), dev_dist_dir().as_deref())
}

/// [`desktop_web_dir`]'s candidate order as a pure function, so every branch is testable.
fn pick_web_dir(env: Option<PathBuf>, bundled: Option<&Path>, dev: Option<&Path>) -> PathBuf {
    if let Some(dir) = env {
        return dir;
    }
    if let Some(dir) = bundled
        && dir.join("index.html").is_file()
    {
        return dir.to_owned();
    }
    if let Some(dir) = dev
        && dir.join("index.html").is_file()
    {
        return dir.to_owned();
    }
    web_server::default_web_dir()
}

/// The worktree checkout's `dist/`, compiled in at build time (see `build.rs`): dev
/// identity is tied to the worktree, never the launch cwd. Release builds have no
/// meaningful value, so they skip this candidate.
#[cfg(debug_assertions)]
fn dev_dist_dir() -> Option<PathBuf> {
    let dist = PathBuf::from(env!("OPENIDEA_WORKTREE_ROOT")).join("dist");
    dist.is_dir().then_some(dist)
}

#[cfg(not(debug_assertions))]
fn dev_dist_dir() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::WebServerSettings;
    use std::net::IpAddr;

    fn settings() -> WebServerSettings {
        WebServerSettings::default()
    }

    #[test]
    fn config_uses_defaults_when_settings_are_empty() {
        // env is process-global: only one env-touching test runs at a time
        unsafe {
            std::env::remove_var("OPENIDEA_HOST");
            std::env::remove_var("OPENIDEA_PORT");
        }
        let config = DesktopWebServer::config(&settings(), PathBuf::from("dist"));
        assert_eq!(config.host, "127.0.0.1");
        assert_eq!(config.port, 8787);
        assert!(config.auth_token.is_some());
        assert_eq!(config.credentials.username, "user");
        assert_eq!(config.credentials.password, "user");
        assert_eq!(config.project, None);
        assert!(!config.trust_project);
        assert_eq!(config.web_dir, PathBuf::from("dist"));
    }

    #[test]
    fn config_honors_custom_settings() {
        unsafe {
            std::env::remove_var("OPENIDEA_HOST");
            std::env::remove_var("OPENIDEA_PORT");
        }
        let mut s = settings();
        s.username = "alice".into();
        s.password = "secret".into();
        s.token = "tok-1".into();
        s.port = Some(9999);
        s.host = Some("0.0.0.0".into());
        let config = DesktopWebServer::config(&s, PathBuf::from("web"));
        assert_eq!(config.host, "0.0.0.0");
        assert_eq!(config.port, 9999);
        assert_eq!(config.auth_token.as_deref(), Some("tok-1"));
        assert_eq!(config.credentials.username, "alice");
        assert_eq!(config.credentials.password, "secret");
    }

    #[test]
    fn pick_web_dir_env_overrides_everything() {
        let bundled = tempfile::tempdir().unwrap();
        std::fs::write(bundled.path().join("index.html"), "x").unwrap();
        let dir = pick_web_dir(Some(PathBuf::from("/env/web")), Some(bundled.path()), Some(bundled.path()));
        assert_eq!(dir, PathBuf::from("/env/web"));
    }

    #[test]
    fn pick_web_dir_prefers_built_bundled_dir() {
        let bundled = tempfile::tempdir().unwrap();
        std::fs::write(bundled.path().join("index.html"), "x").unwrap();
        let dev = tempfile::tempdir().unwrap();
        std::fs::write(dev.path().join("index.html"), "x").unwrap();
        let dir = pick_web_dir(None, Some(bundled.path()), Some(dev.path()));
        assert_eq!(dir, bundled.path());
    }

    #[test]
    fn pick_web_dir_skips_bundled_dir_without_index_html() {
        let bundled = tempfile::tempdir().unwrap();
        let dev = tempfile::tempdir().unwrap();
        std::fs::write(dev.path().join("index.html"), "x").unwrap();
        let dir = pick_web_dir(None, Some(bundled.path()), Some(dev.path()));
        assert_eq!(dir, dev.path());
    }

    #[test]
    fn pick_web_dir_falls_back_to_default_when_no_candidate_matches() {
        let bundled = tempfile::tempdir().unwrap();
        let dev = tempfile::tempdir().unwrap();
        // No candidate carries index.html and the env is unset: default_web_dir's
        // own discovery runs, which in a test binary resolves to bare `dist`.
        unsafe { std::env::remove_var("OPENIDEA_WEB_DIR") };
        let dir = pick_web_dir(None, Some(bundled.path()), Some(dev.path()));
        assert_eq!(dir, PathBuf::from("dist"));
    }

    #[test]
    fn display_host_maps_unspecified_to_localhost() {
        assert_eq!(display_host(IpAddr::from([0, 0, 0, 0])), "localhost");
        assert_eq!(display_host(IpAddr::from([127, 0, 0, 1])), "127.0.0.1");
        assert_eq!(display_host(IpAddr::from([0, 0, 0, 0, 0, 0, 0, 1])), "[::1]");
    }

    #[tokio::test]
    async fn stop_when_not_running_is_ok() {
        let server = DesktopWebServer::default();
        server.stop().await.unwrap();
        assert!(!server.is_running());
        assert_eq!(server.status(), WebServerStatus::default());
    }

    #[tokio::test]
    async fn stop_during_start_stops_the_server() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("home");
        let web_dir = tmp.path().join("dist");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body></body></html>").unwrap();
        let server = DesktopWebServer::default();
        let mut s = settings();
        s.port = Some(0);

        TEST_SLOW_START.store(true, Ordering::SeqCst);
        let starter = tokio::spawn({
            let server = server.clone();
            let s = s.clone();
            let base = base.clone();
            let web_dir = web_dir.to_owned();
            async move { server.start_at(&s, &base, &web_dir).await }
        });
        // The slow launch keeps `starting` up long enough for the stop to land inside it.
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
        assert!(server.running.lock().is_none());
        assert!(!server.stop_requested.load(Ordering::SeqCst));
    }

    #[test]
    fn config_honors_env_host_and_port() {
        // env is process-global: only one env-touching test runs at a time
        unsafe {
            std::env::set_var("OPENIDEA_HOST", "0.0.0.1");
            std::env::set_var("OPENIDEA_PORT", "9998");
        }
        let config = DesktopWebServer::config(&settings(), PathBuf::from("dist"));
        unsafe {
            std::env::remove_var("OPENIDEA_HOST");
            std::env::remove_var("OPENIDEA_PORT");
        }
        assert_eq!(config.host, "0.0.0.1");
        assert_eq!(config.port, 9998);
    }

    #[tokio::test]
    async fn embedded_path_with_empty_settings_token_requires_auth() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("home");
        let web_dir = tmp.path().join("dist");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body></body></html>").unwrap();

        let mut s = settings();
        s.token = String::new();
        s.username = "alice".into();
        s.password = "secret".into();
        s.port = Some(0);
        let config = DesktopWebServer::config(&s, web_dir.clone());
        // Task 1: an empty settings token still yields a generated per-run token.
        assert!(config.auth_token.is_some());
        assert_ne!(config.auth_token.as_deref(), Some(""));

        let server = web_server::start(config, base, None, None).await.unwrap();

        let http = |req: String| {
            let addr = server.addr;
            async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
                stream.write_all(req.as_bytes()).await.unwrap();
                let mut buf = Vec::new();
                stream.read_to_end(&mut buf).await.unwrap();
                let text = String::from_utf8(buf).unwrap();
                let (head, body) = text.split_once("\r\n\r\n").unwrap();
                let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
                (status, head.to_owned(), body.to_owned())
            }
        };

        // 1. Unauthenticated entry gets the sign-in page, not the asset.
        let (status, _, body) =
            http(format!("GET / HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", server.addr)).await;
        assert_eq!(status, 401);
        assert!(body.contains("Sign In"));

        let post = |body: String| {
            let addr = server.addr;
            async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let req = format!(
                    "POST /api/auth HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
                stream.write_all(req.as_bytes()).await.unwrap();
                let mut buf = Vec::new();
                stream.read_to_end(&mut buf).await.unwrap();
                let text = String::from_utf8(buf).unwrap();
                let (head, resp_body) = text.split_once("\r\n\r\n").unwrap();
                let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
                (status, head.to_owned(), resp_body.to_owned())
            }
        };

        // 2. Wrong password is rejected.
        let (status, _, _) = post(r#"{"username":"alice","password":"nope"}"#.into()).await;
        assert_eq!(status, 401);

        // 3. Correct credentials issue the session cookie.
        let (status, head, _) = post(r#"{"username":"alice","password":"secret"}"#.into()).await;
        assert_eq!(status, 200, "head={head}");
        let cookie = head
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("set-cookie:"))
            .and_then(|l| l.split_once(':'))
            .map(|(_, v)| v.trim().to_owned())
            .expect("session cookie on sign-in");
        let token = cookie.split(';').next().unwrap().trim_start_matches("openidea_token=").to_owned();
        assert!(!token.is_empty());

        // 4. The cookie authorizes the entry page.
        let (status, _, body) = http(format!(
            "GET / HTTP/1.1\r\nHost: {}\r\nCookie: openidea_token={}\r\nConnection: close\r\n\r\n",
            server.addr, token
        ))
        .await;
        assert_eq!(status, 200);
        assert!(body.contains("openidea-web"));

        server.shutdown().await;
    }

    #[tokio::test]
    async fn start_twice_is_idempotent_and_start_errors_set_status() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("home");
        let web_dir = tmp.path().join("dist");
        let server = DesktopWebServer::default();

        // No dist with index.html: start fails and the error is surfaced in status.
        std::fs::create_dir_all(&web_dir).unwrap();
        let err = server.start_at(&settings(), &base, &web_dir).await.unwrap_err();
        assert!(server.status().error.is_some());
        assert!(!server.status().running);
        assert!(!err.to_string().is_empty());

        // A minimal dist makes it start; a second start returns the same status.
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body></body></html>").unwrap();
        let mut s = settings();
        s.port = Some(0); // ephemeral port so parallel tests never collide
        let status = server.start_at(&s, &base, &web_dir).await.unwrap();
        assert!(status.running);
        assert_eq!(server.start_at(&s, &base, &web_dir).await.unwrap(), status);

        server.stop().await.unwrap();
        assert!(!server.status().running);
    }

    #[tokio::test]
    async fn concurrent_starts_share_one_listener() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("home");
        let web_dir = tmp.path().join("dist");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body></body></html>").unwrap();
        let server = DesktopWebServer::default();
        let mut s = settings();
        s.port = Some(0);

        // Two starts racing on one shared server: both return the same status, one listener.
        let (a, b) = tokio::join!(server.start_at(&s, &base, &web_dir), server.start_at(&s, &base, &web_dir),);
        let (a, b) = (a.unwrap(), b.unwrap());
        assert!(a.running);
        assert_eq!(a, b);

        server.stop().await.unwrap();
    }

    #[test]
    fn stop_within_stops_a_running_server_synchronously() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("home");
        let web_dir = tmp.path().join("dist");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body></body></html>").unwrap();
        // Multi-thread: like the quit path's runtime, workers must keep polling while
        // `Handle::block_on` drives only the shutdown future (a current-thread runtime
        // would park forever waiting for the serve task to observe the signal).
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let server = DesktopWebServer::default();
        let mut s = settings();
        s.port = Some(0);

        let status = runtime.block_on(async { server.start_at(&s, &base, &web_dir).await }).unwrap();
        assert!(status.running);

        // The quit path: bounded, synchronous, idempotent when nothing runs.
        server.stop_within(runtime.handle(), std::time::Duration::from_secs(3));
        assert!(!server.is_running());
        server.stop_within(runtime.handle(), std::time::Duration::from_secs(3));
    }
}

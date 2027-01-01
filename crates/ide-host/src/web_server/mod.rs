//! HTTP + WebSocket web server for running OpenIDEA in a browser on a configurable host and port.
//!
//! Serves the built frontend assets alongside a WebSocket RPC endpoint (`api/ws`) backed by the
//! same [`Host`] and [`Dispatcher`] used by remote development. Designed to work directly and
//! behind reverse proxies regardless of whether the proxy strips or preserves its URL prefix.

pub mod commands;

use crate::coalesce::{Room, WindowSinks};
use crate::plugins::remote::{RemotePluginLanguages, SYNC_COMMAND};
use crate::rpc::{self, ChannelSignal, Dispatcher, ServerInfo};
use crate::{Host, HostConfig};
use bytes::Bytes;
use commands::WebShellState;
use flate2::Compression;
use flate2::write::GzEncoder;
use futures::{Sink, SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{self, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use ide_core::{CancellationToken, EventSink, IdeError, IdeEvent, IdeResult, RequestId, SharedSink};
use ide_language::LanguageRegistry;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;

/// Keepalive ping interval so reverse proxies do not drop idle WebSocket sessions.
const WS_PING_INTERVAL: Duration = Duration::from_secs(25);
/// Same outbound budget as the daemon transport: 64 KiB slots, one maximum frame in total.
/// A full queue disconnects the client. Events are not dropped one by one.
const WS_SLOT_BYTES: usize = 64 * 1024;
const WS_WRITE_SLOTS: usize = ide_jsonrpc::framing::MAX_MESSAGE_LEN / WS_SLOT_BYTES;
/// Disconnect when a write, flush, or shutdown accepts no bytes for this long.
/// A large frame that keeps making progress is not cut off.
const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Minimum uncompressed asset size (bytes) before applying gzip compression.
const GZIP_MIN_BYTES: usize = 1024;
const AUTH_COOKIE_NAME: &str = "openidea_token";
const WEB_META_TAG: &str = r#"<meta name="openidea-web" content="1">"#;

/// Runtime configuration for `openidea-server --web`.
#[derive(Debug, Clone)]
pub struct WebServerConfig {
    /// Interface address to bind (e.g. `127.0.0.1` or `0.0.0.0`).
    pub host: String,
    /// TCP port to listen on (0 lets the OS assign an ephemeral port).
    pub port: u16,
    /// Optional URL prefix when deployed behind a reverse proxy (e.g. `/ide`).
    pub base_path: Option<String>,
    /// Directory containing the built frontend (`index.html`, `boot.js`, `assets/`).
    pub web_dir: PathBuf,
    /// Optional workspace directory opened automatically on first connect.
    pub project: Option<PathBuf>,
    /// Automatically trust `project` for this process without prompting.
    pub trust_project: bool,
    /// Optional bearer/cookie authentication token; `None` disables authentication.
    pub auth_token: Option<String>,
    /// Username and password the sign-in form accepts besides the token; `None` keeps the
    /// token-only form. Only consulted while `auth_token` is set.
    pub credentials: Option<WebCredentials>,
    /// Host names a request may address the server by while authentication is off, besides
    /// `localhost` and IP addresses. See [`parse_allowed_hosts`].
    pub allowed_hosts: Vec<String>,
}

/// Username/password accepted by the web login form.
#[derive(Clone, Debug, PartialEq)]
pub struct WebCredentials {
    pub username: String,
    pub password: String,
}

/// Handle to a running web server instance (useful for tests and graceful shutdown).
#[derive(Debug)]
pub struct RunningWebServer {
    pub addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join: tokio::task::JoinHandle<()>,
}

impl RunningWebServer {
    /// Signals the server to stop accepting connections and shuts down its [`Host`].
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.join.await;
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ClientMessage {
    Hello {
        #[serde(default)]
        window: Option<String>,
        #[serde(default)]
        project: Option<String>,
    },
    Invoke {
        id: u64,
        cmd: String,
        #[serde(default)]
        args: Value,
    },
    Ping,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ServerMessage {
    Ready {
        window: String,
        /// Changes when the server restarts: the page reloads, as its projects and runs are gone.
        instance: String,
        server: ServerInfo,
    },
    Response {
        id: u64,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<IdeError>,
    },
    Channel {
        id: u64,
        data: Value,
    },
    ChannelEnd {
        id: u64,
    },
    Event {
        window: Option<String>,
        event: IdeEvent,
    },
    /// Sent to an older browser tab when another tab attaches to the same server window label.
    Superseded,
    Pong,
}

type Subscriber = (u64, SessionOut);

enum WsFrame {
    Text { text: String, superseded: bool },
    Ping,
}

struct QueuedFrame {
    frame: WsFrame,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

/// Outbound frames for one WebSocket session. Cloning shares the queue and its byte budget.
#[derive(Clone)]
struct SessionOut {
    tx: mpsc::UnboundedSender<QueuedFrame>,
    slots: Arc<tokio::sync::Semaphore>,
    stop: CancellationToken,
}

impl SessionOut {
    fn send(&self, message: ServerMessage) -> bool {
        let superseded = matches!(message, ServerMessage::Superseded);
        let text = match serde_json::to_string(&message) {
            Ok(text) => text,
            Err(error) => {
                tracing::warn!("failed to serialize WebSocket message: {error}");
                return true;
            }
        };
        let bytes = text.len();
        self.enqueue(WsFrame::Text { text, superseded }, bytes)
    }

    fn enqueue(&self, frame: WsFrame, bytes: usize) -> bool {
        let Some(permit) = self.acquire(bytes) else { return false };
        if self.tx.send(QueuedFrame { frame, _permit: permit }).is_err() {
            self.stop.cancel();
            return false;
        }
        true
    }

    /// Whether what can wait should be sent now (see `ide_jsonrpc::Peer::has_write_room`).
    fn has_room(&self) -> bool {
        self.stop.is_cancelled() || self.slots.available_permits() > WS_WRITE_SLOTS / 2
    }

    /// Reserves `bytes` against the session budget. Overflow cancels the session.
    fn acquire(&self, bytes: usize) -> Option<tokio::sync::OwnedSemaphorePermit> {
        if self.stop.is_cancelled() {
            return None;
        }
        let slots = bytes.div_ceil(WS_SLOT_BYTES).max(1);
        if slots > WS_WRITE_SLOTS {
            tracing::warn!("websocket message of {bytes} bytes exceeds the outbound budget, disconnecting client");
            self.stop.cancel();
            return None;
        }
        match self.slots.clone().try_acquire_many_owned(u32::try_from(slots).expect("slot count fits u32")) {
            Ok(permit) => Some(permit),
            Err(_) => {
                tracing::warn!("websocket outbound queue full, disconnecting client");
                self.stop.cancel();
                None
            }
        }
    }
}

/// Fans out [`IdeEvent`]s emitted by [`Host`] to active WebSocket connections per window label.
#[derive(Default)]
struct WebEventHub {
    next_id: AtomicU64,
    /// `window_label` -> active connection sender (single active tab per window to avoid conflicting edits).
    subscribers: RwLock<HashMap<String, Vec<Subscriber>>>,
}

impl WebEventHub {
    fn subscribe(&self, window: &str, tx: SessionOut) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let displaced = {
            let mut map = self.subscribers.write();
            let list = map.entry(window.to_owned()).or_default();
            let prev = std::mem::take(list);
            list.push((id, tx));
            prev
        };
        for (_, old_tx) in displaced {
            let _ = old_tx.send(ServerMessage::Superseded);
        }
        id
    }

    fn unsubscribe(&self, window: &str, conn_id: u64) {
        let mut map = self.subscribers.write();
        if let Some(list) = map.get_mut(window) {
            list.retain(|(id, _)| *id != conn_id);
            if list.is_empty() {
                map.remove(window);
            }
        }
    }

    fn emit(&self, window: Option<&str>, event: IdeEvent) {
        let map = self.subscribers.read();
        match window {
            Some(w) => {
                if let Some(list) = map.get(w) {
                    for (_, tx) in list {
                        let _ = tx.send(ServerMessage::Event { window: Some(w.to_owned()), event: event.clone() });
                    }
                }
            }
            None => {
                for (w, list) in map.iter() {
                    for (_, tx) in list {
                        let _ = tx.send(ServerMessage::Event { window: Some(w.clone()), event: event.clone() });
                    }
                }
            }
        }
    }

    fn sink_for(self: &Arc<Self>, window: String) -> SharedSink {
        Arc::new(HubSink { hub: self.clone(), window })
    }

    fn has_room(&self, window: &str) -> bool {
        self.subscribers.read().get(window).is_none_or(|list| list.iter().all(|(_, tx)| tx.has_room()))
    }

    /// [`Self::sink_for`] for every window, with diagnostics that wait while the window's
    /// browser has a busy queue (see [`crate::coalesce`]).
    fn window_sinks(hub: &Arc<Self>, runtime: tokio::runtime::Handle) -> WindowSinks {
        let hub = hub.clone();
        WindowSinks::new(runtime, move |window| {
            let sink = hub.sink_for(window.to_owned());
            let (hub, window) = (hub.clone(), window.to_owned());
            let room: Room = Box::new(move || hub.has_room(&window));
            (sink, room)
        })
    }
}

struct HubSink {
    hub: Arc<WebEventHub>,
    window: String,
}

impl EventSink for HubSink {
    fn emit(&self, event: IdeEvent) {
        self.hub.emit(Some(&self.window), event);
    }
}

struct ServerState {
    host: Arc<Host>,
    dispatcher: Dispatcher,
    shell: Arc<WebShellState>,
    hub: Arc<WebEventHub>,
    web_dir: PathBuf,
    base_path: Option<String>,
    auth_token: Option<String>,
    credentials: Option<WebCredentials>,
    allowed_hosts: Vec<String>,
    login_attempts: LoginAttempts,
    /// Per-run session credential issued by password sign-in: unlike the fixed
    /// `auth_token`, it dies with this server instance, so a cookie from before a
    /// Stop never authenticates after a Start.
    session: String,
    instance: String,
    shutdown: tokio::sync::watch::Receiver<bool>,
}

/// Starts the web server bound to `config.host:config.port` and returns a handle immediately.
pub async fn start(config: WebServerConfig, base: PathBuf) -> IdeResult<RunningWebServer> {
    let (config_dir, data_dir) = (base.join("config"), base.join("data"));
    for dir in [&config_dir, &data_dir] {
        std::fs::create_dir_all(dir)
            .map_err(|e| IdeError::internal(format!("cannot create {}: {e}", dir.display())))?;
    }
    let web_dir = ide_core::canonicalize(&config.web_dir).map_err(|e| {
        IdeError::invalid(format!(
            "web assets directory {} is not readable: {e} (build the frontend with `pnpm build` or pass --web-dir)",
            config.web_dir.display()
        ))
    })?;
    if !web_dir.join("index.html").is_file() {
        return Err(IdeError::invalid(format!(
            "web assets directory {} does not contain index.html (build the frontend with `pnpm build`)",
            web_dir.display()
        )));
    }
    let languages = LanguageRegistry::load(Some(&config_dir.join("languages")))
        .map(Arc::new)
        .map_err(|e| IdeError::internal(format!("language definitions: {e}")))?;
    let plugin_languages = RemotePluginLanguages::new(Some(&data_dir));
    languages.attach_plugins(plugin_languages.store().clone());

    let hub = Arc::new(WebEventHub::default());
    let sinks = WebEventHub::window_sinks(&hub, tokio::runtime::Handle::current());
    let host = Arc::new(Host::new(HostConfig {
        config_dir: config_dir.clone(),
        local_data_dir: data_dir.clone(),
        data_dir,
        languages,
        syntax: Arc::default(),
        sink_for: Box::new(move |window| sinks.sink(window)),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: true,
    }));
    host.mcp.set_stdio_link(base.join("bin").join("openidea-server"));
    host.mcp_background.serve_none();
    host.claude_ide.enable(&host);
    host.mcp.apply(&host);

    if let Some(root) = std::env::var_os(crate::trust::TRUSTED_ROOT_ENV)
        && let Err(e) = host.trust.inherit(Path::new(&root))
    {
        tracing::warn!("cannot trust {}: {e}", root.to_string_lossy());
    }

    let default_project = config.project.as_ref().map(|p| ide_core::canonicalize(p).unwrap_or_else(|_| p.clone()));
    if config.trust_project
        && let Some(ref root) = default_project
        && let Err(e) = host.trust.inherit(root)
    {
        tracing::warn!("cannot trust {}: {e}", root.display());
    }

    let shell = Arc::new(WebShellState::new(&config_dir, default_project, config.trust_project));
    let mut dispatcher = Dispatcher::standard();
    dispatcher.add(SYNC_COMMAND, crate::catalogue::TrustClass::Trusted, move |c| {
        let remote = plugin_languages.clone();
        async move {
            let report = remote.sync(c.arg("languages")?, c.arg::<Option<_>>("servers")?.unwrap_or_default());
            c.host.plugin_languages_changed();
            Ok(report)
        }
    });
    commands::register(&mut dispatcher, shell.clone());

    let bind_addr = format!("{}:{}", config.host, config.port);
    let listener =
        TcpListener::bind(&bind_addr).await.map_err(|e| IdeError::internal(format!("cannot bind {bind_addr}: {e}")))?;
    let addr = listener.local_addr().map_err(|e| IdeError::internal(e.to_string()))?;

    let (conn_shutdown_tx, conn_shutdown_rx) = tokio::sync::watch::channel(false);
    let state = Arc::new(ServerState {
        host: host.clone(),
        dispatcher,
        shell,
        hub,
        web_dir,
        base_path: config.base_path.as_deref().and_then(normalize_base_path),
        auth_token: config.auth_token,
        credentials: config.credentials,
        allowed_hosts: config.allowed_hosts,
        login_attempts: LoginAttempts::default(),
        session: generate_token()[..32].to_owned(),
        instance: generate_token()[..16].to_owned(),
        shutdown: conn_shutdown_rx,
    });

    if state.auth_token.is_none() && !addr.ip().is_loopback() {
        tracing::warn!(
            "listening on non-loopback address {} without --token authentication; ensure an authenticating reverse proxy sits in front",
            addr
        );
    }

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let join = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    while connections.try_join_next().is_some() {}
                    let (stream, peer_addr) = match accepted {
                        Ok(pair) => pair,
                        Err(e) => {
                            tracing::warn!("accept failed: {e}");
                            continue;
                        }
                    };
                    let state = state.clone();
                    connections.spawn(async move {
                        let io = TokioIo::new(stream);
                        let mut conn_shutdown = state.shutdown.clone();
                        let svc = service_fn(move |req| {
                            let state = state.clone();
                            let peer_addr = peer_addr;
                            async move { Ok::<_, std::convert::Infallible>(handle_http(req, peer_addr, state).await) }
                        });
                        let conn = http1::Builder::new().serve_connection(io, svc).with_upgrades();
                        let mut conn = std::pin::pin!(conn);
                        tokio::select! {
                            res = conn.as_mut() => {
                                if let Err(e) = res {
                                    tracing::debug!("HTTP connection {peer_addr} ended: {e}");
                                }
                            }
                            _ = wait_for_shutdown(&mut conn_shutdown) => {
                                conn.as_mut().graceful_shutdown();
                                let _ = tokio::time::timeout(Duration::from_secs(2), conn).await;
                            }
                        }
                    });
                }
            }
        }
        drop(listener);
        let _ = conn_shutdown_tx.send(true);
        let drain = async { while connections.join_next().await.is_some() {} };
        if tokio::time::timeout(Duration::from_secs(2), drain).await.is_err() {
            connections.abort_all();
        }
        host.mcp.stop(&host);
        if tokio::time::timeout(Duration::from_secs(10), host.shutdown()).await.is_err() {
            tracing::warn!("language servers did not shut down in time");
        }
    });

    Ok(RunningWebServer { addr, shutdown_tx: Some(shutdown_tx), join })
}

/// Runs the web server until `SIGINT` or `SIGTERM` is received.
pub async fn run(config: WebServerConfig, base: PathBuf) -> i32 {
    let running = match start(config.clone(), base).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("openidea-server --web: {e}");
            return 1;
        }
    };
    let prefix = config
        .base_path
        .as_deref()
        .and_then(normalize_base_path)
        .map(|p| format!("/{p}/"))
        .unwrap_or_else(|| "/".into());
    let display_host =
        if running.addr.ip().is_unspecified() { "localhost".to_owned() } else { running.addr.ip().to_string() };
    tracing::info!(
        "openidea-server {} web mode listening on http://{}{}",
        env!("CARGO_PKG_VERSION"),
        running.addr,
        prefix
    );
    eprintln!("OpenIDEA Web IDE listening on http://{}:{}{}", display_host, running.addr.port(), prefix);
    if let Some(ref token) = config.auth_token {
        eprintln!("Access URL with token: http://{}:{}{}?token={}", display_host, running.addr.port(), prefix, token);
    }

    wait_for_shutdown_signal().await;
    tracing::info!("shutting down openidea-server web mode");
    running.shutdown().await;
    0
}

async fn wait_for_shutdown(rx: &mut tokio::sync::watch::Receiver<bool>) {
    let _ = rx.wait_for(|&stopped| stopped).await;
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Auto-discovers a built frontend directory (`dist/`) when `--web-dir` is not explicitly given.
pub fn default_web_dir() -> PathBuf {
    if let Some(env_dir) = std::env::var_os("OPENIDEA_WEB_DIR") {
        return PathBuf::from(env_dir);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for candidate in [dir.join("dist"), dir.join("../share/openidea/web"), dir.join("../../dist")] {
            if candidate.join("index.html").is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from("dist")
}

/// Generates a random 24-byte URL-safe hex authentication token.
pub fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    let mut out = String::with_capacity(48);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn normalize_base_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() { None } else { Some(trimmed.to_owned()) }
}

fn strip_base_path<'a>(path: &'a str, base_path: Option<&str>) -> &'a str {
    let Some(base) = base_path else { return path };
    let without_slash = path.strip_prefix('/').unwrap_or(path);
    if let Some(rest) = without_slash.strip_prefix(base)
        && (rest.is_empty() || rest.starts_with('/'))
    {
        return if rest.is_empty() { "/" } else { rest };
    }
    path
}

fn is_endpoint(path: &str, suffix: &str) -> bool {
    let clean = path.trim_end_matches('/');
    clean == suffix || clean.ends_with(suffix)
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Fixed-window failed-login throttle: 5 failures inside a 60s window lock
/// that client's logins out until the window elapses. In-memory only, per
/// process; one client's failures never lock out another.
#[derive(Default)]
struct LoginAttempts {
    inner: Mutex<HashMap<IpAddr, (Option<Instant>, u32)>>,
}

const LOGIN_FAILURE_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_MAX_FAILURES: u32 = 5;
/// Upper bound on tracked clients so a flood of spoofed addresses cannot grow
/// the map without limit; on overflow the entry whose window started first is
/// evicted, so every client stays throttled.
const LOGIN_MAX_TRACKED_CLIENTS: usize = 1024;

impl LoginAttempts {
    fn locked(&self, client: &IpAddr) -> bool {
        let map = self.inner.lock();
        matches!(
            map.get(client),
            Some((Some(s), f)) if s.elapsed() < LOGIN_FAILURE_WINDOW && *f >= LOGIN_MAX_FAILURES,
        )
    }

    fn record_failure(&self, client: IpAddr) {
        let mut map = self.inner.lock();
        // A window that has elapsed starts a fresh count; expired entries are
        // dropped while we are here, which also keeps the map bounded in practice.
        map.retain(|_, (start, _)| start.is_none_or(|s| s.elapsed() < LOGIN_FAILURE_WINDOW));
        if map.len() >= LOGIN_MAX_TRACKED_CLIENTS && !map.contains_key(&client) {
            // Compare starts directly. Sampling elapsed time per entry can make a later
            // window look older simply because it was visited later in the scan.
            let oldest = map.iter().filter_map(|(ip, (start, _))| start.map(|s| (s, *ip))).min();
            if let Some((_, victim)) = oldest {
                map.remove(&victim);
            }
        }
        let entry = map.entry(client).or_insert((None, 0));
        if entry.0.is_none_or(|s| s.elapsed() >= LOGIN_FAILURE_WINDOW) {
            *entry = (Some(Instant::now()), 0);
        }
        entry.1 += 1;
    }

    fn reset(&self, client: &IpAddr) {
        self.inner.lock().remove(client);
    }

    fn retry_after_secs(&self, client: &IpAddr) -> u64 {
        let map = self.inner.lock();
        match map.get(client) {
            Some((Some(s), f)) if *f >= LOGIN_MAX_FAILURES && s.elapsed() < LOGIN_FAILURE_WINDOW => {
                LOGIN_FAILURE_WINDOW.as_secs().saturating_sub(s.elapsed().as_secs()).max(1)
            }
            _ => LOGIN_FAILURE_WINDOW.as_secs(),
        }
    }

    #[cfg(test)]
    fn tracked_clients(&self) -> Vec<IpAddr> {
        self.inner.lock().keys().copied().collect()
    }
}

#[cfg(test)]
mod login_attempts_tests {
    use super::*;

    #[test]
    fn overflow_evicts_the_oldest_window_and_keeps_newer_locks() {
        let attempts = LoginAttempts::default();
        let client = |i: usize| IpAddr::from([10, 0, (i >> 8) as u8, i as u8]);
        let oldest = client(LOGIN_MAX_TRACKED_CLIENTS - 1);
        let newest = client(0);
        let now = Instant::now();
        {
            let mut map = attempts.inner.lock();
            for i in 0..LOGIN_MAX_TRACKED_CLIENTS {
                let age = Duration::from_millis(i as u64);
                map.insert(client(i), (Some(now - age), LOGIN_MAX_FAILURES));
            }
        }

        // One more failure from a new client evicts the oldest window, not the newest.
        let newcomer = IpAddr::from([10, 1, 0, 0]);
        attempts.record_failure(newcomer);
        let tracked = attempts.tracked_clients();
        assert_eq!(tracked.len(), LOGIN_MAX_TRACKED_CLIENTS);
        assert!(!tracked.contains(&oldest), "the oldest window must be evicted on overflow");
        assert!(attempts.locked(&newest), "the newest lock must survive");
        assert!(tracked.contains(&newcomer), "the overflowing client must be tracked");
    }
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    for pair in query?.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return percent_decode(v);
        }
    }
    None
}

fn strip_query_param(query: Option<&str>, drop_key: &str) -> String {
    let Some(q) = query else { return String::new() };
    let kept: Vec<&str> = q
        .split('&')
        .filter(|pair| {
            let k = pair.split_once('=').map(|(k, _)| k).unwrap_or(pair);
            !pair.is_empty() && k != drop_key
        })
        .collect();
    if kept.is_empty() { String::new() } else { format!("?{}", kept.join("&")) }
}

fn cookie_value(req: &Request<Incoming>, name: &str) -> Option<String> {
    for val in req.headers().get_all(header::COOKIE) {
        let Ok(s) = val.to_str() else { continue };
        for part in s.split(';') {
            let Some((k, v)) = part.trim().split_once('=') else { continue };
            if k == name {
                return Some(v.to_owned());
            }
        }
    }
    None
}

fn bearer_token(req: &Request<Incoming>) -> Option<&str> {
    let header = req.headers().get(header::AUTHORIZATION)?.to_str().ok()?;
    header.strip_prefix("Bearer ").or_else(|| header.strip_prefix("bearer "))
}

enum AuthStatus {
    Authorized,
    QueryTokenValid,
    Unauthorized,
}

fn check_auth(req: &Request<Incoming>, expected: Option<&str>, session: &str) -> AuthStatus {
    let Some(expected) = expected else { return AuthStatus::Authorized };
    if let Some(token) = bearer_token(req)
        && constant_time_eq(token, expected)
    {
        return AuthStatus::Authorized;
    }
    if let Some(qtok) = query_param(req.uri().query(), "token")
        && constant_time_eq(&qtok, expected)
    {
        return AuthStatus::QueryTokenValid;
    }
    // A sign-in cookie carries the per-run session credential, not the fixed
    // token: it must stop working when the server restarts.
    if let Some(cookie) = cookie_value(req, AUTH_COOKIE_NAME)
        && (constant_time_eq(&cookie, expected) || constant_time_eq(&cookie, session))
    {
        return AuthStatus::Authorized;
    }
    AuthStatus::Unauthorized
}

fn is_https_request(headers: &hyper::HeaderMap) -> bool {
    if let Some(proto) = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok())
        && proto.split(',').next().is_some_and(|p| p.trim().eq_ignore_ascii_case("https"))
    {
        return true;
    }
    if let Some(fwd) = headers.get(header::FORWARDED).and_then(|v| v.to_str().ok())
        && fwd.to_ascii_lowercase().contains("proto=https")
    {
        return true;
    }
    false
}

fn cookie_scope_path(raw_path: &str) -> String {
    let mut base = raw_path;
    if let Some(stripped) = base.strip_suffix("/api/auth").or_else(|| base.strip_suffix("/api/auth/")) {
        base = stripped;
    } else if let Some(stripped) = base.strip_suffix("/index.html") {
        base = stripped;
    }
    if base.is_empty() || base.contains([';', '\r', '\n']) {
        return "/".into();
    }
    let mut out = if base.starts_with('/') { base.to_owned() } else { format!("/{base}") };
    if !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// 30-day session lifetime: the cookie is minted at sign-in and the `?token=`
/// redirect; it is not re-issued on ordinary navigation.
const SESSION_MAX_AGE_SECONDS: u64 = 30 * 24 * 60 * 60;

fn auth_cookie_header(headers: &hyper::HeaderMap, raw_path: &str, token: &str) -> HeaderValue {
    let secure = if is_https_request(headers) { "; Secure" } else { "" };
    let path = cookie_scope_path(raw_path);
    HeaderValue::from_str(&format!(
        "{AUTH_COOKIE_NAME}={token}; Path={path}; Max-Age={SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn normalize_authority(raw: &str, default_port: Option<&str>) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if let Some(port) = default_port {
        let suffix = format!(":{port}");
        if let Some(stripped) = trimmed.strip_suffix(&suffix) {
            return stripped.to_owned();
        }
    }
    trimmed
}

/// The host of an authority (`name:port`, `[::1]:port`), lower case and without the port.
fn host_name(authority: &str) -> String {
    let authority = authority.trim();
    let host = match authority.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// The comma-separated host names of `--allowed-host`.
pub fn parse_allowed_hosts(raw: &str) -> Result<Vec<String>, String> {
    let names = raw.split(',').map(str::trim).filter(|name| !name.is_empty());
    let hosts = names
        .map(|name| {
            let host = host_name(name);
            let valid = !host.is_empty() && !name.contains(['/', '*', '@']) && !name.contains(char::is_whitespace);
            valid
                .then_some(host)
                .ok_or_else(|| format!("invalid allowed host: {name} (expected a name like ide.example.com)"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    if hosts.is_empty() { Err("missing host name for --allowed-host".to_owned()) } else { Ok(hosts) }
}

/// Whether `host` (the `Host` header) names this server when it has no authentication: any web
/// page can point its own domain at this machine's address (DNS rebinding), and is then
/// same-origin with the server. An IP address or `localhost` can't be pointed elsewhere.
fn is_known_host(host: Option<&str>, allowed: &[String]) -> bool {
    let Some(host) = host else { return true };
    let name = host_name(host);
    name == "localhost" || name.parse::<IpAddr>().is_ok() || allowed.contains(&name)
}

/// Validates that a browser WebSocket upgrade request comes from the same host/authority
/// (preventing Cross-Site WebSocket Hijacking). Requests without an `Origin` header (such as
/// CLI tools or tests) are allowed.
fn is_same_origin(origin: Option<&str>, host: Option<&str>, forwarded_host: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    let origin = origin.trim();
    if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
        return false;
    }
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "http" => Some("80"),
        "https" => Some("443"),
        _ => return false,
    };
    let origin_authority = rest.split('/').next().unwrap_or("");
    if origin_authority.is_empty() {
        return false;
    }
    let expected_origin = normalize_authority(origin_authority, default_port);
    let matches_host = |candidate: &str| {
        candidate.split(',').next().is_some_and(|first| normalize_authority(first, default_port) == expected_origin)
    };
    host.is_some_and(matches_host) || forwarded_host.is_some_and(matches_host)
}

fn text_response(status: StatusCode, content_type: &'static str, body: impl Into<Bytes>) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Full::new(body.into()))
        .unwrap()
}

fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    let has_upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let has_key = req.headers().contains_key(header::SEC_WEBSOCKET_KEY);
    has_upgrade && has_key
}

async fn handle_http(req: Request<Incoming>, peer_addr: SocketAddr, state: Arc<ServerState>) -> Response<Full<Bytes>> {
    let client = peer_addr.ip();
    let raw_path = req.uri().path().to_owned();
    let effective_path = strip_base_path(&raw_path, state.base_path.as_deref()).to_owned();

    // Unauthenticated health endpoint for container liveness / readiness probes.
    if req.method() == Method::GET && is_endpoint(&effective_path, "/api/health") {
        let body = json!({
            "status": "ok",
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": rpc::PROTOCOL_VERSION,
        });
        return text_response(StatusCode::OK, "application/json", body.to_string());
    }

    if state.auth_token.is_none() {
        let host = req.headers().get(header::HOST).map(|v| v.to_str().unwrap_or(""));
        if !is_known_host(host, &state.allowed_hosts) {
            tracing::warn!("rejected a request for host {host:?}; allow the name with --allowed-host");
            return text_response(
                StatusCode::FORBIDDEN,
                "text/plain; charset=utf-8",
                "This host name is not allowed. Without authentication, OpenIDEA answers only to localhost and IP \
                 addresses. Start openidea-server with --allowed-host <name> to allow another name.",
            );
        }
    }

    // Token login POST endpoint when auth is enabled.
    if req.method() == Method::POST && is_endpoint(&effective_path, "/api/auth") {
        return handle_auth_post(req, &raw_path, client, &state).await;
    }

    // WebSocket RPC upgrade endpoint.
    if is_endpoint(&effective_path, "/api/ws") && is_websocket_upgrade(&req) {
        let origin = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok());
        let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok());
        let fwd_host = req.headers().get("x-forwarded-host").and_then(|v| v.to_str().ok());
        if !is_same_origin(origin, host, fwd_host) {
            tracing::warn!("rejected cross-origin WebSocket upgrade (origin={origin:?}, host={host:?})");
            return text_response(StatusCode::FORBIDDEN, "application/json", r#"{"error":"cross-origin rejected"}"#);
        }
        if matches!(check_auth(&req, state.auth_token.as_deref(), &state.session), AuthStatus::Unauthorized) {
            if bearer_token(&req).is_some() || query_param(req.uri().query(), "token").is_some() {
                state.login_attempts.record_failure(client);
                if state.login_attempts.locked(&client) {
                    return too_many_attempts_response(state.login_attempts.retry_after_secs(&client));
                }
            }
            return text_response(StatusCode::UNAUTHORIZED, "application/json", r#"{"error":"unauthorized"}"#);
        }
        return handle_ws_upgrade(req, state);
    }

    if req.method() != Method::GET && req.method() != Method::HEAD {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "text/plain; charset=utf-8", "Method Not Allowed");
    }

    let head_only = req.method() == Method::HEAD;
    let gzip = accepts_gzip(&req);

    // Static assets and the entry page share the same auth gate: without it the
    // whole dist stays downloadable with zero credentials.
    match check_auth(&req, state.auth_token.as_deref(), &state.session) {
        AuthStatus::Unauthorized => {
            // A wrong token guess counts toward the throttle; a plain navigation does not.
            if bearer_token(&req).is_some() || query_param(req.uri().query(), "token").is_some() {
                state.login_attempts.record_failure(client);
                if state.login_attempts.locked(&client) {
                    return too_many_attempts_response(state.login_attempts.retry_after_secs(&client));
                }
            }
            return login_page_response(state.credentials.is_some());
        }
        AuthStatus::QueryTokenValid => {
            if let Some(ref token) = state.auth_token {
                let rest = strip_query_param(req.uri().query(), "token");
                // Collapse leading slashes so `//evil.example/?token=...` cannot become a protocol-relative redirect.
                let safe_path = format!("/{}", raw_path.trim_start_matches('/'));
                let target =
                    if safe_path.ends_with('/') { format!("{safe_path}{rest}") } else { format!("{safe_path}/{rest}") };
                return Response::builder()
                    .status(StatusCode::FOUND)
                    .header(header::LOCATION, target)
                    .header(header::SET_COOKIE, auth_cookie_header(req.headers(), &safe_path, token))
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .body(Full::new(Bytes::new()))
                    .unwrap();
            }
        }
        AuthStatus::Authorized => {}
    }

    // Resolve static assets inside `web_dir` (supporting reverse-proxy subpaths even when rewrite=false).
    if let Some((file_path, rel_path)) = resolve_static_asset(&state.web_dir, &effective_path) {
        if rel_path != "index.html" {
            return serve_static_file(&file_path, &rel_path, head_only, gzip).await;
        }
    } else if looks_like_asset_path(&effective_path) {
        return text_response(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "Not Found");
    }

    // Ensure a trailing slash on subpath entry URLs so relative `./boot.js`, `./assets/...`,
    // and `api/ws` resolve beneath the reverse-proxy prefix.
    if !raw_path.ends_with('/') && !raw_path.ends_with("/index.html") {
        let last_segment = raw_path.rsplit('/').next().unwrap_or("");
        if !last_segment.is_empty() {
            let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
            return Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(header::LOCATION, format!("{last_segment}/{query}"))
                .body(Full::new(Bytes::new()))
                .unwrap();
        }
    }

    serve_index_html(&state.web_dir, head_only, gzip).await
}

async fn handle_auth_post(
    req: Request<Incoming>,
    raw_path: &str,
    client: IpAddr,
    state: &ServerState,
) -> Response<Full<Bytes>> {
    let Some(expected) = state.auth_token.as_deref() else {
        return text_response(StatusCode::OK, "application/json", r#"{"ok":true}"#);
    };
    let (parts, body_stream) = req.into_parts();
    const MAX_AUTH_BODY_BYTES: u64 = 64 * 1024;
    if let Some(len) =
        parts.headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok())
        && len > MAX_AUTH_BODY_BYTES
    {
        return text_response(StatusCode::PAYLOAD_TOO_LARGE, "application/json", r#"{"error":"body too large"}"#);
    }
    // Drain the body first so an early reply cannot desync a keep-alive connection.
    let body = match http_body_util::Limited::new(body_stream, MAX_AUTH_BODY_BYTES as usize).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => {
            return text_response(StatusCode::PAYLOAD_TOO_LARGE, "application/json", r#"{"error":"body too large"}"#);
        }
    };
    if state.login_attempts.locked(&client) {
        return too_many_attempts_response(state.login_attempts.retry_after_secs(&client));
    }
    // Password sign-in issues the per-run session credential, not the fixed token.
    let cookie_hdr = auth_cookie_header(&parts.headers, raw_path, &state.session);
    let json = serde_json::from_slice::<Value>(&body).ok();
    let form_text = if json.is_none() { std::str::from_utf8(&body).ok().map(str::to_owned) } else { None };
    let token = json
        .as_ref()
        .and_then(|v| v.get("token").and_then(Value::as_str).map(str::to_owned))
        .or_else(|| form_text.as_deref().and_then(|t| query_param(Some(t), "token")));
    let username = json
        .as_ref()
        .and_then(|v| v.get("username").and_then(Value::as_str).map(str::to_owned))
        .or_else(|| form_text.as_deref().and_then(|t| query_param(Some(t), "username")));
    let password = json
        .as_ref()
        .and_then(|v| v.get("password").and_then(Value::as_str).map(str::to_owned))
        .or_else(|| form_text.as_deref().and_then(|t| query_param(Some(t), "password")));
    let valid = if let Some(token) = token {
        constant_time_eq(&token, expected)
    } else if let (Some(user), Some(pass), Some(expected)) = (username, password, state.credentials.as_ref()) {
        // Both compared, so a wrong username takes as long as a wrong password.
        let user_ok = constant_time_eq(&user, &expected.username);
        let pass_ok = constant_time_eq(&pass, &expected.password);
        user_ok && pass_ok
    } else {
        false
    };
    if !valid {
        state.login_attempts.record_failure(client);
        return text_response(StatusCode::UNAUTHORIZED, "application/json", r#"{"error":"invalid credentials"}"#);
    }
    state.login_attempts.reset(&client);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::SET_COOKIE, cookie_hdr)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
        .unwrap()
}

fn too_many_attempts_response(retry_after: u64) -> Response<Full<Bytes>> {
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::RETRY_AFTER, retry_after.to_string())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Full::new(Bytes::from_static(br#"{"error":"too many attempts, try again shortly"}"#)))
        .unwrap()
}

fn login_page_response(password: bool) -> Response<Full<Bytes>> {
    const PASSWORD_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OpenIDEA — Sign In</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #1e1f22; color: #dfe1e5; display: grid; place-items: center; min-height: 100vh; }
  form { background: #2b2d30; border: 1px solid #393b40; border-radius: 8px; padding: 24px; width: min(360px, 90vw); display: flex; flex-direction: column; gap: 12px; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  p { margin: 0; font-size: 13px; color: #9da0a8; }
  input { background: #1e1f22; border: 1px solid #4e5157; border-radius: 4px; color: #dfe1e5; padding: 8px 10px; font-size: 13px; }
  button { background: #3574f0; border: none; border-radius: 4px; color: #fff; padding: 8px 12px; font-size: 13px; font-weight: 500; }
  #err { color: #f75464; font-size: 12px; min-height: 16px; }
</style>
</head>
<body>
<form id="f">
  <h1>OpenIDEA Web</h1>
  <p>Sign in to continue to the IDE.</p>
  <input id="u" name="username" type="text" placeholder="Username" autocomplete="username" autofocus required />
  <input id="p" name="password" type="password" placeholder="Password" autocomplete="current-password" required />
  <button type="submit">Sign In</button>
  <div id="err" role="alert"></div>
</form>
<script>
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = document.getElementById("u").value;
  const password = document.getElementById("p").value;
  const res = await fetch(new URL("api/auth", location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (res.ok) location.reload();
  else document.getElementById("err").textContent = res.status === 429 ? "Too many attempts, wait a minute" : "Invalid username or password";
});
</script>
</body>
</html>"#;
    const TOKEN_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OpenIDEA — Sign In</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #1e1f22; color: #dfe1e5; display: grid; place-items: center; min-height: 100vh; }
  form { background: #2b2d30; border: 1px solid #393b40; border-radius: 8px; padding: 24px; width: min(360px, 90vw); display: flex; flex-direction: column; gap: 12px; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  p { margin: 0; font-size: 13px; color: #9da0a8; }
  input { background: #1e1f22; border: 1px solid #4e5157; border-radius: 4px; color: #dfe1e5; padding: 8px 10px; font-size: 13px; }
  button { background: #3574f0; border: none; border-radius: 4px; color: #fff; padding: 8px 12px; font-size: 13px; font-weight: 500; }
  #err { color: #f75464; font-size: 12px; min-height: 16px; }
</style>
</head>
<body>
<form id="f">
  <h1>OpenIDEA Web</h1>
  <p>Enter the server access token to continue.</p>
  <input id="t" name="token" type="password" placeholder="Access token" autocomplete="current-password" autofocus required />
  <button type="submit">Connect</button>
  <div id="err" role="alert"></div>
</form>
<script>
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = document.getElementById("t").value.trim();
  const res = await fetch(new URL("api/auth", location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (res.ok) location.reload();
  else document.getElementById("err").textContent = res.status === 429 ? "Too many attempts, wait a minute" : "Invalid token";
});
</script>
</body>
</html>"#;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let html = if password { PASSWORD_HTML } else { TOKEN_HTML };
    page_headers(Response::builder(), &format!("'nonce-{nonce}'"))
        .status(StatusCode::UNAUTHORIZED)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(html.replace("<script>", &format!("<script nonce=\"{nonce}\">")))))
        .unwrap()
}

/// What the workbench may run, as in the desktop app (`tauri.conf.json`).
const WORKBENCH_SCRIPTS: &str = "'self' 'wasm-unsafe-eval'";

/// Headers of the pages the browser shows (the workbench and the sign-in page): no other site
/// may frame them, which would let it trick a click into the IDE, only the scripts of `scripts`
/// (CSP sources) run, and nothing is guessed from content or leaked through `Referer`.
fn page_headers(builder: hyper::http::response::Builder, scripts: &str) -> hyper::http::response::Builder {
    let policy = format!(
        "script-src {scripts}; worker-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
    );
    builder
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
}

fn handle_ws_upgrade(req: Request<Incoming>, state: Arc<ServerState>) -> Response<Full<Bytes>> {
    let Some(key) = req.headers().get(header::SEC_WEBSOCKET_KEY).and_then(|v| v.to_str().ok()).map(str::to_owned)
    else {
        return text_response(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", "Missing Sec-WebSocket-Key");
    };
    let accept = derive_accept_key(key.as_bytes());
    tokio::spawn(async move {
        match hyper::upgrade::on(req).await {
            Ok(upgraded) => serve_ws_session(TokioIo::new(upgraded), state).await,
            Err(e) => tracing::warn!("WebSocket upgrade failed: {e}"),
        }
    });
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(Full::new(Bytes::new()))
        .unwrap()
}

async fn serve_ws_session<S>(io: S, state: Arc<ServerState>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    // The timeout is per write that accepts no bytes, so a large frame still in progress stays up.
    let ws = WebSocketStream::from_raw_socket(WriteProgress::new(io, WS_WRITE_TIMEOUT), Role::Server, None).await;
    let (mut ws_tx, mut ws_rx) = ws.split();
    let stop = CancellationToken::new();
    let (tx, mut out_rx) = mpsc::unbounded_channel();
    let out_tx = SessionOut { tx, slots: Arc::new(tokio::sync::Semaphore::new(WS_WRITE_SLOTS)), stop: stop.clone() };
    let (superseded_tx, mut superseded_rx) = oneshot::channel::<()>();
    let active_requests: Arc<Mutex<HashSet<RequestId>>> = Arc::new(Mutex::new(HashSet::new()));

    // Writer task forwards queued server messages and emits periodic keepalive pings.
    let writer_stop = stop.clone();
    let writer_out = out_tx.clone();
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(WS_PING_INTERVAL);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ping.tick().await;
        let mut superseded_tx = Some(superseded_tx);
        loop {
            tokio::select! {
                biased;
                _ = writer_stop.cancelled() => break,
                queued = out_rx.recv() => {
                    let Some(QueuedFrame { frame, _permit }) = queued else { break };
                    let ok = deliver_frame(&mut ws_tx, &writer_out, &writer_stop, frame, &mut superseded_tx).await;
                    drop(_permit);
                    if !ok {
                        break;
                    }
                }
                _ = ping.tick() => {
                    // Ping shares the byte budget. A full queue disconnects instead of queueing forever.
                    if !writer_out.enqueue(WsFrame::Ping, 1) {
                        break;
                    }
                }
            }
        }
        writer_stop.cancel();
    });

    let mut window_label: Option<String> = None;
    let mut sub_id: Option<u64> = None;
    let mut shutdown_rx = state.shutdown.clone();

    loop {
        let frame = tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            _ = &mut superseded_rx => break,
            _ = wait_for_shutdown(&mut shutdown_rx) => break,
            next = ws_rx.next() => match next {
                Some(f) => f,
                None => break,
            },
        };
        let msg = match frame {
            Ok(WsMessage::Text(text)) => text,
            Ok(WsMessage::Ping(_)) | Ok(WsMessage::Pong(_)) => continue,
            Ok(WsMessage::Close(_)) => break,
            Ok(WsMessage::Binary(_)) | Ok(WsMessage::Frame(_)) => continue,
            Err(e) => {
                tracing::debug!("WebSocket read error: {e}");
                break;
            }
        };

        let parsed: ClientMessage = match serde_json::from_str(&msg) {
            Ok(m) => m,
            Err(e) => {
                tracing::warn!("invalid WebSocket client message: {e}");
                continue;
            }
        };

        match parsed {
            ClientMessage::Ping => {
                if !out_tx.send(ServerMessage::Pong) {
                    break;
                }
            }
            ClientMessage::Hello { window, project } => {
                if let (Some(old_w), Some(old_id)) = (window_label.take(), sub_id.take()) {
                    state.hub.unsubscribe(&old_w, old_id);
                }
                let label = sanitize_window_label(window.as_deref());
                let id = state.hub.subscribe(&label, out_tx.clone());
                let requested = project.filter(|p| !p.trim().is_empty()).map(PathBuf::from);
                state.shell.seed_launch(&state.host, &label, requested);
                window_label = Some(label.clone());
                sub_id = Some(id);
                if !out_tx.send(ServerMessage::Ready {
                    window: label,
                    instance: state.instance.clone(),
                    server: rpc::server_info(None),
                }) {
                    break;
                }
            }
            ClientMessage::Invoke { id, cmd, args } => {
                let window = match &window_label {
                    Some(w) => w.clone(),
                    None => {
                        let label = "main".to_owned();
                        let sid = state.hub.subscribe(&label, out_tx.clone());
                        state.shell.seed_launch(&state.host, &label, None);
                        window_label = Some(label.clone());
                        sub_id = Some(sid);
                        label
                    }
                };
                let channels = rpc::ArgChannels::nested(&args);
                let req_id = args.get("request").and_then(|v| serde_json::from_value::<RequestId>(v.clone()).ok());
                if let Some(req) = req_id {
                    active_requests.lock().insert(req);
                }
                let state = state.clone();
                let tx = out_tx.clone();
                let active_requests = active_requests.clone();
                tokio::spawn(async move {
                    let ch_tx = tx.clone();
                    let channel_sink = channels.sink(move |signal: ChannelSignal| match signal {
                        ChannelSignal::Opened(_) => {}
                        ChannelSignal::Data(msg) => {
                            let _ = ch_tx.send(ServerMessage::Channel { id: msg.id, data: msg.data });
                        }
                        ChannelSignal::End(cid) => {
                            let _ = ch_tx.send(ServerMessage::ChannelEnd { id: cid });
                        }
                    });
                    let reply =
                        match state.dispatcher.invoke(state.host.clone(), window, &cmd, args, channel_sink).await {
                            Ok(data) => ServerMessage::Response { id, ok: true, data: Some(data), error: None },
                            Err(error) => ServerMessage::Response { id, ok: false, data: None, error: Some(error) },
                        };
                    if let Some(req) = req_id {
                        active_requests.lock().remove(&req);
                    }
                    // Close any channel arguments the command never claimed (e.g. validation or trust error).
                    for cid in channels.unclaimed() {
                        let _ = tx.send(ServerMessage::ChannelEnd { id: cid });
                    }
                    let _ = tx.send(reply);
                });
            }
        }
    }

    // Unblock a writer stuck on a socket the client is no longer reading.
    stop.cancel();
    // Cancel any cancellable requests still running for this disconnected session.
    let pending_reqs: Vec<RequestId> = active_requests.lock().drain().collect();
    for req in pending_reqs {
        state.host.cancel_request(req);
    }

    if let (Some(w), Some(id)) = (window_label, sub_id) {
        state.hub.unsubscribe(&w, id);
    }
    drop(out_tx);
    let _ = writer.await;
}

async fn deliver_frame<S>(
    ws_tx: &mut S,
    out: &SessionOut,
    stop: &CancellationToken,
    frame: WsFrame,
    superseded_tx: &mut Option<oneshot::Sender<()>>,
) -> bool
where
    S: Sink<WsMessage> + Unpin,
    S::Error: std::fmt::Display,
{
    match frame {
        WsFrame::Text { text, superseded } => {
            if !send_ws(ws_tx, stop, WsMessage::Text(text.into())).await {
                return false;
            }
            if !superseded {
                return true;
            }
            // Close is part of the same budget. The Superseded text is already written.
            if let Some(permit) = out.acquire(1) {
                let _ = send_ws(ws_tx, stop, WsMessage::Close(None)).await;
                drop(permit);
            }
            if let Some(tx) = superseded_tx.take() {
                let _ = tx.send(());
            }
            false
        }
        WsFrame::Ping => send_ws(ws_tx, stop, WsMessage::Ping(Bytes::new())).await,
    }
}

async fn send_ws<S>(ws_tx: &mut S, stop: &CancellationToken, message: WsMessage) -> bool
where
    S: Sink<WsMessage> + Unpin,
    S::Error: std::fmt::Display,
{
    tokio::select! {
        biased;
        _ = stop.cancelled() => false,
        result = ws_tx.send(message) => match result {
            Ok(()) => true,
            Err(error) => {
                tracing::debug!("websocket write failed: {error}");
                stop.cancel();
                false
            }
        },
    }
}

/// Fails a write that accepts no bytes for `limit`. Bytes that do land reset the deadline,
/// so one large WebSocket frame may take longer than `limit`.
struct WriteProgress<S> {
    inner: S,
    limit: Duration,
    deadline: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl<S> WriteProgress<S> {
    fn new(inner: S, limit: Duration) -> Self {
        Self { inner, limit, deadline: None }
    }
}

impl<S: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for WriteProgress<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for WriteProgress<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        poll_with_progress(&mut this.inner, &mut this.deadline, this.limit, cx, |inner, cx| {
            Pin::new(inner).poll_write(cx, buf)
        })
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        poll_with_progress(&mut this.inner, &mut this.deadline, this.limit, cx, |inner, cx| {
            Pin::new(inner).poll_flush(cx)
        })
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        poll_with_progress(&mut this.inner, &mut this.deadline, this.limit, cx, |inner, cx| {
            Pin::new(inner).poll_shutdown(cx)
        })
    }
}

fn poll_with_progress<S, T>(
    inner: &mut S,
    deadline: &mut Option<Pin<Box<tokio::time::Sleep>>>,
    limit: Duration,
    cx: &mut Context<'_>,
    poll: impl FnOnce(&mut S, &mut Context<'_>) -> Poll<std::io::Result<T>>,
) -> Poll<std::io::Result<T>> {
    match poll(inner, cx) {
        Poll::Ready(result) => {
            *deadline = None;
            Poll::Ready(result)
        }
        Poll::Pending => {
            let sleep = deadline.get_or_insert_with(|| Box::pin(tokio::time::sleep(limit)));
            if std::future::Future::poll(sleep.as_mut(), cx).is_ready() {
                *deadline = None;
                Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "websocket write made no progress")))
            } else {
                Poll::Pending
            }
        }
    }
}

fn sanitize_window_label(raw: Option<&str>) -> String {
    let Some(s) = raw else { return "main".into() };
    let clean: String = s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(64).collect();
    if clean.is_empty() { "main".into() } else { clean }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            let byte = (hi << 4) | lo;
            if byte == 0 {
                return None;
            }
            out.push(byte);
            i += 3;
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Resolves a static asset inside `web_dir`.
///
/// First attempts a direct match, then progressively strips leading path segments so that
/// reverse proxies forwarding unstripped prefixes (`rewrite: false`) still resolve `./boot.js`,
/// `./splash.css`, and `./assets/*` cleanly without allowing directory traversal outside `web_dir`.
fn resolve_static_asset(web_dir: &Path, request_path: &str) -> Option<(PathBuf, String)> {
    let decoded = percent_decode(request_path)?;
    let trimmed = decoded.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.ends_with('/') {
        return None;
    }
    let segments: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if segments.iter().any(|s| *s == "." || *s == ".." || s.contains('\\')) {
        return None;
    }
    for start in 0..segments.len() {
        let rel = segments[start..].join("/");
        let mut candidate = web_dir.to_path_buf();
        for seg in &segments[start..] {
            candidate.push(seg);
        }
        // Only accept clean normal components that canonicalize inside `web_dir`.
        if candidate.components().any(|c| matches!(c, Component::ParentDir)) {
            continue;
        }
        if let Ok(canon) = ide_core::canonicalize(&candidate)
            && canon.starts_with(web_dir)
            && canon.is_file()
        {
            return Some((canon, rel));
        }
    }
    None
}

fn looks_like_asset_path(path: &str) -> bool {
    let last = path.rsplit('/').next().unwrap_or("");
    let Some((_, ext)) = last.rsplit_once('.') else { return false };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs"
            | "css"
            | "map"
            | "svg"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "ico"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "wasm"
            | "json"
            | "txt"
    )
}

fn content_type_for(rel: &str) -> &'static str {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn accepts_gzip(req: &Request<Incoming>) -> bool {
    req.headers().get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).any(|s| {
        s.split(',').any(|part| part.split(';').next().is_some_and(|enc| enc.trim().eq_ignore_ascii_case("gzip")))
    })
}

fn is_compressible(rel: &str) -> bool {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(ext.as_str(), "html" | "htm" | "js" | "mjs" | "css" | "json" | "map" | "svg" | "wasm" | "txt")
}

fn gzip_bytes(input: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(input.len() / 3), Compression::fast());
    encoder.write_all(input).ok()?;
    let compressed = encoder.finish().ok()?;
    (compressed.len() < input.len()).then_some(compressed)
}

async fn serve_static_file(path: &Path, rel: &str, head_only: bool, gzip: bool) -> Response<Full<Bytes>> {
    let cache = if rel.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    let compressible = is_compressible(rel);
    if head_only {
        let Ok(meta) = tokio::fs::metadata(path).await else {
            return text_response(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "Not Found");
        };
        let mut builder = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, content_type_for(rel))
            .header(header::CONTENT_LENGTH, meta.len().to_string())
            .header(header::CACHE_CONTROL, cache);
        if compressible {
            builder = builder.header(header::VARY, "Accept-Encoding");
        }
        return builder.body(Full::new(Bytes::new())).unwrap();
    }
    let bytes = match tokio::fs::read(path).await {
        Ok(b) => b,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "Not Found"),
    };
    let (payload, encoded_gzip) = if gzip && compressible && bytes.len() >= GZIP_MIN_BYTES {
        match gzip_bytes(&bytes) {
            Some(compressed) => (compressed, true),
            None => (bytes, false),
        }
    } else {
        (bytes, false)
    };
    let len = payload.len();
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type_for(rel))
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::CACHE_CONTROL, cache);
    if compressible {
        builder = builder.header(header::VARY, "Accept-Encoding");
    }
    if encoded_gzip {
        builder = builder.header(header::CONTENT_ENCODING, "gzip");
    }
    builder.body(Full::new(Bytes::from(payload))).unwrap()
}

fn inject_web_meta(html: &str) -> String {
    if html.contains(r#"name="openidea-web""#) {
        return html.to_owned();
    }
    if let Some(pos) = html.find("</head>") {
        let mut out = String::with_capacity(html.len() + WEB_META_TAG.len() + 6);
        out.push_str(&html[..pos]);
        out.push_str("    ");
        out.push_str(WEB_META_TAG);
        out.push('\n');
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{WEB_META_TAG}\n{html}")
    }
}

async fn serve_index_html(web_dir: &Path, head_only: bool, gzip: bool) -> Response<Full<Bytes>> {
    let raw = match tokio::fs::read_to_string(web_dir.join("index.html")).await {
        Ok(s) => s,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "index.html not found"),
    };
    let html = inject_web_meta(&raw);
    let (payload, encoded_gzip) = if !head_only && gzip && html.len() >= GZIP_MIN_BYTES {
        match gzip_bytes(html.as_bytes()) {
            Some(compressed) => (Bytes::from(compressed), true),
            None => (Bytes::from(html), false),
        }
    } else {
        (Bytes::from(html), false)
    };
    let len = payload.len();
    let body = if head_only { Bytes::new() } else { payload };
    let mut builder = page_headers(Response::builder(), WORKBENCH_SCRIPTS)
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::VARY, "Accept-Encoding");
    if encoded_gzip {
        builder = builder.header(header::CONTENT_ENCODING, "gzip");
    }
    builder.body(Full::new(body)).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pages_cannot_be_framed_by_other_sites() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.html"), "<html><head></head><body></body></html>").unwrap();
        let response = serve_index_html(dir.path(), false, false).await;
        let headers = response.headers();
        assert_eq!(headers[header::X_FRAME_OPTIONS], "DENY");
        assert!(headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap().contains("frame-ancestors 'none'"));
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    }

    #[tokio::test]
    async fn pages_run_only_their_own_scripts() {
        use http_body_util::BodyExt;
        let policy = |response: &Response<Full<Bytes>>| {
            response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned()
        };
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.html"), "<html><head></head><body></body></html>").unwrap();
        let workbench = policy(&serve_index_html(dir.path(), false, false).await);
        assert!(workbench.contains("script-src 'self' 'wasm-unsafe-eval';"), "{workbench}");

        for password in [true, false] {
            let response = login_page_response(password);
            let policy = policy(&response);
            let nonce = policy.split("'nonce-").nth(1).and_then(|rest| rest.split('\'').next()).unwrap();
            assert!(policy.starts_with(&format!("script-src 'nonce-{nonce}';")), "{policy}");
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let html = std::str::from_utf8(&body).unwrap();
            assert_eq!(html.matches("<script").count(), 1);
            assert!(html.contains(&format!("<script nonce=\"{nonce}\">")));
        }
        assert_ne!(policy(&login_page_response(false)), policy(&login_page_response(false)));
    }

    #[test]
    fn resolves_direct_and_reverse_proxy_prefixed_assets_safely() {
        let dir = tempfile::tempdir().unwrap();
        let web_dir = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(web_dir.join("assets")).unwrap();
        std::fs::write(web_dir.join("boot.js"), "console.log('boot');").unwrap();
        std::fs::write(web_dir.join("assets/app.js"), "export {};").unwrap();

        let (_, rel) = resolve_static_asset(&web_dir, "/boot.js").unwrap();
        assert_eq!(rel, "boot.js");

        // Unstripped reverse-proxy prefix (rewrite: false).
        let (_, rel) = resolve_static_asset(&web_dir, "/user/proj/r/session/abc/assets/app.js").unwrap();
        assert_eq!(rel, "assets/app.js");

        let (_, rel) = resolve_static_asset(&web_dir, "/proxy/prefix/boot.js").unwrap();
        assert_eq!(rel, "boot.js");

        // Directory traversal is rejected.
        assert!(resolve_static_asset(&web_dir, "/../etc/passwd").is_none());
        assert!(resolve_static_asset(&web_dir, "/prefix/%2e%2e/secret").is_none());
    }

    #[test]
    fn injects_web_meta_tag_into_head() {
        let html = "<!doctype html><html><head><title>OpenIDEA</title></head><body></body></html>";
        let injected = inject_web_meta(html);
        assert!(injected.contains(WEB_META_TAG));
        assert!(injected.find(WEB_META_TAG).unwrap() < injected.find("</head>").unwrap());
        // Idempotent.
        assert_eq!(inject_web_meta(&injected), injected);
    }

    #[test]
    fn strips_configured_base_path() {
        assert_eq!(strip_base_path("/ide/api/health", Some("ide")), "/api/health");
        assert_eq!(strip_base_path("/ide", Some("ide")), "/");
        assert_eq!(strip_base_path("/other/path", Some("ide")), "/other/path");
    }

    async fn http_get(
        addr: SocketAddr,
        path: &str,
        extra_headers: &[(&str, &str)],
    ) -> (u16, HashMap<String, String>, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let mut req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8(buf).unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let mut lines = head.split("\r\n");
        let status: u16 = lines.next().unwrap().split_whitespace().nth(1).unwrap().parse().unwrap();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        (status, headers, body.to_owned())
    }

    #[tokio::test]
    async fn end_to_end_http_and_websocket_rpc() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        let project_dir = tmp.path().join("sample-project");
        std::fs::create_dir_all(web_dir.join("assets")).unwrap();
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();
        std::fs::write(web_dir.join("boot.js"), "window.__BOOT=1;").unwrap();
        std::fs::write(project_dir.join("hello.txt"), "hello web ide\n").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: Some(project_dir.clone()),
                trust_project: true,
                auth_token: None,
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .expect("start web server");

        // 1. Health check works at root and under arbitrary reverse-proxy prefix.
        let (status, _, health_txt) = http_get(server.addr, "/api/health", &[]).await;
        assert_eq!(status, 200);
        let health: Value = serde_json::from_str(&health_txt).unwrap();
        assert_eq!(health["status"], "ok");

        let (status, _, health2_txt) = http_get(server.addr, "/u/proj/session/42/api/health", &[]).await;
        assert_eq!(status, 200);
        let health2: Value = serde_json::from_str(&health2_txt).unwrap();
        assert_eq!(health2["status"], "ok");

        // 2. Entry HTML injects web meta tag; proxy subpath without trailing slash redirects cleanly.
        let (status, headers, _) = http_get(server.addr, "/u/proj/session/42", &[]).await;
        assert_eq!(status, 307);
        assert_eq!(headers.get("location").map(String::as_str), Some("42/"));

        let (status, _, html) = http_get(server.addr, "/u/proj/session/42/", &[]).await;
        assert_eq!(status, 200);
        assert!(html.contains(WEB_META_TAG));

        // 3. Static asset works under unstripped reverse-proxy prefix.
        let (status, _, js) = http_get(server.addr, "/u/proj/session/42/boot.js", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(js, "window.__BOOT=1;");

        // 4. WebSocket RPC works under unstripped reverse-proxy prefix.
        let ws_url = format!("ws://{}/u/proj/session/42/api/ws", server.addr);
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.expect("ws connect");
        ws.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let ready_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let ready: Value = serde_json::from_str(&ready_txt).unwrap();
        assert_eq!(ready["type"], "ready");
        assert_eq!(ready["window"], "main");

        // `window_take_launch` returns the configured `--project` directory once.
        ws.send(WsMessage::Text(
            json!({ "type": "invoke", "id": 1, "cmd": "window_take_launch", "args": {} }).to_string().into(),
        ))
        .await
        .unwrap();
        let launch_reply: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(launch_reply["ok"], true);
        let launch_project = launch_reply["data"]["project"].as_str().unwrap().to_owned();

        // `open_project` opens the project and `fs_read_file` reads a file from it.
        ws.send(WsMessage::Text(
            json!({ "type": "invoke", "id": 2, "cmd": "open_project", "args": { "path": launch_project } })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let open_reply = loop {
            let msg: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if msg["type"] == "response" && msg["id"] == 2 {
                break msg;
            }
        };
        assert_eq!(open_reply["ok"], true);
        assert_eq!(open_reply["data"]["trusted"], true);

        let file_path = project_dir.join("hello.txt");
        ws.send(WsMessage::Text(
            json!({ "type": "invoke", "id": 3, "cmd": "fs_read_text", "args": { "path": file_path } })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let read_reply = loop {
            let msg: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if msg["type"] == "response" && msg["id"] == 3 {
                break msg;
            }
        };
        assert_eq!(read_reply["ok"], true, "read_reply={read_reply}");
        assert_eq!(read_reply["data"], "hello web ide\n");
        ws.close(None).await.ok();

        // A reloaded page (a new socket for the same window) gets the project it still has open.
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.expect("ws reconnect");
        ws.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let ready: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(ready["type"], "ready");
        ws.send(WsMessage::Text(
            json!({ "type": "invoke", "id": 4, "cmd": "window_take_launch", "args": {} }).to_string().into(),
        ))
        .await
        .unwrap();
        let relaunch = loop {
            let msg: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if msg["type"] == "response" && msg["id"] == 4 {
                break msg;
            }
        };
        assert_eq!(relaunch["data"]["project"].as_str(), Some(launch_project.as_str()));

        ws.close(None).await.ok();
        server.shutdown().await;
    }

    #[tokio::test]
    async fn token_authentication_guards_page_and_websocket() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("secret-token-123".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        // Health stays open for readiness probes.
        let (status, _, _) = http_get(server.addr, "/api/health", &[]).await;
        assert_eq!(status, 200);
        // Unauthenticated entry returns 401 login page.
        let (status, _, _) = http_get(server.addr, "/", &[]).await;
        assert_eq!(status, 401);
        // Valid query token sets cookie and redirects cleanly without token in URL.
        let (status, headers, _) = http_get(server.addr, "/?token=secret-token-123", &[]).await;
        assert_eq!(status, 302);
        assert_eq!(headers.get("location").map(String::as_str), Some("/"));
        assert!(headers.get("set-cookie").unwrap().contains("openidea_token=secret-token-123"));

        // Bearer token authorizes entry HTML.
        let (status, _, html) = http_get(server.addr, "/", &[("Authorization", "Bearer secret-token-123")]).await;
        assert_eq!(status, 200);
        assert!(html.contains(WEB_META_TAG));

        server.shutdown().await;
    }

    async fn http_post(addr: SocketAddr, path: &str, body: &str) -> (u16, HashMap<String, String>, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8(buf).unwrap();
        let (head, resp_body) = text.split_once("\r\n\r\n").unwrap();
        let mut lines = head.split("\r\n");
        let status: u16 = lines.next().unwrap().split_whitespace().nth(1).unwrap().parse().unwrap();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        (status, headers, resp_body.to_owned())
    }

    #[tokio::test]
    async fn username_password_login_issues_session_cookie() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("server-token".into()),
                credentials: Some(WebCredentials { username: "user".into(), password: "user".into() }),
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        // Unauthenticated entry shows the sign-in form.
        let (status, _, html) = http_get(server.addr, "/", &[]).await;
        assert_eq!(status, 401);
        assert!(html.contains("name=\"username\""));

        // Wrong password is rejected.
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"nope"}"#).await;
        assert_eq!(status, 401);

        // Correct credentials issue the per-run session credential, not the fixed token,
        // as a long-lived HttpOnly cookie.
        let (status, headers, body) =
            http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 200, "body={body}");
        let cookie = headers.get("set-cookie").unwrap();
        assert!(!cookie.contains("openidea_token=server-token"), "cookie={cookie}");
        assert!(cookie.contains("Max-Age="), "cookie={cookie}");
        assert!(cookie.contains("HttpOnly"), "cookie={cookie}");
        let session =
            cookie.split(';').find_map(|part| part.trim().strip_prefix("openidea_token=")).unwrap().to_owned();

        // The issued session cookie alone authorizes the entry page.
        let (status, _, html) = http_get(server.addr, "/", &[("Cookie", &format!("openidea_token={session}"))]).await;
        assert_eq!(status, 200);
        assert!(html.contains(WEB_META_TAG));

        // The legacy token POST still works.
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"token":"server-token"}"#).await;
        assert_eq!(status, 200);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn repeated_failed_logins_are_throttled() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("server-token".into()),
                credentials: Some(WebCredentials { username: "user".into(), password: "user".into() }),
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        for _ in 0..LOGIN_MAX_FAILURES {
            let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"bad"}"#).await;
            assert_eq!(status, 401);
        }
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 429);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn throttle_lockout_includes_retry_after_and_success_resets_counter() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(web_dir.join("assets")).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();
        std::fs::write(web_dir.join("assets").join("app.js"), "window.__APP=1;").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("server-token".into()),
                credentials: Some(WebCredentials { username: "user".into(), password: "user".into() }),
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        // Fewer failures than the lockout, then a successful login clears the counter:
        // one more failure right after stays at 401 instead of locking the user out.
        for _ in 0..(LOGIN_MAX_FAILURES - 1) {
            let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"bad"}"#).await;
            assert_eq!(status, 401);
        }
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 200);
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"bad"}"#).await;
        assert_eq!(status, 401);

        // Lock out from a clean slate and check the Retry-After header.
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 200);
        for _ in 0..LOGIN_MAX_FAILURES {
            let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"bad"}"#).await;
            assert_eq!(status, 401);
        }
        let (status, headers, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"bad"}"#).await;
        assert_eq!(status, 429);
        let retry_after = headers.get("retry-after").expect("Retry-After on 429");
        assert!(retry_after.parse::<u64>().is_ok_and(|v| (1..=60).contains(&v)), "retry-after={retry_after}");

        // Static assets are gated by the same auth as the entry page.
        let (status, _, _) = http_get(server.addr, "/assets/app.js", &[]).await;
        assert_eq!(status, 401);
        let (status, _, _) =
            http_get(server.addr, "/assets/app.js", &[("Cookie", "openidea_token=server-token")]).await;
        assert_eq!(status, 200);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn auth_body_size_is_capped() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("server-token".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        // Oversized Content-Length is rejected before the body is read; the server
        // closes early, so tolerate a connection reset while draining.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let big = format!("{}{}", "{\"username\":\"user\",\"password\":\"", "x".repeat(100 * 1024));
        let mut stream = tokio::net::TcpStream::connect(server.addr).await.unwrap();
        let req = format!(
            "POST /api/auth HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            server.addr,
            big.len(),
            big
        );
        let _ = stream.write_all(req.as_bytes()).await;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.starts_with(b"HTTP/1.1 413") {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => break,
                Err(e) => panic!("read failed: {e}"),
            }
        }
        let head = String::from_utf8_lossy(&buf);
        let status: u16 = head.split_whitespace().nth(1).expect("status line").parse().unwrap();
        assert_eq!(status, 413, "head={head}");

        server.shutdown().await;
    }

    #[tokio::test]
    async fn compresses_large_js_assets_with_gzip() {
        use flate2::read::GzDecoder;
        use std::io::Read as _;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(web_dir.join("assets")).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();
        let original = "export const message = 'hello openidea web';\n".repeat(120);
        std::fs::write(web_dir.join("assets/bundle.js"), &original).unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: None,
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let mut stream = tokio::net::TcpStream::connect(server.addr).await.unwrap();
        let req = format!(
            "GET /assets/bundle.js HTTP/1.1\r\nHost: {}\r\nAccept-Encoding: gzip, deflate\r\nConnection: close\r\n\r\n",
            server.addr
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let sep = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = std::str::from_utf8(&buf[..sep]).unwrap();
        let body = &buf[sep + 4..];
        assert!(head.contains("content-encoding: gzip"), "head={head}");
        assert!(body.len() < original.len() / 5, "expected strong gzip compression");

        let mut decoder = GzDecoder::new(body);
        let mut decoded = String::new();
        decoder.read_to_string(&mut decoded).unwrap();
        assert_eq!(decoded, original);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn emits_channel_end_on_streaming_command_completion_and_error() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        let proj_dir = tmp.path().join("proj");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::create_dir_all(&proj_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: Some(proj_dir),
                trust_project: true,
                auth_token: None,
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/api/ws", server.addr)).await.unwrap();
        ws.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let _ready = ws.next().await.unwrap().unwrap();

        // Command that fails before claiming its channel must still close the channel on the client.
        ws.send(WsMessage::Text(
            json!({
                "type": "invoke",
                "id": 10,
                "cmd": "nonexistent_streaming_cmd",
                "args": { "onEvent": { "$channel": 77 } }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut saw_end = false;
        let mut saw_reply = false;
        while !saw_end || !saw_reply {
            let msg: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if msg["type"] == "channelEnd" && msg["id"] == 77 {
                saw_end = true;
            } else if msg["type"] == "response" && msg["id"] == 10 {
                saw_reply = true;
            }
        }
        assert!(saw_end && saw_reply);

        ws.close(None).await.ok();
        server.shutdown().await;
    }

    #[tokio::test]
    async fn validates_same_origin_and_rejects_cross_origin_websocket() {
        assert!(is_same_origin(None, Some("localhost:8080"), None));
        assert!(is_same_origin(Some("http://localhost:8080"), Some("localhost:8080"), None));
        assert!(is_same_origin(Some("https://ide.example.com"), Some("ide.example.com:443"), None));
        assert!(is_same_origin(Some("https://proxy.example.com"), Some("127.0.0.1:8080"), Some("proxy.example.com")));
        assert!(!is_same_origin(Some("https://evil.example"), Some("localhost:8080"), None));
        assert!(!is_same_origin(Some("null"), Some("localhost:8080"), None));

        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: None,
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let (status, _, _) = http_get(
            server.addr,
            "/api/ws",
            &[
                ("Connection", "Upgrade"),
                ("Upgrade", "websocket"),
                ("Sec-WebSocket-Version", "13"),
                ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
                ("Origin", "https://evil.example"),
            ],
        )
        .await;
        assert_eq!(status, 403);

        server.shutdown().await;
    }

    /// The status of `GET path` with the header `Host: host`.
    async fn status_for_host(addr: SocketAddr, path: &str, host: &str, extra: &str) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        String::from_utf8_lossy(&buf).split_whitespace().nth(1).unwrap().parse().unwrap()
    }

    #[tokio::test]
    async fn without_authentication_only_known_host_names_are_answered() {
        let start_with = async |auth_token: Option<String>, home: &Path| {
            let web_dir = home.join("dist");
            std::fs::create_dir_all(&web_dir).unwrap();
            std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>")
                .unwrap();
            let config = WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token,
                credentials: None,
                allowed_hosts: parse_allowed_hosts("IDE.example.com").unwrap(),
            };
            start(config, home.join("home")).await.unwrap()
        };
        let tmp = tempfile::tempdir().unwrap();
        let server = start_with(None, tmp.path()).await;
        let port = server.addr.port();
        for host in ["localhost", "LOCALHOST:9000", "192.168.1.20:8080", "[::1]:8080", "ide.example.com"] {
            assert_eq!(status_for_host(server.addr, "/", host, "").await, 200, "{host}");
        }
        // A page of another site whose name now resolves to this machine is same-origin with the server.
        let evil = format!("evil.example:{port}");
        assert_eq!(status_for_host(server.addr, "/", &evil, "").await, 403);
        let upgrade = format!(
            "Origin: http://{evil}\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        );
        assert_eq!(status_for_host(server.addr, "/api/ws", &evil, &upgrade).await, 403);
        assert_eq!(status_for_host(server.addr, "/", "127.0.0.1.evil.example", "").await, 403);
        assert_eq!(status_for_host(server.addr, "/api/health", &evil, "").await, 200);
        server.shutdown().await;

        // With a token the name does not matter: the page can't have the credential.
        let tmp = tempfile::tempdir().unwrap();
        let server = start_with(Some("secret-token-123".into()), tmp.path()).await;
        assert_eq!(
            status_for_host(server.addr, "/", "other.example", "Authorization: Bearer secret-token-123\r\n").await,
            200
        );
        server.shutdown().await;
    }

    #[test]
    fn allowed_hosts_are_names_without_a_port() {
        assert_eq!(parse_allowed_hosts("ide.example.com, Box:8443").unwrap(), ["ide.example.com", "box"]);
        for bad in ["", " , ", "https://ide.example.com", "*.example.com", "a b"] {
            assert!(parse_allowed_hosts(bad).is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn supersedes_previous_tab_on_same_window_without_affecting_other_windows() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: None,
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let url = format!("ws://{}/api/ws", server.addr);
        let (mut ws1, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        ws1.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let ready1: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(ready1["type"], "ready");

        // Opening a different window label on the same server does not displace "main".
        let (mut ws_other, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        ws_other.send(WsMessage::Text(json!({ "type": "hello", "window": "web-2" }).to_string().into())).await.unwrap();
        let ready_other: Value =
            serde_json::from_str(&ws_other.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(ready_other["type"], "ready");

        // Opening a second tab on the SAME window ("main") displaces ws1 with "superseded".
        let (mut ws2, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        ws2.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let ready2: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(ready2["type"], "ready");

        let displaced: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(displaced["type"], "superseded");

        // ws_other ("web-2") still answers pings normally.
        ws_other.send(WsMessage::Text(json!({ "type": "ping" }).to_string().into())).await.unwrap();
        let pong: Value = serde_json::from_str(&ws_other.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(pong["type"], "pong");

        ws2.close(None).await.ok();
        ws_other.close(None).await.ok();
        server.shutdown().await;
    }

    #[tokio::test]
    async fn password_sign_in_is_off_without_credentials() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: false,
                auth_token: Some("server-token".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        // The entry page asks for the token, not a username and password.
        let (status, _, html) = http_get(server.addr, "/", &[]).await;
        assert_eq!(status, 401);
        assert!(html.contains("name=\"token\""));
        assert!(!html.contains("name=\"username\""));

        // No username and password gets in, not even the old built-in default.
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 401);
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"","password":""}"#).await;
        assert_eq!(status, 401);
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"token":"server-token"}"#).await;
        assert_eq!(status, 200);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn repeated_wrong_query_tokens_are_throttled() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: false,
                auth_token: Some("server-token".into()),
                credentials: Some(WebCredentials { username: "user".into(), password: "user".into() }),
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        for _ in 0..(LOGIN_MAX_FAILURES - 1) {
            let (status, _, _) = http_get(server.addr, "/?token=wrong", &[]).await;
            assert_eq!(status, 401);
        }
        // The final failure trips the lock: the token-carrying GET itself gets 429.
        let (status, headers, _) = http_get(server.addr, "/?token=wrong", &[]).await;
        assert_eq!(status, 429);
        let retry_after = headers.get("retry-after").expect("Retry-After on 429");
        assert!(retry_after.parse::<u64>().is_ok_and(|v| (1..=60).contains(&v)), "retry-after={retry_after}");

        // While locked, even the correct password is refused for the window.
        let (status, _, _) = http_post(server.addr, "/api/auth", r#"{"username":"user","password":"user"}"#).await;
        assert_eq!(status, 429);

        // A further token-carrying GET on a static path is also refused with 429 + Retry-After.
        let (status, headers, _) = http_get(server.addr, "/assets/app.js?token=wrong", &[]).await;
        assert_eq!(status, 429);
        let retry_after = headers.get("retry-after").expect("Retry-After on 429");
        assert!(retry_after.parse::<u64>().is_ok_and(|v| (1..=60).contains(&v)), "retry-after={retry_after}");

        // A correct token still passes even while locked.
        let (status, _, _) = http_get(server.addr, "/?token=server-token", &[]).await;
        assert_eq!(status, 302);

        // Plain navigation without a token never counted and still gets the login page.
        let (status, _, _) = http_get(server.addr, "/", &[]).await;
        assert_eq!(status, 401);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn scopes_auth_cookie_path_and_sets_secure_behind_https_proxy() {
        assert_eq!(cookie_scope_path("/"), "/");
        assert_eq!(cookie_scope_path("/user/proj/r/session/1/"), "/user/proj/r/session/1/");
        assert_eq!(cookie_scope_path("/user/proj/r/session/1/api/auth"), "/user/proj/r/session/1/");

        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("tok-abc".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let (status, headers, _) =
            http_get(server.addr, "/user/proj/r/session/42/?token=tok-abc", &[("X-Forwarded-Proto", "https")]).await;
        assert_eq!(status, 302);
        let cookie = headers.get("set-cookie").unwrap();
        assert!(cookie.contains("Path=/user/proj/r/session/42/"), "cookie={cookie}");
        assert!(cookie.contains("; Secure"), "cookie={cookie}");
        assert!(cookie.contains("HttpOnly"), "cookie={cookie}");

        server.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_closes_idle_keep_alive_and_websocket_connections() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("dist");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html><head></head><body>ok</body></html>").unwrap();

        let server1 = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                base_path: None,
                web_dir: web_dir.clone(),
                project: None,
                trust_project: true,
                auth_token: Some("token-run-1".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir.clone(),
        )
        .await
        .unwrap();
        let port = server1.addr.port();

        // Keep an HTTP/1.1 keep-alive connection open to server1 (mirrors a browser's connection pool).
        let mut keep_alive = tokio::net::TcpStream::connect(server1.addr).await.unwrap();
        let req = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {AUTH_COOKIE_NAME}=token-run-1\r\nConnection: keep-alive\r\n\r\n"
        );
        keep_alive.write_all(req.as_bytes()).await.unwrap();
        let mut buf = [0u8; 4096];
        let n = keep_alive.read(&mut buf).await.unwrap();
        let resp = String::from_utf8_lossy(&buf[..n]);
        assert!(resp.starts_with("HTTP/1.1 200"), "first request on keep-alive should succeed: {resp}");

        // Also hold an active WebSocket connection to server1.
        let mut ws_req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(format!(
            "ws://127.0.0.1:{port}/api/ws"
        ))
        .unwrap();
        ws_req.headers_mut().insert(header::COOKIE, HeaderValue::from_static("openidea_token=token-run-1"));
        let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();

        server1.shutdown().await;

        // The idle keep-alive TCP socket must be closed by shutdown so a browser cannot reuse it
        // against the stopped instance after a restart on the same port.
        let eof = tokio::time::timeout(Duration::from_secs(2), keep_alive.read(&mut buf)).await.unwrap();
        assert!(matches!(eof, Ok(0) | Err(_)), "keep-alive socket should be closed after shutdown, got {eof:?}");

        // The active WebSocket must also terminate on shutdown.
        let ws_end = tokio::time::timeout(Duration::from_secs(2), ws.next()).await.unwrap();
        assert!(
            matches!(ws_end, None | Some(Ok(WsMessage::Close(_))) | Some(Err(_))),
            "websocket should close after shutdown, got {ws_end:?}"
        );

        // Restarting on the same port with a new token works cleanly even when the client still sends the old cookie.
        let server2 = start(
            WebServerConfig {
                host: "127.0.0.1".into(),
                port,
                base_path: None,
                web_dir,
                project: None,
                trust_project: true,
                auth_token: Some("token-run-2".into()),
                credentials: None,
                allowed_hosts: Vec::new(),
            },
            home_dir,
        )
        .await
        .unwrap();

        let (status, headers, _) =
            http_get(server2.addr, "/?token=token-run-2", &[("Cookie", "openidea_token=token-run-1")]).await;
        assert_eq!(status, 302);
        assert!(headers.get("set-cookie").is_some_and(|c| c.contains("openidea_token=token-run-2")));

        // Even with an already-valid cookie, a valid ?token= URL still redirects to strip the token from the address bar.
        let (status, _, _) =
            http_get(server2.addr, "/?token=token-run-2", &[("Cookie", "openidea_token=token-run-2")]).await;
        assert_eq!(status, 302);

        server2.shutdown().await;
    }

    /// A client that finishes Hello and then stops reading must be disconnected once the
    /// outbound byte budget is full. The subscription is dropped and an in-flight request
    /// is cancelled. Queueing past that budget means the session is still unbounded.
    #[tokio::test]
    async fn stopped_reader_is_unsubscribed_within_the_outbound_byte_budget() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let budget_slots = WS_WRITE_SLOTS;
        let started = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut dispatcher = Dispatcher::default();
        {
            let started = started.clone();
            let cancelled = cancelled.clone();
            dispatcher.add("block_until_cancel", crate::catalogue::TrustClass::Always, move |call| {
                let started = started.clone();
                let cancelled = cancelled.clone();
                async move {
                    let id = call.arg::<ide_core::RequestId>("request")?;
                    let token = call.host.begin_request(id);
                    started.store(true, Ordering::Release);
                    token.cancelled().await;
                    cancelled.store(true, Ordering::Release);
                    Ok(())
                }
            });
        }

        let tmp = tempfile::tempdir().unwrap();
        let hub = Arc::new(WebEventHub::default());
        let host = Arc::new(Host::new(HostConfig {
            sink_for: Box::new({
                let hub = hub.clone();
                move |window| hub.sink_for(window.to_owned())
            }),
            ..HostConfig::for_test(tmp.path())
        }));
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let state = Arc::new(ServerState {
            host,
            dispatcher,
            shell: Arc::new(commands::WebShellState::new(tmp.path(), None, false)),
            hub: hub.clone(),
            web_dir: tmp.path().to_path_buf(),
            base_path: None,
            auth_token: None,
            credentials: None,
            allowed_hosts: Vec::new(),
            login_attempts: LoginAttempts::default(),
            session: "test-session".into(),
            instance: "test-instance".into(),
            shutdown: shutdown_rx,
        });

        // Small buffer: the writer blocks as soon as the client stops reading, so further
        // events sit in the session queue instead of draining.
        let (client_io, server_io) = tokio::io::duplex(64);
        let session = tokio::spawn(serve_ws_session(server_io, state.clone()));
        let mut client = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;

        tokio::time::timeout(Duration::from_secs(5), async {
            client
                .send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into()))
                .await
                .unwrap();
            let ready = next_text(&mut client).await;
            let ready: Value = serde_json::from_str(&ready).unwrap();
            assert_eq!(ready["type"], "ready");
            client
                .send(WsMessage::Text(
                    json!({
                        "type": "invoke",
                        "id": 1,
                        "cmd": "block_until_cancel",
                        "args": { "request": 7 }
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
        })
        .await
        .expect("websocket hello");

        tokio::time::timeout(Duration::from_secs(5), async {
            while !started.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("request started");
        assert_eq!(window_subscribers(&hub, "main"), 1);

        // Stop reading. Hold the socket open so the server is not told the client left.
        let sent = tokio::time::timeout(Duration::from_secs(5), async {
            let mut sent = 0usize;
            loop {
                if window_subscribers(&hub, "main") == 0 {
                    return sent;
                }
                hub.emit(
                    Some("main"),
                    IdeEvent::Notify {
                        level: ide_core::event::NotifyLevel::Info,
                        title: "tick".into(),
                        body: Some("x".repeat(128)),
                    },
                );
                sent += 1;
                if sent > budget_slots + 1 {
                    return sent;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("event flood");

        assert_eq!(
            window_subscribers(&hub, "main"),
            0,
            "still subscribed after {sent} events; budget is {budget_slots} slots"
        );
        assert!(sent <= budget_slots + 1, "queued {sent} events past the {budget_slots}-slot outbound budget");
        tokio::time::timeout(Duration::from_secs(2), async {
            while !cancelled.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("in-flight request cancelled");
        tokio::time::timeout(Duration::from_secs(2), session).await.expect("session ended").unwrap();
        drop(client);
        drop(shutdown_tx);
    }

    fn window_subscribers(hub: &WebEventHub, window: &str) -> usize {
        hub.subscribers.read().get(window).map(|list| list.len()).unwrap_or(0)
    }

    async fn next_text<S>(client: &mut WebSocketStream<S>) -> String
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        loop {
            match client.next().await.unwrap().unwrap() {
                WsMessage::Text(text) => return text.to_string(),
                WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
                other => panic!("expected a text frame, got {other:?}"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn write_progress_timeout_fires_when_no_bytes_are_accepted() {
        use tokio::io::AsyncWriteExt;

        let (_client, server) = tokio::io::duplex(1);
        let mut writer = WriteProgress::new(server, Duration::from_secs(10));
        let started = tokio::time::Instant::now();
        let error = writer.write_all(&[0u8; 64]).await.unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= WS_WRITE_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn write_progress_timeout_allows_a_frame_that_keeps_making_progress() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        const CHUNK: usize = 64 * 1024;
        let (mut client, server) = tokio::io::duplex(CHUNK);
        let payload = vec![b'x'; 8 * CHUNK];
        let len = payload.len();
        let write = tokio::spawn(async move {
            let mut writer = WriteProgress::new(server, Duration::from_secs(1));
            writer.write_all(&payload).await.unwrap();
            writer.flush().await.unwrap();
        });
        let mut received = vec![0u8; len];
        for chunk in received.chunks_mut(CHUNK) {
            tokio::time::sleep(Duration::from_millis(200)).await;
            client.read_exact(chunk).await.unwrap();
        }
        write.await.unwrap();
        assert_eq!(received, vec![b'x'; len]);
    }

    /// The sink web mode gives a window.
    fn sink_under_test(hub: &Arc<WebEventHub>) -> SharedSink {
        WebEventHub::window_sinks(hub, tokio::runtime::Handle::current()).sink("main")
    }

    #[tokio::test]
    async fn a_burst_of_diagnostics_does_not_disconnect_a_slow_browser() {
        const FILES: usize = 5_000;
        let tmp = tempfile::tempdir().unwrap();
        let hub = Arc::new(WebEventHub::default());
        let host = Arc::new(Host::new(HostConfig::for_test(tmp.path())));
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let state = Arc::new(ServerState {
            host,
            dispatcher: Dispatcher::default(),
            shell: Arc::new(commands::WebShellState::new(tmp.path(), None, false)),
            hub: hub.clone(),
            web_dir: tmp.path().to_path_buf(),
            base_path: None,
            auth_token: None,
            credentials: None,
            allowed_hosts: Vec::new(),
            login_attempts: LoginAttempts::default(),
            session: "test-session".into(),
            instance: "test-instance".into(),
            shutdown: shutdown_rx,
        });

        let (client_io, server_io) = tokio::io::duplex(64);
        let session = tokio::spawn(serve_ws_session(server_io, state));
        let mut client = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        client.send(WsMessage::Text(json!({ "type": "hello", "window": "main" }).to_string().into())).await.unwrap();
        let ready: Value = serde_json::from_str(&next_text(&mut client).await).unwrap();
        assert_eq!(ready["type"], "ready");

        let sink = sink_under_test(&hub);
        for file in 0..FILES {
            sink.emit(IdeEvent::Diagnostics {
                path: format!("/p/{file}.rs").as_str().into(),
                source: "rust-analyzer".into(),
                items: Vec::new(),
            });
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(window_subscribers(&hub, "main"), 1, "a client that is only slow was disconnected");

        let mut received = HashSet::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while received.len() < FILES {
                let message: Value = serde_json::from_str(&next_text(&mut client).await).unwrap();
                if message["type"] != "event" {
                    continue;
                }
                let event: IdeEvent = serde_json::from_value(message["event"].clone()).unwrap();
                if let IdeEvent::Diagnostics { path, .. } = event {
                    received.insert(path);
                }
            }
        })
        .await
        .expect("diagnostics of every file");
        drop(client);
        drop(shutdown_tx);
        session.abort();
    }
}

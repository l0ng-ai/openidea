//! The HTTP side: one endpoint, `/mcp`, on the loopback interface.

use crate::discovery::Discovery;
use crate::{CancellationToken, PROJECT_HEADER, ToolRegistry, protocol};
use bytes::Bytes;
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{Value, json};
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio::task::{JoinError, JoinHandle};
use tokio_util::sync::DropGuard;

/// Largest request body.
const MAX_BODY: usize = 8 << 20;
/// A call still running after this long is answered on an event stream (when the client
/// takes one), so that it can take as long as it needs: clients give up on a POST whose
/// response has not started (Claude Code after a minute).
#[cfg(not(test))]
const STREAM_AFTER: Duration = Duration::from_secs(1);
#[cfg(test)]
const STREAM_AFTER: Duration = Duration::from_millis(100);
/// How often a streamed call reports that it is still running: progress notifications reset
/// the client's idle timeout (Claude Code's is five minutes).
#[cfg(not(test))]
const HEARTBEAT: Duration = Duration::from_secs(15);
#[cfg(test)]
const HEARTBEAT: Duration = Duration::from_millis(100);

type Handled = Result<Option<Value>, Value>;
type Body = Either<Full<Bytes>, EventStream>;

enum Registry {
    Project(Arc<dyn ToolRegistry>),
    Private(Arc<dyn crate::SessionTools>),
}

struct Shared {
    registry: Registry,
    forwarded_ports: Arc<std::sync::RwLock<Vec<u16>>>,
    token: String,
    /// The address listened on (`0.0.0.0` / `::`: every address).
    address: IpAddr,
    port: u16,
    requests: protocol::Requests,
    clients: Arc<Clients>,
    cancel: CancellationToken,
}

/// Who uses the server: the requests being answered and the event streams held open. A client
/// that crashes counts out like one that leaves, since its connections close with it.
struct Clients(Mutex<Use>);

struct Use {
    now: usize,
    /// When the last one left, or the server started.
    left: Instant,
}

impl Clients {
    fn new() -> Self {
        Self(Mutex::new(Use { now: 0, left: Instant::now() }))
    }

    fn enter(self: &Arc<Self>) -> Client {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).now += 1;
        Client(self.clone())
    }
}

/// One use of the server, which lasts until it is dropped.
struct Client(Arc<Clients>);

impl Drop for Client {
    fn drop(&mut self) {
        let mut clients = self.0.0.lock().unwrap_or_else(PoisonError::into_inner);
        clients.now -= 1;
        clients.left = Instant::now();
    }
}

/// The running server. Stopping it (or dropping it) closes the port and
/// removes its discovery file.
pub struct McpServer {
    forwarded_ports: Arc<std::sync::RwLock<Vec<u16>>>,
    address: IpAddr,
    port: u16,
    /// Why the port asked for in [`ServerOptions::port`] was not used.
    port_unavailable: Option<String>,
    token: String,
    discovery: Option<PathBuf>,
    shutdown: watch::Sender<bool>,
    clients: Arc<Clients>,
    cancel: CancellationToken,
}

/// How [`McpServer::start_with`] listens.
#[derive(Clone, Debug, Default)]
pub struct ServerOptions {
    /// The address to listen on; `None`: `127.0.0.1`, this computer only. Another address of
    /// this computer, or `0.0.0.0` / `::` for every address, lets other computers connect.
    pub address: Option<IpAddr>,
    /// Listen on `<address>:<port>`. When it can't be bound (in use, or reserved by the
    /// system), a free port is taken instead and [`McpServer::port_unavailable`] says why.
    /// `None`: a free port.
    pub port: Option<u16>,
    /// The bearer token; `None`: a new one.
    pub token: Option<String>,
}

impl McpServer {
    /// Starts listening on `runtime`, and writes the discovery file at `discovery` if
    /// given. `options` choose the address, the port and the token; by default
    /// `127.0.0.1:<random port>` with a new token.
    pub fn start_with(
        registry: Arc<dyn ToolRegistry>,
        discovery: Option<PathBuf>,
        runtime: &tokio::runtime::Handle,
        options: ServerOptions,
    ) -> std::io::Result<Self> {
        Self::listen(Registry::Project(registry), discovery, runtime, options)
    }

    /// A session-authenticated loopback listener, absent from IDE server discovery.
    pub fn start_private(
        tools: Arc<dyn crate::SessionTools>,
        runtime: &tokio::runtime::Handle,
    ) -> std::io::Result<Self> {
        Self::listen(Registry::Private(tools), None, runtime, ServerOptions::default())
    }

    pub fn accept_forwarded_port(&self, port: u16) {
        let mut ports = self.forwarded_ports.write().unwrap();
        ports.push(port);
    }

    pub fn remove_forwarded_port(&self, port: u16) {
        let mut ports = self.forwarded_ports.write().unwrap();
        if let Some(i) = ports.iter().position(|p| *p == port) {
            ports.swap_remove(i);
        }
    }

    fn listen(
        registry: Registry,
        discovery: Option<PathBuf>,
        runtime: &tokio::runtime::Handle,
        options: ServerOptions,
    ) -> std::io::Result<Self> {
        let address = options.address.unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let bind = |port: u16| {
            std::net::TcpListener::bind(SocketAddr::new(address, port))
                .map_err(|e| std::io::Error::new(e.kind(), format!("{}: {e}", SocketAddr::new(address, port))))
        };
        let (listener, port_unavailable) = match options.port {
            Some(port) => match bind(port) {
                Ok(listener) => (listener, None),
                Err(e) => {
                    tracing::warn!("MCP server: port {port} unavailable ({e}); taking a free one");
                    (bind(0)?, Some(format!("port {port}: {e}")))
                }
            },
            None => (bind(0)?, None),
        };
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let token = match options.token {
            Some(token) => token,
            None => new_token()?,
        };
        let listener = {
            let _entered = runtime.enter();
            tokio::net::TcpListener::from_std(listener)?
        };
        if let Some(path) = &discovery {
            let info = Discovery {
                address: local_address(address),
                port,
                token: token.clone(),
                pid: std::process::id(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
            };
            info.write(path)?;
        }
        let (shutdown, stopped) = watch::channel(false);
        let cancel = CancellationToken::new();
        let forwarded_ports = Arc::<std::sync::RwLock<Vec<u16>>>::default();
        let clients = Arc::new(Clients::new());
        let shared = Arc::new(Shared {
            forwarded_ports: forwarded_ports.clone(),
            registry,
            token: token.clone(),
            address,
            port,
            requests: Default::default(),
            clients: clients.clone(),
            cancel: cancel.clone(),
        });
        runtime.spawn(accept(listener, shared, stopped));
        tracing::info!("MCP server on {}", SocketAddr::new(address, port));
        Ok(Self { forwarded_ports, address, port, port_unavailable, token, discovery, shutdown, clients, cancel })
    }

    /// The address listened on (`0.0.0.0` / `::`: every address).
    pub fn address(&self) -> IpAddr {
        self.address
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Why the port of [`ServerOptions::port`] is not the one listened on.
    pub fn port_unavailable(&self) -> Option<&str> {
        self.port_unavailable.as_deref()
    }

    /// The bearer token of this run.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// The endpoint URL for `project`, at the address a client on this computer connects to.
    pub fn url(&self, project: &Path) -> String {
        crate::endpoint_url_at(local_address(self.address), self.port, project)
    }

    /// How long no client has used the server; `None` while one does.
    pub fn idle_for(&self) -> Option<Duration> {
        let clients = self.clients.0.lock().unwrap_or_else(PoisonError::into_inner);
        (clients.now == 0).then(|| clients.left.elapsed())
    }

    pub fn stop(self) {}
}

/// The address a client on this computer connects to for a server listening on `address`:
/// loopback for every address (`0.0.0.0` / `::`), else `address` itself.
pub fn local_address(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V4(a) if a.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(a) if a.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        a => a,
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.cancel.cancel();
        let _ = self.shutdown.send(true);
        if let Some(path) = &self.discovery {
            Discovery::remove_server(path, self.port);
        }
    }
}

pub fn new_token() -> std::io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

async fn accept(listener: tokio::net::TcpListener, shared: Arc<Shared>, mut stopped: watch::Receiver<bool>) {
    loop {
        let stream = tokio::select! {
            _ = stopped.changed() => return,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(e) => {
                    tracing::warn!("MCP server accept: {e}");
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                }
            },
        };
        let (shared, mut stopped) = (shared.clone(), stopped.clone());
        tokio::spawn(async move {
            let scope = match new_token() {
                Ok(scope) => scope,
                Err(_) => return,
            };
            let service = hyper::service::service_fn(move |req| serve(req, shared.clone(), scope.clone()));
            let conn = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(stream), service);
            tokio::pin!(conn);
            tokio::select! {
                result = conn.as_mut() => {
                    if let Err(e) = result {
                        tracing::debug!("MCP connection: {e}");
                    }
                }
                _ = stopped.changed() => {}
            }
        });
    }
}

async fn serve(req: Request<Incoming>, shared: Arc<Shared>, scope: String) -> Result<Response<Body>, Infallible> {
    Ok(respond(req, &shared, scope).await)
}

type Reply = Response<Body>;

async fn respond(req: Request<Incoming>, shared: &Arc<Shared>, scope: String) -> Reply {
    if req.uri().path() != "/mcp" {
        return plain(StatusCode::NOT_FOUND, "not found: the endpoint is /mcp");
    }
    if !local_request(req.headers(), shared.address, shared.port, &shared.forwarded_ports.read().unwrap()) {
        return plain(StatusCode::FORBIDDEN, "requests from web pages are refused");
    }
    let credential = bearer(req.headers()).unwrap_or_default().to_owned();
    let authorized = !credential.is_empty()
        && match &shared.registry {
            Registry::Project(_) => constant_time_eq(credential.as_bytes(), shared.token.as_bytes()),
            Registry::Private(tools) => tools.accepts(&credential),
        };
    if !authorized {
        let mut response = plain(StatusCode::UNAUTHORIZED, "missing or wrong bearer token");
        response.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return response;
    }
    let client = shared.clients.enter();
    if let Some(version) = req.headers().get("mcp-protocol-version")
        && !version.to_str().is_ok_and(|v| protocol::SUPPORTED.contains(&v))
    {
        return plain(StatusCode::BAD_REQUEST, "unsupported MCP-Protocol-Version");
    }
    let streams =
        req.headers().get_all(header::ACCEPT).iter().any(|v| v.to_str().is_ok_and(|v| v.contains("text/event-stream")));
    if req.method() == Method::GET
        && streams
        && let Registry::Project(registry) = &shared.registry
        && let Some(mut changes) = registry.tool_changes()
    {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        let cancel = shared.cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tx.closed() => break,
                    changed = changes.changed() => {
                        if changed.is_err() { break; }
                        // A pending invalidation already tells the client to refetch the whole list.
                        let _ = tx.try_send(event(&serde_json::json!({
                            "jsonrpc": "2.0", "method": "notifications/tools/list_changed"
                        })));
                    }
                }
            }
        });
        return stream_response(rx, client);
    }
    if req.method() != Method::POST {
        let mut response = plain(StatusCode::METHOD_NOT_ALLOWED, "only POST");
        response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("POST"));
        return response;
    }
    let scope = req.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).unwrap_or(&scope).to_owned();
    let session_nonce = req
        .headers()
        .get(crate::SESSION_NONCE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let project = project_of(&req);
    let body = match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(body) => body.to_bytes(),
        Err(e) => return plain(StatusCode::PAYLOAD_TOO_LARGE, &format!("request body: {e}")),
    };
    let message = serde_json::from_slice::<Value>(&body).ok();
    let initializing = message.as_ref().is_some_and(|m| m.get("method").and_then(|v| v.as_str()) == Some("initialize"));
    let id = message.as_ref().and_then(|m| m.get("id")).cloned().unwrap_or(Value::Null);
    let progress_token = message.as_ref().and_then(|m| m.pointer("/params/_meta/progressToken")).cloned();
    let response_scope = scope.clone();

    let shared = shared.clone();
    let cancel = shared.cancel.child_token();
    // Cancels the call when the client goes away (the response is dropped).
    let guard = cancel.clone().drop_guard();
    let mut handled = tokio::task::spawn_blocking(move || {
        let mut scope = scope;
        let endpoint = match &shared.registry {
            Registry::Project(registry) => protocol::Endpoint::Project {
                registry: registry.as_ref(),
                project: project.as_deref(),
                nonce: session_nonce.as_deref(),
            },
            Registry::Private(tools) => {
                scope = format!("{credential}/{scope}");
                protocol::Endpoint::Private { tools: tools.as_ref(), credential: &credential }
            }
        };
        protocol::handle_body(endpoint, &body, &shared.requests, &scope, cancel)
    });
    if streams && !initializing {
        match tokio::time::timeout(STREAM_AFTER, &mut handled).await {
            Ok(done) => return answer(done, false, &response_scope),
            Err(_) => return event_stream(handled, id, progress_token, guard, client),
        }
    }
    let done = handled.await;
    drop(guard);
    answer(done, initializing, &response_scope)
}

fn answer(handled: Result<Handled, JoinError>, initializing: bool, scope: &str) -> Reply {
    match handled {
        Ok(Ok(Some(reply))) => {
            let mut response = json(StatusCode::OK, &reply);
            if initializing && let Ok(value) = HeaderValue::from_str(scope) {
                response.headers_mut().insert("mcp-session-id", value);
            }
            response
        }
        Ok(Ok(None)) => empty(StatusCode::ACCEPTED),
        Ok(Err(parse_error)) => json(StatusCode::BAD_REQUEST, &parse_error),
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &format!("the request failed: {e}")),
    }
}

/// Answers a call that is still running on an event stream: a progress notification every
/// [`HEARTBEAT`] while it runs (a comment when the client gave no progress token), then its
/// answer. The call is cancelled as soon as the client goes away.
fn event_stream(
    mut handled: JoinHandle<Handled>,
    id: Value,
    token: Option<Value>,
    guard: DropGuard,
    client: Client,
) -> Reply {
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(4);
    tokio::spawn(async move {
        let _guard = guard;
        let started = tokio::time::Instant::now();
        let mut beat = tokio::time::interval_at(started + HEARTBEAT, HEARTBEAT);
        loop {
            tokio::select! {
                done = &mut handled => {
                    let reply = match done {
                        Ok(Ok(Some(reply)) | Err(reply)) => reply,
                        Ok(Ok(None)) => return,
                        Err(e) => protocol::error_response(id, -32603, &format!("the request failed: {e}")),
                    };
                    let _ = tx.send(event(&reply)).await;
                    return;
                }
                _ = beat.tick() => {
                    let elapsed = started.elapsed();
                    let still_running = match &token {
                        Some(token) => event(&json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/progress",
                            "params": {
                                "progressToken": token,
                                "progress": elapsed.as_secs_f64(),
                                "message": format!("running for {}s", elapsed.as_secs()),
                            },
                        })),
                        None => Bytes::from_static(b": running\n\n"),
                    };
                    if tx.send(still_running).await.is_err() {
                        return;
                    }
                }
                _ = tx.closed() => return,
            }
        }
    });
    stream_response(rx, client)
}

fn stream_response(rx: tokio::sync::mpsc::Receiver<Bytes>, client: Client) -> Reply {
    let mut response = Response::new(Either::Right(EventStream { events: rx, _client: client }));
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

/// One server-sent event carrying a JSON-RPC message.
fn event(message: &Value) -> Bytes {
    Bytes::from(format!("event: message\ndata: {message}\n\n"))
}

/// A `text/event-stream` body, written by a task. It is dropped when the client goes away.
struct EventStream {
    events: tokio::sync::mpsc::Receiver<Bytes>,
    _client: Client,
}

impl hyper::body::Body for EventStream {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.get_mut().events.poll_recv(cx).map(|data| data.map(|data| Ok(Frame::data(data))))
    }
}

/// No `Origin` other than this server's own, and a `Host` naming this server by IP address
/// (loopback, the address listened on, or any when listening on every address) or as
/// `localhost`: never another host name, so a web page (DNS rebinding) can't reach the tools
/// even before the token check.
fn local_request(headers: &HeaderMap, address: IpAddr, port: u16, forwarded: &[u16]) -> bool {
    let ours = |authority: &str| {
        authority.eq_ignore_ascii_case(&format!("localhost:{port}"))
            || authority.parse::<SocketAddr>().is_ok_and(|a| {
                (a.port() == port && (a.ip().is_loopback() || a.ip() == address || address.is_unspecified()))
                    || (a.ip().is_loopback() && forwarded.contains(&a.port()))
            })
    };
    let host_ok = headers.get(header::HOST).is_none_or(|h| h.to_str().is_ok_and(ours));
    let origin_ok = headers.get(header::ORIGIN).is_none_or(|o| {
        o.to_str()
            .is_ok_and(|o| o.strip_prefix("http://").is_some_and(|authority| ours(authority.trim_end_matches('/'))))
    });
    host_ok && origin_ok
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim().split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim()).filter(|s| !s.is_empty())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The project the request names: the header (UTF-8), else `?project=` (percent-encoded).
fn project_of(req: &Request<Incoming>) -> Option<String> {
    if let Some(value) = req.headers().get(PROJECT_HEADER) {
        return String::from_utf8(value.as_bytes().to_vec()).ok();
    }
    req.uri().query()?.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == "project").then(|| {
            let value = value.replace('+', " ");
            percent_encoding::percent_decode_str(&value).decode_utf8_lossy().into_owned()
        })
    })
}

fn plain(status: StatusCode, text: &str) -> Reply {
    let mut response = Response::new(Either::Left(Full::new(Bytes::from(text.to_owned()))));
    *response.status_mut() = status;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    response
}

fn json(status: StatusCode, value: &Value) -> Reply {
    let mut response = Response::new(Either::Left(Full::new(Bytes::from(value.to_string()))));
    *response.status_mut() = status;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

fn empty(status: StatusCode) -> Reply {
    let mut response = Response::new(Either::Left(Full::new(Bytes::new())));
    *response.status_mut() = status;
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// `slow` sleeps `ms` milliseconds; `wait` runs until it is cancelled, which it records.
    struct Slow(Arc<AtomicBool>);

    impl ToolRegistry for Slow {
        fn projects(&self) -> Vec<PathBuf> {
            vec![PathBuf::from("/project")]
        }
        fn tools(&self, _: &Path) -> Result<Vec<crate::Tool>, String> {
            Ok(Vec::new())
        }
        fn call(
            &self,
            _: &Path,
            name: &str,
            arguments: &str,
            cancel: CancellationToken,
        ) -> Result<String, crate::ToolCallError> {
            if name == "wait" {
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(10));
                }
                self.0.store(true, Ordering::SeqCst);
                return Err(crate::ToolCallError::Failed("cancelled".into()));
            }
            let ms = serde_json::from_str::<Value>(arguments).unwrap()["ms"].as_u64().unwrap();
            std::thread::sleep(Duration::from_millis(ms));
            Ok("done".into())
        }
    }

    fn start() -> (McpServer, Arc<AtomicBool>) {
        let cancelled = Arc::new(AtomicBool::new(false));
        let registry = Arc::new(Slow(cancelled.clone()));
        (
            McpServer::start_with(registry, None, &tokio::runtime::Handle::current(), ServerOptions::default())
                .unwrap(),
            cancelled,
        )
    }

    fn call(name: &str, ms: u64, token: Option<&str>) -> Value {
        let mut params = json!({ "name": name, "arguments": { "ms": ms } });
        if let Some(token) = token {
            params["_meta"] = json!({ "progressToken": token });
        }
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": params })
    }

    async fn send(server: &McpServer, accept: &str, body: &Value) -> tokio::net::TcpStream {
        let body = body.to_string();
        let port = server.port();
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: {accept}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            server.token(),
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        stream
    }

    /// The whole response, lowercased headers and the body as sent (chunked or not).
    async fn exchange(server: &McpServer, accept: &str, body: &Value) -> (String, String) {
        let mut out = String::new();
        send(server, accept, body).await.read_to_string(&mut out).await.unwrap();
        let (head, body) = out.split_once("\r\n\r\n").unwrap();
        (head.to_ascii_lowercase(), body.to_owned())
    }

    fn events(body: &str) -> Vec<Value> {
        body.lines().filter_map(|l| l.strip_prefix("data: ")).map(|d| serde_json::from_str(d).unwrap()).collect()
    }

    const BOTH: &str = "application/json, text/event-stream";

    #[tokio::test(flavor = "multi_thread")]
    async fn long_calls_are_answered_on_an_event_stream_that_reports_progress() {
        let (server, _) = start();

        let (head, body) = exchange(&server, BOTH, &call("slow", 0, Some("p"))).await;
        assert!(head.contains("content-type: application/json"), "{head}");
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["result"]["content"][0]["text"], "done");

        let (head, body) = exchange(&server, BOTH, &call("slow", 450, Some("p"))).await;
        assert!(head.contains("content-type: text/event-stream"), "{head}");
        let messages = events(&body);
        let (answer, progress) = messages.split_last().unwrap();
        assert_eq!(answer["id"], 3);
        assert_eq!(answer["result"]["content"][0]["text"], "done");
        assert!(progress.len() >= 2, "{body}");
        for pair in progress.windows(2) {
            assert!(pair[0]["params"]["progress"].as_f64() < pair[1]["params"]["progress"].as_f64(), "{body}");
        }
        for p in progress {
            assert_eq!((&p["method"], &p["params"]["progressToken"]), (&json!("notifications/progress"), &json!("p")));
        }

        // Without a progress token, comments keep the stream going.
        let (_, body) = exchange(&server, BOTH, &call("slow", 300, None)).await;
        assert!(body.contains(": running"), "{body}");
        assert_eq!(events(&body).len(), 1, "{body}");

        // A client that takes only JSON waits for it.
        let (head, body) = exchange(&server, "application/json", &call("slow", 300, Some("p"))).await;
        assert!(head.contains("content-type: application/json"), "{head}");
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["id"], 3);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_streamed_call_is_cancelled_when_the_client_goes_away() {
        let (server, cancelled) = start();
        let mut stream = send(&server, BOTH, &call("wait", 0, Some("p"))).await;
        let mut head = Vec::new();
        while !String::from_utf8_lossy(&head).contains("\r\n\r\n") {
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0, "the stream ended early");
            head.extend_from_slice(&buf[..n]);
        }
        assert!(String::from_utf8_lossy(&head).to_ascii_lowercase().contains("text/event-stream"));
        drop(stream);
        tokio::time::timeout(Duration::from_secs(10), async {
            while !cancelled.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the call was cancelled");
    }

    #[test]
    fn only_hosts_and_origins_of_this_server_pass() {
        let headers = |pairs: &[(header::HeaderName, &str)]| {
            let mut h = HeaderMap::new();
            for (k, v) in pairs {
                h.insert(k.clone(), HeaderValue::from_str(v).unwrap());
            }
            h
        };
        let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let host = |h: &str, address: IpAddr| local_request(&headers(&[(header::HOST, h)]), address, 80, &[]);
        assert!(local_request(&headers(&[]), loopback, 80, &[]));
        assert!(host("127.0.0.1:80", loopback));
        assert!(host("[::1]:80", loopback));
        assert!(local_request(
            &headers(&[(header::HOST, "localhost:80"), (header::ORIGIN, "http://localhost:80")]),
            loopback,
            80,
            &[]
        ));
        assert!(!host("evil.example:80", loopback));
        assert!(!host("127.0.0.1:81", loopback));

        assert!(
            local_request(&headers(&[(header::HOST, "127.0.0.1:41873")]), loopback, 80, &[41873]),
            "a port an SSH host forwards here"
        );
        assert!(!host("100.92.72.95:41873", loopback));
        assert!(!host("100.92.72.95:80", loopback), "another address of a loopback server");
        assert!(!local_request(&headers(&[(header::ORIGIN, "https://evil.example")]), loopback, 80, &[]));
        assert!(!local_request(&headers(&[(header::ORIGIN, "null")]), loopback, 80, &[]));

        // Listening on one address: that address too, still never a host name.
        let lan: IpAddr = "100.92.72.95".parse().unwrap();
        assert!(host("100.92.72.95:80", lan) && host("127.0.0.1:80", lan));
        assert!(!host("100.92.72.96:80", lan) && !host("evil.example:80", lan));
        // Listening on every address: any IP address, still never a host name.
        let every: IpAddr = "0.0.0.0".parse().unwrap();
        assert!(host("192.168.1.7:80", every) && host("[fe80::1]:80", every));
        assert!(!host("evil.example:80", every) && !host("192.168.1.7:81", every));
        assert!(local_request(
            &headers(&[(header::HOST, "192.168.1.7:80"), (header::ORIGIN, "http://192.168.1.7:80")]),
            every,
            80,
            &[]
        ));
    }

    #[test]
    fn clients_on_this_computer_connect_to_loopback_for_every_address() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(local_address(ip("0.0.0.0")), ip("127.0.0.1"));
        assert_eq!(local_address(ip("::")), ip("::1"));
        assert_eq!(local_address(ip("100.92.72.95")), ip("100.92.72.95"));
    }

    #[test]
    fn bearer_tokens_compare_exactly() {
        let mut h = HeaderMap::new();
        assert_eq!(bearer(&h), None);
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer abc"));
        assert_eq!(bearer(&h), Some("abc"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
        assert_eq!(bearer(&h), None);
        assert_eq!(new_token().unwrap().len(), 64);
    }
}

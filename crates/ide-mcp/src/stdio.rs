//! The stdio bridge: `<app exe> --mcp-stdio [--project <path>]`. MCP clients
//! that start servers as processes (and configurations that must not hold a
//! token) talk newline-delimited JSON-RPC to it; it relays each message to the
//! running IDE's server, found through the discovery file, and starts a server without a
//! window when none runs.

use crate::discovery::Discovery;
use crate::launch::{Launcher, ServerCommand};
use crate::protocol::{METHOD_NOT_FOUND, NOT_OPEN, SERVES_FOLDER, error_response};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Request, StatusCode, header};
use serde_json::Value;
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Clone)]
enum Target {
    Discover {
        path: PathBuf,
        /// Starts a server for a request that finds none.
        launcher: Option<Arc<Launcher>>,
    },
    Private(Discovery),
}

#[derive(Default)]
struct BridgeState {
    /// The server that serves the connection's folder, or the first one when none does. A
    /// server restarted on its port is another one: its entry names another process or token.
    preferred: Option<Discovery>,
    /// The servers there were when `preferred` was picked: one started since may serve the folder.
    picked_among: Vec<Discovery>,
    init_message: Option<Value>,
    initialized_on: HashSet<SocketAddr>,
    /// The server whose event stream is open, or which has none.
    listening: Option<Discovery>,
}

/// Runs the bridge on this process's stdin and stdout until stdin closes.
/// `project` defaults to the current directory. A request that finds no server starts the one
/// of `launch`, if given. Returns the exit code.
pub fn run(discovery: &Path, project: Option<PathBuf>, launch: Option<ServerCommand>) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_default();
    let project = project.map_or_else(|| cwd.clone(), |p| if p.is_absolute() { p } else { cwd.join(p) });
    run_with(discover(discovery, launch), project)
}

fn discover(path: &Path, launch: Option<ServerCommand>) -> Target {
    Target::Discover { path: path.to_owned(), launcher: launch.map(|command| Arc::new(Launcher::new(command))) }
}

/// Runs the stdio bridge pinned to one Swarm endpoint. Missing credentials fail closed.
pub fn run_swarm() -> i32 {
    let port = std::env::var(crate::SWARM_PORT_ENV).ok().and_then(|v| v.parse::<u16>().ok());
    let token = std::env::var(crate::SWARM_TOKEN_ENV).ok().filter(|t| !t.is_empty());
    let (Some(port), Some(token)) = (port, token) else {
        eprintln!("Missing private Swarm MCP connection");
        return 1;
    };
    let endpoint =
        Discovery { address: std::net::Ipv4Addr::LOCALHOST.into(), port, token, pid: 0, version: String::new() };
    run_with(Target::Private(endpoint), PathBuf::new())
}

fn run_with(target: Target, project: PathBuf) -> i32 {
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("openidea --mcp-stdio: {e}");
            return 1;
        }
    };
    let stdin = tokio::io::BufReader::new(tokio::io::stdin());
    match runtime.block_on(bridge_to(target, &project, stdin, tokio::io::stdout())) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("openidea --mcp-stdio: {e}");
            1
        }
    }
}

/// Relays each line of `input` (a JSON-RPC message or batch) to the IDE and
/// writes what it answers, if anything, one message per line to `output`: the
/// answer, and before it the progress notifications of a long call.
pub async fn bridge<R, W>(discovery: &Path, project: &Path, input: R, output: W) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    bridge_to(discover(discovery, None), project, input, output).await
}

/// [`bridge`] that starts the server of `launch` for a request that finds none.
pub async fn launching_bridge<R, W>(
    discovery: &Path,
    launch: ServerCommand,
    project: &Path,
    input: R,
    output: W,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    bridge_to(discover(discovery, Some(launch)), project, input, output).await
}

async fn bridge_to<R, W>(target: Target, project: &Path, input: R, mut output: W) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let scope = crate::server::new_token()?;
    let state = Arc::new(Mutex::new(BridgeState::default()));
    let mut lines = input.lines();
    let mut pending = tokio::task::JoinSet::new();
    // A subscription must follow the chosen server but never hold stdin open on EOF.
    let mut subscription = tokio::task::JoinSet::new();
    let mut dynamic_tools = false;
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let mut eof = false;
    loop {
        if eof && pending.is_empty() && received.is_empty() {
            break;
        }
        let reply = tokio::select! {
            line = lines.next_line(), if !eof => {
                let Some(line) = line? else { eof = true; continue };
                if line.trim().is_empty() { continue; }
                match serde_json::from_str::<Value>(&line) {
                    Ok(message) => {
                        if is_initialize(&message) {
                            state.lock().unwrap().init_message = Some(message.clone());
                        }
                        let (target, project, scope, sent, state) =
                            (target.clone(), project.to_owned(), scope.clone(), sent.clone(), state.clone());
                        pending.spawn(async move {
                            if let Some(reply) = relay(&target, &project, &message, &scope, &sent, &state).await {
                                let _ = sent.send(reply);
                            }
                        });
                        continue;
                    }
                    Err(e) => Some(error_response(Value::Null, -32700, &format!("not JSON: {e}"))),
                }
            }
            Some(message) = received.recv() => Some(message),
            _ = subscription.join_next(), if !subscription.is_empty() => continue,
            done = pending.join_next(), if !pending.is_empty() => {
                if let Some(Err(e)) = done {
                    return Err(std::io::Error::other(e));
                }
                continue;
            }
        };
        if let Some(reply) = reply {
            if let Some(enabled) = reply.pointer("/result/capabilities/tools/listChanged").and_then(Value::as_bool) {
                dynamic_tools = enabled;
            }
            if dynamic_tools
                && !eof
                && let Target::Discover { path, .. } = &target
            {
                let wanted = {
                    let state = state.lock().unwrap();
                    state.preferred.clone().filter(|preferred| state.listening.as_ref() != Some(preferred))
                };
                if let Some(info) = wanted {
                    subscription.shutdown().await;
                    // Establish the stream before returning initialize. A client may list
                    // tools immediately and rely on notifications from that point on.
                    let opened = listen(&info, project, &scope, &state).await;
                    let (path, project, scope, sent, state) =
                        (path.clone(), project.to_owned(), scope.clone(), sent.clone(), state.clone());
                    subscription.spawn(async move { follow(opened, &path, &project, &scope, &sent, &state).await });
                }
            }
            output.write_all(reply.to_string().as_bytes()).await?;
            output.write_all(b"\n").await?;
            output.flush().await?;
        }
    }
    Ok(())
}

/// The event stream of a server.
enum Stream {
    Open(hyper::Response<hyper::body::Incoming>),
    /// It has none.
    Refused,
    /// It didn't answer.
    Unreachable,
}

async fn listen(info: &Discovery, project: &Path, scope: &str, state: &Mutex<BridgeState>) -> Stream {
    let answer = tokio::time::timeout(PROBE_WAIT, request(info, project, None, scope)).await;
    let Ok(Ok(response)) = answer else { return Stream::Unreachable };
    state.lock().unwrap().listening = Some(info.clone());
    if response.status().is_success() { Stream::Open(response) } else { Stream::Refused }
}

/// Reads `stream` until it ends, then the one of the server that runs by then, and so on: a
/// server without a window stays while a stream is open, also for a client that calls nothing.
async fn follow(
    mut stream: Stream,
    discovery: &Path,
    project: &Path,
    scope: &str,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
    state: &Mutex<BridgeState>,
) {
    loop {
        match stream {
            Stream::Refused => return,
            Stream::Open(response) => {
                // However it ended, the server that runs next is looked for.
                let _ = read_answer(response, sent).await;
                state.lock().unwrap().listening = None;
            }
            Stream::Unreachable => {}
        }
        tokio::time::sleep(LOOK_EVERY).await;
        let mut candidates = Discovery::candidates(discovery);
        stream = if candidates.is_empty() {
            Stream::Unreachable
        } else {
            pick_again(&mut candidates, project, scope, state).await;
            let picked = state.lock().unwrap().preferred.clone();
            match picked {
                Some(info) => listen(&info, project, scope, state).await,
                None => Stream::Unreachable,
            }
        };
    }
}

fn is_initialize(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("initialize")
}

/// The IDE's answer to `message`, or an error response for each request in
/// it when the IDE can't be reached. An answer on an event stream goes to `sent`
/// with the messages before it.
async fn relay(
    target: &Target,
    project: &Path,
    message: &Value,
    scope: &str,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
    state: &Mutex<BridgeState>,
) -> Option<Value> {
    let response = match target {
        Target::Discover { path, launcher } => {
            let ready = match launcher {
                Some(launcher) if requests(message).is_empty() => {
                    launcher.settled().await;
                    Ok(())
                }
                Some(launcher) => launcher.ensure_running(path).await,
                None => Ok(()),
            };
            match ready {
                Ok(()) => post(path, project, message, scope, sent, state).await,
                Err(e) => Err(e),
            }
        }
        Target::Private(info) => post_one(info, project, message, scope, sent).await,
    };
    let failure = match response {
        Ok(Answer::Streamed { answered: true }) => return None,
        Ok(Answer::Streamed { answered: false }) => "OpenIDEA's answer ended early".to_owned(),
        Ok(Answer::Body(StatusCode::ACCEPTED, _)) => return None,
        Ok(Answer::Body(_, body)) if !body.is_empty() => match serde_json::from_slice::<Value>(&body) {
            Ok(reply) => return Some(reply),
            Err(_) => String::from_utf8_lossy(&body).trim().to_owned(),
        },
        Ok(Answer::Body(status, _)) => format!("OpenIDEA answered {status}"),
        Err(e) => e,
    };
    let errors: Vec<Value> = requests(message).into_iter().map(|id| error_response(id, NOT_OPEN, &failure)).collect();
    match (message, errors.len()) {
        (_, 0) => None,
        (Value::Array(_), _) => Some(Value::Array(errors)),
        (_, _) => errors.into_iter().next(),
    }
}

/// Ids of the requests in a message or batch (notifications have none).
fn requests(message: &Value) -> Vec<Value> {
    let ids = |m: &Value| m.get("method").is_some().then(|| m.get("id").cloned()).flatten();
    match message {
        Value::Array(batch) => batch.iter().filter_map(ids).collect(),
        m => ids(m).into_iter().collect(),
    }
}

enum Answer {
    Body(StatusCode, Bytes),
    /// The messages of an event stream went to the channel; `answered`: one was a response.
    Streamed {
        answered: bool,
    },
}

/// POSTs `message` to the server in the discovery file; when several servers share a data
/// directory (multiple remote windows on one host), picks the one where `project` is open.
async fn post(
    discovery: &Path,
    project: &Path,
    message: &Value,
    scope: &str,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
    state: &Mutex<BridgeState>,
) -> Result<Answer, String> {
    let not_running = || {
        format!(
            "OpenIDEA's MCP server is not running. Start OpenIDEA, open {} in it, and turn on Settings › Agents › MCP Server",
            project.display()
        )
    };
    let mut candidates = Discovery::candidates(discovery);
    if candidates.is_empty() {
        return Err(not_running());
    }
    if message.get("method").and_then(Value::as_str) == Some("notifications/cancelled") {
        return cancel_everywhere(candidates, project, message, scope, sent).await.ok_or_else(not_running);
    }
    let preferred = state.lock().unwrap().preferred.clone();
    if let Some(pos) = preferred.and_then(|preferred| candidates.iter().position(|c| *c == preferred)) {
        let chosen = candidates.remove(pos);
        candidates.insert(0, chosen);
    }
    // `initialize` picks the server that serves the connection's folder, and later messages
    // keep it: a call whose `projectPath` another server serves doesn't move `tools/list`
    // there. A message after that server stopped, or after another one started, picks again.
    let initializing = is_initialize(message);
    if !initializing {
        pick_again(&mut candidates, project, scope, state).await;
    }
    let listed = candidates.clone();
    let mut answered = None;
    let mut fallback: Option<(Discovery, Answer)> = None;
    let mut last_error: Option<String> = None;
    let total = candidates.len();
    for (idx, info) in candidates.into_iter().enumerate() {
        let at = address(&info);
        if !initializing {
            let init = {
                let guard = state.lock().unwrap();
                (!guard.initialized_on.contains(&at)).then(|| guard.init_message.clone()).flatten()
            };
            if let Some(mut init_msg) = init {
                if let Some(obj) = init_msg.as_object_mut() {
                    obj.insert("id".into(), Value::String(own_id("init")));
                }
                if post_one(&info, project, &init_msg, scope, sent).await.is_ok() {
                    state.lock().unwrap().initialized_on.insert(at);
                }
            }
        }
        match post_one(&info, project, message, scope, sent).await {
            Ok(answer) => {
                if initializing {
                    state.lock().unwrap().initialized_on.insert(at);
                    if total > 1 && !serves_project(&info, project, scope).await {
                        fallback.get_or_insert((info, answer));
                        continue;
                    }
                } else if idx + 1 < total && is_not_open_reply(&answer) {
                    fallback = Some((info, answer));
                    continue;
                }
                answered = Some((info, answer));
                break;
            }
            Err(err) => last_error = Some(err),
        }
    }
    let Some((info, answer)) = answered.or(fallback) else {
        return Err(last_error.unwrap_or_else(not_running));
    };
    if initializing {
        let mut state = state.lock().unwrap();
        state.preferred = Some(info);
        state.picked_among = listed;
    }
    Ok(answer)
}

fn address(info: &Discovery) -> SocketAddr {
    SocketAddr::new(info.address, info.port)
}

/// An id of the bridge's own for a request it makes: concurrent messages can make one to the
/// same server at once, and a server refuses an id that is already in flight.
fn own_id(kind: &str) -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    format!("__openidea_{kind}_{}__", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

/// How often a bridge whose event stream ended looks for a server.
const LOOK_EVERY: std::time::Duration = std::time::Duration::from_secs(2);

/// How long a server has to answer a probe or take a cancellation.
const PROBE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Sends a cancellation to every server at once, since the call may run in any of them (its
/// `projectPath` picks one); the answer of one that took it. A server that doesn't run the call
/// keeps the id for a while, in case the call reaches it later. One that doesn't answer in
/// time holds up neither the others nor the bridge.
async fn cancel_everywhere(
    candidates: Vec<Discovery>,
    project: &Path,
    message: &Value,
    scope: &str,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
) -> Option<Answer> {
    let mut posts = tokio::task::JoinSet::new();
    for info in candidates {
        let (project, message, scope, sent) = (project.to_owned(), message.clone(), scope.to_owned(), sent.clone());
        posts.spawn(async move {
            tokio::time::timeout(PROBE_WAIT, post_one(&info, &project, &message, &scope, &sent)).await
        });
    }
    let mut accepted = None;
    while let Some(posted) = posts.join_next().await {
        if let Ok(Ok(Ok(answer))) = posted {
            accepted.get_or_insert(answer);
        }
    }
    accepted
}

/// Picks the server for the connection's folder again when the one picked is gone or another
/// server started since, as `initialize` picks it: the first of `candidates` (the one picked
/// before leads) that serves the folder, else the first. Puts it first.
async fn pick_again(candidates: &mut Vec<Discovery>, project: &Path, scope: &str, state: &Mutex<BridgeState>) {
    {
        let state = state.lock().unwrap();
        let kept = state.preferred.as_ref().is_some_and(|preferred| candidates.contains(preferred));
        if kept && candidates.iter().all(|c| state.picked_among.contains(c)) {
            return;
        }
    }
    let mut chosen = 0;
    if candidates.len() > 1 {
        for (pos, info) in candidates.iter().enumerate() {
            if serves_project(info, project, scope).await {
                chosen = pos;
                break;
            }
        }
    }
    let picked = candidates.remove(chosen);
    candidates.insert(0, picked);
    let mut state = state.lock().unwrap();
    state.preferred = Some(candidates[0].clone());
    state.picked_among = candidates.clone();
}

/// Whether the server of `info` serves `project`: its `openidea/servesFolder` names a root.
/// An IDE older than that method answers "method not found"; its `tools/list` answers "not
/// open" for a folder it doesn't serve, so that answers instead. A server that doesn't answer
/// in time doesn't serve it.
async fn serves_project(info: &Discovery, project: &Path, scope: &str) -> bool {
    let probe = |method| serde_json::json!({ "jsonrpc": "2.0", "id": own_id("probe"), "method": method });
    let (discard, _) = tokio::sync::mpsc::unbounded_channel();
    let ask = async {
        let reply = match post_one(info, project, &probe(SERVES_FOLDER), scope, &discard).await {
            Ok(Answer::Body(StatusCode::OK, body)) => serde_json::from_slice::<Value>(&body).ok(),
            _ => None,
        };
        let Some(reply) = reply else { return false };
        if reply.pointer("/error/code").and_then(Value::as_i64) == Some(METHOD_NOT_FOUND) {
            return match post_one(info, project, &probe("tools/list"), scope, &discard).await {
                Ok(answer @ Answer::Body(StatusCode::OK, _)) => !is_not_open_reply(&answer),
                _ => false,
            };
        }
        reply.pointer("/result/root").is_some_and(Value::is_string)
    };
    tokio::time::timeout(PROBE_WAIT, ask).await.unwrap_or(false)
}

fn is_not_open_reply(answer: &Answer) -> bool {
    let Answer::Body(StatusCode::OK, body) = answer else { return false };
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.pointer("/error/code").and_then(Value::as_i64))
        .is_some_and(|code| code == NOT_OPEN)
}

async fn post_one(
    info: &Discovery,
    project: &Path,
    message: &Value,
    scope: &str,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
) -> Result<Answer, String> {
    read_answer(request(info, project, Some(message), scope).await?, sent).await
}

async fn request(
    info: &Discovery,
    project: &Path,
    message: Option<&Value>,
    scope: &str,
) -> Result<hyper::Response<hyper::body::Incoming>, String> {
    let not_running = || {
        format!(
            "OpenIDEA's MCP server is not running. Start OpenIDEA, open {} in it, and turn on Settings › Agents › MCP Server",
            project.display()
        )
    };
    let at = address(info);
    let stream = tokio::net::TcpStream::connect(at).await.map_err(|_| {
        if project.as_os_str().is_empty() { "Swarm session is unavailable".into() } else { not_running() }
    })?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
        .await
        .map_err(|e| format!("cannot reach OpenIDEA: {e}"))?;
    tokio::spawn(conn);
    let path = if project.as_os_str().is_empty() {
        "/mcp".into()
    } else {
        format!("/mcp?project={}", crate::encode_query(&project.to_string_lossy()))
    };
    let mut builder = if message.is_some() { Request::post(path) } else { Request::get(path) }
        .header(header::HOST, at.to_string())
        .header(header::AUTHORIZATION, format!("Bearer {}", info.token))
        .header("mcp-session-id", scope)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json, text/event-stream");
    if !project.as_os_str().is_empty()
        && let Ok(nonce) = std::env::var(crate::SESSION_NONCE_ENV)
        && !nonce.trim().is_empty()
        && let Ok(val) = header::HeaderValue::from_str(nonce.trim())
    {
        builder = builder.header(crate::SESSION_NONCE_HEADER, val);
    }
    let request = builder
        .body(Full::new(Bytes::from(message.map(Value::to_string).unwrap_or_default())))
        .map_err(|e| e.to_string())?;
    sender.send_request(request).await.map_err(|e| format!("cannot reach OpenIDEA: {e}"))
}

async fn read_answer(
    response: hyper::Response<hyper::body::Incoming>,
    sent: &tokio::sync::mpsc::UnboundedSender<Value>,
) -> Result<Answer, String> {
    let status = response.status();
    let streamed = response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.to_str().is_ok_and(|v| v.starts_with("text/event-stream")));
    let mut body = response.into_body();
    if !streamed {
        let body = body.collect().await.map_err(|e| format!("OpenIDEA's answer: {e}"))?.to_bytes();
        return Ok(Answer::Body(status, body));
    }
    let (mut sse, mut answered) = (SseEventScanner::new(), false);
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|e| format!("OpenIDEA's answer: {e}"))?;
        let Ok(data) = frame.into_data() else { continue };
        sse.extend_from_slice(&data);
        for data in sse.take_events() {
            if let Ok(message) = serde_json::from_str::<Value>(&data) {
                answered |= message.get("method").is_none();
                let _ = sent.send(message);
            }
        }
    }
    Ok(Answer::Streamed { answered })
}

/// Buffered SSE body with a scan cursor so incremental frames don't rescan confirmed prefixes.
struct SseEventScanner {
    buffer: Vec<u8>,
    /// Next index to check for a `\n\n` boundary when the tail is still incomplete.
    scan_pos: usize,
    #[cfg(test)]
    window_checks: usize,
}

impl SseEventScanner {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            scan_pos: 0,
            #[cfg(test)]
            window_checks: 0,
        }
    }

    fn extend_from_slice(&mut self, data: &[u8]) {
        self.buffer.extend_from_slice(data);
    }

    /// The `data` of each complete server-sent event at the start of the buffer, which keeps
    /// the rest. Comments and other fields are skipped.
    fn take_events(&mut self) -> Vec<String> {
        let mut events = Vec::new();
        while let Some(end) = self.find_event_boundary() {
            let block: Vec<u8> = self.buffer.drain(..end + 2).collect();
            self.scan_pos = 0;
            if let Some(data) = parse_sse_data_block(&block) {
                events.push(data);
            }
        }
        events
    }

    fn find_event_boundary(&mut self) -> Option<usize> {
        if self.buffer.len() < 2 {
            self.scan_pos = self.buffer.len().saturating_sub(1);
            return None;
        }
        let start = self.scan_pos.min(self.buffer.len() - 2);
        let haystack = &self.buffer[start..];
        for (offset, window) in haystack.windows(2).enumerate() {
            #[cfg(test)]
            {
                self.window_checks += 1;
            }
            if window == b"\n\n" {
                return Some(start + offset);
            }
        }
        self.scan_pos = self.buffer.len().saturating_sub(1);
        None
    }

    #[cfg(test)]
    fn reset_window_checks(&mut self) -> usize {
        let checks = self.window_checks;
        self.window_checks = 0;
        checks
    }
}

fn parse_sse_data_block(block: &[u8]) -> Option<String> {
    let block = String::from_utf8_lossy(block).replace("\r\n", "\n");
    let data: Vec<&str> =
        block.lines().filter_map(|line| line.strip_prefix("data:")).map(|d| d.strip_prefix(' ').unwrap_or(d)).collect();
    if data.is_empty() { None } else { Some(data.join("\n")) }
}

/// Stateless helper for unit tests that hold the whole buffer at once.
#[cfg(test)]
fn take_events(buffer: &mut Vec<u8>) -> Vec<String> {
    let mut scanner = SseEventScanner {
        buffer: std::mem::take(buffer),
        scan_pos: 0,
        #[cfg(test)]
        window_checks: 0,
    };
    let events = scanner.take_events();
    *buffer = scanner.buffer;
    events
}

#[cfg(test)]
mod tests {
    use super::{SseEventScanner, take_events};

    #[test]
    fn events_are_taken_whole_and_comments_skipped() {
        let mut buffer = b": running\n\nevent: message\ndata: {\"a\":1}\n\nevent: message\ndata: {\"b\"".to_vec();
        assert_eq!(take_events(&mut buffer), ["{\"a\":1}"]);
        assert_eq!(buffer, b"event: message\ndata: {\"b\"");
        buffer.extend_from_slice(b":2}\n\n");
        assert_eq!(take_events(&mut buffer), ["{\"b\":2}"]);
        assert!(buffer.is_empty());
    }

    #[test]
    fn incremental_chunks_do_not_rescan_confirmed_prefix() {
        let chunk_size = 64;
        let chunks = 200;
        let payload_len = chunk_size * chunks;
        let mut scanner = SseEventScanner::new();
        scanner.extend_from_slice(b"data: ");
        let mut window_checks = 0usize;
        for _ in 0..chunks {
            scanner.extend_from_slice(&vec![b'x'; chunk_size]);
            assert!(scanner.take_events().is_empty());
            window_checks += scanner.reset_window_checks();
        }
        // A full-buffer rescan each frame is ~payload_len * chunks window checks; a cursor-bound
        // scan should stay linear in the payload size.
        assert!(
            window_checks < payload_len * 3,
            "too many window checks ({window_checks}) for {payload_len} payload bytes"
        );
        scanner.extend_from_slice(b"\n\n");
        assert_eq!(scanner.take_events(), ["x".repeat(payload_len)]);
    }
}

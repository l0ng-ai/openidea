//! Remote development protocol: JSON-RPC 2.0 (`Content-Length` framing) between
//! the desktop app and `openidea-server`, over the server's stdio (an SSH exec
//! channel).
//!
//! * client → server request `initialize` `{ version, secret? }` → [`ServerInfo`.
//!   On a `--listen` (TCP) connection `secret` must be the server's per-launch
//!   token (`OPENIDEA_LISTEN_SECRET` or the one it prints to stderr) and must be
//!   the first request — every other request is refused until it authenticates,
//!   and a wrong secret closes the connection. stdio needs none: SSH already
//!   authenticated the channel. TCP is plaintext: bind loopback or tunnel it;
//! * client → server request `invoke` `{ window, cmd, args }` → the command's
//!   result, `args` as the desktop command takes them (camelCase names). A
//!   streaming argument is `{ "$channel": <id> }`;
//! * server → client notification `event` `{ window, event }` (an `IdeEvent`
//!   for that window, or every window when `window` is null);
//! * server → client notification `channel` `{ id, data }`: one value of a
//!   streaming argument;
//! * server → client notification `plugin` `{ window, event }` and request
//!   `plugin_secret` `{ plugin, name }` → `string | null`: code plugins of the
//!   remote project (`plugins::remote_host`).

use crate::Host;
use crate::catalogue::TrustClass;
use crate::clients::{ClientKind, Clients};
use crate::ops::{self, Emit};
use ide_core::{IdeError, IdeEvent, IdeResult};
use ide_jsonrpc::{Handler, Peer, codes};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

/// 3: binary arguments (`IpcBytes`) are base64 strings, not arrays of numbers.
/// 4: a running tool's output arrives as `AgentEvent::ToolOutput` appends; a client that
/// doesn't know the event would show stale output.
/// 5: fuzzy-match `indices` of file, folder and symbol results are UTF-16 units; a client
/// of another version would highlight the wrong characters of non-ASCII names.
pub const PROTOCOL_VERSION: u32 = 5;
pub const SESSION_REPLACED: &str = "session_replaced";
/// What `openidea-server --attach` reports when another build's backend keeps the project
/// (clients match it to offer stopping that backend).
pub const OTHER_BUILD_BUSY: &str = "Another build of OpenIDEA still has this project open, is running tasks, or has \
     unsaved changes. Reconnect with that build, or stop its backend and open the project again.";
pub const SHUTDOWN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

/// Advertised only by a persistent backend with an editable idle timeout.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIdlePolicy {
    pub override_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub version: String,
    pub protocol: u32,
    pub os: String,
    pub arch: String,
    pub home: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_policy: Option<RemoteIdlePolicy>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Invoke {
    pub window: String,
    pub cmd: String,
    #[serde(default)]
    pub args: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventMessage {
    pub window: Option<String>,
    pub event: IdeEvent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelMessage {
    pub id: u64,
    pub data: Value,
}

/// Streaming lifecycle signal delivered through a [`ChannelSink`].
#[derive(Debug, Clone)]
pub enum ChannelSignal {
    /// Emitted when a command claims a `{ "$channel": id }` argument.
    Opened(u64),
    /// One serialized streaming payload.
    Data(ChannelMessage),
    /// Emitted automatically when the last clone of the command's channel emitter is dropped.
    End(u64),
}

/// Delivers streaming values and lifecycle signals from a command back to its caller.
pub type ChannelSink = Arc<dyn Fn(ChannelSignal) + Send + Sync>;

struct ChannelDropGuard {
    id: u64,
    sink: ChannelSink,
}

impl Drop for ChannelDropGuard {
    fn drop(&mut self) {
        (self.sink)(ChannelSignal::End(self.id));
    }
}

/// Holds the active client [`Peer`]: once for `--stdio` ([`OnceLock<Peer>`]), or the clients
/// of a persistent daemon ([`crate::clients::Clients`]).
pub trait PeerHandle: Send + Sync + 'static {
    fn current(&self) -> Option<Peer>;
    fn install(&self, peer: Peer) -> (u64, Option<Peer>);
    fn clear(&self, generation: u64) -> bool;
}

impl PeerHandle for OnceLock<Peer> {
    fn current(&self) -> Option<Peer> {
        self.get().cloned()
    }

    fn install(&self, peer: Peer) -> (u64, Option<Peer>) {
        let _ = self.set(peer);
        (1, None)
    }

    fn clear(&self, _: u64) -> bool {
        true
    }
}

/// One `invoke`: its arguments and a way to stream values back.
pub struct Call {
    pub host: Arc<Host>,
    pub window: String,
    pub args: Value,
    channel_sink: ChannelSink,
}

impl Call {
    /// Argument `name` (missing = `null`, so `Option`s may be omitted).
    pub fn arg<T: DeserializeOwned>(&self, name: &str) -> IdeResult<T> {
        let v = self.args.get(name).cloned().unwrap_or(Value::Null);
        serde_json::from_value(v).map_err(|e| IdeError::invalid(format!("argument {name}: {e}")))
    }

    /// Streaming argument `name` as an [`ops::Channel`].
    pub fn sender<T: Serialize + 'static>(&self, name: &str) -> IdeResult<ops::Channel<T>> {
        let emit = self.channel(name)?;
        Ok(ops::Channel::new(move |v| emit(v)))
    }

    /// Streaming argument `name` (`{ "$channel": id }`).
    pub fn channel<T: Serialize + 'static>(&self, name: &str) -> IdeResult<Emit<T>> {
        let id = self
            .args
            .get(name)
            .and_then(|v| v.get("$channel"))
            .and_then(Value::as_u64)
            .ok_or_else(|| IdeError::invalid(format!("argument {name}: expected a channel")))?;
        let sink = self.channel_sink.clone();
        sink(ChannelSignal::Opened(id));
        let guard = ChannelDropGuard { id, sink };
        Ok(Arc::new(move |data: T| match serde_json::to_value(&data) {
            Ok(data) => (guard.sink)(ChannelSignal::Data(ChannelMessage { id: guard.id, data })),
            Err(e) => tracing::warn!("channel {}: {e}", guard.id),
        }))
    }
}

fn peer_channel_sink(peer: Arc<dyn PeerHandle>) -> ChannelSink {
    Arc::new(move |signal: ChannelSignal| {
        if let ChannelSignal::Data(msg) = signal
            && let Some(peer) = peer.current()
        {
            let _ = peer.notify("channel", msg);
        }
    })
}

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type HandlerFn = Arc<dyn Fn(Call) -> BoxFuture<IdeResult<Value>> + Send + Sync>;
/// Answers a call itself instead of its command ([`Dispatcher::intercept`]), or returns `None`.
pub type Interceptor = Arc<dyn Fn(&Call, &str) -> Option<BoxFuture<IdeResult<Value>>> + Send + Sync>;

/// Commands the server answers, by name, each with the trust class it declares.
#[derive(Default, Clone)]
pub struct Dispatcher {
    handlers: HashMap<&'static str, (TrustClass, HandlerFn)>,
    interceptor: Option<Interceptor>,
}

impl Dispatcher {
    fn wrap_handler<F, Fut, T>(f: F) -> HandlerFn
    where
        F: Fn(Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = IdeResult<T>> + Send + 'static,
        T: Serialize,
    {
        let f = Arc::new(f);
        Arc::new(move |call| {
            let fut = f(call);
            Box::pin(async move {
                let value = fut.await?;
                serde_json::to_value(value).map_err(|e| IdeError::internal(e.to_string()))
            })
        })
    }

    pub fn add<F, Fut, T>(&mut self, name: &'static str, trust: TrustClass, f: F) -> &mut Self
    where
        F: Fn(Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = IdeResult<T>> + Send + 'static,
        T: Serialize,
    {
        let handler = Self::wrap_handler(f);
        assert!(self.handlers.insert(name, (trust, handler)).is_none(), "command {name} is registered twice");
        self
    }

    /// Also runs `then` (with the host and the call's window) after each successful call of
    /// `name`, when it is registered.
    pub fn after(&mut self, name: &str, then: impl Fn(&Arc<Host>, &str) + Send + Sync + 'static) -> &mut Self {
        let Some((_, slot)) = self.handlers.get_mut(name) else { return self };
        let (inner, then) = (slot.clone(), Arc::new(then));
        *slot = Arc::new(move |call: Call| {
            let (host, window) = (call.host.clone(), call.window.clone());
            let (fut, then) = (inner(call), then.clone());
            Box::pin(async move {
                let value = fut.await?;
                then(&host, &window);
                Ok(value)
            })
        });
        self
    }

    /// Registers or replaces `name` (used by the web server to add shell-level hooks such as recent-project tracking).
    pub fn replace<F, Fut, T>(&mut self, name: &'static str, trust: TrustClass, f: F) -> &mut Self
    where
        F: Fn(Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = IdeResult<T>> + Send + 'static,
        T: Serialize,
    {
        let handler = Self::wrap_handler(f);
        self.handlers.insert(name, (trust, handler));
        self
    }

    /// Lets `interceptor` answer calls before their commands do: a client's window whose project
    /// is elsewhere (a phone's window on a remote project the desktop is connected to) forwards
    /// them there, and the place that runs them decides on trust.
    pub fn intercept(&mut self, interceptor: Interceptor) -> &mut Self {
        self.interceptor = Some(interceptor);
        self
    }

    pub fn commands(&self) -> Vec<&'static str> {
        let mut out: Vec<_> = self.handlers.keys().copied().collect();
        out.sort_unstable();
        out
    }

    /// The trust class `name` was registered with.
    pub fn trust(&self, name: &str) -> Option<TrustClass> {
        self.handlers.get(name).map(|(trust, _)| *trust)
    }

    /// The commands every project host answers: those declared with `#[command]`.
    pub fn standard() -> Self {
        let mut d = Self::default();
        ops::register_domains(&mut d);
        d
    }

    /// Invokes a command asynchronously with trust enforcement and a caller-supplied channel sink.
    pub async fn invoke(
        &self,
        host: Arc<Host>,
        window: String,
        cmd: &str,
        args: Value,
        channel_sink: ChannelSink,
    ) -> IdeResult<Value> {
        let Some((trust, handler)) = self.handlers.get(cmd).cloned() else {
            return Err(IdeError::unavailable(format!("command {cmd} is not available")));
        };
        host.authorize(&window, trust)?;
        let call = Call { host, window, args, channel_sink };
        handler(call).await
    }
}

/// Serves `host` over `reader` / `writer` until the client disconnects.
/// `peer` must be the one whose events `host` sends ([`event_sink`]).
pub async fn serve<R, W, P>(host: Arc<Host>, dispatcher: Dispatcher, peer: Arc<P>, reader: R, writer: W)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
    P: PeerHandle,
{
    serve_scoped(host, dispatcher, peer, reader, writer, None).await;
}

/// Serve a client sharing the desktop host, restricted to its own windows.
pub async fn serve_scoped<R, W, P>(
    host: Arc<Host>,
    dispatcher: Dispatcher,
    peer: Arc<P>,
    reader: R,
    writer: W,
    scope: Option<String>,
) where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
    P: PeerHandle,
{
    let slot: Arc<dyn PeerHandle> = peer;
    let handler = Arc::new(ServerHandler {
        host: host.clone(),
        dispatcher,
        peer: slot.clone(),
        daemon: None,
        auth: None,
        scope: scope.clone(),
        stop: Default::default(),
    });
    let p = Peer::connect(reader, writer, handler);
    let (generation, previous) = slot.install(p.clone());
    if let Some(old) = previous {
        old.kill();
    }
    p.closed().await;
    if slot.clear(generation) {
        // Reports belong to the disconnected desktop, even while the host shuts down.
        for window in host.projects.read().keys() {
            if scope.as_deref().is_none_or(|s| window.starts_with(s)) {
                host.mcp_reports.forget_window(window);
            }
        }
    }
}

/// One client of a persistent daemon. Returns its connection and its generation in `clients`;
/// the daemon cleans up after it when the connection closes.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn connect_persistent<R, W>(
    host: Arc<Host>,
    dispatcher: Dispatcher,
    clients: Arc<Clients>,
    shutdown: ide_core::CancellationToken,
    idle_policy: RemoteIdlePolicy,
    kind: ClientKind,
    reader: R,
    writer: W,
) -> (Peer, u64)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    // Streaming ids belong to the calling connection, not the next window to attach.
    let connection = Arc::new(OnceLock::new());
    let (registration, state) = tokio::sync::watch::channel(ClientRegistration::default());
    let scope = match &kind {
        ClientKind::Phone(scope) => Some(scope.clone()),
        _ => None,
    };
    let handler = Arc::new(ServerHandler {
        host,
        dispatcher,
        peer: connection.clone(),
        daemon: Some(DaemonClient { shutdown, idle_policy, clients: clients.clone(), registration: state }),
        auth: None,
        scope,
        stop: Default::default(),
    });
    let p = Peer::connect_bounded(reader, writer, handler, std::time::Duration::from_secs(10));
    let _ = connection.set(p.clone());
    registration.send_replace(ClientRegistration { peer: Some(p.clone()), generation: None });
    let generation = clients.add(p.clone(), kind);
    registration.send_replace(ClientRegistration { peer: None, generation: Some(generation) });
    (p, generation)
}

/// [`serve`](Self::serve) for a `--listen` server: returns the created `Peer`
/// so the caller can track it for event broadcast, and sets `peer` too.
/// `secret` is the per-launch token `initialize` must carry; a connection that
/// fails it is closed, and every other request is refused before it.
pub async fn serve_listen<R, W>(
    host: Arc<Host>,
    dispatcher: Dispatcher,
    peer: Arc<OnceLock<Peer>>,
    reader: R,
    writer: W,
    secret: String,
) -> Peer
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let peer: Arc<dyn PeerHandle> = peer;
    let handler = Arc::new(ServerHandler {
        host: host.clone(),
        dispatcher,
        peer: peer.clone(),
        daemon: None,
        auth: Some(Auth::new(secret)),
        scope: None,
        stop: Default::default(),
    });
    let p = Peer::connect(reader, writer, handler);
    let _ = peer.install(p.clone());
    p.closed().await;
    for window in host.projects.read().keys() {
        host.mcp_reports.forget_window(window);
    }
    p
}

/// Sends a window's events to the client as `event` notifications.
pub fn event_sink<P: PeerHandle>(peer: Arc<P>, window: Option<String>) -> ide_core::SharedSink {
    Arc::new(PeerSink { peer, window })
}

/// Whether a desktop shows an `event` notification of its server in the window. A server reports
/// on its project; what this machine owns itself (app updates, window groups, its own connection
/// to the server) never comes from it, and MCP UI requests are accepted only when this machine
/// trusts the remote project (their answers route back to the server, never locally).
pub fn client_accepts(event: &IdeEvent, trusted: bool) -> bool {
    match event {
        IdeEvent::WindowGroupsChanged
        | IdeEvent::McpBackgroundProjectsChanged
        | IdeEvent::MobileDevicesChanged
        | IdeEvent::WindowFullscreenChanged
        | IdeEvent::RemoteConnectionLost { .. }
        | IdeEvent::UpdateStatusChanged { .. }
        | IdeEvent::UpdateAvailable { .. } => false,
        IdeEvent::McpRequest { .. } | IdeEvent::McpRequestClosed { .. } => trusted,
        IdeEvent::DbSourcesChanged
        | IdeEvent::AutomationsChanged
        | IdeEvent::PlotAdded { .. }
        | IdeEvent::ProjectTrustChanged { .. }
        | IdeEvent::AndroidSdkChanged { .. }
        | IdeEvent::Direnv { .. }
        | IdeEvent::FlutterDevices { .. }
        | IdeEvent::UnityEditor { .. }
        | IdeEvent::FsChanged { .. }
        | IdeEvent::ExcludedDirsChanged { .. }
        | IdeEvent::DocPatched { .. }
        | IdeEvent::DocDirty { .. }
        | IdeEvent::DocDiskConflict { .. }
        | IdeEvent::WorkspaceEditApplied { .. }
        | IdeEvent::DocLanguage { .. }
        | IdeEvent::DocEncoding { .. }
        | IdeEvent::DocReadOnly { .. }
        | IdeEvent::Diagnostics { .. }
        | IdeEvent::Task { .. }
        | IdeEvent::CloneFinished { .. }
        | IdeEvent::IndexState { .. }
        | IdeEvent::VcsChanged { .. }
        | IdeEvent::MailmapChanged { .. }
        | IdeEvent::LanguageServer { .. }
        | IdeEvent::LanguageServerWarning { .. }
        | IdeEvent::LanguageServerRemoved { .. }
        | IdeEvent::LspRefresh { .. }
        | IdeEvent::LspMessageRequest { .. }
        | IdeEvent::LspMessageRequestDone { .. }
        | IdeEvent::LspShowDocument { .. }
        | IdeEvent::TerminalOpened { .. }
        | IdeEvent::TerminalExited { .. }
        | IdeEvent::RunExited { .. }
        | IdeEvent::Debug { .. }
        | IdeEvent::Notify { .. }
        | IdeEvent::SettingsChanged { .. }
        | IdeEvent::ProjectRootsChanged { .. }
        | IdeEvent::Askpass { .. }
        | IdeEvent::AskpassDone { .. }
        | IdeEvent::FileApiConfirm { .. }
        | IdeEvent::FileApiConfirmDone { .. }
        | IdeEvent::NotebookKernel { .. } => true,
    }
}

struct PeerSink {
    peer: Arc<dyn PeerHandle>,
    window: Option<String>,
}

impl ide_core::EventSink for PeerSink {
    fn emit(&self, event: IdeEvent) {
        if let Some(peer) = self.peer.current() {
            let _ = peer.notify("event", EventMessage { window: self.window.clone(), event });
        }
    }
}

struct ServerHandler {
    host: Arc<Host>,
    dispatcher: Dispatcher,
    /// The prefix of the windows this client may name (see [`serve_scoped`]).
    scope: Option<String>,
    peer: Arc<dyn PeerHandle>,
    daemon: Option<DaemonClient>,
    /// TCP transport authentication (--listen); None on stdio, where the
    /// parent process (SSH) already authenticated the channel.
    auth: Option<Auth>,
    /// A shutdown request stops the whole daemon once answered.
    stop: std::sync::atomic::AtomicBool,
}

/// The per-launch secret an `initialize` must carry before any other request is
/// served. A wrong secret closes the connection; the compare is constant-time.
struct Auth {
    secret: Vec<u8>,
    done: std::sync::atomic::AtomicBool,
}

impl Auth {
    fn new(secret: String) -> Self {
        Self { secret: secret.into_bytes(), done: std::sync::atomic::AtomicBool::new(false) }
    }

    /// Byte-wise equal-length compare that doesn't early-exit on a mismatch.
    fn matches(&self, given: &[u8]) -> bool {
        if given.len() != self.secret.len() {
            return false;
        }
        given.iter().zip(&self.secret).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
    }
}

#[derive(Clone, Default)]
struct ClientRegistration {
    /// Available as soon as the reader starts, so EOF can abort a pending registration.
    peer: Option<Peer>,
    generation: Option<u64>,
}

/// A client of a persistent daemon.
struct DaemonClient {
    shutdown: ide_core::CancellationToken,
    idle_policy: RemoteIdlePolicy,
    clients: Arc<Clients>,
    registration: tokio::sync::watch::Receiver<ClientRegistration>,
}

impl DaemonClient {
    fn generation(&self, runtime: &tokio::runtime::Handle) -> IdeResult<u64> {
        if self.shutdown.is_cancelled() {
            return Err(IdeError::unavailable("remote backend is stopping"));
        }
        if let Some(generation) = self.registration.borrow().generation {
            return Ok(generation);
        }
        // The reader starts before registration. A dropped sender, closed peer
        // or daemon shutdown releases any requests waiting for the client.
        runtime.block_on(async {
            tokio::select! {
                biased;
                _ = self.shutdown.cancelled() => Err(IdeError::unavailable("remote backend is stopping")),
                generation = self.wait_for_registration() => {
                    generation.ok_or_else(|| IdeError::unavailable("the connection closed before registration"))
                }
            }
        })
    }

    async fn wait_for_registration(&self) -> Option<u64> {
        let mut registration = self.registration.clone();
        let state = registration.wait_for(|s| s.peer.is_some() || s.generation.is_some()).await.ok()?.clone();
        if let Some(generation) = state.generation {
            return Some(generation);
        }
        let peer = state.peer?;
        tokio::select! {
            biased;
            _ = peer.closed() => None,
            state = registration.wait_for(|s| s.generation.is_some()) => state.ok()?.generation,
        }
    }

    fn kind(&self, generation: u64) -> ClientKind {
        self.clients.kind(generation).unwrap_or(ClientKind::Pending)
    }

    /// `initialize` from this connection: who it is, replacing that client's earlier connection.
    fn initialize(&self, host: &Arc<Host>, params: &Value, generation: u64) -> IdeResult<()> {
        if matches!(self.kind(generation), ClientKind::Phone(_)) {
            return Ok(());
        }
        let name = params.get("client").and_then(Value::as_str).map(str::to_owned);
        let replaced = {
            let _one = self.clients.transition();
            let replaced = self.clients.identify(generation, name)?;
            for (kind, _) in &replaced {
                self.clients.left_during_transition(host, kind);
            }
            replaced
        };
        for (_, old) in replaced {
            // Await an acknowledgement before tearing down the old transport.
            let _ = host.runtime.block_on(tokio::time::timeout(
                std::time::Duration::from_millis(750),
                old.request::<_, ()>(SESSION_REPLACED, (), None),
            ));
            old.kill();
        }
        Ok(())
    }

    /// `shutdown` from this connection: a desktop window that names itself stops its projects,
    /// and the daemon stops when nothing else needs it. Gives whether the daemon stops.
    fn shutdown(&self, host: &Arc<Host>, generation: u64) -> bool {
        let kind = self.kind(generation);
        match &kind {
            ClientKind::Desktop(Some(_)) => {}
            ClientKind::Desktop(None) => return true,
            ClientKind::Pending | ClientKind::Phone(_) => return false,
        }
        let mine = |w: &str| kind.server_window("").is_ok_and(|prefix| w.starts_with(&prefix));
        let projects = crate::unique(host.projects.read().values().cloned());
        for project in projects {
            let windows = project.views.windows();
            if windows.iter().any(|w| mine(w)) {
                for window in windows {
                    host.close_project_detached_with(&window, ide_agent::AgentShutdownReason::BackendStop);
                }
            }
        }
        !self.clients.others(generation) && host.projects().is_empty() && !self.clients.keep_alive()
    }
}

pub(crate) fn server_info(idle_policy: Option<RemoteIdlePolicy>) -> ServerInfo {
    ServerInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol: PROTOCOL_VERSION,
        os: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        home: dirs::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default(),
        idle_policy,
    }
}

impl Handler for ServerHandler {
    fn trace_payloads(&self) -> bool {
        // Remote invocations and channels carry credentials and interactive sign-in output.
        false
    }

    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let daemon = self
            .daemon
            .as_ref()
            .map(|daemon| {
                let generation = daemon.generation(&self.host.runtime)?;
                if self.peer.current().is_some_and(|peer| peer.is_closed()) {
                    return Err(IdeError::unavailable("the connection closed"));
                }
                Ok((daemon, generation))
            })
            .transpose()
            .map_err(error_reply)?;
        let internal = |e: serde_json::Error| (codes::INTERNAL_ERROR, e.to_string());
        if let Some(auth) = &self.auth
            && !auth.done.load(std::sync::atomic::Ordering::Acquire)
        {
            if method != "initialize" {
                return Err((codes::INVALID_REQUEST, "initialize with the secret first".to_owned()));
            }
            let given = params.get("secret").and_then(Value::as_str).unwrap_or_default();
            if !auth.matches(given.as_bytes()) {
                tracing::warn!("rejected a client with a wrong secret");
                if let Some(peer) = self.peer.current() {
                    peer.kill();
                }
                return Err((codes::INVALID_PARAMS, "wrong secret".to_owned()));
            }
            auth.done.store(true, std::sync::atomic::Ordering::Release);
        }
        match method {
            "initialize" => {
                if let Some((daemon, generation)) = daemon {
                    daemon.initialize(&self.host, &params, generation).map_err(error_reply)?;
                }
                serde_json::to_value(server_info(self.daemon.as_ref().map(|d| d.idle_policy))).map_err(internal)
            }
            "commands" => serde_json::to_value(self.dispatcher.commands()).map_err(internal),
            "shutdown" => {
                if let Some((daemon, generation)) = daemon {
                    self.stop.store(daemon.shutdown(&self.host, generation), std::sync::atomic::Ordering::Release);
                }
                Ok(Value::Null)
            }
            "invoke" => {
                let call: Invoke =
                    serde_json::from_value(params).map_err(|e| (codes::INVALID_PARAMS, e.to_string()))?;
                if self.scope.as_deref().is_some_and(|s| !call.window.starts_with(s)) {
                    return Err(error_reply(IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        format!("window {} belongs to another client", call.window),
                    )));
                }
                let window = match daemon {
                    Some((daemon, generation)) => {
                        // A client that calls before `initialize` (an earlier version) gives no name.
                        if daemon.kind(generation) == ClientKind::Pending {
                            daemon.initialize(&self.host, &Value::Null, generation).map_err(error_reply)?;
                        }
                        daemon.kind(generation).server_window(&call.window).map_err(error_reply)?
                    }
                    None => call.window,
                };
                let c = Call {
                    host: self.host.clone(),
                    window,
                    args: call.args,
                    channel_sink: peer_channel_sink(self.peer.clone()),
                };
                // Requests run on blocking-capable threads: wait for the command here.
                if let Some(answer) = self.dispatcher.interceptor.as_ref().and_then(|i| i(&c, &call.cmd)) {
                    return self.host.runtime.block_on(answer).map_err(error_reply);
                }
                let Some((trust, handler)) = self.dispatcher.handlers.get(call.cmd.as_str()).cloned() else {
                    return Err((codes::METHOD_NOT_FOUND, format!("command {} is not available remotely", call.cmd)));
                };
                self.host.authorize(&c.window, trust).map_err(error_reply)?;
                self.host.runtime.block_on(handler(c)).map_err(error_reply)
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unknown method {method}"))),
        }
    }

    fn after_response(&self, method: &str) {
        if method == "shutdown"
            && let Some(daemon) = &self.daemon
            && self.stop.load(std::sync::atomic::Ordering::Acquire)
        {
            daemon.shutdown.cancel();
        }
    }
}

/// An `IdeError` as a JSON-RPC error: the JSON of the error is the message.
fn error_reply(e: IdeError) -> (i64, String) {
    (codes::INTERNAL_ERROR, serde_json::to_string(&e).unwrap_or(e.message))
}

/// The `IdeError` of an `invoke` reply (see [`error_reply`]).
pub fn error_from_reply(e: ide_jsonrpc::RpcError) -> IdeError {
    match e {
        ide_jsonrpc::RpcError::Server { message, .. } => serde_json::from_str(&message)
            .unwrap_or_else(|_| IdeError::new(ide_core::error::ErrorKind::Protocol, message)),
        other => other.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::event::{AskpassKind, McpUiRequest, NotifyLevel};

    #[tokio::test]
    async fn an_early_request_waits_for_its_daemon_client_registration() {
        early_daemon_request(RegistrationOutcome::Registered).await;
    }

    #[tokio::test]
    async fn an_early_request_errors_when_daemon_client_registration_fails() {
        early_daemon_request(RegistrationOutcome::Failed).await;
    }

    #[tokio::test]
    async fn an_early_request_errors_when_the_daemon_shuts_down_before_registration() {
        early_daemon_request(RegistrationOutcome::Shutdown).await;
    }

    #[tokio::test]
    async fn an_early_request_errors_when_the_peer_disconnects_before_registration() {
        early_daemon_request(RegistrationOutcome::Disconnected).await;
    }

    enum RegistrationOutcome {
        Registered,
        Failed,
        Shutdown,
        Disconnected,
    }

    async fn early_daemon_request(outcome: RegistrationOutcome) {
        use std::time::Duration;

        let tmp = tempfile::tempdir().unwrap();
        let host = Arc::new(Host::new(crate::HostConfig::for_test(tmp.path())));
        let (registration, state) = tokio::sync::watch::channel(ClientRegistration::default());
        let shutdown = ide_core::CancellationToken::new();
        let (socket, remote) = tokio::io::duplex(64);
        let (reader, writer) = tokio::io::split(socket);
        let peer = Peer::connect(reader, writer, Arc::new(ide_jsonrpc::NoopHandler));
        if matches!(outcome, RegistrationOutcome::Disconnected) {
            registration.send_replace(ClientRegistration { peer: Some(peer.clone()), generation: None });
        }
        let connection = Arc::new(OnceLock::from(peer.clone()));
        let handler = ServerHandler {
            host,
            dispatcher: Dispatcher::default(),
            scope: None,
            peer: connection,
            daemon: Some(DaemonClient {
                shutdown: shutdown.clone(),
                idle_policy: RemoteIdlePolicy { override_seconds: None },
                clients: Arc::default(),
                registration: state,
            }),
            auth: None,
            stop: Default::default(),
        };
        let (started, handling) = tokio::sync::oneshot::channel();
        let (reply, mut result) = tokio::sync::oneshot::channel();
        // Use a regular thread so an indefinite wait fails via timeout without hanging the test runtime.
        let worker = std::thread::spawn(move || {
            started.send(()).unwrap();
            let _ = reply.send(handler.on_request("commands", Value::Null));
        });
        handling.await.unwrap();
        let before_registration = tokio::time::timeout(Duration::from_millis(100), &mut result).await;
        let expected_error = match outcome {
            RegistrationOutcome::Registered => {
                registration.send_replace(ClientRegistration { peer: None, generation: Some(1) });
                None
            }
            RegistrationOutcome::Failed => {
                drop(registration);
                Some("the connection closed before registration")
            }
            RegistrationOutcome::Shutdown => {
                shutdown.cancel();
                Some("remote backend is stopping")
            }
            RegistrationOutcome::Disconnected => {
                drop(remote);
                Some("the connection closed before registration")
            }
        };
        assert!(before_registration.is_err(), "an early request completed before registration");
        let result =
            tokio::time::timeout(Duration::from_secs(5), result).await.expect("the early request must finish").unwrap();
        worker.join().unwrap();
        if let Some(message) = expected_error {
            let (code, error) = result.unwrap_err();
            assert_eq!(code, codes::INTERNAL_ERROR);
            assert_eq!(serde_json::from_str::<IdeError>(&error).unwrap().message, message);
        } else {
            assert_eq!(result.unwrap(), serde_json::json!([]));
        }
    }

    #[test]
    fn a_server_cannot_raise_desktop_prompts() {
        let confirm = McpUiRequest::Confirm {
            client: "agent".into(),
            tool: "run".into(),
            subject: "rm -rf".into(),
            project: "/srv/app".into(),
            detail: None,
            background: false,
        };
        let update = ide_core::updates::UpdateInfo {
            version: "9.9.9".into(),
            current_version: "0.1.0".into(),
            notes: None,
            date: None,
        };
        for event in [
            IdeEvent::McpRequest { id: 1, request: confirm.clone() },
            IdeEvent::McpRequestClosed { id: 1 },
            IdeEvent::UpdateAvailable { update: update.clone() },
            IdeEvent::UpdateStatusChanged {
                status: ide_core::updates::UpdateStatus { last_checked: None, checking: true },
            },
            IdeEvent::WindowGroupsChanged,
            IdeEvent::WindowFullscreenChanged,
        ] {
            assert!(!client_accepts(&event, false), "{event:?}");
        }
        // Even for a trusted remote project, desktop-owned events stay blocked while remote MCP prompts pass.
        assert!(client_accepts(&IdeEvent::McpRequest { id: 1, request: confirm }, true));
        assert!(client_accepts(&IdeEvent::McpRequestClosed { id: 1 }, true));
        for event in [
            IdeEvent::UpdateAvailable { update },
            IdeEvent::UpdateStatusChanged {
                status: ide_core::updates::UpdateStatus { last_checked: None, checking: true },
            },
            IdeEvent::WindowGroupsChanged,
            IdeEvent::WindowFullscreenChanged,
            IdeEvent::McpBackgroundProjectsChanged,
            IdeEvent::MobileDevicesChanged,
        ] {
            assert!(!client_accepts(&event, true), "{event:?}");
        }
    }

    #[test]
    fn a_server_reports_its_project_to_the_desktop() {
        for event in [
            IdeEvent::FsChanged {
                created: vec!["/srv/app/a".into()],
                modified: vec![],
                removed: vec![],
                ignore_rules: vec![],
            },
            IdeEvent::VcsChanged { root: "/srv/app".into() },
            IdeEvent::Notify { level: NotifyLevel::Info, title: "Build".into(), body: None },
            IdeEvent::Askpass { id: 1, prompt: "Password".into(), kind: AskpassKind::Secret, remember: false },
            IdeEvent::ProjectTrustChanged { root: "/srv/app".into(), trusted: true },
        ] {
            assert!(client_accepts(&event, false), "{event:?}");
            assert!(client_accepts(&event, true), "{event:?}");
        }
    }
}

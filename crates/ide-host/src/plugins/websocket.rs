//! Host-owned background WebSocket connections for plugins.

use super::{
    PluginEvent, PluginEventSink,
    network_inbox::{Inbox, Payload, Push},
};
use futures::{SinkExt, StreamExt};
use ide_core::{
    IdeResult,
    proxy_settings::{ProxyMode, ProxySettings},
};
use ide_plugin::WebSocketBatch;
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, watch};
use tokio_tungstenite::{
    Connector, client_async_tls_with_config,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue},
        protocol::WebSocketConfig,
    },
};

const MAX_MESSAGES: usize = 256;
const MAX_BYTES: usize = 8 << 20;
const MAX_FRAME: usize = 1 << 20;
const DRAIN_BATCH: usize = 32;
const CLOSED_HANDLE_TTL: Duration = Duration::from_secs(60);
const MAX_CONNECTIONS_PER_PLUGIN: usize = 8;

pub type ConnectionId = u64;

#[derive(Debug, PartialEq, Eq)]
pub enum ConnectError {
    Invalid(String),
    Failed(String),
}

impl Payload for Message {
    fn size(&self) -> usize {
        self.len()
    }
    // Built from compacted payloads in `WebSocketHub::send` and `send_text`.
    fn compact(self) -> Self {
        self
    }
}

struct Connection {
    plugin: String,
    outgoing: Arc<Inbox<Message>>,
    incoming: Arc<Inbox>,
    wake: Notify,
    stop: watch::Sender<bool>,
}

struct Inner {
    next: AtomicU64,
    connections: Mutex<HashMap<ConnectionId, Arc<Connection>>>,
    pending: Mutex<HashMap<String, usize>>,
    sink: Option<Arc<dyn PluginEventSink>>,
}

#[derive(Clone)]
pub struct WebSocketHub(Arc<Inner>);

impl Default for WebSocketHub {
    fn default() -> Self {
        Self(Arc::new(Inner {
            next: AtomicU64::new(1),
            connections: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            sink: None,
        }))
    }
}

impl WebSocketHub {
    pub fn new(sink: Arc<dyn PluginEventSink>) -> Self {
        Self(Arc::new(Inner {
            next: AtomicU64::new(1),
            connections: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            sink: Some(sink),
        }))
    }

    pub async fn connect(
        &self,
        plugin: &str,
        _project: &str,
        url: &str,
        headers: &[(String, String)],
        subprotocol: &str,
        timeout: Duration,
    ) -> Result<ConnectionId, ConnectError> {
        validate_url(url).map_err(ConnectError::Invalid)?;
        if subprotocol.len() > 256 {
            return Err(ConnectError::Invalid("WebSocket subprotocol is too long".into()));
        }
        if timeout.is_zero() {
            return Err(ConnectError::Failed("WebSocket connection timed out".into()));
        }
        self.reserve(plugin)?;
        let result = async {
            let mut request =
                url.into_client_request().map_err(|_| ConnectError::Invalid("invalid WebSocket URL".into()))?;
            for (name, value) in headers {
                if protected_header(name) {
                    return Err(ConnectError::Invalid(format!(
                        "WebSocket header {name:?} is managed by the handshake"
                    )));
                }
                let name: HeaderName =
                    name.parse().map_err(|_| ConnectError::Invalid("invalid WebSocket header name".into()))?;
                let value = HeaderValue::from_str(value)
                    .map_err(|_| ConnectError::Invalid("invalid WebSocket header value".into()))?;
                request.headers_mut().append(name, value);
            }
            if !subprotocol.is_empty() {
                request.headers_mut().insert(
                    "sec-websocket-protocol",
                    subprotocol.parse().map_err(|_| ConnectError::Invalid("invalid WebSocket subprotocol".into()))?,
                );
            }
            let config = WebSocketConfig::default()
                .read_buffer_size(16 << 10)
                .write_buffer_size(16 << 10)
                .max_write_buffer_size(2 << 20)
                .max_message_size(Some(MAX_FRAME))
                .max_frame_size(Some(MAX_FRAME));
            let tls = ide_http::client::tls_config()
                .map(Arc::new)
                .map(Connector::Rustls)
                .map_err(|error| ConnectError::Failed(error.message))?;
            let target = reqwest::Url::parse(url).map_err(|_| ConnectError::Invalid("invalid WebSocket URL".into()))?;
            // Through the IDE's proxy settings, like the Jupyter kernel channels.
            let (socket, response) = tokio::time::timeout(timeout, async {
                // The tunnel's reason (a proxy that needs a login, refuses or is unreachable) helps the user.
                let stream = open_stream(&target, &ide_core::proxy_settings::proxy())
                    .await
                    .map_err(|error| format!("WebSocket connection failed: {}", error.message))?;
                client_async_tls_with_config(request, stream, Some(config), Some(tls))
                    .await
                    .map_err(|_| "WebSocket connection failed".to_owned())
            })
            .await
            .map_err(|_| ConnectError::Failed("WebSocket connection timed out".into()))?
            .map_err(ConnectError::Failed)?;
            if !subprotocol.is_empty()
                && response.headers().get("sec-websocket-protocol").and_then(|value| value.to_str().ok())
                    != Some(subprotocol)
            {
                return Err(ConnectError::Failed("WebSocket server did not accept the required subprotocol".into()));
            }

            let id = self.0.next.fetch_add(1, Ordering::Relaxed);
            let (stop, stopped) = watch::channel(false);
            let connection = Arc::new(Connection {
                plugin: plugin.to_owned(),
                outgoing: Arc::new(Inbox::new(MAX_MESSAGES, MAX_BYTES, MAX_FRAME)),
                incoming: Arc::new(Inbox::new(MAX_MESSAGES, MAX_BYTES, MAX_FRAME)),
                wake: Notify::new(),
                stop,
            });
            self.0.connections.lock().insert(id, connection.clone());
            tokio::spawn(run_socket(id, socket, connection, Arc::downgrade(&self.0), stopped));
            Ok(id)
        }
        .await;
        self.release(plugin);
        result
    }

    /// Queues a binary frame.
    pub fn send(&self, plugin: &str, connection: ConnectionId, bytes: Vec<u8>) -> Result<(), String> {
        self.queue(plugin, connection, Message::Binary(bytes.compact().into()))
    }

    /// Queues a text frame, in order with binary ones.
    pub fn send_text(&self, plugin: &str, connection: ConnectionId, text: String) -> Result<(), String> {
        self.queue(plugin, connection, Message::Text(String::from(text.into_boxed_str()).into()))
    }

    fn queue(&self, plugin: &str, connection: ConnectionId, message: Message) -> Result<(), String> {
        let connection = self.connection(plugin, connection)?;
        match connection.outgoing.push(message) {
            Push::Wake => {
                connection.wake.notify_one();
                Ok(())
            }
            Push::Queued => Ok(()),
            Push::OverflowWake => {
                connection.wake.notify_one();
                Err("WebSocket send queue is full; message was rejected".into())
            }
            Push::OverflowQueued => Err("WebSocket send queue is full; message was rejected".into()),
            Push::Closed => Err("WebSocket connection is closed; message was rejected".into()),
        }
    }

    pub fn drain(&self, plugin: &str, connection: ConnectionId, limit: usize) -> Result<WebSocketBatch, String> {
        if limit == 0 || limit > DRAIN_BATCH {
            return Err("invalid drain limit".into());
        }
        let connection_state = self.connection(plugin, connection)?;
        let batch = connection_state.incoming.drain(limit);
        if batch.more {
            self.emit_ready(connection, plugin);
        }
        if batch.closed && !batch.more {
            self.0.connections.lock().remove(&connection);
        }
        Ok(WebSocketBatch { messages: batch.messages, closed: batch.closed })
    }

    pub fn disconnect(&self, plugin: &str, id: ConnectionId) -> Result<(), String> {
        let connection = self
            .0
            .connections
            .lock()
            .get(&id)
            .filter(|connection| connection.plugin == plugin)
            .cloned()
            .ok_or_else(|| "unknown WebSocket connection".to_owned())?;
        connection.outgoing.close();
        let _ = connection.stop.send(true);
        connection.wake.notify_one();
        self.0.connections.lock().remove(&id);
        Ok(())
    }

    pub fn disconnect_plugin(&self, plugin: &str) {
        let removed: Vec<_> = {
            let mut connections = self.0.connections.lock();
            let ids: Vec<_> =
                connections.iter().filter(|(_, connection)| connection.plugin == plugin).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| connections.remove(&id)).collect()
        };
        for connection in removed {
            connection.outgoing.close();
            let _ = connection.stop.send(true);
            connection.wake.notify_one();
        }
    }

    fn connection(&self, plugin: &str, id: ConnectionId) -> Result<Arc<Connection>, String> {
        self.0
            .connections
            .lock()
            .get(&id)
            .filter(|connection| connection.plugin == plugin)
            .cloned()
            .ok_or_else(|| "unknown WebSocket connection".into())
    }

    fn reserve(&self, plugin: &str) -> Result<(), ConnectError> {
        let open = self.0.connections.lock().values().filter(|connection| connection.plugin == plugin).count();
        let mut pending = self.0.pending.lock();
        if open + pending.get(plugin).copied().unwrap_or_default() >= MAX_CONNECTIONS_PER_PLUGIN {
            return Err(ConnectError::Invalid("at most 8 WebSocket connections per plugin".into()));
        }
        *pending.entry(plugin.to_owned()).or_default() += 1;
        Ok(())
    }

    fn release(&self, plugin: &str) {
        let mut pending = self.0.pending.lock();
        if let Some(count) = pending.get_mut(plugin) {
            *count -= 1;
            if *count == 0 {
                pending.remove(plugin);
            }
        }
    }

    fn emit_ready(&self, connection: ConnectionId, plugin: &str) {
        if let Some(sink) = &self.0.sink {
            sink.emit(None, PluginEvent::WebsocketReady { plugin_id: plugin.to_owned(), connection });
        }
    }
}

/// `host_str` keeps an IPv6 address in brackets.
fn is_loopback(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| {
        let host = host.trim_start_matches('[').trim_end_matches(']');
        host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
    })
}

/// The TCP stream to `url` under `settings`. Loopback stays direct in every mode (plaintext `ws://` is
/// loopback-only); a proxy the tunnel cannot speak to (SOCKS) keeps the direct connection plugins had before.
async fn open_stream(url: &reqwest::Url, settings: &ProxySettings) -> IdeResult<tokio::net::TcpStream> {
    if is_loopback(url) {
        return ide_http::tunnel::connect_best_effort(
            url,
            &ProxySettings { mode: ProxyMode::None, ..Default::default() },
        )
        .await;
    }
    ide_http::tunnel::connect_best_effort(url, settings).await
}

fn validate_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "invalid WebSocket URL")?;
    if parsed.scheme() != "wss" && !(parsed.scheme() == "ws" && is_loopback(&parsed)) {
        return Err("WebSocket requires WSS outside loopback".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err("WebSocket URLs may not carry credentials or a fragment".into());
    }
    Ok(())
}

fn protected_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("host")
        || name.eq_ignore_ascii_case("connection")
        || name.eq_ignore_ascii_case("upgrade")
        || name.get(.."sec-websocket-".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("sec-websocket-"))
}

fn enqueue_incoming(id: ConnectionId, connection: &Arc<Connection>, inner: &Weak<Inner>, payload: Vec<u8>) -> bool {
    let pushed = connection.incoming.push(payload);
    if matches!(pushed, Push::Wake | Push::OverflowWake)
        && let Some(inner) = inner.upgrade()
        && let Some(sink) = &inner.sink
    {
        sink.emit(None, PluginEvent::WebsocketReady { plugin_id: connection.plugin.clone(), connection: id });
    }
    !matches!(pushed, Push::OverflowWake | Push::OverflowQueued | Push::Closed)
}

async fn run_socket<S>(
    id: ConnectionId,
    socket: tokio_tungstenite::WebSocketStream<S>,
    connection: Arc<Connection>,
    inner: Weak<Inner>,
    mut stopped: watch::Receiver<bool>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut writer, mut reader) = socket.split();
    loop {
        tokio::select! {
            _ = connection.wake.notified() => {
                let batch = connection.outgoing.drain(DRAIN_BATCH);
                let mut failed = false;
                for message in batch.messages {
                    if writer.send(message).await.is_err() {
                        failed = true;
                        break;
                    }
                }
                if failed || batch.closed { break; }
                if batch.more { connection.wake.notify_one(); }
            }
            changed = stopped.changed() => {
                if changed.is_err() || *stopped.borrow() {
                    let mut failed = false;
                    loop {
                        let batch = connection.outgoing.drain(DRAIN_BATCH);
                        for message in batch.messages {
                            if writer.send(message).await.is_err() {
                                failed = true;
                                break;
                            }
                        }
                        if failed || !batch.more { break; }
                    }
                    break;
                }
            }
            message = reader.next() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    if !enqueue_incoming(id, &connection, &inner, bytes.to_vec()) { break; }
                }
                Some(Ok(Message::Text(text))) => {
                    if !enqueue_incoming(id, &connection, &inner, text.as_bytes().to_vec()) { break; }
                }
                Some(Ok(Message::Ping(bytes))) => if writer.send(Message::Pong(bytes)).await.is_err() { break; },
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                _ => {}
            }
        }
    }
    let _ = writer.close().await;
    connection.outgoing.close();
    let wake = connection.incoming.close();
    if let Some(inner) = inner.upgrade() {
        if wake && let Some(sink) = &inner.sink {
            sink.emit(None, PluginEvent::WebsocketReady { plugin_id: connection.plugin.clone(), connection: id });
        }
        let retained = connection.clone();
        tokio::spawn(async move {
            tokio::time::sleep(CLOSED_HANDLE_TTL).await;
            let mut connections = inner.connections.lock();
            if connections.get(&id).is_some_and(|current| Arc::ptr_eq(current, &retained)) {
                connections.remove(&id);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{ErrorResponse, Request, Response},
    };

    #[allow(clippy::result_large_err)] // Required by tungstenite's callback signature.
    fn accept_test_protocol(request: &Request, mut response: Response) -> Result<Response, ErrorResponse> {
        assert_eq!(request.headers()["authorization"], "Bearer test");
        assert_eq!(request.headers()["sec-websocket-protocol"], "openidea.test.v1");
        response.headers_mut().insert("sec-websocket-protocol", "openidea.test.v1".parse().unwrap());
        Ok(response)
    }

    /// Records the data frames the server receives, text and binary, in order.
    async fn server() -> (String, tokio::task::JoinHandle<Vec<Message>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let socket = accept_hdr_async(stream, accept_test_protocol).await.unwrap();
            let (_, mut reader) = socket.split();
            let mut messages = Vec::new();
            while let Ok(Some(message)) = tokio::time::timeout(Duration::from_secs(2), reader.next()).await {
                match message.unwrap() {
                    message @ (Message::Binary(_) | Message::Text(_)) => messages.push(message),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            messages
        });
        (url, task)
    }

    fn manual(port: u16) -> ProxySettings {
        ProxySettings { mode: ProxyMode::Manual, host: "127.0.0.1".into(), port, ..Default::default() }
    }

    async fn head_of_first_connection(listener: TcpListener) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut client, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut byte).await.unwrap();
            head.push(byte[0]);
        }
        client.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await.unwrap();
        String::from_utf8(head).unwrap()
    }

    #[tokio::test]
    async fn a_manual_proxy_carries_the_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let settings = manual(listener.local_addr().unwrap().port());
        let proxy = tokio::spawn(head_of_first_connection(listener));
        let url = reqwest::Url::parse("wss://ws-target.invalid/socket").unwrap();
        assert!(open_stream(&url, &settings).await.is_err());
        // A connection that bypasses the proxy leaves it waiting, so bound the wait.
        let asked = tokio::time::timeout(Duration::from_secs(2), proxy).await.expect("the proxy was never asked");
        assert!(asked.unwrap().starts_with("CONNECT ws-target.invalid:443 HTTP/1.1\r\n"));
    }

    #[tokio::test]
    async fn loopback_stays_direct_in_every_mode() {
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let proxy_task = tokio::spawn(head_of_first_connection(proxy));
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url =
            reqwest::Url::parse(&format!("ws://localhost:{}/socket", target.local_addr().unwrap().port())).unwrap();
        let settings = manual(proxy_port);
        open_stream(&url, &settings).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), target.accept()).await.expect("no direct connection").unwrap();
        // Auto mode asks the system proxy, which may be set in the environment: loopback must not.
        open_stream(&url, &ProxySettings::default()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), target.accept()).await.expect("no direct connection").unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(200), proxy_task).await.is_err(), "the proxy was asked");
    }

    #[tokio::test]
    async fn an_ipv6_loopback_websocket_connects() {
        let Ok(listener) = TcpListener::bind("[::1]:0").await else { return }; // no IPv6 loopback here
        let url = format!("ws://[::1]:{}/socket", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.send(Message::Binary(vec![7].into())).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let hub = WebSocketHub::default();
        hub.connect("plugin", "/project", &url, &[], "", Duration::from_secs(2)).await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_refusing_proxy_says_why() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let settings = manual(listener.local_addr().unwrap().port());
        let proxy = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let (mut client, _) = listener.accept().await.unwrap();
            client.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await.unwrap();
            // Keep the socket open until the client has read the reply.
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let url = reqwest::Url::parse("wss://ws-target.invalid/socket").unwrap();
        let error = open_stream(&url, &settings).await.unwrap_err();
        assert!(error.message.contains("needs a login"), "{}", error.message);
        proxy.await.unwrap();
    }

    #[tokio::test]
    async fn outbound_message_reaches_the_websocket_server() {
        let (url, server) = server().await;
        let hub = WebSocketHub::default();
        let connection = hub
            .connect(
                "plugin",
                "/project",
                &url,
                &[("authorization".into(), "Bearer test".into())],
                "openidea.test.v1",
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        hub.send("plugin", connection, b"message".to_vec()).unwrap();
        hub.disconnect("plugin", connection).unwrap();
        assert_eq!(server.await.unwrap(), [Message::Binary(b"message".to_vec().into())]);
    }

    #[tokio::test]
    async fn text_and_binary_messages_keep_their_frame_type_and_order() {
        let (url, server) = server().await;
        let hub = WebSocketHub::default();
        let connection = hub
            .connect(
                "plugin",
                "/project",
                &url,
                &[("authorization".into(), "Bearer test".into())],
                "openidea.test.v1",
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        hub.send_text("plugin", connection, r#"{"type":"hello"}"#.into()).unwrap();
        hub.send("plugin", connection, vec![0, 159, 146, 150]).unwrap();
        hub.send_text("plugin", connection, "héllo ✓".into()).unwrap();
        hub.disconnect("plugin", connection).unwrap();
        assert_eq!(
            server.await.unwrap(),
            [
                Message::Text(r#"{"type":"hello"}"#.into()),
                Message::Binary(vec![0, 159, 146, 150].into()),
                Message::Text("héllo ✓".into()),
            ]
        );
    }

    #[tokio::test]
    async fn inbound_messages_can_be_drained_and_disconnect_cleans_the_handle() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_hdr_async(stream, accept_test_protocol).await.unwrap();
            socket.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let hub = WebSocketHub::default();
        let connection = hub
            .connect(
                "plugin",
                "/project",
                &url,
                &[("authorization".into(), "Bearer test".into())],
                "openidea.test.v1",
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        server.await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(
            hub.drain("plugin", connection, 1).unwrap(),
            WebSocketBatch { messages: vec![vec![1, 2, 3]], closed: true }
        );
        assert!(hub.drain("plugin", connection, 1).is_err());
    }

    #[tokio::test]
    async fn inbound_text_messages_can_be_drained_and_emit_ready() {
        struct RecordingSink(Mutex<Vec<PluginEvent>>);
        impl PluginEventSink for RecordingSink {
            fn emit(&self, _client: Option<&str>, event: PluginEvent) {
                self.0.lock().push(event);
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.send(Message::Text(r#"{"type":"hello"}"#.into())).await.unwrap();
            socket.send(Message::Text(r#"{"type":"message","text":"test 2"}"#.into())).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let sink = Arc::new(RecordingSink(Mutex::new(Vec::new())));
        let hub = WebSocketHub::new(sink.clone());
        let connection = hub.connect("plugin", "/project", &url, &[], "", Duration::from_secs(1)).await.unwrap();
        server.await.unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        let mut messages = Vec::new();
        let mut closed = false;
        while tokio::time::Instant::now() < deadline {
            let batch = hub.drain("plugin", connection, 8).unwrap();
            messages.extend(batch.messages);
            if batch.closed {
                closed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(closed, "expected WebSocket connection to close within timeout");
        assert_eq!(messages, vec![br#"{"type":"hello"}"#.to_vec(), br#"{"type":"message","text":"test 2"}"#.to_vec()]);
        let events = sink.0.lock();
        assert!(
            events.iter().any(|e| matches!(
                e,
                PluginEvent::WebsocketReady { plugin_id, connection: c } if plugin_id == "plugin" && *c == connection
            )),
            "expected WebsocketReady event, got: {events:?}"
        );
    }

    #[test]
    fn send_rejects_full_queues_without_reporting_success() {
        let hub = WebSocketHub::default();
        let (stop, _) = watch::channel(false);
        let connection = Arc::new(Connection {
            plugin: "plugin".into(),
            outgoing: Arc::new(Inbox::new(1, MAX_BYTES, MAX_FRAME)),
            incoming: Arc::new(Inbox::new(1, MAX_BYTES, MAX_FRAME)),
            wake: Notify::new(),
            stop,
        });
        hub.0.connections.lock().insert(1, connection.clone());

        assert!(hub.send("other-plugin", 1, b"cross-plugin".to_vec()).is_err());
        assert!(hub.send_text("other-plugin", 1, "cross-plugin".into()).is_err());
        assert!(hub.drain("other-plugin", 1, 1).is_err());
        assert!(hub.send("plugin", 1, b"first".to_vec()).is_ok());
        assert!(hub.send_text("plugin", 1, "second".into()).unwrap_err().contains("rejected"));
        assert_eq!(connection.outgoing.drain(1).messages, [Message::Binary(b"first".to_vec().into())]);
    }

    #[test]
    fn websocket_urls_require_tls_and_keep_credentials_out_of_the_url() {
        assert!(validate_url("wss://relay.example/socket").is_ok());
        assert!(validate_url("wss://relay.example/socket?channel=main&token=opaque").is_ok());
        assert!(validate_url("ws://127.0.0.1:9000/socket").is_ok());
        assert!(validate_url("ws://[::1]:9000/socket").is_ok());
        assert!(validate_url("ws://localhost:9000/socket").is_ok());
        assert!(validate_url("ws://relay.example/socket").unwrap_err().contains("WSS"));
        assert!(validate_url("wss://token@relay.example/socket").is_err());
        assert!(validate_url("wss://relay.example/socket#fragment").is_err());
        assert!(protected_header("Host"));
        assert!(protected_header("Connection"));
        assert!(protected_header("Upgrade"));
        assert!(protected_header("Sec-WebSocket-Key"));
        assert!(!protected_header("Cookie"));
        assert!(!protected_header("X-API-Key"));
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)] // Required by tungstenite's callback signature.
    async fn optional_subprotocol_and_custom_headers_reach_the_handshake() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket?channel=main", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_hdr_async(stream, |request: &Request, response: Response| {
                assert_eq!(request.headers()["cookie"], "session=test");
                assert_eq!(request.headers()["x-api-key"], "key");
                assert!(request.headers().get("sec-websocket-protocol").is_none());
                Ok(response)
            })
            .await
            .unwrap();
            socket.close(None).await.unwrap();
        });
        let hub = WebSocketHub::default();
        let connection = hub
            .connect(
                "plugin",
                "/project",
                &url,
                &[("cookie".into(), "session=test".into()), ("x-api-key".into(), "key".into())],
                "",
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        hub.disconnect("plugin", connection).unwrap();
        server.await.unwrap();
    }

    #[test]
    fn connection_limit_is_enforced_before_connecting() {
        let hub = WebSocketHub::default();
        for _ in 0..MAX_CONNECTIONS_PER_PLUGIN {
            hub.reserve("plugin").unwrap();
        }
        assert_eq!(
            hub.reserve("plugin"),
            Err(ConnectError::Invalid("at most 8 WebSocket connections per plugin".into()))
        );
        for _ in 0..MAX_CONNECTIONS_PER_PLUGIN {
            hub.release("plugin");
        }
    }
}

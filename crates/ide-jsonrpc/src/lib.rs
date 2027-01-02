//! Transport shared by the LSP and DAP clients.
//!
//! * [`framing`]: `Content-Length` header framing over any async byte stream
//!   (used by both protocols), and newline-delimited JSON ([`Framing::Lines`],
//!   the Agent Client Protocol).
//! * [`Peer`]: a JSON-RPC 2.0 endpoint with request/response correlation,
//!   cancellation (`$/cancelRequest`) and handlers for server→client traffic.

pub mod output;

pub mod framing {
    use crate::output::trim_line_end as trim_line;
    use std::io::{Error, ErrorKind};
    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite};

    /// Upper bound for one message body; anything larger is treated as a corrupt stream.
    pub const MAX_MESSAGE_LEN: usize = 256 * 1024 * 1024;
    /// Bodies below this are sent as they are: gzip saves nothing on a small message.
    const COMPRESS_MIN: usize = 1024;
    /// Bodies from this size are compressed off the async threads.
    const COMPRESS_BLOCKING: usize = 256 * 1024;
    /// Upper bound for one header line.
    const MAX_HEADER_LINE: u64 = 8 * 1024;

    /// Reads one framed message body.
    ///
    /// Returns `Ok(None)` on a clean EOF between messages. Header names are
    /// matched case-insensitively, unknown headers (e.g. `Content-Type`) are
    /// ignored, and both `\r\n` and bare `\n` line endings are accepted.
    pub async fn read_message<R: AsyncBufRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
        read_message_or_noise(reader, &mut |line| {
            tracing::warn!("jsonrpc: ignoring output outside the protocol: {}", crate::output::decode(line));
        })
        .await
    }

    /// [`read_message`] that hands lines which can't start a message header (a
    /// launcher's or runtime's own output on stdout, in any encoding) to `on_noise`
    /// and skips them, instead of failing on them.
    pub async fn read_message_or_noise<R: AsyncBufRead + Unpin>(
        reader: &mut R,
        on_noise: &mut (dyn FnMut(&[u8]) + Send),
    ) -> std::io::Result<Option<Vec<u8>>> {
        let mut content_length: Option<usize> = None;
        let mut gzip = false;
        let mut saw_any = false;
        let mut line = Vec::with_capacity(64);
        loop {
            line.clear();
            let n = (&mut *reader).take(MAX_HEADER_LINE).read_until(b'\n', &mut line).await?;
            if n == 0 {
                if saw_any {
                    return Err(Error::new(ErrorKind::UnexpectedEof, "EOF inside message header"));
                }
                return Ok(None);
            }
            // A UTF-16LE line break is `\n\0`: the cut after `\n` leaves a NUL at the start of the
            // next line, which would turn the `Content-Length` after it into noise.
            let nuls = line.iter().take_while(|&&b| b == 0).count();
            line.drain(..nuls);
            if line.last() != Some(&b'\n') {
                if !saw_any && header(&line).is_none() {
                    on_noise(trim_line(&line));
                    if n as u64 >= MAX_HEADER_LINE {
                        return match discard_until_newline(reader, line.len()).await? {
                            true => continue,
                            false => Ok(None),
                        };
                    }
                    // Output without a final newline, then EOF (`pause` waiting for a key).
                    return Ok(None);
                }
                if n as u64 >= MAX_HEADER_LINE {
                    return Err(Error::new(ErrorKind::InvalidData, "header line too long"));
                }
                return Err(Error::new(ErrorKind::UnexpectedEof, "EOF inside message header"));
            }
            let text = trim_line(&line);
            if text.is_empty() {
                if content_length.is_some() {
                    break;
                }
                if saw_any {
                    return Err(Error::new(ErrorKind::InvalidData, "message header without Content-Length"));
                }
                // Tolerate stray blank lines between messages.
                continue;
            }
            let Some((name, value)) = header(text) else {
                if !saw_any {
                    on_noise(text);
                    continue;
                }
                return Err(Error::new(
                    ErrorKind::InvalidData,
                    format!("malformed header line: {:?}", crate::output::decode(text)),
                ));
            };
            saw_any = true;
            if name.eq_ignore_ascii_case("content-length") {
                let len: usize = value
                    .trim()
                    .parse()
                    .map_err(|_| Error::new(ErrorKind::InvalidData, format!("invalid Content-Length: {value:?}")))?;
                if len > MAX_MESSAGE_LEN {
                    return Err(Error::new(ErrorKind::InvalidData, format!("message too large: {len} bytes")));
                }
                content_length = Some(len);
            } else if name.eq_ignore_ascii_case("content-encoding") {
                gzip = match value.trim() {
                    "gzip" => true,
                    "identity" => false,
                    other => {
                        return Err(Error::new(ErrorKind::InvalidData, format!("unknown Content-Encoding: {other:?}")));
                    }
                };
            }
        }
        let len = content_length.unwrap_or_default();
        let mut body = vec![0u8; len];
        reader.read_exact(&mut body).await?;
        Ok(Some(if gzip { gunzip(&body, MAX_MESSAGE_LEN)? } else { body }))
    }

    /// Decompresses `body`, refusing more than `max` bytes of output.
    pub(crate) fn gunzip(body: &[u8], max: usize) -> std::io::Result<Vec<u8>> {
        use std::io::Read;
        let mut out = Vec::with_capacity(body.len().saturating_mul(4).min(max));
        flate2::read::GzDecoder::new(body).take(max as u64 + 1).read_to_end(&mut out)?;
        if out.len() > max {
            return Err(Error::new(ErrorKind::InvalidData, "message too large once decompressed"));
        }
        Ok(out)
    }

    /// `body` for a peer that accepts gzip, and whether it is compressed.
    pub(crate) async fn compress(body: Vec<u8>) -> (Vec<u8>, bool) {
        if body.len() < COMPRESS_MIN {
            return (body, false);
        }
        let long = body.len() >= COMPRESS_BLOCKING;
        let encode = move || {
            use std::io::Write;
            let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            match encoder.write_all(&body).and_then(|()| encoder.finish()) {
                Ok(packed) if packed.len() < body.len() => (packed, true),
                _ => (body, false),
            }
        };
        if long { tokio::task::spawn_blocking(encode).await.expect("gzip does not panic") } else { encode() }
    }

    /// Consumes the rest of a long noise line after a `prefix_len`-byte prefix was already reported.
    async fn discard_until_newline<R: AsyncBufRead + Unpin>(
        reader: &mut R,
        prefix_len: usize,
    ) -> std::io::Result<bool> {
        let mut chunk = Vec::with_capacity(4096);
        let mut total = prefix_len;
        loop {
            chunk.clear();
            let budget = MAX_MESSAGE_LEN.saturating_sub(total).min(4096);
            if budget == 0 {
                return Err(Error::new(ErrorKind::InvalidData, "noise line too long"));
            }
            let n = reader.take(budget as u64).read_until(b'\n', &mut chunk).await?;
            if n == 0 {
                return Ok(false);
            }
            total += n;
            if chunk.last() == Some(&b'\n') {
                return Ok(true);
            }
        }
    }

    /// `name: value` with a header-like name (a token, no spaces), else `None`.
    fn header(line: &[u8]) -> Option<(&str, &str)> {
        let text = std::str::from_utf8(trim_line(line)).ok()?;
        let (name, value) = text.split_once(':')?;
        let token = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        token.then_some((name, value))
    }

    /// Writes one framed message and flushes once.
    pub async fn write_message<W: AsyncWrite + Unpin>(writer: &mut W, body: &[u8]) -> std::io::Result<()> {
        super::Framing::ContentLength.write(writer, body, false, None).await
    }

    /// Reads one newline-terminated message, skipping blank lines.
    pub async fn read_line_message<R: AsyncBufRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = (&mut *reader).take(MAX_MESSAGE_LEN as u64 + 1).read_until(b'\n', &mut line).await?;
            if n == 0 {
                return Ok(None);
            }
            if line.len() > MAX_MESSAGE_LEN {
                return Err(Error::new(ErrorKind::InvalidData, "message too large"));
            }
            let text = trim_line(&line);
            if !text.iter().all(u8::is_ascii_whitespace) {
                return Ok(Some(text.to_vec()));
            }
        }
    }

    /// Writes one message followed by `\n` and flushes once.
    pub async fn write_line_message<W: AsyncWrite + Unpin>(writer: &mut W, body: &[u8]) -> std::io::Result<()> {
        super::Framing::Lines.write(writer, body, false, None).await
    }
}

use parking_lot::Mutex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

#[derive(Debug, thiserror::Error)]
pub enum RpcError {
    #[error("server error {code}: {message}")]
    Server { code: i64, message: String, data: Option<Value> },
    #[error("request cancelled")]
    Cancelled,
    #[error("connection closed")]
    Closed,
    #[error("timed out")]
    Timeout,
    #[error("invalid message: {0}")]
    Protocol(String),
}

impl From<RpcError> for ide_core::IdeError {
    fn from(e: RpcError) -> Self {
        use ide_core::error::ErrorKind;
        let kind = match e {
            RpcError::Cancelled => ErrorKind::Cancelled,
            RpcError::Closed => ErrorKind::Unavailable,
            _ => ErrorKind::Protocol,
        };
        ide_core::IdeError::new(kind, e.to_string())
    }
}

/// Standard JSON-RPC / LSP error codes.
pub mod codes {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;
    /// LSP `RequestFailed`: the request was understood and could not be carried out; the
    /// message says why.
    pub const REQUEST_FAILED: i64 = -32803;
    /// LSP `ServerCancelled`.
    pub const SERVER_CANCELLED: i64 = -32802;
    /// LSP `ContentModified`.
    pub const CONTENT_MODIFIED: i64 = -32801;
    /// LSP `RequestCancelled`.
    pub const REQUEST_CANCELLED: i64 = -32800;
}

/// Handles messages initiated by the remote side.
///
/// Calls run on blocking-capable threads, never on the reader task, so a slow
/// handler cannot stall response delivery. Notifications are delivered one at
/// a time in arrival order; requests run concurrently, each once every
/// notification that arrived before it has been handled. So `on_notification`
/// must not wait for the remote side (a response to our request may depend on
/// its request to us, which would then never start); hand such work to a task.
pub trait Handler: Send + Sync + 'static {
    fn on_notification(&self, method: &str, params: Value);
    /// Respond to a server→client request (e.g. `workspace/configuration`).
    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)>;

    /// Whether wire traces may include message bodies on this connection.
    fn trace_payloads(&self) -> bool {
        true
    }

    /// [`on_request`](Self::on_request) for handlers whose errors carry `data`.
    fn on_request_with_data(&self, method: &str, params: Value) -> Result<Value, (i64, String, Option<Value>)> {
        self.on_request(method, params).map_err(|(code, message)| (code, message, None))
    }

    /// [`on_request_with_data`](Self::on_request_with_data) with the request as received, for
    /// handlers that need what `Value` drops, such as the order of an object's keys. This is the
    /// one the connection calls.
    fn on_request_raw(&self, method: &str, params: Value, _raw: &[u8]) -> Result<Value, (i64, String, Option<Value>)> {
        self.on_request_with_data(method, params)
    }

    /// Called once the response to a `method` request is queued: what it sends follows the response.
    fn after_response(&self, _method: &str) {}

    /// Called once the connection has closed, after its last notification.
    fn on_closed(&self) {}

    /// Adjusts every message from the peer (responses included) before it is dispatched, e.g.
    /// to repair values the peer spells more loosely than the types that read them accept.
    fn normalize_incoming(&self, _message: &mut Value) {}
}

/// A [`Handler`] that ignores notifications and rejects requests.
pub struct NoopHandler;

impl Handler for NoopHandler {
    fn on_notification(&self, _: &str, _: Value) {}
    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Err((codes::METHOD_NOT_FOUND, format!("unhandled method {method}")))
    }
}

type Pending = HashMap<i64, oneshot::Sender<Result<Value, RpcError>>>;

enum Outgoing {
    /// A request or a notification.
    Message(Vec<u8>),
    Reply(Vec<u8>),
    Flush(oneshot::Sender<()>),
    /// Closes what the peer reads, after everything queued before it.
    Close,
}

// Charge at least one slot per frame, and more for large replies. This bounds both
// the number of pending events and their bytes while allowing one maximum-size frame.
const SLOT_BYTES: usize = 64 * 1024;
const WRITE_SLOTS: usize = framing::MAX_MESSAGE_LEN / SLOT_BYTES;

/// Largest reply a bounded peer writes ahead of larger ones.
const SMALL_REPLY: usize = SLOT_BYTES;
/// How many bytes of small replies may pass a waiting large one before it is written.
const MAX_OVERTAKEN: usize = 1024 * 1024;

type Queued = (Outgoing, Option<tokio::sync::OwnedSemaphorePermit>);

/// Frames of a bounded peer that wait for the writer. Replies answer concurrent requests, so
/// they have no order among themselves and a small one may pass large ones. Nothing passes a
/// notification, a request or a flush, and those pass nothing.
#[derive(Default)]
struct WriteQueue {
    frames: VecDeque<Queued>,
    /// Bytes that passed the large reply at the front.
    overtaken: usize,
}

impl WriteQueue {
    fn pop(&mut self) -> Option<Queued> {
        if self.overtaken < MAX_OVERTAKEN {
            let replies = self.frames.iter().map_while(|(frame, _)| match frame {
                Outgoing::Reply(body) => Some(body.len()),
                _ => None,
            });
            if let Some((at, len)) = replies.enumerate().find(|&(_, len)| len <= SMALL_REPLY)
                && at > 0
            {
                self.overtaken += len;
                return self.frames.remove(at);
            }
        }
        self.overtaken = 0;
        self.frames.pop_front()
    }
}

struct Inner {
    out: mpsc::UnboundedSender<Queued>,
    write_slots: Option<Arc<tokio::sync::Semaphore>>,
    pending: Mutex<Pending>,
    next_id: AtomicI64,
    trace_payloads: bool,
    /// The peer said it reads gzip bodies.
    compress: AtomicBool,
    /// Set once the transport is gone; new requests fail fast.
    transport_closed: AtomicBool,
    /// A write or flush made no progress for the configured timeout.
    write_timed_out: AtomicBool,
    /// `None` while open; `Some(exit code)` once fully closed.
    closed: watch::Sender<Option<Option<i32>>>,
    /// Fired by [`Peer::kill`]; stops tasks and kills the child.
    kill: CancellationToken,
    /// Shared PID slot (`0` = none). Updated live when an in-process shim owns the child.
    pid: Arc<AtomicU32>,
    /// Fired when the reader task has stopped (EOF, error or kill).
    reader_done: CancellationToken,
    /// Fired once the child process has exited and been reaped (after [`Peer::kill`],
    /// also what it started); at once when there is no child.
    exited: CancellationToken,
}

impl Inner {
    fn trace_message(&self, direction: &str, body: &[u8]) {
        if self.trace_payloads {
            tracing::trace!(target: "ide_jsonrpc::wire", "{direction} {}", String::from_utf8_lossy(body));
        } else {
            tracing::trace!(target: "ide_jsonrpc::wire", "{direction} {} bytes", body.len());
        }
    }

    fn send_body(&self, body: Vec<u8>) -> Result<(), RpcError> {
        self.send(body, Outgoing::Message)
    }

    fn send(&self, body: Vec<u8>, frame: fn(Vec<u8>) -> Outgoing) -> Result<(), RpcError> {
        if self.transport_closed.load(Ordering::Acquire) {
            return Err(RpcError::Closed);
        }
        self.trace_message("-->", &body);
        self.enqueue(frame(body))
    }

    fn enqueue(&self, frame: Outgoing) -> Result<(), RpcError> {
        let permit = if let Some(slots) = &self.write_slots {
            let count = match &frame {
                Outgoing::Message(body) | Outgoing::Reply(body) => body.len().div_ceil(SLOT_BYTES),
                Outgoing::Flush(_) | Outgoing::Close => 1,
            };
            // Called from synchronous event sinks. Never wait for a slow client or
            // silently drop part of its ordered event stream.
            let Ok(permit) = slots.clone().try_acquire_many_owned(count as u32) else {
                tracing::warn!("jsonrpc outbound queue full, disconnecting slow client");
                self.kill.cancel();
                return Err(RpcError::Closed);
            };
            Some(permit)
        } else {
            None
        };
        self.out.send((frame, permit)).map_err(|_| RpcError::Closed)
    }

    /// Fails every in-flight request and refuses new ones.
    fn close_transport(&self) {
        self.transport_closed.store(true, Ordering::Release);
        let pending = std::mem::take(&mut *self.pending.lock());
        for (_, tx) in pending {
            let _ = tx.send(Err(RpcError::Closed));
        }
    }

    fn mark_closed(&self, code: Option<i32>) {
        self.close_transport();
        self.closed.send_if_modified(|state| {
            if state.is_none() {
                *state = Some(code);
                true
            } else {
                false
            }
        });
    }
}

/// How messages are delimited on the wire.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Framing {
    /// `Content-Length` headers (LSP, DAP).
    #[default]
    ContentLength,
    /// One JSON message per line (Agent Client Protocol).
    Lines,
}

impl Framing {
    async fn read<R: tokio::io::AsyncBufRead + Unpin>(
        self,
        reader: &mut R,
        on_noise: &mut (dyn FnMut(&[u8]) + Send),
    ) -> std::io::Result<Option<Vec<u8>>> {
        match self {
            Framing::ContentLength => framing::read_message_or_noise(reader, on_noise).await,
            Framing::Lines => loop {
                let Some(line) = framing::read_line_message(reader).await? else { return Ok(None) };
                match line.iter().find(|b| !b.is_ascii_whitespace()) {
                    Some(b'{' | b'[') => return Ok(Some(line)),
                    _ => on_noise(&line),
                }
            },
        }
    }

    async fn write<W: AsyncWrite + Unpin>(
        self,
        writer: &mut W,
        body: &[u8],
        gzip: bool,
        write_timeout: Option<std::time::Duration>,
    ) -> std::io::Result<()> {
        use std::io::IoSlice;
        use tokio::io::AsyncWriteExt;
        use tokio::time::timeout;

        let (header, trailer): (String, &[u8]) = match self {
            Framing::ContentLength => {
                let encoding = if gzip { "Content-Encoding: gzip\r\n" } else { "" };
                (format!("Content-Length: {}\r\n{encoding}\r\n", body.len()), b"")
            }
            Framing::Lines => (String::new(), b"\n"),
        };
        let parts = [header.as_bytes(), body, trailer];
        // Without vectored writes each part would go out on its own (a syscall, a packet or a
        // blocking task apiece), so those writers get the frame in one buffer.
        let joined = (!writer.is_write_vectored()).then(|| parts.concat());
        let mut slices = match &joined {
            Some(frame) => [frame.as_slice(), &[], &[]],
            None => parts,
        }
        .map(IoSlice::new);
        let mut remaining = &mut slices[..];
        IoSlice::advance_slices(&mut remaining, 0);
        // A large frame can take many timeout intervals on a slow link.
        while !remaining.is_empty() {
            let write = writer.write_vectored(remaining);
            let n = match write_timeout {
                Some(limit) => timeout(limit, write).await??,
                None => write.await?,
            };
            if n == 0 {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            IoSlice::advance_slices(&mut remaining, n);
        }
        match write_timeout {
            Some(limit) => timeout(limit, writer.flush()).await?,
            None => writer.flush().await,
        }
    }
}

/// How long a process that exited is given for its last output to be read.
const OUTPUT_DRAIN: std::time::Duration = std::time::Duration::from_secs(1);

/// A notification whose JSON-RPC body is already serialized.
///
/// Built by [`Peer::prepare_notify`] so a caller can serialise outside a lock
/// and enqueue later with [`Peer::send_prepared`].
#[derive(Clone)]
pub struct PreparedNotify {
    body: Vec<u8>,
}

/// A connected JSON-RPC peer. Cloning shares the connection.
#[derive(Clone)]
pub struct Peer {
    inner: Arc<Inner>,
    _owner: Arc<KillOnDrop>,
}

/// Tears the connection down once the last [`Peer`] clone is dropped.
struct KillOnDrop(CancellationToken);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// The program [`Peer::spawn_framed`] runs: a bare name resolved against the
/// child's `PATH` (a caller's `env` PATH, else the login shell's, else ours), so
/// that on Windows `PATHEXT` names (`codex` → `codex.cmd`) start; anything else
/// is kept as given.
pub fn resolve_spawn_program(command: &str, env: &[(String, String)]) -> std::path::PathBuf {
    let path = std::path::Path::new(command);
    if path.components().count() > 1 || path.is_absolute() {
        return path.to_path_buf();
    }
    if let Some(found) = env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .and_then(|(_, v)| ide_core::process::find_executable(command, std::ffi::OsStr::new(v)))
    {
        return found;
    }
    if let Some(shell_path) = ide_core::process::shell_env().find(|(k, _)| k == "PATH").map(|(_, v)| v)
        && let Some(found) = ide_core::process::find_executable(command, &shell_path)
    {
        return found;
    }
    ide_core::process::find_executable(command, &ide_core::tool_path::search_path())
        .unwrap_or_else(|| path.to_path_buf())
}

impl Peer {
    /// Spawns `command` and speaks JSON-RPC over its stdio. Stderr lines, and
    /// stdout lines that are not part of a message (a launcher's own output), are
    /// decoded (see [`output::decode`]) and forwarded to `tracing` and to `on_stderr`.
    ///
    /// Must be called from within a Tokio runtime.
    pub fn spawn(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> std::io::Result<Self> {
        Self::spawn_framed(command, args, cwd, env, handler, on_stderr, Framing::ContentLength)
    }

    /// [`spawn`](Self::spawn) without the Auto mode's proxy
    /// ([`ide_core::process::set_auto_proxy`]), for a server that hands its own environment to
    /// programs launched with a user's variables.
    pub fn spawn_without_auto_proxy(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> std::io::Result<Self> {
        let later = &[ide_core::process::NO_AUTO_PROXY];
        Self::spawn_process(command, args, cwd, env, handler, on_stderr, Framing::ContentLength, later, None)
    }

    /// [`spawn_without_auto_proxy`](Self::spawn_without_auto_proxy) that kills the process if a
    /// write or flush makes no progress for `write_timeout`. The outbound queue stays unbounded.
    pub fn spawn_without_auto_proxy_with_write_timeout(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        write_timeout: std::time::Duration,
    ) -> std::io::Result<Self> {
        let later = &[ide_core::process::NO_AUTO_PROXY];
        Self::spawn_process(
            command,
            args,
            cwd,
            env,
            handler,
            on_stderr,
            Framing::ContentLength,
            later,
            Some(write_timeout),
        )
    }

    /// [`spawn`](Self::spawn) with the given wire framing.
    pub fn spawn_framed(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        framing: Framing,
    ) -> std::io::Result<Self> {
        Self::spawn_process(command, args, cwd, env, handler, on_stderr, framing, &[], None)
    }

    /// [`spawn`](Self::spawn) that kills the process if a write or flush makes no progress
    /// for `write_timeout`. Unlike [`connect_bounded`](Self::connect_bounded), the outbound
    /// queue stays unbounded.
    pub fn spawn_with_write_timeout(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        write_timeout: std::time::Duration,
    ) -> std::io::Result<Self> {
        Self::spawn_process(
            command,
            args,
            cwd,
            env,
            handler,
            on_stderr,
            Framing::ContentLength,
            &[],
            Some(write_timeout),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_process(
        command: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &[(String, String)],
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        framing: Framing,
        later: &[&str],
        write_timeout: Option<std::time::Duration>,
    ) -> std::io::Result<Self> {
        use std::process::Stdio;
        // Windows resolves a bare name only as `.exe`; find the file a child
        // would (`PATH` × `PATHEXT`, e.g. `codex` → `codex.cmd`) first.
        let resolved = resolve_spawn_program(command, env);
        let mut cmd = tokio::process::Command::new(&resolved);
        // The working directory first: it picks the project's environment.
        cmd.current_dir(cwd)
            .envs(ide_core::process::shell_env_in(cwd))
            .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        ide_core::process::prepare_with(cmd.as_std_mut(), later);
        // Wrappers (`npx`, `codex.cmd`, launcher scripts) start the real server as a child:
        // stopping the connection stops the whole tree.
        ide_core::process::own_group(cmd.as_std_mut());
        cmd.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("child stdin unavailable"))?;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("child stdout unavailable"))?;
        let stderr = child.stderr.take();
        let pid = Arc::new(AtomicU32::new(child.id().unwrap_or(0)));

        let on_output: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_stderr);
        let peer = Self::start(
            stdout,
            stdin,
            handler,
            false,
            true,
            pid,
            framing,
            Some(on_output.clone()),
            false,
            write_timeout,
        );

        let stderr_task = stderr.map(|stderr| {
            let name = command.to_owned();
            tokio::spawn(output::read_lines(stderr, move |text| {
                tracing::debug!(target: "ide_jsonrpc::stderr", "[{name}] {text}");
                on_output(text);
            }))
        });

        peer.supervise(child, stderr_task);
        Ok(peer)
    }

    /// Kills `child` when the connection is torn down; closes the connection when it exits.
    /// After an exit of its own, the connection is reported closed only once what the
    /// process wrote last (stderr, stray stdout) has been read, so a crash report has it.
    fn supervise(&self, mut child: tokio::process::Child, stderr_task: Option<tokio::task::JoinHandle<()>>) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let (status, killed) = tokio::select! {
                status = child.wait() => (status.ok(), false),
                _ = inner.kill.cancelled() => {
                    if let Some(pid) = child.id() {
                        let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
                    }
                    let _ = child.start_kill();
                    (child.wait().await.ok(), true)
                }
            };
            inner.exited.cancel();
            if !killed {
                // Bounded: a grandchild may keep the pipes open.
                let drained = async {
                    if let Some(task) = stderr_task {
                        let _ = task.await;
                    }
                    inner.reader_done.cancelled().await;
                };
                let _ = tokio::time::timeout(OUTPUT_DRAIN, drained).await;
            }
            inner.mark_closed(status.and_then(|s| s.code()));
        });
    }

    /// Speaks JSON-RPC over arbitrary byte streams (in-memory pipes in tests, TCP sockets).
    /// The connection is considered closed when `reader` reaches EOF.
    ///
    /// Must be called from within a Tokio runtime.
    pub fn connect<R, W>(reader: R, writer: W, handler: Arc<dyn Handler>) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::start(
            reader,
            writer,
            handler,
            true,
            false,
            Arc::new(AtomicU32::new(0)),
            Framing::ContentLength,
            None,
            false,
            None,
        )
    }

    /// Like [`Peer::connect`], with diagnostics from a launcher sharing the stdout stream.
    pub fn connect_with_output<R, W>(
        reader: R,
        writer: W,
        handler: Arc<dyn Handler>,
        on_output: impl Fn(String) + Send + Sync + 'static,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::start(
            reader,
            writer,
            handler,
            true,
            false,
            Arc::new(AtomicU32::new(0)),
            Framing::ContentLength,
            Some(Arc::new(on_output)),
            false,
            None,
        )
    }

    /// [`connect`](Self::connect) with the given wire framing.
    pub fn connect_framed<R, W>(reader: R, writer: W, handler: Arc<dyn Handler>, framing: Framing) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::start(reader, writer, handler, true, false, Arc::new(AtomicU32::new(0)), framing, None, false, None)
    }

    /// [`connect_framed`](Self::connect_framed) reporting the PID of a child process managed
    /// outside this peer (for example, by an in-process protocol shim).
    pub fn connect_framed_with_pid<R, W>(
        reader: R,
        writer: W,
        handler: Arc<dyn Handler>,
        framing: Framing,
        pid: Arc<AtomicU32>,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::start(reader, writer, handler, true, false, pid, framing, None, false, None)
    }

    /// [`Peer::connect`] over streams served by `child` (a server reached over a socket
    /// it listens on): the child is killed with the connection, and its exit closes it.
    ///
    /// Must be called from within a Tokio runtime.
    pub fn connect_with_child<R, W>(
        reader: R,
        writer: W,
        handler: Arc<dyn Handler>,
        child: tokio::process::Child,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let pid = Arc::new(AtomicU32::new(child.id().unwrap_or(0)));
        let peer = Self::start(reader, writer, handler, true, true, pid, Framing::ContentLength, None, false, None);
        peer.supervise(child, None);
        peer
    }

    /// Persistent server connection. Disconnect if its outbound queue fills or
    /// a write or flush makes no progress for `write_timeout`. A small reply doesn't wait
    /// for large replies queued before it; everything else is written in order.
    pub fn connect_bounded<R, W>(
        reader: R,
        writer: W,
        handler: Arc<dyn Handler>,
        write_timeout: std::time::Duration,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::start(
            reader,
            writer,
            handler,
            true,
            false,
            Arc::new(AtomicU32::new(0)),
            Framing::ContentLength,
            None,
            true,
            Some(write_timeout),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start<R, W>(
        reader: R,
        mut writer: W,
        handler: Arc<dyn Handler>,
        close_on_eof: bool,
        supervised: bool,
        pid: Arc<AtomicU32>,
        framing: Framing,
        on_noise: Option<Arc<dyn Fn(String) + Send + Sync>>,
        bound_queue: bool,
        write_timeout: Option<std::time::Duration>,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (closed, _) = watch::channel(None);
        let inner = Arc::new(Inner {
            out: out_tx,
            write_slots: bound_queue.then(|| Arc::new(tokio::sync::Semaphore::new(WRITE_SLOTS))),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            trace_payloads: handler.trace_payloads(),
            compress: AtomicBool::new(false),
            transport_closed: AtomicBool::new(false),
            write_timed_out: AtomicBool::new(false),
            closed,
            kill: CancellationToken::new(),
            pid,
            reader_done: CancellationToken::new(),
            exited: CancellationToken::new(),
        });
        if !supervised {
            inner.exited.cancel();
        }

        // Writer: a single task drains the queue so messages never interleave. A frame can't be
        // interrupted, so a reply still waits for the one being written.
        {
            let kill = inner.kill.clone();
            let weak = Arc::downgrade(&inner);
            tokio::spawn(async move {
                let mut queue = WriteQueue::default();
                loop {
                    if queue.frames.is_empty() {
                        let frame = tokio::select! {
                            frame = out_rx.recv() => frame,
                            _ = kill.cancelled() => None,
                        };
                        let Some(frame) = frame else { break };
                        queue.frames.push_back(frame);
                    } else if kill.is_cancelled() {
                        break;
                    }
                    // Other peers never have more than one frame here: they write in queue order.
                    if bound_queue {
                        while let Ok(frame) = out_rx.try_recv() {
                            queue.frames.push_back(frame);
                        }
                    }
                    let Some((frame, _permit)) = queue.pop() else { break };
                    let body = match frame {
                        Outgoing::Message(body) | Outgoing::Reply(body) => body,
                        Outgoing::Flush(done) => {
                            let _ = done.send(());
                            continue;
                        }
                        Outgoing::Close => break,
                    };
                    let accepts_gzip = framing == Framing::ContentLength
                        && weak.upgrade().is_some_and(|inner| inner.compress.load(Ordering::Acquire));
                    let (body, gzip) = if accepts_gzip { framing::compress(body).await } else { (body, false) };
                    let write = framing.write(&mut writer, &body, gzip, write_timeout);
                    let result = if write_timeout.is_some() {
                        tokio::select! {
                            _ = kill.cancelled() => return,
                            result = write => result,
                        }
                    } else {
                        write.await
                    };
                    if let Err(e) = result {
                        if e.kind() == std::io::ErrorKind::TimedOut {
                            tracing::warn!("jsonrpc: the peer stopped reading its input");
                            if let Some(inner) = weak.upgrade() {
                                inner.write_timed_out.store(true, Ordering::Release);
                                inner.close_transport();
                            }
                        } else {
                            tracing::debug!("jsonrpc write failed: {e}");
                            if let Some(inner) = weak.upgrade() {
                                inner.close_transport();
                            }
                        }
                        if write_timeout.is_some() {
                            kill.cancel();
                            return;
                        }
                        break;
                    }
                }
                let _ = tokio::io::AsyncWriteExt::shutdown(&mut writer).await;
            });
        }

        // Notifications are delivered in order on a dedicated thread. Requests start from the same
        // queue, so a request handler sees every notification that arrived before it, and responses
        // complete from it, so a caller sees the notifications sent before its response (a streamed
        // result's last values).
        let (notif_tx, notif_rx) = std::sync::mpsc::channel::<Incoming>();
        {
            let handler = handler.clone();
            let inner = inner.clone();
            let runtime = tokio::runtime::Handle::current();
            std::thread::Builder::new()
                .name("jsonrpc-notify".into())
                .spawn(move || {
                    while let Ok(msg) = notif_rx.recv() {
                        match msg {
                            Incoming::Notification(method, params) => {
                                let h = handler.clone();
                                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    h.on_notification(&method, params)
                                }));
                                if result.is_err() {
                                    tracing::error!("jsonrpc notification handler panicked on {method}");
                                }
                            }
                            Incoming::Request(id, method, params, raw) => {
                                runtime.spawn(handle_request(inner.clone(), handler.clone(), id, method, params, raw));
                            }
                            Incoming::Response(tx, result) => {
                                let _ = tx.send(result);
                            }
                        }
                    }
                    handler.on_closed();
                })
                .expect("spawn jsonrpc notification thread");
        }

        // Reader: parses and dispatches; runs no handler code beyond `normalize_incoming`.
        {
            let inner = inner.clone();
            let handler = handler.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(reader);
                let seen_message = AtomicBool::new(false);
                let mut noise = |line: &[u8]| {
                    let text = output::decode(line);
                    if seen_message.load(Ordering::Relaxed) {
                        tracing::debug!("jsonrpc: output outside the protocol: {text}");
                    } else {
                        tracing::warn!("jsonrpc: output before the first message: {text}");
                    }
                    if let Some(f) = &on_noise {
                        f(text);
                    }
                };
                loop {
                    let msg = tokio::select! {
                        msg = framing.read(&mut reader, &mut noise) => msg,
                        _ = inner.kill.cancelled() => break,
                    };
                    match msg {
                        Ok(Some(body)) => {
                            seen_message.store(true, Ordering::Relaxed);
                            dispatch(&inner, &*handler, &notif_tx, &body);
                        }
                        Ok(None) => break,
                        Err(e) => {
                            tracing::warn!("jsonrpc read failed: {e}");
                            if let Some(f) = &on_noise {
                                f(format!("invalid protocol output: {e}"));
                            }
                            break;
                        }
                    }
                }
                inner.reader_done.cancel();
                inner.close_transport();
                if close_on_eof || inner.kill.is_cancelled() {
                    inner.mark_closed(None);
                    inner.kill.cancel();
                } else {
                    // The process closed stdout; give it a moment to exit on its own.
                    let kill = inner.kill.clone();
                    let mut rx = inner.closed.subscribe();
                    tokio::spawn(async move {
                        let exited =
                            tokio::time::timeout(std::time::Duration::from_secs(5), rx.wait_for(|s| s.is_some()));
                        if exited.await.is_err() {
                            kill.cancel();
                        }
                    });
                }
            });
        }

        let owner = Arc::new(KillOnDrop(inner.kill.clone()));
        Self { inner, _owner: owner }
    }

    /// Sends a request; dropping the future or cancelling `cancel` sends `$/cancelRequest`.
    pub async fn request<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: P,
        cancel: Option<ide_core::CancellationToken>,
    ) -> Result<R, RpcError> {
        if cancel.as_ref().is_some_and(|t| t.is_cancelled()) {
            return Err(RpcError::Cancelled);
        }
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let body = call_body(Some(id), method, &params)?;
        drop(params);
        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().insert(id, tx);
        let mut guard = PendingGuard { inner: &self.inner, id, armed: true };

        if let Err(e) = self.inner.send_body(body) {
            guard.armed = false;
            self.inner.pending.lock().remove(&id);
            return Err(e);
        }

        let response = match cancel {
            // Cancellation wins over a response arriving at the same time.
            Some(token) => tokio::select! {
                biased;
                _ = token.cancelled() => return Err(RpcError::Cancelled), // guard sends $/cancelRequest
                r = rx => r,
            },
            None => rx.await,
        };
        guard.armed = false;
        let value = response.map_err(|_| RpcError::Closed)??;
        serde_json::from_value(value).map_err(|e| RpcError::Protocol(format!("{method}: {e}")))
    }

    pub fn notify<P: Serialize>(&self, method: &str, params: P) -> Result<(), RpcError> {
        self.send_prepared(Self::prepare_notify(method, params)?)
    }

    /// Serializes a notification. Call this outside locks that must stay short;
    /// then [`Self::send_prepared`] enqueues the bytes without serialising again.
    pub fn prepare_notify<P: Serialize>(method: &str, params: P) -> Result<PreparedNotify, RpcError> {
        Ok(PreparedNotify { body: call_body(None, method, &params)? })
    }

    /// Enqueues a notification prepared by [`Self::prepare_notify`]. Does not wait
    /// for queue space: a full bounded queue fails the same way as [`Self::notify`].
    pub fn send_prepared(&self, prepared: PreparedNotify) -> Result<(), RpcError> {
        self.inner.send_body(prepared.body)
    }

    /// Sends larger messages gzip-compressed from now on. Only for a peer that said it reads
    /// them: an earlier version would take the body for JSON.
    pub fn compress_output(&self) {
        self.inner.compress.store(true, Ordering::Release);
    }

    /// Closes what the peer reads, after everything queued so far: a server told to `exit`
    /// may still be reading its input (clangd does) and only exits at its end.
    pub fn close_input(&self) {
        let _ = self.inner.enqueue(Outgoing::Close);
    }

    /// Waits until previously queued messages have been written.
    pub async fn flush(&self) -> Result<(), RpcError> {
        let (tx, rx) = oneshot::channel();
        self.inner.enqueue(Outgoing::Flush(tx))?;
        rx.await.map_err(|_| RpcError::Closed)
    }

    /// Resolves when the connection closes (process exit or EOF), with the exit code if known.
    pub async fn closed(&self) -> Option<i32> {
        let mut rx = self.inner.closed.subscribe();
        match rx.wait_for(|s| s.is_some()).await {
            Ok(state) => state.flatten(),
            Err(_) => None,
        }
    }

    /// Whether a sender that can wait should send now: `false` while the bounded outbound queue
    /// is half used, which leaves the other half to what cannot wait. A closed connection has
    /// room, so that what waits for it is dropped instead of kept.
    pub fn has_write_room(&self) -> bool {
        self.inner.transport_closed.load(Ordering::Acquire)
            || self.inner.kill.is_cancelled()
            || self.inner.write_slots.as_ref().is_none_or(|slots| slots.available_permits() > WRITE_SLOTS / 2)
    }

    /// Whether the transport is gone (requests fail with [`RpcError::Closed`]).
    pub fn is_closed(&self) -> bool {
        self.inner.transport_closed.load(Ordering::Acquire)
    }

    /// Whether a write or flush made no progress for the configured timeout.
    pub fn stopped_reading(&self) -> bool {
        self.inner.write_timed_out.load(Ordering::Acquire)
    }

    /// Whether a request sent to the peer has no answer yet.
    pub fn awaits_reply(&self) -> bool {
        !self.inner.pending.lock().is_empty()
    }

    /// OS process id when this peer owns (or wraps) a local child process.
    pub fn pid(&self) -> Option<u32> {
        let pid = self.inner.pid.load(Ordering::Acquire);
        (pid != 0).then_some(pid)
    }

    /// Kills the child process (if any) and tears down the connection.
    pub fn kill(&self) {
        self.inner.close_transport();
        self.inner.kill.cancel();
    }

    /// Resolves once the child process is gone: exited on its own, or killed with what it
    /// started and reaped. [`closed`](Self::closed) can come earlier, at EOF. Until then the
    /// child may still hold files open, which on Windows can't be deleted.
    pub async fn exited(&self) {
        self.inner.exited.cancelled().await;
    }
}

/// Removes the pending entry and tells the remote side to stop when a request
/// future is dropped or cancelled before its response arrives.
struct PendingGuard<'a> {
    inner: &'a Arc<Inner>,
    id: i64,
    armed: bool,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.armed && self.inner.pending.lock().remove(&self.id).is_some() {
            let _ = call_body(None, "$/cancelRequest", &json!({ "id": self.id }))
                .and_then(|body| self.inner.send_body(body));
        }
    }
}

/// Writes `f32` widened, as `Value` holds it: `0.1f32` goes out as `0.10000000149011612`.
struct Wire;

impl serde_json::ser::Formatter for Wire {
    fn write_f32<W: ?Sized + std::io::Write>(&mut self, writer: &mut W, value: f32) -> std::io::Result<()> {
        serde_json::ser::CompactFormatter.write_f64(writer, value.into())
    }
}

/// Appends `value` as JSON straight from its `Serialize` impl, without a `Value` tree in between.
fn append_json<T: Serialize + ?Sized>(body: &mut Vec<u8>, value: &T) -> Result<(), RpcError> {
    let mut serializer = serde_json::Serializer::with_formatter(body, Wire);
    value.serialize(&mut serializer).map_err(|e| RpcError::Protocol(e.to_string()))
}

/// The body of a request (with `id`) or a notification. `params` is left out when it is `null`.
fn call_body<P: Serialize + ?Sized>(id: Option<i64>, method: &str, params: &P) -> Result<Vec<u8>, RpcError> {
    let mut body = Vec::with_capacity(128);
    body.extend_from_slice(br#"{"jsonrpc":"2.0""#);
    if let Some(id) = id {
        body.extend_from_slice(format!(r#","id":{id}"#).as_bytes());
    }
    body.extend_from_slice(br#","method":"#);
    append_json(&mut body, method)?;
    let without_params = body.len();
    body.extend_from_slice(br#","params":"#);
    let params_at = body.len();
    append_json(&mut body, params)?;
    if body[params_at..] == *b"null" {
        body.truncate(without_params);
    }
    body.push(b'}');
    Ok(body)
}

/// The body of the response to request `id`; `member` is `result` or `error`.
fn reply_body(id: &Value, member: &str, value: &Value) -> Result<Vec<u8>, RpcError> {
    let mut body = Vec::with_capacity(128);
    body.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    append_json(&mut body, id)?;
    body.extend_from_slice(format!(r#","{member}":"#).as_bytes());
    append_json(&mut body, value)?;
    body.push(b'}');
    Ok(body)
}

fn parse_id(id: &Value) -> Option<i64> {
    match id {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

enum Incoming {
    Notification(String, Value),
    Request(Value, String, Value, Arc<[u8]>),
    Response(oneshot::Sender<Result<Value, RpcError>>, Result<Value, RpcError>),
}

async fn handle_request(
    inner: Arc<Inner>,
    handler: Arc<dyn Handler>,
    id: Value,
    method: String,
    params: Value,
    raw: Arc<[u8]>,
) {
    let m = method.clone();
    let h = handler.clone();
    let result = tokio::task::spawn_blocking(move || h.on_request_raw(&m, params, &raw)).await;
    let reply = match result {
        Ok(Ok(result)) => reply_body(&id, "result", &result),
        Ok(Err((code, message, data))) => {
            let mut error = json!({ "code": code, "message": message });
            if let Some(data) = data {
                error["data"] = data;
            }
            reply_body(&id, "error", &error)
        }
        Err(_) => reply_body(
            &id,
            "error",
            &json!({ "code": codes::INTERNAL_ERROR, "message": format!("handler for {method} panicked") }),
        ),
    };
    if reply.and_then(|body| inner.send(body, Outgoing::Reply)).is_ok() {
        handler.after_response(&method);
    }
}

fn dispatch(inner: &Arc<Inner>, handler: &dyn Handler, notif_tx: &std::sync::mpsc::Sender<Incoming>, body: &[u8]) {
    inner.trace_message("<--", body);
    let mut msg: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("jsonrpc: unparsable message: {e}");
            return;
        }
    };
    handler.normalize_incoming(&mut msg);
    let Value::Object(mut obj) = msg else {
        tracing::warn!("jsonrpc: ignoring non-object message");
        return;
    };
    let id = obj.remove("id");
    match obj.remove("method") {
        Some(Value::String(method)) => {
            let params = obj.remove("params").unwrap_or(Value::Null);
            match id {
                Some(id) if !id.is_null() => {
                    let _ = notif_tx.send(Incoming::Request(id, method, params, Arc::from(body)));
                }
                _ => {
                    let _ = notif_tx.send(Incoming::Notification(method, params));
                }
            }
        }
        Some(_) => tracing::warn!("jsonrpc: non-string method"),
        None => {
            let Some(id) = id.as_ref().and_then(parse_id) else {
                if let Some(err) = obj.get("error") {
                    if inner.trace_payloads {
                        tracing::warn!("jsonrpc: error response without id: {err}");
                    } else {
                        tracing::warn!("jsonrpc: error response without id");
                    }
                }
                return;
            };
            let Some(tx) = inner.pending.lock().remove(&id) else {
                tracing::debug!("jsonrpc: response for unknown request {id}");
                return;
            };
            let result = match obj.remove("error") {
                Some(err) if !err.is_null() => {
                    let code = err.get("code").and_then(Value::as_i64).unwrap_or(codes::INTERNAL_ERROR);
                    if code == codes::REQUEST_CANCELLED || code == codes::SERVER_CANCELLED {
                        Err(RpcError::Cancelled)
                    } else {
                        Err(RpcError::Server {
                            code,
                            message: err.get("message").and_then(Value::as_str).unwrap_or_default().to_owned(),
                            data: err.get("data").cloned(),
                        })
                    }
                }
                _ => Ok(obj.remove("result").unwrap_or(Value::Null)),
            };
            let _ = notif_tx.send(Incoming::Response(tx, result));
        }
    }
}

#[cfg(test)]
mod tests;

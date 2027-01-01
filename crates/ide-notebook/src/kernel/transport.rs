use super::process::Process;
use super::{ExecutionResult, KernelOutput, KernelState, KernelTarget, OutputCallback, StatusCallback};
use ide_core::{CancellationToken, IdeError, IdeResult};
use jupyter_protocol::{ExecuteRequest, JupyterMessage, KernelInfoRequest, ShutdownRequest};
use jupyter_zmq_client::{Connection, DealerSendConnection, RawMessage};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior};
use uuid::Uuid;
use zeromq::SocketRecv;

pub(crate) mod remote;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// A heavy kernel on a shared server (a JupyterHub) can take longer.
const REMOTE_STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);
const SEND_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_OUTPUT_MESSAGES: usize = 10_000;
const QUEUED_MESSAGES: usize = 64;
const QUEUED_BYTES: usize = 16 * 1024 * 1024;

struct Admission(Arc<AtomicBool>);
impl Drop for Admission {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct Execution {
    code: String,
    /// Set for a silent inspection: no output, history, count or status change.
    expressions: Option<HashMap<String, String>>,
    cancel: CancellationToken,
    interrupt: CancellationToken,
    output: OutputCallback,
    reply: oneshot::Sender<IdeResult<ExecutionResult>>,
    _admission: Admission,
}

pub(super) struct Running {
    pub target: KernelTarget,
    pub stop: CancellationToken,
    requests: mpsc::Sender<Execution>,
    task: Option<JoinHandle<()>>,
    busy: Arc<AtomicBool>,
}

impl Running {
    pub fn spawn(
        runtime: PathBuf,
        notebook: PathBuf,
        target: KernelTarget,
        status: StatusCallback,
        debug: DebugPort,
    ) -> (Self, oneshot::Receiver<IdeResult<()>>) {
        let stop = CancellationToken::new();
        let (requests, receiver) = mpsc::channel(1);
        let (ready, ready_rx) = oneshot::channel();
        let task =
            tokio::spawn(supervise(runtime, notebook, target.clone(), status, stop.clone(), receiver, ready, debug));
        (Self { target, stop, requests, task: Some(task), busy: Arc::new(AtomicBool::new(false)) }, ready_rx)
    }

    pub fn is_finished(&self) -> bool {
        self.task.as_ref().is_none_or(JoinHandle::is_finished)
    }

    pub async fn execute(
        &self,
        code: &str,
        expressions: Option<HashMap<String, String>>,
        cancel: CancellationToken,
        interrupt: CancellationToken,
        output: OutputCallback,
    ) -> IdeResult<ExecutionResult> {
        if self.busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return Err(IdeError::unavailable("previous kernel execution has not drained"));
        }
        let (reply, result) = oneshot::channel();
        let execution = Execution {
            code: code.to_owned(),
            expressions,
            cancel,
            interrupt,
            output,
            reply,
            _admission: Admission(self.busy.clone()),
        };
        self.requests.try_send(execution).map_err(|_| IdeError::unavailable("kernel is busy or has exited"))?;
        result.await.unwrap_or_else(|_| Err(IdeError::unavailable("kernel execution task ended")))
    }

    pub async fn shutdown(mut self) {
        self.stop.cancel();
        if let Some(mut task) = self.task.take()
            && tokio::time::timeout(Duration::from_secs(8), &mut task).await.is_err()
        {
            task.abort();
            let _ = task.await;
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.cancel();
        // Do not abort: supervisor owns graceful shutdown and process reaping.
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Channel {
    Shell,
    Iopub,
    Control,
}

/// A `disconnect` sent before an interrupt: its seq, and who waits for the answer.
type Release = (i64, oneshot::Sender<()>);

/// A kernel's debugger, in the Jupyter debugger protocol: DAP messages go out as
/// `debug_request` on the control channel and come back as `debug_reply` there and
/// `debug_event` on IOPub. Kept per notebook across kernel generations.
#[derive(Clone, Default)]
pub(super) struct DebugPort {
    /// The running generation's control channel.
    control: Arc<Mutex<Option<mpsc::Sender<JupyterMessage>>>>,
    /// The open debug session's inbox, if any.
    sink: Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>,
    /// Whether the running kernel said it has a debugger.
    capable: Arc<AtomicBool>,
    /// A `disconnect` sent before an interrupt, by seq, and who waits for its answer.
    release: Arc<Mutex<Option<Release>>>,
}

impl DebugPort {
    /// Hands a debug reply or event to the open session; false for any other message.
    fn route(&self, kind: &str, content: &Value) -> bool {
        if kind != "debug_reply" && kind != "debug_event" {
            return false;
        }
        let mut release = self.release.lock();
        if release
            .as_ref()
            .is_some_and(|(seq, _)| content["request_seq"].as_i64() == Some(*seq) && content["type"] == "response")
        {
            let _ = release.take().map(|(_, done)| done.send(()));
            return true;
        }
        drop(release);
        if let Some(sink) = self.sink.lock().as_ref() {
            let _ = sink.send(content.clone());
        }
        true
    }

    fn attach(&self, control: mpsc::Sender<JupyterMessage>) {
        *self.control.lock() = Some(control);
    }

    /// The control channel to send DAP requests on and the inbox of DAP replies and events.
    /// One session at a time.
    pub fn open(&self) -> IdeResult<(mpsc::Sender<JupyterMessage>, mpsc::UnboundedReceiver<Value>)> {
        let control = self
            .control
            .lock()
            .clone()
            .filter(|control| !control.is_closed())
            .ok_or_else(|| IdeError::unavailable("the notebook's kernel is not running"))?;
        if !self.capable.load(Ordering::Acquire) {
            return Err(IdeError::unavailable(CANNOT_DEBUG));
        }
        let mut sink = self.sink.lock();
        if sink.as_ref().is_some_and(|sink| !sink.is_closed()) {
            return Err(IdeError::unavailable("the notebook is already being debugged"));
        }
        let (tx, inbox) = mpsc::unbounded_channel();
        *sink = Some(tx);
        Ok((control, inbox))
    }

    /// Before an interrupt: a debug session's `disconnect`, so that a run paused at a breakpoint
    /// goes on and can be interrupted (a paused kernel does not answer SIGINT in time and is
    /// stopped). Waits a little for the kernel to answer.
    pub async fn release(&self) {
        if !self.sink.lock().as_ref().is_some_and(|sink| !sink.is_closed()) {
            return;
        }
        let Some(control) = self.control.lock().clone() else { return };
        const SEQ: i64 = (1 << 50) + 1;
        let (done, answered) = oneshot::channel();
        *self.release.lock() = Some((SEQ, done));
        let request = json!({"type": "request", "seq": SEQ, "command": "disconnect",
            "arguments": {"restart": false, "terminateDebuggee": false}});
        let message: JupyterMessage = jupyter_protocol::DebugRequest { content: request }.into();
        if control.send(message).await.is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(3), answered).await;
        }
        self.release.lock().take();
    }
}

/// The reason Debug Cell gives for a kernel without a debugger.
pub(super) const CANNOT_DEBUG: &str =
    "this kernel has no debugger: Debug Cell needs a Python kernel with ipykernel 6 or later and debugpy installed";

/// Whether a `kernel_info_reply` announces the debugger: `debugger: true` (ipykernel 6) or
/// `"debugger"` among `supported_features` (ipykernel 7).
fn has_debugger(reply: &Value) -> bool {
    reply["debugger"] == true
        || reply["supported_features"].as_array().is_some_and(|features| features.iter().any(|f| f == "debugger"))
}

/// Sends what arrives on the returned channel over `connection`, until either closes.
fn control_writer(mut connection: DealerSendConnection) -> (mpsc::Sender<JupyterMessage>, JoinHandle<()>) {
    let (tx, mut messages) = mpsc::channel::<JupyterMessage>(16);
    let task = tokio::spawn(async move {
        while let Some(message) = messages.recv().await {
            if send(&mut connection, message).await.is_err() {
                break;
            }
        }
    });
    (tx, task)
}

struct Frame {
    channel: Channel,
    parent: String,
    kind: String,
    content: Value,
    /// The header's ISO 8601 send time, by the kernel's clock.
    date: Option<String>,
    bytes: usize,
    _permit: Option<OwnedSemaphorePermit>,
}

#[derive(Clone)]
struct Failure {
    token: CancellationToken,
    error: Arc<Mutex<Option<IdeError>>>,
}
impl Failure {
    fn new() -> Self {
        Self { token: CancellationToken::new(), error: Arc::new(Mutex::new(None)) }
    }
    fn fail(&self, error: IdeError) {
        self.error.lock().get_or_insert(error);
        self.token.cancel();
    }
    fn error(&self) -> IdeError {
        self.error.lock().clone().unwrap_or_else(|| IdeError::unavailable("kernel reader stopped"))
    }
}

struct Readers(Vec<JoinHandle<()>>);
impl Drop for Readers {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

fn reader<S: SocketRecv + Send + 'static>(
    mut connection: Connection<S>,
    channel: Channel,
    tx: mpsc::Sender<Frame>,
    failure: Failure,
    queued: Arc<Semaphore>,
    debug: DebugPort,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let result = receive(&mut connection, channel, &queued).await;
            match result {
                // The debugger's messages, and the control channel's other replies, are not a run's.
                Ok(frame) if debug.route(&frame.kind, &frame.content) || channel == Channel::Control => {}
                Ok(frame) => {
                    if tx.try_send(frame).is_err() {
                        failure.fail(IdeError::unavailable(
                            "kernel output queue overflow; execution stopped to bound memory",
                        ));
                        break;
                    }
                }
                Err(error) => {
                    failure.fail(error);
                    break;
                }
            }
        }
    })
}

async fn receive<S: SocketRecv + Send>(
    connection: &mut Connection<S>,
    channel: Channel,
    queued: &Arc<Semaphore>,
) -> IdeResult<Frame> {
    let multipart = connection.socket.recv().await.map_err(protocol)?;
    let bytes = multipart
        .iter()
        .try_fold(0_usize, |sum, part| sum.checked_add(part.len()))
        .ok_or_else(|| IdeError::unavailable("kernel message size overflow"))?;
    if bytes > MAX_MESSAGE_BYTES {
        return Err(IdeError::unavailable("kernel message exceeds 8 MiB limit; execution stopped"));
    }
    let permit = queued
        .clone()
        .try_acquire_many_owned(bytes as u32)
        .map_err(|_| IdeError::unavailable("kernel output queue exceeds 16 MiB; execution stopped"))?;
    // Upstream RawMessage indexes four signed parts without checking length.
    // Validate framing before calling it, including messages from a bad kernel.
    let delimiter = multipart
        .iter()
        .position(|part| part.as_ref() == b"<IDS|MSG>")
        .ok_or_else(|| protocol("missing Jupyter message delimiter"))?;
    if multipart.len() < delimiter + 6 {
        return Err(protocol("incomplete Jupyter message frames"));
    }
    let raw = RawMessage::from_multipart(multipart, &connection.mac).map_err(protocol)?;
    let header: Value = serde_json::from_slice(&raw.jparts[0]).map_err(protocol)?;
    let parent: Value = serde_json::from_slice(&raw.jparts[1]).map_err(protocol)?;
    let kind = header
        .get("msg_type")
        .and_then(Value::as_str)
        .ok_or_else(|| protocol("missing Jupyter message type"))?
        .to_owned();
    let parent = parent.get("msg_id").and_then(Value::as_str).unwrap_or("").to_owned();
    let content = serde_json::from_slice(&raw.jparts[3]).map_err(protocol)?;
    let date = header.get("date").and_then(Value::as_str).map(str::to_owned);
    Ok(Frame { channel, parent, kind, content, date, bytes, _permit: Some(permit) })
}

fn protocol(error: impl std::fmt::Display) -> IdeError {
    IdeError::new(ide_core::error::ErrorKind::Protocol, format!("Jupyter protocol: {error}"))
}

/// How messages reach the kernel: ZeroMQ to a process the IDE owns, or a Jupyter server.
#[expect(clippy::large_enum_variant, reason = "one per running kernel")]
enum Link {
    Local { process: Process, shell: DealerSendConnection, control: mpsc::Sender<JupyterMessage> },
    Remote(remote::Link),
}

impl Link {
    async fn send(&mut self, message: JupyterMessage) -> IdeResult<()> {
        match self {
            Self::Local { shell, .. } => send(shell, message).await,
            Self::Remote(link) => link.send(message).await,
        }
    }

    async fn interrupt(&mut self) -> IdeResult<()> {
        match self {
            Self::Local { process, .. } => process.interrupt(),
            Self::Remote(link) => link.interrupt().await,
        }
    }

    /// Why a local process exited; a remote kernel's death closes its reader instead.
    fn death(&mut self) -> IdeResult<Option<String>> {
        match self {
            Self::Local { process, .. } => process.death(),
            Self::Remote(_) => Ok(None),
        }
    }

    fn stderr(&self) -> String {
        match self {
            Self::Local { process, .. } => process.stderr(),
            Self::Remote(_) => String::new(),
        }
    }
}

struct Session {
    link: Link,
    frames: mpsc::Receiver<Frame>,
    failure: Failure,
    _readers: Readers,
}

impl Session {
    async fn connect(
        runtime: &std::path::Path,
        notebook: &std::path::Path,
        target: &KernelTarget,
        debug: &DebugPort,
    ) -> IdeResult<Self> {
        let python = match target {
            KernelTarget::Local(python) => python,
            KernelTarget::Remote(kernel) => {
                let (tx, frames) = mpsc::channel(QUEUED_MESSAGES);
                let failure = Failure::new();
                let queued = Arc::new(Semaphore::new(QUEUED_BYTES));
                let (link, reader) = remote::connect(kernel, tx, failure.clone(), queued, debug.clone()).await?;
                let (control, writer) = link.control();
                debug.attach(control);
                return Ok(Self { link: Link::Remote(link), frames, failure, _readers: Readers(vec![reader, writer]) });
            }
        };
        let (process, info) = Process::spawn(runtime, notebook, python).await?;
        let session = Uuid::new_v4().to_string();
        let identity = jupyter_zmq_client::peer_identity_for_session(&session).map_err(protocol)?;
        let (iopub, shell, control) = tokio::try_join!(
            jupyter_zmq_client::create_client_iopub_connection(&info, "", &session),
            jupyter_zmq_client::create_client_shell_connection_with_identity(&info, &session, identity),
            jupyter_zmq_client::create_client_control_connection(&info, &session),
        )
        .map_err(protocol)?;
        let (shell, shell_recv) = shell.split();
        let (control, control_recv) = control.split();
        let (control, writer) = control_writer(control);
        debug.attach(control.clone());
        let (tx, frames) = mpsc::channel(QUEUED_MESSAGES);
        let failure = Failure::new();
        let queued = Arc::new(Semaphore::new(QUEUED_BYTES));
        let readers = Readers(vec![
            reader(iopub, Channel::Iopub, tx.clone(), failure.clone(), queued.clone(), debug.clone()),
            reader(shell_recv, Channel::Shell, tx.clone(), failure.clone(), queued.clone(), debug.clone()),
            reader(control_recv, Channel::Control, tx, failure.clone(), queued, debug.clone()),
            writer,
        ]);
        Ok(Self { link: Link::Local { process, shell, control }, frames, failure, _readers: readers })
    }

    /// Waits for the kernel to answer; whether it has a debugger (`kernel_info_reply`).
    async fn ready(&mut self, stop: &CancellationToken) -> IdeResult<bool> {
        let remote = matches!(self.link, Link::Remote(_));
        let deadline = Instant::now() + if remote { REMOTE_STARTUP_TIMEOUT } else { STARTUP_TIMEOUT };
        let mut probe = tokio::time::interval(Duration::from_millis(250));
        probe.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut request = String::new();
        let mut reply = false;
        let mut idle = false;
        let mut debugger = false;
        loop {
            tokio::select! {
                biased;
                _ = stop.cancelled() => return Err(IdeError::cancelled()),
                _ = self.failure.token.cancelled() => return Err(self.failure.error()),
                _ = tokio::time::sleep_until(deadline) => return Err(IdeError::unavailable(if remote {
                    "the kernel on the Jupyter server was not ready within 60 seconds".to_owned()
                } else {
                    format!("selected Python kernel was not ready within 30 seconds; {}", self.link.stderr())
                })),
                _ = probe.tick() => {
                    if let Some(message) = self.link.death()? {
                        return Err(IdeError::unavailable(message));
                    }
                    // Only readiness probes are retried, never user execution.
                    // Once the shell replies, retain its ID to await IOPub idle.
                    if !reply {
                        let message: JupyterMessage = KernelInfoRequest {}.into();
                        request = message.header.msg_id.clone();
                        idle = false;
                        self.link.send(message).await?;
                    } else if !idle {
                        // A slow subscriber can miss the first idle. Probe again
                        // after a reply, proving BOTH live shell and subscription.
                        reply = false;
                    }
                },
                frame = self.frames.recv() => {
                    let frame = frame.ok_or_else(|| IdeError::unavailable("kernel readers closed during startup"))?;
                    if frame.parent != request { continue; }
                    if frame.channel == Channel::Shell && frame.kind == "kernel_info_reply" {
                        reply = true;
                        debugger = has_debugger(&frame.content);
                    }
                    if frame.channel == Channel::Iopub && is_idle(&frame) { idle = true; }
                    if reply && idle { return Ok(debugger); }
                }
            }
        }
    }

    async fn run(
        &mut self,
        execution: &mut Execution,
        stop: &CancellationToken,
        notebook: &std::path::Path,
        status: &StatusCallback,
    ) -> IdeResult<ExecutionResult> {
        if execution.cancel.is_cancelled() || execution.interrupt.is_cancelled() || execution.reply.is_closed() {
            return Err(IdeError::cancelled());
        }
        let expressions = execution.expressions.take();
        let silent = expressions.is_some();
        let request: JupyterMessage = ExecuteRequest {
            code: std::mem::take(&mut execution.code),
            silent,
            store_history: !silent,
            user_expressions: expressions,
            allow_stdin: false,
            stop_on_error: true,
        }
        .into();
        let request_id = request.header.msg_id.clone();
        // If sending fails/times out, delivery is uncertain. Supervisor closes
        // the process; no caller may retry user code automatically.
        self.link.send(request).await?;
        if !silent {
            status(notebook, KernelState::Busy, None);
        }
        let mut completion = Completion::default();
        let mut budget = Budget::default();
        let mut interrupted = false;
        let mut interrupt_deadline = None;
        let mut death = tokio::time::interval(Duration::from_millis(100));
        death.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = stop.cancelled() => return Err(IdeError::cancelled()),
                _ = self.failure.token.cancelled() => return Err(self.failure.error()),
                _ = execution.cancel.cancelled(), if !interrupted => {
                    self.link.interrupt().await?;
                    interrupted = true;
                    interrupt_deadline = Some(Instant::now() + INTERRUPT_TIMEOUT);
                },
                // Also after a read's time limit, which leaves no deadline.
                _ = execution.interrupt.cancelled(), if interrupt_deadline.is_none() => {
                    self.link.interrupt().await?;
                    interrupted = true;
                    interrupt_deadline = Some(Instant::now() + INTERRUPT_TIMEOUT);
                },
                _ = death.tick() => {
                    if execution.reply.is_closed() && !interrupted {
                        self.link.interrupt().await?;
                        interrupted = true;
                        interrupt_deadline = Some(Instant::now() + INTERRUPT_TIMEOUT);
                    }
                    if interrupt_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                        // A read interrupted for its time limit keeps its kernel; Interrupt stops it.
                        if !silent || execution.interrupt.is_cancelled() {
                            return Err(IdeError::unavailable("kernel did not drain within 5 seconds of interrupt; owned kernel stopped"));
                        }
                        interrupt_deadline = None;
                    }
                    if let Some(message) = self.link.death()? { return Err(IdeError::unavailable(message)); }
                },
                frame = self.frames.recv() => {
                    let frame = frame.ok_or_else(|| IdeError::unavailable("kernel readers closed during execution"))?;
                    if frame.parent != request_id { continue; }
                    let decision = budget.decide(&frame);
                    completion.observe(&frame, &request_id)?;
                    // Before the idle/reply return below, so an interrupted run is timed too.
                    if let Some(timing) = timing(&frame) {
                        (execution.output)(timing);
                    }
                    match decision {
                        BudgetDecision::Forward if frame.channel == Channel::Iopub && is_output(&frame.kind) => {
                            (execution.output)(KernelOutput {
                                kind: frame.kind,
                                content: frame.content,
                                msg_id: frame.parent,
                            });
                        }
                        BudgetDecision::Truncated { reason } => {
                            (execution.output)(KernelOutput {
                                kind: "output_truncated".into(),
                                content: json!({ "reason": reason }),
                                msg_id: frame.parent,
                            });
                        }
                        BudgetDecision::Forward | BudgetDecision::Drop => {}
                    }
                    if completion.complete() {
                        if !silent {
                            status(notebook, KernelState::Idle, None);
                        }
                        if interrupted || execution.cancel.is_cancelled() || execution.interrupt.is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        return Ok(completion.reply.take().expect("complete reply"));
                    }
                }
            }
        }
    }

    async fn shutdown(&mut self) {
        let (process, control) = match &mut self.link {
            Link::Local { process, control, .. } => (process, control),
            Link::Remote(link) => return link.shutdown().await,
        };
        // Stop is separate from user interrupt: graceful shutdown, then kill only
        // our process group/job. It must remain bounded even for wedged Python.
        let request: JupyterMessage = ShutdownRequest { restart: false }.into();
        let _ = control.send_timeout(request, Duration::from_millis(500)).await;
        let deadline = Instant::now() + Duration::from_millis(750);
        while Instant::now() < deadline {
            match process.death() {
                Ok(None) => {}
                _ => break,
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        process.shutdown().await;
    }
}

async fn send(connection: &mut DealerSendConnection, message: JupyterMessage) -> IdeResult<()> {
    tokio::time::timeout(SEND_TIMEOUT, connection.send(message))
        .await
        .map_err(|_| IdeError::unavailable("kernel request send timed out; delivery uncertain, not retried"))?
        .map_err(protocol)
}

fn is_idle(frame: &Frame) -> bool {
    frame.kind == "status" && frame.content.get("execution_state").and_then(Value::as_str) == Some("idle")
}

fn is_output(kind: &str) -> bool {
    matches!(
        kind,
        "stream"
            | "display_data"
            | "execute_result"
            | "error"
            | "execute_input"
            | "clear_output"
            | "update_display_data"
    )
}

/// The nbformat `metadata.execution` entry this message times, if it times one.
fn timing(frame: &Frame) -> Option<KernelOutput> {
    let key = match (frame.channel, frame.kind.as_str()) {
        (Channel::Iopub, "status") => match frame.content.get("execution_state")?.as_str()? {
            "busy" => "iopub.status.busy",
            "idle" => "iopub.status.idle",
            _ => return None,
        },
        (Channel::Iopub, "execute_input") => "iopub.execute_input",
        (Channel::Shell, "execute_reply") => "shell.execute_reply",
        _ => return None,
    };
    let mut content = serde_json::json!({ "key": key, "date": frame.date.as_ref()? });
    // A failed run need not publish an `error` output (an unknown magic only prints to stderr).
    if key == "shell.execute_reply" {
        content["status"] = frame.content.get("status").cloned().unwrap_or_default();
    }
    Some(KernelOutput { kind: "execution_timing".into(), content, msg_id: frame.parent.clone() })
}

#[derive(Default)]
struct Completion {
    reply: Option<ExecutionResult>,
    idle: bool,
}
impl Completion {
    fn observe(&mut self, frame: &Frame, request_id: &str) -> IdeResult<()> {
        if frame.parent != request_id {
            return Ok(());
        }
        if frame.channel == Channel::Iopub && is_idle(frame) {
            self.idle = true;
        }
        if frame.channel == Channel::Shell && frame.kind == "execute_reply" {
            let status = frame
                .content
                .get("status")
                .and_then(Value::as_str)
                .ok_or_else(|| protocol("execute_reply missing status"))?;
            if !matches!(status, "ok" | "error" | "abort" | "aborted") {
                return Err(protocol("invalid execute_reply status"));
            }
            let count = match frame.content.get("execution_count") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    value
                        .as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .ok_or_else(|| protocol("invalid execution count"))?,
                ),
            };
            let user_expressions = frame.content.get("user_expressions").cloned();
            self.reply = Some(ExecutionResult { status: status.to_owned(), execution_count: count, user_expressions });
        }
        Ok(())
    }
    fn complete(&self) -> bool {
        self.idle && self.reply.is_some()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BudgetDecision {
    Forward,
    /// This frame crosses the limit. It is not forwarded; one marker takes its place.
    Truncated {
        reason: &'static str,
    },
    Drop,
}

#[derive(Default)]
struct Budget {
    bytes: usize,
    messages: usize,
    truncated: bool,
}
impl Budget {
    /// iopub output frames spend the budget. Status, replies and `error` do not,
    /// and `error` is still forwarded after the limit. The counter saturates.
    fn decide(&mut self, frame: &Frame) -> BudgetDecision {
        if frame.channel != Channel::Iopub || frame.kind == "error" || !is_output(&frame.kind) {
            return BudgetDecision::Forward;
        }
        self.bytes = self.bytes.saturating_add(frame.bytes);
        self.messages = self.messages.saturating_add(1);
        if self.truncated {
            return BudgetDecision::Drop;
        }
        if self.bytes > MAX_OUTPUT_BYTES || self.messages > MAX_OUTPUT_MESSAGES {
            self.truncated = true;
            let reason = if self.bytes > MAX_OUTPUT_BYTES { "bytes" } else { "messages" };
            return BudgetDecision::Truncated { reason };
        }
        BudgetDecision::Forward
    }
}

#[allow(clippy::too_many_arguments)]
async fn supervise(
    runtime: PathBuf,
    notebook: PathBuf,
    target: KernelTarget,
    status: StatusCallback,
    stop: CancellationToken,
    mut requests: mpsc::Receiver<Execution>,
    ready: oneshot::Sender<IdeResult<()>>,
    debug: DebugPort,
) {
    status(&notebook, KernelState::Starting, None);
    // Starting a remote kernel also waits for the server's REST answer.
    let limit = match &target {
        KernelTarget::Local(_) => STARTUP_TIMEOUT,
        KernelTarget::Remote(_) => REMOTE_STARTUP_TIMEOUT + Duration::from_secs(15),
    };
    let startup = async {
        let mut session = Session::connect(&runtime, &notebook, &target, &debug).await?;
        let debugger = session.ready(&stop).await?;
        debug.capable.store(debugger, Ordering::Release);
        IdeResult::Ok(session)
    };
    let result = tokio::select! {
        biased;
        _ = stop.cancelled() => Err(IdeError::cancelled()),
        result = tokio::time::timeout(limit, startup) => result.unwrap_or_else(|_| Err(IdeError::unavailable("kernel startup timed out"))),
    };
    let mut session = match result {
        Ok(session) => session,
        Err(error) => {
            let message = match &target {
                KernelTarget::Local(python) => format!(
                    "{}; selected Python: {}. Ensure ipykernel is installed in this exact environment ({} -m pip install ipykernel); no fallback interpreter was used",
                    error.message,
                    python.display(),
                    python.display()
                ),
                KernelTarget::Remote(kernel) => format!("{}; Jupyter server: {}", error.message, kernel.base),
            };
            let error = IdeError::new(error.kind, message);
            status(&notebook, KernelState::Dead, Some(error.message.clone()));
            let _ = ready.send(Err(error));
            return;
        }
    };
    status(&notebook, KernelState::Idle, None);
    if ready.send(Ok(())).is_err() {
        stop.cancel();
    }
    let mut death = tokio::time::interval(Duration::from_millis(100));
    death.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let failure = session.failure.clone();
    let mut reason = None;
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            _ = failure.token.cancelled() => { reason = Some(failure.error().message); break; },
            _ = death.tick() => match session.link.death() {
                Ok(None) => {},
                Ok(Some(message)) => { reason = Some(message); break; },
                Err(error) => { reason = Some(error.message); break; },
            },
            request = requests.recv() => {
                let Some(mut request) = request else { break };
                let result = session.run(&mut request, &stop, &notebook, &status).await;
                // Cancelled with reply+idle is reusable. Stop, kernel death, or a
                // transport limit (one message over 8 MiB, or the 16 MiB queue)
                // ends this generation. The per-execution output budget does not.
                let fatal = result.as_ref().err().is_some_and(|e| e.kind != ide_core::error::ErrorKind::Cancelled)
                    || stop.is_cancelled();
                if fatal { reason = result.as_ref().err().map(|e| e.message.clone()); }
                let Execution { reply, _admission, .. } = request;
                drop(_admission);
                let _ = reply.send(result);
                if fatal { break; }
            },
            frame = session.frames.recv() => {
                // Post-idle/background messages are deliberately NOT forwarded.
                // Keeping this drain alive also prevents stale IDs leaking into
                // later executions or another process generation.
                if frame.is_none() { reason = Some("kernel readers closed".into()); break; }
            }
        }
    }
    requests.close();
    while let Ok(request) = requests.try_recv() {
        let _ = request.reply.send(Err(IdeError::unavailable("kernel stopped before execution admission")));
    }
    session.shutdown().await;
    status(&notebook, KernelState::Dead, reason);
}

#[cfg(test)]
#[path = "transport_tests.rs"]
mod tests;

#[cfg(test)]
mod debugger_tests {
    use super::has_debugger;
    use serde_json::json;

    #[test]
    fn kernel_info_announces_the_debugger_either_way() {
        assert!(has_debugger(&json!({"debugger": true})));
        assert!(has_debugger(&json!({"supported_features": ["kernel subshells", "debugger"]})));
        assert!(!has_debugger(&json!({"supported_features": ["kernel subshells"]})));
        assert!(!has_debugger(&json!({"implementation": "IRkernel"})));
    }
}

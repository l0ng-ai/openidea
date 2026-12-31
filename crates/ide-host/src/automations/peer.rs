//! Cross-process owner locks, abandonment detection, and authenticated loopback RPC bridge
//! so live runs owned by `openidea --scheduler` (or `ChatOnly` / headless `AgentManager`s)
//! stream `AgentEvent`s to open windows and accept permission approvals (`agent_respond`,
//! `agent_answer_question`, `agent_cancel`, `agent_entries`, etc.).

use ide_agent::{AgentBackgroundOutput, AgentEntry, AgentEvent, AgentManager, AgentPrompt, AgentTask};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

const OWNERS_DIR: &str = "owners";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerEndpoint {
    pub instance_id: String,
    pub pid: u32,
    pub addr: String,
    pub token: String,
}

#[derive(Clone, Debug)]
pub struct RoutedAgentEvent {
    pub project_root: Option<PathBuf>,
    pub event: AgentEvent,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum PeerRequest {
    Subscribe { token: String, allowed_roots: Vec<PathBuf>, include_chat_only: bool },
    Entries { token: String, task: String, subagent: Option<String> },
    Respond { token: String, task: String, permission: u32, option: Option<String> },
    AnswerQuestion { token: String, task: String, question: String, answer: Option<String> },
    Cancel { token: String, task: String, subagent: Option<String> },
    StopBackground { token: String, task: String, background: String },
    BackgroundOutput { token: String, task: String, background: String, from: Option<u64> },
    Prompt { token: String, task: String, prompt: AgentPrompt, now: bool },
    StopIdleWorker { token: String },
}

pub type ResolveManagerFn = Arc<dyn Fn(&str) -> Option<Arc<AgentManager>> + Send + Sync>;
pub type ListLiveTasksFn = Arc<dyn Fn(&[PathBuf], bool) -> Vec<AgentTask> + Send + Sync>;

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum PeerStreamItem {
    Snapshot { tasks: Vec<AgentTask> },
    Event { event: Box<AgentEvent> },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum PeerReply<T> {
    Ok { value: T },
    Err { error: String },
}

pub fn owners_dir(automations_dir: &Path) -> PathBuf {
    automations_dir.join(OWNERS_DIR)
}

/// Checks whether `owner_id` holds an active OS lock in `automations_dir/owners/`.
/// If the lock can be acquired immediately, that process has exited/crashed and its stale
/// lock/endpoint files are cleaned up.
pub fn is_owner_alive(automations_dir: &Path, self_instance_id: &str, owner_id: &str) -> bool {
    if owner_id.is_empty() {
        return false;
    }
    if owner_id == self_instance_id {
        return true;
    }
    let dir = owners_dir(automations_dir);
    let lock_path = dir.join(format!("{owner_id}.lock"));
    let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&lock_path) else {
        return false;
    };
    if file.try_lock().is_ok() {
        let _ = file.unlock();
        drop(file);
        let _ = std::fs::remove_file(&lock_path);
        let _ = std::fs::remove_file(dir.join(format!("{owner_id}.json")));
        false
    } else {
        true
    }
}

pub fn read_live_endpoint(automations_dir: &Path, self_instance_id: &str, owner_id: &str) -> Option<OwnerEndpoint> {
    if !is_owner_alive(automations_dir, self_instance_id, owner_id) {
        return None;
    }
    let path = owners_dir(automations_dir).join(format!("{owner_id}.json"));
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn list_live_peer_endpoints(automations_dir: &Path, self_instance_id: &str) -> Vec<OwnerEndpoint> {
    let dir = owners_dir(automations_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem == self_instance_id {
            continue;
        }
        if let Some(ep) = read_live_endpoint(automations_dir, self_instance_id, stem) {
            out.push(ep);
        }
    }
    out
}

pub struct OwnerNode {
    pub instance_id: String,
    lock_file: Mutex<Option<std::fs::File>>,
    endpoint_path: Mutex<Option<PathBuf>>,
    pub events_tx: broadcast::Sender<RoutedAgentEvent>,
    worker_stop_requested: std::sync::atomic::AtomicBool,
    subscriptions: Mutex<HashMap<String, CancellationToken>>,
}

impl OwnerNode {
    pub fn new(instance_id: String) -> Self {
        let (events_tx, _) = broadcast::channel(512);
        Self {
            instance_id,
            lock_file: Mutex::new(None),
            endpoint_path: Mutex::new(None),
            events_tx,
            worker_stop_requested: std::sync::atomic::AtomicBool::new(false),
            subscriptions: Mutex::new(HashMap::new()),
        }
    }

    pub fn worker_stop_requested(&self) -> bool {
        self.worker_stop_requested.load(std::sync::atomic::Ordering::Acquire)
    }

    /// Acquires `owners/<instance_id>.lock` (idempotent) so any peer can tell this process is alive.
    pub fn ensure_lock(&self, automations_dir: &Path) -> IdeResult<()> {
        let mut guard = self.lock_file.lock();
        if guard.is_some() {
            return Ok(());
        }
        let dir = owners_dir(automations_dir);
        std::fs::create_dir_all(&dir)?;
        let lock_path = dir.join(format!("{}.lock", self.instance_id));
        let file = std::fs::OpenOptions::new().create(true).read(true).write(true).truncate(false).open(&lock_path)?;
        file.try_lock()
            .map_err(|e| IdeError::internal(format!("cannot acquire owner lock {}: {e}", lock_path.display())))?;
        *guard = Some(file);
        Ok(())
    }

    /// Starts the authenticated loopback RPC server for live run events and approvals.
    pub fn start_server(
        &self,
        automations_dir: &Path,
        runtime: &tokio::runtime::Handle,
        shutdown: CancellationToken,
        resolve_mgr: ResolveManagerFn,
        list_live_tasks: ListLiveTasksFn,
        node_ref: Arc<OwnerNode>,
    ) {
        if self.ensure_lock(automations_dir).is_err() {
            return;
        }
        if self.endpoint_path.lock().is_some() {
            return;
        }
        let dir = owners_dir(automations_dir);
        let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let Ok(std_listener) = std::net::TcpListener::bind("127.0.0.1:0") else {
            return;
        };
        if std_listener.set_nonblocking(true).is_err() {
            return;
        }
        let Ok(local_addr) = std_listener.local_addr() else {
            return;
        };
        let instance_id = self.instance_id.clone();
        let json_path = dir.join(format!("{instance_id}.json"));
        let ep = OwnerEndpoint {
            instance_id: instance_id.clone(),
            pid: std::process::id(),
            addr: local_addr.to_string(),
            token: token.clone(),
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(&ep) {
            let _ = write_private_file(&json_path, &bytes);
        }
        *self.endpoint_path.lock() = Some(json_path.clone());

        runtime.spawn(async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                let _ = std::fs::remove_file(&json_path);
                return;
            };

            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let token_c = token.clone();
                        let resolve_c = resolve_mgr.clone();
                        let list_c = list_live_tasks.clone();
                        let shutdown_c = shutdown.clone();
                        let node_c = node_ref.clone();
                        tokio::spawn(async move {
                            handle_peer_conn(stream, token_c, resolve_c, list_c, shutdown_c, node_c).await;
                        });
                    }
                }
            }
            let _ = std::fs::remove_file(&json_path);
        });
    }

    pub fn stop(&self, automations_dir: &Path) {
        for (_, cancel) in self.subscriptions.lock().drain() {
            cancel.cancel();
        }
        if let Some(ep_path) = self.endpoint_path.lock().take() {
            let _ = std::fs::remove_file(ep_path);
        }
        if let Some(file) = self.lock_file.lock().take() {
            let _ = file.unlock();
        }
        let _ = std::fs::remove_file(owners_dir(automations_dir).join(format!("{}.lock", self.instance_id)));
    }

    pub fn replace_subscriber(&self, subscriber: &str) -> CancellationToken {
        let token = CancellationToken::new();
        if let Some(prev) = self.subscriptions.lock().insert(subscriber.to_owned(), token.clone()) {
            prev.cancel();
        }
        token
    }

    pub fn unsubscribe(&self, subscriber: &str) {
        if let Some(prev) = self.subscriptions.lock().remove(subscriber) {
            prev.cancel();
        }
    }
}

use ide_core::private_temp::write_private as write_private_file;

async fn handle_peer_conn(
    stream: TcpStream,
    expected_token: String,
    resolve_mgr: ResolveManagerFn,
    list_live_tasks: ListLiveTasksFn,
    shutdown: CancellationToken,
    node: Arc<OwnerNode>,
) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    let Ok(Some(first_line)) = lines.next_line().await else {
        return;
    };
    let Ok(req) = serde_json::from_str::<PeerRequest>(&first_line) else {
        return;
    };

    let req_token = match &req {
        PeerRequest::Subscribe { token, .. }
        | PeerRequest::Entries { token, .. }
        | PeerRequest::Respond { token, .. }
        | PeerRequest::AnswerQuestion { token, .. }
        | PeerRequest::Cancel { token, .. }
        | PeerRequest::StopBackground { token, .. }
        | PeerRequest::BackgroundOutput { token, .. }
        | PeerRequest::Prompt { token, .. }
        | PeerRequest::StopIdleWorker { token } => token,
    };
    if req_token != &expected_token {
        let _ = write_json_line(&mut writer, &PeerReply::<()>::err("unauthorized")).await;
        return;
    }

    match req {
        PeerRequest::Subscribe { allowed_roots, include_chat_only, .. } => {
            let mut rx = node.events_tx.subscribe();
            let canon_allowed: Vec<PathBuf> =
                allowed_roots.into_iter().map(|p| ide_core::canonicalize(&p).unwrap_or(p)).collect();
            let initial = list_live_tasks(&canon_allowed, include_chat_only);
            if write_json_line(&mut writer, &PeerStreamItem::Snapshot { tasks: initial }).await.is_err() {
                return;
            }
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    recv = rx.recv() => {
                        match recv {
                            Ok(routed) => {
                                let matches = match &routed.project_root {
                                    None => include_chat_only,
                                    Some(actual) => {
                                        let cand = ide_core::canonicalize(actual).unwrap_or_else(|_| actual.clone());
                                        canon_allowed.iter().any(|w| w == &cand)
                                    }
                                };
                                if matches
                                    && write_json_line(
                                        &mut writer,
                                        &PeerStreamItem::Event { event: Box::new(routed.event) },
                                    )
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        }
        PeerRequest::Entries { task, subagent, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => tokio::task::spawn_blocking(move || mgr.entries(&task, subagent))
                    .await
                    .map_err(|e| IdeError::internal(e.to_string()))
                    .and_then(|r| r),
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::Respond { task, permission, option, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.respond(&task, permission, option),
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::AnswerQuestion { task, question, answer, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.answer_question(&task, &question, answer).await,
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::Cancel { task, subagent, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.cancel(&task, subagent),
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::StopBackground { task, background, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.stop_background(&task, &background).await,
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::BackgroundOutput { task, background, from, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.background_output(&task, &background, from).await,
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::Prompt { task, prompt, now, .. } => {
            let res = match resolve_mgr(&task) {
                Some(mgr) => mgr.prompt(&task, prompt, now).await,
                None => Err(IdeError::not_found(format!("unknown task {task}"))),
            };
            let _ = write_json_line(&mut writer, &PeerReply::from_res(res)).await;
        }
        PeerRequest::StopIdleWorker { .. } => {
            node.worker_stop_requested.store(true, std::sync::atomic::Ordering::Release);
            let _ = write_json_line(&mut writer, &PeerReply::from_res(Ok(()))).await;
        }
    }
}

impl<T> PeerReply<T> {
    fn from_res(res: IdeResult<T>) -> Self {
        match res {
            Ok(value) => Self::Ok { value },
            Err(e) => Self::Err { error: e.to_string() },
        }
    }

    fn err(msg: &str) -> Self {
        Self::Err { error: msg.to_owned() }
    }
}

async fn write_json_line<W: AsyncWriteExt + Unpin, T: Serialize>(writer: &mut W, msg: &T) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(msg).map_err(std::io::Error::other)?;
    line.push(b'\n');
    writer.write_all(&line).await?;
    writer.flush().await
}

async fn call_peer<T: for<'de> Deserialize<'de>>(ep: &OwnerEndpoint, req: &PeerRequest) -> IdeResult<T> {
    let mut stream = TcpStream::connect(&ep.addr)
        .await
        .map_err(|e| IdeError::unavailable(format!("cannot reach live automation worker at {}: {e}", ep.addr)))?;
    write_json_line(&mut stream, req)
        .await
        .map_err(|e| IdeError::unavailable(format!("failed sending request to automation worker: {e}")))?;
    let mut lines = BufReader::new(stream).lines();
    let raw = lines
        .next_line()
        .await
        .map_err(|e| IdeError::unavailable(format!("failed reading automation worker reply: {e}")))?
        .ok_or_else(|| IdeError::unavailable("automation worker closed connection without replying"))?;
    match serde_json::from_str::<PeerReply<T>>(&raw).map_err(|e| IdeError::internal(e.to_string()))? {
        PeerReply::Ok { value } => Ok(value),
        PeerReply::Err { error } => Err(IdeError::internal(error)),
    }
}

fn call_peer_sync<T: for<'de> Deserialize<'de>>(ep: &OwnerEndpoint, req: &PeerRequest) -> IdeResult<T> {
    use std::io::{BufRead, Write};
    let addr: std::net::SocketAddr = ep
        .addr
        .parse()
        .map_err(|e| IdeError::internal(format!("invalid automation worker address {}: {e}", ep.addr)))?;
    let mut stream = std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(3))
        .map_err(|e| IdeError::unavailable(format!("cannot reach live automation worker at {}: {e}", ep.addr)))?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(5)));
    let mut line = serde_json::to_vec(req).map_err(|e| IdeError::internal(e.to_string()))?;
    line.push(b'\n');
    stream
        .write_all(&line)
        .and_then(|()| stream.flush())
        .map_err(|e| IdeError::unavailable(format!("failed sending request to automation worker: {e}")))?;
    let mut reader = std::io::BufReader::new(stream);
    let mut raw = String::new();
    reader
        .read_line(&mut raw)
        .map_err(|e| IdeError::unavailable(format!("failed reading automation worker reply: {e}")))?;
    if raw.trim().is_empty() {
        return Err(IdeError::unavailable("automation worker closed connection without replying"));
    }
    match serde_json::from_str::<PeerReply<T>>(&raw).map_err(|e| IdeError::internal(e.to_string()))? {
        PeerReply::Ok { value } => Ok(value),
        PeerReply::Err { error } => Err(IdeError::internal(error)),
    }
}

pub async fn peer_entries(ep: &OwnerEndpoint, task: String, subagent: Option<String>) -> IdeResult<Vec<AgentEntry>> {
    call_peer(ep, &PeerRequest::Entries { token: ep.token.clone(), task, subagent }).await
}

pub fn peer_respond(
    _runtime: &tokio::runtime::Handle,
    ep: OwnerEndpoint,
    task: String,
    permission: u32,
    option: Option<String>,
) -> IdeResult<()> {
    let token = ep.token.clone();
    call_peer_sync(&ep, &PeerRequest::Respond { token, task, permission, option })
}

pub async fn peer_answer_question(
    ep: &OwnerEndpoint,
    task: String,
    question: String,
    answer: Option<String>,
) -> IdeResult<()> {
    call_peer(ep, &PeerRequest::AnswerQuestion { token: ep.token.clone(), task, question, answer }).await
}

pub fn peer_cancel(
    _runtime: &tokio::runtime::Handle,
    ep: OwnerEndpoint,
    task: String,
    subagent: Option<String>,
) -> IdeResult<()> {
    let token = ep.token.clone();
    call_peer_sync(&ep, &PeerRequest::Cancel { token, task, subagent })
}

pub async fn peer_stop_background(ep: &OwnerEndpoint, task: String, background: String) -> IdeResult<()> {
    call_peer(ep, &PeerRequest::StopBackground { token: ep.token.clone(), task, background }).await
}

pub async fn peer_background_output(
    ep: &OwnerEndpoint,
    task: String,
    background: String,
    from: Option<u64>,
) -> IdeResult<AgentBackgroundOutput> {
    call_peer(ep, &PeerRequest::BackgroundOutput { token: ep.token.clone(), task, background, from }).await
}

pub async fn peer_prompt(ep: &OwnerEndpoint, task: String, prompt: AgentPrompt, now: bool) -> IdeResult<()> {
    call_peer(ep, &PeerRequest::Prompt { token: ep.token.clone(), task, prompt, now }).await
}

pub fn notify_peers_stop_if_headless(runtime: &tokio::runtime::Handle, endpoints: Vec<OwnerEndpoint>) {
    for ep in endpoints {
        runtime.spawn(async move {
            let token = ep.token.clone();
            let _: IdeResult<()> = call_peer(&ep, &PeerRequest::StopIdleWorker { token }).await;
        });
    }
}

/// Connects to `ep`, fetches its initial live task snapshot synchronously (with a short timeout),
/// and spawns an async forwarder streaming subsequent `AgentEvent`s until `cancel` triggers.
pub fn attach_peer_stream(
    runtime: &tokio::runtime::Handle,
    ep: OwnerEndpoint,
    allowed_roots: Vec<PathBuf>,
    include_chat_only: bool,
    cancel: CancellationToken,
    on_event: Arc<dyn Fn(AgentEvent) + Send + Sync>,
) -> Vec<AgentTask> {
    let (snap_tx, snap_rx) = std::sync::mpsc::channel();
    runtime.spawn(async move {
        let connect_fut = TcpStream::connect(&ep.addr);
        let Ok(Ok(mut stream)) = tokio::time::timeout(std::time::Duration::from_secs(2), connect_fut).await else {
            let _ = snap_tx.send(Vec::new());
            return;
        };
        let req = PeerRequest::Subscribe { token: ep.token.clone(), allowed_roots, include_chat_only };
        if write_json_line(&mut stream, &req).await.is_err() {
            let _ = snap_tx.send(Vec::new());
            return;
        }
        let mut lines = BufReader::new(stream).lines();
        match tokio::time::timeout(std::time::Duration::from_secs(2), lines.next_line()).await {
            Ok(Ok(Some(first))) => match serde_json::from_str::<PeerStreamItem>(&first) {
                Ok(PeerStreamItem::Snapshot { tasks }) => {
                    let _ = snap_tx.send(tasks);
                }
                _ => {
                    let _ = snap_tx.send(Vec::new());
                    return;
                }
            },
            _ => {
                let _ = snap_tx.send(Vec::new());
                return;
            }
        }
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                next = lines.next_line() => {
                    match next {
                        Ok(Some(line)) => {
                            if let Ok(PeerStreamItem::Event { event }) = serde_json::from_str::<PeerStreamItem>(&line) {
                                on_event(*event);
                            }
                        }
                        _ => break,
                    }
                }
            }
        }
    });
    snap_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or_default()
}

//! Machine-level mobile companion hub (`openidea-server --mobile-hub`).
//!
//! Runs as a JSON-RPC 2.0 server over stdin/stdout (typically launched over SSH by
//! `crates/ide-mobile`). It discovers live per-project `openidea-server` daemons and
//! `recent.json` projects on the machine, attaches to daemons concurrently via
//! [`crate::daemon::COMPANION_MAGIC`] without displacing desktop windows, and aggregates
//! each project's `Agent`, `Terminal`, and `Editor` tabs plus an urgency-sorted `Inbox`.

use ide_agent::{AgentStatus, AgentTask};
use ide_core::{IdeError, IdeResult};
use ide_jsonrpc::{Handler, Peer, codes};
use ide_run::RunInfo;
use ide_terminal::TerminalSessionInfo;
use ide_workspace::{OpenDocumentSummary, RecentProject, RecentProjects};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub const MOBILE_HUB_PROTOCOL: u32 = 1;
const DAEMON_WINDOW: &str = "main";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HubInfo {
    pub version: String,
    pub protocol: u32,
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub home: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum InboxUrgency {
    NeedsInput = 0,
    Ready = 1,
    Running = 2,
    Idle = 3,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub project_path: String,
    pub project_name: String,
    pub task_id: String,
    pub title: String,
    pub provider: String,
    pub branch: Option<String>,
    pub status: AgentStatus,
    pub urgency: InboxUrgency,
    pub updated_ms: f64,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskSummary {
    pub id: String,
    pub title: String,
    pub provider: String,
    pub model: Option<String>,
    pub status: AgentStatus,
    pub branch: Option<String>,
    pub updated_ms: f64,
    pub error: Option<String>,
}

impl From<&AgentTask> for AgentTaskSummary {
    fn from(t: &AgentTask) -> Self {
        Self {
            id: t.id.clone(),
            title: t.title.clone(),
            provider: t.provider.clone(),
            model: t.model.clone(),
            status: t.status,
            branch: t.branch.clone(),
            updated_ms: t.updated_ms,
            error: t.error.clone(),
        }
    }
}

/// Tree snapshot of one project on this machine: `project_name -> Agent / Terminal / Run` (plus optional open editors).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTabSnapshot {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub live: bool,
    pub agents: Vec<AgentTaskSummary>,
    pub terminals: Vec<TerminalSessionInfo>,
    #[serde(default)]
    pub runs: Vec<RunInfo>,
    pub editors: Vec<OpenDocumentSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HubSnapshot {
    pub info: HubInfo,
    pub projects: Vec<ProjectTabSnapshot>,
    pub recent: Vec<RecentProject>,
    pub inbox: Vec<InboxItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_git_repo: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredHost {
    pub alias: String,
    pub host: String,
    pub user: Option<String>,
    pub port: u16,
    pub source: String,
}

/// Maps `ide-agent`'s [`AgentStatus`] into the urgency bucket shown in Mobile Inbox.
pub fn classify_urgency(status: AgentStatus) -> InboxUrgency {
    match status {
        AgentStatus::NeedsInput => InboxUrgency::NeedsInput,
        AgentStatus::Ready | AgentStatus::Failed | AgentStatus::Limited => InboxUrgency::Ready,
        AgentStatus::Starting | AgentStatus::Running => InboxUrgency::Running,
        AgentStatus::Archived => InboxUrgency::Idle,
    }
}

/// Sorts inbox items by urgency (NeedsInput first) and then most recently updated first.
pub fn sort_inbox(items: &mut [InboxItem]) {
    items.sort_by(|a, b| a.urgency.cmp(&b.urgency).then_with(|| b.updated_ms.total_cmp(&a.updated_ms)));
}

/// Lists directories and files under `raw_path` (supporting `~` expansion) for the remote
/// Open Project browser. Directories appear first, with Git repositories flagged.
pub fn list_directory(raw_path: &str, home: &Path) -> IdeResult<Vec<DirEntry>> {
    let trimmed = raw_path.trim();
    let target = if trimmed.is_empty() || trimmed == "~" {
        home.to_path_buf()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    let read_dir = std::fs::read_dir(&target)
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot list {}: {e}", target.display())))?;
    let mut entries = Vec::new();
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = item.path();
        let is_dir = item.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let is_git_repo = is_dir && path.join(".git").exists();
        entries.push(DirEntry { name, path: path.to_string_lossy().into_owned(), is_dir, is_git_repo });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

/// Extracts non-secret host entries from an OpenSSH config file (`~/.ssh/config`) for
/// transitive host discovery once a machine is paired.
pub fn parse_ssh_config_hosts(text: &str) -> Vec<DiscoveredHost> {
    let mut out = Vec::new();
    let mut current_aliases: Vec<String> = Vec::new();
    let mut hostname: Option<String> = None;
    let mut user: Option<String> = None;
    let mut port: u16 = 22;

    let flush = |out: &mut Vec<DiscoveredHost>,
                 aliases: &mut Vec<String>,
                 hostname: &mut Option<String>,
                 user: &mut Option<String>,
                 port: &mut u16| {
        for alias in aliases.drain(..) {
            if alias == "*" || alias.contains('*') || alias.contains('?') || alias.starts_with('!') {
                continue;
            }
            let host = hostname.clone().unwrap_or_else(|| alias.clone());
            out.push(DiscoveredHost { alias, host, user: user.clone(), port: *port, source: "ssh_config".into() });
        }
        *hostname = None;
        *user = None;
        *port = 22;
    };

    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let lower = key.to_ascii_lowercase();
        let rest: Vec<&str> = parts.collect();
        if rest.is_empty() {
            continue;
        }
        match lower.as_str() {
            "host" => {
                flush(&mut out, &mut current_aliases, &mut hostname, &mut user, &mut port);
                current_aliases = rest.into_iter().map(str::to_owned).collect();
            }
            "match" => {
                flush(&mut out, &mut current_aliases, &mut hostname, &mut user, &mut port);
            }
            "hostname" if hostname.is_none() => hostname = Some(rest[0].to_owned()),
            "user" if user.is_none() => user = Some(rest[0].to_owned()),
            "port" => {
                if let Ok(p) = rest[0].parse::<u16>()
                    && p > 0
                {
                    port = p;
                }
            }
            _ => {}
        }
    }
    flush(&mut out, &mut current_aliases, &mut hostname, &mut user, &mut port);
    out
}

pub fn machine_hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "localhost".into())
}

pub fn hub_info(home: &Path) -> HubInfo {
    HubInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol: MOBILE_HUB_PROTOCOL,
        hostname: machine_hostname(),
        os: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        home: home.to_string_lossy().into_owned(),
    }
}

/// Runs `openidea-server --mobile-hub` over `reader` / `writer` until the SSH client closes.
pub async fn serve<R, W>(base: PathBuf, home: PathBuf, reader: R, writer: W)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let client_peer: Arc<OnceLock<Peer>> = Arc::new(OnceLock::new());
    let state = Arc::new(HubState::new(base, home, client_peer.clone(), tokio::runtime::Handle::current()));
    let peer = Peer::connect(reader, writer, state.clone());
    let _ = client_peer.set(peer.clone());
    peer.closed().await;
    state.shutdown_all();
}

/// Persists a mobile phone's iroh endpoint id as trusted for direct VM `--mobile-hub-iroh` connections.
pub fn trust_mobile_iroh(base: &Path, endpoint_id: &str, device_name: &str) -> IdeResult<ide_pair::Device> {
    let id = endpoint_id.trim();
    if id.is_empty() || id.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(IdeError::invalid("invalid iroh endpoint id"));
    }
    let name = if device_name.trim().is_empty() { "OpenIDEA Mobile" } else { device_name.trim() };
    let devices_file = base.join("mobile").join("devices.json");
    let store = ide_pair::DeviceStore::load(&devices_file);
    let paired_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let device = ide_pair::Device { id: id.to_owned(), name: name.to_owned(), paired_at };
    store.add(device.clone()).map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, e.to_string()))?;
    Ok(device)
}

/// Runs `openidea-server --mobile-hub-iroh`: accepts direct P2P iroh QUIC streams from
/// trusted mobile devices (provisioned via `--trust-mobile-iroh`) and serves the same
/// `mobile_hub::serve` JSON-RPC hub protocol without any Desktop relay in the path.
pub async fn serve_iroh(base: PathBuf, home: PathBuf, print_addr: bool) -> IdeResult<()> {
    let mobile_dir = base.join("mobile");
    std::fs::create_dir_all(&mobile_dir).map_err(|e| {
        IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot create {}: {e}", mobile_dir.display()))
    })?;
    let key_file = mobile_dir.join("endpoint.key");
    let devices_file = mobile_dir.join("devices.json");
    let endpoint = ide_pair::bind_desktop(&key_file)
        .await
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, e.to_string()))?;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), endpoint.online()).await;
    let addr = endpoint.addr();
    let addr_info = json!({
        "endpointId": endpoint.id().to_string(),
        "hostname": machine_hostname(),
        "addr": addr,
    });
    let addr_file = mobile_dir.join("iroh-addr.json");
    if let Ok(bytes) = serde_json::to_vec_pretty(&addr_info) {
        let _ = std::fs::write(&addr_file, bytes);
    }
    if print_addr {
        println!("{}", serde_json::to_string(&addr_info).unwrap_or_default());
    }
    let store = ide_pair::DeviceStore::load(&devices_file);
    let serve_base = base.clone();
    let serve_home = home.clone();
    let handler: ide_pair::SessionHandler = Arc::new(move |session| {
        let b = serve_base.clone();
        let h = serve_home.clone();
        Box::pin(async move {
            serve(b, h, session.recv, session.send).await;
        })
    });
    let listener = ide_pair::Listener::start(endpoint, store, machine_hostname(), handler, Arc::new(|| {}));
    tracing::info!(id = %listener.endpoint().id(), "openidea-server mobile iroh hub ready");
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM listener");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
    listener.close().await;
    Ok(())
}

struct DaemonForwardHandler {
    project_path: String,
    client_peer: Arc<OnceLock<Peer>>,
}

impl Handler for DaemonForwardHandler {
    fn trace_payloads(&self) -> bool {
        false
    }

    fn on_notification(&self, method: &str, params: Value) {
        let Some(client) = self.client_peer.get() else { return };
        match method {
            "channel" => {
                let _ = client.notify("hub.channel", json!({ "projectPath": self.project_path, "payload": params }));
            }
            "event" => {
                let _ = client.notify("hub.event", json!({ "projectPath": self.project_path, "payload": params }));
            }
            _ => {}
        }
    }

    fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
        Err((codes::METHOD_NOT_FOUND, format!("companion hub does not answer {method}")))
    }
}

struct HubState {
    base: PathBuf,
    home: PathBuf,
    client_peer: Arc<OnceLock<Peer>>,
    runtime: tokio::runtime::Handle,
    daemons: Mutex<HashMap<String, Peer>>,
}

impl HubState {
    fn new(base: PathBuf, home: PathBuf, client_peer: Arc<OnceLock<Peer>>, runtime: tokio::runtime::Handle) -> Self {
        Self { base, home, client_peer, runtime, daemons: Mutex::new(HashMap::new()) }
    }

    fn shutdown_all(&self) {
        let peers: Vec<Peer> = self.daemons.lock().drain().map(|(_, p)| p).collect();
        for peer in peers {
            peer.kill();
        }
    }

    #[cfg(unix)]
    async fn daemon_for(&self, project_path: &str, spawn_if_missing: bool) -> Result<Peer, String> {
        let normalized = crate::daemon::normalize_project_path(project_path, &self.home).to_string_lossy().into_owned();
        if let Some(existing) = self.daemons.lock().get(&normalized).cloned()
            && !existing.is_closed()
        {
            return Ok(existing);
        }
        let stream = if spawn_if_missing {
            let base = self.base.clone();
            let home = self.home.clone();
            let norm = normalized.clone();
            tokio::task::spawn_blocking(move || crate::daemon::open_companion_stream(&base, &home, &norm))
                .await
                .map_err(|e| e.to_string())??
        } else {
            let paths = crate::daemon::paths_for(&self.base, &self.home, &normalized).map_err(|e| e.to_string())?;
            let sock = paths.socket;
            tokio::task::spawn_blocking(move || crate::daemon::connect_companion_socket(&sock))
                .await
                .map_err(|e| e.to_string())??
        };
        stream.set_nonblocking(true).map_err(|e| e.to_string())?;
        let tokio_stream = tokio::net::UnixStream::from_std(stream).map_err(|e| e.to_string())?;
        let (r, w) = tokio_stream.into_split();
        let handler =
            Arc::new(DaemonForwardHandler { project_path: normalized.clone(), client_peer: self.client_peer.clone() });
        let peer = Peer::connect(r, w, handler);
        let _: Value = peer
            .request("initialize", json!({ "version": crate::rpc::PROTOCOL_VERSION }), None)
            .await
            .map_err(|e| format!("daemon initialize failed: {e}"))?;
        self.daemons.lock().insert(normalized, peer.clone());
        Ok(peer)
    }

    #[cfg(unix)]
    async fn inspect_daemon(&self, project_path: &str, peer: &Peer) -> ProjectTabSnapshot {
        let name = Path::new(project_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| project_path.to_owned());

        let terminals: Vec<TerminalSessionInfo> = peer
            .request("invoke", json!({ "window": DAEMON_WINDOW, "cmd": "term_list", "args": {} }), None)
            .await
            .unwrap_or_default();
        let runs: Vec<RunInfo> = peer
            .request("invoke", json!({ "window": DAEMON_WINDOW, "cmd": "run_list", "args": {} }), None)
            .await
            .unwrap_or_default();
        let editors: Vec<OpenDocumentSummary> = peer
            .request("invoke", json!({ "window": DAEMON_WINDOW, "cmd": "doc_list", "args": {} }), None)
            .await
            .unwrap_or_default();
        let tasks: Vec<AgentTask> = peer
            .request(
                "invoke",
                json!({
                    "window": DAEMON_WINDOW,
                    "cmd": "agent_subscribe",
                    "args": { "onEvent": { "$channel": 0 }, "subscriber": "mobile-hub-snapshot" }
                }),
                None,
            )
            .await
            .unwrap_or_default();
        let _ = peer
            .request::<_, Value>(
                "invoke",
                json!({
                    "window": DAEMON_WINDOW,
                    "cmd": "agent_unsubscribe",
                    "args": { "subscriber": "mobile-hub-snapshot" }
                }),
                None,
            )
            .await;

        let agents: Vec<AgentTaskSummary> = tasks.iter().map(AgentTaskSummary::from).collect();
        let branch = git_head_branch(Path::new(project_path));
        ProjectTabSnapshot { path: project_path.to_owned(), name, branch, live: true, agents, terminals, runs, editors }
    }

    async fn build_snapshot(&self) -> HubSnapshot {
        let recent = RecentProjects::load(&self.base.join("config")).list_live();
        let mut projects = Vec::new();
        let mut inbox = Vec::new();

        #[cfg(unix)]
        {
            for meta in crate::daemon::discover_running(&self.base) {
                if let Ok(peer) = self.daemon_for(&meta.project_path, false).await {
                    let snap = self.inspect_daemon(&meta.project_path, &peer).await;
                    for task in &snap.agents {
                        inbox.push(InboxItem {
                            project_path: snap.path.clone(),
                            project_name: snap.name.clone(),
                            task_id: task.id.clone(),
                            title: task.title.clone(),
                            provider: task.provider.clone(),
                            branch: task.branch.clone().or_else(|| snap.branch.clone()),
                            status: task.status,
                            urgency: classify_urgency(task.status),
                            updated_ms: task.updated_ms,
                            error: task.error.clone(),
                        });
                    }
                    projects.push(snap);
                }
            }
        }
        sort_inbox(&mut inbox);
        HubSnapshot { info: hub_info(&self.home), projects, recent, inbox }
    }

    async fn open_project(&self, raw_path: &str) -> Result<ProjectTabSnapshot, String> {
        #[cfg(unix)]
        {
            let normalized = crate::daemon::normalize_project_path(raw_path, &self.home).to_string_lossy().into_owned();
            let peer = self.daemon_for(&normalized, true).await?;
            let _: Value = peer
                .request(
                    "invoke",
                    json!({ "window": DAEMON_WINDOW, "cmd": "open_project", "args": { "path": normalized } }),
                    None,
                )
                .await
                .map_err(|e| format!("open_project failed: {e}"))?;
            Ok(self.inspect_daemon(&normalized, &peer).await)
        }
        #[cfg(not(unix))]
        {
            let _ = raw_path;
            Err("persistent project daemons are supported on Unix hosts only".into())
        }
    }

    async fn invoke_project(&self, project_path: &str, cmd: &str, args: Value) -> Result<Value, String> {
        #[cfg(unix)]
        {
            let peer = self.daemon_for(project_path, true).await?;
            peer.request("invoke", json!({ "window": DAEMON_WINDOW, "cmd": cmd, "args": args }), None)
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(unix))]
        {
            let _ = (project_path, cmd, args);
            Err("persistent project daemons are supported on Unix hosts only".into())
        }
    }

    fn discover_hosts(&self) -> Vec<DiscoveredHost> {
        let ssh_config = self.home.join(".ssh").join("config");
        std::fs::read_to_string(ssh_config).map(|text| parse_ssh_config_hosts(&text)).unwrap_or_default()
    }
}

fn git_head_branch(root: &Path) -> Option<String> {
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").map(str::to_owned)
}

impl Handler for HubState {
    fn trace_payloads(&self) -> bool {
        false
    }

    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let internal = |e: String| (codes::INTERNAL_ERROR, e);
        let to_json = |v: Result<Value, serde_json::Error>| v.map_err(|e| (codes::INTERNAL_ERROR, e.to_string()));
        match method {
            "hub.info" | "initialize" => to_json(serde_json::to_value(hub_info(&self.home))),
            "hub.snapshot" => {
                let snap = self.runtime.block_on(self.build_snapshot());
                to_json(serde_json::to_value(snap))
            }
            "hub.open_project" => {
                let path = params
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (codes::INVALID_PARAMS, "missing string `path`".into()))?;
                let snap = self.runtime.block_on(self.open_project(path)).map_err(internal)?;
                to_json(serde_json::to_value(snap))
            }
            "hub.list_dir" => {
                let path = params.get("path").and_then(Value::as_str).unwrap_or("~");
                let entries = list_directory(path, &self.home).map_err(|e| internal(e.message))?;
                to_json(serde_json::to_value(entries))
            }
            "hub.discover_hosts" => to_json(serde_json::to_value(self.discover_hosts())),
            "hub.invoke" => {
                let project_path = params
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (codes::INVALID_PARAMS, "missing `projectPath`".into()))?;
                let cmd = params
                    .get("cmd")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (codes::INVALID_PARAMS, "missing `cmd`".into()))?;
                let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
                self.runtime.block_on(self.invoke_project(project_path, cmd, args)).map_err(internal)
            }
            "shutdown" => Ok(Value::Null),
            _ => Err((codes::METHOD_NOT_FOUND, format!("unknown hub method {method}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_inbox_by_urgency_then_recency() {
        let mk = |id: &str, status: AgentStatus, updated_ms: f64| InboxItem {
            project_path: "/srv/app".into(),
            project_name: "app".into(),
            task_id: id.into(),
            title: id.into(),
            provider: "claude".into(),
            branch: Some("main".into()),
            status,
            urgency: classify_urgency(status),
            updated_ms,
            error: None,
        };
        let mut items = vec![
            mk("idle", AgentStatus::Archived, 999.0),
            mk("running", AgentStatus::Running, 500.0),
            mk("ready-old", AgentStatus::Ready, 100.0),
            mk("ready-new", AgentStatus::Ready, 400.0),
            mk("blocked", AgentStatus::NeedsInput, 50.0),
        ];
        sort_inbox(&mut items);
        let ids: Vec<&str> = items.iter().map(|i| i.task_id.as_str()).collect();
        assert_eq!(ids, ["blocked", "ready-new", "ready-old", "running", "idle"]);
    }

    #[test]
    fn parses_ssh_config_hosts_ignoring_wildcards_and_comments() {
        let cfg = r#"
# Work hosts
Host linux-devbox
    HostName 100.84.12.9
    User dengliu
    Port 2222

Host gpu-box-01 gpu-box-02
    User ml

Host *
    ServerAliveInterval 30
"#;
        let hosts = parse_ssh_config_hosts(cfg);
        assert_eq!(hosts.len(), 3);
        assert_eq!(hosts[0].alias, "linux-devbox");
        assert_eq!(hosts[0].host, "100.84.12.9");
        assert_eq!(hosts[0].user.as_deref(), Some("dengliu"));
        assert_eq!(hosts[0].port, 2222);
        assert_eq!(hosts[1].alias, "gpu-box-01");
        assert_eq!(hosts[1].port, 22);
        assert_eq!(hosts[2].alias, "gpu-box-02");
    }

    #[test]
    fn list_directory_sorts_dirs_first_and_flags_git_repos() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("repo/.git")).unwrap();
        std::fs::create_dir_all(root.path().join("alpha")).unwrap();
        std::fs::create_dir_all(root.path().join(".hidden")).unwrap();
        std::fs::write(root.path().join("README.md"), "hi").unwrap();

        let entries = list_directory(&root.path().to_string_lossy(), root.path()).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["alpha", "repo", "README.md"]);
        assert!(!entries[0].is_git_repo);
        assert!(entries[1].is_git_repo);
        assert!(!entries[2].is_dir);
    }

    #[tokio::test]
    async fn companion_peer_receives_broadcast_and_replay_without_evicting_primary() {
        use crate::rpc::{PeerHandle, PeerSlot};

        let slot = Arc::new(PeerSlot::default());
        let sink = crate::rpc::event_sink(slot.clone(), Some("main".into()));
        let (p_r, _p_w) = tokio::io::duplex(4096);
        let (_p_r2, p_w2) = tokio::io::duplex(4096);
        let (c_r, _c_w) = tokio::io::duplex(4096);
        let (_c_r2, c_w2) = tokio::io::duplex(4096);

        struct Noop;
        impl Handler for Noop {
            fn on_notification(&self, _: &str, _: Value) {}
            fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
                Ok(Value::Null)
            }
        }

        let primary = Peer::connect(p_r, p_w2, Arc::new(Noop));
        let companion = Peer::connect(c_r, c_w2, Arc::new(Noop));
        let (_, prev) = slot.install(primary.clone());
        assert!(prev.is_none());
        let comp_id = slot.add_companion(companion.clone());

        // Primary remains intact and both peers are active.
        assert!(slot.current().is_some());
        assert_eq!(slot.companion_count(), 1);
        assert_eq!(slot.all_peers().len(), 2);

        sink.emit(ide_core::IdeEvent::VcsChanged { root: "/srv/app".into() });
        sink.emit(ide_core::IdeEvent::VcsChanged { root: "/srv/app2".into() });
        let replay = slot.replay_since(1);
        assert_eq!(replay.latest_seq, 2);
        assert!(!replay.gap);
        assert_eq!(replay.events.len(), 1);
        assert_eq!(replay.events[0].seq, 2);

        slot.remove_companion(comp_id);
        assert_eq!(slot.companion_count(), 0);
        assert!(slot.current().is_some());
        primary.kill();
        companion.kill();
    }

    #[tokio::test]
    async fn iroh_hub_serves_trusted_mobile_peer_directly() {
        let base = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let devices_file = base.path().join("mobile").join("devices.json");
        let server_ep = ide_pair::bind_local(true).await;
        let phone_ep = ide_pair::bind_local(false).await;

        let store = ide_pair::DeviceStore::load(&devices_file);
        let serve_base = base.path().to_path_buf();
        let serve_home = home.path().to_path_buf();
        let handler: ide_pair::SessionHandler = Arc::new(move |session| {
            let b = serve_base.clone();
            let h = serve_home.clone();
            Box::pin(async move {
                serve(b, h, session.recv, session.send).await;
            })
        });
        let listener = ide_pair::Listener::start(server_ep, store, "vm-test".into(), handler, Arc::new(|| {}));

        // Provisioning via `--trust-mobile-iroh` after listener startup is picked up dynamically.
        trust_mobile_iroh(base.path(), &phone_ep.id().to_string(), "iPhone").unwrap();

        let (conn, welcome, send, recv) =
            ide_pair::connect(&phone_ep, listener.endpoint().addr(), "iPhone", None).await.unwrap();
        assert_eq!(welcome.desktop, "vm-test");

        struct Noop;
        impl Handler for Noop {
            fn on_notification(&self, _: &str, _: Value) {}
            fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
                Ok(Value::Null)
            }
        }
        let peer = Peer::connect(recv, send, Arc::new(Noop));
        let info: HubInfo = peer.request("hub.info", json!({}), None).await.unwrap();
        assert_eq!(info.protocol, MOBILE_HUB_PROTOCOL);
        let snap: HubSnapshot = peer.request("hub.snapshot", json!({}), None).await.unwrap();
        assert_eq!(snap.info.home, home.path().to_string_lossy());

        peer.kill();
        conn.close(0u32.into(), b"done");
        phone_ep.close().await;
        listener.close().await;
    }
}

//! Wire protocol DTOs, error type, and keyed BLAKE3 QR pairing proofs shared with
//! `openidea-server --mobile-hub` and `openidea-server --pair-mobile`.
//!
//! Kept free of desktop workspace crates (`ide-host`, `ide-core`/`portable-pty`, `keyring`)
//! so `ide-mobile` cross-compiles cleanly to iOS (`aarch64-apple-ios`) and Android
//! (`aarch64-linux-android`).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MOBILE_HUB_PROTOCOL: u32 = 1;

#[derive(Clone, Debug, Error, Serialize, Deserialize)]
#[error("{message}")]
pub struct MobileError {
    pub kind: String,
    pub message: String,
}

impl MobileError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self { kind: "invalid".into(), message: message.into() }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self { kind: "io".into(), message: message.into() }
    }

    pub fn protocol(message: impl Into<String>) -> Self {
        Self { kind: "protocol".into(), message: message.into() }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self { kind: "notFound".into(), message: message.into() }
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self { kind: "unavailable".into(), message: message.into() }
    }

    pub fn auth(message: impl Into<String>) -> Self {
        Self { kind: "auth".into(), message: message.into() }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self { kind: "internal".into(), message: message.into() }
    }
}

pub type MobileResult<T> = Result<T, MobileError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentStatus {
    Starting,
    Running,
    NeedsInput,
    Ready,
    Failed,
    Limited,
    Archived,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InboxUrgency {
    NeedsInput = 0,
    Ready = 1,
    Running = 2,
    Idle = 3,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubInfo {
    pub version: String,
    pub protocol: u32,
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub home: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: u32,
    pub title: String,
    pub pid: Option<u32>,
    pub cwd: String,
    pub app_title: Option<String>,
    pub command_running: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub id: u32,
    pub config_id: String,
    pub name: String,
    pub pid: Option<u32>,
    pub running: bool,
    pub pty: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDocumentSummary {
    pub id: u32,
    pub path: String,
    pub version: u32,
    pub language: String,
    pub dirty: bool,
    pub read_only: bool,
    pub untitled: bool,
    #[serde(default)]
    pub uri: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub path: String,
    pub name: String,
    pub opened_at_ms: f64,
    pub branch: Option<String>,
    #[serde(default)]
    pub missing: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionedProject {
    pub path: String,
    pub name: String,
    pub opened_at_ms: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionedRemote {
    pub id: String,
    pub label: String,
    pub host: String,
    pub ssh_port: u16,
    pub user: String,
    pub host_fingerprint: String,
    #[serde(default)]
    pub iroh_addr: Option<serde_json::Value>,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub projects: Vec<ProvisionedProject>,
    #[serde(default)]
    pub provisioned_key: bool,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionedRemoteCatalog {
    pub desktop_name: String,
    pub remotes: Vec<ProvisionedRemote>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSnapshot {
    pub info: HubInfo,
    pub projects: Vec<ProjectTabSnapshot>,
    pub recent: Vec<RecentProject>,
    pub inbox: Vec<InboxItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_git_repo: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredHost {
    pub alias: String,
    pub host: String,
    pub user: Option<String>,
    pub port: u16,
    pub source: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairClientHello {
    pub client_nonce: String,
    pub device_name: String,
    pub public_key: String,
    pub proof: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairServerAck {
    pub ok: bool,
    pub device_id: Option<String>,
    pub server_proof: Option<String>,
    pub error: Option<String>,
}

pub fn classify_urgency(status: AgentStatus) -> InboxUrgency {
    match status {
        AgentStatus::NeedsInput => InboxUrgency::NeedsInput,
        AgentStatus::Ready | AgentStatus::Failed | AgentStatus::Limited => InboxUrgency::Ready,
        AgentStatus::Starting | AgentStatus::Running => InboxUrgency::Running,
        AgentStatus::Archived => InboxUrgency::Idle,
    }
}

pub fn sort_inbox(items: &mut [InboxItem]) {
    items.sort_by(|a, b| a.urgency.cmp(&b.urgency).then_with(|| b.updated_ms.total_cmp(&a.updated_ms)));
}

pub fn derive_token_key(token_b64: &str) -> MobileResult<[u8; 32]> {
    let raw = URL_SAFE_NO_PAD
        .decode(token_b64.as_bytes())
        .map_err(|_| MobileError::invalid("invalid pairing token encoding"))?;
    if raw.len() < 16 {
        return Err(MobileError::invalid("pairing token is too short"));
    }
    Ok(blake3::derive_key("openidea-mobile-pair-v1", &raw))
}

pub fn compute_client_proof(
    token: &[u8; 32],
    host_fp: &str,
    client_nonce: &str,
    device_name: &str,
    public_key: &str,
) -> blake3::Hash {
    let mut h = blake3::Hasher::new_keyed(token);
    h.update(b"openidea-pair-c2s\0");
    h.update(host_fp.as_bytes());
    h.update(&[0]);
    h.update(client_nonce.as_bytes());
    h.update(&[0]);
    h.update(device_name.as_bytes());
    h.update(&[0]);
    h.update(public_key.as_bytes());
    h.finalize()
}

pub fn compute_server_proof(token: &[u8; 32], host_fp: &str, client_nonce: &str, device_id: &str) -> blake3::Hash {
    let mut h = blake3::Hasher::new_keyed(token);
    h.update(b"openidea-pair-s2c\0");
    h.update(host_fp.as_bytes());
    h.update(&[0]);
    h.update(client_nonce.as_bytes());
    h.update(&[0]);
    h.update(device_id.as_bytes());
    h.finalize()
}

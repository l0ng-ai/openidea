//! Multi-machine companion supervisor: manages paired SSH machines, offline cached
//! snapshots, urgency-sorted cross-machine Inbox with pin/read state, and Search Everywhere.

use crate::demo::DemoCluster;
use crate::hub_client::{HubClient, HubNotificationSink};
use crate::identity::{KeyVault, MobileIdentity};
use crate::pair_client::{PairedMachineConfig, complete_qr_pairing, parse_qr_payload};
use crate::protocol::{
    DirEntry, DiscoveredHost, HubSnapshot, InboxItem, InboxUrgency, MobileError, MobileResult, ProjectTabSnapshot,
    ProvisionedRemoteCatalog, sort_inbox,
};
use ide_jsonrpc::{Handler, Peer, codes};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum MachineConnectionState {
    Connected { latency_ms: u32 },
    Reconnecting { attempt: u32, next_retry_secs: u64 },
    Attention { reason: String },
    Offline,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineView {
    pub config: PairedMachineConfig,
    pub connection: MachineConnectionState,
    pub snapshot: Option<HubSnapshot>,
    pub demo: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileInboxItem {
    pub machine_id: String,
    pub machine_label: String,
    #[serde(flatten)]
    pub item: InboxItem,
    pub pinned: bool,
    pub unread: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub kind: String,
    pub machine_id: String,
    pub machine_label: String,
    pub project_path: String,
    pub project_name: String,
    pub title: String,
    pub subtitle: String,
    pub target_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStateSnapshot {
    pub device_public_key: String,
    pub device_fingerprint: String,
    pub demo_mode: bool,
    pub machines: Vec<MachineView>,
    pub inbox: Vec<MobileInboxItem>,
    pub discovered_hosts: Vec<DiscoveredHost>,
}

/// Computes bounded exponential reconnect delay (2s, 4s, 8s, … capped at 120s).
pub fn reconnect_backoff_secs(attempt: u32) -> u64 {
    let shift = attempt.min(6);
    (2u64 << shift).min(120)
}

pub struct MobileCompanionManager {
    data_dir: PathBuf,
    identity: MobileIdentity,
    iroh_endpoint: tokio::sync::OnceCell<iroh::Endpoint>,
    demo_mode: RwLock<bool>,
    demo: Arc<DemoCluster>,
    machines: RwLock<Vec<PairedMachineConfig>>,
    connections: RwLock<HashMap<String, MachineConnectionState>>,
    snapshots: RwLock<HashMap<String, HubSnapshot>>,
    clients: RwLock<HashMap<String, Arc<HubClient>>>,
    discovered: RwLock<Vec<DiscoveredHost>>,
    pinned_tasks: RwLock<HashSet<String>>,
    read_tasks: RwLock<HashSet<String>>,
}

impl MobileCompanionManager {
    pub fn new(data_dir: PathBuf, vault: &dyn KeyVault) -> MobileResult<Self> {
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| MobileError::io(format!("cannot create {}: {e}", data_dir.display())))?;
        let identity = MobileIdentity::load_or_create(vault)?;
        let machines = load_machines(&data_dir);
        let start_in_demo = machines.is_empty();
        Ok(Self {
            data_dir,
            identity,
            iroh_endpoint: tokio::sync::OnceCell::new(),
            demo_mode: RwLock::new(start_in_demo),
            demo: Arc::new(DemoCluster::new()),
            machines: RwLock::new(machines),
            connections: RwLock::new(HashMap::new()),
            snapshots: RwLock::new(HashMap::new()),
            clients: RwLock::new(HashMap::new()),
            discovered: RwLock::new(Vec::new()),
            pinned_tasks: RwLock::new(HashSet::new()),
            read_tasks: RwLock::new(HashSet::new()),
        })
    }

    async fn iroh_endpoint(&self) -> MobileResult<&iroh::Endpoint> {
        self.iroh_endpoint
            .get_or_try_init(|| async {
                let key = ide_pair::load_or_create_key(&self.data_dir.join("mobile-iroh.key"))
                    .map_err(|e| MobileError::io(format!("cannot load iroh key: {e}")))?;
                iroh::Endpoint::builder(iroh::endpoint::presets::N0)
                    .secret_key(key)
                    .bind()
                    .await
                    .map_err(|e| MobileError::unavailable(format!("cannot start iroh endpoint: {e}")))
            })
            .await
    }

    pub fn identity(&self) -> &MobileIdentity {
        &self.identity
    }

    pub fn demo(&self) -> &Arc<DemoCluster> {
        &self.demo
    }

    pub fn set_demo_mode(&self, enabled: bool) {
        *self.demo_mode.write() = enabled;
    }

    pub fn is_demo_mode(&self) -> bool {
        *self.demo_mode.read()
    }

    /// Scans/parses a QR payload, completes authenticated SSH public key deployment,
    /// persists the machine profile, and disables Demo Mode.
    pub async fn pair_via_qr(&self, qr_uri: &str, device_name: &str) -> MobileResult<PairedMachineConfig> {
        let payload = parse_qr_payload(qr_uri)?;
        let config = complete_qr_pairing(&payload, &self.identity, device_name).await?;
        {
            let mut list = self.machines.write();
            list.retain(|m| !(m.host == config.host && m.user == config.user && m.ssh_port == config.ssh_port));
            list.push(config.clone());
            save_machines(&self.data_dir, &list)?;
        }
        self.connections.write().insert(config.id.clone(), MachineConnectionState::Offline);
        *self.demo_mode.write() = false;
        Ok(config)
    }

    /// 1-scan Desktop remote auto-provisioning: connects once to Desktop's `openidea-pair:…`
    /// QR ticket, sends ONLY this device's own SSH public key + iroh Endpoint ID, receives
    /// Desktop's provisioned remote catalog, and persists every remote for direct phone → VM
    /// connections (zero Desktop in the runtime path).
    pub async fn pair_via_desktop_qr(
        &self,
        ticket_text: &str,
        device_name: &str,
    ) -> MobileResult<Vec<PairedMachineConfig>> {
        let ticket = ide_pair::Ticket::decode(ticket_text)
            .map_err(|e| MobileError::invalid(format!("invalid Desktop pairing ticket: {e}")))?;
        let endpoint = self.iroh_endpoint().await?;
        let iroh_id = endpoint.id().to_string();
        let (conn, _welcome, send, recv) = ide_pair::connect(endpoint, ticket.addr, device_name, Some(&ticket.code))
            .await
            .map_err(|e| MobileError::io(format!("cannot reach Desktop to provision remotes: {e}")))?;

        struct ProvisionClientHandler;
        impl Handler for ProvisionClientHandler {
            fn on_notification(&self, _: &str, _: Value) {}
            fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
                Err((codes::METHOD_NOT_FOUND, format!("provision client does not answer {method}")))
            }
        }
        let peer = Peer::connect(recv, send, Arc::new(ProvisionClientHandler));
        let catalog: ProvisionedRemoteCatalog = peer
            .request(
                "invoke",
                json!({
                    "window": "main",
                    "cmd": "mobile_provision_remotes",
                    "args": {
                        "sshPublicKey": self.identity.public_key_openssh(),
                        "irohEndpointId": iroh_id,
                        "deviceName": device_name,
                    }
                }),
                None,
            )
            .await
            .map_err(|e| MobileError::protocol(format!("desktop remote provisioning failed: {e}")))?;
        peer.kill();
        conn.close(0u32.into(), b"provisioned");
        self.import_desktop_catalog(catalog)
    }

    /// Persists remotes provisioned by Desktop's 1-scan flow into local storage and disables Demo Mode.
    pub fn import_desktop_catalog(&self, catalog: ProvisionedRemoteCatalog) -> MobileResult<Vec<PairedMachineConfig>> {
        let mut added = Vec::new();
        {
            let mut list = self.machines.write();
            for r in catalog.remotes {
                if !r.provisioned_key && r.iroh_addr.is_none() {
                    continue;
                }
                let cfg = PairedMachineConfig {
                    id: r.id,
                    label: r.label,
                    host: r.host,
                    ssh_port: r.ssh_port,
                    user: r.user,
                    host_fingerprint: r.host_fingerprint,
                    remote_device_id: None,
                    server_command: None,
                    iroh_addr: r.iroh_addr,
                    transport: if r.transport.is_empty() { Some("directSsh".into()) } else { Some(r.transport) },
                    known_projects: r.projects,
                };
                list.retain(|m| !(m.host == cfg.host && m.user == cfg.user && m.ssh_port == cfg.ssh_port));
                list.push(cfg.clone());
                self.connections.write().insert(cfg.id.clone(), MachineConnectionState::Offline);
                added.push(cfg);
            }
            save_machines(&self.data_dir, &list)?;
        }
        if !added.is_empty() {
            *self.demo_mode.write() = false;
        }
        Ok(added)
    }

    /// Connects a paired remote machine directly (Direct SSH primary, automatic Direct VM iroh
    /// fallback for NAT/firewall hosts when `iroh_addr` is present — zero Desktop relay).
    pub async fn connect_machine(
        &self,
        machine_id: &str,
        sink: Option<HubNotificationSink>,
    ) -> MobileResult<HubSnapshot> {
        let cfg = self
            .machines
            .read()
            .iter()
            .find(|m| m.id == machine_id)
            .cloned()
            .ok_or_else(|| MobileError::not_found(format!("unknown paired machine {machine_id}")))?;
        let started = std::time::Instant::now();
        let prefer_iroh = cfg.transport.as_deref() == Some("directIroh") && cfg.iroh_addr.is_some();

        let connect_result = if prefer_iroh {
            self.connect_via_iroh(&cfg, sink.clone()).await
        } else {
            match HubClient::connect_ssh(&cfg, &self.identity, sink.clone()).await {
                Ok(client) => Ok(client),
                Err(ssh_err) => {
                    if cfg.iroh_addr.is_some() {
                        self.connect_via_iroh(&cfg, sink).await.map_err(|iroh_err| {
                            MobileError::io(format!(
                                "Direct SSH failed ({}); Direct VM iroh fallback failed ({})",
                                ssh_err.message, iroh_err.message
                            ))
                        })
                    } else {
                        Err(ssh_err)
                    }
                }
            }
        };

        match connect_result {
            Ok(client) => {
                let snap = client.snapshot().await?;
                if let Ok(hosts) = client.discover_hosts().await {
                    let mut disc = self.discovered.write();
                    for h in hosts {
                        if !disc.iter().any(|e| e.alias == h.alias && e.host == h.host) {
                            disc.push(h);
                        }
                    }
                }
                let latency_ms = started.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
                self.clients.write().insert(cfg.id.clone(), Arc::new(client));
                self.snapshots.write().insert(cfg.id.clone(), snap.clone());
                self.connections.write().insert(cfg.id.clone(), MachineConnectionState::Connected { latency_ms });
                Ok(snap)
            }
            Err(e) => {
                self.connections
                    .write()
                    .insert(cfg.id.clone(), MachineConnectionState::Attention { reason: e.message.clone() });
                Err(e)
            }
        }
    }

    async fn connect_via_iroh(
        &self,
        cfg: &PairedMachineConfig,
        sink: Option<HubNotificationSink>,
    ) -> MobileResult<HubClient> {
        let raw_addr = cfg
            .iroh_addr
            .as_ref()
            .ok_or_else(|| MobileError::unavailable("remote does not have a direct VM iroh address"))?;
        let addr: iroh::EndpointAddr = serde_json::from_value(raw_addr.clone())
            .map_err(|e| MobileError::invalid(format!("invalid VM iroh EndpointAddr: {e}")))?;
        let endpoint = self.iroh_endpoint().await?;
        HubClient::connect_iroh(endpoint, addr, "OpenIDEA Mobile", sink).await
    }

    pub async fn list_dir(&self, machine_id: &str, path: &str) -> MobileResult<Vec<DirEntry>> {
        if self.is_demo_mode() || machine_id.starts_with("demo-") {
            return Ok(self.demo.list_dir(machine_id, path));
        }
        let client = self
            .clients
            .read()
            .get(machine_id)
            .cloned()
            .ok_or_else(|| MobileError::unavailable("machine is offline"))?;
        client.list_dir(path).await
    }

    pub async fn invoke_project(
        &self,
        machine_id: &str,
        project_path: &str,
        cmd: &str,
        args: Value,
    ) -> MobileResult<Value> {
        let client = self
            .clients
            .read()
            .get(machine_id)
            .cloned()
            .ok_or_else(|| MobileError::unavailable("machine is offline"))?;
        client.invoke_project(project_path, cmd, args).await
    }

    pub fn remove_machine(&self, machine_id: &str) -> MobileResult<bool> {
        let mut list = self.machines.write();
        let before = list.len();
        list.retain(|m| m.id != machine_id);
        let removed = list.len() != before;
        if removed {
            save_machines(&self.data_dir, &list)?;
            if let Some(client) = self.clients.write().remove(machine_id) {
                client.close();
            }
            self.connections.write().remove(machine_id);
            self.snapshots.write().remove(machine_id);
        }
        Ok(removed)
    }

    pub fn toggle_pin(&self, task_id: &str) -> bool {
        let mut pinned = self.pinned_tasks.write();
        if pinned.contains(task_id) {
            pinned.remove(task_id);
            false
        } else {
            pinned.insert(task_id.to_owned());
            true
        }
    }

    pub fn mark_read(&self, task_id: &str) {
        self.read_tasks.write().insert(task_id.to_owned());
    }

    pub async fn open_project(&self, machine_id: &str, path: &str) -> MobileResult<ProjectTabSnapshot> {
        if self.is_demo_mode() || machine_id.starts_with("demo-") {
            return self
                .demo
                .open_project(machine_id, path)
                .ok_or_else(|| MobileError::not_found(format!("demo machine {machine_id} not found")));
        }
        let client = self
            .clients
            .read()
            .get(machine_id)
            .cloned()
            .ok_or_else(|| MobileError::unavailable("machine is offline"))?;
        let proj = client.open_project(path).await?;
        if let Ok(snap) = client.snapshot().await {
            self.snapshots.write().insert(machine_id.to_owned(), snap);
        }
        Ok(proj)
    }

    /// Returns the complete UI state (machines, projects trees, urgency-sorted Inbox, discovered hosts).
    pub fn state_snapshot(&self) -> CompanionStateSnapshot {
        let mut machine_views = Vec::new();
        let mut raw_inbox: Vec<(String, String, InboxItem)> = Vec::new();

        if self.is_demo_mode() {
            for (id, snap) in self.demo.all_snapshots() {
                let label = snap.info.hostname.clone();
                let latency_ms = if id.contains("macbook") { 4 } else { 12 };
                for item in &snap.inbox {
                    raw_inbox.push((id.clone(), label.clone(), item.clone()));
                }
                machine_views.push(MachineView {
                    config: PairedMachineConfig {
                        id: id.clone(),
                        label: label.clone(),
                        host: if id.contains("macbook") { "mbp.local".into() } else { "100.84.12.9".into() },
                        ssh_port: 22,
                        user: "dev".into(),
                        host_fingerprint: "SHA256:9kF4vL8rDemoFingerprint".into(),
                        remote_device_id: Some("mob-demo".into()),
                        server_command: None,
                        iroh_addr: None,
                        transport: Some("directSsh".into()),
                        known_projects: Vec::new(),
                    },
                    connection: MachineConnectionState::Connected { latency_ms },
                    snapshot: Some(snap),
                    demo: true,
                });
            }
        } else {
            let conns = self.connections.read();
            let snaps = self.snapshots.read();
            for cfg in self.machines.read().iter() {
                let snap = snaps.get(&cfg.id).cloned();
                if let Some(s) = &snap {
                    for item in &s.inbox {
                        raw_inbox.push((cfg.id.clone(), cfg.label.clone(), item.clone()));
                    }
                }
                machine_views.push(MachineView {
                    config: cfg.clone(),
                    connection: conns.get(&cfg.id).cloned().unwrap_or(MachineConnectionState::Offline),
                    snapshot: snap,
                    demo: false,
                });
            }
        }

        let pinned = self.pinned_tasks.read();
        let read = self.read_tasks.read();
        let mut inbox: Vec<MobileInboxItem> = raw_inbox
            .into_iter()
            .map(|(machine_id, machine_label, item)| {
                let is_pinned = pinned.contains(&item.task_id);
                let is_unread = item.urgency == InboxUrgency::Ready && !read.contains(&item.task_id);
                MobileInboxItem { machine_id, machine_label, item, pinned: is_pinned, unread: is_unread }
            })
            .collect();
        inbox.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| a.item.urgency.cmp(&b.item.urgency))
                .then_with(|| b.item.updated_ms.total_cmp(&a.item.updated_ms))
        });

        let discovered_hosts =
            if self.is_demo_mode() { self.demo.discovered_hosts() } else { self.discovered.read().clone() };

        CompanionStateSnapshot {
            device_public_key: self.identity.public_key_openssh().to_owned(),
            device_fingerprint: self.identity.fingerprint().to_owned(),
            demo_mode: self.is_demo_mode(),
            machines: machine_views,
            inbox,
            discovered_hosts,
        }
    }

    /// Searches across every machine's projects, Agent tasks, Terminal tabs, and Editor tabs.
    pub fn search_everywhere(&self, query: &str) -> Vec<SearchHit> {
        let q = query.trim().to_ascii_lowercase();
        let state = self.state_snapshot();
        let mut hits = Vec::new();
        for m in state.machines {
            let Some(snap) = m.snapshot else { continue };
            for proj in snap.projects {
                let matches = |haystack: &str| q.is_empty() || haystack.to_ascii_lowercase().contains(&q);
                if matches(&proj.name) || matches(&proj.path) {
                    hits.push(SearchHit {
                        kind: "project".into(),
                        machine_id: m.config.id.clone(),
                        machine_label: m.config.label.clone(),
                        project_path: proj.path.clone(),
                        project_name: proj.name.clone(),
                        title: proj.name.clone(),
                        subtitle: proj.branch.clone().unwrap_or_else(|| proj.path.clone()),
                        target_id: proj.path.clone(),
                    });
                }
                for a in proj.agents {
                    if matches(&a.title) || matches(&a.provider) || matches(&proj.name) {
                        hits.push(SearchHit {
                            kind: "agent".into(),
                            machine_id: m.config.id.clone(),
                            machine_label: m.config.label.clone(),
                            project_path: proj.path.clone(),
                            project_name: proj.name.clone(),
                            title: a.title,
                            subtitle: format!("Agent · {} · {}", a.provider, m.config.label),
                            target_id: a.id,
                        });
                    }
                }
                for t in proj.terminals {
                    if matches(&t.title) || matches(&t.cwd) || matches(&proj.name) {
                        hits.push(SearchHit {
                            kind: "terminal".into(),
                            machine_id: m.config.id.clone(),
                            machine_label: m.config.label.clone(),
                            project_path: proj.path.clone(),
                            project_name: proj.name.clone(),
                            title: t.title,
                            subtitle: format!("Terminal · {}", m.config.label),
                            target_id: t.id.to_string(),
                        });
                    }
                }
                for e in proj.editors {
                    let name = Path::new(&e.path)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| e.path.clone());
                    if matches(&name) || matches(&e.path) {
                        hits.push(SearchHit {
                            kind: "editor".into(),
                            machine_id: m.config.id.clone(),
                            machine_label: m.config.label.clone(),
                            project_path: proj.path.clone(),
                            project_name: proj.name.clone(),
                            title: name,
                            subtitle: format!("Editor · {} · {}", proj.name, m.config.label),
                            target_id: e.path,
                        });
                    }
                }
            }
        }
        hits
    }

    pub fn sort_inbox_items(items: &mut [InboxItem]) {
        sort_inbox(items);
    }
}

fn machines_file(data_dir: &Path) -> PathBuf {
    data_dir.join("paired-machines.json")
}

fn load_machines(data_dir: &Path) -> Vec<PairedMachineConfig> {
    std::fs::read(machines_file(data_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_machines(data_dir: &Path, machines: &[PairedMachineConfig]) -> MobileResult<()> {
    let bytes = serde_json::to_vec_pretty(machines).map_err(|e| MobileError::internal(e.to_string()))?;
    std::fs::write(machines_file(data_dir), bytes)
        .map_err(|e| MobileError::io(format!("cannot save paired machines: {e}")))
}

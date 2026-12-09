//! Phones paired with this desktop over iroh (`ide_pair`).
//!
//! A connected phone is a remote development client of this desktop's backend: its
//! windows (`mobile-<device>-…`) open projects on the shared [`ide_host::Host`], their
//! events go back over the phone's connection, and it can name no other window
//! (`rpc::serve_scoped`). Agent tasks, database connections and repositories are the
//! desktop's own, so the phone sees what the desktop has. When the phone disconnects its
//! projects close.
//!
//! The listener starts when the user pairs a phone, and at start-up once one is paired.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink};
use ide_host::catalogue::TrustClass;
use ide_host::rpc::{self, Dispatcher};
use ide_jsonrpc::Peer;
use ide_language::LanguageInfo;
use ide_pair::{DeviceStore, Listener, Session, SessionHandler, scope_for, scope_of};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

/// How long a pairing code stays valid.
const TICKET_TTL: Duration = Duration::from_secs(300);
/// The desktop's recent projects, which the phone lists as its own.
const PROJECTS_COMMAND: &str = "recent_projects";
/// Phone-invoked RPC to auto-provision Desktop's configured SSH remotes with the phone's public key.
const PROVISION_REMOTES_COMMAND: &str = "mobile_provision_remotes";
/// Commands after which a phone's project is recorded in the recent projects.
const RECORDED_COMMANDS: [&str; 1] = ["open_project"];

pub struct Mobile {
    key_file: PathBuf,
    devices_file: PathBuf,
    /// The connection of each connected device, by scope.
    peers: Mutex<HashMap<String, Arc<OnceLock<Peer>>>>,
    /// Configured SSH remote IDs checked in Pair Mobile Device… (`None` = all selected).
    selected_remotes: Mutex<Option<HashSet<String>>>,
    listener: tokio::sync::OnceCell<Listener>,
}

impl Mobile {
    pub fn new(config_dir: &std::path::Path, data_dir: &std::path::Path) -> Self {
        Self {
            key_file: data_dir.join("mobile").join("endpoint.key"),
            devices_file: config_dir.join("mobile-devices.json"),
            peers: Mutex::default(),
            selected_remotes: Mutex::new(None),
            listener: tokio::sync::OnceCell::new(),
        }
    }

    /// The event sink of a phone's window (its device's connection); `None` for a desktop window.
    pub fn sink(&self, window: &str) -> Option<SharedSink> {
        let scope = scope_of(window)?;
        let peer = self.peers.lock().entry(scope.to_owned()).or_default().clone();
        Some(rpc::event_sink(peer, Some(window.to_owned())))
    }

    /// Whether a phone has been paired, so the listener should run from start-up.
    pub fn has_devices(&self) -> bool {
        !DeviceStore::load(&self.devices_file).is_empty()
    }

    async fn listener(&self, app: &AppHandle) -> IdeResult<&Listener> {
        self.listener
            .get_or_try_init(|| async {
                let endpoint =
                    ide_pair::bind_desktop(&self.key_file).await.map_err(|e| IdeError::internal(e.to_string()))?;
                let store = DeviceStore::load(&self.devices_file);
                let serving = app.clone();
                let handler: SessionHandler = Arc::new(move |session| Box::pin(serve(serving.clone(), session)));
                let notifying = app.clone();
                let on_change = Arc::new(move || {
                    notifying.state::<AppState>().sink.emit(IdeEvent::MobileDevicesChanged);
                });
                tracing::info!(id = %endpoint.id(), "accepting paired phones");
                Ok(Listener::start(endpoint, store, desktop_name(), handler, on_change))
            })
            .await
    }
}

/// Starts accepting paired phones in the background, when there are any.
pub fn start_if_paired(app: &AppHandle) {
    if !app.state::<AppState>().mobile.has_devices() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = app.state::<AppState>().mobile.listener(&app).await {
            tracing::warn!("cannot accept paired phones: {}", e.message);
        }
    });
}

fn desktop_name() -> String {
    whoami::devicename().ok().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "OpenIDEA".into())
}

/// Serves one connected phone until it disconnects, then closes its projects.
async fn serve(app: AppHandle, session: Session) {
    let state = app.state::<AppState>();
    let scope = scope_for(&session.device.id);
    let peer = Arc::new(OnceLock::new());
    state.mobile.peers.lock().insert(scope.clone(), peer.clone());
    let mut dispatcher = Dispatcher::standard();
    dispatcher.add("languages", TrustClass::Always, |c| async move {
        Ok(c.host.languages.all().iter().map(LanguageInfo::from).collect::<Vec<_>>())
    });
    let listing = app.clone();
    dispatcher.add(PROJECTS_COMMAND, TrustClass::Always, move |_| {
        let app = listing.clone();
        async move {
            let projects = tokio::task::spawn_blocking(move || app.state::<AppState>().recent.list_live())
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?;
            Ok(projects)
        }
    });
    let provisioning = app.clone();
    let device_label = session.device.name.clone();
    dispatcher.add(PROVISION_REMOTES_COMMAND, TrustClass::OutsideRestricted, move |ctx| {
        let app = provisioning.clone();
        let fallback_name = device_label.clone();
        async move {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ProvisionArgs {
                ssh_public_key: String,
                #[serde(default)]
                iroh_endpoint_id: Option<String>,
                #[serde(default)]
                device_name: Option<String>,
            }
            let args: ProvisionArgs = serde_json::from_value(ctx.args)
                .map_err(|e| IdeError::invalid(format!("invalid provision args: {e}")))?;
            let dev_name = args.device_name.filter(|s| !s.trim().is_empty()).unwrap_or(fallback_name);
            let catalog =
                provision_selected_remotes(&app, &args.ssh_public_key, args.iroh_endpoint_id.as_deref(), &dev_name)
                    .await?;
            serde_json::to_value(catalog).map_err(|e| IdeError::internal(e.to_string()))
        }
    });
    // Projects a phone opens are recent projects of this desktop too, as the desktop's own windows record them.
    for command in RECORDED_COMMANDS {
        let recording = app.clone();
        dispatcher.after(command, move |host, window| {
            if let Ok(project) = host.project(window)
                && !project.light
                && let Err(e) = recording.state::<AppState>().record_project(&project)
            {
                tracing::warn!("cannot record {}: {}", project.root.display(), e.message);
            }
        });
    }
    tracing::info!(device = %session.device.name, "phone connected");
    rpc::serve_scoped(state.host.clone(), dispatcher, peer.clone(), session.recv, session.send, Some(scope.clone()))
        .await;
    tracing::info!(device = %session.device.name, "phone disconnected");
    {
        let mut peers = state.mobile.peers.lock();
        if peers.get(&scope).is_some_and(|p| Arc::ptr_eq(p, &peer)) {
            peers.remove(&scope);
        }
    }
    for window in state.host.windows() {
        if window.starts_with(&scope) {
            state.host.close_project_detached(&window);
        }
    }
}

/// A pairing code to show as a QR code.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairing {
    /// What the QR code holds (`openidea-pair:…`).
    pub ticket: String,
    /// The QR code as an SVG document.
    pub qr_svg: String,
    pub expires_in_secs: u32,
    /// This desktop's name, as the phone shows it.
    pub desktop: String,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    /// Milliseconds since the Unix epoch.
    pub paired_at_ms: f64,
    pub online: bool,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionableRemote {
    pub id: String,
    pub label: String,
    pub host: String,
    pub ssh_port: u16,
    pub user: String,
    pub project_count: u32,
    pub selected: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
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
    pub iroh_addr: Option<serde_json::Value>,
    pub transport: String,
    pub projects: Vec<ProvisionedProject>,
    pub provisioned_key: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionedRemoteCatalog {
    pub desktop_name: String,
    pub remotes: Vec<ProvisionedRemote>,
}

fn resolve_ssh_endpoint(cfg: &ide_core::remote_settings::SshConfiguration) -> (String, u16, String) {
    let mut host = cfg.host.trim().to_owned();
    let mut port = cfg.port.unwrap_or(22);
    let mut user = cfg.user.trim().to_owned();
    if let Some(home) = dirs::home_dir()
        && let Ok(text) = std::fs::read_to_string(home.join(".ssh").join("config"))
    {
        for entry in ide_host::mobile_hub::parse_ssh_config_hosts(&text) {
            if entry.alias == host {
                host = entry.host;
                if cfg.port.is_none() {
                    port = entry.port;
                }
                if user.is_empty()
                    && let Some(u) = entry.user
                {
                    user = u;
                }
                break;
            }
        }
    }
    if user.is_empty() {
        user = whoami::username().unwrap_or_else(|_| "root".into());
    }
    (host, port, user)
}

fn projects_for_remote(app: &AppHandle, cfg_id: &str, host: &str) -> Vec<ProvisionedProject> {
    let prefix_id = format!("ssh://{cfg_id}/");
    let prefix_host = format!("ssh://{host}/");
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(menu_state) = app.try_state::<crate::menu::MenuState>() {
        for r in menu_state.remote_recent.lock().iter() {
            let path = r
                .location
                .strip_prefix(&prefix_id)
                .or_else(|| r.location.strip_prefix(&prefix_host))
                .map(|p| format!("/{}", p.trim_start_matches('/')));
            if let Some(path) = path
                && seen.insert(path.clone())
            {
                out.push(ProvisionedProject { path, name: r.name.clone(), opened_at_ms: r.opened_at_ms });
            }
        }
    }
    out
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

async fn provision_selected_remotes(
    app: &AppHandle,
    ssh_public_key: &str,
    iroh_endpoint_id: Option<&str>,
    device_name: &str,
) -> IdeResult<ProvisionedRemoteCatalog> {
    let (key_type, key_blob, _) = ide_host::mobile_pair::validate_ssh_public_key(ssh_public_key)?;
    let sanitized_key = format!("{key_type} {key_blob}");
    let clean_device: String =
        device_name.chars().filter(|c| !c.is_control() && *c != '\n' && *c != '\r').take(64).collect();
    let device = if clean_device.trim().is_empty() { "OpenIDEA Mobile" } else { clean_device.trim() };

    let state = app.state::<AppState>();
    let selected = state.mobile.selected_remotes.lock().clone();
    let configs: Vec<_> = state
        .host
        .ssh
        .configs()
        .into_iter()
        .filter(|c| !c.host.trim().is_empty())
        .filter(|c| selected.as_ref().is_none_or(|set| set.contains(&c.id)))
        .collect();

    let mut remotes = Vec::with_capacity(configs.len());
    for cfg in configs {
        let (host, ssh_port, user) = resolve_ssh_endpoint(&cfg);
        let label = if cfg.name.trim().is_empty() { host.clone() } else { cfg.name.trim().to_owned() };
        let mut projects = projects_for_remote(app, &cfg.id, &host);

        let mut host_fingerprint = String::new();
        let mut iroh_addr = None;
        let mut provisioned_key = false;
        let mut error = None;

        match state.host.ssh.session(&cfg.id).await {
            Ok(session) => {
                let marker = format!("# openidea-mobile: {device}");
                let auth_line = format!("{sanitized_key} openidea-mobile:{device}");
                let cmd = format!(
                    "set -e; mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\"; \
                     AK=\"$HOME/.ssh/authorized_keys\"; touch \"$AK\" && chmod 600 \"$AK\"; \
                     if ! grep -Fq {blob} \"$AK\" 2>/dev/null; then printf '%s\\n%s\\n' {marker} {line} >> \"$AK\"; fi; \
                     FP=$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{{print $2}}'); \
                     printf 'FP=%s\\n' \"$FP\"; \
                     if [ -f \"$HOME/.openidea/config/recent.json\" ]; then printf 'RECENT='; tr -d '\\n' < \"$HOME/.openidea/config/recent.json\"; printf '\\n'; fi",
                    blob = shell_quote(&key_blob),
                    marker = shell_quote(&marker),
                    line = shell_quote(&auth_line),
                );
                match session.exec(&cmd, None).await {
                    Ok(out) if out.code == Some(0) => {
                        provisioned_key = true;
                        let stdout = String::from_utf8_lossy(&out.stdout);
                        for line in stdout.lines() {
                            if let Some(fp) = line.strip_prefix("FP=")
                                && !fp.trim().is_empty()
                            {
                                host_fingerprint = fp.trim().to_owned();
                            } else if let Some(recent_json) = line.strip_prefix("RECENT=")
                                && let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(recent_json)
                            {
                                for item in items {
                                    if let Some(path) = item.get("path").and_then(|v| v.as_str())
                                        && !projects.iter().any(|p| p.path == path)
                                    {
                                        let name = item
                                            .get("name")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(path))
                                            .to_owned();
                                        let opened_at_ms =
                                            item.get("openedAtMs").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                        projects.push(ProvisionedProject { path: path.to_owned(), name, opened_at_ms });
                                    }
                                }
                            }
                        }
                    }
                    Ok(out) => {
                        error = Some(format!(
                            "key install exited {:?}: {}",
                            out.code,
                            String::from_utf8_lossy(&out.stderr).trim()
                        ));
                    }
                    Err(e) => error = Some(e.message),
                }

                // Optionally authorize the phone's iroh Endpoint ID on the remote VM for NAT/firewall fallback.
                if let Some(ep_id) = iroh_endpoint_id.map(str::trim).filter(|s| !s.is_empty()) {
                    let iroh_cmd = format!(
                        "BIN=$(command -v openidea-server 2>/dev/null || echo \"$HOME/.openidea/bin/openidea-server\"); \
                         if [ -x \"$BIN\" ]; then \"$BIN\" --trust-mobile-iroh {ep} --device {dev} 2>/dev/null || true; fi",
                        ep = shell_quote(ep_id),
                        dev = shell_quote(device),
                    );
                    if let Ok(out) = session.exec(&iroh_cmd, None).await
                        && out.code == Some(0)
                        && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout)
                    {
                        iroh_addr = v.get("hub").and_then(|h| h.get("addr")).cloned();
                    }
                }
            }
            Err(e) => {
                error = Some(e.message);
            }
        }

        let transport = if iroh_addr.is_some() && !provisioned_key { "directIroh".into() } else { "directSsh".into() };
        remotes.push(ProvisionedRemote {
            id: cfg.id,
            label,
            host,
            ssh_port,
            user,
            host_fingerprint,
            iroh_addr,
            transport,
            projects,
            provisioned_key,
            error,
        });
    }

    Ok(ProvisionedRemoteCatalog { desktop_name: desktop_name(), remotes })
}

/// Lists Desktop's configured SSH remotes available for 1-scan mobile auto-provisioning.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_provisionable_remotes(
    app: AppHandle,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ProvisionableRemote>> {
    let selected = state.mobile.selected_remotes.lock().clone();
    let mut out = Vec::new();
    for cfg in state.host.ssh.configs() {
        if cfg.host.trim().is_empty() {
            continue;
        }
        let (host, ssh_port, user) = resolve_ssh_endpoint(&cfg);
        let label = if cfg.name.trim().is_empty() { host.clone() } else { cfg.name.trim().to_owned() };
        let project_count = projects_for_remote(&app, &cfg.id, &host).len() as u32;
        let is_selected = selected.as_ref().is_none_or(|set| set.contains(&cfg.id));
        out.push(ProvisionableRemote { id: cfg.id, label, host, ssh_port, user, project_count, selected: is_selected });
    }
    Ok(out)
}

/// Saves which SSH remotes should be auto-provisioned when a phone scans Desktop's pairing QR.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_set_provision_remotes(state: State<'_, AppState>, ids: Vec<String>) -> IdeResult<()> {
    *state.mobile.selected_remotes.lock() = Some(ids.into_iter().collect());
    Ok(())
}

/// Starts accepting phones and gives the pairing code: the current one while it works, else a new one.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_pair(app: AppHandle, state: State<'_, AppState>) -> IdeResult<MobilePairing> {
    let listener = state.mobile.listener(&app).await?;
    let (ticket, left) = listener.ticket(TICKET_TTL).await;
    let text = ticket.encode();
    let qr = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L)
        .map_err(|e| IdeError::internal(e.to_string()))?;
    let qr_svg = qr.render::<qrcode::render::svg::Color>().quiet_zone(true).min_dimensions(240, 240).build();
    Ok(MobilePairing { ticket: text, qr_svg, expires_in_secs: left.as_secs() as u32, desktop: ticket.desktop })
}

/// Stops the current pairing code from pairing anything.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_cancel_pairing(state: State<'_, AppState>) -> IdeResult<()> {
    if let Some(listener) = state.mobile.listener.get() {
        listener.cancel_pairing();
    }
    Ok(())
}

/// The paired phones, each with whether it is connected now.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_devices(state: State<'_, AppState>) -> IdeResult<Vec<MobileDevice>> {
    let devices = match state.mobile.listener.get() {
        Some(listener) => listener.devices(),
        None => DeviceStore::load(&state.mobile.devices_file).list().into_iter().map(|d| (d, false)).collect(),
    };
    Ok(devices
        .into_iter()
        .map(|(d, online)| MobileDevice { id: d.id, name: d.name, paired_at_ms: d.paired_at as f64 * 1000.0, online })
        .collect())
}

/// Forgets a paired phone and drops its connection; it has to pair again.
#[desktop_command(trust = outside_restricted)]
#[tauri::command]
#[specta::specta]
pub async fn mobile_device_remove(app: AppHandle, state: State<'_, AppState>, id: String) -> IdeResult<()> {
    let removed = match state.mobile.listener.get() {
        Some(listener) => listener.remove(&id)?,
        None => DeviceStore::load(&state.mobile.devices_file).remove(&id)?,
    };
    if removed && state.mobile.listener.get().is_none() {
        app.state::<AppState>().sink.emit(IdeEvent::MobileDevicesChanged);
    }
    Ok(())
}

ide_command::desktop_domain!(
    mobile_cancel_pairing,
    mobile_device_remove,
    mobile_devices,
    mobile_pair,
    mobile_provisionable_remotes,
    mobile_set_provision_remotes
);

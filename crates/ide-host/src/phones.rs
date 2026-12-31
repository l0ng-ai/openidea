//! Paired peers (remote desktops and phones) connecting to this host's daemon directly over iroh.
//!
//! * Desktop peers (`PeerRole::Desktop`) connect via a multiplexed QUIC connection (`ide_pair`)
//!   with full desktop remote-development access (`ClientKind::Pending` -> `initialize`).
//! * Mobile peers (`PeerRole::Mobile`) connect scoped to their own windows (`ClientKind::Phone`).
//! * When running in `--serve` mode, the iroh listener starts immediately
//!   at boot with zero projects opened and keeps the daemon alive while idle.

use crate::Host;
use crate::clients::{ClientKind, Clients};
use crate::rpc::{self, Dispatcher, RemoteIdlePolicy};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_pair::{Device, DeviceStore, Listener, PeerRole, Session, SessionHandler, scope_for};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

/// Accept peers on the loopback interface only, without relays: for tests on one machine.
const LOOPBACK_ENV: &str = "OPENIDEA_PAIR_LOOPBACK";

/// The host as a peer saves it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneHost {
    /// The host's name, as the client shows it.
    pub name: String,
    /// The host's `iroh::EndpointAddr`.
    pub addr: serde_json::Value,
    pub pairing_id: String,
}

/// Active one-time pairing ticket issued by this host daemon (`openidea-server pair`).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPairingTicket {
    pub request_id: u64,
    pub ticket: String,
    pub host: String,
    pub endpoint_id: String,
    pub expires_in_secs: u64,
}

/// Paired desktop or phone known to this host daemon (`openidea-server devices list`).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeerInfo {
    pub id: String,
    pub name: String,
    pub role: PeerRole,
    pub paired_at: u64,
    pub online: bool,
}

pub struct HostPhones {
    /// The user's settings (`settings.toml`), read for the pairing relays.
    config_dir: PathBuf,
    key_file: PathBuf,
    devices_file: PathBuf,
    always_serve: AtomicBool,
    listener: tokio::sync::OnceCell<Listener>,
    serving: OnceLock<Serving>,
}

/// What a peer's connection is served with.
#[derive(Clone)]
struct Serving {
    host: Weak<Host>,
    dispatcher: Dispatcher,
    clients: Arc<Clients>,
    shutdown: CancellationToken,
    idle_policy: RemoteIdlePolicy,
}

impl HostPhones {
    pub fn new(config_dir: &Path, data_dir: &Path) -> Arc<Self> {
        Arc::new(Self {
            config_dir: config_dir.to_path_buf(),
            key_file: data_dir.join("mobile").join("endpoint.key"),
            devices_file: config_dir.join("mobile-devices.json"),
            always_serve: AtomicBool::new(false),
            listener: tokio::sync::OnceCell::new(),
            serving: OnceLock::new(),
        })
    }

    /// Enables foreground mode (`openidea-server --serve`):
    /// binds the iroh listener immediately on startup and keeps the daemon alive even with
    /// zero open projects or zero paired devices yet.
    pub fn enable_serve_mode(&self) {
        self.always_serve.store(true, Ordering::Relaxed);
    }

    /// Serves peers with `dispatcher` from now on, and starts accepting them immediately
    /// when `--serve` is active or when any device is already paired.
    pub fn serve(
        self: &Arc<Self>,
        host: &Arc<Host>,
        dispatcher: Dispatcher,
        clients: Arc<Clients>,
        shutdown: CancellationToken,
        idle_policy: RemoteIdlePolicy,
    ) {
        let phones = self.clone();
        clients.set_keep_alive(Arc::new(move || phones.keep_alive()));
        let _ = self.serving.set(Serving { host: Arc::downgrade(host), dispatcher, clients, shutdown, idle_policy });
        if self.keep_alive() {
            let phones = self.clone();
            tokio::spawn(async move {
                if let Err(e) = phones.listener().await {
                    tracing::warn!("cannot accept iroh P2P peers: {}", e.message);
                }
            });
        }
    }

    pub fn keep_alive(&self) -> bool {
        self.always_serve.load(Ordering::Relaxed) || self.has_devices()
    }

    pub fn has_devices(&self) -> bool {
        match self.listener.get() {
            Some(listener) => listener.has_devices(),
            None => !DeviceStore::load(&self.devices_file).is_empty(),
        }
    }

    pub async fn listener(&self) -> IdeResult<&Listener> {
        let serving = self.serving.get().cloned().ok_or_else(|| IdeError::unavailable("peers are not served here"))?;
        self.listener
            .get_or_try_init(|| async {
                // HTTPS to iroh's relays needs a process-wide crypto provider.
                let _ = rustls::crypto::ring::default_provider().install_default();
                let settings = ide_workspace::SettingsStore::load(&self.config_dir, None).effective().mobile;
                let relays = ide_pair::RelaySettings::parse(&settings.relay_urls, settings.use_only_custom_relays)
                    .map_err(|e| IdeError::unavailable(e.to_string()))?;
                let endpoint = if std::env::var_os(LOOPBACK_ENV).is_some() {
                    ide_pair::bind_desktop_loopback(&self.key_file).await
                } else {
                    ide_pair::bind_desktop_with_settings(&self.key_file, &relays).await
                }
                .map_err(|e| IdeError::unavailable(e.to_string()))?;
                let store = DeviceStore::load(&self.devices_file);
                let handler: SessionHandler = Arc::new(move |session| Box::pin(serve(serving.clone(), session)));
                tracing::info!(id = %endpoint.id(), "accepting iroh P2P peers");
                Ok(Listener::start(endpoint, store, host_name(), handler, Arc::new(|| {}))
                    .with_custom_only(relays.custom_only()))
            })
            .await
    }

    /// Issues a one-time `openidea-pair:…` ticket for pairing a desktop or mobile client directly.
    pub async fn start_pairing(&self, ttl: Duration) -> IdeResult<HostPairingTicket> {
        let listener = self.listener().await?;
        listener.ensure_relay_online().await.map_err(|e| IdeError::unavailable(e.to_string()))?;
        let (ticket, left, request_id) = listener.tracked_ticket(ttl).await;
        Ok(HostPairingTicket {
            request_id,
            ticket: ticket.encode(),
            host: ticket.desktop,
            endpoint_id: listener.endpoint().id().to_string(),
            expires_in_secs: left.as_secs(),
        })
    }

    pub fn paired_device(&self, request_id: u64) -> Option<ide_pair::Device> {
        self.listener.get()?.paired_device(request_id)
    }

    /// Cancels any active pairing ticket.
    pub fn cancel_pairing(&self) {
        if let Some(listener) = self.listener.get() {
            listener.cancel_pairing();
        }
    }

    /// Lists all paired desktops and phones, with whether each is currently connected.
    pub fn devices(&self) -> Vec<PairedPeerInfo> {
        match self.listener.get() {
            Some(listener) => listener
                .devices()
                .into_iter()
                .map(|(d, online)| PairedPeerInfo {
                    id: d.id,
                    name: d.name,
                    role: d.role,
                    paired_at: d.paired_at,
                    online,
                })
                .collect(),
            None => DeviceStore::load(&self.devices_file)
                .list()
                .into_iter()
                .map(|d| PairedPeerInfo { id: d.id, name: d.name, role: d.role, paired_at: d.paired_at, online: false })
                .collect(),
        }
    }

    /// Lets device `id` (`name`) connect here, giving the address it connects to.
    pub async fn allow(&self, id: &str, name: &str) -> IdeResult<PhoneHost> {
        if id.is_empty() || id.len() > 128 {
            return Err(IdeError::invalid("invalid device id"));
        }
        let listener = self.listener().await?;
        listener.ensure_relay_online().await.map_err(|e| IdeError::unavailable(e.to_string()))?;
        let device = Device::new(id.to_owned(), name.to_owned(), PeerRole::Mobile);
        let pairing_id = device.pairing_id.clone();
        listener.allow(device)?;
        let addr = serde_json::to_value(listener.addr().await).map_err(|e| IdeError::internal(e.to_string()))?;
        tracing::info!(device = name, "a paired phone may connect directly");
        Ok(PhoneHost { name: host_name(), addr, pairing_id })
    }

    /// Stops accepting device `id`, dropping its connection.
    pub fn revoke(&self, id: &str) -> IdeResult<bool> {
        Ok(match self.listener.get() {
            Some(listener) => listener.remove(id)?,
            None => DeviceStore::load(&self.devices_file).remove(id)?,
        })
    }

    /// Closes the iroh P2P listener cleanly during daemon shutdown or upgrade handoff.
    pub async fn close(&self) {
        if let Some(listener) = self.listener.get() {
            listener.close().await;
        }
    }
}

/// Lists directory entries on this host for remote desktop folder browsing over iroh
/// (works even when zero projects are open).
pub fn list_host_dir(raw_path: &str, home: &Path) -> IdeResult<Vec<ide_ssh::RemoteEntry>> {
    let trimmed = raw_path.trim();
    let target = if trimmed.is_empty() || trimmed == "~" {
        home.to_path_buf()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        home.join(rest)
    } else if cfg!(windows) {
        if trimmed == "/" {
            return Ok(drives());
        }
        PathBuf::from(ide_ssh::windows::native_path(trimmed).unwrap_or_else(|| trimmed.to_owned()))
    } else {
        PathBuf::from(trimmed)
    };
    let read_dir = std::fs::read_dir(&target)
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot list {}: {e}", target.display())))?;
    let mut entries = Vec::new();
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        let path = item.path();
        let sym_meta = std::fs::symlink_metadata(&path).ok();
        let is_symlink = sym_meta.as_ref().is_some_and(|m| m.file_type().is_symlink());
        let meta = std::fs::metadata(&path).ok().or(sym_meta);
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let size = meta.as_ref().map_or(0, |m| m.len());
        let mtime = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| u32::try_from(d.as_secs()).ok());
        entries.push(ide_ssh::RemoteEntry {
            name,
            path: listed_path(&path),
            is_dir,
            is_symlink,
            size,
            mtime,
            permissions: String::new(),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

/// `path` for the client's folder list, which goes up by `/`: on Windows `/C:/Users`, as over SFTP.
fn listed_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows)
        && let Some(path) = ide_ssh::windows::drive_path(&text)
    {
        return path;
    }
    text.into_owned()
}

/// What `/` lists on Windows.
fn drives() -> Vec<ide_ssh::RemoteEntry> {
    ('A'..='Z')
        .filter(|drive| Path::new(&format!("{drive}:/")).is_dir())
        .map(|drive| ide_ssh::RemoteEntry {
            name: format!("{drive}:"),
            path: format!("/{drive}:"),
            is_dir: true,
            is_symlink: false,
            size: 0,
            mtime: None,
            permissions: String::new(),
        })
        .collect()
}

/// Renders a compact UTF-8 half-block QR code suitable for terminal output (`openidea-server pair`).
pub fn render_terminal_qr(text: &str) -> Option<String> {
    let qr = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L).ok()?;
    let width = qr.width();
    let colors = qr.to_colors();
    let dark = |x: isize, y: isize| -> bool {
        if x < 0 || y < 0 || x >= width as isize || y >= width as isize {
            false
        } else {
            colors[y as usize * width + x as usize] == qrcode::Color::Dark
        }
    };
    let mut out = String::new();
    let mut y = -1isize;
    while y <= width as isize {
        for x in -1..=(width as isize) {
            let top = dark(x, y);
            let bot = dark(x, y + 1);
            out.push(match (top, bot) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out.push('\n');
        y += 2;
    }
    Some(out)
}

/// Serves one peer stream until it disconnects: Desktop peers run as full desktop clients
/// (`ClientKind::Pending` -> `initialize`), while Mobile peers stay scoped to their own windows.
async fn serve(serving: Serving, session: Session) {
    let Some(host) = serving.host.upgrade() else { return };
    let role = session.device.role;
    let kind = match role {
        PeerRole::Desktop => ClientKind::Pending,
        PeerRole::Mobile => ClientKind::Phone(scope_for(&session.device.id)),
    };
    tracing::info!(device = %session.device.name, ?role, "iroh peer stream connected");
    let (peer, generation) = rpc::connect_persistent(
        host.clone(),
        serving.dispatcher,
        serving.clients.clone(),
        serving.shutdown,
        serving.idle_policy,
        kind,
        session.recv,
        session.send,
    );
    crate::daemon::watch_client(host, serving.clients, peer, generation).await;
    tracing::info!(device = %session.device.name, ?role, "iroh peer stream disconnected");
}

fn host_name() -> String {
    #[cfg(unix)]
    let name = rustix::system::uname().nodename().to_string_lossy().into_owned();
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").unwrap_or_default();
    let name = name.split('.').next().unwrap_or_default();
    if name.is_empty() { "OpenIDEA server".into() } else { name.to_owned() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serve_mode_forces_keep_alive_even_with_zero_paired_devices() {
        let tmp = tempfile::tempdir().unwrap();
        let phones = HostPhones::new(&tmp.path().join("cfg"), &tmp.path().join("data"));
        assert!(!phones.keep_alive());
        phones.enable_serve_mode();
        assert!(phones.keep_alive());
    }

    #[test]
    fn list_host_dir_expands_tilde_and_sorts_directories_first() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        std::fs::create_dir(home.join("beta")).unwrap();
        std::fs::create_dir(home.join("Alpha")).unwrap();
        std::fs::write(home.join("notes.txt"), "hi").unwrap();

        let entries = list_host_dir("~", home).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "Alpha");
        assert!(entries[0].is_dir);
        assert_eq!(entries[1].name, "beta");
        assert!(entries[1].is_dir);
        assert_eq!(entries[2].name, "notes.txt");
        assert!(!entries[2].is_dir);
    }

    #[test]
    fn render_terminal_qr_produces_compact_utf8_blocks() {
        let qr = render_terminal_qr("openidea-pair:test-ticket-payload").expect("qr");
        assert!(qr.contains('█') || qr.contains('▀') || qr.contains('▄'));
        assert!(qr.lines().count() >= 10);
    }
}

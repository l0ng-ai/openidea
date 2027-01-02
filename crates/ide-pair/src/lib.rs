//! Pairing phones with a desktop or standalone server over iroh.
//!
//! The desktop runs an iroh [`Endpoint`] under a persistent key, so its endpoint id
//! stays the same across restarts. Pairing shows a [`Ticket`] (a QR code): the
//! endpoint's address plus a one-time code that expires. A phone that connects
//! with a valid code is remembered by its own endpoint id ([`DeviceStore`]) and
//! reconnects later without one. iroh authenticates both ends by their keys and
//! encrypts the connection, through a relay when no direct path exists.
//!
//! A connection opens one bidirectional stream. The phone sends a [`Hello`] line
//! (JSON, newline-terminated), the desktop answers a [`Welcome`] line, and then
//! the stream carries the remote development protocol (`ide_host::rpc`) like an
//! SSH channel to `openidea-server` does. [`Listener`] hands accepted streams to
//! the desktop as [`Session`]s; [`connect`] is the phone's side.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
pub use iroh::Endpoint;
pub use iroh::EndpointAddr;
pub use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::{RelayMode, RelayUrl, SecretKey};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub mod ssh;

pub mod fs;

/// The protocol both ends announce in the QUIC handshake.
pub const ALPN: &[u8] = b"openidea/mobile/1";
/// What a pairing QR code holds before the encoded ticket.
pub const TICKET_PREFIX: &str = "openidea-pair:";
/// Every phone window's label starts with this, then the device's scope.
pub const WINDOW_PREFIX: &str = "mobile-";

/// The prefix of a device's windows: `mobile-<first 12 characters of its id>-`.
pub fn scope_for(device_id: &str) -> String {
    let short: String = device_id.chars().take(12).collect();
    format!("{WINDOW_PREFIX}{short}-")
}

/// The device scope of a phone's window, `None` for the desktop's own windows.
pub fn scope_of(window: &str) -> Option<&str> {
    let rest = window.strip_prefix(WINDOW_PREFIX)?;
    let end = rest.find('-')?;
    Some(&window[..WINDOW_PREFIX.len() + end + 1])
}
const PROTOCOL: u32 = 1;
/// Longest handshake line either side accepts.
const LINE_MAX: usize = 4096;
/// How long a phone has to send its hello after connecting.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a ticket waits for the relay before giving direct addresses only.
#[cfg(not(any(test, feature = "testing")))]
const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);
/// Most test endpoints have no relay (`bind_local`), so this wait would run its full length.
#[cfg(any(test, feature = "testing"))]
const ONLINE_TIMEOUT: Duration = Duration::from_millis(200);

#[derive(Debug, thiserror::Error)]
pub enum PairError {
    #[error("not an OpenIDEA pairing code")]
    Ticket,
    #[error("cannot reach the desktop: {0}")]
    Connect(String),
    #[error("the desktop refused the connection: {0}")]
    Refused(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// What a pairing QR code carries: where the desktop is and a one-time code.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ticket {
    pub v: u32,
    /// The desktop's name, shown on the phone while it connects.
    pub desktop: String,
    pub addr: EndpointAddr,
    pub code: String,
}

impl Ticket {
    pub fn encode(&self) -> String {
        let json = serde_json::to_vec(self).expect("a ticket serializes");
        format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(json))
    }

    pub fn decode(text: &str) -> Result<Self, PairError> {
        let body = text.trim().strip_prefix(TICKET_PREFIX).ok_or(PairError::Ticket)?;
        let json = URL_SAFE_NO_PAD.decode(body).map_err(|_| PairError::Ticket)?;
        let ticket: Self = serde_json::from_slice(&json).map_err(|_| PairError::Ticket)?;
        if ticket.v != PROTOCOL {
            return Err(PairError::Ticket);
        }
        Ok(ticket)
    }
}

/// Role of a paired peer connected over iroh.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PeerRole {
    #[default]
    Mobile,
    Desktop,
}

/// A paired peer (phone or remote desktop), known by its endpoint id.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Seconds since the Unix epoch.
    pub paired_at: u64,
    #[serde(default)]
    pub role: PeerRole,
    /// Rotates on an explicit pairing, not on reconnect. Empty for pre-versioned pairings.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pairing_id: String,
}

impl Device {
    pub fn new(id: String, name: String, role: PeerRole) -> Self {
        let pairing_id = if role == PeerRole::Mobile {
            let mut bytes = [0; 16];
            getrandom::fill(&mut bytes).expect("system randomness");
            URL_SAFE_NO_PAD.encode(bytes)
        } else {
            String::new()
        };
        Self { id, name, role, paired_at: now_secs(), pairing_id }
    }
}

/// The paired phones, kept in a JSON file.
pub struct DeviceStore {
    file: PathBuf,
    devices: Mutex<Vec<Device>>,
}

impl DeviceStore {
    /// Reads `file`; a missing or unreadable one is an empty list.
    pub fn load(file: impl Into<PathBuf>) -> Self {
        let file = file.into();
        let devices = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, devices: Mutex::new(devices) }
    }

    pub fn list(&self) -> Vec<Device> {
        self.devices.lock().clone()
    }

    pub fn get(&self, id: &str) -> Option<Device> {
        self.devices.lock().iter().find(|d| d.id == id).cloned()
    }

    pub fn is_empty(&self) -> bool {
        self.devices.lock().is_empty()
    }

    /// Adds `device`, replacing one with the same id.
    pub fn add(&self, device: Device) -> std::io::Result<()> {
        let mut devices = self.devices.lock();
        let mut next = devices.clone();
        next.retain(|d| d.id != device.id);
        next.push(device);
        self.save(&next)?;
        *devices = next;
        Ok(())
    }

    pub fn remove(&self, id: &str) -> std::io::Result<bool> {
        self.remove_if(id, |_| true)
    }

    fn remove_if(&self, id: &str, matches: impl FnOnce(&Device) -> bool) -> std::io::Result<bool> {
        let mut devices = self.devices.lock();
        if !devices.iter().find(|d| d.id == id).is_some_and(matches) {
            return Ok(false);
        }
        let mut next = devices.clone();
        next.retain(|d| d.id != id);
        self.save(&next)?;
        *devices = next;
        Ok(true)
    }

    fn save(&self, devices: &[Device]) -> std::io::Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(devices).map_err(std::io::Error::other)?)?;
        std::fs::rename(&tmp, &self.file)
    }
}

/// The endpoint key in `file`, created there (readable by the user only) the first time.
pub fn load_or_create_key(file: &Path) -> std::io::Result<SecretKey> {
    if let Ok(bytes) = std::fs::read(file)
        && let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice())
    {
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    write_private(file, &key.to_bytes())?;
    Ok(key)
}

/// The default pairing relay (`https://122.51.164.233`): also the default value of the
/// `mobile.relayUrls` setting, so an unconfigured setup pairs through it.
pub const OPENIDEA_RELAY: &str = "https://122.51.164.233";

/// Optional custom relay URL overriding the default relay map (`OPENIDEA_IROH_RELAY_URL`).
pub const RELAY_URL_ENV: &str = "OPENIDEA_IROH_RELAY_URL";

/// Parses the configured relay URLs (`Tools › Mobile Pairing`, separated by commas or
/// whitespace); invalid ones are skipped with a warning so one bad URL cannot take pairing down.
pub fn parse_relays(value: &str) -> Vec<RelayUrl> {
    value
        .split([',', ' ', '\t', '\n', '\r'])
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .filter_map(|url| match url.parse::<RelayUrl>() {
            Ok(url) => Some(url),
            Err(e) => {
                tracing::warn!("ignoring invalid pairing relay {url:?}: {e}");
                None
            }
        })
        .collect()
}

/// Parses configured relay URLs and falls back to [`OPENIDEA_RELAY`] when nothing usable is set,
/// so desktop, `openidea-server`, and the phone app stay consistent on empty or invalid config.
pub fn configured_relays(value: &str) -> Vec<RelayUrl> {
    let relays = parse_relays(value);
    if relays.is_empty() { vec![OPENIDEA_RELAY.parse().expect("OpenIDEA relay URL")] } else { relays }
}

/// Explicit policy for the local endpoint's home relays and public address lookup.
/// Ordinary URL lists retain the historical semantics. Explicit modes also reject
/// disallowed relay URLs supplied in an outbound peer address before dialing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelaySettings {
    Default(Vec<RelayUrl>),
    CustomOnly(Vec<RelayUrl>),
}

/// The home relay map alone is not sufficient: iroh can dial a relay URL supplied
/// by the peer's pairing ticket even when that URL is absent from the local map.
/// Reject such outbound attempts at the endpoint, before iroh resolves or sends.
#[derive(Debug)]
struct PeerRelayPolicy(Vec<RelayUrl>);

impl iroh::endpoint::EndpointHooks for PeerRelayPolicy {
    async fn before_connect<'a>(
        &'a self,
        remote: &'a EndpointAddr,
        _alpn: &'a [u8],
    ) -> iroh::endpoint::BeforeConnectOutcome {
        if remote.relay_urls().all(|url| self.0.contains(url)) {
            iroh::endpoint::BeforeConnectOutcome::Accept
        } else {
            iroh::endpoint::BeforeConnectOutcome::Reject
        }
    }
}

impl RelaySettings {
    pub fn parse(value: &str, custom_only: bool) -> Result<Self, PairError> {
        if !custom_only {
            return Ok(Self::Default(configured_relays(value)));
        }
        let urls = value.split([',', ' ', '\t', '\n', '\r']).filter(|url| !url.is_empty());
        let relays = urls
            .map(|url| {
                let parsed: RelayUrl =
                    url.parse().map_err(|_| PairError::Connect("invalid custom relay URL".into()))?;
                if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
                    return Err(PairError::Connect("custom relay must be an HTTP(S) URL with a host".into()));
                }
                // The settings field is prefilled with the built-in relay. Checking the
                // checkbox alone must not turn that default into an approved custom relay.
                let builtin: RelayUrl = OPENIDEA_RELAY.parse().expect("built-in relay URL");
                if parsed.host_str() == builtin.host_str() {
                    return Err(PairError::Connect(
                        "Use only custom relays requires replacing the built-in relay with your own relay URL".into(),
                    ));
                }
                Ok(parsed)
            })
            .collect::<Result<Vec<_>, PairError>>()?;
        if relays.is_empty() {
            return Err(PairError::Connect("Use only custom relays requires at least one relay URL".into()));
        }
        Ok(Self::CustomOnly(relays))
    }

    pub fn custom_only(&self) -> bool {
        matches!(self, Self::CustomOnly(_))
    }

    /// Custom-only must have a connected configured relay; never degrade to a direct-only endpoint.
    pub async fn ensure_relay_online(&self, endpoint: &Endpoint) -> Result<(), PairError> {
        if self.custom_only() {
            require_custom_relay_online(endpoint).await?;
        }
        Ok(())
    }

    /// Keep failed strict endpoints out of the listener/client caches and close their sockets.
    pub async fn finish_binding(&self, endpoint: Endpoint) -> Result<Endpoint, PairError> {
        if let Err(err) = self.ensure_relay_online(&endpoint).await {
            endpoint.close().await;
            return Err(err);
        }
        Ok(endpoint)
    }

    fn relay_mode(&self) -> RelayMode {
        match self {
            Self::Default(relays) => pairing_relays(iroh::endpoint::default_relay_mode(), relays),
            Self::CustomOnly(relays) => {
                let Some((first, rest)) = relays.split_first() else {
                    return RelayMode::Custom(iroh::RelayMap::empty());
                };
                let map = iroh::RelayMap::from(first.clone());
                for url in rest {
                    map.insert(url.clone(), Arc::new(url.clone().into()));
                }
                RelayMode::Custom(map)
            }
        }
    }

    /// Explicit modes opt out of built-in public DNS fallback as well as public address lookup.
    pub fn allows_public_dns_fallback(&self) -> bool {
        matches!(self, Self::Default(_))
    }

    /// Isolation selects Minimal instead of N0, disabling built-in public address lookup.
    pub fn endpoint_builder(&self, key: SecretKey) -> iroh::endpoint::Builder {
        let builder = match self {
            Self::Default(_) => Endpoint::builder(iroh::endpoint::presets::N0),
            Self::CustomOnly(relays) => {
                Endpoint::builder(iroh::endpoint::presets::Minimal).hooks(PeerRelayPolicy(relays.clone()))
            }
        };
        let builder = if self.allows_public_dns_fallback() {
            builder
        } else {
            builder.dns_resolver(iroh::dns::DnsResolver::builder().with_system_defaults().disable_fallback().build())
        };
        builder.secret_key(key).relay_mode(self.relay_mode())
    }
}

/// A short bounded readiness wait; callers report an explicit error instead of publishing
/// a direct-only ticket or retrying via public infrastructure when the custom relay is down.
pub async fn require_custom_relay_online(endpoint: &Endpoint) -> Result<(), PairError> {
    if tokio::time::timeout(Duration::from_secs(5), endpoint.online()).await.is_err() {
        return Err(PairError::Connect(
            "Use only custom relays is enabled, but no configured custom relay is reachable".into(),
        ));
    }
    Ok(())
}

fn pairing_relays(mode: RelayMode, configured: &[RelayUrl]) -> RelayMode {
    if mode != RelayMode::Default {
        return mode;
    }
    let map = mode.relay_map();
    for url in configured {
        map.insert(url.clone(), Arc::new(url.clone().into()));
    }
    RelayMode::Custom(map)
}

/// Shared by desktops, remote hosts and phones. Keep n0 address lookup and let iroh measure the
/// configured relays alongside the default production relays.
pub fn endpoint_builder(key: SecretKey, relays: &[RelayUrl]) -> iroh::endpoint::Builder {
    RelaySettings::Default(relays.to_vec()).endpoint_builder(key)
}

fn configured_endpoint_builder(key: SecretKey, settings: &RelaySettings) -> Result<iroh::endpoint::Builder, PairError> {
    let mut builder = settings.endpoint_builder(key);
    if matches!(settings, RelaySettings::Default(_))
        && let Ok(raw) = std::env::var(RELAY_URL_ENV)
        && !raw.trim().is_empty()
    {
        let url: RelayUrl =
            raw.trim().parse().map_err(|e| PairError::Connect(format!("invalid {RELAY_URL_ENV} {raw:?}: {e}")))?;
        builder = builder.relay_mode(RelayMode::Custom(iroh::RelayMap::from(url)));
    }
    Ok(builder)
}

/// The host/desktop's listening endpoint: its key from `key_file`, relays and address lookup,
/// accepting paired phones and desktops over the configured `relays` (the setting's value,
/// whose default is [`OPENIDEA_RELAY`]).
pub async fn bind_desktop(key_file: &Path, relays: &[RelayUrl]) -> Result<Endpoint, PairError> {
    bind_desktop_with_settings(key_file, &RelaySettings::Default(relays.to_vec())).await
}

/// Bind a pairing listener under the explicitly selected relay policy.
pub async fn bind_desktop_with_settings(key_file: &Path, settings: &RelaySettings) -> Result<Endpoint, PairError> {
    let key = load_or_create_key(key_file)?;
    let make_builder = || -> Result<iroh::endpoint::Builder, PairError> {
        Ok(configured_endpoint_builder(key.clone(), settings)?.alpns(vec![ALPN.to_vec()]))
    };
    // Keep direct LAN addresses usable across restarts, even when the relay is offline.
    let port_file = key_file.with_extension("ports.json");
    let saved: Vec<SocketAddr> =
        std::fs::read(&port_file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let mut preferred = make_builder()?;
    for addr in saved.iter().filter(|addr| addr.ip().is_unspecified() && addr.port() != 0) {
        match preferred.bind_addr(*addr) {
            Ok(next) => preferred = next,
            Err(_) => {
                preferred = make_builder()?;
                break;
            }
        }
    }
    let endpoint = match preferred.bind().await {
        Ok(endpoint) => endpoint,
        Err(_) if !saved.is_empty() => make_builder()?.bind().await.map_err(|e| PairError::Connect(e.to_string()))?,
        Err(e) => return Err(PairError::Connect(e.to_string())),
    };
    let endpoint = settings.finish_binding(endpoint).await?;
    if let Ok(bytes) = serde_json::to_vec(&endpoint.bound_sockets())
        && let Err(e) = write_private(&port_file, &bytes)
    {
        tracing::warn!("could not remember mobile pairing ports: {e}");
    }
    Ok(endpoint)
}

/// Outbound client endpoint (desktop or mobile) backed by a persistent key in `key_file`.
pub async fn bind_client(key_file: &Path, relays: &[RelayUrl]) -> Result<Endpoint, PairError> {
    bind_client_with_settings(key_file, &RelaySettings::Default(relays.to_vec())).await
}

/// Bind an outbound client under the explicitly selected relay policy.
pub async fn bind_client_with_settings(key_file: &Path, settings: &RelaySettings) -> Result<Endpoint, PairError> {
    let key = load_or_create_key(key_file)?;
    let endpoint =
        configured_endpoint_builder(key, settings)?.bind().await.map_err(|e| PairError::Connect(e.to_string()))?;
    settings.finish_binding(endpoint).await
}

/// Like [`bind_desktop`], on the loopback interface only and without relays or address lookup:
/// for a server under test on one machine.
pub async fn bind_desktop_loopback(key_file: &Path) -> Result<Endpoint, PairError> {
    let key = load_or_create_key(key_file)?;
    Endpoint::builder(iroh::endpoint::presets::Minimal)
        .secret_key(key)
        .relay_mode(iroh::RelayMode::Disabled)
        .alpns(vec![ALPN.to_vec()])
        .bind_addr("127.0.0.1:0")
        .map_err(|e| PairError::Connect(e.to_string()))?
        .bind()
        .await
        .map_err(|e| PairError::Connect(e.to_string()))
}

/// An endpoint on the loopback interface without relays or address lookup; `accept` makes it
/// accept phones. For tests on one machine.
#[cfg(any(test, feature = "testing"))]
pub async fn bind_local(accept: bool) -> Endpoint {
    Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::RelayMode::Disabled)
        .alpns(if accept { vec![ALPN.to_vec()] } else { vec![] })
        .bind_addr("127.0.0.1:0")
        .expect("a loopback address")
        .bind()
        .await
        .expect("a loopback endpoint")
}

#[cfg(unix)]
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file)?;
    f.write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::write(file, bytes)
}

/// The peer's first line.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    /// The peer's name, shown in the host's device list.
    pub name: String,
    /// The ticket's code, when pairing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Whether this peer is a mobile client or a desktop remote-dev client.
    #[serde(default)]
    pub role: PeerRole,
    /// When `true` (Desktop multiplexed mode), the first bi-stream only performs the
    /// handshake/keepalive and all RPC / TCP streams are opened as secondary bi-streams.
    #[serde(default)]
    pub control: bool,
}

/// Header written on secondary bi-streams of a multiplexed [`PeerRole::Desktop`] connection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StreamRequest {
    /// Starts an independent JSON-RPC remote-development session (e.g. a desktop window or folder browse).
    Rpc,
    /// Opens a bidirectional TCP tunnel to `host:port` as seen from the remote host.
    Tcp { host: String, port: u16 },
    /// Opens a streaming filesystem session on the remote host (metadata + chunked transfers).
    Fs,
}

/// Reply to a [`StreamRequest`] before raw protocol / TCP bytes flow.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamReply {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Summary of an active QUIC connection's path (`relayed` vs direct, round-trip time).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkSummary {
    pub relayed: bool,
    pub rtt_ms: u32,
}

/// Returns the active selected path's relay status and RTT in milliseconds.
pub fn link_summary(connection: &Connection) -> LinkSummary {
    let paths = connection.paths();
    if let Some(selected) = paths.iter().find(|p| p.is_selected()) {
        return LinkSummary {
            relayed: selected.is_relay(),
            rtt_ms: selected.rtt().as_millis().min(u128::from(u32::MAX)) as u32,
        };
    }
    LinkSummary { relayed: true, rtt_ms: 0 }
}

/// The desktop's answer to a [`Hello`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Welcome {
    pub ok: bool,
    pub desktop: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, rename = "pairingId", skip_serializing_if = "String::is_empty")]
    pub pairing_id: String,
}

/// No `name` or pairing code: an older listener cannot mistake a retry for a session.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Unpair {
    v: u32,
    unpair: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FirstLine {
    Unpair(Unpair),
    Hello(Hello),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum UnpairReply {
    Unpaired,
    Replaced,
    SaveFailed,
}

async fn read_line(recv: &mut RecvStream) -> std::io::Result<Vec<u8>> {
    let mut line = Vec::new();
    loop {
        let byte = recv.read_u8().await?;
        if byte == b'\n' {
            return Ok(line);
        }
        if line.len() == LINE_MAX {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "handshake line too long"));
        }
        line.push(byte);
    }
}

async fn write_line<T: Serialize>(send: &mut SendStream, value: &T) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    line.push(b'\n');
    send.write_all(&line).await?;
    send.flush().await
}

/// A phone's accepted connection, its stream ready for the remote development protocol.
pub struct Session {
    pub device: Device,
    pub connection: Connection,
    pub send: SendStream,
    pub recv: RecvStream,
}

pub type SessionHandler = Arc<dyn Fn(Session) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

struct Pending {
    id: u64,
    code: [u8; 16],
    expires: Instant,
    mobile_only: bool,
}

struct Shared {
    store: DeviceStore,
    desktop: String,
    pending: Mutex<Vec<Pending>>,
    paired: Mutex<HashMap<u64, (Instant, Device)>>,
    /// Connected phones by device id.
    online: Mutex<HashMap<String, Connection>>,
    handler: SessionHandler,
    on_change: Arc<dyn Fn() + Send + Sync>,
}

impl Shared {
    fn remove_if(&self, id: &str, matches: impl FnOnce(&Device) -> bool) -> std::io::Result<bool> {
        let mut online = self.online.lock();
        if !self.store.remove_if(id, matches)? {
            return Ok(false);
        }
        if let Some(connection) = online.remove(id) {
            connection.close(0u32.into(), b"unpaired");
        }
        drop(online);
        (self.on_change)();
        Ok(true)
    }

    fn unpair(&self, id: &str, pairing_id: &str) -> UnpairReply {
        match self.remove_if(id, |d| d.role == PeerRole::Mobile && d.pairing_id == pairing_id) {
            Ok(false) if self.store.get(id).is_some() => UnpairReply::Replaced,
            Ok(_) => UnpairReply::Unpaired,
            Err(e) => {
                tracing::warn!("cannot remove the paired phone: {e}");
                UnpairReply::SaveFailed
            }
        }
    }

    /// Uses up the pairing code when `code` matches it in time.
    fn redeem(&self, code: &str, role: PeerRole) -> Option<u64> {
        let given = URL_SAFE_NO_PAD.decode(code).ok()?;
        let mut pending = self.pending.lock();
        let index = pending.iter().position(|p| {
            (!p.mobile_only || role == PeerRole::Mobile)
                && p.expires > Instant::now()
                && constant_time_eq(&p.code, &given)
        })?;
        Some(pending.swap_remove(index).id)
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Accepts phones on `endpoint`: paired ones, and new ones holding the current ticket's code.
pub struct Listener {
    endpoint: Endpoint,
    shared: Arc<Shared>,
    custom_only: bool,
}

impl Listener {
    /// Starts accepting on the current tokio runtime. `endpoint` must accept [`ALPN`].
    /// `handler` serves each session; `on_change` runs when a device pairs, connects,
    /// disconnects or is removed.
    pub fn start(
        endpoint: Endpoint,
        store: DeviceStore,
        desktop: String,
        handler: SessionHandler,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let shared = Arc::new(Shared {
            store,
            desktop,
            pending: Mutex::default(),
            paired: Mutex::default(),
            online: Mutex::new(HashMap::new()),
            handler,
            on_change,
        });
        let accepting = endpoint.clone();
        let accept_shared = shared.clone();
        tokio::spawn(async move {
            while let Some(incoming) = accepting.accept().await {
                let shared = accept_shared.clone();
                tokio::spawn(async move {
                    match incoming.await {
                        Ok(connection) => accept(shared, connection).await,
                        Err(e) => tracing::debug!("mobile connection failed: {e}"),
                    }
                });
            }
        });
        Self { endpoint, shared, custom_only: false }
    }

    pub fn with_custom_only(mut self, custom_only: bool) -> Self {
        self.custom_only = custom_only;
        self
    }

    pub async fn ensure_relay_online(&self) -> Result<(), PairError> {
        if self.custom_only {
            require_custom_relay_online(&self.endpoint).await?;
        }
        Ok(())
    }

    /// A ticket valid for `ttl`, reusing the current one until it expires.
    pub async fn ticket(&self, ttl: Duration) -> Result<(Ticket, Duration), PairError> {
        let (ticket, left, _) = self.tracked_ticket(ttl).await?;
        Ok((ticket, left))
    }

    pub fn paired_device(&self, id: u64) -> Option<Device> {
        self.shared.paired.lock().get(&id).map(|(_, device)| device.clone())
    }

    pub async fn tracked_ticket(&self, ttl: Duration) -> Result<(Ticket, Duration, u64), PairError> {
        self.issue_ticket(ttl, false).await
    }

    /// Each remote dialog owns a separate phone-only invitation.
    pub async fn mobile_ticket(&self, ttl: Duration) -> Result<(Ticket, Duration, u64), PairError> {
        self.issue_ticket(ttl, true).await
    }

    pub fn cancel_mobile_ticket(&self, request_id: u64) {
        self.shared.pending.lock().retain(|p| !p.mobile_only || p.id != request_id);
    }

    async fn issue_ticket(&self, ttl: Duration, mobile_only: bool) -> Result<(Ticket, Duration, u64), PairError> {
        let addr = self.addr().await?;
        let (code, expires, id) = {
            let mut pending = self.shared.pending.lock();
            let now = Instant::now();
            pending.retain(|p| p.expires > now);
            // Only the desktop and CLI reuse their current code.
            if let Some(p) = pending.iter().find(|p| !mobile_only && !p.mobile_only) {
                (p.code, p.expires, p.id)
            } else {
                let mut code = [0u8; 16];
                getrandom::fill(&mut code).expect("system randomness");
                let expires = now + ttl;
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                pending.push(Pending { id, code, expires, mobile_only });
                (code, expires, id)
            }
        };
        let ticket =
            Ticket { v: PROTOCOL, desktop: self.shared.desktop.clone(), addr, code: URL_SAFE_NO_PAD.encode(code) };
        Ok((ticket, expires.saturating_duration_since(Instant::now()), id))
    }

    /// Cancels the desktop or CLI invitation without affecting mobile dialogs.
    pub fn cancel_pairing(&self) {
        self.shared.pending.lock().retain(|p| p.mobile_only);
    }

    /// The paired devices, each with whether it is connected now.
    pub fn devices(&self) -> Vec<(Device, bool)> {
        let online = self.shared.online.lock();
        self.shared
            .store
            .list()
            .into_iter()
            .map(|d| {
                let connected = online.contains_key(&d.id);
                (d, connected)
            })
            .collect()
    }

    /// Accepts device `device` from now on without a pairing code: a phone paired with a desktop
    /// that lets it connect here directly.
    pub fn allow(&self, device: Device) -> std::io::Result<()> {
        self.shared.store.add(device)?;
        (self.shared.on_change)();
        Ok(())
    }

    /// This endpoint's address for a phone to save: its relay once online, and direct addresses.
    pub async fn addr(&self) -> Result<EndpointAddr, PairError> {
        if self.custom_only {
            self.ensure_relay_online().await?;
        } else {
            // Ordinary mode retains the direct-address fallback when no relay is reachable.
            let _ = tokio::time::timeout(ONLINE_TIMEOUT, self.endpoint.online()).await;
        }
        let addr = self.endpoint.addr();
        if self.custom_only && addr.relay_urls().next().is_none() {
            return Err(PairError::Connect(
                "Use only custom relays is enabled, but no configured custom relay is reachable".into(),
            ));
        }
        Ok(addr)
    }

    /// Forgets a device and drops its connection.
    pub fn remove(&self, id: &str) -> std::io::Result<bool> {
        self.shared.remove_if(id, |_| true)
    }

    pub fn has_devices(&self) -> bool {
        !self.shared.store.is_empty()
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    pub async fn close(&self) {
        self.endpoint.close().await;
    }
}

async fn accept(shared: Arc<Shared>, connection: Connection) {
    let id = connection.remote_id().to_string();
    let Ok((mut send, mut recv)) = connection.accept_bi().await else { return };
    let first = match tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut recv)).await {
        Ok(Ok(line)) => serde_json::from_slice::<FirstLine>(&line).ok(),
        _ => None,
    };
    let refuse = |error: &str| Welcome {
        ok: false,
        desktop: shared.desktop.clone(),
        error: Some(error.into()),
        pairing_id: String::new(),
    };
    let hello = match first {
        Some(FirstLine::Unpair(Unpair { v: PROTOCOL, unpair })) => {
            // Only the authenticated peer, never a device ID supplied by a caller.
            let reply = shared.unpair(&id, &unpair);
            let _ = write_line(&mut send, &reply).await;
            let _ = send.finish();
            let _ = tokio::time::timeout(HELLO_TIMEOUT, connection.closed()).await;
            return;
        }
        Some(FirstLine::Hello(hello)) if hello.v == PROTOCOL => hello,
        _ => {
            let _ = write_line(&mut send, &refuse("unsupported client")).await;
            let _ = send.finish();
            return;
        }
    };
    let receipt = hello.code.as_deref().and_then(|code| shared.redeem(code, hello.role));
    // Only a fresh phone invitation can rename or replace a mobile pairing. A
    // reconnect must never replace the stored role with a client-supplied one.
    let device = match (shared.store.get(&id), receipt) {
        (Some(known), None) if hello.code.is_none() => known,
        (Some(known), _) if known.role != hello.role || known.role == PeerRole::Desktop => known,
        (_, Some(_)) => {
            let device = Device::new(id.clone(), hello.name, hello.role);
            if let Err(e) = shared.store.add(device.clone()) {
                tracing::warn!("cannot save the paired device: {e}");
                let _ = write_line(&mut send, &refuse("could not save pairing")).await;
                let _ = send.finish();
                return;
            }
            device
        }
        _ => {
            let reason = if hello.code.is_some() {
                "the pairing code is invalid or expired"
            } else {
                "this device is not paired"
            };
            let _ = write_line(&mut send, &refuse(reason)).await;
            let _ = send.finish();
            connection.closed().await;
            return;
        }
    };
    let welcome =
        Welcome { ok: true, desktop: shared.desktop.clone(), error: None, pairing_id: device.pairing_id.clone() };
    if write_line(&mut send, &welcome).await.is_err() {
        return;
    }
    if let Some(request) = receipt {
        // Each dialog polls independently, including after another phone has paired.
        let mut paired = shared.paired.lock();
        paired.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(300));
        paired.insert(request, (Instant::now(), device.clone()));
    }
    // One connection per device: a reconnect replaces the one it left behind.
    let replaced = {
        let mut online = shared.online.lock();
        // A removal or a new pairing can win while the welcome is being written.
        if shared.store.get(&id).as_ref() != Some(&device) {
            connection.close(0u32.into(), b"pairing changed");
            return;
        }
        online.insert(id.clone(), connection.clone())
    };
    if let Some(old) = replaced {
        old.close(0u32.into(), b"replaced");
    }
    (shared.on_change)();

    match device.role {
        PeerRole::Mobile => {
            (shared.handler)(Session { device, connection: connection.clone(), send, recv }).await;
        }
        PeerRole::Desktop => {
            if !hello.control {
                let handler = shared.handler.clone();
                let dev = device.clone();
                let conn = connection.clone();
                tokio::spawn(async move {
                    (handler)(Session { device: dev, connection: conn, send, recv }).await;
                });
            } else {
                let _ = send.finish();
            }
            while let Ok((mut s_send, mut s_recv)) = connection.accept_bi().await {
                let shared_stream = shared.clone();
                let dev = device.clone();
                let conn = connection.clone();
                tokio::spawn(async move {
                    let req = match tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut s_recv)).await {
                        Ok(Ok(line)) => serde_json::from_slice::<StreamRequest>(&line).ok(),
                        _ => None,
                    };
                    let Some(req) = req else {
                        let _ = write_line(
                            &mut s_send,
                            &StreamReply { ok: false, error: Some("invalid stream header".into()) },
                        )
                        .await;
                        let _ = s_send.finish();
                        return;
                    };
                    match req {
                        StreamRequest::Rpc => {
                            if write_line(&mut s_send, &StreamReply { ok: true, error: None }).await.is_err() {
                                return;
                            }
                            (shared_stream.handler)(Session {
                                device: dev,
                                connection: conn,
                                send: s_send,
                                recv: s_recv,
                            })
                            .await;
                        }
                        StreamRequest::Tcp { host, port } => {
                            serve_tcp_stream(conn, s_send, s_recv, &host, port).await;
                        }
                        StreamRequest::Fs => {
                            if write_line(&mut s_send, &StreamReply { ok: true, error: None }).await.is_err() {
                                return;
                            }
                            fs::serve_fs_stream(conn, s_send, s_recv).await;
                        }
                    }
                });
            }
        }
    }

    {
        let mut online = shared.online.lock();
        if online.get(&id).is_some_and(|c| c.stable_id() == connection.stable_id()) {
            online.remove(&id);
        }
    }
    (shared.on_change)();
}

async fn serve_tcp_stream(connection: Connection, mut send: SendStream, mut recv: RecvStream, host: &str, port: u16) {
    let target = host.trim();
    if target.is_empty() || port == 0 {
        let _ = write_line(&mut send, &StreamReply { ok: false, error: Some("invalid tcp target".into()) }).await;
        let _ = send.finish();
        return;
    }
    let mut tcp = match tokio::net::TcpStream::connect((target, port)).await {
        Ok(stream) => stream,
        Err(e) => {
            let _ = write_line(&mut send, &StreamReply { ok: false, error: Some(e.to_string()) }).await;
            let _ = send.finish();
            return;
        }
    };
    if write_line(&mut send, &StreamReply { ok: true, error: None }).await.is_err() {
        return;
    }
    let (mut tcp_r, mut tcp_w) = tcp.split();
    let c2s = async {
        let _ = tokio::io::copy(&mut recv, &mut tcp_w).await;
        let _ = tcp_w.shutdown().await;
    };
    let s2c = async {
        let _ = tokio::io::copy(&mut tcp_r, &mut send).await;
        let _ = send.finish();
    };
    tokio::select! {
        _ = connection.closed() => {}
        _ = async { tokio::join!(c2s, s2c); } => {}
    }
}

/// The phone's side: connects to `addr`, pairing with `code` or as a paired device.
pub async fn connect(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    name: &str,
    code: Option<&str>,
) -> Result<(Connection, Welcome, SendStream, RecvStream), PairError> {
    let connection = endpoint.connect(addr, ALPN).await.map_err(|e| PairError::Connect(e.to_string()))?;
    hello(connection, name, code).await
}

/// Pairs or resumes a phone session on an already authenticated transport.
pub async fn hello(
    connection: Connection,
    name: &str,
    code: Option<&str>,
) -> Result<(Connection, Welcome, SendStream, RecvStream), PairError> {
    hello_with_role(connection, name, code, PeerRole::Mobile, false).await
}

/// Remove only the calling phone's pairing without starting a workbench session.
/// A lost acknowledgement is safe to retry. `false` means a different pairing now owns this ID.
pub async fn unpair(connection: Connection, pairing_id: &str) -> Result<bool, PairError> {
    let (mut send, mut recv) = connection.open_bi().await.map_err(|e| PairError::Connect(e.to_string()))?;
    write_line(&mut send, &Unpair { v: PROTOCOL, unpair: pairing_id.into() }).await?;
    let _ = send.finish();
    let line = read_line(&mut recv).await?;
    match serde_json::from_slice(&line) {
        Ok(UnpairReply::Unpaired) => Ok(true),
        Ok(UnpairReply::Replaced) => Ok(false),
        Ok(UnpairReply::SaveFailed) => Err(std::io::Error::other("could not save unpairing").into()),
        Err(_) if serde_json::from_slice::<Welcome>(&line).is_ok_and(|reply| !reply.ok) => {
            Err(PairError::Refused("this version does not support unpairing from a phone".into()))
        }
        Err(e) => Err(std::io::Error::new(std::io::ErrorKind::InvalidData, e).into()),
    }
}

/// Connects a multiplexed Desktop remote-dev client to `addr` (control handshake only;
/// open RPC windows and TCP port-forward streams via [`open_rpc_stream`] and [`open_tcp_stream`]).
pub async fn connect_desktop(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    name: &str,
    code: Option<&str>,
) -> Result<(Connection, Welcome), PairError> {
    let connection = endpoint.connect(addr, ALPN).await.map_err(|e| PairError::Connect(e.to_string()))?;
    let (connection, welcome, mut send, _recv) =
        hello_with_role(connection, name, code, PeerRole::Desktop, true).await?;
    let _ = send.finish();
    Ok((connection, welcome))
}

async fn hello_with_role(
    connection: Connection,
    name: &str,
    code: Option<&str>,
    role: PeerRole,
    control: bool,
) -> Result<(Connection, Welcome, SendStream, RecvStream), PairError> {
    let (mut send, mut recv) = connection.open_bi().await.map_err(|e| PairError::Connect(e.to_string()))?;
    let hello = Hello { v: PROTOCOL, name: name.into(), code: code.map(str::to_owned), role, control };
    write_line(&mut send, &hello).await?;
    let line = read_line(&mut recv).await?;
    let welcome: Welcome =
        serde_json::from_slice(&line).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    if !welcome.ok {
        return Err(PairError::Refused(welcome.error.unwrap_or_default()));
    }
    Ok((connection, welcome, send, recv))
}

/// Opens a new independent JSON-RPC stream on an authenticated [`PeerRole::Desktop`] connection.
pub async fn open_rpc_stream(connection: &Connection) -> Result<(SendStream, RecvStream), PairError> {
    open_stream(connection, &StreamRequest::Rpc).await
}

/// Opens a bidirectional TCP tunnel stream to `host:port` on the remote host over an
/// authenticated [`PeerRole::Desktop`] connection.
pub async fn open_tcp_stream(
    connection: &Connection,
    host: &str,
    port: u16,
) -> Result<(SendStream, RecvStream), PairError> {
    open_stream(connection, &StreamRequest::Tcp { host: host.to_owned(), port }).await
}

async fn open_stream(connection: &Connection, req: &StreamRequest) -> Result<(SendStream, RecvStream), PairError> {
    let (mut send, mut recv) = connection.open_bi().await.map_err(|e| PairError::Connect(e.to_string()))?;
    write_line(&mut send, req).await?;
    let line = read_line(&mut recv).await?;
    let reply: StreamReply =
        serde_json::from_slice(&line).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    if !reply.ok {
        return Err(PairError::Refused(reply.error.unwrap_or_else(|| "stream rejected".into())));
    }
    Ok((send, recv))
}

#[cfg(test)]
mod tests;

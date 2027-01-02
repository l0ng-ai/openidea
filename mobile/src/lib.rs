//! OpenIDEA on a phone: join a desktop over iroh or a server directly over iroh or SSH.
//!
//! The phone runs no language servers, terminals or agents itself. Each explicitly opened
//! workspace gets a separate window on its backend. Opening a new one must not replace the
//! current window until the project is ready. A connection number and window id scope every
//! command and event, including those received while another host is in the foreground.
//!
//! A remote host the desktop lets the phone reach (`mobile_host_allow`) is saved too: the phone
//! connects to that host's `openidea-server` the same way, without the desktop.

use futures::StreamExt;
use ide_jsonrpc::{Handler, Peer};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(any(target_os = "ios", test))]
mod dns;
mod relay_config;
mod ssh;
mod unpair;

use PeerList::{Computers, Servers};

const IDE_EVENT: &str = "phone://event";
/// Sent to the webview when the connection to the desktop drops.
const DISCONNECTED_EVENT: &str = "phone://disconnected";
/// Matches iroh's 30s relay path idle timeout and exceeds relay dial/recovery timeouts
/// (10s connect, 15s ping/send) so relayed handshakes do not abort early, while still
/// bounding silent offline links well below the 45s outer connection deadline.
const PHONE_IDLE_TIMEOUT_MS: u32 = 30_000;

fn phone_transport_config() -> iroh::endpoint::QuicTransportConfig {
    iroh::endpoint::QuicTransportConfig::builder()
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(PHONE_IDLE_TIMEOUT_MS).into()))
        .build()
}

/// A command's failure, shaped like the desktop's `IdeError`.
#[derive(Debug, Serialize)]
struct Failure {
    kind: &'static str,
    message: String,
}

type Reply<T> = Result<T, Failure>;

fn failure(kind: &'static str, message: impl ToString) -> Failure {
    Failure { kind, message: message.to_string() }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PeerList {
    Computers,
    Servers,
}

/// A desktop this phone pairs with, or a host it reaches directly: how to reach it and its name.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairedDesktop {
    name: String,
    addr: iroh::EndpointAddr,
    #[serde(default)]
    device_name: String,
    #[serde(default)]
    pairing_id: String,
    #[serde(default)]
    pending_unpair: bool,
}

impl PairedDesktop {
    fn new(name: String, addr: iroh::EndpointAddr) -> Self {
        Self { name, addr, device_name: String::new(), pairing_id: String::new(), pending_unpair: false }
    }

    fn id(&self) -> String {
        self.addr.id.to_string()
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum Transport {
    Iroh,
    Ssh,
}

#[derive(Serialize)]
struct DesktopEntry {
    id: String,
    name: String,
    transport: Transport,
    connection: Option<u64>,
    link: Option<PhoneLink>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneStatus {
    /// The paired desktops, the one used last first; empty before pairing.
    desktops: Vec<DesktopEntry>,
    /// Direct servers are keyed by identity, not by their often duplicated display name.
    hosts: Vec<DesktopEntry>,
    connected: bool,
}

/// A connection to a desktop or server, as the frontend sees it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneSession {
    /// Even a reconnect to the same endpoint invalidates the old connection number.
    connection: u64,
    transport: Transport,
    id: String,
    desktop: String,
    /// Connected to a host directly, not to the desktop.
    host: bool,
    /// The commands the desktop answers for the phone.
    commands: Vec<String>,
    os: String,
    home: String,
}

#[derive(Clone, Serialize)]
struct ChannelFrame {
    id: u64,
    data: String,
}

struct Stream {
    channel: Channel<ChannelFrame>,
    id: u64,
    view: u32,
}

type Channels = Arc<Mutex<HashMap<u64, Stream>>>;

enum Link {
    Iroh(iroh::endpoint::Connection),
    Ssh(ssh::Link),
}

impl Link {
    fn close(&self) {
        match self {
            Self::Iroh(link) => link.close(0u32.into(), b"disconnected"),
            Self::Ssh(link) => link.close(),
        }
    }
}

struct Connection {
    link: Link,
    peer: Peer,
    /// The prefix of this phone's windows on the desktop.
    scope: String,
    session: PhoneSession,
    channels: Channels,
    next_channel: AtomicU64,
}

impl Connection {
    fn close(&self) {
        self.peer.kill();
        self.link.close();
    }

    fn link_status(&self) -> Option<PhoneLink> {
        let Link::Iroh(link) = &self.link else { return None };
        let paths = link.paths();
        let path = paths.iter().find(|p| p.is_selected())?;
        Some(PhoneLink {
            peer: self.session.desktop.clone(),
            relayed: path.is_relay(),
            rtt_ms: path.rtt().as_millis() as u64,
        })
    }
}

struct CachedEndpoint {
    endpoint: iroh::Endpoint,
    generation: u64,
    custom_only: bool,
}

struct Phone {
    key_file: PathBuf,
    /// Before several desktops: the one paired desktop.
    legacy_desktop_file: PathBuf,
    desktops_file: PathBuf,
    hosts_file: PathBuf,
    /// Relay URLs pairing tries, as a JSON array of strings (`relays.json`); for a
    /// self-hosted relay, to cut latency or when the built-in one is unreachable.
    relays_file: PathBuf,
    endpoint: tokio::sync::Mutex<Option<CachedEndpoint>>,
    next_endpoint: AtomicU64,
    #[cfg(test)]
    test_endpoints: Mutex<std::collections::VecDeque<iroh::Endpoint>>,
    connections: Mutex<HashMap<String, Arc<Connection>>>,
    /// One connection attempt at a time.
    connecting: tokio::sync::Mutex<()>,
    /// Cancels the attempt to one saved connection (`Some(id)`) or every attempt (`None`).
    cancel_connect: tokio::sync::broadcast::Sender<Option<String>>,
    pairing_started: std::sync::Once,
    retry_unpair: tokio::sync::Notify,
}

/// Whether a connection attempt to `id` was cancelled, by its own id or for every destination.
struct Cancel {
    events: tokio::sync::broadcast::Receiver<Option<String>>,
    id: String,
}

impl Cancel {
    fn new(phone: &Phone, id: String) -> Self {
        Self { events: phone.cancel_connect.subscribe(), id }
    }

    async fn cancelled(&mut self) {
        loop {
            match self.events.recv().await {
                Ok(Some(id)) if id != self.id => {}
                _ => return,
            }
        }
    }

    fn fired(&mut self) -> bool {
        use tokio::sync::broadcast::error::TryRecvError;
        loop {
            match self.events.try_recv() {
                Ok(Some(id)) if id != self.id => {}
                Err(TryRecvError::Empty) => return false,
                _ => return true,
            }
        }
    }
}

impl Phone {
    fn new(data: &std::path::Path) -> Self {
        Self {
            key_file: data.join("phone.key"),
            legacy_desktop_file: data.join("desktop.json"),
            desktops_file: data.join("desktops.json"),
            hosts_file: data.join("hosts.json"),
            relays_file: data.join("relays.json"),
            endpoint: tokio::sync::Mutex::new(None),
            next_endpoint: AtomicU64::new(1),
            #[cfg(test)]
            test_endpoints: Mutex::default(),
            connections: Mutex::default(),
            connecting: tokio::sync::Mutex::new(()),
            cancel_connect: tokio::sync::broadcast::channel(16).0,
            pairing_started: std::sync::Once::new(),
            retry_unpair: tokio::sync::Notify::new(),
        }
    }

    /// The local endpoint relay policy. Legacy lists retain their prior fallback;
    /// explicit modes are validated and never silently fall back on invalid URLs.
    fn relays(&self) -> Reply<ide_pair::RelaySettings> {
        relay_config::load(&self.relays_file).map_err(|err| match err {
            ide_pair::PairError::Io(_) => failure("io", err),
            _ => failure("unavailable", err),
        })
    }

    fn identity_key(&self) -> Reply<iroh::SecretKey> {
        // A pairing preview and endpoint startup can race on the first launch.
        static LOCK: Mutex<()> = Mutex::new(());
        let _guard = LOCK.lock();
        ide_pair::load_or_create_key(&self.key_file).map_err(|e| failure("io", e))
    }

    fn pairing_name(&self, addr: &iroh::EndpointAddr) -> Reply<String> {
        if let Some(saved) = self
            .saved(Servers)?
            .chain(self.saved(Computers)?)
            .find(|d| d.addr.id == addr.id && !d.device_name.is_empty())
        {
            return Ok(saved.device_name);
        }
        // Reuse the phone's random public identity without starting a network connection.
        let id = match self.endpoint.try_lock().ok().and_then(|slot| slot.as_ref().map(|c| c.endpoint.id())) {
            Some(id) => id,
            None => self.identity_key()?.public(),
        };
        Ok(suggested_name(id.as_bytes()))
    }

    async fn bind_endpoint(&self) -> Reply<(iroh::Endpoint, bool)> {
        #[cfg(test)]
        if let Some(endpoint) = self.test_endpoints.lock().pop_front() {
            return Ok((endpoint, false));
        }
        let key = self.identity_key()?;
        // Some webviews never report going offline. Bound a silent link without
        // imposing a deadline on long-running commands over a healthy connection.
        let relay_settings = self.relays()?;
        let builder = relay_settings.endpoint_builder(key).transport_config(phone_transport_config());
        #[cfg(target_os = "ios")]
        let builder = match dns::ios_resolver(relay_settings.allows_public_dns_fallback()) {
            Some(resolver) => builder.dns_resolver(resolver),
            None => builder,
        };
        let endpoint = builder.bind().await.map_err(|e| failure("unavailable", e))?;
        let endpoint = relay_settings.finish_binding(endpoint).await.map_err(|e| failure("unavailable", e))?;
        Ok((endpoint, relay_settings.custom_only()))
    }

    async fn endpoint_with_state(&self) -> Reply<(iroh::Endpoint, u64, bool)> {
        let mut slot = self.endpoint.lock().await;
        if let Some(cached) = slot.as_ref()
            && !cached.endpoint.is_closed()
        {
            if cached.custom_only {
                ide_pair::require_custom_relay_online(&cached.endpoint).await.map_err(|e| failure("unavailable", e))?;
            }
            return Ok((cached.endpoint.clone(), cached.generation, true));
        }
        let (endpoint, custom_only) = self.bind_endpoint().await?;
        let generation = self.next_endpoint.fetch_add(1, Ordering::Relaxed);
        *slot = Some(CachedEndpoint { endpoint: endpoint.clone(), generation, custom_only });
        Ok((endpoint, generation, false))
    }

    async fn endpoint(&self) -> Reply<iroh::Endpoint> {
        Ok(self.endpoint_with_state().await?.0)
    }

    fn has_live_iroh_connection(&self) -> bool {
        self.connections.lock().values().any(|c| matches!(c.link, Link::Iroh(_)) && !c.peer.is_closed())
    }

    /// Recovers from OS suspend or network switches. Active iroh sessions stay open and
    /// receive `Endpoint::network_change()`; an idle cached endpoint with no live iroh
    /// sessions or foreground dial is retired so the next connect binds fresh sockets
    /// (on iOS, suspended sockets can be reclaimed on the same Wi-Fi where `netwatch`
    /// sees unchanged interfaces and skips rebinding).
    async fn refresh_network(&self) {
        let idle = self.connecting.try_lock().ok();
        let mut slot = self.endpoint.lock().await;
        let Some(cached) = slot.as_ref() else { return };
        if idle.is_some() && !self.has_live_iroh_connection() {
            let stale = slot.take().expect("checked").endpoint;
            drop(slot);
            drop(idle);
            tokio::spawn(async move {
                stale.close().await;
            });
            return;
        }
        let endpoint = cached.endpoint.clone();
        drop(slot);
        drop(idle);
        endpoint.network_change().await;
    }

    /// Replaces `generation` with a freshly bound endpoint when no other live iroh
    /// connection shares it.
    async fn replace_endpoint_if_idle(&self, generation: u64) -> Reply<Option<iroh::Endpoint>> {
        if self.has_live_iroh_connection() {
            return Ok(None);
        }
        let stale = {
            let mut slot = self.endpoint.lock().await;
            match slot.as_ref() {
                Some(cached) if cached.generation == generation => slot.take().map(|c| c.endpoint),
                _ => return Ok(None),
            }
        };
        if let Some(stale) = stale {
            tokio::spawn(async move {
                stale.close().await;
            });
        }
        Ok(Some(self.endpoint().await?))
    }

    #[cfg(test)]
    fn has_endpoint(&self) -> bool {
        self.endpoint.try_lock().ok().is_some_and(|slot| slot.is_some())
    }

    #[cfg(test)]
    async fn set_endpoint(&self, endpoint: iroh::Endpoint) -> u64 {
        let generation = self.next_endpoint.fetch_add(1, Ordering::Relaxed);
        *self.endpoint.lock().await = Some(CachedEndpoint { endpoint, generation, custom_only: false });
        generation
    }

    /// Include pending removals on every read-modify-write, but never return them to the picker.
    fn records(&self, list: PeerList) -> Reply<Vec<PairedDesktop>> {
        let file = if list == Servers { &self.hosts_file } else { &self.desktops_file };
        if let Some(records) = read_json(file)? {
            return Ok(records);
        }
        if list == Servers {
            return Ok(Vec::new());
        }
        Ok(read_json::<PairedDesktop>(&self.legacy_desktop_file)?.into_iter().collect())
    }

    fn saved(&self, list: PeerList) -> Reply<impl Iterator<Item = PairedDesktop>> {
        Ok(self.records(list)?.into_iter().filter(|d| !d.pending_unpair))
    }

    fn save_records(&self, list: PeerList, records: &[PairedDesktop]) -> Reply<()> {
        if list == Servers {
            return write_json(&self.hosts_file, records);
        }
        write_json(&self.desktops_file, records)?;
        match std::fs::remove_file(&self.legacy_desktop_file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(failure("io", e)),
            _ => Ok(()),
        }
    }

    /// Saves `desktop` (replacing an entry with the same id) as the one used last.
    fn remember_desktop(&self, desktop: PairedDesktop) -> Reply<()> {
        let mut desktops = self.records(Computers)?;
        let id = desktop.id();
        desktops.retain(|d| d.id() != id);
        desktops.insert(0, desktop);
        self.save_records(Computers, &desktops)
    }

    fn remember_allowed_host(&self, host: PairedDesktop) -> Reply<()> {
        let mut hosts = self.records(Servers)?;
        hosts.retain(|h| h.addr.id != host.addr.id);
        hosts.insert(0, host);
        self.save_records(Servers, &hosts)
    }

    /// Keep an existing SSH alias, and never replace a different host with the same name.
    fn remember_paired_host(&self, mut paired: PairedDesktop) -> Reply<String> {
        let mut hosts = self.records(Servers)?;
        hosts.retain(|h| !h.pending_unpair || h.addr.id != paired.addr.id);
        if let Some(saved) = hosts.iter_mut().find(|h| h.addr.id == paired.addr.id) {
            paired.name.clone_from(&saved.name);
            *saved = paired;
            let name = saved.name.clone();
            self.save_records(Servers, &hosts)?;
            return Ok(name);
        }
        let base = paired.name.clone();
        let mut suffix = 2;
        while hosts.iter().any(|h| !h.pending_unpair && h.name == paired.name) {
            paired.name = format!("{base} ({suffix})");
            suffix += 1;
        }
        let name = paired.name.clone();
        hosts.push(paired);
        self.save_records(Servers, &hosts)?;
        Ok(name)
    }

    fn connection(&self, number: u64) -> Option<Arc<Connection>> {
        self.connections.lock().values().find(|c| c.session.connection == number).cloned()
    }

    fn connected(&self, id: &str) -> Option<PhoneSession> {
        self.connections.lock().get(id).filter(|c| !c.peer.is_closed()).map(|c| c.session.clone())
    }

    fn drop_route(&self, id: &str) {
        if let Some(c) = self.connections.lock().remove(id) {
            c.close();
        }
    }

    fn disconnect(&self, connection: Option<u64>) {
        self.connections.lock().retain(|_, c| {
            if connection.is_none_or(|n| n == c.session.connection) {
                c.close();
                return false;
            }
            true
        });
    }
}

fn read_json<T: serde::de::DeserializeOwned>(file: &std::path::Path) -> Reply<Option<T>> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| failure("io", e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(failure("io", e)),
    }
}

fn write_json<T: Serialize + ?Sized>(file: &std::path::Path, value: &T) -> Reply<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| failure("io", e))?;
    }
    let bytes = serde_json::to_vec(value).map_err(|e| failure("io", e))?;
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(tmp, file)).map_err(|e| failure("io", e))
}

fn device_type() -> &'static str {
    if cfg!(all(target_os = "ios", target_abi = "sim")) {
        "iPhone Simulator"
    } else if cfg!(target_os = "ios") {
        "iPhone"
    } else if cfg!(target_os = "android") {
        "Android phone"
    } else {
        "Phone"
    }
}

/// Keep the word order stable. This is a display suggestion, not a unique identifier.
fn suggested_name(id: &[u8; 32]) -> String {
    const COLORS: [&str; 32] = [
        "Blue", "Silver", "Golden", "Amber", "Coral", "Crimson", "Indigo", "Jade", "Violet", "Teal", "Green", "Red",
        "Copper", "Mint", "Lilac", "Rose", "Azure", "Ivory", "Pearl", "Ruby", "Sage", "Plum", "Olive", "Cobalt",
        "Honey", "Peach", "Lime", "Aqua", "Bronze", "Slate", "Scarlet", "Emerald",
    ];
    const NOUNS: [&str; 32] = [
        "Heron", "Maple", "Panda", "Cedar", "Robin", "Fox", "Finch", "Willow", "Falcon", "Dolphin", "Pine", "Wren",
        "Orchid", "Otter", "Lynx", "Spruce", "Owl", "Lotus", "Hawk", "Birch", "Seal", "Sparrow", "Clover", "Badger",
        "Elm", "Crane", "Aspen", "Koala", "Raven", "Juniper", "Swift", "Fern",
    ];
    let color = COLORS[usize::from(id[0]) % COLORS.len()];
    let noun = NOUNS[usize::from(id[1]) % NOUNS.len()];
    format!("{color} {noun} · {}", device_type())
}

/// Window events and streamed values from the desktop.
struct FromDesktop {
    app: AppHandle,
    connection: u64,
    scope: String,
    channels: Channels,
}

#[derive(Deserialize)]
struct EventMessage {
    window: Option<String>,
    event: Value,
}

#[derive(Deserialize)]
struct ChannelMessage {
    id: u64,
    data: Value,
}

impl Handler for FromDesktop {
    fn trace_payloads(&self) -> bool {
        false
    }

    fn on_notification(&self, method: &str, params: Value) {
        match method {
            "event" => {
                let Ok(m) = serde_json::from_value::<EventMessage>(params) else { return };
                let view = match m.window {
                    None => None,
                    Some(w) => {
                        let Some(id) = w.strip_prefix(&self.scope).and_then(|s| s.parse::<u32>().ok()) else {
                            return;
                        };
                        Some(id)
                    }
                };
                let _ =
                    self.app.emit(IDE_EVENT, json!({ "connection": self.connection, "view": view, "event": m.event }));
            }
            "recentProjectsChanged" => {
                let _ = self.app.emit("phone://recent-projects-changed", self.connection);
            }
            "channel" => {
                let Ok(m) = serde_json::from_value::<ChannelMessage>(params) else { return };
                let target = self.channels.lock().get(&m.id).map(|s| (s.channel.clone(), s.id));
                if let Some((channel, id)) = target {
                    let _ = channel.send(ChannelFrame { id, data: m.data.to_string() });
                }
            }
            // The desktop no longer sends on it: drop this phone's receiver.
            "channelEnd" => {
                if let Some(id) = params.get("id").and_then(Value::as_u64) {
                    self.channels.lock().remove(&id);
                }
            }
            _ => {}
        }
    }

    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("the phone does not handle {method}")))
    }
}

/// The desktop may have moved to a different relay or port since the pairing ticket was issued.
async fn refresh_desktop_addr(endpoint: &iroh::Endpoint, saved: &iroh::EndpointAddr) -> iroh::EndpointAddr {
    let Ok(lookup) = endpoint.address_lookup() else { return saved.clone() };
    if lookup.is_empty() {
        return saved.clone();
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut results = std::pin::pin!(lookup.resolve(saved.id));
        while let Some(result) = results.next().await {
            if let Ok(Ok(item)) = result {
                let fresh = item.into_endpoint_addr();
                if !fresh.is_empty() {
                    let has_relay = fresh.relay_urls().next().is_some();
                    return fresh.with_addrs(
                        saved
                            .addrs
                            .iter()
                            .filter(|addr| !has_relay || !matches!(addr, iroh::TransportAddr::Relay(_)))
                            .cloned(),
                    );
                }
            }
        }
        saved.clone()
    })
    .await
    .unwrap_or_else(|_| saved.clone())
}

/// Try the saved address immediately while looking up changed relay or direct addresses.
/// Only the chosen transport sends the pairing hello and takes over the phone's windows.
async fn dial(
    endpoint: &iroh::Endpoint,
    saved: &iroh::EndpointAddr,
    refresh: bool,
) -> Reply<(iroh::endpoint::Connection, iroh::EndpointAddr)> {
    let connect = |addr| endpoint.connect(addr, ide_pair::ALPN);
    let unavailable = |e| failure("unavailable", e);
    let cached = connect(saved.clone());
    tokio::pin!(cached);
    if !refresh {
        return Ok((cached.await.map_err(unavailable)?, saved.clone()));
    }
    let lookup = refresh_desktop_addr(endpoint, saved);
    tokio::pin!(lookup);
    let fresh = tokio::select! {
        biased;
        result = &mut cached => match result {
            Ok(link) => return Ok((link, saved.clone())),
            Err(e) => {
                let fresh = lookup.await;
                if fresh == *saved { return Err(unavailable(e)); }
                return Ok((connect(fresh.clone()).await.map_err(unavailable)?, fresh));
            }
        },
        fresh = &mut lookup => {
            if fresh == *saved { return Ok((cached.await.map_err(unavailable)?, fresh)); }
            fresh
        }
    };
    // Keep racing the cached address alongside the discovered one: pkarr can lag behind
    // a recent relay change, so cancelling the cached attempt would turn a fast direct or
    // home-relay handshake into a timeout.
    let discovered = connect(fresh.clone());
    tokio::pin!(discovered);
    tokio::select! {
        biased;
        result = &mut cached => match result {
            Ok(link) => Ok((link, saved.clone())),
            Err(_) => Ok((discovered.await.map_err(unavailable)?, fresh)),
        },
        result = &mut discovered => match result {
            Ok(link) => Ok((link, fresh)),
            Err(_) => Ok((cached.await.map_err(unavailable)?, saved.clone())),
        },
    }
}

/// Dials `saved` on the cached iroh endpoint, rebinding once when a previously cached
/// idle endpoint fails (for example after iOS reclaims suspended sockets).
async fn dial_iroh(
    phone: &Phone,
    saved: &iroh::EndpointAddr,
    refresh: bool,
    attempt: &mut Cancel,
) -> Reply<(iroh::Endpoint, iroh::endpoint::Connection, iroh::EndpointAddr)> {
    let (endpoint, generation, reused) = phone.endpoint_with_state().await?;
    match dial(&endpoint, saved, refresh).await {
        Ok((link, addr)) => Ok((endpoint, link, addr)),
        Err(err) if reused && !attempt.fired() => {
            let Some(fresh) = phone.replace_endpoint_if_idle(generation).await? else {
                return Err(err);
            };
            let (link, addr) = dial(&fresh, saved, refresh).await?;
            Ok((fresh, link, addr))
        }
        Err(err) => Err(err),
    }
}

enum Destination<'a> {
    Iroh(&'a PairedDesktop, Option<&'a str>, PeerList),
    Ssh(&'a ssh::Profile, bool),
}

impl Destination<'_> {
    fn id(&self) -> String {
        match self {
            Self::Iroh(saved, ..) => saved.id(),
            Self::Ssh(profile, ..) => profile.id(),
        }
    }
}

async fn connect(app: &AppHandle, phone: &Phone, destination: Destination<'_>) -> Reply<PhoneSession> {
    let mut cancelled = Cancel::new(phone, destination.id());
    let attempt = Cancel::new(phone, destination.id());
    tokio::select! {
        biased;
        _ = cancelled.cancelled() => Err(failure("cancelled", "connection cancelled")),
        result = tokio::time::timeout(Duration::from_secs(45), establish(app, phone, destination, attempt)) => {
            result.map_err(|_| failure("unavailable", "connection timed out"))?
        }
    }
}

/// Until the handshake is complete a cancelled attempt owns its transport, not the pool.
struct Opening {
    peer: Peer,
    link: Option<Link>,
}

impl Drop for Opening {
    fn drop(&mut self) {
        if let Some(link) = self.link.take() {
            self.peer.kill();
            link.close();
        }
    }
}

async fn establish(
    app: &AppHandle,
    phone: &Phone,
    destination: Destination<'_>,
    mut attempt: Cancel,
) -> Reply<PhoneSession> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let _one = phone.connecting.lock().await;
    let id = destination.id();
    if let Destination::Iroh(saved, None, list) = &destination
        && !phone.saved(*list)?.any(|d| d.id() == id && d.pairing_id == saved.pairing_id)
    {
        return Err(failure("notFound", "this device is not saved on this phone"));
    }
    if !matches!(destination, Destination::Iroh(_, Some(_), _))
        && let Some(session) = phone.connected(&id)
    {
        return Ok(session);
    }
    let connection = NEXT.fetch_add(1, Ordering::Relaxed);
    let channels = Channels::default();
    let handler = |scope: &str| {
        Arc::new(FromDesktop { app: app.clone(), connection, scope: scope.to_owned(), channels: channels.clone() })
    };
    let (peer, link, scope, mut name, server, paired) = match destination {
        Destination::Iroh(saved, code, list) => {
            let host = list == Servers;
            let (endpoint, link, addr) = dial_iroh(phone, &saved.addr, code.is_none(), &mut attempt).await?;
            let device_name = if saved.device_name.is_empty() { device_type() } else { &saved.device_name };
            let (link, welcome, send, recv) = ide_pair::hello(link, device_name, code).await.map_err(|e| match e {
                ide_pair::PairError::Refused(m) => failure("permissionDenied", m),
                e => failure("unavailable", e),
            })?;
            let scope = ide_pair::scope_for(&endpoint.id().to_string());
            let name = if host { saved.name.clone() } else { welcome.desktop };
            let paired = PairedDesktop { name: name.clone(), addr, pairing_id: welcome.pairing_id, ..saved.clone() };
            (Peer::connect(recv, send, handler(&scope)), Link::Iroh(link), scope, name, host, Some(paired))
        }
        Destination::Ssh(profile, start) => {
            let ssh::Opened { stream, scope, link } = ssh::open(app, profile, start).await?;
            let (reader, writer) = tokio::io::split(stream);
            (Peer::connect(reader, writer, handler(&scope)), Link::Ssh(link), scope, profile.name(), true, None)
        }
    };
    let mut opening = Opening { peer: peer.clone(), link: Some(link) };
    #[derive(Deserialize)]
    struct ServerInfo {
        os: String,
        home: String,
    }
    let (info, commands): (ServerInfo, Vec<String>) = tokio::try_join!(
        peer.request("initialize", json!({ "acceptEncoding": "gzip" }), None),
        peer.request("commands", json!({}), None)
    )
    .map_err(|e| failure("unavailable", e))?;
    // A cancellation can race the last poll of the handshake.
    if attempt.fired() {
        return Err(failure("cancelled", "connection cancelled"));
    }
    let supports = |cmd: &str| commands.iter().any(|c| c == cmd);
    if !supports("open_project") || !supports("recent_projects") {
        return Err(failure("unavailable", "this version of OpenIDEA cannot list or open mobile projects"));
    }
    // The ticket's display name is not an authority. A standalone daemon advertises its
    // own instance id; an interactive desktop implements the mobile host grant instead.
    let daemon = supports("host_instance") && !supports("mobile_host_allow");
    let host = server || daemon;
    let transport = if let Some(paired) = paired {
        if host {
            name = phone.remember_paired_host(paired)?;
        } else {
            phone.remember_desktop(paired)?;
        }
        Transport::Iroh
    } else {
        if !daemon {
            return Err(ssh::backend());
        }
        Transport::Ssh
    };
    let session = PhoneSession {
        id: id.clone(),
        connection,
        transport,
        desktop: name,
        host,
        commands,
        os: info.os,
        home: info.home,
    };
    let current = Arc::new(Connection {
        link: opening.link.take().expect("opening owns the link"),
        peer: peer.clone(),
        scope,
        session: session.clone(),
        channels,
        next_channel: AtomicU64::new(1),
    });
    let replaced = phone.connections.lock().insert(id.clone(), current.clone());
    if let Some(old) = replaced {
        // Its watcher no longer finds it in the pool: report the drop for its views here.
        old.close();
        let _ = app.emit(DISCONNECTED_EVENT, old.session.connection);
    }
    let watching = app.clone();
    tauri::async_runtime::spawn(async move {
        peer.closed().await;
        let phone = watching.state::<Phone>();
        let mut routes = phone.connections.lock();
        if routes.get(&id).is_some_and(|c| Arc::ptr_eq(c, &current)) {
            routes.remove(&id);
            drop(routes);
            current.link.close();
            let _ = watching.emit(DISCONNECTED_EVENT, connection);
        }
    });
    Ok(session)
}

#[tauri::command]
fn phone_status(app: AppHandle, phone: State<'_, Phone>) -> Reply<PhoneStatus> {
    phone.retry_unpair.notify_waiters();
    let servers = phone.records(Servers)?;
    let computers = phone.records(Computers)?;
    phone.pairing_started.call_once(|| {
        if !servers.is_empty() || !computers.is_empty() {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = handle.state::<Phone>().endpoint().await {
                    eprintln!("Cannot prepare phone endpoint: {}", e.message);
                }
            });
        }
        for (list, records) in [(Servers, &servers), (Computers, &computers)] {
            for peer in records.iter().filter(|d| d.pending_unpair) {
                unpair::Pending { list, peer: peer.clone() }.start(app.clone(), false);
            }
        }
    });
    let routes = phone.connections.lock().clone();
    let entry = |id: String, name, transport| {
        let c = routes.get(&id);
        DesktopEntry {
            id,
            name,
            transport,
            connection: c.map(|c| c.session.connection),
            link: c.and_then(|c| c.link_status()),
        }
    };
    let paired = |d: PairedDesktop| entry(d.id(), d.name, Transport::Iroh);
    let mut hosts: Vec<_> = servers.into_iter().filter(|d| !d.pending_unpair).map(paired).collect();
    let desktops = computers
        .into_iter()
        .filter(|d| !d.pending_unpair && !hosts.iter().any(|h| h.id == d.id()))
        .map(paired)
        .collect();
    // An unreadable ssh.json hides only the SSH servers, never the paired desktops and hosts;
    // saving refuses to overwrite it, so the file is kept for a fixed build.
    for profile in ssh::profiles(&app).unwrap_or_default() {
        hosts.push(entry(profile.id(), profile.name(), Transport::Ssh));
    }
    Ok(PhoneStatus { desktops, hosts, connected: !routes.is_empty() })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneLink {
    peer: String,
    relayed: bool,
    rtt_ms: u64,
}

/// Reads the selected iroh path without sending a probe.
#[tauri::command]
fn phone_link(phone: State<'_, Phone>, connection: u64) -> Option<PhoneLink> {
    phone.connection(connection)?.link_status()
}

fn ticket(code: &str) -> Reply<ide_pair::Ticket> {
    ide_pair::Ticket::decode(code.trim()).map_err(|_| failure("invalidInput", "this is not an OpenIDEA pairing code"))
}

#[tauri::command]
fn phone_pair_preview(phone: State<'_, Phone>, code: String) -> Reply<Value> {
    let ticket = ticket(&code)?;
    let name = phone.pairing_name(&ticket.addr)?;
    Ok(json!({ "name": ticket.desktop, "id": ticket.addr.id.to_string(), "deviceName": name }))
}

/// Pairs with the desktop or remote host whose code the user scanned or pasted.
#[tauri::command]
async fn phone_pair(app: AppHandle, phone: State<'_, Phone>, code: String, device_name: String) -> Reply<PhoneSession> {
    let ticket = ticket(&code)?;
    let name = device_name.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(failure("invalidDeviceName", "Invalid device name."));
    }
    let desktop = PairedDesktop { device_name: name.to_owned(), ..PairedDesktop::new(ticket.desktop, ticket.addr) };
    connect(&app, &phone, Destination::Iroh(&desktop, Some(&ticket.code), Computers)).await
}

/// Connects to a saved route by id, never by a desktop's SSH configuration name.
#[tauri::command]
async fn phone_connect(
    app: AppHandle,
    phone: State<'_, Phone>,
    desktop: String,
    start: Option<bool>,
) -> Reply<PhoneSession> {
    if let Some(session) = phone.connected(&desktop) {
        return Ok(session);
    }
    for list in [Servers, Computers] {
        if let Some(saved) = phone.saved(list)?.find(|d| d.id() == desktop) {
            return connect(&app, &phone, Destination::Iroh(&saved, None, list)).await;
        }
    }
    let profile = ssh::profiles(&app)?
        .into_iter()
        .find(|p| p.id() == desktop)
        .ok_or_else(|| failure("notFound", "this device is not saved on this phone"))?;
    connect(&app, &phone, Destination::Ssh(&profile, start == Some(true))).await
}

/// Saves a host the desktop let this phone reach directly (`mobile_host_allow`'s answer).
#[tauri::command]
async fn phone_host_save(
    phone: State<'_, Phone>,
    name: String,
    addr: Value,
    pairing_id: Option<String>,
) -> Reply<String> {
    let addr: iroh::EndpointAddr = serde_json::from_value(addr).map_err(|e| failure("invalidInput", e))?;
    let id = addr.id.to_string();
    let _one = phone.connecting.lock().await;
    let host = PairedDesktop { pairing_id: pairing_id.unwrap_or_default(), ..PairedDesktop::new(name, addr) };
    phone.remember_allowed_host(host)?;
    Ok(id)
}

#[tauri::command]
fn phone_cancel_connect(phone: State<'_, Phone>) {
    let _ = phone.cancel_connect.send(None);
}

#[tauri::command]
async fn phone_network_change(phone: State<'_, Phone>) -> Reply<()> {
    phone.refresh_network().await;
    Ok(())
}

/// Leave the transport immediately, even when the peer cannot acknowledge a close.
/// Leaving one connection cancels only a pending attempt to the same destination.
#[tauri::command]
fn phone_disconnect(phone: State<'_, Phone>, connection: Option<u64>, desktop: Option<String>) {
    if connection.is_none() || desktop.is_some() {
        let _ = phone.cancel_connect.send(desktop.filter(|_| connection.is_some()));
    }
    phone.disconnect(connection);
}

#[tauri::command]
async fn phone_forget(app: AppHandle, phone: State<'_, Phone>, desktop: String) -> Reply<()> {
    let _one = phone.connecting.lock().await;
    let pending = if desktop.starts_with("ssh:") {
        ssh::forget(&app, &desktop)?;
        None
    } else {
        Some(phone.queue_unpair(&desktop)?)
    };
    phone.drop_route(&desktop);
    if let Some(request) = pending {
        request.start(app, true);
    }
    Ok(())
}

/// Discard the old workbench callbacks on switch.
#[tauri::command]
fn phone_release_channels(phone: State<'_, Phone>, connection: u64, view: u32) {
    if let Some(c) = phone.connection(connection) {
        c.channels.lock().retain(|_, stream| stream.view != view);
    }
}

#[tauri::command]
async fn remote_invoke(
    phone: State<'_, Phone>,
    connection: u64,
    view: u32,
    cmd: String,
    args: String,
    on_channel: Channel<ChannelFrame>,
) -> Result<String, Value> {
    let c = phone
        .connection(connection)
        .ok_or_else(|| json!({ "kind": "unavailable", "message": "not connected to this host" }))?;
    let mut args: Value =
        serde_json::from_str(&args).map_err(|e| json!({ "kind": "invalidInput", "message": e.to_string() }))?;
    let mut allocated = Vec::new();
    if let Value::Object(map) = &mut args {
        for v in map.values_mut() {
            if let Some(id) = v.get("$channel").and_then(Value::as_u64) {
                let own = c.next_channel.fetch_add(1, Ordering::Relaxed);
                c.channels.lock().insert(own, Stream { channel: on_channel.clone(), id, view });
                allocated.push(own);
                *v = json!({ "$channel": own });
            }
        }
    }
    let call = json!({ "window": format!("{}{view}", c.scope), "cmd": cmd, "args": args });
    let response = c.peer.request::<_, Value>("invoke", call, None).await;
    if response.is_err() && !allocated.is_empty() {
        let mut streams = c.channels.lock();
        for id in allocated {
            streams.remove(&id);
        }
    }
    if cmd == "close_project" && response.is_ok() {
        c.channels.lock().retain(|_, stream| stream.view != view);
    }
    match response {
        Ok(value) => Ok(value.to_string()),
        // The desktop's `IdeError` is the JSON-RPC error's message.
        Err(ide_jsonrpc::RpcError::Server { message, .. }) => {
            Err(serde_json::from_str(&message).unwrap_or_else(|_| json!({ "kind": "protocol", "message": message })))
        }
        Err(e) => Err(json!({ "kind": "unavailable", "message": e.to_string() })),
    }
}

/// Triggers subtle native haptic feedback on mobile devices (respecting system preferences).
#[tauri::command]
async fn phone_haptic(app: AppHandle, kind: String) -> Reply<()> {
    #[cfg(target_os = "android")]
    {
        use tauri::plugin::PluginHandle;
        app.state::<PluginHandle<tauri::Wry>>()
            .run_mobile_plugin_async("haptic", json!({ "kind": kind }))
            .await
            .map_err(|e| failure("unavailable", e))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, kind);
        Ok(())
    }
}

/// Matches Android's native system bars to the workbench theme.
#[tauri::command]
async fn phone_system_bars(app: AppHandle, color: [u8; 3]) -> Reply<()> {
    #[cfg(target_os = "android")]
    {
        use tauri::plugin::PluginHandle;
        app.state::<PluginHandle<tauri::Wry>>()
            .run_mobile_plugin_async("setColor", json!({ "color": color }))
            .await
            .map_err(|e| failure("unavailable", e))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, color);
        Ok(())
    }
}

#[cfg(target_os = "android")]
fn system_bars_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("system-bars")
        .setup(|app, api| {
            app.manage(api.register_android_plugin("ai.l0ng.openidea.mobile", "SystemBarsPlugin")?);
            Ok(())
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // iOS keeps no stderr: a panic's message goes to a file in the app's temporary directory.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        if let Ok(mut f) =
            std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("panic.txt"))
        {
            let _ = writeln!(f, "{info}");
        }
        default_hook(info);
    }));
    // HTTPS clients (iroh's relays) need a process-wide crypto provider.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let builder = ssh::install(tauri::Builder::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(system_bars_plugin());
    // Pairing by QR code: the camera reads the code the desktop shows.
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    builder
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(Phone::new(&data));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            phone_status,
            phone_link,
            phone_pair_preview,
            phone_pair,
            phone_connect,
            phone_cancel_connect,
            phone_network_change,
            phone_disconnect,
            phone_forget,
            phone_host_save,
            phone_release_channels,
            ssh::phone_ssh_info,
            ssh::phone_ssh_probe,
            ssh::phone_ssh_pair,
            remote_invoke,
            phone_system_bars,
            phone_haptic,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the OpenIDEA phone app");
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::address_lookup::memory::MemoryLookup;

    fn desktop(name: &str) -> PairedDesktop {
        PairedDesktop::new(name.into(), iroh::EndpointAddr::new(iroh::SecretKey::generate().public()))
    }

    #[test]
    fn name_suggestions_survive_restart_and_do_not_share_edits_with_another_host() {
        let dir = tempfile::tempdir().unwrap();
        let laptop = desktop("Studio");
        let server = desktop("Build");
        let first = Phone::new(dir.path());
        let suggestion = first.pairing_name(&laptop.addr).unwrap();
        let (alias, kind) = suggestion.split_once(" · ").unwrap();
        assert_eq!(alias.split_whitespace().count(), 2);
        assert_eq!(kind, device_type());
        assert!(!first.has_endpoint());
        first.remember_desktop(PairedDesktop { device_name: "My phone".into(), ..laptop.clone() }).unwrap();
        let restarted = Phone::new(dir.path());
        assert_eq!(restarted.pairing_name(&laptop.addr).unwrap(), "My phone");
        assert_eq!(restarted.pairing_name(&server.addr).unwrap(), suggestion);
    }

    #[test]
    fn allowing_a_scanned_host_keeps_one_entry_under_its_ssh_alias() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let host = desktop("box");
        phone.remember_paired_host(host.clone()).unwrap();
        phone.remember_allowed_host(PairedDesktop { name: "ssh-123".into(), ..host.clone() }).unwrap();
        let hosts = phone.records(Servers).unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id(), host.id());
        assert_eq!(hosts[0].name, "ssh-123");
    }

    #[test]
    fn scanned_hosts_keep_ssh_aliases_and_do_not_replace_namesakes() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let original = desktop("box");
        phone.save_records(Servers, std::slice::from_ref(&original)).unwrap();
        let other = desktop("box");
        let name = phone.remember_paired_host(other.clone()).unwrap();
        assert_ne!(name, "box");
        assert_eq!(phone.saved(Servers).unwrap().find(|h| h.name == name).unwrap().id(), other.id());
        assert_eq!(
            phone.remember_paired_host(PairedDesktop { name: "new".into(), ..original.clone() }).unwrap(),
            "box"
        );
        assert_eq!(phone.saved(Servers).unwrap().find(|h| h.name == "box").unwrap().id(), original.id());
        assert_eq!(phone.saved(Servers).unwrap().count(), 2);
        assert_eq!(phone.saved(Computers).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn relay_config_cached_custom_endpoint_cannot_report_success_when_relay_is_unreachable() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let unreachable = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", unreachable.local_addr().unwrap());
        let policy = ide_pair::RelaySettings::parse(&url, true).unwrap();
        // Inject a cached strict-mode endpoint with the configured relay offline.
        let endpoint = policy
            .endpoint_builder(iroh::SecretKey::generate())
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let generation = phone.set_endpoint(endpoint.clone()).await;
        phone.endpoint.lock().await.as_mut().unwrap().custom_only = true;
        let failure = phone.endpoint_with_state().await.unwrap_err();
        assert!(failure.message.contains("no configured custom relay is reachable"));
        let slot = phone.endpoint.lock().await;
        assert_eq!(slot.as_ref().unwrap().generation, generation, "must not create a default fallback endpoint");
        assert!(slot.as_ref().unwrap().custom_only);
        drop(slot);
        endpoint.close().await;
    }

    #[test]
    fn the_configured_relays_are_parsed_and_invalid_ones_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        // Without relays.json, pairing falls back to the built-in relay.
        assert_eq!(
            phone.relays().unwrap(),
            ide_pair::RelaySettings::Default(vec![ide_pair::OPENIDEA_RELAY.parse().unwrap()])
        );
        std::fs::write(&phone.relays_file, r#"["https://relay.example.net", "not-a-url"]"#).unwrap();
        let ide_pair::RelaySettings::Default(relays) = phone.relays().unwrap() else { panic!("legacy mode") };
        assert_eq!(relays.len(), 1);
        assert_eq!(relays[0].to_string(), "https://relay.example.net/");
        std::fs::write(&phone.relays_file, r#"{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":true}"#)
            .unwrap();
        assert!(matches!(phone.relays().unwrap(), ide_pair::RelaySettings::CustomOnly(_)));
        std::fs::write(&phone.relays_file, r#"{"relayUrls":["not-a-url"],"useOnlyCustomRelays":true}"#).unwrap();
        assert!(phone.relays().is_err());
    }

    #[test]
    fn the_desktop_paired_before_several_desktops_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let old = desktop("Laptop");
        let legacy = json!({ "name": old.name, "addr": old.addr });
        std::fs::write(&phone.legacy_desktop_file, serde_json::to_vec(&legacy).unwrap()).unwrap();
        assert_eq!(phone.saved(Computers).unwrap().map(|d| d.id()).collect::<Vec<_>>(), vec![old.id()]);

        phone.remember_desktop(desktop("Mac mini")).unwrap();
        assert_eq!(phone.saved(Computers).unwrap().map(|d| d.name).collect::<Vec<_>>(), ["Mac mini", "Laptop"]);
        assert!(!phone.legacy_desktop_file.exists());
    }

    #[test]
    fn a_desktop_used_again_moves_first_under_its_new_name() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let laptop = desktop("Laptop");
        phone.remember_desktop(laptop.clone()).unwrap();
        phone.remember_desktop(desktop("Mac mini")).unwrap();
        phone.remember_desktop(PairedDesktop { name: "Work Laptop".into(), ..laptop.clone() }).unwrap();
        assert_eq!(phone.saved(Computers).unwrap().map(|d| d.name).collect::<Vec<_>>(), ["Work Laptop", "Mac mini"]);
        assert_eq!(phone.saved(Computers).unwrap().find(|d| d.id() == laptop.id()).unwrap().name, "Work Laptop");
    }

    #[test]
    fn identically_named_servers_do_not_overwrite_one_another() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let one = desktop("devbox");
        let two = desktop("devbox");
        phone.remember_allowed_host(one.clone()).unwrap();
        phone.remember_allowed_host(two.clone()).unwrap();
        phone.remember_allowed_host(PairedDesktop { name: "renamed".into(), ..one.clone() }).unwrap();
        assert_eq!(phone.saved(Servers).unwrap().map(|d| d.id()).collect::<Vec<_>>(), [one.id(), two.id()]);
        assert_eq!(phone.saved(Servers).unwrap().next().unwrap().name, "renamed");
    }

    #[tokio::test]
    async fn disconnect_releases_pending_commands_without_forgetting_the_desktop() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let server = ide_pair::bind_local(true).await;
        let client = ide_pair::bind_local(false).await;
        let saved = PairedDesktop::new("Laptop".into(), server.addr());
        phone.remember_desktop(saved.clone()).unwrap();
        let (link, server_link) = tokio::join!(client.connect(saved.addr.clone(), ide_pair::ALPN), async {
            server.accept().await.unwrap().await.unwrap()
        });
        let link = link.unwrap();
        let (send, recv) = link.open_bi().await.unwrap();
        let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
        phone.connections.lock().insert(
            saved.id(),
            Arc::new(Connection {
                link: Link::Iroh(link),
                peer: peer.clone(),
                scope: String::new(),
                session: PhoneSession {
                    connection: 2,
                    transport: Transport::Iroh,
                    id: saved.id(),
                    desktop: saved.name.clone(),
                    host: false,
                    commands: vec![],
                    os: String::new(),
                    home: String::new(),
                },
                channels: Channels::default(),
                next_channel: AtomicU64::new(1),
            }),
        );
        let request = peer.request::<_, Value>("invoke", json!({}), None);
        tokio::pin!(request);
        tokio::select! {
            _ = &mut request => panic!("server hasn't replied"),
            streams = server_link.accept_bi() => {
                let _streams = streams.unwrap();
                phone.disconnect(Some(1));
                assert!(phone.connected(&saved.id()).is_some());
                assert!(phone.connection(1).is_none());
                phone.disconnect(Some(2));
                assert!(phone.connection(2).is_none());
                assert!(phone.saved(Computers).unwrap().any(|d| d.id() == saved.id()));
                assert!(tokio::time::timeout(Duration::from_secs(2), request).await.unwrap().is_err());
            }
        }
    }

    #[tokio::test]
    async fn reconnect_prefers_the_discovered_relay_and_preserves_direct_hints() {
        let id = iroh::SecretKey::generate().public();
        let direct = "127.0.0.1:12345".parse().unwrap();
        let old = "https://old.example.com".parse().unwrap();
        let new: iroh::RelayUrl = "https://new.example.com".parse().unwrap();
        let saved = iroh::EndpointAddr::new(id).with_ip_addr(direct).with_relay_url(old);
        let lookup = MemoryLookup::from_endpoint_info([iroh::EndpointAddr::new(id).with_relay_url(new.clone())]);
        let endpoint = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Disabled)
            .address_lookup(lookup)
            .bind()
            .await
            .unwrap();

        let refreshed = refresh_desktop_addr(&endpoint, &saved).await;
        assert_eq!(refreshed.id, id);
        assert_eq!(refreshed.ip_addrs().copied().collect::<Vec<_>>(), vec![direct]);
        assert_eq!(refreshed.relay_urls().collect::<Vec<_>>(), vec![&new]);
        endpoint.close().await;
    }

    #[tokio::test]
    async fn handshake_survives_slow_relay_startup_past_ten_seconds() {
        let server = ide_pair::bind_local(true).await;
        let server_addr = *server.addr().ip_addrs().next().expect("server loopback addr");
        let proxy = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy.local_addr().unwrap();
        let relay_delay = Duration::from_secs(11);
        let forwarder = tokio::spawn(async move {
            let mut client_addr = None;
            let mut held_initial = None;
            let mut buf = [0u8; 4096];
            let release = tokio::time::sleep(relay_delay);
            tokio::pin!(release);
            // Hold client Initials until `relay_delay` elapses, simulating a slow relay dial.
            loop {
                tokio::select! {
                    _ = &mut release => break,
                    res = proxy.recv_from(&mut buf) => {
                        let Ok((n, from)) = res else { return };
                        if from != server_addr {
                            client_addr = Some(from);
                            held_initial = Some(buf[..n].to_vec());
                        }
                    }
                }
            }
            if let Some(pkt) = held_initial {
                let _ = proxy.send_to(&pkt, server_addr).await;
            }
            while let Ok((n, from)) = proxy.recv_from(&mut buf).await {
                if from == server_addr {
                    if let Some(client) = client_addr {
                        let _ = proxy.send_to(&buf[..n], client).await;
                    }
                } else {
                    client_addr = Some(from);
                    let _ = proxy.send_to(&buf[..n], server_addr).await;
                }
            }
        });

        let client = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Disabled)
            .transport_config(phone_transport_config())
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let via_proxy = iroh::EndpointAddr::new(server.id()).with_ip_addr(proxy_addr);
        let accept = tokio::spawn(async move { server.accept().await.unwrap().await.unwrap() });
        let conn =
            client.connect(via_proxy, ide_pair::ALPN).await.expect("handshake should survive an 11s relay stall");
        let server_conn = accept.await.unwrap();
        conn.close(0u32.into(), b"done");
        server_conn.close(0u32.into(), b"done");
        forwarder.abort();
        client.close().await;
    }

    #[derive(Debug)]
    struct RejectConnect;

    impl iroh::endpoint::EndpointHooks for RejectConnect {
        async fn before_connect<'a>(
            &'a self,
            _remote_addr: &'a iroh::EndpointAddr,
            _alpn: &'a [u8],
        ) -> iroh::endpoint::BeforeConnectOutcome {
            iroh::endpoint::BeforeConnectOutcome::Reject
        }
    }

    async fn bind_failing_local() -> iroh::Endpoint {
        iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Disabled)
            .hooks(RejectConnect)
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn refresh_network_retires_idle_endpoint_and_preserves_active_connection() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        phone.refresh_network().await;
        assert!(!phone.has_endpoint());

        let idle = ide_pair::bind_local(false).await;
        phone.set_endpoint(idle.clone()).await;
        phone.refresh_network().await;
        assert!(!phone.has_endpoint());
        tokio::time::timeout(Duration::from_secs(2), idle.closed()).await.unwrap();

        let server = ide_pair::bind_local(true).await;
        let active = ide_pair::bind_local(false).await;
        phone.set_endpoint(active.clone()).await;
        let (link, server_link) = tokio::join!(active.connect(server.addr(), ide_pair::ALPN), async {
            server.accept().await.unwrap().await.unwrap()
        });
        let link = link.unwrap();
        let (send, recv) = link.open_bi().await.unwrap();
        let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
        phone.connections.lock().insert(
            server.id().to_string(),
            Arc::new(Connection {
                link: Link::Iroh(link),
                peer,
                scope: String::new(),
                session: PhoneSession {
                    connection: 1,
                    transport: Transport::Iroh,
                    id: server.id().to_string(),
                    desktop: "Laptop".into(),
                    host: false,
                    commands: vec![],
                    os: String::new(),
                    home: String::new(),
                },
                channels: Channels::default(),
                next_channel: AtomicU64::new(1),
            }),
        );

        phone.refresh_network().await;
        assert!(phone.has_endpoint());
        assert!(!active.is_closed());

        phone.disconnect(None);
        server_link.close(0u32.into(), b"done");
        active.close().await;
        server.close().await;
    }

    #[tokio::test]
    async fn dial_iroh_rebinds_and_recovers_after_stale_cached_endpoint_fails() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let server = ide_pair::bind_local(true).await;
        let stale = bind_failing_local().await;
        let fresh = ide_pair::bind_local(false).await;
        let fresh_id = fresh.id();
        phone.set_endpoint(stale.clone()).await;
        phone.test_endpoints.lock().push_back(fresh);

        let accepting = server.clone();
        let accept = tokio::spawn(async move { accepting.accept().await.unwrap().await.unwrap() });
        let mut cancel = Cancel::new(&phone, server.id().to_string());
        let (used, link, _) = dial_iroh(&phone, &server.addr(), false, &mut cancel)
            .await
            .expect("dial_iroh should rebind a stale idle endpoint and succeed");
        let server_link = accept.await.unwrap();
        assert_eq!(used.id(), fresh_id);
        assert_eq!(server_link.remote_id(), fresh_id);
        tokio::time::timeout(Duration::from_secs(2), stale.closed()).await.unwrap();

        link.close(0u32.into(), b"done");
        server_link.close(0u32.into(), b"done");
        used.close().await;
        server.close().await;
    }

    #[tokio::test]
    async fn dial_iroh_keeps_shared_endpoint_when_another_iroh_session_is_live() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let live_server = ide_pair::bind_local(true).await;
        let live_client = ide_pair::bind_local(false).await;
        let (live_link, live_server_link) =
            tokio::join!(live_client.connect(live_server.addr(), ide_pair::ALPN), async {
                live_server.accept().await.unwrap().await.unwrap()
            });
        let live_link = live_link.unwrap();
        let (send, recv) = live_link.open_bi().await.unwrap();
        let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
        phone.connections.lock().insert(
            live_server.id().to_string(),
            Arc::new(Connection {
                link: Link::Iroh(live_link),
                peer,
                scope: String::new(),
                session: PhoneSession {
                    connection: 1,
                    transport: Transport::Iroh,
                    id: live_server.id().to_string(),
                    desktop: "Live".into(),
                    host: false,
                    commands: vec![],
                    os: String::new(),
                    home: String::new(),
                },
                channels: Channels::default(),
                next_channel: AtomicU64::new(1),
            }),
        );

        let shared = bind_failing_local().await;
        let shared_id = shared.id();
        let unused_fresh = ide_pair::bind_local(false).await;
        phone.set_endpoint(shared.clone()).await;
        phone.test_endpoints.lock().push_back(unused_fresh.clone());

        let target = ide_pair::EndpointAddr::new(iroh::SecretKey::generate().public());
        let mut cancel = Cancel::new(&phone, target.id.to_string());
        let result = dial_iroh(&phone, &target, false, &mut cancel).await;
        assert!(result.is_err());
        assert!(!shared.is_closed());
        assert_eq!(phone.endpoint().await.unwrap().id(), shared_id);

        phone.disconnect(None);
        live_server_link.close(0u32.into(), b"done");
        live_client.close().await;
        live_server.close().await;
        shared.close().await;
        unused_fresh.close().await;
    }
}

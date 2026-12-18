//! OpenIDEA on a phone: the workbench UI as a client of a paired desktop's backend.
//!
//! The phone runs no language servers, terminals or agents itself. It pairs with a desktop
//! over iroh (`ide_pair`) and sends each command of its window to that desktop as an
//! `invoke` (the remote development protocol of `ide_host::rpc`), in the desktop window
//! `mobile-<device>-<label>`. Events and streamed values for that window come back as
//! notifications and go to the webview the way the desktop's own reach its windows.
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
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// What the frontend listens to for backend events (`src/platform/ipc.ts`).
const IDE_EVENT: &str = "ide://event";
/// Sent to the webview when the connection to the desktop drops.
const DISCONNECTED_EVENT: &str = "phone://disconnected";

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

/// A desktop this phone pairs with, or a host it reaches directly: how to reach it and its name.
#[derive(Clone, Serialize, Deserialize)]
struct PairedDesktop {
    name: String,
    addr: iroh::EndpointAddr,
}

impl PairedDesktop {
    fn id(&self) -> String {
        self.addr.id.to_string()
    }
}

/// A paired desktop as the frontend lists it.
#[derive(Serialize)]
struct DesktopEntry {
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneStatus {
    /// The paired desktops, the one used last first; empty before pairing.
    desktops: Vec<DesktopEntry>,
    /// The hosts the phone reaches directly, by name.
    hosts: Vec<String>,
    connected: bool,
    /// How the connection reaches the desktop: each path's address and round trip, `*` = in use.
    paths: Vec<String>,
}

/// A connection to the desktop, as the frontend sees it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneSession {
    /// The desktop's (or host's) endpoint id.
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

type Channels = Arc<Mutex<HashMap<u64, (Channel<ChannelFrame>, u64)>>>;

struct Connection {
    link: iroh::endpoint::Connection,
    peer: Peer,
    /// The prefix of this phone's windows on the desktop.
    scope: String,
    session: PhoneSession,
    channels: Channels,
    next_channel: AtomicU64,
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
    endpoint: tokio::sync::OnceCell<iroh::Endpoint>,
    connection: Mutex<Option<Arc<Connection>>>,
    /// One connection attempt at a time.
    connecting: tokio::sync::Mutex<()>,
    cancel_connect: tokio::sync::watch::Sender<()>,
}

impl Phone {
    /// The relay URLs the user configured, parsed; invalid ones are skipped. With no
    /// `relays.json` (or nothing usable in it), pairs through the built-in relay.
    fn relays(&self) -> Vec<iroh::RelayUrl> {
        let urls: Vec<String> =
            std::fs::read(&self.relays_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        ide_pair::configured_relays(&urls.join(","))
    }

    async fn endpoint(&self) -> Reply<&iroh::Endpoint> {
        self.endpoint
            .get_or_try_init(|| async {
                let key = ide_pair::load_or_create_key(&self.key_file).map_err(|e| failure("io", e))?;
                // Some webviews never report going offline. Bound a silent link without
                // imposing a deadline on long-running commands over a healthy connection.
                let transport = iroh::endpoint::QuicTransportConfig::builder()
                    .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10_000).into()))
                    .build();
                ide_pair::endpoint_builder(key, &self.relays())
                    .transport_config(transport)
                    .bind()
                    .await
                    .map_err(|e| failure("unavailable", e))
            })
            .await
    }

    /// The paired desktops, the one used last first.
    fn desktops(&self) -> Vec<PairedDesktop> {
        if let Ok(bytes) = std::fs::read(&self.desktops_file) {
            return serde_json::from_slice(&bytes).unwrap_or_default();
        }
        std::fs::read(&self.legacy_desktop_file)
            .ok()
            .and_then(|b| serde_json::from_slice::<PairedDesktop>(&b).ok())
            .into_iter()
            .collect()
    }

    fn desktop(&self, id: &str) -> Option<PairedDesktop> {
        self.desktops().into_iter().find(|d| d.id() == id)
    }

    fn save_desktops(&self, desktops: &[PairedDesktop]) -> Reply<()> {
        write_json(&self.desktops_file, desktops)?;
        match std::fs::remove_file(&self.legacy_desktop_file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(failure("io", e)),
            _ => Ok(()),
        }
    }

    /// Saves `desktop` (replacing an entry with the same id) as the one used last.
    fn remember_desktop(&self, desktop: PairedDesktop) -> Reply<()> {
        let mut desktops = self.desktops();
        let id = desktop.id();
        desktops.retain(|d| d.id() != id);
        desktops.insert(0, desktop);
        self.save_desktops(&desktops)
    }

    fn hosts(&self) -> Vec<PairedDesktop> {
        std::fs::read(&self.hosts_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn host(&self, name: &str) -> Option<PairedDesktop> {
        self.hosts().into_iter().find(|h| h.name == name)
    }

    fn save_hosts(&self, hosts: &[PairedDesktop]) -> Reply<()> {
        write_json(&self.hosts_file, hosts)
    }

    fn remember_allowed_host(&self, name: String, addr: iroh::EndpointAddr) -> Reply<()> {
        let mut hosts = self.hosts();
        hosts.retain(|h| h.name != name && h.addr.id != addr.id);
        hosts.push(PairedDesktop { name, addr });
        self.save_hosts(&hosts)
    }

    /// Keep an existing SSH alias, and never replace a different host with the same name.
    fn remember_paired_host(&self, mut paired: PairedDesktop) -> Reply<String> {
        let mut hosts = self.hosts();
        if let Some(saved) = hosts.iter_mut().find(|h| h.addr.id == paired.addr.id) {
            saved.addr = paired.addr;
            let name = saved.name.clone();
            self.save_hosts(&hosts)?;
            return Ok(name);
        }
        let base = paired.name.clone();
        let mut suffix = 2;
        while hosts.iter().any(|h| h.name == paired.name) {
            paired.name = format!("{base} ({suffix})");
            suffix += 1;
        }
        let name = paired.name.clone();
        hosts.push(paired);
        self.save_hosts(&hosts)?;
        Ok(name)
    }

    fn current(&self) -> Option<Arc<Connection>> {
        self.connection.lock().clone()
    }

    fn disconnect(&self) {
        let mut slot = self.connection.lock();
        self.cancel_connect.send_replace(());
        if let Some(c) = slot.take() {
            c.link.close(0u32.into(), b"disconnected");
        }
    }
}

fn write_json<T: Serialize + ?Sized>(file: &std::path::Path, value: &T) -> Reply<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| failure("io", e))?;
    }
    std::fs::write(file, serde_json::to_vec(value).unwrap_or_default()).map_err(|e| failure("io", e))
}

fn device_name() -> String {
    if cfg!(target_os = "ios") {
        "iPhone".into()
    } else if cfg!(target_os = "android") {
        "Android phone".into()
    } else {
        "Phone".into()
    }
}

/// Window events and streamed values from the desktop.
struct FromDesktop {
    app: AppHandle,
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
    fn on_notification(&self, method: &str, params: Value) {
        match method {
            "event" => {
                let Ok(m) = serde_json::from_value::<EventMessage>(params) else { return };
                let label = m.window.as_deref().and_then(|w| w.strip_prefix(&self.scope));
                let _ = match label {
                    Some(label) => self.app.emit_to(label, IDE_EVENT, m.event),
                    None => self.app.emit(IDE_EVENT, m.event),
                };
            }
            "recentProjectsChanged" => {
                let _ = self.app.emit("phone://recent-projects-changed", ());
            }
            "channel" => {
                let Ok(m) = serde_json::from_value::<ChannelMessage>(params) else { return };
                if let Some((channel, id)) = self.channels.lock().get(&m.id).cloned() {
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
                fresh
            }
        },
        fresh = &mut lookup => {
            if fresh == *saved { return Ok((cached.await.map_err(unavailable)?, fresh)); }
            fresh
        }
    };
    Ok((connect(fresh.clone()).await.map_err(unavailable)?, fresh))
}

/// Connects to `desktop` (a host, with `host`), pairing with `code` the first time, and makes it
/// the current connection.
async fn connect(
    app: &AppHandle,
    phone: &Phone,
    desktop: &PairedDesktop,
    code: Option<&str>,
    host: bool,
) -> Reply<PhoneSession> {
    let attempt = phone.cancel_connect.subscribe();
    let mut cancelled = attempt.clone();
    tokio::select! {
        biased;
        _ = cancelled.changed() => Err(failure("cancelled", "connection cancelled")),
        result = establish(app, phone, desktop, code, host, attempt) => result,
    }
}

async fn establish(
    app: &AppHandle,
    phone: &Phone,
    desktop: &PairedDesktop,
    code: Option<&str>,
    host: bool,
    attempt: tokio::sync::watch::Receiver<()>,
) -> Reply<PhoneSession> {
    let _one = phone.connecting.lock().await;
    let endpoint = phone.endpoint().await?;
    let (link, addr) = dial(endpoint, &desktop.addr, code.is_none()).await?;
    let (connection, welcome, send, recv) = ide_pair::hello(link, &device_name(), code).await.map_err(|e| match e {
        ide_pair::PairError::Refused(m) => failure("permissionDenied", m),
        e => failure("unavailable", e),
    })?;
    let id = endpoint.id().to_string();
    let scope = ide_pair::scope_for(&id);
    let channels = Channels::default();
    let handler = Arc::new(FromDesktop { app: app.clone(), scope: scope.clone(), channels: channels.clone() });
    let peer = Peer::connect(recv, send, handler);
    #[derive(Deserialize)]
    struct ServerInfo {
        os: String,
        home: String,
    }
    let (info, commands): (ServerInfo, Vec<String>) =
        tokio::try_join!(peer.request("initialize", json!({}), None), peer.request("commands", json!({}), None),)
            .map_err(|e| failure("unavailable", e))?;
    // A scanned code can come from openidea-server itself, without a paired desktop.
    let name = if host { desktop.name.clone() } else { welcome.desktop };
    let host = host || (code.is_some() && commands.iter().any(|cmd| cmd == "host_instance"));
    let mut session = PhoneSession { id: desktop.id(), desktop: name, host, commands, os: info.os, home: info.home };
    let current = {
        let mut slot = phone.connection.lock();
        // A cancellation can race the last poll of the handshake.
        if attempt.has_changed().unwrap_or(true) {
            connection.close(0u32.into(), b"cancelled");
            return Err(failure("cancelled", "connection cancelled"));
        }
        if code.is_some() {
            let paired = PairedDesktop { name: session.desktop.clone(), addr: addr.clone() };
            if host {
                session.desktop = phone.remember_paired_host(paired)?;
            } else {
                phone.remember_desktop(paired)?;
            }
        }
        let current = Arc::new(Connection {
            link: connection,
            peer: peer.clone(),
            scope,
            session: session.clone(),
            channels,
            next_channel: AtomicU64::new(1),
        });
        if let Some(old) = slot.replace(current.clone()) {
            old.link.close(0u32.into(), b"replaced");
        }
        current
    };
    let watching = app.clone();
    tauri::async_runtime::spawn(async move {
        peer.closed().await;
        let phone = watching.state::<Phone>();
        let mut slot = phone.connection.lock();
        if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &current)) {
            *slot = None;
            drop(slot);
            let _ = watching.emit(DISCONNECTED_EVENT, ());
        }
    });
    if host {
        if code.is_none() && addr != desktop.addr {
            let mut hosts = phone.hosts();
            if let Some(saved) = hosts.iter_mut().find(|h| h.name == desktop.name) {
                saved.addr = addr;
                let _ = phone.save_hosts(&hosts);
            }
        }
    } else if code.is_none() {
        // The desktop goes first in the list, under its current name and address.
        let _ = phone.remember_desktop(PairedDesktop { name: session.desktop.clone(), addr });
    }
    Ok(session)
}

#[tauri::command]
fn phone_status(phone: State<'_, Phone>) -> PhoneStatus {
    let current = phone.current();
    let paths = current
        .as_ref()
        .map(|c| {
            c.link
                .paths()
                .iter()
                .map(|p| {
                    let mark = if p.is_selected() { "*" } else { " " };
                    format!("{mark} {:?} {}ms", p.remote_addr(), p.rtt().as_millis())
                })
                .collect()
        })
        .unwrap_or_default();
    PhoneStatus {
        desktops: phone.desktops().into_iter().map(|d| DesktopEntry { id: d.id(), name: d.name }).collect(),
        hosts: phone.hosts().into_iter().map(|h| h.name).collect(),
        connected: current.is_some(),
        paths,
    }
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
fn phone_link(phone: State<'_, Phone>) -> Option<PhoneLink> {
    let connection = phone.current()?;
    let paths = connection.link.paths();
    let path = paths.iter().find(|p| p.is_selected())?;
    Some(PhoneLink {
        peer: connection.session.desktop.clone(),
        relayed: path.is_relay(),
        rtt_ms: path.rtt().as_millis() as u64,
    })
}

/// Pairs with the desktop or remote host whose code the user scanned or pasted.
#[tauri::command]
async fn phone_pair(app: AppHandle, phone: State<'_, Phone>, code: String) -> Reply<PhoneSession> {
    let ticket = ide_pair::Ticket::decode(code.trim())
        .map_err(|_| failure("invalidInput", "this is not an OpenIDEA pairing code"))?;
    let desktop = PairedDesktop { name: ticket.desktop.clone(), addr: ticket.addr.clone() };
    connect(&app, &phone, &desktop, Some(&ticket.code), false).await
}

/// Connects to the paired desktop `desktop` (an id of `phone_status`) again.
#[tauri::command]
async fn phone_connect(app: AppHandle, phone: State<'_, Phone>, desktop: String) -> Reply<PhoneSession> {
    if let Some(c) = phone.current().filter(|c| !c.session.host && c.session.id == desktop) {
        return Ok(c.session.clone());
    }
    let saved =
        phone.desktop(&desktop).ok_or_else(|| failure("notFound", "this phone is not paired with that desktop"))?;
    connect(&app, &phone, &saved, None, false).await
}

/// Saves a host the desktop let this phone reach directly (`mobile_host_allow`'s answer).
#[tauri::command]
fn phone_host_save(phone: State<'_, Phone>, name: String, addr: Value) -> Reply<()> {
    let addr: iroh::EndpointAddr = serde_json::from_value(addr).map_err(|e| failure("invalidInput", e))?;
    phone.remember_allowed_host(name, addr)
}

/// Connects to a saved host directly (again).
#[tauri::command]
async fn phone_host_connect(app: AppHandle, phone: State<'_, Phone>, name: String) -> Reply<PhoneSession> {
    if let Some(c) = phone.current().filter(|c| c.session.host && c.session.desktop == name) {
        return Ok(c.session.clone());
    }
    let host = phone.host(&name).ok_or_else(|| failure("notFound", format!("{name} is not saved on this phone")))?;
    connect(&app, &phone, &host, None, true).await
}

/// Forgets a saved host, asking it to stop letting this phone in when it can be reached.
#[tauri::command]
async fn phone_host_forget(app: AppHandle, phone: State<'_, Phone>, name: String) -> Reply<()> {
    if let Some(host) = phone.host(&name) {
        let reached = match phone.current().filter(|c| c.session.host && c.session.desktop == name) {
            Some(c) => Some(c),
            None => connect(&app, &phone, &host, None, true).await.ok().and_then(|_| phone.current()),
        };
        if let Some(c) = reached {
            let device = phone.endpoint().await?.id().to_string();
            let call =
                json!({ "window": format!("{}main", c.scope), "cmd": "phone_revoke", "args": { "device": device } });
            let _ =
                tokio::time::timeout(Duration::from_secs(5), c.peer.request::<_, Value>("invoke", call, None)).await;
            if let Some(c) = phone.connection.lock().take() {
                c.link.close(0u32.into(), b"forgotten");
            }
        }
    }
    let mut hosts = phone.hosts();
    hosts.retain(|h| h.name != name);
    phone.save_hosts(&hosts)
}

/// Leave the transport immediately, even when the peer cannot acknowledge a close.
#[tauri::command]
fn phone_disconnect(phone: State<'_, Phone>) {
    phone.disconnect();
}

/// Forgets the paired desktop `desktop`, disconnecting from it when it is the current connection.
#[tauri::command]
fn phone_forget(phone: State<'_, Phone>, desktop: String) -> Reply<()> {
    let mut slot = phone.connection.lock();
    if slot.as_ref().is_some_and(|c| !c.session.host && c.session.id == desktop)
        && let Some(c) = slot.take()
    {
        c.link.close(0u32.into(), b"forgotten");
    }
    drop(slot);
    let mut desktops = phone.desktops();
    desktops.retain(|d| d.id() != desktop);
    phone.save_desktops(&desktops)
}

/// Runs `cmd` of this window on the desktop. `args` is the arguments' JSON text; streaming
/// arguments are `{ "$channel": id }`, their values arrive on `on_channel` tagged with the id.
#[tauri::command]
async fn remote_invoke(
    window: WebviewWindow,
    phone: State<'_, Phone>,
    cmd: String,
    args: String,
    on_channel: Channel<ChannelFrame>,
) -> Result<String, Value> {
    let c =
        phone.current().ok_or_else(|| json!({ "kind": "unavailable", "message": "not connected to the desktop" }))?;
    let mut args: Value =
        serde_json::from_str(&args).map_err(|e| json!({ "kind": "invalidInput", "message": e.to_string() }))?;
    if let Value::Object(map) = &mut args {
        for v in map.values_mut() {
            if let Some(id) = v.get("$channel").and_then(Value::as_u64) {
                let own = c.next_channel.fetch_add(1, Ordering::Relaxed);
                c.channels.lock().insert(own, (on_channel.clone(), id));
                *v = json!({ "$channel": own });
            }
        }
    }
    let call = json!({ "window": format!("{}{}", c.scope, window.label()), "cmd": cmd, "args": args });
    match c.peer.request::<_, Value>("invoke", call, None).await {
        Ok(value) => Ok(value.to_string()),
        // The desktop's `IdeError` is the JSON-RPC error's message.
        Err(ide_jsonrpc::RpcError::Server { message, .. }) => {
            Err(serde_json::from_str(&message).unwrap_or_else(|_| json!({ "kind": "protocol", "message": message })))
        }
        Err(e) => Err(json!({ "kind": "unavailable", "message": e.to_string() })),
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
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(system_bars_plugin());
    // Pairing by QR code: the camera reads the code the desktop shows.
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    builder
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(Phone {
                key_file: data.join("phone.key"),
                legacy_desktop_file: data.join("desktop.json"),
                desktops_file: data.join("desktops.json"),
                hosts_file: data.join("hosts.json"),
                relays_file: data.join("relays.json"),
                endpoint: tokio::sync::OnceCell::new(),
                connection: Mutex::default(),
                connecting: tokio::sync::Mutex::new(()),
                cancel_connect: tokio::sync::watch::Sender::new(()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            phone_status,
            phone_link,
            phone_pair,
            phone_connect,
            phone_disconnect,
            phone_forget,
            phone_host_save,
            phone_host_connect,
            phone_host_forget,
            remote_invoke,
            phone_system_bars
        ])
        .run(tauri::generate_context!())
        .expect("error while running the OpenIDEA phone app");
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::address_lookup::memory::MemoryLookup;

    fn phone(dir: &std::path::Path) -> Phone {
        Phone {
            key_file: dir.join("phone.key"),
            legacy_desktop_file: dir.join("desktop.json"),
            desktops_file: dir.join("desktops.json"),
            hosts_file: dir.join("hosts.json"),
            relays_file: dir.join("relays.json"),
            endpoint: tokio::sync::OnceCell::new(),
            connection: Mutex::default(),
            connecting: tokio::sync::Mutex::new(()),
            cancel_connect: tokio::sync::watch::Sender::new(()),
        }
    }

    fn desktop(name: &str) -> PairedDesktop {
        PairedDesktop { name: name.into(), addr: iroh::EndpointAddr::new(iroh::SecretKey::generate().public()) }
    }

    #[test]
    fn allowing_a_scanned_host_keeps_one_entry_under_its_ssh_alias() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        let host = desktop("box");
        phone.remember_paired_host(host.clone()).unwrap();
        phone.remember_allowed_host("ssh-123".into(), host.addr.clone()).unwrap();
        assert_eq!(phone.hosts().len(), 1);
        assert_eq!(phone.host("ssh-123").unwrap().id(), host.id());
    }

    #[test]
    fn scanned_hosts_keep_ssh_aliases_and_do_not_replace_namesakes() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        let original = desktop("box");
        phone.save_hosts(std::slice::from_ref(&original)).unwrap();
        let other = desktop("box");
        let name = phone.remember_paired_host(other.clone()).unwrap();
        assert_ne!(name, "box");
        assert_eq!(phone.host(&name).unwrap().id(), other.id());
        assert_eq!(
            phone.remember_paired_host(PairedDesktop { name: "new".into(), ..original.clone() }).unwrap(),
            "box"
        );
        assert_eq!(phone.host("box").unwrap().id(), original.id());
        assert_eq!(phone.hosts().len(), 2);
        assert!(phone.desktops().is_empty());
    }

    #[test]
    fn the_configured_relays_are_parsed_and_invalid_ones_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        // Without relays.json, pairing falls back to the built-in relay.
        assert_eq!(phone.relays(), vec![ide_pair::OPENIDEA_RELAY.parse().unwrap()]);
        std::fs::write(&phone.relays_file, r#"["https://relay.example.net", "not-a-url"]"#).unwrap();
        let relays = phone.relays();
        assert_eq!(relays.len(), 1);
        assert_eq!(relays[0].to_string(), "https://relay.example.net/");
    }

    #[test]
    fn the_desktop_paired_before_several_desktops_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        let old = desktop("Laptop");
        std::fs::write(&phone.legacy_desktop_file, serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(phone.desktops().iter().map(PairedDesktop::id).collect::<Vec<_>>(), vec![old.id()]);

        phone.remember_desktop(desktop("Mac mini")).unwrap();
        assert_eq!(phone.desktops().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["Mac mini", "Laptop"]);
        assert!(!phone.legacy_desktop_file.exists());
    }

    #[test]
    fn a_desktop_used_again_moves_first_under_its_new_name() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        let laptop = desktop("Laptop");
        phone.remember_desktop(laptop.clone()).unwrap();
        phone.remember_desktop(desktop("Mac mini")).unwrap();
        phone.remember_desktop(PairedDesktop { name: "Work Laptop".into(), ..laptop.clone() }).unwrap();
        assert_eq!(phone.desktops().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["Work Laptop", "Mac mini"]);
        assert_eq!(phone.desktop(&laptop.id()).unwrap().name, "Work Laptop");
    }

    #[tokio::test]
    async fn disconnect_releases_pending_commands_without_forgetting_the_desktop() {
        let dir = tempfile::tempdir().unwrap();
        let phone = phone(dir.path());
        let server = ide_pair::bind_local(true).await;
        let client = ide_pair::bind_local(false).await;
        let saved = PairedDesktop { name: "Laptop".into(), addr: server.addr() };
        phone.remember_desktop(saved.clone()).unwrap();
        let (link, server_link) = tokio::join!(client.connect(saved.addr.clone(), ide_pair::ALPN), async {
            server.accept().await.unwrap().await.unwrap()
        });
        let link = link.unwrap();
        let (send, recv) = link.open_bi().await.unwrap();
        let peer = Peer::connect(recv, send, Arc::new(ide_jsonrpc::NoopHandler));
        *phone.connection.lock() = Some(Arc::new(Connection {
            link,
            peer: peer.clone(),
            scope: String::new(),
            session: PhoneSession {
                id: saved.id(),
                desktop: saved.name.clone(),
                host: false,
                commands: vec![],
                os: String::new(),
                home: String::new(),
            },
            channels: Channels::default(),
            next_channel: AtomicU64::new(1),
        }));
        let request = peer.request::<_, Value>("invoke", json!({}), None);
        tokio::pin!(request);
        tokio::select! {
            _ = &mut request => panic!("server hasn't replied"),
            streams = server_link.accept_bi() => {
                let _streams = streams.unwrap();
                phone.disconnect();
                assert!(phone.current().is_none());
                assert!(phone.desktop(&saved.id()).is_some());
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
}

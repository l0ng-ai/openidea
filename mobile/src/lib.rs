//! OpenIDEA on a phone: the workbench UI as a client of a paired desktop's backend.
//!
//! The phone runs no language servers, terminals or agents itself. It pairs with a desktop
//! over iroh (`ide_pair`) and sends each command of its window to that desktop as an
//! `invoke` (the remote development protocol of `ide_host::rpc`), in the desktop window
//! `mobile-<device>-<label>`. Events and streamed values for that window come back as
//! notifications and go to the webview the way the desktop's own reach its windows.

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

mod ssh;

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

/// The desktop this phone pairs with: how to reach it and its name.
#[derive(Clone, Serialize, Deserialize)]
struct PairedDesktop {
    name: String,
    addr: iroh::EndpointAddr,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneStatus {
    /// The paired desktop's name, `None` before pairing.
    desktop: Option<String>,
    connected: bool,
    /// How the connection reaches the desktop: each path's address and round trip, `*` = in use.
    paths: Vec<String>,
}

/// A connection to the desktop, as the frontend sees it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneSession {
    desktop: String,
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
    desktop_file: PathBuf,
    endpoint: tokio::sync::OnceCell<iroh::Endpoint>,
    connection: Mutex<Option<Arc<Connection>>>,
    /// One connection attempt at a time.
    connecting: tokio::sync::Mutex<()>,
}

impl Phone {
    async fn endpoint(&self) -> Reply<&iroh::Endpoint> {
        self.endpoint
            .get_or_try_init(|| async {
                let key = ide_pair::load_or_create_key(&self.key_file).map_err(|e| failure("io", e))?;
                iroh::Endpoint::builder(iroh::endpoint::presets::N0)
                    .secret_key(key)
                    .bind()
                    .await
                    .map_err(|e| failure("unavailable", e))
            })
            .await
    }

    fn paired(&self) -> Option<PairedDesktop> {
        serde_json::from_slice(&std::fs::read(&self.desktop_file).ok()?).ok()
    }

    fn current(&self) -> Option<Arc<Connection>> {
        self.connection.lock().clone()
    }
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
            "channel" => {
                let Ok(m) = serde_json::from_value::<ChannelMessage>(params) else { return };
                if let Some((channel, id)) = self.channels.lock().get(&m.id).cloned() {
                    let _ = channel.send(ChannelFrame { id, data: m.data.to_string() });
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

/// Connects to `desktop`, pairing with `code` the first time, and makes it the current connection.
async fn connect(app: &AppHandle, phone: &Phone, desktop: &PairedDesktop, code: Option<&str>) -> Reply<PhoneSession> {
    let _one = phone.connecting.lock().await;
    let endpoint = phone.endpoint().await?;
    let addr = if code.is_none() { refresh_desktop_addr(endpoint, &desktop.addr).await } else { desktop.addr.clone() };
    let (connection, welcome, send, recv) =
        ide_pair::connect(endpoint, addr.clone(), &device_name(), code).await.map_err(|e| match e {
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
    let info: ServerInfo = peer.request("initialize", json!({}), None).await.map_err(|e| failure("unavailable", e))?;
    let commands: Vec<String> =
        peer.request("commands", json!({}), None).await.map_err(|e| failure("unavailable", e))?;
    let session = PhoneSession { desktop: welcome.desktop.clone(), commands, os: info.os, home: info.home };
    let current = Arc::new(Connection {
        link: connection,
        peer: peer.clone(),
        scope,
        session: session.clone(),
        channels,
        next_channel: AtomicU64::new(1),
    });
    if let Some(old) = phone.connection.lock().replace(current.clone()) {
        old.link.close(0u32.into(), b"replaced");
    }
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
    if code.is_none() && addr != desktop.addr {
        let refreshed = PairedDesktop { name: session.desktop.clone(), addr };
        if let Ok(bytes) = serde_json::to_vec(&refreshed) {
            let _ = std::fs::write(&phone.desktop_file, bytes);
        }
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
    PhoneStatus { desktop: phone.paired().map(|d| d.name), connected: current.is_some(), paths }
}

/// Pairs with the desktop whose pairing code (`openidea-pair:…`) the user scanned or pasted.
#[tauri::command]
async fn phone_pair(app: AppHandle, phone: State<'_, Phone>, code: String) -> Reply<PhoneSession> {
    let ticket = ide_pair::Ticket::decode(code.trim())
        .map_err(|_| failure("invalidInput", "this is not an OpenIDEA pairing code"))?;
    let desktop = PairedDesktop { name: ticket.desktop.clone(), addr: ticket.addr.clone() };
    let session = connect(&app, &phone, &desktop, Some(&ticket.code)).await?;
    if let Some(dir) = phone.desktop_file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| failure("io", e))?;
    }
    let saved = PairedDesktop { name: session.desktop.clone(), addr: desktop.addr };
    std::fs::write(&phone.desktop_file, serde_json::to_vec(&saved).unwrap_or_default())
        .map_err(|e| failure("io", e))?;
    Ok(session)
}

/// Connects to the paired desktop (again).
#[tauri::command]
async fn phone_connect(app: AppHandle, phone: State<'_, Phone>) -> Reply<PhoneSession> {
    if let Some(c) = phone.current() {
        return Ok(c.session.clone());
    }
    let desktop = phone.paired().ok_or_else(|| failure("notFound", "this phone is not paired with a desktop"))?;
    connect(&app, &phone, &desktop, None).await
}

/// Disconnects and forgets the paired desktop.
#[tauri::command]
fn phone_forget(phone: State<'_, Phone>) -> Reply<()> {
    if let Some(c) = phone.connection.lock().take() {
        c.link.close(0u32.into(), b"forgotten");
    }
    match std::fs::remove_file(&phone.desktop_file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(failure("io", e)),
        _ => Ok(()),
    }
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
            app.manage(ssh::SshCompanionState::init(data.clone())?);
            app.manage(Phone {
                key_file: data.join("phone.key"),
                desktop_file: data.join("desktop.json"),
                endpoint: tokio::sync::OnceCell::new(),
                connection: Mutex::default(),
                connecting: tokio::sync::Mutex::new(()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            phone_status,
            phone_pair,
            phone_connect,
            phone_forget,
            remote_invoke,
            phone_system_bars,
            ssh::ssh_mobile_state,
            ssh::ssh_mobile_set_demo_mode,
            ssh::ssh_mobile_pair_qr,
            ssh::ssh_mobile_pair_desktop_qr,
            ssh::ssh_mobile_connect_machine,
            ssh::ssh_mobile_remove_machine,
            ssh::ssh_mobile_toggle_pin,
            ssh::ssh_mobile_mark_read,
            ssh::ssh_mobile_open_project,
            ssh::ssh_mobile_list_dir,
            ssh::ssh_mobile_invoke_project,
            ssh::ssh_mobile_search,
            ssh::ssh_mobile_demo_agent_detail,
            ssh::ssh_mobile_demo_respond_permission,
            ssh::ssh_mobile_demo_send_agent,
            ssh::ssh_mobile_demo_terminal_buffer,
            ssh::ssh_mobile_demo_write_terminal,
            ssh::ssh_mobile_demo_run_buffer,
            ssh::ssh_mobile_demo_stop_run,
            ssh::ssh_mobile_demo_rerun,
            ssh::ssh_mobile_demo_editor_buffer,
            ssh::ssh_mobile_demo_save_editor
        ])
        .run(tauri::generate_context!())
        .expect("error while running the OpenIDEA phone app");
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::address_lookup::memory::MemoryLookup;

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

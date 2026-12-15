//! SSH is a transport for the existing mobile RPC client, not an interactive shell.
//! A server uses a versioned, phone-only stdio bridge. A desktop uses OpenSSH stream-local
//! forwarding to the running app advertised in its one-time pairing ticket.
//!
//! To exercise: choose SSH under Add Connection, authorize the selected public key on the
//! SSH account and compare the host's SHA256 fingerprint. For a desktop, keep the app open,
//! use Tools › Pair Mobile Device… and scan its code. For a Unix server, put openidea-server
//! on the account's PATH and run `openidea-server --serve`, or confirm Start Server and Connect.

use super::{Failure, Phone, PhoneSession, Reply, failure};
use ide_pair::ssh as wire;
use russh::client;
use russh::keys::{HashAlg, PublicKey, PublicKeyOrCertificate, ssh_key::Fingerprint};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Shutdown};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

mod key;
#[cfg(test)]
mod tests;

// The mobile crate deliberately does not link ide-host.
const RPC_VERSION: u32 = 5;
const SERVER_COMMAND: &str = "openidea-server --mobile-stdio";
const HANDSHAKE: Duration = Duration::from_secs(12);

pub(super) fn install(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "android")]
    let builder = builder.plugin(key::plugin());
    builder
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum KeyId {
    Phone,
    Work,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Address {
    host: String,
    port: u16,
    user: String,
}

impl Address {
    fn normalized(self) -> Reply<Self> {
        let invalid = || failure("invalidInput", "Check the SSH host, port and user.");
        let user = self.user.trim();
        if self.port == 0
            || user.is_empty()
            || user.len() > 128
            || user.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(invalid());
        }
        let host = self.host.trim();
        let host = if let Some(v6) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
            v6.parse::<std::net::Ipv6Addr>().map_err(|_| invalid())?.to_string()
        } else if let Ok(ip) = host.parse::<IpAddr>() {
            ip.to_string()
        } else {
            let host = host.strip_suffix('.').unwrap_or(host);
            if host.len() > 253
                || host.split('.').any(|part| {
                    part.is_empty()
                        || part.len() > 63
                        || part.starts_with('-')
                        || part.ends_with('-')
                        || !part.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                })
            {
                return Err(invalid());
            }
            host.to_ascii_lowercase()
        };
        Ok(Self { host, user: user.into(), port: self.port })
    }

    fn same_host(&self, other: &Self) -> bool {
        self.host == other.host && self.port == other.port
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Desktop {
    name: String,
    id: iroh::PublicKey,
    socket: String,
}

fn desktop_ticket(raw: &str) -> Reply<(Desktop, String)> {
    if raw.len() > 8192 {
        return Err(new_code());
    }
    let ticket = ide_pair::Ticket::decode(raw.trim()).map_err(|_| new_code())?;
    let id = ticket.addr.id;
    if ticket.desktop.trim().is_empty() || ticket.desktop.len() > 256 || ticket.desktop.chars().any(char::is_control) {
        return Err(new_code());
    }
    let socket = ticket.ssh_socket.filter(|s| wire::is_desktop_socket(id, s)).ok_or_else(desktop_unavailable)?;
    Ok((Desktop { name: ticket.desktop, id, socket }, ticket.code))
}

/// Only routing metadata and the host's public pin are persisted, never a ticket or a key.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Profile {
    id: String,
    address: Address,
    key: KeyId,
    fingerprint: String,
    desktop: Option<Desktop>,
}

impl Profile {
    pub(super) fn id(&self) -> String {
        self.id.clone()
    }

    pub(super) fn name(&self) -> String {
        if let Some(desktop) = &self.desktop {
            return desktop.name.clone();
        }
        let Address { user, host, port } = &self.address;
        let host = if host.contains(':') { format!("[{host}]") } else { host.clone() };
        if *port == 22 { format!("{user}@{host}") } else { format!("{user}@{host}:{port}") }
    }

    pub(super) fn server(&self) -> bool {
        self.desktop.is_none()
    }

    fn check_pin(&self, saved: &[Profile]) -> Reply<()> {
        if !matches!(self.fingerprint.parse::<Fingerprint>(), Ok(Fingerprint::Sha256(_))) {
            return Err(failure("invalidInput", "Verify the SHA256 host fingerprint first."));
        }
        for other in saved.iter().filter(|p| p.address.same_host(&self.address)) {
            if other.fingerprint != self.fingerprint {
                return Err(changed(&other.fingerprint, &self.fingerprint));
            }
        }
        Ok(())
    }
}

fn file(app: &AppHandle) -> Reply<PathBuf> {
    app.path().app_data_dir().map(|dir| dir.join("ssh.json")).map_err(|_| storage_error())
}

fn storage_error() -> Failure {
    failure("io", "Cannot read or save SSH connections on this phone.")
}

fn read_profiles(path: &Path) -> Reply<Vec<Profile>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(storage_error()),
    };
    // A corrupt pin file is not equivalent to an empty one.
    let saved: Vec<Profile> = serde_json::from_slice(&bytes).map_err(|_| storage_error())?;
    for profile in &saved {
        if !profile.id.starts_with("ssh:")
            || profile.address.clone().normalized()? != profile.address
            || !matches!(profile.fingerprint.parse::<Fingerprint>(), Ok(Fingerprint::Sha256(_)))
        {
            return Err(storage_error());
        }
    }
    Ok(saved)
}

pub(super) fn profiles(app: &AppHandle) -> Reply<Vec<Profile>> {
    read_profiles(&file(app)?)
}

fn update(path: &Path, id: &str, add: Option<Profile>) -> Reply<()> {
    static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _guard = LOCK.lock();
    let mut saved = read_profiles(path)?;
    if let Some(profile) = &add {
        profile.check_pin(&saved)?;
    } else if !saved.iter().any(|p| p.id == id) {
        return Err(failure("notFound", "This SSH connection is not saved on this phone."));
    }
    saved.retain(|p| p.id != id);
    if let Some(profile) = add {
        saved.insert(0, profile);
    }
    let pending = path.with_extension("json.new");
    let bytes = serde_json::to_vec(&saved).map_err(|_| storage_error())?;
    std::fs::create_dir_all(path.parent().ok_or_else(storage_error)?)
        .and_then(|_| std::fs::write(&pending, bytes))
        .and_then(|_| std::fs::rename(&pending, path))
        .map_err(|_| storage_error())
}

pub(super) fn forget(app: &AppHandle, id: &str) -> Reply<()> {
    update(&file(app)?, id, None)
}

fn changed(saved: &str, received: &str) -> Failure {
    failure("sshHostKeyChanged", format!("Host key changed. Connection stopped.\nSaved: {saved}\nReceived: {received}"))
}

fn unreachable() -> Failure {
    failure("sshUnreachable", "Cannot reach SSH. Check the host, port and network, or use P2P.")
}

fn backend() -> Failure {
    failure("sshBackend", "Add a compatible openidea-server to the SSH account’s PATH on Linux or macOS, or use P2P.")
}

fn desktop_unavailable() -> Failure {
    failure(
        "sshDesktop",
        "Keep OpenIDEA running on macOS or Linux. SSH must allow Unix socket forwarding for this account. Otherwise use P2P.",
    )
}

fn new_code() -> Failure {
    failure("sshTicket", "Get a new code from Tools › Pair Mobile Device… on the running desktop.")
}

struct Verify {
    pin: Option<String>,
    received: Arc<OnceLock<String>>,
}

impl client::Handler for Verify {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::from(cert.public_key().clone()),
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        // A probe always refuses the key. It never sends a user name or asks the signer.
        let trusted = self.pin.as_ref() == Some(&fingerprint);
        let _ = self.received.set(fingerprint);
        Ok(trusted)
    }
}

/// Closing the socket interrupts pending reads and writes even during a cancelled handshake.
struct Socket(std::net::TcpStream);

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

pub(super) struct Link {
    socket: Socket,
    session: Box<client::Handle<Verify>>,
}

impl Link {
    pub(super) fn close(&self) {
        let _ = self.socket.0.shutdown(Shutdown::Both);
    }
}

async fn exchange(address: &Address, pin: Option<&str>, received: Arc<OnceLock<String>>) -> Reply<Link> {
    let socket =
        tokio::net::TcpStream::connect((address.host.as_str(), address.port)).await.map_err(|_| unreachable())?;
    let _ = socket.set_nodelay(true);
    let socket = Socket(socket.into_std().map_err(|_| unreachable())?);
    let stream =
        tokio::net::TcpStream::from_std(socket.0.try_clone().map_err(|_| unreachable())?).map_err(|_| unreachable())?;
    let config = client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(10)),
        keepalive_max: 3,
        ..Default::default()
    };
    let verifier = Verify { pin: pin.map(str::to_owned), received: received.clone() };
    let session = client::connect_stream(Arc::new(config), stream, verifier).await.map_err(|_| {
        if let (Some(saved), Some(got)) = (pin, received.get())
            && got != saved
        {
            return changed(saved, got);
        }
        unreachable()
    })?;
    Ok(Link { socket, session: Box::new(session) })
}

async fn probe(address: &Address) -> Reply<String> {
    let received = Arc::new(OnceLock::new());
    let _ = tokio::time::timeout(HANDSHAKE, exchange(address, None, received.clone())).await;
    received.get().cloned().ok_or_else(unreachable)
}

async fn authenticate(profile: &Profile, mut key: key::DeviceKey) -> Reply<Link> {
    let mut link = exchange(&profile.address, Some(&profile.fingerprint), Arc::default()).await?;
    let result =
        link.session.authenticate_publickey_with(&profile.address.user, key.public.clone(), None, &mut key).await?;
    if !result.success() {
        return Err(failure(
            "sshAuth",
            "SSH sign-in failed. Authorize the selected public key for this user, or use P2P.",
        ));
    }
    Ok(link)
}

pub(super) struct Opened {
    pub(super) reader: Pin<Box<dyn AsyncRead + Send>>,
    pub(super) writer: Pin<Box<dyn AsyncWrite + Send>>,
    pub(super) scope: String,
    pub(super) link: Link,
}

fn opened(link: Link, stream: impl AsyncRead + AsyncWrite + Send + 'static, scope: String) -> Opened {
    let (reader, writer) = tokio::io::split(stream);
    Opened { reader: Box::pin(reader), writer: Box::pin(writer), scope, link }
}

async fn server_stream(link: Link, start: bool) -> Reply<Opened> {
    let channel = link.session.channel_open_session().await.map_err(|_| backend())?;
    channel.exec(true, SERVER_COMMAND).await.map_err(|_| backend())?;
    let mut stream = channel.into_stream();
    let banner = wire::server_banner(RPC_VERSION);
    let mut received = vec![0; banner.len()];
    tokio::time::timeout(HANDSHAKE, stream.read_exact(&mut received))
        .await
        .map_err(|_| backend())?
        .map_err(|_| backend())?;
    if received != banner.as_bytes() {
        return Err(backend());
    }
    stream.write_u8(if start { wire::START } else { wire::ATTACH }).await.map_err(|_| backend())?;
    match stream.read_u8().await.map_err(|_| backend())? {
        wire::READY => {}
        wire::STOPPED if !start => {
            return Err(failure(
                "sshNotRunning",
                "The server is stopped. Start openidea-server --serve or use SSH setup to start it.",
            ));
        }
        _ => return Err(backend()),
    }
    let mut nonce = [0; 16];
    stream.read_exact(&mut nonce).await.map_err(|_| backend())?;
    Ok(opened(link, stream, wire::scope(nonce)))
}

pub(super) async fn open(app: &AppHandle, profile: &Profile, start: bool, ticket: Option<&str>) -> Reply<Opened> {
    profile.check_pin(&profiles(app)?)?;
    let key = key::load(app, profile.key).await?;
    let link = tokio::time::timeout(HANDSHAKE, authenticate(profile, key)).await.map_err(|_| unreachable())??;
    let Some(desktop) = &profile.desktop else { return server_stream(link, start).await };
    if start || !wire::is_desktop_socket(desktop.id, &desktop.socket) {
        return Err(desktop_unavailable());
    }
    let phone = app.state::<Phone>();
    let endpoint = phone.endpoint().await?;
    desktop_stream(link, desktop, endpoint.secret_key(), ticket).await
}

async fn desktop_stream(link: Link, desktop: &Desktop, phone: &iroh::SecretKey, ticket: Option<&str>) -> Reply<Opened> {
    let channel =
        link.session.channel_open_direct_streamlocal(&desktop.socket).await.map_err(|_| desktop_unavailable())?;
    let mut stream = channel.into_stream();
    let name = super::device_name();
    let join = wire::join(&mut stream, desktop.id, phone, &name, ticket);
    let scope =
        tokio::time::timeout(HANDSHAKE, join).await.map_err(|_| desktop_unavailable())?.map_err(|e| match e {
            ide_pair::PairError::Refused(_) => new_code(),
            ide_pair::PairError::Connect(_) => {
                failure("sshDesktopMismatch", "The connected host doesn’t match the pairing code.")
            }
            _ => desktop_unavailable(),
        })?;
    Ok(opened(link, stream, scope))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct KeyInfo {
    public_key: String,
    algorithm: &'static str,
    store: &'static str,
}

#[tauri::command]
pub(super) async fn phone_ssh_info(app: AppHandle, key: Option<KeyId>) -> Reply<KeyInfo> {
    let public = key::load(&app, key.unwrap_or(KeyId::Phone)).await?.public;
    Ok(KeyInfo {
        algorithm: if public.algorithm().is_ed25519() { "Ed25519" } else { "P-256" },
        public_key: public.to_openssh().map_err(|_| storage_error())?,
        store: if cfg!(target_os = "ios") { "iOS Keychain" } else { "Android Keystore" },
    })
}

#[derive(Serialize)]
pub(super) struct Probe {
    fingerprint: String,
    saved: Option<String>,
    desktop: Option<String>,
}

#[tauri::command]
pub(super) async fn phone_ssh_probe(
    app: AppHandle,
    phone: State<'_, Phone>,
    address: Address,
    ticket: Option<String>,
) -> Reply<Probe> {
    if !cfg!(mobile) {
        return Err(failure("sshKeyUnavailable", "SSH requires iOS Keychain or Android Keystore. Use P2P instead."));
    }
    let address = address.normalized()?;
    let desktop = ticket.as_deref().map(desktop_ticket).transpose()?.map(|(d, _)| d.name);
    let saved = profiles(&app)?.into_iter().find(|p| p.address.same_host(&address)).map(|p| p.fingerprint);
    let mut cancel = phone.cancel_connect.subscribe();
    tokio::select! {
        _ = cancel.changed() => Err(failure("cancelled", "connection cancelled")),
        result = probe(&address) => Ok(Probe { fingerprint: result?, saved, desktop }),
    }
}

#[derive(Deserialize)]
pub(super) struct Request {
    address: Address,
    key: KeyId,
    fingerprint: String,
    server: bool,
    start: bool,
    ticket: Option<String>,
}

impl Request {
    fn prepare(self, saved: &[Profile]) -> Reply<(Profile, Option<String>)> {
        let (desktop, code) = if self.server {
            if self.ticket.is_some() {
                return Err(new_code());
            }
            (None, None)
        } else {
            if self.start {
                return Err(desktop_unavailable());
            }
            let (desktop, code) = desktop_ticket(self.ticket.as_deref().ok_or_else(new_code)?)?;
            (Some(desktop), Some(code))
        };
        let address = self.address.normalized()?;
        let existing = saved.iter().find(|p| {
            p.address == address
                && p.key == self.key
                && p.desktop.as_ref().map(|d| d.id) == desktop.as_ref().map(|d| d.id)
        });
        let id = existing.map(Profile::id).unwrap_or_else(|| format!("ssh:{}", uuid::Uuid::new_v4()));
        let profile = Profile { id, address, key: self.key, fingerprint: self.fingerprint, desktop };
        profile.check_pin(saved)?;
        Ok((profile, code))
    }
}

#[tauri::command]
pub(super) async fn phone_ssh_pair(app: AppHandle, phone: State<'_, Phone>, request: Request) -> Reply<PhoneSession> {
    let path = file(&app)?;
    let start = request.start;
    let (profile, code) = request.prepare(&read_profiles(&path)?)?;
    // A cached connection did not redeem this ticket; don't overwrite its verified metadata.
    if let Some(session) = phone.connected(&profile.id) {
        return Ok(session);
    }
    let session = super::connect_ssh(&app, &phone, &profile, start, code.as_deref()).await?;
    let id = profile.id();
    if let Err(e) = update(&path, &id, Some(profile)) {
        phone.drop_route(&id);
        return Err(e);
    }
    Ok(session)
}

//! Direct SSH to an installed `openidea-server`. Only iroh pairing can join a desktop session.

use super::{Destination, Failure, Phone, PhoneSession, Reply, connect, failure};
use ide_pair::ssh as wire;
use russh::client;
use russh::keys::{HashAlg, PublicKey, PublicKeyOrCertificate, ssh_key::Fingerprint};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Shutdown};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

mod key;
#[cfg(test)]
mod tests;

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

/// Only routing metadata and the host's public pin are persisted, never a ticket or a key.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Profile {
    id: String,
    address: Address,
    key: KeyId,
    fingerprint: String,
}

impl Profile {
    pub(super) fn id(&self) -> String {
        self.id.clone()
    }

    pub(super) fn name(&self) -> String {
        let Address { user, host, port } = &self.address;
        let host = if host.contains(':') { format!("[{host}]") } else { host.clone() };
        if *port == 22 { format!("{user}@{host}") } else { format!("{user}@{host}:{port}") }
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
    // Older builds also saved SSH tunnels into the desktop app. Never reinterpret one
    // as permission to run a server, even when its SSH address matches a direct route.
    #[derive(Deserialize)]
    struct Saved {
        #[serde(flatten)]
        profile: Profile,
        desktop: Option<serde::de::IgnoredAny>,
    }
    let saved: Vec<Saved> = serde_json::from_slice(&bytes).map_err(|_| storage_error())?;
    let mut servers = Vec::new();
    for Saved { profile, desktop } in saved {
        if desktop.is_some() {
            continue;
        }
        if !profile.id.starts_with("ssh:")
            || profile.address.clone().normalized()? != profile.address
            || !matches!(profile.fingerprint.parse::<Fingerprint>(), Ok(Fingerprint::Sha256(_)))
        {
            return Err(storage_error());
        }
        servers.push(profile);
    }
    Ok(servers)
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

pub(super) fn backend() -> Failure {
    failure("sshBackend", "Add a compatible openidea-server to the SSH account’s PATH on Linux or macOS, or use P2P.")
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
    pub(super) stream: russh::ChannelStream<client::Msg>,
    pub(super) scope: String,
    pub(super) link: Link,
}

async fn server_stream(link: Link, start: bool) -> Reply<Opened> {
    let channel = link.session.channel_open_session().await.map_err(|_| backend())?;
    channel.exec(true, SERVER_COMMAND).await.map_err(|_| backend())?;
    let mut stream = channel.into_stream();
    let banner = wire::server_banner(wire::RPC_VERSION);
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
    Ok(Opened { link, stream, scope: wire::scope(nonce) })
}

pub(super) async fn open(app: &AppHandle, profile: &Profile, start: bool) -> Reply<Opened> {
    profile.check_pin(&profiles(app)?)?;
    let key = key::load(app, profile.key).await?;
    let link = tokio::time::timeout(HANDSHAKE, authenticate(profile, key)).await.map_err(|_| unreachable())??;
    server_stream(link, start).await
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
}

#[tauri::command]
pub(super) async fn phone_ssh_probe(app: AppHandle, phone: State<'_, Phone>, address: Address) -> Reply<Probe> {
    if !cfg!(mobile) {
        return Err(failure("sshKeyUnavailable", "SSH requires iOS Keychain or Android Keystore. Use P2P instead."));
    }
    let address = address.normalized()?;
    let saved = profiles(&app)?.into_iter().find(|p| p.address.same_host(&address)).map(|p| p.fingerprint);
    // An unsaved address has no id: only cancelling every attempt stops the probe.
    let mut cancel = super::Cancel::new(&phone, String::new());
    tokio::select! {
        _ = cancel.cancelled() => Err(failure("cancelled", "connection cancelled")),
        result = probe(&address) => Ok(Probe { fingerprint: result?, saved }),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    address: Address,
    key: KeyId,
    fingerprint: String,
    start: bool,
}

impl Request {
    fn prepare(self, saved: &[Profile]) -> Reply<Profile> {
        let address = self.address.normalized()?;
        let existing = saved.iter().find(|p| p.address == address && p.key == self.key);
        let id = existing.map(Profile::id).unwrap_or_else(|| format!("ssh:{}", uuid::Uuid::new_v4()));
        let profile = Profile { id, address, key: self.key, fingerprint: self.fingerprint };
        profile.check_pin(saved)?;
        Ok(profile)
    }
}

#[tauri::command]
pub(super) async fn phone_ssh_pair(app: AppHandle, phone: State<'_, Phone>, request: Request) -> Reply<PhoneSession> {
    let path = file(&app)?;
    let start = request.start;
    let profile = request.prepare(&read_profiles(&path)?)?;
    if let Some(session) = phone.connected(&profile.id) {
        return Ok(session);
    }
    let session = connect(&app, &phone, Destination::Ssh(&profile, start)).await?;
    let id = profile.id();
    if let Err(e) = update(&path, &id, Some(profile)) {
        phone.drop_route(&id);
        return Err(e);
    }
    Ok(session)
}

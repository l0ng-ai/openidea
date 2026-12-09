//! Zero-account 1-scan QR code SSH public key pairing (`openidea-server --pair-mobile`
//! and desktop Tools › Pair Mobile Device…).
//!
//! Security model:
//! - Generates a 128-bit single-use pairing secret (`tok`) held only in memory.
//! - Binds an ephemeral TCP listener with a strict TTL (default 120 s), capped failed
//!   attempts, and immediate teardown once one device completes pairing.
//! - Includes the host's SSH Ed25519 key fingerprint (`SHA256:…`) in the QR payload so
//!   the mobile client pins the SSH host key out-of-band without blind TOFU.
//! - Authenticates the key deployment payload with keyed BLAKE3 proofs bound to both
//!   `tok` and `host_fp` (constant-time equality check) before atomically appending a
//!   strictly validated SSH public key to `~/.ssh/authorized_keys` (`0600`).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::io::Write;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

pub const DEFAULT_PAIR_TTL_SECS: u32 = 120;
pub const MAX_PAIR_TTL_SECS: u32 = 300;
const MAX_FAILED_ATTEMPTS: u32 = 3;
const MOBILE_COMMENT_PREFIX: &str = "# openidea-mobile:";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PairedMobileDevice {
    pub id: String,
    pub name: String,
    pub key_type: String,
    pub fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum MobilePairState {
    Idle,
    Waiting { expires_at_ms: f64 },
    Paired { device: PairedMobileDevice },
    Expired,
    Cancelled,
    Failed { message: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairSessionInfo {
    pub session_id: String,
    pub label: String,
    pub user: String,
    pub ssh_port: u16,
    pub hosts: Vec<String>,
    pub host_fingerprint: String,
    pub pair_port: u16,
    pub pair_uri: String,
    pub ssh_fallback_uri: String,
    pub qr_size: u32,
    /// Packed `'1'` / `'0'` module matrix (`qr_size * qr_size`) for primary 1-scan QR.
    pub qr_modules: String,
    pub fallback_qr_size: u32,
    /// Packed `'1'` / `'0'` module matrix for zero-port Tailscale/SSH fallback QR.
    pub fallback_qr_modules: String,
    pub expires_at_ms: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairStatus {
    pub session_id: Option<String>,
    pub state: MobilePairState,
}

/// Wire message sent by the mobile client over the ephemeral pairing socket.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairClientHello {
    pub client_nonce: String,
    pub device_name: String,
    pub public_key: String,
    pub proof: String,
}

/// Wire reply returned by the desktop/server pairing listener.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairServerAck {
    pub ok: bool,
    pub device_id: Option<String>,
    pub server_proof: Option<String>,
    pub error: Option<String>,
}

/// Computes the client-to-server proof bound to the QR `token` and `host_fp`.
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

/// Computes the server-to-client confirmation proof bound to the QR `token` and `host_fp`.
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

/// Derives a 32-byte keyed-hash key from the URL-safe base64 QR token string.
pub fn derive_token_key(token_b64: &str) -> IdeResult<[u8; 32]> {
    let raw = URL_SAFE_NO_PAD
        .decode(token_b64.as_bytes())
        .map_err(|_| IdeError::invalid("invalid pairing token encoding"))?;
    if raw.len() < 16 {
        return Err(IdeError::invalid("pairing token is too short"));
    }
    Ok(blake3::derive_key("openidea-mobile-pair-v1", &raw))
}

/// Validates an OpenSSH public key line (`ssh-ed25519`, `ecdsa-sha2-*`, or `ssh-rsa`) and
/// returns `(key_type, base64_blob, sha256_fingerprint)` rejecting embedded options or newlines.
pub fn validate_ssh_public_key(raw: &str) -> IdeResult<(String, String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') || trimmed.contains('\0') {
        return Err(IdeError::invalid("SSH public key must be a single line"));
    }
    let mut parts = trimmed.split_whitespace();
    let Some(key_type) = parts.next() else {
        return Err(IdeError::invalid("missing SSH key type"));
    };
    let allowed = matches!(
        key_type,
        "ssh-ed25519"
            | "sk-ssh-ed25519@openssh.com"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
            | "ssh-rsa"
    );
    if !allowed {
        return Err(IdeError::invalid(format!("unsupported SSH key type: {key_type}")));
    }
    let Some(blob) = parts.next() else {
        return Err(IdeError::invalid("missing SSH public key payload"));
    };
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(blob.as_bytes())
        .map_err(|_| IdeError::invalid("SSH public key payload is not valid base64"))?;
    if decoded.len() < 32 || decoded.len() > 8192 {
        return Err(IdeError::invalid("SSH public key payload length is out of bounds"));
    }
    let fp = ssh_sha256_fingerprint(&decoded);
    Ok((key_type.to_owned(), blob.to_owned(), fp))
}

fn ssh_sha256_fingerprint(raw_key_blob: &[u8]) -> String {
    // OpenSSH prints `SHA256:<base64-no-pad>` over the wire key blob. Use SHA-256 via `ide_ssh`/sha2-compatible hash
    // or pure-Rust FIPS 180-4 SHA-256 below so zero extra crates are needed.
    let digest = sha256(raw_key_blob);
    format!("SHA256:{}", base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest))
}

fn sanitize_device_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control() && *c != '\n' && *c != '\r' && *c != '(' && *c != ')')
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() { "Mobile Device".to_owned() } else { trimmed.to_owned() }
}

fn authorized_keys_path(home: &Path) -> PathBuf {
    home.join(".ssh").join("authorized_keys")
}

/// Atomically appends a validated mobile SSH public key to `<home>/.ssh/authorized_keys`
/// (creating `.ssh` with `0700` and `authorized_keys` with `0600` on Unix) and returns its
/// recorded [`PairedMobileDevice`] metadata.
pub fn trust_mobile_key(home: &Path, public_key: &str, device_name: &str) -> IdeResult<PairedMobileDevice> {
    let (key_type, blob, fingerprint) = validate_ssh_public_key(public_key)?;
    let device_name = sanitize_device_name(device_name);
    let ssh_dir = home.join(".ssh");
    std::fs::create_dir_all(&ssh_dir)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot create {}: {e}", ssh_dir.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&ssh_dir, std::fs::Permissions::from_mode(0o700));
    }

    let path = authorized_keys_path(home);
    let existing = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(IdeError::new(ErrorKind::Io, format!("cannot read {}: {e}", path.display()))),
    };

    // Deduplicate if this exact key blob is already trusted as a mobile device.
    for line in existing.lines() {
        if let Some(dev) = parse_mobile_authorized_line(line)
            && dev.fingerprint == fingerprint
        {
            return Ok(dev);
        }
    }

    let mut id_bytes = [0u8; 6];
    getrandom::fill(&mut id_bytes).map_err(|e| IdeError::internal(format!("random id failed: {e}")))?;
    let device_id = format!("mob-{}", URL_SAFE_NO_PAD.encode(id_bytes));
    let entry_line = format!("{key_type} {blob} {MOBILE_COMMENT_PREFIX} {device_name} ({device_id})");

    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(&entry_line);
    updated.push('\n');

    write_authorized_keys_atomic(&path, &updated)?;
    Ok(PairedMobileDevice { id: device_id, name: device_name, key_type, fingerprint })
}

/// Lists all mobile devices registered in `<home>/.ssh/authorized_keys`.
pub fn list_paired_devices(home: &Path) -> IdeResult<Vec<PairedMobileDevice>> {
    let path = authorized_keys_path(home);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(IdeError::new(ErrorKind::Io, format!("cannot read {}: {e}", path.display()))),
    };
    Ok(text.lines().filter_map(parse_mobile_authorized_line).collect())
}

/// Removes the mobile device with `device_id` from `<home>/.ssh/authorized_keys`, leaving
/// all other keys and comments untouched.
pub fn revoke_paired_device(home: &Path, device_id: &str) -> IdeResult<bool> {
    let path = authorized_keys_path(home);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(IdeError::new(ErrorKind::Io, format!("cannot read {}: {e}", path.display()))),
    };
    let mut removed = false;
    let mut kept = Vec::new();
    for line in text.lines() {
        if let Some(dev) = parse_mobile_authorized_line(line)
            && dev.id == device_id
        {
            removed = true;
            continue;
        }
        kept.push(line);
    }
    if !removed {
        return Ok(false);
    }
    let mut updated = kept.join("\n");
    if !updated.is_empty() {
        updated.push('\n');
    }
    write_authorized_keys_atomic(&path, &updated)?;
    Ok(true)
}

fn parse_mobile_authorized_line(line: &str) -> Option<PairedMobileDevice> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let idx = trimmed.find(MOBILE_COMMENT_PREFIX)?;
    let key_part = trimmed[..idx].trim();
    let comment = trimmed[idx + MOBILE_COMMENT_PREFIX.len()..].trim();
    let open = comment.rfind('(')?;
    let close = comment.rfind(')')?;
    if close <= open + 1 {
        return None;
    }
    let name = comment[..open].trim().to_owned();
    let id = comment[open + 1..close].trim().to_owned();
    let (key_type, _blob, fingerprint) = validate_ssh_public_key(key_part).ok()?;
    Some(PairedMobileDevice { id, name, key_type, fingerprint })
}

fn write_authorized_keys_atomic(path: &Path, content: &str) -> IdeResult<()> {
    let dir = path.parent().ok_or_else(|| IdeError::invalid("authorized_keys has no parent dir"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot stage authorized_keys: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o600))
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot set 0600 on authorized_keys: {e}")))?;
    }
    tmp.write_all(content.as_bytes())
        .and_then(|()| tmp.flush())
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot write authorized_keys: {e}")))?;
    tmp.persist(path)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot persist authorized_keys: {}", e.error)))?;
    Ok(())
}

/// Discovers this machine's SSH host public key fingerprint (`SHA256:...`).
pub fn read_local_ssh_host_fingerprint() -> String {
    let candidates =
        ["/etc/ssh/ssh_host_ed25519_key.pub", "/etc/ssh/ssh_host_ecdsa_key.pub", "/etc/ssh/ssh_host_rsa_key.pub"];
    for p in candidates {
        if let Ok(text) = std::fs::read_to_string(p)
            && let Ok((_ty, _blob, fp)) = validate_ssh_public_key(&text)
        {
            return fp;
        }
    }
    "SHA256:unverified-local-host".to_owned()
}

/// Discovers candidate reachable addresses for this machine (LAN IP + hostname).
pub fn discover_local_hosts() -> Vec<String> {
    let mut hosts = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
        && sock.connect("8.8.8.8:80").is_ok()
        && let Ok(local) = sock.local_addr()
        && let IpAddr::V4(ip) = local.ip()
        && !ip.is_loopback()
    {
        hosts.push(ip.to_string());
    }
    let hostname = crate::mobile_hub::machine_hostname();
    if !hostname.is_empty() && !hosts.contains(&hostname) {
        hosts.push(hostname);
    }
    if hosts.is_empty() {
        hosts.push("127.0.0.1".into());
    }
    hosts
}

fn current_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "user".into())
}

fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b':' | b',') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn build_pair_uri(
    hosts: &[String],
    ssh_port: u16,
    user: &str,
    host_fp: &str,
    pair_port: u16,
    token_b64: &str,
    label: &str,
) -> String {
    format!(
        "openidea://pair/v1?hosts={}&port={ssh_port}&user={}&fp={}&pair={pair_port}&tok={}&label={}",
        encode_uri_component(&hosts.join(",")),
        encode_uri_component(user),
        encode_uri_component(host_fp),
        encode_uri_component(token_b64),
        encode_uri_component(label),
    )
}

pub fn build_ssh_fallback_uri(host: &str, ssh_port: u16, user: &str, host_fp: &str, label: &str) -> String {
    format!(
        "ssh://{}@{}:{ssh_port}?fp={}&label={}",
        encode_uri_component(user),
        encode_uri_component(host),
        encode_uri_component(host_fp),
        encode_uri_component(label),
    )
}

fn now_ms_f64() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

struct ActivePairing {
    session_id: String,
    cancel: CancellationToken,
    state: Arc<Mutex<MobilePairState>>,
}

/// Host-owned coordinator ensuring at most one ephemeral mobile pairing listener runs at a time.
#[derive(Default)]
pub struct MobilePairManager {
    active: Mutex<Option<ActivePairing>>,
}

impl MobilePairManager {
    pub async fn start(
        &self,
        home: PathBuf,
        label: Option<String>,
        timeout_secs: Option<u32>,
        bind_addr: Option<SocketAddr>,
    ) -> IdeResult<MobilePairSessionInfo> {
        self.cancel();

        let ttl = timeout_secs.unwrap_or(DEFAULT_PAIR_TTL_SECS).clamp(15, MAX_PAIR_TTL_SECS);
        let addr = bind_addr.unwrap_or_else(|| SocketAddr::from(([0, 0, 0, 0], 0)));
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot bind mobile pairing listener: {e}")))?;
        let pair_port = listener
            .local_addr()
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot read pairing port: {e}")))?
            .port();

        let mut raw_token = [0u8; 16];
        getrandom::fill(&mut raw_token).map_err(|e| IdeError::internal(format!("token generation failed: {e}")))?;
        let token_b64 = URL_SAFE_NO_PAD.encode(raw_token);
        let token_key = derive_token_key(&token_b64)?;

        let hosts = if bind_addr.is_some_and(|a| a.ip().is_loopback()) {
            vec!["127.0.0.1".into()]
        } else {
            discover_local_hosts()
        };
        let label = label
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(crate::mobile_hub::machine_hostname);
        let user = current_username();
        let ssh_port = 22u16;
        let host_fingerprint = read_local_ssh_host_fingerprint();
        let pair_uri = build_pair_uri(&hosts, ssh_port, &user, &host_fingerprint, pair_port, &token_b64, &label);
        let ssh_fallback_uri = build_ssh_fallback_uri(&hosts[0], ssh_port, &user, &host_fingerprint, &label);

        let qr_primary = QrMatrix::encode_bytes(pair_uri.as_bytes())?;
        let qr_fallback = QrMatrix::encode_bytes(ssh_fallback_uri.as_bytes())?;

        let expires_at_ms = now_ms_f64() + f64::from(ttl) * 1000.0;
        let session_id = uuid::Uuid::new_v4().to_string();
        let cancel = CancellationToken::new();
        let state = Arc::new(Mutex::new(MobilePairState::Waiting { expires_at_ms }));

        *self.active.lock() =
            Some(ActivePairing { session_id: session_id.clone(), cancel: cancel.clone(), state: state.clone() });

        let host_fp_task = host_fingerprint.clone();
        tokio::spawn(async move {
            run_pairing_listener(
                listener,
                home,
                host_fp_task,
                token_key,
                Duration::from_secs(u64::from(ttl)),
                cancel,
                state,
            )
            .await;
        });

        Ok(MobilePairSessionInfo {
            session_id,
            label,
            user,
            ssh_port,
            hosts,
            host_fingerprint,
            pair_port,
            pair_uri,
            ssh_fallback_uri,
            qr_size: qr_primary.size as u32,
            qr_modules: qr_primary.packed_bits(),
            fallback_qr_size: qr_fallback.size as u32,
            fallback_qr_modules: qr_fallback.packed_bits(),
            expires_at_ms,
        })
    }

    pub fn cancel(&self) {
        if let Some(active) = self.active.lock().take() {
            active.cancel.cancel();
            let mut st = active.state.lock();
            if matches!(*st, MobilePairState::Waiting { .. }) {
                *st = MobilePairState::Cancelled;
            }
        }
    }

    pub fn status(&self) -> MobilePairStatus {
        let guard = self.active.lock();
        match guard.as_ref() {
            Some(active) => {
                MobilePairStatus { session_id: Some(active.session_id.clone()), state: active.state.lock().clone() }
            }
            None => MobilePairStatus { session_id: None, state: MobilePairState::Idle },
        }
    }
}

async fn run_pairing_listener(
    listener: TcpListener,
    home: PathBuf,
    host_fp: String,
    token_key: [u8; 32],
    ttl: Duration,
    cancel: CancellationToken,
    state: Arc<Mutex<MobilePairState>>,
) {
    let deadline = tokio::time::Instant::now() + ttl;
    let mut failed_attempts = 0u32;

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let mut st = state.lock();
                if matches!(*st, MobilePairState::Waiting { .. }) {
                    *st = MobilePairState::Cancelled;
                }
                break;
            }
            _ = tokio::time::sleep_until(deadline) => {
                let mut st = state.lock();
                if matches!(*st, MobilePairState::Waiting { .. }) {
                    *st = MobilePairState::Expired;
                }
                break;
            }
            accepted = listener.accept() => {
                let Ok((stream, _peer_addr)) = accepted else {
                    break;
                };
                match handle_pair_connection(stream, &home, &host_fp, &token_key).await {
                    Ok(device) => {
                        *state.lock() = MobilePairState::Paired { device };
                        // Single-use: close the ephemeral listener immediately after success.
                        break;
                    }
                    Err(msg) => {
                        failed_attempts += 1;
                        if failed_attempts >= MAX_FAILED_ATTEMPTS {
                            *state.lock() = MobilePairState::Failed { message: msg };
                            break;
                        }
                    }
                }
            }
        }
    }
}

async fn handle_pair_connection(
    stream: tokio::net::TcpStream,
    home: &Path,
    host_fp: &str,
    token_key: &[u8; 32],
) -> Result<PairedMobileDevice, String> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let read_res = tokio::time::timeout(Duration::from_secs(10), reader.read_line(&mut line)).await;
    let Ok(Ok(n)) = read_res else {
        return Err("timed out waiting for mobile pairing hello".into());
    };
    if n == 0 || line.len() > 16 * 1024 {
        return Err("invalid mobile pairing frame".into());
    }
    let hello: PairClientHello = serde_json::from_str(&line).map_err(|e| format!("invalid pairing JSON: {e}"))?;
    let expected = compute_client_proof(token_key, host_fp, &hello.client_nonce, &hello.device_name, &hello.public_key);
    let supplied_bytes = URL_SAFE_NO_PAD.decode(hello.proof.as_bytes()).ok().and_then(|v| <[u8; 32]>::try_from(v).ok());
    let valid_proof = supplied_bytes.is_some_and(|bytes| blake3::Hash::from(bytes) == expected);
    if !valid_proof {
        let ack = PairServerAck {
            ok: false,
            device_id: None,
            server_proof: None,
            error: Some("authentication proof mismatch".into()),
        };
        let _ = write_ack(&mut write_half, &ack).await;
        return Err("authentication proof mismatch".into());
    }

    let device = match trust_mobile_key(home, &hello.public_key, &hello.device_name) {
        Ok(dev) => dev,
        Err(e) => {
            let ack = PairServerAck { ok: false, device_id: None, server_proof: None, error: Some(e.message.clone()) };
            let _ = write_ack(&mut write_half, &ack).await;
            return Err(e.message);
        }
    };

    let server_proof = compute_server_proof(token_key, host_fp, &hello.client_nonce, &device.id);
    let ack = PairServerAck {
        ok: true,
        device_id: Some(device.id.clone()),
        server_proof: Some(URL_SAFE_NO_PAD.encode(server_proof.as_bytes())),
        error: None,
    };
    let _ = write_ack(&mut write_half, &ack).await;
    Ok(device)
}

async fn write_ack(writer: &mut tokio::net::tcp::OwnedWriteHalf, ack: &PairServerAck) -> std::io::Result<()> {
    let mut payload = serde_json::to_vec(ack).unwrap_or_default();
    payload.push(b'\n');
    writer.write_all(&payload).await?;
    writer.flush().await
}

/// Interactive CLI entrypoint for `openidea-server --pair-mobile`.
pub async fn run_cli_pair(label: Option<String>, timeout_secs: Option<u32>) -> i32 {
    let home = dirs::home_dir().unwrap_or_default();
    let mgr = MobilePairManager::default();
    let session = match mgr.start(home, label, timeout_secs, None).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: {}", e.message);
            return 1;
        }
    };
    let qr = QrMatrix::from_packed(session.qr_size as usize, &session.qr_modules);
    println!("Scan this QR code in OpenIDEA Mobile (expires in {}s):", timeout_secs.unwrap_or(DEFAULT_PAIR_TTL_SECS));
    println!();
    println!("{}", qr.to_terminal_utf8());
    println!("Machine:     {}", session.label);
    println!("SSH user:    {} (port {})", session.user, session.ssh_port);
    println!("Hosts:       {}", session.hosts.join(", "));
    println!("Host key:    {}", session.host_fingerprint);
    println!("Pair URI:    {}", session.pair_uri);
    println!("SSH fallback:{}", session.ssh_fallback_uri);

    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        match mgr.status().state {
            MobilePairState::Waiting { .. } => continue,
            MobilePairState::Paired { device } => {
                println!(
                    "\nPaired mobile device '{}' ({}) — key {} added to ~/.ssh/authorized_keys. Pairing listener closed.",
                    device.name, device.id, device.fingerprint
                );
                return 0;
            }
            MobilePairState::Expired => {
                eprintln!(
                    "\nPairing timed out. Run `openidea-server --pair-mobile` again to generate a fresh QR code."
                );
                return 1;
            }
            MobilePairState::Cancelled | MobilePairState::Idle => return 1,
            MobilePairState::Failed { message } => {
                eprintln!("\nPairing failed: {message}");
                return 1;
            }
        }
    }
}

// =============================================================================
// Pure-Rust FIPS 180-4 SHA-256 (for OpenSSH `SHA256:...` public key fingerprints)
// =============================================================================

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
        0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
        0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
        0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
        0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
        0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] =
        [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let bit_len = (data.len() as u64) * 8;
    let mut buf = data.to_vec();
    buf.push(0x80);
    while (buf.len() % 64) != 56 {
        buf.push(0);
    }
    buf.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in buf.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[4 * i..4 * i + 4].try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

// =============================================================================
// Pure-Rust ISO/IEC 18004 QR Code Encoder (Byte mode, EC Level L, Versions 1..14)
// =============================================================================

#[derive(Clone, Debug)]
pub struct QrMatrix {
    pub size: usize,
    pub modules: Vec<bool>,
}

struct VersionSpec {
    version: usize,
    total_data_cw: usize,
    ec_per_block: usize,
    g1_blocks: usize,
    g1_data_cw: usize,
    g2_blocks: usize,
    g2_data_cw: usize,
    align: &'static [usize],
}

// ISO/IEC 18004 Table 9 (Error Correction Level L), Versions 1..=14 (up to 458 bytes).
const QR_VERSIONS_L: &[VersionSpec] = &[
    VersionSpec {
        version: 1,
        total_data_cw: 19,
        ec_per_block: 7,
        g1_blocks: 1,
        g1_data_cw: 19,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[],
    },
    VersionSpec {
        version: 2,
        total_data_cw: 34,
        ec_per_block: 10,
        g1_blocks: 1,
        g1_data_cw: 34,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 18],
    },
    VersionSpec {
        version: 3,
        total_data_cw: 55,
        ec_per_block: 15,
        g1_blocks: 1,
        g1_data_cw: 55,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 22],
    },
    VersionSpec {
        version: 4,
        total_data_cw: 80,
        ec_per_block: 20,
        g1_blocks: 1,
        g1_data_cw: 80,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 26],
    },
    VersionSpec {
        version: 5,
        total_data_cw: 108,
        ec_per_block: 26,
        g1_blocks: 1,
        g1_data_cw: 108,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 30],
    },
    VersionSpec {
        version: 6,
        total_data_cw: 136,
        ec_per_block: 18,
        g1_blocks: 2,
        g1_data_cw: 68,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 34],
    },
    VersionSpec {
        version: 7,
        total_data_cw: 156,
        ec_per_block: 20,
        g1_blocks: 2,
        g1_data_cw: 78,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 22, 38],
    },
    VersionSpec {
        version: 8,
        total_data_cw: 194,
        ec_per_block: 24,
        g1_blocks: 2,
        g1_data_cw: 97,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 24, 42],
    },
    VersionSpec {
        version: 9,
        total_data_cw: 232,
        ec_per_block: 30,
        g1_blocks: 2,
        g1_data_cw: 116,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 26, 46],
    },
    VersionSpec {
        version: 10,
        total_data_cw: 274,
        ec_per_block: 18,
        g1_blocks: 2,
        g1_data_cw: 68,
        g2_blocks: 2,
        g2_data_cw: 69,
        align: &[6, 28, 50],
    },
    VersionSpec {
        version: 11,
        total_data_cw: 324,
        ec_per_block: 20,
        g1_blocks: 4,
        g1_data_cw: 81,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 30, 54],
    },
    VersionSpec {
        version: 12,
        total_data_cw: 370,
        ec_per_block: 24,
        g1_blocks: 2,
        g1_data_cw: 92,
        g2_blocks: 2,
        g2_data_cw: 93,
        align: &[6, 32, 58],
    },
    VersionSpec {
        version: 13,
        total_data_cw: 428,
        ec_per_block: 26,
        g1_blocks: 4,
        g1_data_cw: 107,
        g2_blocks: 0,
        g2_data_cw: 0,
        align: &[6, 34, 62],
    },
    VersionSpec {
        version: 14,
        total_data_cw: 461,
        ec_per_block: 30,
        g1_blocks: 3,
        g1_data_cw: 115,
        g2_blocks: 1,
        g2_data_cw: 116,
        align: &[6, 26, 46, 66],
    },
];

impl QrMatrix {
    pub fn encode_bytes(data: &[u8]) -> IdeResult<Self> {
        let spec = QR_VERSIONS_L
            .iter()
            .find(|v| {
                let len_bits = if v.version <= 9 { 8 } else { 16 };
                let needed_bits = 4 + len_bits + data.len() * 8;
                needed_bits <= v.total_data_cw * 8
            })
            .ok_or_else(|| IdeError::invalid("QR payload exceeds supported version 14 capacity"))?;

        // Build byte-mode bit stream.
        let mut bits: Vec<bool> = Vec::with_capacity(spec.total_data_cw * 8);
        let push_bits = |bits: &mut Vec<bool>, val: u32, count: usize| {
            for shift in (0..count).rev() {
                bits.push(((val >> shift) & 1) != 0);
            }
        };
        push_bits(&mut bits, 0b0100, 4); // Byte mode indicator
        let len_bits = if spec.version <= 9 { 8 } else { 16 };
        push_bits(&mut bits, data.len() as u32, len_bits);
        for &b in data {
            push_bits(&mut bits, u32::from(b), 8);
        }
        let max_bits = spec.total_data_cw * 8;
        let term = (max_bits - bits.len()).min(4);
        push_bits(&mut bits, 0, term);
        while !bits.len().is_multiple_of(8) {
            bits.push(false);
        }
        let mut data_cw: Vec<u8> = bits
            .as_chunks::<8>()
            .0
            .iter()
            .map(|c| c.iter().fold(0u8, |acc, &bit| (acc << 1) | u8::from(bit)))
            .collect();
        let mut pad_idx = 0usize;
        while data_cw.len() < spec.total_data_cw {
            data_cw.push(if pad_idx.is_multiple_of(2) { 0xEC } else { 0x11 });
            pad_idx += 1;
        }

        // Split into RS blocks and interleave data + error correction codewords.
        let mut data_blocks: Vec<Vec<u8>> = Vec::new();
        let mut ec_blocks: Vec<Vec<u8>> = Vec::new();
        let mut offset = 0usize;
        let rs_gen = rs_generator(spec.ec_per_block);
        for (blocks, cw_len) in [(spec.g1_blocks, spec.g1_data_cw), (spec.g2_blocks, spec.g2_data_cw)] {
            for _ in 0..blocks {
                let block = data_cw[offset..offset + cw_len].to_vec();
                offset += cw_len;
                ec_blocks.push(rs_remainder(&block, &rs_gen));
                data_blocks.push(block);
            }
        }
        let max_data_len = data_blocks.iter().map(Vec::len).max().unwrap_or(0);
        let mut codewords =
            Vec::with_capacity(spec.total_data_cw + (spec.g1_blocks + spec.g2_blocks) * spec.ec_per_block);
        for i in 0..max_data_len {
            for block in &data_blocks {
                if let Some(&b) = block.get(i) {
                    codewords.push(b);
                }
            }
        }
        for i in 0..spec.ec_per_block {
            for ec in &ec_blocks {
                codewords.push(ec[i]);
            }
        }

        let size = spec.version * 4 + 17;
        let mut modules = vec![false; size * size];
        let mut is_func = vec![false; size * size];
        let set_func = |m: &mut [bool], f: &mut [bool], x: usize, y: usize, dark: bool| {
            m[y * size + x] = dark;
            f[y * size + x] = true;
        };

        // Finder patterns + separators.
        for (fx, fy) in [(0usize, 0usize), (size - 7, 0), (0, size - 7)] {
            for dy in -1isize..=7 {
                for dx in -1isize..=7 {
                    let x = fx as isize + dx;
                    let y = fy as isize + dy;
                    if x < 0 || y < 0 || x >= size as isize || y >= size as isize {
                        continue;
                    }
                    let dist = dx.abs_diff(3).max(dy.abs_diff(3));
                    let dark = dist != 2 && dist != 4;
                    set_func(&mut modules, &mut is_func, x as usize, y as usize, dark);
                }
            }
        }

        // Timing patterns.
        for i in 8..size - 8 {
            let dark = i.is_multiple_of(2);
            set_func(&mut modules, &mut is_func, i, 6, dark);
            set_func(&mut modules, &mut is_func, 6, i, dark);
        }

        // Alignment patterns.
        for &ax in spec.align {
            for &ay in spec.align {
                if is_func[ay * size + ax] {
                    continue;
                }
                for dy in -2isize..=2 {
                    for dx in -2isize..=2 {
                        let dist = dx.unsigned_abs().max(dy.unsigned_abs());
                        let dark = dist != 1;
                        set_func(
                            &mut modules,
                            &mut is_func,
                            (ax as isize + dx) as usize,
                            (ay as isize + dy) as usize,
                            dark,
                        );
                    }
                }
            }
        }

        // Reserve format info + dark module.
        for i in 0..9 {
            if i != 6 {
                set_func(&mut modules, &mut is_func, 8, i, false);
                set_func(&mut modules, &mut is_func, i, 8, false);
            }
        }
        for i in 0..8 {
            set_func(&mut modules, &mut is_func, size - 1 - i, 8, false);
            set_func(&mut modules, &mut is_func, 8, size - 1 - i, false);
        }
        set_func(&mut modules, &mut is_func, 8, size - 8, true);

        // Version info blocks for versions >= 7.
        if spec.version >= 7 {
            let vbits = version_info_bits(spec.version as u32);
            for i in 0..18 {
                let dark = ((vbits >> i) & 1) != 0;
                let a = size - 11 + (i % 3);
                let b = i / 3;
                set_func(&mut modules, &mut is_func, a, b, dark);
                set_func(&mut modules, &mut is_func, b, a, dark);
            }
        }

        // Place data bits in zig-zag columns.
        let mut bit_idx = 0usize;
        let total_bits = codewords.len() * 8;
        let mut right = size as isize - 1;
        let mut upward = true;
        while right >= 1 {
            if right == 6 {
                right -= 1;
            }
            for step in 0..size {
                let y = if upward { size - 1 - step } else { step };
                for dx in 0..2 {
                    let x = (right - dx) as usize;
                    if !is_func[y * size + x] {
                        let dark = if bit_idx < total_bits {
                            let byte = codewords[bit_idx / 8];
                            ((byte >> (7 - (bit_idx % 8))) & 1) != 0
                        } else {
                            false
                        };
                        modules[y * size + x] = dark;
                        bit_idx += 1;
                    }
                }
            }
            upward = !upward;
            right -= 2;
        }

        // Apply Mask 0 ((x + y) % 2 == 0) + EC Level L format info (BCH 15,5).
        let mask = 0u32;
        for y in 0..size {
            for x in 0..size {
                if !is_func[y * size + x] && (x + y).is_multiple_of(2) {
                    modules[y * size + x] = !modules[y * size + x];
                }
            }
        }
        write_format_bits(&mut modules, size, 0b01, mask); // 01 = Error Correction Level L

        Ok(Self { size, modules })
    }

    pub fn packed_bits(&self) -> String {
        self.modules.iter().map(|&m| if m { '1' } else { '0' }).collect()
    }

    pub fn from_packed(size: usize, packed: &str) -> Self {
        let modules = packed.bytes().map(|b| b == b'1').collect();
        Self { size, modules }
    }

    /// Renders the QR matrix using Unicode half-blocks (`▀`, `▄`, `█`, ` `) for crisp terminal scanning.
    pub fn to_terminal_utf8(&self) -> String {
        let quiet = 2isize;
        let total = self.size as isize + quiet * 2;
        let at = |x: isize, y: isize| -> bool {
            let mx = x - quiet;
            let my = y - quiet;
            if mx < 0 || my < 0 || mx >= self.size as isize || my >= self.size as isize {
                false
            } else {
                self.modules[my as usize * self.size + mx as usize]
            }
        };
        let mut out = String::new();
        let mut y = 0isize;
        while y < total {
            for x in 0..total {
                // Invert for typical dark terminals: light background modules drawn filled.
                let top = !at(x, y);
                let bot = if y + 1 < total { !at(x, y + 1) } else { true };
                let ch = match (top, bot) {
                    (true, true) => '█',
                    (true, false) => '▀',
                    (false, true) => '▄',
                    (false, false) => ' ',
                };
                out.push(ch);
            }
            out.push('\n');
            y += 2;
        }
        out
    }
}

fn gf_mul(mut x: u8, mut y: u8) -> u8 {
    let mut z = 0u8;
    for _ in 0..8 {
        if (y & 1) != 0 {
            z ^= x;
        }
        let hi = (x & 0x80) != 0;
        x <<= 1;
        if hi {
            x ^= 0x1D;
        }
        y >>= 1;
    }
    z
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut poly = vec![0u8; degree];
    poly[degree - 1] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for j in 0..degree {
            poly[j] = gf_mul(poly[j], root);
            if j + 1 < degree {
                poly[j] ^= poly[j + 1];
            }
        }
        root = gf_mul(root, 0x02);
    }
    poly
}

fn rs_remainder(data: &[u8], gen_poly: &[u8]) -> Vec<u8> {
    let mut rem = vec![0u8; gen_poly.len()];
    for &b in data {
        let factor = b ^ rem[0];
        rem.rotate_left(1);
        *rem.last_mut().unwrap() = 0;
        for (r, &g) in rem.iter_mut().zip(gen_poly) {
            *r ^= gf_mul(g, factor);
        }
    }
    rem
}

fn format_info_bits(ec_bits: u32, mask: u32) -> u32 {
    let data = (ec_bits << 3) | mask;
    let mut rem = data;
    for _ in 0..10 {
        rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
    }
    ((data << 10) | rem) ^ 0x5412
}

fn version_info_bits(version: u32) -> u32 {
    let mut rem = version;
    for _ in 0..12 {
        rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1F25);
    }
    (version << 12) | rem
}

fn write_format_bits(modules: &mut [bool], size: usize, ec_bits: u32, mask: u32) {
    let bits = format_info_bits(ec_bits, mask);
    let bit = |i: usize| ((bits >> i) & 1) != 0;
    for i in 0..=5 {
        modules[i * size + 8] = bit(i);
    }
    modules[7 * size + 8] = bit(6);
    modules[8 * size + 8] = bit(7);
    modules[8 * size + 7] = bit(8);
    for i in 9..15 {
        modules[8 * size + (14 - i)] = bit(i);
    }
    for i in 0..8 {
        modules[8 * size + (size - 1 - i)] = bit(i);
    }
    for i in 8..15 {
        modules[(size - 15 + i) * size + 8] = bit(i);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ed25519_pubkey() -> String {
        // Valid 51-byte SSH Ed25519 wire blob (11-byte "ssh-ed25519" + 32-byte key).
        let mut blob = Vec::new();
        blob.extend_from_slice(&11u32.to_be_bytes());
        blob.extend_from_slice(b"ssh-ed25519");
        blob.extend_from_slice(&32u32.to_be_bytes());
        blob.extend_from_slice(&[7u8; 32]);
        format!("ssh-ed25519 {}", base64::engine::general_purpose::STANDARD.encode(blob))
    }

    #[test]
    fn validates_trusts_lists_and_revokes_mobile_authorized_keys() {
        let home = tempfile::tempdir().unwrap();
        let existing_key = format!("{} user@laptop\n", sample_ed25519_pubkey());
        std::fs::create_dir_all(home.path().join(".ssh")).unwrap();
        std::fs::write(home.path().join(".ssh/authorized_keys"), &existing_key).unwrap();

        // Reject injected newlines or unsupported key types.
        assert!(validate_ssh_public_key("ssh-ed25519 AAAA\ncommand=\"evil\"").is_err());
        assert!(validate_ssh_public_key("ssh-dss AAAA").is_err());

        let pubkey = sample_ed25519_pubkey();
        let dev = trust_mobile_key(home.path(), &pubkey, "iPhone 16 Pro").unwrap();
        assert_eq!(dev.name, "iPhone 16 Pro");
        assert!(dev.fingerprint.starts_with("SHA256:"));

        // Idempotent re-trust returns the same device without duplicating lines.
        let dev2 = trust_mobile_key(home.path(), &pubkey, "iPhone 16 Pro").unwrap();
        assert_eq!(dev2.id, dev.id);

        let listed = list_paired_devices(home.path()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, dev.id);

        assert!(revoke_paired_device(home.path(), &dev.id).unwrap());
        assert!(list_paired_devices(home.path()).unwrap().is_empty());
        // Original non-mobile key remains untouched.
        let final_text = std::fs::read_to_string(home.path().join(".ssh/authorized_keys")).unwrap();
        assert_eq!(final_text, existing_key);
    }

    #[test]
    fn qr_encoder_handles_realistic_pairing_uri_and_finder_patterns() {
        let uri = build_pair_uri(
            &["100.84.12.9".into(), "linux-devbox".into()],
            22,
            "dengliu",
            "SHA256:9kF4vL8rAbCdEfGhIjKlMnOpQrStUvWxYz012345678",
            49152,
            "AAAAAAAAAAAAAAAAAAAAAA",
            "linux-devbox",
        );
        let qr = QrMatrix::encode_bytes(uri.as_bytes()).unwrap();
        assert!(qr.size >= 21 && (qr.size - 17).is_multiple_of(4));
        assert_eq!(qr.modules.len(), qr.size * qr.size);
        // Top-left 7x7 finder corners must be dark.
        assert!(qr.modules[0]);
        assert!(qr.modules[6]);
        assert!(qr.modules[6 * qr.size]);
        assert!(qr.modules[3 * qr.size + 3]);
        assert!(!qr.to_terminal_utf8().is_empty());
    }

    #[tokio::test]
    async fn pairing_listener_authenticates_deploys_key_and_closes_immediately() {
        let home = tempfile::tempdir().unwrap();
        let mgr = MobilePairManager::default();
        let session = mgr
            .start(
                home.path().to_path_buf(),
                Some("test-box".into()),
                Some(30),
                Some(SocketAddr::from(([127, 0, 0, 1], 0))),
            )
            .await
            .unwrap();

        let tok = session.pair_uri.split("tok=").nth(1).unwrap().split('&').next().unwrap();
        let token_key = derive_token_key(tok).unwrap();
        let pubkey = sample_ed25519_pubkey();
        let nonce = "nonce-123456";
        let proof = compute_client_proof(&token_key, &session.host_fingerprint, nonce, "iPhone 16", &pubkey);

        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", session.pair_port)).await.unwrap();
        let hello = PairClientHello {
            client_nonce: nonce.into(),
            device_name: "iPhone 16".into(),
            public_key: pubkey.clone(),
            proof: URL_SAFE_NO_PAD.encode(proof.as_bytes()),
        };
        let mut line = serde_json::to_vec(&hello).unwrap();
        line.push(b'\n');
        stream.write_all(&line).await.unwrap();
        stream.flush().await.unwrap();

        let mut reader = BufReader::new(stream);
        let mut reply = String::new();
        reader.read_line(&mut reply).await.unwrap();
        let ack: PairServerAck = serde_json::from_str(&reply).unwrap();
        assert!(ack.ok, "unexpected failure: {:?}", ack.error);
        let device_id = ack.device_id.unwrap();
        let expected_srv = compute_server_proof(&token_key, &session.host_fingerprint, nonce, &device_id);
        assert_eq!(ack.server_proof.as_deref(), Some(URL_SAFE_NO_PAD.encode(expected_srv.as_bytes()).as_str()));

        // Wait briefly for listener teardown and verify status is Paired.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(matches!(mgr.status().state, MobilePairState::Paired { .. }));
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", session.pair_port)).await.is_err());
        assert_eq!(list_paired_devices(home.path()).unwrap().len(), 1);
    }
}

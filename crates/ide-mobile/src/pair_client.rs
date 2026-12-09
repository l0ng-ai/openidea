//! Mobile-side QR code parser and authenticated SSH key deployment handshake client.

use crate::identity::MobileIdentity;
use crate::protocol::{
    MobileError, MobileResult, PairClientHello, PairServerAck, ProvisionedProject, compute_client_proof,
    compute_server_proof, derive_token_key,
};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum QrPairPayload {
    /// Primary 1-scan ephemeral LAN/Tailscale key deployment (`openidea://pair/v1?...`).
    DirectDeploy {
        hosts: Vec<String>,
        ssh_port: u16,
        user: String,
        host_fingerprint: String,
        pair_port: u16,
        token: String,
        label: String,
    },
    /// Zero-port Tailscale SSH / one-time SSH URI fallback (`ssh://user@host:port?fp=...`).
    SshFallback { host: String, ssh_port: u16, user: String, host_fingerprint: Option<String>, label: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedMachineConfig {
    pub id: String,
    pub label: String,
    pub host: String,
    pub ssh_port: u16,
    pub user: String,
    pub host_fingerprint: String,
    pub remote_device_id: Option<String>,
    pub server_command: Option<String>,
    /// Optional direct VM iroh `EndpointAddr` JSON for NAT/firewall P2P fallback (zero Desktop relay).
    #[serde(default)]
    pub iroh_addr: Option<serde_json::Value>,
    /// Preferred direct transport (`"directSsh"` or `"directIroh"`).
    #[serde(default)]
    pub transport: Option<String>,
    /// Known cold/recent projects provisioned by Desktop so Closed projects show immediately.
    #[serde(default)]
    pub known_projects: Vec<ProvisionedProject>,
}

fn decode_uri_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h << 4) | l);
            i += 3;
            continue;
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for part in query.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            map.insert(decode_uri_component(k), decode_uri_component(v));
        }
    }
    map
}

/// Parses either a primary `openidea://pair/v1?...` or fallback `ssh://...` QR payload.
pub fn parse_qr_payload(raw: &str) -> MobileResult<QrPairPayload> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("openidea://pair/v1?") {
        let q = parse_query(rest);
        let hosts: Vec<String> = q
            .get("hosts")
            .map(|h| h.split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        if hosts.is_empty() {
            return Err(MobileError::invalid("QR payload has no reachable hosts"));
        }
        let ssh_port = q.get("port").and_then(|p| p.parse::<u16>().ok()).filter(|&p| p > 0).unwrap_or(22);
        let user = q
            .get("user")
            .filter(|u| !u.trim().is_empty())
            .cloned()
            .ok_or_else(|| MobileError::invalid("QR payload missing `user`"))?;
        let host_fingerprint = q
            .get("fp")
            .filter(|fp| !fp.trim().is_empty())
            .cloned()
            .ok_or_else(|| MobileError::invalid("QR payload missing `fp`"))?;
        let pair_port = q
            .get("pair")
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
            .ok_or_else(|| MobileError::invalid("QR payload missing `pair` port"))?;
        let token = q
            .get("tok")
            .filter(|t| !t.trim().is_empty())
            .cloned()
            .ok_or_else(|| MobileError::invalid("QR payload missing `tok`"))?;
        let label = q.get("label").filter(|l| !l.trim().is_empty()).cloned().unwrap_or_else(|| hosts[0].clone());
        return Ok(QrPairPayload::DirectDeploy { hosts, ssh_port, user, host_fingerprint, pair_port, token, label });
    }

    if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let (authority, query) = rest.split_once('?').unwrap_or((rest, ""));
        let q = parse_query(query);
        let (user, host_port) =
            authority.split_once('@').ok_or_else(|| MobileError::invalid("SSH QR URI must include user@host"))?;
        let (host, ssh_port) = match host_port.rsplit_once(':') {
            Some((h, p)) if p.parse::<u16>().is_ok() => (h.to_owned(), p.parse::<u16>().unwrap()),
            _ => (host_port.to_owned(), 22),
        };
        if host.is_empty() || user.is_empty() {
            return Err(MobileError::invalid("SSH QR URI missing user or host"));
        }
        let label = q.get("label").filter(|l| !l.trim().is_empty()).cloned().unwrap_or_else(|| host.clone());
        return Ok(QrPairPayload::SshFallback {
            host,
            ssh_port,
            user: decode_uri_component(user),
            host_fingerprint: q.get("fp").cloned(),
            label,
        });
    }

    Err(MobileError::invalid("unrecognized QR pairing URI (expected openidea://pair/v1 or ssh://)"))
}

/// Connects to the first reachable candidate host from the QR payload, executes mutual keyed
/// proof authentication, deploys `identity`'s SSH public key, and returns a pinned [`PairedMachineConfig`].
pub async fn complete_qr_pairing(
    payload: &QrPairPayload,
    identity: &MobileIdentity,
    device_name: &str,
) -> MobileResult<PairedMachineConfig> {
    match payload {
        QrPairPayload::SshFallback { host, ssh_port, user, host_fingerprint, label } => Ok(PairedMachineConfig {
            id: uuid::Uuid::new_v4().to_string(),
            label: label.clone(),
            host: host.clone(),
            ssh_port: *ssh_port,
            user: user.clone(),
            host_fingerprint: host_fingerprint.clone().unwrap_or_default(),
            remote_device_id: None,
            server_command: None,
            iroh_addr: None,
            transport: Some("directSsh".into()),
            known_projects: Vec::new(),
        }),
        QrPairPayload::DirectDeploy { hosts, ssh_port, user, host_fingerprint, pair_port, token, label } => {
            let token_key = derive_token_key(token)?;
            let (chosen_host, stream) = connect_first_reachable(hosts, *pair_port).await?;
            let mut nonce_bytes = [0u8; 16];
            getrandom::fill(&mut nonce_bytes).map_err(|e| MobileError::internal(format!("CSPRNG failed: {e}")))?;
            let client_nonce = URL_SAFE_NO_PAD.encode(nonce_bytes);
            let proof = compute_client_proof(
                &token_key,
                host_fingerprint,
                &client_nonce,
                device_name,
                identity.public_key_openssh(),
            );
            let hello = PairClientHello {
                client_nonce: client_nonce.clone(),
                device_name: device_name.to_owned(),
                public_key: identity.public_key_openssh().to_owned(),
                proof: URL_SAFE_NO_PAD.encode(proof.as_bytes()),
            };
            let (read_half, mut write_half) = stream.into_split();
            let mut raw = serde_json::to_vec(&hello).map_err(|e| MobileError::internal(e.to_string()))?;
            raw.push(b'\n');
            write_half
                .write_all(&raw)
                .await
                .map_err(|e| MobileError::io(format!("failed writing pairing hello: {e}")))?;
            write_half.flush().await.map_err(|e| MobileError::io(format!("failed flushing pairing hello: {e}")))?;

            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(10), reader.read_line(&mut line))
                .await
                .map_err(|_| MobileError::io("timed out waiting for pairing acknowledgement"))?
                .map_err(|e| MobileError::io(format!("failed reading pairing ack: {e}")))?;

            let ack: PairServerAck =
                serde_json::from_str(&line).map_err(|e| MobileError::protocol(format!("invalid pairing ack: {e}")))?;
            if !ack.ok {
                return Err(MobileError::protocol(ack.error.unwrap_or_else(|| "machine rejected pairing".into())));
            }
            let device_id = ack.device_id.ok_or_else(|| MobileError::protocol("pairing ack missing deviceId"))?;
            let server_proof_b64 =
                ack.server_proof.ok_or_else(|| MobileError::protocol("pairing ack missing serverProof"))?;
            let expected = compute_server_proof(&token_key, host_fingerprint, &client_nonce, &device_id);
            let supplied = URL_SAFE_NO_PAD
                .decode(server_proof_b64.as_bytes())
                .ok()
                .and_then(|v| <[u8; 32]>::try_from(v).ok())
                .ok_or_else(|| MobileError::protocol("malformed server pairing proof"))?;
            if blake3::Hash::from(supplied) != expected {
                return Err(MobileError::protocol("server pairing proof verification failed"));
            }

            Ok(PairedMachineConfig {
                id: uuid::Uuid::new_v4().to_string(),
                label: label.clone(),
                host: chosen_host,
                ssh_port: *ssh_port,
                user: user.clone(),
                host_fingerprint: host_fingerprint.clone(),
                remote_device_id: Some(device_id),
                server_command: None,
                iroh_addr: None,
                transport: Some("directSsh".into()),
                known_projects: Vec::new(),
            })
        }
    }
}

async fn connect_first_reachable(hosts: &[String], port: u16) -> MobileResult<(String, TcpStream)> {
    let mut last_err = String::from("no candidate hosts provided");
    for host in hosts {
        match tokio::time::timeout(Duration::from_secs(4), TcpStream::connect((host.as_str(), port))).await {
            Ok(Ok(stream)) => return Ok((host.clone(), stream)),
            Ok(Err(e)) => last_err = format!("{host}:{port}: {e}"),
            Err(_) => last_err = format!("{host}:{port}: connection timed out"),
        }
    }
    Err(MobileError::io(format!("cannot reach pairing endpoint ({last_err})")))
}

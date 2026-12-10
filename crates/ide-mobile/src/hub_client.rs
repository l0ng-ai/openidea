//! Direct SSH JSON-RPC client for `openidea-server --mobile-hub`.
//!
//! Uses pure-Rust `russh` with out-of-band SHA-256 host key pinning from QR pairing,
//! keeping the mobile client free of desktop crates (`portable-pty`, `keyring`, `ide-host`).

use crate::identity::MobileIdentity;
use crate::pair_client::PairedMachineConfig;
use crate::protocol::{DirEntry, DiscoveredHost, HubInfo, HubSnapshot, MobileError, MobileResult, ProjectTabSnapshot};
use ide_jsonrpc::{Handler, Peer, codes};
use russh::client;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};

/// Callback invoked for forwarded `hub.event` and `hub.channel` notifications.
pub type HubNotificationSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct ClientHandler {
    sink: Option<HubNotificationSink>,
}

impl Handler for ClientHandler {
    fn trace_payloads(&self) -> bool {
        false
    }

    fn on_notification(&self, method: &str, params: Value) {
        if let Some(sink) = &self.sink {
            sink(method, params);
        }
    }

    fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
        Err((codes::METHOD_NOT_FOUND, format!("mobile client does not answer {method}")))
    }
}

struct PinnedHostSshHandler {
    expected_fingerprint: String,
}

impl client::Handler for PinnedHostSshHandler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pub_key = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::from(cert.public_key().clone()),
        };
        let actual = pub_key.fingerprint(HashAlg::Sha256).to_string();
        if self.expected_fingerprint.is_empty() {
            // Only permitted for legacy ssh:// URIs without an embedded fingerprint.
            return Ok(true);
        }
        Ok(actual == self.expected_fingerprint)
    }
}

/// Active JSON-RPC connection to a machine's `openidea-server --mobile-hub` (over Direct SSH
/// or Direct VM iroh P2P QUIC — zero Desktop relay in the runtime path).
pub struct HubClient {
    peer: Peer,
    _ssh: Option<client::Handle<PinnedHostSshHandler>>,
    _iroh: Option<iroh::endpoint::Connection>,
}

impl HubClient {
    /// Connects over any async byte stream (used directly by unit tests and custom transports).
    pub async fn connect_stream<R, W>(reader: R, writer: W, sink: Option<HubNotificationSink>) -> MobileResult<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let peer = Peer::connect(reader, writer, Arc::new(ClientHandler { sink }));
        let _: HubInfo = peer
            .request("hub.info", json!({}), None)
            .await
            .map_err(|e| MobileError::protocol(format!("mobile hub handshake failed: {e}")))?;
        Ok(Self { peer, _ssh: None, _iroh: None })
    }

    /// Connects directly to a remote VM's `openidea-server --mobile-hub-iroh` listener over
    /// P2P QUIC (`ide_pair`) for NAT/firewall hosts without a directly reachable SSH port.
    pub async fn connect_iroh(
        endpoint: &iroh::Endpoint,
        addr: iroh::EndpointAddr,
        device_name: &str,
        sink: Option<HubNotificationSink>,
    ) -> MobileResult<Self> {
        let (conn, _welcome, send, recv) = ide_pair::connect(endpoint, addr, device_name, None)
            .await
            .map_err(|e| MobileError::io(format!("direct VM iroh connection failed: {e}")))?;
        let mut client = Self::connect_stream(recv, send, sink).await?;
        client._iroh = Some(conn);
        Ok(client)
    }

    /// Connects directly to `machine` over pure-Rust `russh`, verifies the pinned SHA-256
    /// SSH host key from QR pairing, authenticates with the device's Ed25519 key, and runs
    /// `openidea-server --mobile-hub` over an SSH exec channel.
    pub async fn connect_ssh(
        machine: &PairedMachineConfig,
        identity: &MobileIdentity,
        sink: Option<HubNotificationSink>,
    ) -> MobileResult<Self> {
        let config = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(90)),
            keepalive_interval: Some(Duration::from_secs(20)),
            keepalive_max: 3,
            ..Default::default()
        });
        let handler = PinnedHostSshHandler { expected_fingerprint: machine.host_fingerprint.clone() };
        let mut handle = tokio::time::timeout(
            Duration::from_secs(15),
            client::connect(config, (machine.host.as_str(), machine.ssh_port), handler),
        )
        .await
        .map_err(|_| MobileError::io(format!("SSH connection to {}:{} timed out", machine.host, machine.ssh_port)))?
        .map_err(|e| MobileError::io(format!("SSH connection failed: {e}")))?;

        let key = PrivateKeyWithHashAlg::new(identity.private_key(), None);
        let auth = handle
            .authenticate_publickey(&machine.user, key)
            .await
            .map_err(|e| MobileError::auth(format!("SSH public key auth failed: {e}")))?;
        if !auth.success() {
            return Err(MobileError::auth(format!(
                "SSH key rejected by {}@{} — re-pair via QR code",
                machine.user, machine.host
            )));
        }

        let cmd = machine.server_command.as_deref().unwrap_or(
            "sh -lc 'if command -v openidea-server >/dev/null 2>&1; then exec openidea-server --mobile-hub; \
             else exec \"$HOME/.openidea/bin/openidea-server\" --mobile-hub; fi'",
        );
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| MobileError::io(format!("cannot open SSH session channel: {e}")))?;
        channel
            .exec(true, cmd)
            .await
            .map_err(|e| MobileError::io(format!("failed to start openidea-server --mobile-hub: {e}")))?;
        let stream = channel.into_stream();
        let (r, w) = tokio::io::split(stream);
        let mut client = Self::connect_stream(r, w, sink).await?;
        client._ssh = Some(handle);
        Ok(client)
    }

    pub fn is_closed(&self) -> bool {
        self.peer.is_closed()
    }

    pub async fn info(&self) -> MobileResult<HubInfo> {
        self.peer.request("hub.info", json!({}), None).await.map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub async fn snapshot(&self) -> MobileResult<HubSnapshot> {
        self.peer.request("hub.snapshot", json!({}), None).await.map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub async fn open_project(&self, path: &str) -> MobileResult<ProjectTabSnapshot> {
        self.peer
            .request("hub.open_project", json!({ "path": path }), None)
            .await
            .map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub async fn list_dir(&self, path: &str) -> MobileResult<Vec<DirEntry>> {
        self.peer
            .request("hub.list_dir", json!({ "path": path }), None)
            .await
            .map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub async fn discover_hosts(&self) -> MobileResult<Vec<DiscoveredHost>> {
        self.peer.request("hub.discover_hosts", json!({}), None).await.map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub async fn invoke_project(&self, project_path: &str, cmd: &str, args: Value) -> MobileResult<Value> {
        self.peer
            .request("hub.invoke", json!({ "projectPath": project_path, "cmd": cmd, "args": args }), None)
            .await
            .map_err(|e| MobileError::protocol(e.to_string()))
    }

    pub fn close(&self) {
        self.peer.kill();
        if let Some(conn) = &self._iroh {
            conn.close(0u32.into(), b"closed");
        }
    }
}

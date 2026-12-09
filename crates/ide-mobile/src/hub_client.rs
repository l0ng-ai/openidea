//! Direct SSH JSON-RPC client for `openidea-server --mobile-hub`.

use crate::identity::MobileIdentity;
use crate::pair_client::PairedMachineConfig;
use ide_core::remote_settings::SshAuth;
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use ide_host::mobile_hub::{DirEntry, DiscoveredHost, HubInfo, HubSnapshot, ProjectTabSnapshot};
use ide_jsonrpc::{Handler, Peer, codes};
use ide_ssh::{Session, SshFiles, SshTarget};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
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

/// Active JSON-RPC connection to a machine's `openidea-server --mobile-hub` process.
pub struct HubClient {
    peer: Peer,
    _session: Option<Session>,
}

impl HubClient {
    /// Connects over any async byte stream (used directly by unit tests and custom transports).
    pub async fn connect_stream<R, W>(reader: R, writer: W, sink: Option<HubNotificationSink>) -> IdeResult<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let peer = Peer::connect(reader, writer, Arc::new(ClientHandler { sink }));
        let _: HubInfo = peer
            .request("hub.info", json!({}), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, format!("mobile hub handshake failed: {e}")))?;
        Ok(Self { peer, _session: None })
    }

    /// Connects directly to `machine` over SSH (`crates/ide-ssh` / `russh`) using `identity`
    /// and launches `openidea-server --mobile-hub` on a dedicated SSH exec channel.
    pub async fn connect_ssh(
        machine: &PairedMachineConfig,
        identity: &MobileIdentity,
        known_hosts_path: PathBuf,
        sink: Option<HubNotificationSink>,
    ) -> IdeResult<Self> {
        let (auth, key_file) = match identity.key_file_path() {
            Some(path) => (SshAuth::KeyPair, path.to_string_lossy().into_owned()),
            None => (SshAuth::OpenSsh, String::new()),
        };
        let target = SshTarget {
            host: machine.host.clone(),
            port: Some(machine.ssh_port),
            user: machine.user.clone(),
            auth,
            key_file,
        };
        let files = SshFiles { config: None, known_hosts: known_hosts_path };
        let session = Session::connect(&target, None, &files).await.map_err(IdeError::from)?;
        let cmd = machine.server_command.as_deref().unwrap_or(
            "if command -v openidea-server >/dev/null 2>&1; then exec openidea-server --mobile-hub; \
             else exec \"$HOME/.openidea/bin/openidea-server\" --mobile-hub; fi",
        );
        let stream = session
            .exec_stream(cmd)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("failed to start openidea-server --mobile-hub: {e}")))?;
        let (r, w) = tokio::io::split(stream);
        let mut client = Self::connect_stream(r, w, sink).await?;
        client._session = Some(session);
        Ok(client)
    }

    pub fn is_closed(&self) -> bool {
        self.peer.is_closed()
    }

    pub async fn info(&self) -> IdeResult<HubInfo> {
        self.peer
            .request("hub.info", json!({}), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub async fn snapshot(&self) -> IdeResult<HubSnapshot> {
        self.peer
            .request("hub.snapshot", json!({}), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub async fn open_project(&self, path: &str) -> IdeResult<ProjectTabSnapshot> {
        self.peer
            .request("hub.open_project", json!({ "path": path }), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub async fn list_dir(&self, path: &str) -> IdeResult<Vec<DirEntry>> {
        self.peer
            .request("hub.list_dir", json!({ "path": path }), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub async fn discover_hosts(&self) -> IdeResult<Vec<DiscoveredHost>> {
        self.peer
            .request("hub.discover_hosts", json!({}), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub async fn invoke_project(&self, project_path: &str, cmd: &str, args: Value) -> IdeResult<Value> {
        self.peer
            .request("hub.invoke", json!({ "projectPath": project_path, "cmd": cmd, "args": args }), None)
            .await
            .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))
    }

    pub fn close(&self) {
        self.peer.kill();
    }
}

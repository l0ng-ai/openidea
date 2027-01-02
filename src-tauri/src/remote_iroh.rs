//! Remote development over iroh P2P (`RemoteTarget::Iroh`).
//!
//! Each remote host running `openidea-server --serve` (or an active daemon with `HostPhones`)
//! exposes a persistent iroh endpoint. This desktop pairs once via a one-time `openidea-pair:…`
//! ticket, stores the host's cryptographic identity and address in `config_dir/iroh-hosts.json`,
//! and shares one multiplexed QUIC connection per host across project windows, folder browsing,
//! and forwarded TCP ports.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult};
use ide_host::rpc::Invoke;
use ide_jsonrpc::{Handler, Peer};
use ide_pair::fs::{FsClient, FsEntry, FsError, FsErrorKind};
use ide_pair::{Connection, Endpoint, EndpointAddr, RecvStream, SendStream, Ticket};
use ide_ssh::{CustomRemoteFs, FsFuture, RemoteEntry, RemoteFs};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{State, Window};
use tokio::io::AsyncWriteExt as _;
use tokio::net::TcpListener;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const BROWSE_TIMEOUT: Duration = Duration::from_secs(15);

/// Paired P2P remote host persisted on disk (`config_dir/iroh-hosts.json`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredIrohHost {
    pub id: String,
    pub name: String,
    pub addr: EndpointAddr,
    pub paired_at: u64,
    /// Optional SSH configuration ID linked to this host for 1-click SSH ↔ P2P transport switching.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config: Option<String>,
}

/// Summary of a paired P2P remote host exposed to the frontend.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IrohHostInfo {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config: Option<String>,
}

impl From<&StoredIrohHost> for IrohHostInfo {
    fn from(h: &StoredIrohHost) -> Self {
        Self { id: h.id.clone(), name: h.name.clone(), paired_at: h.paired_at, ssh_config: h.ssh_config.clone() }
    }
}

/// Live transport diagnostics for an active or probed `iroh://` remote host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IrohLinkInfo {
    pub host_id: String,
    pub direct: bool,
    pub rtt_ms: Option<u32>,
    /// True when `OPENIDEA_IROH_RELAY_URL` is configured instead of n0's rate-limited public relay.
    pub custom_relay: bool,
}

fn has_custom_relay() -> bool {
    std::env::var("OPENIDEA_IROH_RELAY_URL").ok().is_some_and(|v| !v.trim().is_empty())
}

fn link_info_from(host_id: &str, quic: &Connection) -> IrohLinkInfo {
    let summary = ide_pair::link_summary(quic);
    IrohLinkInfo {
        host_id: host_id.to_owned(),
        direct: !summary.relayed,
        rtt_ms: (summary.rtt_ms > 0).then_some(summary.rtt_ms),
        custom_relay: has_custom_relay(),
    }
}

/// Thread-safe JSON store of paired remote `openidea-server` hosts.
pub struct IrohHostStore {
    file: PathBuf,
    hosts: Mutex<Vec<StoredIrohHost>>,
}

impl IrohHostStore {
    pub fn load(file: PathBuf) -> Self {
        let hosts = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<StoredIrohHost>>(&s).ok())
            .unwrap_or_default();
        Self { file, hosts: Mutex::new(hosts) }
    }

    pub fn list(&self) -> Vec<IrohHostInfo> {
        self.hosts.lock().iter().map(IrohHostInfo::from).collect()
    }

    pub fn get(&self, id: &str) -> Option<StoredIrohHost> {
        self.hosts.lock().iter().find(|h| h.id == id).cloned()
    }

    pub fn upsert(&self, host: StoredIrohHost) -> IdeResult<()> {
        let mut guard = self.hosts.lock();
        if let Some(existing) = guard.iter_mut().find(|h| h.id == host.id) {
            *existing = host;
        } else {
            guard.push(host);
        }
        save_hosts(&self.file, &guard)
    }

    /// Atomically updates only the display name on the current stored record without overwriting
    /// concurrent edits to `ssh_config` or `addr`.
    pub fn update_name(&self, id: &str, name: String) -> IdeResult<()> {
        let mut guard = self.hosts.lock();
        if let Some(existing) = guard.iter_mut().find(|h| h.id == id)
            && existing.name != name
        {
            existing.name = name;
            save_hosts(&self.file, &guard)?;
        }
        Ok(())
    }

    /// Atomically updates only `ssh_config` on the current stored record without overwriting
    /// concurrent name refreshes or pairing updates.
    pub fn set_ssh_config(&self, id: &str, ssh_config: Option<String>) -> IdeResult<IrohHostInfo> {
        let mut guard = self.hosts.lock();
        let existing = guard
            .iter_mut()
            .find(|h| h.id == id)
            .ok_or_else(|| IdeError::not_found(format!("P2P host '{id}' is not paired")))?;
        existing.ssh_config = ssh_config.filter(|s| !s.trim().is_empty());
        let info = IrohHostInfo::from(&*existing);
        save_hosts(&self.file, &guard)?;
        Ok(info)
    }

    pub fn remove(&self, id: &str) -> IdeResult<bool> {
        let mut guard = self.hosts.lock();
        let before = guard.len();
        guard.retain(|h| h.id != id);
        let removed = guard.len() != before;
        if removed {
            save_hosts(&self.file, &guard)?;
        }
        Ok(removed)
    }
}

fn save_hosts(file: &Path, hosts: &[StoredIrohHost]) -> IdeResult<()> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_vec_pretty(hosts).map_err(|e| IdeError::internal(e.to_string()))?;
    let tmp = file.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, &json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, file)?;
    Ok(())
}

/// Process-wide desktop iroh P2P client manager (persistent client identity + QUIC pool).
pub struct RemoteIroh {
    config_dir: PathBuf,
    key_file: PathBuf,
    store: IrohHostStore,
    endpoint: tokio::sync::OnceCell<(Endpoint, ide_pair::RelaySettings)>,
    pool: tokio::sync::Mutex<HashMap<String, Connection>>,
    /// Per-host single-flight mutexes serializing dial, stale-eviction, repair, and forget so two
    /// windows opening concurrently on the same host never race and disconnect each other.
    host_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl RemoteIroh {
    pub fn new(config_dir: &Path, data_dir: &Path) -> Self {
        Self {
            config_dir: config_dir.to_path_buf(),
            key_file: data_dir.join("iroh").join("endpoint.key"),
            store: IrohHostStore::load(config_dir.join("iroh-hosts.json")),
            endpoint: tokio::sync::OnceCell::new(),
            pool: tokio::sync::Mutex::new(HashMap::new()),
            host_locks: Mutex::new(HashMap::new()),
        }
    }

    fn host_lock(&self, host_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.host_locks
            .lock()
            .entry(host_id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn hosts(&self) -> Vec<IrohHostInfo> {
        self.store.list()
    }

    async fn endpoint(&self) -> IdeResult<&Endpoint> {
        let (endpoint, relays) = self
            .endpoint
            .get_or_try_init(|| async {
                let settings = ide_workspace::SettingsStore::load(&self.config_dir, None).effective().mobile;
                let relays = ide_pair::RelaySettings::parse(&settings.relay_urls, settings.use_only_custom_relays)
                    .map_err(|e| IdeError::unavailable(e.to_string()))?;
                ide_pair::bind_client_with_settings(&self.key_file, &relays)
                    .await
                    .map(|endpoint| (endpoint, relays))
                    .map_err(|e| IdeError::unavailable(format!("cannot start P2P networking: {e}")))
            })
            .await?;
        relays.ensure_relay_online(endpoint).await.map_err(|e| IdeError::unavailable(e.to_string()))?;
        Ok(endpoint)
    }

    /// Pairs this desktop with a remote `openidea-server` using its `openidea-pair:…` ticket.
    pub async fn pair_ticket(&self, raw_ticket: &str) -> IdeResult<IrohHostInfo> {
        self.pair_ticket_with_ssh(raw_ticket, None).await
    }

    /// Pairs this desktop with a remote `openidea-server` and optionally links an SSH configuration ID
    /// for 1-click SSH ↔ P2P switching.
    pub async fn pair_ticket_with_ssh(&self, raw_ticket: &str, ssh_config: Option<String>) -> IdeResult<IrohHostInfo> {
        let ticket =
            Ticket::decode(raw_ticket.trim()).map_err(|e| IdeError::invalid(format!("invalid pairing code: {e}")))?;
        let id = ticket.addr.id.to_string();
        let host_lock = self.host_lock(&id);
        let _guard = host_lock.lock().await;
        let endpoint = self.endpoint().await?;
        let name = desktop_name();
        let (conn, welcome) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            ide_pair::connect_desktop(endpoint, ticket.addr.clone(), &name, Some(&ticket.code)),
        )
        .await
        .map_err(|_| IdeError::unavailable("timed out connecting to P2P host"))?
        .map_err(|e| IdeError::unavailable(format!("pairing refused: {e}")))?;

        let host_name = if welcome.desktop.trim().is_empty() { ticket.desktop } else { welcome.desktop };
        let linked_ssh = ssh_config.or_else(|| self.store.get(&id).and_then(|existing| existing.ssh_config));
        let stored = StoredIrohHost {
            id: id.clone(),
            name: host_name,
            addr: ticket.addr,
            paired_at: now_secs(),
            ssh_config: linked_ssh,
        };
        self.store.upsert(stored.clone())?;
        let mut pool = self.pool.lock().await;
        if let Some(old) = pool.insert(id, conn) {
            old.close(0u32.into(), b"repaired");
        }
        Ok(IrohHostInfo::from(&stored))
    }

    /// Associates (or clears) a local SSH configuration ID on a paired P2P host for 1-click switching.
    pub fn link_ssh(&self, host_id: &str, ssh_config: Option<String>) -> IdeResult<IrohHostInfo> {
        self.store.set_ssh_config(host_id, ssh_config)
    }

    /// Drops and closes any cached QUIC connection for `host_id` so the next stream dials fresh.
    pub async fn evict(&self, host_id: &str) {
        let host_lock = self.host_lock(host_id);
        let _guard = host_lock.lock().await;
        if let Some(conn) = self.pool.lock().await.remove(host_id) {
            conn.close(0u32.into(), b"restarting");
        }
    }

    /// Removes a paired P2P host and closes any active QUIC connection to it atomically
    /// with respect to pool insertion, without blocking on in-flight `open_bi` calls.
    pub async fn forget(&self, host_id: &str) -> IdeResult<bool> {
        let mut pool = self.pool.lock().await;
        if let Some(conn) = pool.remove(host_id) {
            conn.close(0u32.into(), b"forgotten");
        }
        self.store.remove(host_id)
    }

    /// Returns a live pooled QUIC connection to `host_id`, serializing only the dial / pool
    /// update per host (never holding the per-host lock across `open_bi`).
    async fn connection(&self, host_id: &str) -> IdeResult<(Connection, String)> {
        let host_lock = self.host_lock(host_id);
        let _guard = host_lock.lock().await;
        let stored = self
            .store
            .get(host_id)
            .ok_or_else(|| IdeError::not_found(format!("P2P host '{host_id}' is not paired")))?;
        {
            let pool = self.pool.lock().await;
            if let Some(conn) = pool.get(host_id)
                && conn.close_reason().is_none()
            {
                return Ok((conn.clone(), stored.name));
            }
        }
        let endpoint = self.endpoint().await?;
        let name = desktop_name();
        let (conn, welcome) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            ide_pair::connect_desktop(endpoint, stored.addr.clone(), &name, None),
        )
        .await
        .map_err(|_| IdeError::unavailable(format!("timed out connecting to {}", stored.name)))?
        .map_err(|e| IdeError::unavailable(format!("cannot connect to {}: {e}", stored.name)))?;

        // Re-check store under `pool` lock so a concurrent `forget` cannot interleave between
        // checking the store and inserting `conn` into the pool.
        let mut pool = self.pool.lock().await;
        if self.store.get(host_id).is_none() {
            conn.close(0u32.into(), b"forgotten");
            return Err(IdeError::not_found(format!("P2P host '{host_id}' is no longer paired")));
        }
        let host_name = if !welcome.desktop.trim().is_empty() && welcome.desktop != stored.name {
            let _ = self.store.update_name(host_id, welcome.desktop.clone());
            welcome.desktop
        } else {
            stored.name
        };
        pool.insert(host_id.to_owned(), conn.clone());
        Ok((conn, host_name))
    }

    /// The open connection to `host_id`; never dials.
    async fn open_connection(&self, host_id: &str) -> Option<Connection> {
        self.pool.lock().await.get(host_id).filter(|conn| conn.close_reason().is_none()).cloned()
    }

    /// Opens a fresh independent JSON-RPC bi-stream to `host_id`, holding the per-host lock
    /// only during connection establishment/eviction (not while awaiting stream credit in `open_bi`).
    pub async fn open_rpc(&self, host_id: &str) -> IdeResult<(Connection, String, SendStream, RecvStream)> {
        let (conn, host_name) = self.connection(host_id).await?;
        match ide_pair::open_rpc_stream(&conn).await {
            Ok((send, recv)) => Ok((conn, host_name, send, recv)),
            Err(_) => {
                {
                    let host_lock = self.host_lock(host_id);
                    let _guard = host_lock.lock().await;
                    let mut pool = self.pool.lock().await;
                    if pool.get(host_id).is_some_and(|c| c.stable_id() == conn.stable_id()) {
                        pool.remove(host_id);
                    }
                }
                let (conn, host_name) = self.connection(host_id).await?;
                let (send, recv) = ide_pair::open_rpc_stream(&conn)
                    .await
                    .map_err(|e| IdeError::unavailable(format!("cannot open RPC stream to {host_name}: {e}")))?;
                Ok((conn, host_name, send, recv))
            }
        }
    }

    /// Opens a streaming P2P [`RemoteFs`] handle to `host_id` on the pooled QUIC connection,
    /// transparently evicting and re-dialing once if the cached connection went stale.
    pub async fn open_fs(&self, host_id: &str) -> IdeResult<RemoteFs> {
        let (conn, _host_name) = self.connection(host_id).await?;
        match FsClient::connect(conn.clone()).await {
            Ok(client) => Ok(RemoteFs::Custom(Box::new(IrohRemoteFs::new(client)))),
            Err(err) if conn.close_reason().is_some() || err.kind == FsErrorKind::Io => {
                {
                    let host_lock = self.host_lock(host_id);
                    let _guard = host_lock.lock().await;
                    let mut pool = self.pool.lock().await;
                    if pool.get(host_id).is_some_and(|c| c.stable_id() == conn.stable_id()) {
                        pool.remove(host_id);
                    }
                }
                let (conn, _host_name) = self.connection(host_id).await?;
                let client = FsClient::connect(conn).await.map_err(map_fs_error)?;
                Ok(RemoteFs::Custom(Box::new(IrohRemoteFs::new(client))))
            }
            Err(err) => Err(map_fs_error(err)),
        }
    }

    /// Dials (or reuses) a pooled QUIC connection to `host_id` and waits briefly for UDP
    /// hole-punching to upgrade from initial relay to direct P2P before reporting link status.
    pub async fn probe_host(&self, host_id: &str) -> IdeResult<IrohLinkInfo> {
        let (conn, _host_name) = self.connection(host_id).await?;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(2500);
        loop {
            let info = link_info_from(host_id, &conn);
            if info.direct || tokio::time::Instant::now() >= deadline {
                return Ok(info);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    /// Lists a directory on a paired P2P host before opening a project window.
    pub async fn list_dir(&self, host_id: &str, path: &str) -> IdeResult<Vec<ide_ssh::RemoteEntry>> {
        let label = self.store.get(host_id).map(|h| h.name).unwrap_or_else(|| host_id.to_owned());
        let streams = async { self.open_rpc(host_id).await.map(|(_, _, send, recv)| (send, recv)) };
        self.browse(&label, streams, path).await
    }

    /// [`Self::list_dir`] on the connection that is open now. `None` without one: a path that is
    /// only being typed never dials.
    pub async fn list_open(&self, host_id: &str, path: &str) -> IdeResult<Option<Vec<ide_ssh::RemoteEntry>>> {
        let Some(conn) = self.open_connection(host_id).await else { return Ok(None) };
        let label = self.store.get(host_id).map(|h| h.name).unwrap_or_else(|| host_id.to_owned());
        let streams = async {
            ide_pair::open_rpc_stream(&conn).await.map_err(|e| IdeError::unavailable(format!("{label}: {e}")))
        };
        self.browse(&label, streams, path).await.map(Some)
    }

    async fn browse(
        &self,
        label: &str,
        streams: impl Future<Output = IdeResult<(SendStream, RecvStream)>>,
        path: &str,
    ) -> IdeResult<Vec<ide_ssh::RemoteEntry>> {
        let result = tokio::time::timeout(BROWSE_TIMEOUT, async {
            let (send, recv) = streams.await?;
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let client = format!("desktop-browse-{}-{seq}", self.endpoint().await?.id());
            let peer = Peer::connect(recv, send, Arc::new(BrowseHandler));
            let res = async {
                let _: serde_json::Value = peer
                    .request(
                        "initialize",
                        serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": client }),
                        None,
                    )
                    .await
                    .map_err(ide_host::rpc::error_from_reply)?;
                let call = Invoke {
                    window: "browse".into(),
                    cmd: "host_list_dir".into(),
                    args: serde_json::json!({ "path": path }),
                };
                peer.request::<_, Vec<ide_ssh::RemoteEntry>>("invoke", call, None)
                    .await
                    .map_err(ide_host::rpc::error_from_reply)
            }
            .await;
            peer.kill();
            res
        })
        .await;
        match result {
            Ok(Ok(entries)) => Ok(entries),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(IdeError::unavailable(format!("timed out browsing files on {label}"))),
        }
    }
}

struct BrowseHandler;

impl Handler for BrowseHandler {
    fn on_notification(&self, _: &str, _: serde_json::Value) {}
    fn on_request(&self, method: &str, _: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("unhandled method {method}")))
    }
}

/// A local loopback TCP listener forwarding connections over a multiplexed iroh QUIC connection.
pub struct IrohTunnel {
    local_port: u16,
    task: tokio::task::JoinHandle<()>,
}

impl IrohTunnel {
    pub async fn listen(
        conn: Connection,
        preferred_port: Option<u16>,
        remote_host: &str,
        remote_port: u16,
    ) -> IdeResult<Self> {
        let listener = match preferred_port {
            Some(p) if p > 0 => match TcpListener::bind(("127.0.0.1", p)).await {
                Ok(l) => l,
                Err(_) => TcpListener::bind(("127.0.0.1", 0)).await?,
            },
            _ => TcpListener::bind(("127.0.0.1", 0)).await?,
        };
        let local_port = listener.local_addr()?.port();
        let target_host = remote_host.to_owned();
        let task = tokio::spawn(async move {
            while let Ok((mut local, _)) = listener.accept().await {
                let conn = conn.clone();
                let target_host = target_host.clone();
                tokio::spawn(async move {
                    let Ok((mut send, mut recv)) = ide_pair::open_tcp_stream(&conn, &target_host, remote_port).await
                    else {
                        return;
                    };
                    let (mut local_r, mut local_w) = local.split();
                    let l2r = async {
                        let _ = tokio::io::copy(&mut local_r, &mut send).await;
                        let _ = send.finish();
                    };
                    let r2l = async {
                        let _ = tokio::io::copy(&mut recv, &mut local_w).await;
                        let _ = local_w.shutdown().await;
                    };
                    let _ = tokio::join!(l2r, r2l);
                });
            }
        });
        Ok(Self { local_port, task })
    }

    pub fn port(&self) -> u16 {
        self.local_port
    }
}

impl Drop for IrohTunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn desktop_name() -> String {
    whoami::devicename().ok().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "OpenIDEA".into())
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Opens a streaming [`RemoteFs`] directly on an existing active iroh [`Connection`]
/// (used by P2P remote development project file-promise drags).
pub async fn open_fs_for_connection(conn: Connection) -> IdeResult<RemoteFs> {
    let client = FsClient::connect(conn).await.map_err(map_fs_error)?;
    Ok(RemoteFs::Custom(Box::new(IrohRemoteFs::new(client))))
}

struct IrohRemoteFs {
    client: FsClient,
}

impl IrohRemoteFs {
    fn new(client: FsClient) -> Self {
        Self { client }
    }
}

fn map_fs_error(err: FsError) -> IdeError {
    use ide_core::error::ErrorKind;
    let kind = match err.kind {
        FsErrorKind::NotFound => ErrorKind::NotFound,
        FsErrorKind::PermissionDenied => ErrorKind::PermissionDenied,
        FsErrorKind::AlreadyExists => ErrorKind::AlreadyExists,
        FsErrorKind::InvalidInput => ErrorKind::InvalidInput,
        FsErrorKind::Io => ErrorKind::Io,
        FsErrorKind::Cancelled => ErrorKind::Cancelled,
        FsErrorKind::Unavailable => ErrorKind::Unavailable,
    };
    IdeError::new(kind, err.message)
}

fn map_fs_entry(entry: FsEntry) -> RemoteEntry {
    RemoteEntry {
        name: entry.name,
        path: entry.path,
        is_dir: entry.is_dir,
        is_symlink: entry.is_symlink,
        size: entry.size,
        mtime: entry.mtime,
        permissions: entry.permissions,
    }
}

impl CustomRemoteFs for IrohRemoteFs {
    fn home(&self) -> FsFuture<'_, IdeResult<String>> {
        Box::pin(async move { self.client.home().await.map_err(map_fs_error) })
    }

    fn resolve<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<String>> {
        Box::pin(async move { self.client.resolve(path).await.map_err(map_fs_error) })
    }

    fn stat<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<Option<RemoteEntry>>> {
        Box::pin(async move { self.client.stat(path).await.map(|o| o.map(map_fs_entry)).map_err(map_fs_error) })
    }

    fn list<'a>(&'a self, dir: &'a str) -> FsFuture<'a, IdeResult<Vec<RemoteEntry>>> {
        Box::pin(async move {
            self.client.list(dir).await.map(|v| v.into_iter().map(map_fs_entry).collect()).map_err(map_fs_error)
        })
    }

    fn read<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<Vec<u8>>> {
        Box::pin(async move { self.client.read(path).await.map_err(map_fs_error) })
    }

    fn read_bounded<'a>(&'a self, remote: &'a str, max_bytes: u64) -> FsFuture<'a, IdeResult<Vec<u8>>> {
        Box::pin(async move { self.client.read_bounded(remote, max_bytes).await.map_err(map_fs_error) })
    }

    fn write<'a>(&'a self, path: &'a str, data: &'a [u8], mtime: Option<u32>) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.write(path, data, mtime).await.map_err(map_fs_error) })
    }

    fn upload_cancellable<'a>(
        &'a self,
        local: &'a Path,
        remote: &'a str,
        preserve_time: bool,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move {
            self.client.upload_cancellable(local, remote, false, preserve_time, cancel).await.map_err(map_fs_error)
        })
    }

    fn upload_new<'a>(
        &'a self,
        local: &'a Path,
        remote: &'a str,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move {
            self.client.upload_cancellable(local, remote, true, false, cancel).await.map_err(map_fs_error)
        })
    }

    fn download_cancellable<'a>(
        &'a self,
        remote: &'a str,
        local: &'a Path,
        cancel: &'a CancellationToken,
    ) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.download_cancellable(remote, local, cancel).await.map_err(map_fs_error) })
    }

    fn symlink<'a>(&'a self, target: &'a str, link: &'a str) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.symlink(target, link).await.map_err(map_fs_error) })
    }

    fn create_dir<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.create_dir(path).await.map_err(map_fs_error) })
    }

    fn mkdir_all<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.mkdir_all(path).await.map_err(map_fs_error) })
    }

    fn remove<'a>(&'a self, path: &'a str) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.remove(path).await.map_err(map_fs_error) })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> FsFuture<'a, IdeResult<()>> {
        Box::pin(async move { self.client.rename(from, to).await.map_err(map_fs_error) })
    }

    fn close(&self) -> FsFuture<'_, ()> {
        Box::pin(async move { self.client.close().await })
    }
}

/// Lists all remote `openidea-server` hosts paired with this desktop over iroh P2P.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn iroh_hosts(state: State<'_, AppState>) -> Vec<IrohHostInfo> {
    state.iroh.hosts()
}

/// Pairs this desktop with a remote `openidea-server` host using a one-time `openidea-pair:…` ticket.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn iroh_pair_host(state: State<'_, AppState>, ticket: String) -> IdeResult<IrohHostInfo> {
    let info = state.iroh.pair_ticket(&ticket).await?;
    state.sink.emit(IdeEvent::IrohHostsChanged);
    Ok(info)
}

/// Forgets a paired remote P2P host and drops its pooled QUIC connection.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn iroh_forget_host(state: State<'_, AppState>, host_id: String) -> IdeResult<bool> {
    let removed = state.iroh.forget(&host_id).await?;
    if removed {
        state.sink.emit(IdeEvent::IrohHostsChanged);
    }
    Ok(removed)
}

/// Lists a directory on a paired P2P host before opening a project window.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn iroh_bootstrap_list(
    state: State<'_, AppState>,
    host_id: String,
    path: String,
) -> IdeResult<Vec<ide_ssh::RemoteEntry>> {
    state.iroh.list_dir(&host_id, &path).await
}

/// Returns live transport details (direct P2P vs relay + RTT) if this window is on an `iroh://` remote.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn iroh_link_status(window: Window, state: State<'_, AppState>) -> Option<IrohLinkInfo> {
    let conn = state.remote_dev.get(AppState::owner_window(window.label()))?;
    let crate::remote_dev::RemoteTarget::Iroh { host } = &conn.target else { return None };
    let quic = conn.iroh_connection()?;
    Some(link_info_from(host, &quic))
}

/// Probes whether `host_id` can reach direct UDP P2P or falls back to a relay before switching from SSH.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn iroh_probe_host(state: State<'_, AppState>, host_id: String) -> IdeResult<IrohLinkInfo> {
    state.iroh.probe_host(&host_id).await
}

/// Pairs the remote host of the currently active SSH window for iroh P2P in one click (no manual ticket copy).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn iroh_pair_current_ssh(window: Window, state: State<'_, AppState>) -> IdeResult<IrohHostInfo> {
    let conn = state
        .remote_dev
        .get(AppState::owner_window(window.label()))
        .ok_or_else(|| IdeError::unavailable("This window is not connected to a remote host"))?;
    let crate::remote_dev::RemoteTarget::Ssh { config } = &conn.target else {
        return Err(IdeError::invalid("One-click P2P pairing requires an active SSH remote window."));
    };
    let reply = conn
        .invoke(crate::remote_dev::SERVER_WINDOW, "pair_start".into(), serde_json::json!({ "timeoutSecs": 60 }))
        .await?;
    let ticket = reply
        .get("ticket")
        .and_then(|v| v.as_str())
        .ok_or_else(|| IdeError::internal("remote host returned an invalid pairing ticket"))?;
    let info = state.iroh.pair_ticket_with_ssh(ticket, Some(config.clone())).await?;
    state.sink.emit(IdeEvent::IrohHostsChanged);
    Ok(info)
}

/// Associates (or clears) a local SSH configuration ID on a paired P2P host for 1-click SSH ↔ P2P switching.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn iroh_link_ssh(
    state: State<'_, AppState>,
    host_id: String,
    ssh_config: Option<String>,
) -> IdeResult<IrohHostInfo> {
    let info = state.iroh.link_ssh(&host_id, ssh_config)?;
    state.sink.emit(IdeEvent::IrohHostsChanged);
    Ok(info)
}

ide_command::desktop_domain!(
    iroh_bootstrap_list,
    iroh_forget_host,
    iroh_hosts,
    iroh_link_ssh,
    iroh_link_status,
    iroh_pair_current_ssh,
    iroh_pair_host,
    iroh_probe_host
);

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn host_store_persists_and_removes_paired_hosts() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("iroh-hosts.json");
        let ep = ide_pair::bind_local(false).await;
        let addr = ep.addr();
        let id = addr.id.to_string();

        let store = IrohHostStore::load(file.clone());
        assert!(store.list().is_empty());
        store
            .upsert(StoredIrohHost {
                id: id.clone(),
                name: "home-box".into(),
                addr,
                paired_at: 12345,
                ssh_config: Some("thinkpad-ssh".into()),
            })
            .unwrap();
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.list()[0].name, "home-box");
        assert_eq!(store.list()[0].ssh_config.as_deref(), Some("thinkpad-ssh"));

        let reloaded = IrohHostStore::load(file);
        assert_eq!(reloaded.get(&id).unwrap().name, "home-box");
        assert!(reloaded.remove(&id).unwrap());
        assert!(reloaded.list().is_empty());
    }

    #[tokio::test]
    async fn a_typed_path_is_listed_only_on_a_connection_that_is_open() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ide_pair::DeviceStore::load(tmp.path().join("devices.json"));
        let sessions = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let asked = sessions.clone();
        let handler: ide_pair::SessionHandler = Arc::new(move |_| {
            asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {})
        });
        let host = ide_pair::bind_local(true).await;
        let listener = ide_pair::Listener::start(host, store, "home-box".into(), handler, Arc::new(|| {}));
        let (ticket, _) = listener.ticket(Duration::from_secs(60)).await.unwrap();
        let client = ide_pair::bind_local(false).await;
        let (conn, _) =
            ide_pair::connect_desktop(&client, ticket.addr.clone(), "laptop", Some(&ticket.code)).await.unwrap();

        let iroh = RemoteIroh::new(tmp.path(), tmp.path());
        let id = ticket.addr.id.to_string();
        let paired = StoredIrohHost {
            id: id.clone(),
            name: "home-box".into(),
            addr: ticket.addr,
            paired_at: 1,
            ssh_config: None,
        };
        iroh.store.upsert(paired).unwrap();
        assert!(iroh.list_open(&id, "~/").await.unwrap().is_none(), "paired, not connected");
        assert!(iroh.endpoint.get().is_none(), "nothing to dial with");

        iroh.endpoint.set((client, ide_pair::RelaySettings::parse("", false).unwrap())).unwrap();
        iroh.pool.lock().await.insert(id.clone(), conn.clone());
        // This host ends the session at once: an error, and no other connection.
        assert!(iroh.list_open(&id, "~/").await.is_err());
        assert_eq!(iroh.pool.lock().await.get(&id).unwrap().stable_id(), conn.stable_id());
        let before = sessions.load(std::sync::atomic::Ordering::SeqCst);
        conn.close(0u32.into(), b"gone");
        assert!(iroh.list_open(&id, "~/").await.unwrap().is_none(), "no longer connected");
        assert_eq!(sessions.load(std::sync::atomic::Ordering::SeqCst), before);
    }

    #[tokio::test]
    async fn iroh_tunnel_forwards_local_tcp_over_multiplexed_quic() {
        let tmp = tempfile::tempdir().unwrap();
        let server_ep = ide_pair::bind_local(true).await;
        let store = ide_pair::DeviceStore::load(tmp.path().join("devices.json"));
        let handler: ide_pair::SessionHandler = Arc::new(|_| Box::pin(async {}));
        let listener = ide_pair::Listener::start(server_ep, store, "home-box".into(), handler, Arc::new(|| {}));
        let (ticket, _) = listener.ticket(Duration::from_secs(60)).await.unwrap();

        let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = echo.accept().await {
                // Read until client half-closes write side, then echo back and close: verifies EOF propagation.
                let mut req = Vec::new();
                if s.read_to_end(&mut req).await.is_ok() {
                    let _ = s.write_all(&req).await;
                    let _ = s.shutdown().await;
                }
            }
        });

        let client_ep = ide_pair::bind_local(false).await;
        let (conn, welcome) =
            ide_pair::connect_desktop(&client_ep, ticket.addr, "laptop", Some(&ticket.code)).await.unwrap();
        assert_eq!(welcome.desktop, "home-box");

        let tunnel = IrohTunnel::listen(conn, None, "127.0.0.1", echo_port).await.unwrap();
        let mut client = tokio::net::TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
        client.write_all(b"iroh-tunnel-ok").await.unwrap();
        client.shutdown().await.unwrap();
        let mut resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), client.read_to_end(&mut resp))
            .await
            .expect("half-close EOF must propagate without hanging")
            .unwrap();
        assert_eq!(resp, b"iroh-tunnel-ok");
    }

    #[tokio::test]
    async fn remote_service_executes_full_remote_host_ops_over_iroh_fs() {
        let tmp = tempfile::tempdir().unwrap();
        let remote_root = tmp.path().join("remote-home");
        let local_root = tmp.path().join("local-work");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&remote_root).unwrap();
        std::fs::create_dir_all(&local_root).unwrap();

        let server_ep = ide_pair::bind_local(true).await;
        let store = ide_pair::DeviceStore::load(tmp.path().join("devices.json"));
        let handler: ide_pair::SessionHandler = Arc::new(|_| Box::pin(async {}));
        let listener = ide_pair::Listener::start(server_ep, store, "devbox".into(), handler, Arc::new(|| {}));
        let (ticket, _) = listener.ticket(Duration::from_secs(60)).await.unwrap();

        let client_ep = ide_pair::bind_local(false).await;
        let (conn, _) = ide_pair::connect_desktop(&client_ep, ticket.addr, "laptop", Some(&ticket.code)).await.unwrap();

        let ssh = Arc::new(ide_ssh::SshManager::new(tmp.path().join("ssh-secrets.json")));
        let service = ide_remote::RemoteService::new(ssh, cache_dir);
        let shared_conn = conn.clone();
        service.set_iroh_fs(Arc::new(move |_host_id: &str| {
            let c = shared_conn.clone();
            Box::pin(async move { open_fs_for_connection(c).await })
        }));

        let fs_conn = ide_ssh::FsConnection::Iroh { host: "devbox-id".into() };
        let remote_str = remote_root.to_string_lossy().replace('\\', "/");
        assert_eq!(service.resolve_path(&fs_conn, &remote_str).await.unwrap(), remote_str);

        // Create folder and upload a local file into it.
        let sub_dir = format!("{remote_str}/assets");
        service.remote_mkdir(&fs_conn, &sub_dir).await.unwrap();
        let local_file = local_root.join("hello.txt");
        std::fs::write(&local_file, b"v1").unwrap();
        let cancel = CancellationToken::new();
        let mut progress = |_: &str, _: usize, _: usize| {};
        let up = service
            .upload_into(&fs_conn, std::slice::from_ref(&local_file), &sub_dir, false, &cancel, &mut progress)
            .await
            .unwrap();
        assert_eq!(up.files, 1);
        assert!(up.errors.is_empty());

        // List & read_remote.
        let entries = service.list(&fs_conn, &sub_dir).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(service.read_remote(&fs_conn, &entries[0].path, 1024).await.unwrap(), b"v1");

        // Open for editing and verify save hook uploads back over iroh.
        let cached = service.open_remote(&fs_conn, &entries[0].path).await.unwrap();
        assert_eq!(service.remote_of(&cached), Some((fs_conn.clone(), entries[0].path.clone())));
        std::fs::write(&cached, b"v2-edited").unwrap();
        let saved = service
            .on_saved(&ide_core::settings::Settings::default(), &local_root, &cached)
            .await
            .expect("remote edit save should upload")
            .unwrap();
        assert_eq!(saved.files, 1);
        assert_eq!(std::fs::read(remote_root.join("assets/hello.txt")).unwrap(), b"v2-edited");

        // Rename, download_into, download_entry_to, and delete.
        let renamed = format!("{sub_dir}/renamed.txt");
        service.remote_rename(&fs_conn, &entries[0].path, &renamed).await.unwrap();
        let dl_dir = local_root.join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let dl = service
            .download_into(&fs_conn, std::slice::from_ref(&sub_dir), &dl_dir, &cancel, &mut progress)
            .await
            .unwrap();
        assert_eq!(dl.files, 1);
        assert_eq!(std::fs::read(dl_dir.join("assets/renamed.txt")).unwrap(), b"v2-edited");

        let exact_dest = local_root.join("promised.txt");
        let promised =
            service.download_entry_to(&fs_conn, &renamed, &exact_dest, &cancel, &mut progress).await.unwrap();
        assert_eq!(promised.files, 1);
        assert_eq!(std::fs::read(&exact_dest).unwrap(), b"v2-edited");

        service.remote_delete(&fs_conn, &sub_dir).await.unwrap();
        assert!(!remote_root.join("assets").exists());

        conn.close(0u32.into(), b"bye");
        listener.close().await;
    }
}

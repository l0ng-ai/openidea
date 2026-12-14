//! Paired phones connecting to this host's daemon directly, without the desktop.
//!
//! A desktop connected to the host lets one of its paired phones in (`phone_allow`): the daemon
//! accepts that device from then on, and the phone saves the host's address it gets back. A phone
//! here is a client like a desktop's window ([`crate::clients`]), naming only windows of its own
//! scope. The listener starts when the first phone is allowed, and with the daemon once one is;
//! the daemon keeps running while any is.

use crate::Host;
use crate::clients::{ClientKind, Clients};
use crate::rpc::{self, Dispatcher, RemoteIdlePolicy};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_pair::{Device, DeviceStore, Listener, Session, SessionHandler, scope_for};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};

/// Accept phones on the loopback interface only, without relays: for tests on one machine.
const LOOPBACK_ENV: &str = "OPENIDEA_PAIR_LOOPBACK";

/// The host as a phone saves it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneHost {
    /// The host's name, as the phone shows it.
    pub name: String,
    /// The host's `iroh::EndpointAddr`.
    pub addr: serde_json::Value,
}

pub struct HostPhones {
    /// The user's settings (`settings.toml`), read for the pairing relays.
    config_dir: PathBuf,
    key_file: PathBuf,
    devices_file: PathBuf,
    listener: tokio::sync::OnceCell<Listener>,
    serving: OnceLock<Serving>,
}

/// What a phone's connection is served with.
#[derive(Clone)]
struct Serving {
    host: Weak<Host>,
    dispatcher: Dispatcher,
    clients: Arc<Clients>,
    shutdown: CancellationToken,
    idle_policy: RemoteIdlePolicy,
}

impl HostPhones {
    pub fn new(config_dir: &Path, data_dir: &Path) -> Arc<Self> {
        Arc::new(Self {
            config_dir: config_dir.to_path_buf(),
            key_file: data_dir.join("mobile").join("endpoint.key"),
            devices_file: config_dir.join("mobile-devices.json"),
            listener: tokio::sync::OnceCell::new(),
            serving: OnceLock::new(),
        })
    }

    /// Serves phones with `dispatcher` from now on, and starts accepting them when one is allowed.
    pub fn serve(
        self: &Arc<Self>,
        host: &Arc<Host>,
        dispatcher: Dispatcher,
        clients: Arc<Clients>,
        shutdown: CancellationToken,
        idle_policy: RemoteIdlePolicy,
    ) {
        let phones = self.clone();
        clients.set_keep_alive(Arc::new(move || phones.has_devices()));
        let _ = self.serving.set(Serving { host: Arc::downgrade(host), dispatcher, clients, shutdown, idle_policy });
        if self.has_devices() {
            let phones = self.clone();
            tokio::spawn(async move {
                if let Err(e) = phones.listener().await {
                    tracing::warn!("cannot accept paired phones: {}", e.message);
                }
            });
        }
    }

    pub fn has_devices(&self) -> bool {
        match self.listener.get() {
            Some(listener) => listener.has_devices(),
            None => !DeviceStore::load(&self.devices_file).is_empty(),
        }
    }

    async fn listener(&self) -> IdeResult<&Listener> {
        let serving = self.serving.get().cloned().ok_or_else(|| IdeError::unavailable("phones are not served here"))?;
        self.listener
            .get_or_try_init(|| async {
                // HTTPS to iroh's relays needs a process-wide crypto provider.
                let _ = rustls::crypto::ring::default_provider().install_default();
                let relays = ide_pair::configured_relays(
                    &ide_workspace::SettingsStore::load(&self.config_dir, None).effective().mobile.relay_urls,
                );
                let endpoint = if std::env::var_os(LOOPBACK_ENV).is_some() {
                    ide_pair::bind_desktop_loopback(&self.key_file).await
                } else {
                    ide_pair::bind_desktop(&self.key_file, &relays).await
                }
                .map_err(|e| IdeError::unavailable(e.to_string()))?;
                let store = DeviceStore::load(&self.devices_file);
                let handler: SessionHandler = Arc::new(move |session| Box::pin(serve(serving.clone(), session)));
                tracing::info!(id = %endpoint.id(), "accepting paired phones");
                Ok(Listener::start(endpoint, store, host_name(), handler, Arc::new(|| {})))
            })
            .await
    }

    /// Lets device `id` (`name`) connect here, giving the address it connects to.
    pub async fn allow(&self, id: &str, name: &str) -> IdeResult<PhoneHost> {
        if id.is_empty() || id.len() > 128 {
            return Err(IdeError::invalid("invalid device id"));
        }
        let listener = self.listener().await?;
        let paired_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        listener.allow(Device { id: id.to_owned(), name: name.to_owned(), paired_at })?;
        let addr = serde_json::to_value(listener.addr().await).map_err(|e| IdeError::internal(e.to_string()))?;
        tracing::info!(device = name, "a paired phone may connect directly");
        Ok(PhoneHost { name: host_name(), addr })
    }

    /// Stops accepting device `id`, dropping its connection.
    pub fn revoke(&self, id: &str) -> IdeResult<bool> {
        Ok(match self.listener.get() {
            Some(listener) => listener.remove(id)?,
            None => DeviceStore::load(&self.devices_file).remove(id)?,
        })
    }
}

/// Serves one phone until it disconnects: its windows stay open for it to come back to.
async fn serve(serving: Serving, session: Session) {
    let Some(host) = serving.host.upgrade() else { return };
    tracing::info!(device = %session.device.name, "phone connected");
    let (peer, generation) = rpc::connect_persistent(
        host.clone(),
        serving.dispatcher,
        serving.clients.clone(),
        serving.shutdown,
        serving.idle_policy,
        ClientKind::Phone(scope_for(&session.device.id)),
        session.recv,
        session.send,
    );
    crate::daemon::watch_client(host, serving.clients, peer, generation).await;
    tracing::info!(device = %session.device.name, "phone disconnected");
}

fn host_name() -> String {
    let uname = rustix::system::uname();
    let name = uname.nodename().to_string_lossy();
    let name = name.split('.').next().unwrap_or_default();
    if name.is_empty() { "OpenIDEA server".into() } else { name.to_owned() }
}

//! The clients of a persistent `openidea-server` (`daemon`): desktop windows on any of the host's
//! projects, and paired phones connected to the host directly (`phones`).
//!
//! A desktop client names itself in `initialize` (`client`), and the server knows its windows as
//! `<client>|<window>`, so windows of different desktops never meet. A client that gives no
//! name (an earlier version) uses its window names as they are, and a new one replaces it. A
//! phone names only windows of its own scope (`mobile-<device>-…`). A window's events go to the
//! client that names it.

use crate::Host;
use crate::coalesce::{Room, WindowSinks};
use crate::rpc::{EventMessage, PeerHandle};
use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink};
use ide_jsonrpc::Peer;
use parking_lot::{Mutex, RwLock};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// Between a desktop client's name and its window's in the server's window names.
const SEPARATOR: char = '|';
const NAME_MAX: usize = 128;

/// Who a connection is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClientKind {
    /// Connected, not yet initialized.
    Pending,
    /// A desktop's window (`Some`: the name it gave), or an earlier desktop that gives none.
    Desktop(Option<String>),
    /// A paired phone, by the scope of its windows.
    Phone(String),
}

impl ClientKind {
    /// The server's name of this client's window `window`.
    pub fn server_window(&self, window: &str) -> IdeResult<String> {
        match self {
            Self::Pending => Err(IdeError::invalid("initialize the connection first")),
            Self::Desktop(Some(name)) => Ok(format!("{name}{SEPARATOR}{window}")),
            Self::Desktop(None) => Ok(window.to_owned()),
            Self::Phone(scope) if window.starts_with(scope.as_str()) => Ok(window.to_owned()),
            Self::Phone(_) => Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("window {window} belongs to another client"),
            )),
        }
    }

    /// The client's own name of server window `window`, when the window is this client's.
    fn own_window<'a>(&self, window: &'a str) -> Option<&'a str> {
        match self {
            Self::Pending => None,
            Self::Desktop(Some(name)) => {
                window.strip_prefix(name.as_str()).and_then(|rest| rest.strip_prefix(SEPARATOR))
            }
            Self::Desktop(None) => (!window.contains(SEPARATOR)).then_some(window),
            Self::Phone(scope) => window.starts_with(scope.as_str()).then_some(window),
        }
    }
}

struct Client {
    generation: u64,
    kind: ClientKind,
    peer: Peer,
}

/// The connected clients.
#[derive(Default)]
pub struct Clients {
    inner: RwLock<Vec<Client>>,
    seq: AtomicU64,
    /// Serializes the cleanup after a client with the client replacing it, so a reconnecting
    /// window's attach never races the cleanup of the connection it replaces.
    transitions: Mutex<()>,
    /// What keeps the daemon running without clients, besides its projects' work (paired phones).
    keep_alive: parking_lot::RwLock<Option<Arc<dyn Fn() -> bool + Send + Sync>>>,
}

impl Clients {
    pub fn add(&self, peer: Peer, kind: ClientKind) -> u64 {
        let generation = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        self.inner.write().push(Client { generation, kind, peer });
        generation
    }

    pub fn kind(&self, generation: u64) -> Option<ClientKind> {
        self.inner.read().iter().find(|c| c.generation == generation).map(|c| c.kind.clone())
    }

    /// Names connection `generation` a desktop client (`name`), replacing a connection of the same
    /// name: that client's earlier connection, which it may have left half open.
    pub fn identify(&self, generation: u64, name: Option<String>) -> IdeResult<Vec<(ClientKind, Peer)>> {
        if let Some(name) = &name
            && (name.is_empty()
                || name.len() > NAME_MAX
                || name.contains(SEPARATOR)
                || name.chars().any(char::is_control))
        {
            return Err(IdeError::invalid(format!("invalid client name {name:?}")));
        }
        let kind = ClientKind::Desktop(name);
        let mut inner = self.inner.write();
        let Some(index) = inner.iter().position(|c| c.generation == generation) else {
            return Err(IdeError::unavailable("the connection closed"));
        };
        if inner[index].kind != ClientKind::Pending {
            return Ok(Vec::new());
        }
        inner[index].kind = kind.clone();
        let mut replaced = Vec::new();
        inner.retain(|c| {
            let same = c.generation != generation && c.kind == kind;
            if same {
                replaced.push((c.kind.clone(), c.peer.clone()));
            }
            !same
        });
        Ok(replaced)
    }

    /// Forgets connection `generation`, giving who it was; `None` when it was already replaced.
    pub fn remove(&self, generation: u64) -> Option<ClientKind> {
        let mut inner = self.inner.write();
        let index = inner.iter().position(|c| c.generation == generation)?;
        Some(inner.remove(index).kind)
    }

    pub fn is_empty(&self) -> bool {
        self.inner.read().is_empty()
    }

    /// Whether a client other than `generation` is connected.
    pub fn others(&self, generation: u64) -> bool {
        self.inner.read().iter().any(|c| c.generation != generation)
    }

    pub fn peers(&self) -> Vec<Peer> {
        self.inner.read().iter().map(|c| c.peer.clone()).collect()
    }

    pub fn set_keep_alive(&self, keep_alive: Arc<dyn Fn() -> bool + Send + Sync>) {
        *self.keep_alive.write() = Some(keep_alive);
    }

    pub fn keep_alive(&self) -> bool {
        self.keep_alive.read().as_ref().is_some_and(|f| f())
    }

    /// Whether server window `window` belongs to a connected client.
    pub fn connected(&self, window: &str) -> bool {
        self.inner.read().iter().any(|c| c.kind.own_window(window).is_some())
    }

    /// The event sink of server window `window`: its client's connection, under the client's name.
    pub fn sink(self: &Arc<Self>, window: String) -> SharedSink {
        Arc::new(WindowSink { clients: self.clone(), window })
    }

    /// [`Self::sink`] for every window, with diagnostics that wait while the window's client has
    /// a busy queue (see [`crate::coalesce`]).
    pub fn window_sinks(clients: &Arc<Self>, runtime: tokio::runtime::Handle) -> WindowSinks {
        let clients = clients.clone();
        WindowSinks::new(runtime, move |window| {
            let sink = clients.sink(window.to_owned());
            let (clients, window) = (clients.clone(), window.to_owned());
            let room: Room = Box::new(move || clients.target(&window).is_none_or(|(peer, _)| peer.has_write_room()));
            (sink, room)
        })
    }

    /// Forgets connection `generation` and cleans up its windows under `transitions`,
    /// unless a replacement connection already removed and cleaned up after it.
    pub fn leave(&self, host: &Host, generation: u64) {
        let _one = self.transitions.lock();
        let Some(kind) = self.remove(generation) else { return };
        let last = self.is_empty();
        host.clients_left(&|w| kind.own_window(w).is_some(), &|w| self.connected(w), last);
    }

    /// Holds off client cleanups while a client replaces another (see [`Self::leave`]).
    pub fn transition(&self) -> parking_lot::MutexGuard<'_, ()> {
        self.transitions.lock()
    }

    /// Like [`Self::leave`] for a caller already holding [`Self::transition`]: `kind` is being
    /// replaced by a connection of the same name, which has opened nothing yet.
    pub fn left_during_transition(&self, host: &Host, kind: &ClientKind) {
        let mine = |w: &str| kind.own_window(w).is_some();
        host.clients_left(&mine, &|w| !mine(w) && self.connected(w), false);
    }

    /// The connection that shows server window `window`, and its client's name of the window.
    fn target(&self, window: &str) -> Option<(Peer, String)> {
        let inner = self.inner.read();
        // A desktop's own name wins over a phone's scope: a phone's window opened through a desktop is the desktop's.
        inner
            .iter()
            .filter(|c| matches!(c.kind, ClientKind::Desktop(Some(_))))
            .chain(inner.iter().filter(|c| matches!(c.kind, ClientKind::Phone(_))))
            .chain(inner.iter().filter(|c| c.kind == ClientKind::Desktop(None)))
            .find_map(|c| Some((c.peer.clone(), c.kind.own_window(window)?.to_owned())))
    }

    fn route(&self, window: &str, event: IdeEvent) {
        if let Some((peer, own)) = self.target(window) {
            let _ = peer.notify("event", EventMessage { window: Some(own), event });
        }
    }
}

fn is_utility_client(name: &str) -> bool {
    name.starts_with("desktop-browse-") || name.starts_with("cli-") || name.ends_with("-plugin-sync")
}

impl PeerHandle for Clients {
    /// The interactive desktop window that connected last: it answers the plugins' questions
    /// (secrets, sign-in). Utility streams (`desktop-browse`, `cli-*`, `*-plugin-sync`) never
    /// preempt an active interactive desktop client.
    fn current(&self) -> Option<Peer> {
        let inner = self.inner.read();
        inner
            .iter()
            .rev()
            .find(|c| {
                matches!(&c.kind, ClientKind::Desktop(Some(name)) if !is_utility_client(name))
                    || matches!(c.kind, ClientKind::Desktop(None))
            })
            .or_else(|| inner.iter().rev().find(|c| matches!(c.kind, ClientKind::Desktop(_))))
            .map(|c| c.peer.clone())
    }

    /// The desktop whose window it is; the last one connected for a phone or a utility stream,
    /// which keep no secrets of the host.
    fn desktop_of(&self, window: &str) -> Option<Peer> {
        let owner = {
            let inner = self.inner.read();
            let owns = |c: &&Client| c.kind.own_window(window).is_some();
            let named = |c: &&Client| c.kind != ClientKind::Desktop(None);
            let owner = inner.iter().filter(named).find(owns).or_else(|| inner.iter().find(owns))?;
            match &owner.kind {
                ClientKind::Desktop(name) if !name.as_deref().is_some_and(is_utility_client) => {
                    Some(owner.peer.clone())
                }
                _ => None,
            }
        };
        owner.or_else(|| self.current())
    }

    fn install(&self, peer: Peer) -> (u64, Option<Peer>) {
        (self.add(peer, ClientKind::Pending), None)
    }

    fn clear(&self, generation: u64) -> bool {
        self.remove(generation).is_some()
    }
}

struct WindowSink {
    clients: Arc<Clients>,
    window: String,
}

impl ide_core::EventSink for WindowSink {
    fn emit(&self, event: IdeEvent) {
        self.clients.route(&self.window, event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_client_names_only_its_own_windows() {
        let desktop = ClientKind::Desktop(Some("laptop.main".into()));
        let earlier = ClientKind::Desktop(None);
        let phone = ClientKind::Phone("mobile-abc-".into());
        assert_eq!(desktop.server_window("main").unwrap(), "laptop.main|main");
        assert_eq!(desktop.own_window("laptop.main|mobile-abc-main"), Some("mobile-abc-main"));
        assert_eq!(desktop.own_window("other|main"), None);
        assert_eq!(earlier.server_window("main").unwrap(), "main");
        assert_eq!(earlier.own_window("laptop.main|main"), None);
        assert!(phone.server_window("main").is_err());
        assert_eq!(phone.own_window("mobile-abc-main"), Some("mobile-abc-main"));
        assert!(ClientKind::Pending.server_window("main").is_err());
    }

    #[tokio::test]
    async fn current_peer_prefers_interactive_desktop_over_utility_streams() {
        let clients = Clients::default();
        let make_peer = || {
            let (a, b) = tokio::io::duplex(256);
            let (r, w) = tokio::io::split(a);
            (Peer::connect(r, w, Arc::new(ide_jsonrpc::NoopHandler)), b)
        };
        let (main_peer, mut main_rx) = make_peer();
        let (sync_peer, _sync_rx) = make_peer();
        let (browse_peer, _browse_rx) = make_peer();

        clients.add(main_peer.clone(), ClientKind::Desktop(Some("desk1.main".into())));
        clients.add(sync_peer.clone(), ClientKind::Desktop(Some("desk1.main-plugin-sync".into())));
        clients.add(browse_peer.clone(), ClientKind::Desktop(Some("desktop-browse-1".into())));

        let current = clients.current().expect("current peer");
        current.notify("ping", serde_json::json!({})).unwrap();
        let mut buf = [0u8; 64];
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            tokio::io::AsyncReadExt::read(&mut main_rx, &mut buf),
        )
        .await
        .expect("interactive desktop peer should receive current() messages")
        .unwrap();
        assert!(n > 0);
        main_peer.kill();
        sync_peer.kill();
        browse_peer.kill();
    }

    #[tokio::test]
    async fn a_commands_secrets_belong_with_the_desktop_that_made_it() {
        let clients = Clients::default();
        let mut remotes = Vec::new();
        let mut add = |kind| {
            let (local, remote) = tokio::io::duplex(256);
            remotes.push(remote);
            let (r, w) = tokio::io::split(local);
            let peer = Peer::connect(r, w, Arc::new(ide_jsonrpc::NoopHandler));
            (clients.add(peer.clone(), kind), peer)
        };
        let (_, phone) = add(ClientKind::Phone("mobile-abc-".into()));
        let (laptop_id, laptop) = add(ClientKind::Desktop(Some("laptop.main".into())));
        let (_, tower) = add(ClientKind::Desktop(Some("tower.main".into())));

        clients.desktop_of("laptop.main|main").unwrap().kill();
        laptop.closed().await;
        assert!(!tower.is_closed());
        clients.remove(laptop_id);
        assert!(clients.desktop_of("laptop.main|main").is_none(), "never another desktop's store");
        // A phone or a utility stream keeps no secrets of the host.
        let (_, sync) = add(ClientKind::Desktop(Some("tower.main-plugin-sync".into())));
        clients.desktop_of("tower.main-plugin-sync|main").unwrap().kill();
        tower.closed().await;
        assert!(!phone.is_closed() && !sync.is_closed());
        assert!(clients.desktop_of("mobile-abc-main").unwrap().is_closed());
    }

    /// The sink the daemon gives a window.
    fn sink_under_test(clients: &Arc<Clients>) -> SharedSink {
        Clients::window_sinks(clients, tokio::runtime::Handle::current()).sink("laptop|main")
    }

    #[tokio::test]
    async fn a_burst_of_diagnostics_does_not_disconnect_a_slow_daemon_client() {
        use std::time::Duration;

        const FILES: usize = 5_000;
        let clients = Arc::new(Clients::default());
        let (client_io, server) = tokio::io::duplex(64 * 1024);
        let (reader, writer) = tokio::io::split(server);
        let peer = Peer::connect_bounded(reader, writer, Arc::new(ide_jsonrpc::NoopHandler), Duration::from_secs(60));
        clients.add(peer.clone(), ClientKind::Desktop(Some("laptop".into())));

        let sink = sink_under_test(&clients);
        for file in 0..FILES {
            sink.emit(IdeEvent::Diagnostics {
                path: format!("/p/{file}.rs").as_str().into(),
                source: "rust-analyzer".into(),
                items: Vec::new(),
            });
        }
        // An overflow only cancels the connection; a background task closes it.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!peer.is_closed(), "a client that is only slow was disconnected");

        let mut client = tokio::io::BufReader::new(client_io);
        let mut received = std::collections::HashSet::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while received.len() < FILES {
                let body = ide_jsonrpc::framing::read_message(&mut client).await.unwrap().expect("connection closed");
                let message: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let message: EventMessage = serde_json::from_value(message["params"].clone()).unwrap();
                assert_eq!(message.window.as_deref(), Some("main"));
                if let IdeEvent::Diagnostics { path, .. } = message.event {
                    received.insert(path);
                }
            }
        })
        .await
        .expect("diagnostics of every file");
    }
}

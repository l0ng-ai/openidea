//! Loopback relays between a JVM and the debugger, which can only attach once a JVM listens.
//!
//! "Listen to remote JVM" (IDEA's Remote JVM Debug in listen mode): the IDE listens,
//! the remote JVM (`-agentlib:jdwp=…,server=n,address=<ide-host>:<port>`) connects to
//! it. Once it has, java-debug attaches to a one-shot loopback port that forwards the JDWP
//! stream (handshake included) both ways.
//!
//! A JVM the IDE's build tool is about to start: no debugger retries a refused connect, so the
//! IDE connects as soon as the JVM listens and holds the connection for the debugger.

use crate::jvm_memory::JvmFinder;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::io::{self, ErrorKind};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, copy};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

/// How long the relay waits for java-debug to attach once a remote JVM is connected.
const ATTACH_TIMEOUT: Duration = Duration::from_secs(60);
/// Pause between two connects to a JVM that doesn't listen yet.
const CONNECT_INTERVAL: Duration = Duration::from_millis(50);
/// One connect or handshake: macOS leaves a connect to a bound port unanswered until it listens.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const HANDSHAKE: &[u8; 14] = b"JDWP-Handshake";

/// The JVM behind a relay port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RelayedJvm {
    /// It connected to the IDE, so it has no JDWP listener the memory view could find it by.
    Remote,
    /// It listened on `port`; `pid` was looked up before the relay became its debugger.
    Local { port: u16, pid: Option<u32> },
}

/// Relay ports, while their JVM is connected.
static RELAYS: std::sync::Mutex<Vec<(u16, RelayedJvm)>> = std::sync::Mutex::new(Vec::new());

fn relays() -> std::sync::MutexGuard<'static, Vec<(u16, RelayedJvm)>> {
    RELAYS.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The JVM a session attaching to `port` debugs, when `port` is a relay.
pub(crate) fn relayed_jvm(port: u16) -> Option<RelayedJvm> {
    relays().iter().find(|(p, _)| *p == port).map(|&(_, jvm)| jvm)
}

/// Registers a relay port for as long as it lives.
struct RelayPort(u16);

impl RelayPort {
    fn new(port: u16, jvm: RelayedJvm) -> Self {
        relays().push((port, jvm));
        Self(port)
    }
}

impl Drop for RelayPort {
    fn drop(&mut self) {
        relays().retain(|(p, _)| *p != self.0);
    }
}

/// The address to listen on for `host`: the interface it names, or every interface when
/// it is not one of this machine's (a DNS name or a NAT address the JVM connects to).
async fn bind(host: &str, port: u16) -> IdeResult<TcpListener> {
    let host = host.trim();
    let host = if host.is_empty() { "0.0.0.0" } else { host.trim_start_matches('[').trim_end_matches(']') };
    match TcpListener::bind((host, port)).await {
        Ok(l) => Ok(l),
        Err(e) if e.kind() == ErrorKind::AddrNotAvailable || e.kind() == ErrorKind::Other => {
            TcpListener::bind(("0.0.0.0", port))
                .await
                .map_err(|e| IdeError::unavailable(format!("cannot listen on port {port}: {e}")))
        }
        Err(e) => Err(IdeError::unavailable(format!("cannot listen on {host}:{port}: {e}"))),
    }
}

/// Waits for a JVM to connect to `host:port`, then returns a loopback port that relays
/// to it (accepts one connection). Cancelled through `cancel` while waiting.
pub async fn listen_for_jvm(host: &str, port: u16, cancel: CancellationToken) -> IdeResult<u16> {
    let listener = bind(host, port).await?;
    let jvm = tokio::select! {
        _ = cancel.cancelled() => return Err(IdeError::cancelled()),
        accepted = listener.accept() => accepted.map_err(IdeError::from)?.0,
    };
    drop(listener);
    start_relay(jvm, RelayedJvm::Remote).await
}

/// Waits until a JVM listens for JDWP on loopback `port` (as long as it takes: `cancel` ends it),
/// then returns a loopback port that relays to it (accepts one connection). `None` when a relay
/// to the JVM on that port is open already.
pub(crate) async fn wait_for_jvm(port: u16, finder: JvmFinder, cancel: CancellationToken) -> IdeResult<Option<u16>> {
    if relays().iter().any(|(_, jvm)| matches!(jvm, RelayedJvm::Local { port: p, .. } if *p == port)) {
        return Ok(None);
    }
    let connected = async {
        loop {
            if let Some(connected) = connect_as_debugger(port, &finder).await {
                return connected;
            }
            tokio::time::sleep(CONNECT_INTERVAL).await;
        }
    };
    let (jvm, pid) = tokio::select! {
        _ = cancel.cancelled() => return Err(IdeError::cancelled()),
        connected = connected => connected,
    };
    start_relay(jvm, RelayedJvm::Local { port, pid }).await.map(Some)
}

/// Shakes hands at once: a JVM drops a connection that stays silent for 2 s, and the debugger
/// may need longer to start. The JVM forgets its listener address then, so its pid comes first.
async fn connect_as_debugger(port: u16, finder: &JvmFinder) -> Option<(TcpStream, Option<u32>)> {
    let mut jvm = timeout(CONNECT_TIMEOUT, TcpStream::connect(("127.0.0.1", port))).await.ok()?.ok()?;
    // Connecting to a free ephemeral port can pick that very port as the source and reach itself.
    if jvm.local_addr().ok()? == jvm.peer_addr().ok()? {
        return None;
    }
    let find = finder.clone();
    let pid = tokio::task::spawn_blocking(move || find(port, false)).await.ok().flatten();
    let mut reply = [0; HANDSHAKE.len()];
    timeout(CONNECT_TIMEOUT, async {
        jvm.write_all(HANDSHAKE).await?;
        jvm.read_exact(&mut reply).await
    })
    .await
    .ok()?
    .ok()?;
    (&reply == HANDSHAKE).then_some((jvm, pid))
}

async fn start_relay(jvm: TcpStream, target: RelayedJvm) -> IdeResult<u16> {
    let _ = jvm.set_nodelay(true);
    let relay = TcpListener::bind(("127.0.0.1", 0)).await?;
    let local = relay.local_addr()?.port();
    let registered = RelayPort::new(local, target);
    tokio::spawn(async move {
        if let Err(e) = relay_one(relay, jvm, target, registered).await {
            tracing::debug!(target: "ide_dap::jdwp", "JDWP relay closed: {e}");
        }
    });
    Ok(local)
}

async fn relay_one(
    relay: TcpListener,
    mut jvm: TcpStream,
    target: RelayedJvm,
    registered: RelayPort,
) -> io::Result<()> {
    let local = matches!(target, RelayedJvm::Local { .. });
    // What a suspended JVM sends before the debugger is there: its start event.
    let mut early = Vec::new();
    let mut debugger = {
        let accept = async {
            match target {
                RelayedJvm::Remote => timeout(ATTACH_TIMEOUT, relay.accept()).await?,
                // The debugger may still be starting; the relay ends with the JVM.
                RelayedJvm::Local { .. } => relay.accept().await,
            }
        };
        tokio::pin!(accept);
        loop {
            tokio::select! {
                accepted = &mut accept => break accepted?.0,
                read = jvm.read_buf(&mut early), if local => if read? == 0 { return Ok(()) },
            }
        }
    };
    drop(relay);
    let _ = debugger.set_nodelay(true);
    if local {
        let mut hello = [0; HANDSHAKE.len()];
        timeout(ATTACH_TIMEOUT, debugger.read_exact(&mut hello)).await??;
        debugger.write_all(HANDSHAKE).await?;
    }
    debugger.write_all(&early).await?;
    let (mut from_jvm, mut to_jvm) = jvm.into_split();
    let (mut from_debugger, mut to_debugger) = debugger.into_split();
    tokio::try_join!(
        async {
            let copied = copy(&mut from_jvm, &mut to_debugger).await;
            // The debugger may take a while to close its end; another JVM can have the port by then.
            drop(registered);
            copied?;
            to_debugger.shutdown().await
        },
        async {
            copy(&mut from_debugger, &mut to_jvm).await?;
            to_jvm.shutdown().await
        },
    )?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::net::TcpSocket;

    /// A remote JVM (`server=n`) connected to [`listen_for_jvm`], and the relay port. A port
    /// picked by binding to 0 can be taken by a parallel test before `listen_for_jvm` binds it,
    /// so a failed listen is retried on a fresh one.
    pub(crate) async fn connected_jvm() -> (TcpStream, u16) {
        for _ in 0..20 {
            let port = TcpListener::bind(("127.0.0.1", 0)).await.unwrap().local_addr().unwrap().port();
            if let Some(connected) = jvm_on(port).await {
                return connected;
            }
        }
        panic!("listen_for_jvm never accepted a JVM");
    }

    /// One attempt of [`connected_jvm`]; `None` when the port turned out to be taken.
    async fn jvm_on(port: u16) -> Option<(TcpStream, u16)> {
        let mut waiting = tokio::spawn(listen_for_jvm("127.0.0.1", port, CancellationToken::new()));
        let mut jvm = None;
        for _ in 0..100 {
            // A listen that failed to bind leaves nothing to connect to.
            if waiting.is_finished() {
                break;
            }
            // macOS does not refuse a connect to a port a socket holds without listening: the
            // SYN goes unanswered until the connect times out.
            let connect = TcpStream::connect(("127.0.0.1", port));
            if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_secs(1), connect).await {
                jvm = Some(s);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // A connection to another test's listener never reaches `listen_for_jvm`.
        let relay = tokio::time::timeout(Duration::from_secs(2), &mut waiting).await;
        if let (Some(jvm), Ok(Ok(Ok(relay)))) = (jvm, relay) {
            return Some((jvm, relay));
        }
        waiting.abort();
        None
    }

    #[tokio::test]
    async fn a_port_another_socket_holds_is_given_up() {
        // Bound but not listening, as a parallel test's outgoing connection holds its local port.
        let held = tokio::net::TcpSocket::new_v4().unwrap();
        held.bind(([127, 0, 0, 1], 0).into()).unwrap();
        let port = held.local_addr().unwrap().port();
        let attempt = tokio::time::timeout(Duration::from_secs(5), jvm_on(port)).await;
        assert!(matches!(attempt, Ok(None)), "an attempt on a taken port gives up instead of waiting forever");
    }

    #[tokio::test]
    async fn relays_the_jdwp_handshake_both_ways() {
        // The remote JVM (`server=n`) connects to the IDE.
        let (mut jvm, local) = connected_jvm().await;
        // java-debug attaches to the relay and starts the handshake.
        let mut debugger = TcpStream::connect(("127.0.0.1", local)).await.unwrap();
        debugger.write_all(b"JDWP-Handshake").await.unwrap();
        let mut buf = [0u8; 14];
        jvm.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"JDWP-Handshake");
        jvm.write_all(b"JDWP-Handshake").await.unwrap();
        debugger.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"JDWP-Handshake");
    }

    #[tokio::test]
    async fn relay_port_is_known_while_the_relay_runs() {
        let (jvm, local) = connected_jvm().await;
        assert!(relayed_jvm(local).is_some());

        let debugger = TcpStream::connect(("127.0.0.1", local)).await.unwrap();
        drop((jvm, debugger));
        for _ in 0..200 {
            if !relayed_jvm(local).is_some() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("relay port {local} still registered after the relay ended");
    }

    #[tokio::test]
    async fn a_remote_jvm_is_not_read_before_the_debugger_attaches() {
        let (mut jvm, _local) = connected_jvm().await;
        // In pieces: Windows takes a single write of any size into the send buffer.
        let flood = async {
            for _ in 0..1024 {
                jvm.write_all(&[0; 64 << 10]).await.unwrap();
            }
        };
        assert!(timeout(Duration::from_secs(1), flood).await.is_err(), "the relay buffered it all");
    }

    #[tokio::test]
    async fn waiting_is_cancellable() {
        let cancel = CancellationToken::new();
        let waiting = tokio::spawn(listen_for_jvm("127.0.0.1", 0, cancel.clone()));
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.cancel();
        let err = waiting.await.unwrap().unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    }

    fn no_pid() -> JvmFinder {
        Arc::new(|_, _| None)
    }

    /// A port nothing listens on yet, held so that no parallel test takes it.
    fn held_port() -> (TcpSocket, u16) {
        let socket = TcpSocket::new_v4().unwrap();
        socket.bind(([127, 0, 0, 1], 0).into()).unwrap();
        let port = socket.local_addr().unwrap().port();
        (socket, port)
    }

    /// A JVM started with `server=y,suspend=y`, once shaken hands with.
    async fn suspended_jvm(listener: &TcpListener) -> TcpStream {
        let accepted = timeout(Duration::from_secs(10), listener.accept()).await.expect("nobody connected");
        let mut jvm = accepted.unwrap().0;
        let mut hello = [0; 14];
        // As `libdt_socket`: silence for 2 s and the JVM drops the connection.
        timeout(Duration::from_secs(2), jvm.read_exact(&mut hello)).await.expect("handshake in time").unwrap();
        assert_eq!(&hello, HANDSHAKE);
        jvm.write_all(HANDSHAKE).await.unwrap();
        jvm.write_all(b"VMStart").await.unwrap();
        jvm
    }

    async fn relay_closed(port: u16) {
        for _ in 0..200 {
            let connect = timeout(Duration::from_secs(1), TcpStream::connect(("127.0.0.1", port)));
            if relayed_jvm(port).is_none() && !matches!(connect.await, Ok(Ok(_))) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("relay port {port} is still open");
    }

    #[tokio::test]
    async fn waits_for_a_jvm_that_listens_late_and_holds_it_for_a_slow_debugger() {
        let (socket, port) = held_port();
        let finder: JvmFinder = Arc::new(move |asked, _| (asked == port).then_some(4242));
        let waiting = tokio::spawn(wait_for_jvm(port, finder, CancellationToken::new()));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!waiting.is_finished());
        let mut jvm = suspended_jvm(&socket.listen(1).unwrap()).await;
        let relay = waiting.await.unwrap().unwrap().unwrap();
        assert_eq!(relayed_jvm(relay), Some(RelayedJvm::Local { port, pid: Some(4242) }));

        let mut debugger = TcpStream::connect(("127.0.0.1", relay)).await.unwrap();
        debugger.write_all(HANDSHAKE).await.unwrap();
        let mut buf = [0; 21];
        debugger.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"JDWP-HandshakeVMStart");
        debugger.write_all(b"resume").await.unwrap();
        let mut buf = [0; 6];
        jvm.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"resume");
    }

    #[tokio::test]
    async fn the_next_jvm_on_the_port_is_waited_for_once_the_first_is_gone() {
        let (socket, port) = held_port();
        let wait = || tokio::spawn(wait_for_jvm(port, no_pid(), CancellationToken::new()));
        let listener = socket.listen(1).unwrap();
        let waiting = wait();
        let first = suspended_jvm(&listener).await;
        let relay = waiting.await.unwrap().unwrap().unwrap();
        let mut debugger = TcpStream::connect(("127.0.0.1", relay)).await.unwrap();
        debugger.write_all(HANDSHAKE).await.unwrap();
        assert_eq!(wait().await.unwrap().unwrap(), None, "the JVM on this port has its debugger");

        drop(first);
        debugger.read_to_end(&mut Vec::new()).await.unwrap();
        // The first debugger still holds its end of the relay.
        let waiting = wait();
        let _second = suspended_jvm(&listener).await;
        assert!(waiting.await.unwrap().unwrap().is_some());
        drop(debugger);
    }

    #[tokio::test]
    async fn a_cancelled_wait_stops_connecting() {
        let (socket, port) = held_port();
        let cancel = CancellationToken::new();
        let waiting = tokio::spawn(wait_for_jvm(port, no_pid(), cancel.clone()));
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel.cancel();
        let err = waiting.await.unwrap().unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
        let listener = socket.listen(1).unwrap();
        assert!(timeout(CONNECT_INTERVAL * 4, listener.accept()).await.is_err(), "nothing connects any more");
    }

    #[tokio::test]
    async fn the_relay_closes_when_its_jvm_ends_before_the_debugger_attaches() {
        let (socket, port) = held_port();
        let waiting = tokio::spawn(wait_for_jvm(port, no_pid(), CancellationToken::new()));
        let jvm = suspended_jvm(&socket.listen(1).unwrap()).await;
        let relay = waiting.await.unwrap().unwrap().unwrap();
        drop(jvm);
        relay_closed(relay).await;
    }

    #[tokio::test]
    async fn the_relay_closes_when_the_debugger_leaves() {
        let (socket, port) = held_port();
        let waiting = tokio::spawn(wait_for_jvm(port, no_pid(), CancellationToken::new()));
        let mut jvm = suspended_jvm(&socket.listen(1).unwrap()).await;
        let relay = waiting.await.unwrap().unwrap().unwrap();
        let mut debugger = TcpStream::connect(("127.0.0.1", relay)).await.unwrap();
        debugger.write_all(HANDSHAKE).await.unwrap();
        drop(debugger);
        jvm.read_to_end(&mut Vec::new()).await.unwrap();
        drop(jvm);
        relay_closed(relay).await;
    }
}

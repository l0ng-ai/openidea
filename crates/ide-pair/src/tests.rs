use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn empty_relays_leave_the_production_relay_map_untouched() {
    let default = RelayMode::Default.relay_map();
    let map = pairing_relays(RelayMode::Default, &[]).relay_map();
    assert_eq!(map.len(), default.len());
    for url in default.urls::<Vec<_>>() {
        assert_eq!(map.get(&url), default.get(&url));
    }
    assert_eq!(pairing_relays(RelayMode::Staging, &[]), RelayMode::Staging);
    assert_eq!(pairing_relays(RelayMode::Disabled, &[]), RelayMode::Disabled);
}

#[test]
fn configured_relays_are_added_and_the_default_one_is_not_implied() {
    let default = RelayMode::Default.relay_map();
    let builtin: RelayUrl = OPENIDEA_RELAY.parse().unwrap();
    assert!(!default.urls::<Vec<_>>().contains(&builtin));

    let configured = parse_relays("https://relay.example.net, not-a-url,, https://relay2.example:3340");
    assert_eq!(configured.len(), 2);
    let map = pairing_relays(RelayMode::Default, &configured).relay_map();
    assert_eq!(map.len(), default.len() + 2);
    assert!(map.get(&builtin).is_none());
    for url in &configured {
        assert!(map.get(url).is_some());
    }
}

#[test]
fn parse_relays_takes_commas_and_whitespace() {
    assert!(parse_relays("").is_empty());
    assert!(parse_relays("  ,\t ").is_empty());
    assert_eq!(parse_relays("https://a.example https://b.example").len(), 2);
}

#[test]
fn configured_relays_falls_back_to_builtin_when_empty_or_invalid() {
    let builtin: RelayUrl = OPENIDEA_RELAY.parse().unwrap();
    assert_eq!(configured_relays(""), vec![builtin.clone()]);
    assert_eq!(configured_relays("  , not-a-url "), vec![builtin]);
    let custom = configured_relays("https://relay.example.net");
    assert_eq!(custom, vec!["https://relay.example.net".parse::<RelayUrl>().unwrap()]);
}

async fn endpoint(alpns: Vec<Vec<u8>>) -> Endpoint {
    bind_local(!alpns.is_empty()).await
}

struct Desktop {
    listener: Listener,
    changes: Arc<AtomicUsize>,
    _dir: tempfile::TempDir,
}

/// A desktop whose sessions echo what the phone sends.
async fn desktop() -> Desktop {
    let dir = tempfile::tempdir().unwrap();
    let changes = Arc::new(AtomicUsize::new(0));
    let counted = changes.clone();
    let handler: SessionHandler = Arc::new(|mut s: Session| {
        Box::pin(async move {
            let _ = tokio::io::copy(&mut s.recv, &mut s.send).await;
            let _ = s.send.finish();
            s.connection.closed().await;
        })
    });
    let listener = Listener::start(
        endpoint(vec![ALPN.to_vec()]).await,
        DeviceStore::load(dir.path().join("devices.json")),
        "Workstation".into(),
        handler,
        Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
        }),
    );
    Desktop { listener, changes, _dir: dir }
}

async fn echo(send: &mut SendStream, recv: &mut RecvStream) -> Vec<u8> {
    send.write_all(b"ping").await.unwrap();
    let mut buf = [0u8; 4];
    recv.read_exact(&mut buf).await.unwrap();
    buf.to_vec()
}

#[test]
fn a_ticket_round_trips_through_its_text() {
    let key = SecretKey::generate();
    let ticket =
        Ticket { v: 1, desktop: "Workstation".into(), addr: EndpointAddr::new(key.public()), code: "abc".into() };
    let text = ticket.encode();
    assert!(text.starts_with(TICKET_PREFIX));
    assert_eq!(Ticket::decode(&text).unwrap(), ticket);
    assert!(matches!(Ticket::decode("https://example.com"), Err(PairError::Ticket)));
    assert!(matches!(Ticket::decode("openidea-pair:!!"), Err(PairError::Ticket)));
}

#[test]
fn the_endpoint_key_survives_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("mobile").join("endpoint.key");
    let first = load_or_create_key(&file).unwrap();
    assert_eq!(load_or_create_key(&file).unwrap().public(), first.public());
}

#[tokio::test]
async fn a_direct_connection_survives_desktop_restart() {
    let dir = tempfile::tempdir().unwrap();
    let key_file = dir.path().join("endpoint.key");
    let store_file = dir.path().join("devices.json");
    let start = |endpoint| {
        Listener::start(
            endpoint,
            DeviceStore::load(store_file.clone()),
            "Workstation".into(),
            Arc::new(|mut s: Session| {
                Box::pin(async move {
                    let _ = tokio::io::copy(&mut s.recv, &mut s.send).await;
                })
            }),
            Arc::new(|| {}),
        )
    };
    let first = bind_desktop(&key_file, &[]).await.unwrap();
    let port = first.bound_sockets().into_iter().find(SocketAddr::is_ipv4).unwrap().port();
    let addr = EndpointAddr::new(first.id()).with_ip_addr(SocketAddr::from(([127, 0, 0, 1], port)));
    let first = start(first);
    let ticket = first.ticket(Duration::from_secs(60)).await.0;
    let phone = endpoint(vec![]).await;
    let (conn, _, mut send, mut recv) = connect(&phone, addr.clone(), "Pixel", Some(&ticket.code)).await.unwrap();
    assert_eq!(echo(&mut send, &mut recv).await, b"ping");
    conn.close(0u32.into(), b"bye");
    first.endpoint.close().await;
    let sockets = first.endpoint.bound_sockets();
    drop(first);

    // In production the old process exits. Here the accept task still has to drop its endpoint.
    tokio::time::timeout(Duration::from_secs(5), async {
        for socket in sockets {
            while let Err(e) = std::net::UdpSocket::bind(socket) {
                assert_eq!(e.kind(), std::io::ErrorKind::AddrInUse);
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    })
    .await
    .expect("old desktop released its ports");

    let second = start(bind_desktop(&key_file, &[]).await.unwrap());
    assert_eq!(second.endpoint.id(), addr.id);
    assert!(second.endpoint.bound_sockets().iter().any(|socket| socket.is_ipv4() && socket.port() == port));
    let (_conn, _, mut send, mut recv) = connect(&phone, addr, "Pixel", None).await.unwrap();
    assert_eq!(echo(&mut send, &mut recv).await, b"ping");
    second.endpoint.close().await;
}

#[tokio::test]
async fn a_phone_pairs_with_the_code_once_and_then_reconnects_without_it() {
    let desktop = desktop().await;
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.0;

    let phone = endpoint(vec![]).await;
    let (conn, welcome, mut send, mut recv) =
        connect(&phone, ticket.addr.clone(), "Pixel", Some(&ticket.code)).await.unwrap();
    assert_eq!(welcome.desktop, "Workstation");
    assert_eq!(echo(&mut send, &mut recv).await, b"ping");
    let devices = desktop.listener.devices();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].0.name, "Pixel");
    assert_eq!(devices[0].0.id, phone.id().to_string());
    assert!(devices[0].1, "shown as connected");
    conn.close(0u32.into(), b"bye");

    // The code is used up: another phone can't pair with it.
    let stranger = endpoint(vec![]).await;
    let refused = connect(&stranger, ticket.addr.clone(), "Stranger", Some(&ticket.code)).await;
    assert!(matches!(refused, Err(PairError::Refused(_))), "{refused:?}");

    // The paired phone needs no code.
    let (_conn, _, mut send, mut recv) = connect(&phone, ticket.addr.clone(), "Pixel", None).await.unwrap();
    assert_eq!(echo(&mut send, &mut recv).await, b"ping");
    assert!(desktop.changes.load(Ordering::SeqCst) >= 2);
}

#[tokio::test]
async fn an_unpaired_phone_without_a_code_is_refused() {
    let desktop = desktop().await;
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.0;
    let phone = endpoint(vec![]).await;
    let refused = connect(&phone, ticket.addr, "Pixel", None).await;
    assert!(matches!(&refused, Err(PairError::Refused(e)) if e.contains("not paired")), "{refused:?}");
    assert!(desktop.listener.devices().is_empty());
}

#[tokio::test]
async fn an_expired_or_cancelled_code_does_not_pair() {
    let desktop = desktop().await;
    let expired = desktop.listener.ticket(Duration::ZERO).await.0;
    let phone = endpoint(vec![]).await;
    assert!(connect(&phone, expired.addr.clone(), "Pixel", Some(&expired.code)).await.is_err());

    let cancelled = desktop.listener.ticket(Duration::from_secs(60)).await.0;
    desktop.listener.cancel_pairing();
    assert!(connect(&phone, cancelled.addr, "Pixel", Some(&cancelled.code)).await.is_err());
    assert!(desktop.listener.devices().is_empty());
}

#[tokio::test]
async fn removing_a_device_drops_its_connection_and_its_pairing() {
    let desktop = desktop().await;
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.0;
    let phone = endpoint(vec![]).await;
    let (conn, ..) = connect(&phone, ticket.addr.clone(), "Pixel", Some(&ticket.code)).await.unwrap();

    assert!(desktop.listener.remove(&phone.id().to_string()).unwrap());
    tokio::time::timeout(Duration::from_secs(5), conn.closed()).await.expect("connection closed");
    assert!(desktop.listener.devices().is_empty());
    assert!(connect(&phone, ticket.addr, "Pixel", None).await.is_err());
}

#[tokio::test]
async fn asking_again_while_the_code_works_gives_the_same_code() {
    let desktop = desktop().await;
    let (first, _) = desktop.listener.ticket(Duration::from_secs(60)).await;
    let (second, left) = desktop.listener.ticket(Duration::from_secs(60)).await;
    assert_eq!(first.code, second.code);
    assert!(left <= Duration::from_secs(60));
    desktop.listener.cancel_pairing();
    assert_ne!(desktop.listener.ticket(Duration::from_secs(60)).await.0.code, first.code);
}

#[test]
fn a_phone_window_belongs_to_its_device_scope() {
    let scope = scope_for("4f6c2a9b81d3e5f7a0b2c4d6e8f0");
    assert_eq!(scope, "mobile-4f6c2a9b81d3-");
    assert_eq!(scope_of(&format!("{scope}1")), Some(scope.as_str()));
    assert_eq!(scope_of("main"), None);
    assert_eq!(scope_of("settings-main"), None);
    assert_eq!(scope_of("mobile-"), None);
    // Short and multi-byte UTF-8 ids do not panic.
    assert_eq!(scope_for("abc"), "mobile-abc-");
    assert_eq!(scope_for("ééééééééééééé"), "mobile-éééééééééééé-");
}

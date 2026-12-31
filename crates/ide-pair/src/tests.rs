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

#[test]
fn custom_only_never_falls_back_to_default_relay_map() {
    let settings = RelaySettings::parse("https://a.example, https://b.example", true).unwrap();
    assert!(!settings.allows_public_dns_fallback());
    assert!(RelaySettings::parse("", false).unwrap().allows_public_dns_fallback());
    let map = settings.relay_mode().relay_map();
    assert_eq!(map.len(), 2);
    assert!(map.get(&"https://a.example".parse().unwrap()).is_some());
    assert!(map.get(&"https://b.example".parse().unwrap()).is_some());
    for invalid in ["", "not-a-url", "https://a.example, garbage", "file:///tmp/relay", "direct-only"] {
        assert!(RelaySettings::parse(invalid, true).is_err());
    }
    assert_eq!(RelaySettings::parse("", false).unwrap(), RelaySettings::Default(configured_relays("")));
}

#[test]
fn custom_only_rejects_prefilled_builtin_relay_but_ordinary_mode_keeps_it() {
    for raw in [
        OPENIDEA_RELAY,
        "https://122.51.164.233/",
        "https://122.51.164.233:443/",
        "http://122.51.164.233:80/",
        "https://relay.example.net,https://122.51.164.233/",
    ] {
        let err = RelaySettings::parse(raw, true).unwrap_err();
        assert!(err.to_string().contains("replacing the built-in relay"));
        assert!(matches!(RelaySettings::parse(raw, false).unwrap(), RelaySettings::Default(_)));
    }
    assert_eq!(
        RelaySettings::parse(OPENIDEA_RELAY, false).unwrap(),
        RelaySettings::Default(configured_relays(OPENIDEA_RELAY))
    );
}

#[tokio::test]
async fn custom_only_rejects_unapproved_ticket_relays_before_connecting() {
    let denied = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let denied_url: RelayUrl = format!("http://{}", denied.local_addr().unwrap()).parse().unwrap();
    let allowed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let allowed_url: RelayUrl = format!("http://{}", allowed.local_addr().unwrap()).parse().unwrap();
    let peer = EndpointAddr::new(SecretKey::generate().public())
        .with_ip_addr("127.0.0.1:9".parse().unwrap())
        .with_relay_url(denied_url);
    let settings = RelaySettings::CustomOnly(vec![allowed_url]);
    let endpoint = settings
        .endpoint_builder(SecretKey::generate())
        .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .bind()
        .await
        .unwrap();
    assert!(endpoint.address_lookup().unwrap().is_empty());
    let rejected =
        tokio::time::timeout(Duration::from_secs(2), endpoint.connect_with_opts(peer, ALPN, Default::default()))
            .await
            .unwrap();
    assert!(matches!(rejected, Err(iroh::endpoint::ConnectWithOptsError::LocallyRejected { .. })));
    endpoint.close().await;
    assert!(tokio::time::timeout(Duration::from_millis(200), denied.accept()).await.is_err());
}

#[tokio::test]
async fn custom_only_unreachable_relay_fails_closed() {
    let unreachable = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let raw = format!("http://{}", unreachable.local_addr().unwrap());
    let settings = RelaySettings::parse(&raw, true).unwrap();
    let endpoint = settings
        .endpoint_builder(SecretKey::generate())
        .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .bind()
        .await
        .unwrap();
    let err = settings.finish_binding(endpoint.clone()).await.unwrap_err();
    assert!(err.to_string().contains("no configured custom relay is reachable"));
    assert!(endpoint.is_closed(), "failed strict endpoint must be closed rather than cached");
}

#[tokio::test]
async fn custom_only_cached_listener_refuses_every_ticket_and_address_when_relay_is_unreachable() {
    let unreachable = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let settings = RelaySettings::parse(&format!("http://{}", unreachable.local_addr().unwrap()), true).unwrap();
    let endpoint = settings
        .endpoint_builder(SecretKey::generate())
        .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let listener = Listener::start(
        endpoint,
        DeviceStore::load(dir.path().join("devices.json")),
        "Host".into(),
        Arc::new(|_| Box::pin(async {})),
        Arc::new(|| {}),
    )
    .with_custom_only(true);
    let ttl = Duration::from_secs(60);
    let (desktop, mobile, addr) = tokio::join!(listener.ticket(ttl), listener.mobile_ticket(ttl), listener.addr());
    for err in [desktop.unwrap_err(), mobile.unwrap_err(), addr.unwrap_err()] {
        assert!(err.to_string().contains("no configured custom relay is reachable"));
    }
    assert!(listener.shared.pending.lock().is_empty(), "failed invitation must not create a pairing code");
    listener.close().await;
}

#[tokio::test]
async fn custom_only_allows_only_configured_peer_relays() {
    use iroh::endpoint::{BeforeConnectOutcome, EndpointHooks};
    let allowed: RelayUrl = "https://127.0.0.1:12345".parse().unwrap();
    let peer = EndpointAddr::new(SecretKey::generate().public()).with_relay_url(allowed.clone());
    let custom = PeerRelayPolicy(vec![allowed]);
    assert!(matches!(custom.before_connect(&peer, ALPN).await, BeforeConnectOutcome::Accept));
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
fn older_pairing_codes_keep_the_iroh_endpoint_but_not_the_desktop_socket() {
    let addr = EndpointAddr::new(SecretKey::generate().public());
    let old = serde_json::json!({
        "v": 1, "desktop": "Workstation", "addr": addr, "code": "abc", "ssh_socket": "/old/mobile.sock",
    });
    let code = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(old.to_string()));
    let ticket = Ticket::decode(&code).unwrap();
    assert_eq!(ticket.addr, addr);
    assert!(serde_json::to_value(ticket).unwrap().get("ssh_socket").is_none());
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
    let ticket = first.ticket(Duration::from_secs(60)).await.unwrap().0;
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
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap().0;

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
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    let refused = connect(&phone, ticket.addr, "Pixel", None).await;
    assert!(matches!(&refused, Err(PairError::Refused(e)) if e.contains("not paired")), "{refused:?}");
    assert!(desktop.listener.devices().is_empty());
}

#[tokio::test]
async fn an_expired_or_cancelled_code_does_not_pair() {
    let desktop = desktop().await;
    let expired = desktop.listener.ticket(Duration::ZERO).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    assert!(connect(&phone, expired.addr.clone(), "Pixel", Some(&expired.code)).await.is_err());

    let cancelled = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    desktop.listener.cancel_pairing();
    assert!(connect(&phone, cancelled.addr, "Pixel", Some(&cancelled.code)).await.is_err());
    assert!(desktop.listener.devices().is_empty());
}

#[tokio::test]
async fn removing_a_device_drops_its_connection_and_its_pairing() {
    let desktop = desktop().await;
    let ticket = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    let (conn, ..) = connect(&phone, ticket.addr.clone(), "Pixel", Some(&ticket.code)).await.unwrap();

    assert!(desktop.listener.remove(&phone.id().to_string()).unwrap());
    tokio::time::timeout(Duration::from_secs(5), conn.closed()).await.expect("connection closed");
    assert!(desktop.listener.devices().is_empty());
    assert!(connect(&phone, ticket.addr, "Pixel", None).await.is_err());
}

#[tokio::test]
async fn unpair_is_scoped_to_the_authenticated_phone_and_the_exact_pairing() {
    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    let (_, first, ..) = connect(&phone, ticket.addr.clone(), "Personal", Some(&ticket.code)).await.unwrap();
    let (_, resumed, ..) = connect(&phone, ticket.addr.clone(), "iPhone", None).await.unwrap();
    assert_eq!(resumed.pairing_id, first.pairing_id);
    assert_eq!(host.listener.devices()[0].0.name, "Personal");

    let next = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let (live, paired, mut send, mut recv) =
        connect(&phone, next.addr.clone(), "Work", Some(&next.code)).await.unwrap();
    assert_ne!(paired.pairing_id, first.pairing_id);
    let other = endpoint(vec![]).await;
    let stranger = other.connect(next.addr.clone(), ALPN).await.unwrap();
    assert!(unpair(stranger, &paired.pairing_id).await.unwrap());
    for stale in ["", &first.pairing_id] {
        let link = phone.connect(next.addr.clone(), ALPN).await.unwrap();
        assert!(!unpair(link, stale).await.unwrap());
        assert_eq!(echo(&mut send, &mut recv).await, b"ping");
    }
    assert_eq!(host.listener.devices()[0].0.name, "Work");
    for _ in 0..2 {
        let link = phone.connect(next.addr.clone(), ALPN).await.unwrap();
        assert!(unpair(link, &paired.pairing_id).await.unwrap());
    }
    tokio::time::timeout(Duration::from_secs(5), live.closed()).await.unwrap();
    assert!(host.listener.devices().is_empty());
    assert!(DeviceStore::load(host._dir.path().join("devices.json")).is_empty());
    assert!(connect(&phone, next.addr, "Work", None).await.is_err());
}

#[tokio::test]
async fn a_desktop_peer_cannot_be_unpaired_as_a_legacy_phone() {
    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let laptop = endpoint(vec![]).await;
    let (live, _) = connect_desktop(&laptop, ticket.addr.clone(), "Laptop", Some(&ticket.code)).await.unwrap();
    let link = laptop.connect(ticket.addr, ALPN).await.unwrap();
    assert!(!unpair(link, "").await.unwrap());
    assert_eq!(host.listener.devices()[0].0.role, PeerRole::Desktop);
    let (mut send, mut recv) = open_rpc_stream(&live).await.unwrap();
    assert_eq!(echo(&mut send, &mut recv).await, b"ping");
}

#[tokio::test]
async fn an_existing_unversioned_phone_can_unpair_after_a_host_upgrade() {
    let host = desktop().await;
    let phone = endpoint(vec![]).await;
    let legacy = serde_json::json!({"id": phone.id().to_string(), "name": "iPhone", "pairedAt": 1700000000});
    host.listener.allow(serde_json::from_value(legacy).unwrap()).unwrap();
    let link = phone.connect(host.listener.endpoint().addr(), ALPN).await.unwrap();
    assert!(unpair(link, "").await.unwrap());
    assert!(host.listener.devices().is_empty());
}

#[tokio::test]
async fn an_old_listener_cannot_treat_unpair_as_a_reconnect() {
    let server = bind_local(true).await;
    let phone = bind_local(false).await;
    let old = async {
        let connection = server.accept().await.unwrap().await.unwrap();
        let (mut send, mut recv) = connection.accept_bi().await.unwrap();
        let line = read_line(&mut recv).await.unwrap();
        assert!(serde_json::from_slice::<Hello>(&line).is_err());
        write_line(&mut send, &serde_json::json!({"ok": false, "desktop": "Old", "error": "unsupported client"}))
            .await
            .unwrap();
        send.finish().unwrap();
        connection.closed().await;
    };
    let request = async {
        let link = phone.connect(server.addr(), ALPN).await.unwrap();
        assert!(matches!(unpair(link, "").await, Err(PairError::Refused(_))));
    };
    tokio::join!(old, request);
}

#[tokio::test]
async fn failed_unpair_write_does_not_acknowledge_or_drop_the_saved_phone() {
    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    let (_, pairing, ..) = connect(&phone, ticket.addr.clone(), "Work", Some(&ticket.code)).await.unwrap();
    std::fs::create_dir(host._dir.path().join("devices.json.tmp")).unwrap();
    let link = phone.connect(ticket.addr, ALPN).await.unwrap();
    assert!(matches!(unpair(link, &pairing.pairing_id).await, Err(PairError::Io(_))));
    assert_eq!(host.listener.devices().len(), 1);
}

#[tokio::test]
async fn a_mobile_invitation_is_independent_of_desktop_pairing_and_cancels_by_request() {
    let host = desktop().await;
    let ttl = Duration::from_secs(60);
    let (ordinary, _) = host.listener.ticket(ttl).await.unwrap();
    let (first, _, id) = host.listener.mobile_ticket(ttl).await.unwrap();
    host.listener.cancel_mobile_ticket(id);
    let (mobile, _, next) = host.listener.mobile_ticket(ttl).await.unwrap();
    assert_ne!(mobile.code, first.code);
    host.listener.cancel_mobile_ticket(id);
    let laptop = endpoint(vec![]).await;
    assert!(connect_desktop(&laptop, mobile.addr.clone(), "Laptop", Some(&mobile.code)).await.is_err());
    let phone = endpoint(vec![]).await;
    let (_link, ..) = connect(&phone, mobile.addr, "Pixel", Some(&mobile.code)).await.unwrap();
    assert_eq!(host.listener.paired_device(next).unwrap().name, "Pixel");
    assert_ne!(host.listener.mobile_ticket(ttl).await.unwrap().0.code, mobile.code);
    assert_eq!(host.listener.ticket(ttl).await.unwrap().0.code, ordinary.code);
}

#[tokio::test]
async fn concurrent_mobile_dialogs_cancel_and_report_results_independently() {
    let host = desktop().await;
    let ttl = Duration::from_secs(60);
    let (cancelled, _, first) = host.listener.mobile_ticket(ttl).await.unwrap();
    let (a, _, second) = host.listener.mobile_ticket(ttl).await.unwrap();
    host.listener.cancel_mobile_ticket(first);
    let phone = endpoint(vec![]).await;
    assert!(connect(&phone, cancelled.addr, "Pixel", Some(&cancelled.code)).await.is_err());
    let (b, _, third) = host.listener.mobile_ticket(ttl).await.unwrap();
    let (_link, ..) = connect(&phone, a.addr, "Pixel", Some(&a.code)).await.unwrap();
    let other = endpoint(vec![]).await;
    let (_other, ..) = connect(&other, b.addr, "Galaxy", Some(&b.code)).await.unwrap();
    assert!(host.listener.paired_device(first).is_none());
    assert_eq!(host.listener.paired_device(second).unwrap().name, "Pixel");
    assert_eq!(host.listener.paired_device(third).unwrap().name, "Galaxy");
}

#[tokio::test]
async fn asking_again_while_the_code_works_gives_the_same_code() {
    let desktop = desktop().await;
    let (first, _) = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap();
    let (second, left) = desktop.listener.ticket(Duration::from_secs(60)).await.unwrap();
    assert_eq!(first.code, second.code);
    assert!(left <= Duration::from_secs(60));
    desktop.listener.cancel_pairing();
    assert_ne!(desktop.listener.ticket(Duration::from_secs(60)).await.unwrap().0.code, first.code);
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

#[test]
fn legacy_device_json_without_role_defaults_to_mobile() {
    let legacy = r#"[{"id":"dev-1","name":"iPhone","pairedAt":1700000000}]"#;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("devices.json");
    std::fs::write(&file, legacy).unwrap();
    let store = DeviceStore::load(&file);
    let dev = store.get("dev-1").unwrap();
    assert_eq!(dev.role, PeerRole::Mobile);
}

#[tokio::test]
async fn desktop_peer_multiplexes_rpc_windows_and_tcp_forwards_over_one_connection() {
    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let laptop = endpoint(vec![]).await;

    let (conn, welcome) = connect_desktop(&laptop, ticket.addr.clone(), "MacBook", Some(&ticket.code)).await.unwrap();
    assert_eq!(welcome.desktop, "Workstation");
    let devices = host.listener.devices();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].0.role, PeerRole::Desktop);

    // Two concurrent RPC streams (e.g. Window 1 & Window 2); closing Window 1 keeps Window 2 alive.
    let (mut s1, mut r1) = open_rpc_stream(&conn).await.unwrap();
    let (mut s2, mut r2) = open_rpc_stream(&conn).await.unwrap();
    assert_eq!(echo(&mut s1, &mut r1).await, b"ping");
    let _ = s1.finish();
    assert_eq!(echo(&mut s2, &mut r2).await, b"ping");

    // Bidirectional TCP tunnel over a third bi-stream on the same QUIC connection.
    let tcp_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_port = tcp_listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(async move {
        let (mut sock, _) = tcp_listener.accept().await.unwrap();
        let mut buf = [0u8; 5];
        sock.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"hello");
        sock.write_all(b"world").await.unwrap();
    });
    let (mut ts, mut tr) = open_tcp_stream(&conn, "127.0.0.1", tcp_port).await.unwrap();
    ts.write_all(b"hello").await.unwrap();
    let mut reply = [0u8; 5];
    tr.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"world");
    server_task.await.unwrap();

    conn.close(0u32.into(), b"bye");
    host.listener.close().await;
}

#[tokio::test]
async fn paired_mobile_device_cannot_escalate_to_desktop_role_on_reconnect() {
    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;

    // Pair as Mobile first.
    let (conn1, ..) = connect(&phone, ticket.addr.clone(), "iPhone", Some(&ticket.code)).await.unwrap();
    assert_eq!(host.listener.devices()[0].0.role, PeerRole::Mobile);
    conn1.close(0u32.into(), b"bye");

    // Reconnect claiming Desktop role + control=true: stored Mobile role wins, so secondary streams fail.
    let (conn2, _) = connect_desktop(&phone, ticket.addr, "iPhone", None).await.unwrap();
    assert_eq!(host.listener.devices()[0].0.role, PeerRole::Mobile);
    assert!(
        tokio::time::timeout(Duration::from_millis(500), open_rpc_stream(&conn2)).await.is_err()
            || open_rpc_stream(&conn2).await.is_err()
    );
    conn2.close(0u32.into(), b"bye");
    host.listener.close().await;
}

#[tokio::test]
async fn re_pairing_a_known_desktop_completes_the_new_request() {
    let host = desktop().await;
    let laptop = endpoint(vec![]).await;
    for _ in 0..2 {
        let (ticket, _, id) = host.listener.tracked_ticket(Duration::from_secs(60)).await.unwrap();
        assert!(host.listener.paired_device(id).is_none());
        let (conn, _) = connect_desktop(&laptop, ticket.addr, "MacBook", Some(&ticket.code)).await.unwrap();
        assert_eq!(host.listener.paired_device(id).unwrap().id, laptop.id().to_string());
        conn.close(0u32.into(), b"done");
    }
    assert_eq!(host.listener.devices().len(), 1);
}

#[tokio::test]
async fn desktop_fs_stream_supports_metadata_streaming_transfers_and_cancellation() {
    use crate::fs::{FsClient, FsErrorKind};
    use tokio_util::sync::CancellationToken;

    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let laptop = endpoint(vec![]).await;
    let (conn, _) = connect_desktop(&laptop, ticket.addr, "MacBook", Some(&ticket.code)).await.unwrap();
    let client = FsClient::connect(conn.clone()).await.unwrap();

    let remote_root = tempfile::tempdir().unwrap();
    let local_root = tempfile::tempdir().unwrap();
    let root_str = remote_root.path().to_string_lossy().replace('\\', "/");

    // Home & resolve.
    assert!(!client.home().await.unwrap().is_empty());
    assert_eq!(client.resolve(&root_str).await.unwrap(), root_str);

    // Directory creation, write, stat, list sorting (dirs first, case-insensitive).
    let sub = format!("{root_str}/nested/sub");
    client.mkdir_all(&sub).await.unwrap();
    let alpha_dir = format!("{root_str}/Alpha");
    client.create_dir(&alpha_dir).await.unwrap();
    let notes = format!("{root_str}/notes.txt");
    client.write(&notes, b"hello p2p", None).await.unwrap();
    let entries = client.list(&root_str).await.unwrap();
    let names: Vec<_> = entries.iter().map(|e| (e.name.as_str(), e.is_dir)).collect();
    assert_eq!(names, vec![("Alpha", true), ("nested", true), ("notes.txt", false)]);

    let st = client.stat(&notes).await.unwrap().expect("stat notes.txt");
    assert_eq!(st.size, 9);
    assert!(!st.is_dir);
    assert!(client.stat(&format!("{root_str}/missing.txt")).await.unwrap().is_none());

    // Bounded reads enforce max_bytes before transferring oversized files.
    assert_eq!(client.read_bounded(&notes, 9).await.unwrap(), b"hello p2p");
    let too_big = client.read_bounded(&notes, 8).await.unwrap_err();
    assert_eq!(too_big.kind, FsErrorKind::InvalidInput);

    // Streaming multi-chunk upload (> 256 KiB), exclusive upload collision, atomic overwrite, and download.
    let big_bytes: Vec<u8> = (0..(300 * 1024)).map(|i| (i % 251) as u8).collect();
    let local_src = local_root.path().join("payload.bin");
    std::fs::write(&local_src, &big_bytes).unwrap();
    let remote_bin = format!("{root_str}/payload.bin");
    let cancel = CancellationToken::new();
    client.upload_cancellable(&local_src, &remote_bin, true, true, &cancel).await.unwrap();
    assert_eq!(std::fs::read(remote_root.path().join("payload.bin")).unwrap(), big_bytes);

    // Exclusive upload refuses to overwrite an existing file.
    let dup = client.upload_cancellable(&local_src, &remote_bin, true, false, &cancel).await.unwrap_err();
    assert_eq!(dup.kind, FsErrorKind::AlreadyExists);

    // Cancelled upload leaves the existing remote file intact.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let local_alt = local_root.path().join("alt.bin");
    std::fs::write(&local_alt, b"replacement").unwrap();
    let err = client.upload_cancellable(&local_alt, &remote_bin, false, false, &cancelled).await.unwrap_err();
    assert_eq!(err.kind, FsErrorKind::Cancelled);
    assert_eq!(std::fs::read(remote_root.path().join("payload.bin")).unwrap(), big_bytes);

    // Atomic overwrite replaces cleanly.
    client.upload_cancellable(&local_alt, &remote_bin, false, false, &cancel).await.unwrap();
    assert_eq!(std::fs::read(remote_root.path().join("payload.bin")).unwrap(), b"replacement");

    // Download multi-chunk file and verify cancelled download leaves existing local file untouched.
    client.upload_cancellable(&local_src, &remote_bin, false, false, &cancel).await.unwrap();
    let local_dst = local_root.path().join("downloaded.bin");
    client.download_cancellable(&remote_bin, &local_dst, &cancel).await.unwrap();
    assert_eq!(std::fs::read(&local_dst).unwrap(), big_bytes);

    std::fs::write(&local_dst, b"keep-me").unwrap();
    let dl_err = client.download_cancellable(&remote_bin, &local_dst, &cancelled).await.unwrap_err();
    assert_eq!(dl_err.kind, FsErrorKind::Cancelled);
    assert_eq!(std::fs::read(&local_dst).unwrap(), b"keep-me");

    // Rename and recursive remove (and symlink-to-dir remove only removes the symlink, not its target).
    let renamed = format!("{root_str}/renamed.txt");
    client.rename(&notes, &renamed).await.unwrap();
    assert!(client.stat(&notes).await.unwrap().is_none());
    assert!(client.stat(&renamed).await.unwrap().is_some());

    #[cfg(unix)]
    {
        let link = format!("{root_str}/alpha-link");
        client.symlink(&alpha_dir, &link).await.unwrap();
        let sentinel = format!("{alpha_dir}/inside.txt");
        client.write(&sentinel, b"safe", None).await.unwrap();
        let listed = client.list(&root_str).await.unwrap();
        let link_entry = listed.iter().find(|e| e.name == "alpha-link").expect("symlink entry");
        assert!(link_entry.is_symlink && link_entry.is_dir);
        client.remove(&link).await.unwrap();
        assert!(client.stat(&sentinel).await.unwrap().is_some(), "removing symlink must not delete target contents");
    }

    client.remove(&format!("{root_str}/nested")).await.unwrap();
    assert!(client.stat(&format!("{root_str}/nested")).await.unwrap().is_none());

    client.close().await;
    conn.close(0u32.into(), b"bye");
    host.listener.close().await;
}

#[tokio::test]
async fn desktop_fs_list_preserves_sorting_symlinks_and_missing_dir_errors() {
    use crate::fs::{FsClient, FsErrorKind};

    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let laptop = endpoint(vec![]).await;
    let (conn, _) = connect_desktop(&laptop, ticket.addr, "MacBook", Some(&ticket.code)).await.unwrap();
    let client = FsClient::connect(conn.clone()).await.unwrap();

    let root = tempfile::tempdir().unwrap();
    let root_str = root.path().to_string_lossy().replace('\\', "/");

    std::fs::create_dir(root.path().join("zeta-dir")).unwrap();
    std::fs::create_dir(root.path().join("Alpha-dir")).unwrap();
    std::fs::write(root.path().join("Beta.txt"), b"bb").unwrap();
    std::fs::write(root.path().join("alpha.txt"), b"a").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.path().join("zeta-dir"), root.path().join("dir-link")).unwrap();
        std::os::unix::fs::symlink(root.path().join("alpha.txt"), root.path().join("file-link")).unwrap();
        std::os::unix::fs::symlink(root.path().join("does-not-exist"), root.path().join("broken-link")).unwrap();
    }

    let entries = client.list(&root_str).await.unwrap();
    let summary: Vec<_> = entries.iter().map(|e| (e.name.as_str(), e.is_dir, e.is_symlink)).collect();

    #[cfg(unix)]
    assert_eq!(
        summary,
        vec![
            ("Alpha-dir", true, false),
            ("dir-link", true, true),
            ("zeta-dir", true, false),
            ("alpha.txt", false, false),
            ("Beta.txt", false, false),
            ("broken-link", false, true),
            ("file-link", false, true),
        ]
    );

    #[cfg(not(unix))]
    assert_eq!(
        summary,
        vec![
            ("Alpha-dir", true, false),
            ("zeta-dir", true, false),
            ("alpha.txt", false, false),
            ("Beta.txt", false, false),
        ]
    );

    let missing = client.list(&format!("{root_str}/missing-subdir")).await.unwrap_err();
    assert_eq!(missing.kind, FsErrorKind::NotFound);

    client.close().await;
    conn.close(0u32.into(), b"bye");
    host.listener.close().await;
}

#[tokio::test]
async fn mobile_peer_cannot_open_fs_stream() {
    use crate::fs::FsClient;

    let host = desktop().await;
    let ticket = host.listener.ticket(Duration::from_secs(60)).await.unwrap().0;
    let phone = endpoint(vec![]).await;
    let (conn, ..) = connect(&phone, ticket.addr, "iPhone", Some(&ticket.code)).await.unwrap();
    let res = tokio::time::timeout(Duration::from_millis(400), FsClient::connect(conn.clone())).await;
    assert!(res.is_err() || res.unwrap().is_err(), "mobile peer must not be allowed to open FS streams");
    conn.close(0u32.into(), b"bye");
    host.listener.close().await;
}

use openidea_plugin::{Error, host, mock::MockHost};

#[path = "common/ipc_grants.rs"]
mod ipc_grants;

#[test]
fn ipc_grants_match_the_host() {
    for &(grant, name, expected) in ipc_grants::CASES {
        let _mock = MockHost::install().with_capabilities(&[grant]);
        let result = host::ipc_connect(name);
        if expected {
            assert!(result.is_ok(), "{grant} should cover {name}");
        } else {
            assert!(matches!(result, Err(Error::Denied(_))), "{grant} should not cover {name}");
        }
    }
}

#[test]
fn invalid_names_are_rejected_before_checking_grants() {
    for name in ["relative", "/tmp/../app", "/tmp/./app", "/tmp/", "/tmp/a*", "/tmp/a?", "/tmp/a\0", r"\\.\pipe\..\app"]
    {
        let _mock = MockHost::install().with_capabilities(&[&format!("ipc:{name}")]);
        assert!(matches!(host::ipc_connect(name), Err(Error::Invalid(_))), "{name:?}");
    }
    let _mock = MockHost::install().with_capabilities(&[]);
    assert!(matches!(host::ipc_connect(&format!("/{}", "a".repeat(4096))), Err(Error::Invalid(_))));
}

#[test]
fn scripted_peer_replies_to_writes_and_records_the_conversation() {
    let mock = MockHost::install().with_capabilities(&["ipc:~/.cache/demo/run/*"]);
    let name = "~/.cache/demo/run/a.sock";
    let mut handshaken = false;
    mock.on_ipc(name, move |id, bytes| {
        host::log(openidea_plugin::LogLevel::Info, "received");
        assert_eq!(id, 1);
        if !handshaken {
            assert_eq!(bytes, b"hello");
            handshaken = true;
            Ok(b"ready".to_vec())
        } else {
            assert_eq!(bytes, b"ping");
            Ok(b"pong".to_vec())
        }
    });
    let c = host::ipc_connect(name).unwrap();
    c.write(b"hello").unwrap();
    assert_eq!(c.read(2, 50).unwrap(), b"re");
    c.write(b"ping").unwrap();
    assert_eq!(c.read(16, 100).unwrap(), b"adypong");
    assert!(c.read(1, u32::MAX).unwrap().is_empty());
    assert!(!mock.ipc_connections()[0].closed);
    drop(c);

    let connections = mock.ipc_connections();
    let record = &connections[0];
    assert_eq!(mock.logs().len(), 2);
    assert_eq!(record.name, name);
    assert_eq!(record.expanded_name, "/home/mock/.cache/demo/run/a.sock");
    assert_eq!(record.writes, [b"hello".to_vec(), b"ping".to_vec()]);
    assert_eq!(record.reads, [(2, 50), (16, 100), (1, u32::MAX)]);
    assert!(record.closed);
    assert!(mock.push_ipc(record.id, b"late").is_err());
    assert!(mock.close_ipc(record.id).is_err());
}

#[test]
fn expansions_work_in_grants_peers_and_connect_names() {
    for (prefix, absolute) in [("~", "/home/dev"), ("$TMPDIR", "/scratch"), ("$XDG_RUNTIME_DIR", "/run/dev")] {
        for (grant, name) in [(prefix, absolute), (absolute, prefix)] {
            let mock = MockHost::install().with_capabilities(&[&format!("ipc:{grant}/.cache/demo/run/*")]);
            mock.set_ipc_env("/home/dev/", Some("/scratch/"), Some("/run/dev/"));
            mock.refuse_unserved_ipc();
            mock.on_ipc(&format!("{grant}/.cache/demo/run/a.sock"), |_, _| Ok(vec![]));
            let _c = host::ipc_connect(&format!("{name}/.cache/demo/run/a.sock")).unwrap();
            assert_eq!(mock.ipc_connections()[0].expanded_name, format!("{absolute}/.cache/demo/run/a.sock"));
        }
    }
}

#[test]
fn connect_checks_grants_before_expansion_errors_and_refusal() {
    let mock = MockHost::install().with_capabilities(&["ipc:$TMPDIR/a", "ipc:$XDG_RUNTIME_DIR/*", "ipc:/tmp/a"]);
    mock.set_ipc_env("/home/dev", None, None);
    mock.refuse_unserved_ipc();
    assert!(matches!(host::ipc_connect("$TMPDIR/a"), Err(Error::Invalid(_))));
    assert!(matches!(host::ipc_connect("$XDG_RUNTIME_DIR/b"), Err(Error::Denied(_))));
    assert!(matches!(host::ipc_connect("/tmp/b"), Err(Error::Denied(_))));
    assert!(matches!(host::ipc_connect("/tmp/a"), Err(Error::Failed(_))));
    assert!(mock.ipc_connections().is_empty());
    mock.on_ipc("/tmp/a", |_, _| Err(Error::Cancelled));
    let c = host::ipc_connect("/tmp/a").unwrap();
    assert_eq!(c.write(b"ping"), Err(Error::Cancelled));
    assert!(c.read(32, 1).unwrap().is_empty());
    assert!(mock.ipc_connections()[0].writes.is_empty());
}

#[test]
fn peer_close_drains_pushed_bytes_then_returns_eof_on_only_that_stream() {
    let mock = MockHost::install().with_capabilities(&["ipc:/tmp/demo"]);
    mock.on_ipc("/tmp/demo", |id, _| Ok(id.to_le_bytes().to_vec()));
    let first = host::ipc_connect("/tmp/demo").unwrap();
    let second = host::ipc_connect("/tmp/demo").unwrap();
    let connections = mock.ipc_connections();
    let id = connections[0].id;
    mock.push_ipc(id, b"event").unwrap();
    assert_eq!(first.read(2, 1).unwrap(), b"ev");
    mock.close_ipc(id).unwrap();
    assert!(mock.push_ipc(id, b"late").is_err());
    assert_eq!(first.read(8, 1).unwrap(), b"ent");
    assert!(first.read(8, 1).unwrap().is_empty());
    assert!(matches!(first.write(b"ping"), Err(Error::Failed(_))));
    assert!(!mock.ipc_connections()[0].closed);
    first.close().unwrap();
    assert!(mock.ipc_connections()[0].closed);
    assert!(first.read(8, 1).is_err());

    second.write(b"ping").unwrap();
    assert_eq!(second.read(8, 1).unwrap(), connections[1].id.to_le_bytes());
}

#[test]
fn ipc_preserves_per_call_limits_and_releases_slots_on_drop() {
    let mock = MockHost::install().with_capabilities(&["ipc:/tmp/demo"]);
    const MIB: usize = 1 << 20;
    mock.on_ipc("/tmp/demo", |_, bytes| {
        assert_eq!(bytes.len(), MIB);
        Ok(vec![1; MIB + 1])
    });
    let mut sockets: Vec<_> = (0..8).map(|_| host::ipc_connect("/tmp/demo").unwrap()).collect();
    assert!(matches!(host::ipc_connect("/tmp/demo"), Err(Error::Invalid(_))));
    sockets.pop();
    let c = host::ipc_connect("/tmp/demo").unwrap();
    assert!(matches!(c.write(&vec![0; MIB + 1]), Err(Error::Invalid(_))));
    c.write(&vec![0; MIB]).unwrap();
    assert_eq!(c.read(u32::MAX, 0).unwrap().len(), MIB);
    assert_eq!(c.read(10, 0).unwrap(), [1]);
}

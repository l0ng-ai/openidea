//! End-to-end test of iroh P2P remote host mode:
//! `openidea-server --serve` + `openidea-server pair` + `openidea-server devices` +
//! Desktop multiplexed QUIC RPC & TCP port forwarding.
#![cfg(unix)]

use ide_host::rpc::Invoke;
use ide_jsonrpc::{Handler, Peer};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct NoopClient;

impl Handler for NoopClient {
    fn on_notification(&self, _: &str, _: Value) {}
    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
    }
}

fn server_bin() -> &'static str {
    env!("CARGO_BIN_EXE_openidea-server")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn serve_mode_pairs_desktop_over_iroh_multiplexes_rpc_and_tcp_and_revokes_cleanly() {
    let tmp = tempfile::tempdir().unwrap();
    let server_home = tmp.path().join("server-home");
    let project_dir = tmp.path().join("demo-repo");
    std::fs::create_dir_all(&server_home).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::write(project_dir.join("README.md"), "hello from iroh p2p\n").unwrap();

    // Start `openidea-server --serve` in foreground (zero projects loaded on boot).
    let mut serve = Command::new(server_bin())
        .arg("--serve")
        .env("OPENIDEA_SERVER_HOME", &server_home)
        .env("RUST_LOG", "warn")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn openidea-server --serve");

    // Wait for the host Unix socket to appear.
    let paths = ide_host::daemon::host_paths(&server_home).unwrap();
    let mut ready = false;
    for _ in 0..100 {
        if paths.socket.exists() {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ready, "openidea-server --serve did not create host socket {}", paths.socket.display());

    let desktop_key = tmp.path().join("desktop-endpoint.key");
    let desktop_ep = ide_pair::bind_client(&desktop_key, &[]).await.expect("bind desktop client");
    let desktop_id = desktop_ep.id().to_string();
    // A desktop that forgot the host locally keeps its identity when pairing again.
    let first = pair(&server_home, &desktop_ep).await;
    first.close(0u32.into(), b"forgotten");
    let conn = pair(&server_home, &desktop_ep).await;

    // Stream 1: browse directories via `host_list_dir`.
    let (s1_send, s1_recv) = ide_pair::open_rpc_stream(&conn).await.expect("open browse rpc stream");
    let browse_peer = Peer::connect(s1_recv, s1_send, Arc::new(NoopClient));
    let _: Value = browse_peer
        .request(
            "initialize",
            json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": "desktop-browse-1" }),
            None,
        )
        .await
        .expect("browse initialize");
    let (send, recv) = ide_pair::open_rpc_stream(&conn).await.unwrap();
    let other = Peer::connect(recv, send, Arc::new(NoopClient));
    let _: Value = other
        .request(
            "initialize",
            json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": "desktop-browse-2" }),
            None,
        )
        .await
        .unwrap();
    let instance = Invoke { window: "browse".into(), cmd: "host_instance".into(), args: json!({}) };
    let id: String = other.request("invoke", &instance, None).await.unwrap();
    assert!(!id.is_empty());
    assert_eq!(id, browse_peer.request::<_, String>("invoke", &instance, None).await.unwrap());
    other.kill();
    let entries: Vec<ide_ssh::RemoteEntry> = browse_peer
        .request(
            "invoke",
            Invoke { window: "browse".into(), cmd: "host_list_dir".into(), args: json!({ "path": tmp.path() }) },
            None,
        )
        .await
        .expect("host_list_dir");
    assert!(entries.iter().any(|e| e.name == "demo-repo" && e.is_dir), "expected demo-repo in {entries:?}");
    browse_peer.kill();

    // Stream 2: open project on the same QUIC connection (`open_project`).
    let (s2_send, s2_recv) = ide_pair::open_rpc_stream(&conn).await.expect("open project rpc stream");
    let proj_peer = Peer::connect(s2_recv, s2_send, Arc::new(NoopClient));
    let info: ide_host::rpc::ServerInfo = proj_peer
        .request("initialize", json!({ "version": ide_host::rpc::PROTOCOL_VERSION, "client": "desk1.main" }), None)
        .await
        .expect("project initialize");
    assert_eq!(info.protocol, ide_host::rpc::PROTOCOL_VERSION);
    let opened: Value = proj_peer
        .request(
            "invoke",
            Invoke { window: "main".into(), cmd: "open_project".into(), args: json!({ "path": project_dir }) },
            None,
        )
        .await
        .expect("open_project");
    assert_eq!(opened["name"], "demo-repo");

    // Stream 3: multiplexed TCP port forwarding over the same QUIC connection!
    let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let echo_port = echo.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut s, _)) = echo.accept().await {
            let mut buf = [0u8; 32];
            if let Ok(n) = s.read(&mut buf).await {
                let _ = s.write_all(&buf[..n]).await;
            }
        }
    });
    let (mut tcp_send, mut tcp_recv) =
        ide_pair::open_tcp_stream(&conn, "127.0.0.1", echo_port).await.expect("open tcp forward stream");
    tcp_send.write_all(b"p2p-port-forward-ok").await.unwrap();
    let _ = tcp_send.finish();
    let mut echoed = [0u8; 19];
    tcp_recv.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"p2p-port-forward-ok");

    // Verify `openidea-server devices list` reports TestMacBook as Desktop + online.
    let list_out = Command::new(server_bin())
        .args(["devices", "list"])
        .env("OPENIDEA_SERVER_HOME", &server_home)
        .output()
        .expect("devices list");
    assert!(list_out.status.success());
    let list_text = String::from_utf8_lossy(&list_out.stdout);
    assert!(
        list_text.contains(&desktop_id) && list_text.contains("Desktop") && list_text.contains("online"),
        "unexpected devices list:\n{list_text}"
    );

    // Revoke the desktop device via `openidea-server devices revoke <id>` and verify removal.
    let revoke_out = Command::new(server_bin())
        .args(["devices", "revoke", &desktop_id])
        .env("OPENIDEA_SERVER_HOME", &server_home)
        .output()
        .expect("devices revoke");
    assert!(revoke_out.status.success(), "revoke failed: {}", String::from_utf8_lossy(&revoke_out.stderr));
    proj_peer.kill();
    conn.close(0u32.into(), b"done");

    let after_revoke = Command::new(server_bin())
        .args(["devices", "list"])
        .env("OPENIDEA_SERVER_HOME", &server_home)
        .output()
        .expect("devices list after revoke");
    assert!(String::from_utf8_lossy(&after_revoke.stdout).contains("No paired P2P devices"));

    // Graceful SIGTERM shutdown of `openidea-server --serve` cleans up socket and exits 0.
    let pid = serve.id() as i32;
    let term_status = Command::new("kill").args(["-TERM", &pid.to_string()]).status().expect("send SIGTERM");
    assert!(term_status.success());
    let serve_status = tokio::time::timeout(Duration::from_secs(10), tokio::task::spawn_blocking(move || serve.wait()))
        .await
        .expect("timed out waiting for SIGTERM shutdown")
        .unwrap()
        .expect("wait serve");
    assert!(serve_status.success(), "openidea-server --serve did not exit cleanly on SIGTERM: {serve_status}");
    assert!(!paths.socket.exists(), "socket should be removed on clean shutdown");
}

async fn pair(server_home: &std::path::Path, desktop_ep: &ide_pair::Endpoint) -> ide_pair::Connection {
    // Run `openidea-server pair --timeout 60` and read the live ticket + QR code from stdout.
    let mut pair_cmd = Command::new(server_bin())
        .args(["pair", "--timeout", "60"])
        .env("OPENIDEA_SERVER_HOME", server_home)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn openidea-server pair");

    let pair_stdout = pair_cmd.stdout.take().unwrap();
    let (ticket_tx, ticket_rx) = tokio::sync::oneshot::channel::<(String, bool)>();
    let reader_task = tokio::task::spawn_blocking(move || {
        let mut reader = BufReader::new(pair_stdout);
        let mut line = String::new();
        let mut saw_qr = false;
        let mut tx = Some(ticket_tx);
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let trimmed = line.trim();
            if trimmed.contains('█') || trimmed.contains('▀') || trimmed.contains('▄') {
                saw_qr = true;
            }
            if trimmed.starts_with(ide_pair::TICKET_PREFIX)
                && let Some(sender) = tx.take()
            {
                let _ = sender.send((trimmed.to_owned(), saw_qr));
            }
            line.clear();
        }
    });

    let (raw_ticket, saw_qr) = tokio::time::timeout(Duration::from_secs(15), ticket_rx)
        .await
        .expect("timed out waiting for ticket")
        .expect("pair command exited without ticket");
    assert!(saw_qr, "expected compact UTF-8 QR code in `openidea-server pair` output");
    let ticket = ide_pair::Ticket::decode(&raw_ticket).expect("decode ticket");

    // Desktop client pairs with the one-time ticket over iroh QUIC.
    let (conn, welcome) = ide_pair::connect_desktop(desktop_ep, ticket.addr.clone(), "TestMacBook", Some(&ticket.code))
        .await
        .expect("connect desktop over iroh");
    assert!(welcome.ok);

    // `openidea-server pair` detects the paired desktop and exits 0.
    let pair_status = tokio::task::spawn_blocking(move || pair_cmd.wait()).await.unwrap().expect("wait pair");
    let _ = reader_task.await;
    assert!(pair_status.success(), "openidea-server pair should exit 0 once paired");

    conn
}

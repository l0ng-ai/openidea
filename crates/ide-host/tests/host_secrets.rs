//! Saved passwords on a server without a credential store: the connected desktop keeps them.
//! In a process of its own, because having no credential store is process-wide.

mod common;

use ide_host::client_secrets::{HOST_SECRET_REQUEST, HOST_SECRET_WRITE, HostSecret, HostSecretWrite, keep_on_desktop};
use ide_host::rpc::{self, Dispatcher, Invoke};
use ide_host::{Host, agent_secrets};
use ide_jsonrpc::{Handler, Peer};
use ide_ssh::secrets::testing::{files_containing, use_no_store};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

/// A desktop whose credential store holds `entries`.
#[derive(Default)]
struct Desktop {
    entries: Mutex<HashMap<HostSecret, String>>,
    reads: AtomicUsize,
    restricted: AtomicBool,
    /// Closed once the next entry is saved, before the answer.
    cut: Mutex<Option<Peer>>,
}

impl Handler for Desktop {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        if self.restricted.load(Ordering::Relaxed) {
            return Err((ide_jsonrpc::codes::INVALID_REQUEST, "Project is in Restricted Mode".into()));
        }
        match method {
            HOST_SECRET_REQUEST => {
                self.reads.fetch_add(1, Ordering::Relaxed);
                let secret: HostSecret = serde_json::from_value(params).unwrap();
                Ok(json!(self.entries.lock().get(&secret)))
            }
            HOST_SECRET_WRITE => {
                let write: HostSecretWrite = serde_json::from_value(params).unwrap();
                match write.value {
                    Some(value) => self.entries.lock().insert(write.secret, value),
                    None => self.entries.lock().remove(&write.secret),
                };
                if let Some(peer) = self.cut.lock().take() {
                    peer.kill();
                }
                Ok(serde_json::to_value(Ok::<(), String>(())).unwrap())
            }
            _ => Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned())),
        }
    }
}

/// A server started on the data under `base`, with `desktop` connected to it.
fn start(base: &Path, desktop: &Arc<Desktop>) -> (Arc<Host>, Peer) {
    let slot = Arc::new(OnceLock::new());
    let host = Arc::new(Host::new(common::host_config(base)));
    keep_on_desktop(slot.clone());
    let (client, server) = tokio::io::duplex(1 << 20);
    let (reader, writer) = tokio::io::split(server);
    tokio::spawn(rpc::serve(host.clone(), Dispatcher::standard(), slot, reader, writer));
    let (reader, writer) = tokio::io::split(client);
    (host, Peer::connect(reader, writer, desktop.clone()))
}

async fn invoke(peer: &Peer, cmd: &str, args: Value) -> Value {
    let call = Invoke { window: "main".into(), cmd: cmd.into(), args };
    peer.request("invoke", call, None).await.unwrap_or_else(|e| panic!("{cmd}: {e}"))
}

async fn open_project(peer: &Peer, project: &Path) {
    invoke(peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await;
    invoke(peer, "open_project", json!({ "path": project })).await;
}

async fn password_saved(peer: &Peer, key: &str) -> bool {
    invoke(peer, "ssh_password_saved", json!({ "key": key })).await == json!(true)
}

// One worker: a save made on it must leave the runtime free to receive the desktop's answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn a_host_without_a_credential_store_saves_passwords_on_the_desktop() {
    use_no_store();
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let project = dunce::canonicalize(project).unwrap();
    let base = tmp.path().join("server");
    let desktop = Arc::new(Desktop::default());

    let (_host, peer) = start(&base, &desktop);
    open_project(&peer, &project).await;
    invoke(&peer, "db_set_password", json!({ "id": "db", "password": "hunter2-db", "save": true })).await;
    invoke(&peer, "ssh_set_secret", json!({ "id": "box", "secret": "hunter2-ssh", "save": true })).await;
    assert_eq!(desktop.entries.lock().len(), 2);
    peer.kill();

    // The server restarted: only the desktop still knows them.
    let (host, peer) = start(&base, &desktop);
    assert_eq!(desktop.reads.load(Ordering::Relaxed), 0, "nothing is sent before it is used");
    assert!(password_saved(&peer, "box").await);
    assert_eq!(host.ssh.password("box").as_deref(), Some("hunter2-ssh"));
    assert_eq!(desktop.reads.load(Ordering::Relaxed), 1, "asked for once");
    let db = ide_db::secrets::SecretStore::new(base.join("data/db-passwords.json"), &project);
    assert_eq!(db.get("db").as_deref(), Some("hunter2-db"));
    assert!(files_containing(tmp.path(), "hunter2").is_empty(), "nothing on the host's disk");
    peer.kill();

    // A desktop that refuses, or never saved it, doesn't make the host forget the entry.
    let (_host, peer) = start(&base, &desktop);
    desktop.restricted.store(true, Ordering::Relaxed);
    assert!(!password_saved(&peer, "box").await);
    desktop.restricted.store(false, Ordering::Relaxed);
    peer.kill();
    let other = Arc::new(Desktop::default());
    let (_host, peer) = start(&base, &other);
    assert!(!password_saved(&peer, "box").await);
    assert_eq!(other.reads.load(Ordering::Relaxed), 1);
    invoke(&peer, "ssh_set_secret", json!({ "id": "box", "secret": "hunter2-other", "save": true })).await;
    peer.kill();
    let (_host, peer) = start(&base, &desktop);
    assert!(password_saved(&peer, "box").await);

    invoke(&peer, "ssh_set_secret", json!({ "id": "box", "secret": null, "save": false })).await;
    assert!(!password_saved(&peer, "box").await);
    assert_eq!(desktop.entries.lock().len(), 1);
    peer.kill();

    // Forgotten on one desktop, it can still be used and forgotten on another that saved it.
    let (host, peer) = start(&base, &other);
    assert!(password_saved(&peer, "box").await);
    assert_eq!(host.ssh.password("box").as_deref(), Some("hunter2-other"));
    invoke(&peer, "ssh_set_secret", json!({ "id": "box", "secret": null, "save": false })).await;
    assert!(!password_saved(&peer, "box").await);
    assert!(other.entries.lock().is_empty());
    peer.kill();

    // A desktop that keeps none for the host (a dev container) leaves it as without a credential
    // store: an older version's file is read and forgotten from, and new passwords last for the session.
    let base = tmp.path().join("container");
    std::fs::create_dir_all(base.join("data")).unwrap();
    let old = base.join("data/ssh-passwords.json");
    std::fs::write(&old, r#"{"box":"old-box","gone":"old-gone"}"#).unwrap();
    let refusing = Arc::new(Desktop { restricted: true.into(), ..Desktop::default() });
    let (host, peer) = start(&base, &refusing);
    assert!(password_saved(&peer, "box").await);
    invoke(&peer, "ssh_set_secret", json!({ "id": "gone", "secret": null, "save": false })).await;
    assert_eq!(std::fs::read_to_string(&old).unwrap().matches("old-").count(), 1, "only box is left");
    invoke(&peer, "ssh_set_secret", json!({ "id": "new", "secret": "hunter2-new", "save": true })).await;
    assert_eq!(host.ssh.password("new").as_deref(), Some("hunter2-new"));
    assert!(!password_saved(&peer, "new").await);
    assert!(files_containing(tmp.path(), "hunter2").is_empty());
    assert!(!old.with_extension("json.migrating").exists());
    // One that accepts takes them off the host's disk.
    refusing.restricted.store(false, Ordering::Relaxed);
    assert!(password_saved(&peer, "box").await);
    assert_eq!(refusing.entries.lock().values().collect::<Vec<_>>(), ["old-box"]);
    assert!(files_containing(tmp.path(), "old-").is_empty());
    let base = tmp.path().join("server");

    // Agents' values stay where they were.
    let agents = agent_secrets::AgentSecrets::new(&base.join("data"));
    assert_eq!(agents.set("agent", "token").unwrap(), agent_secrets::Kept::LocalFile);
    assert_eq!(desktop.entries.lock().len(), 1);

    an_unconfirmed_save_can_be_forgotten(&tmp.path().join("cut")).await;
    jupyter_lists_the_servers_whose_token_it_can_read(&tmp.path().join("jupyter"), &project).await;
}

async fn an_unconfirmed_save_can_be_forgotten(base: &Path) {
    let desktop = Arc::new(Desktop::default());
    let (_host, peer) = start(base, &desktop);
    *desktop.cut.lock() = Some(peer.clone());
    let args = json!({ "id": "box", "secret": "hunter2-cut", "save": true });
    let call = Invoke { window: "main".into(), cmd: "ssh_set_secret".into(), args };
    assert!(peer.request::<_, Value>("invoke", call, None).await.is_err());
    assert_eq!(desktop.entries.lock().len(), 1);

    let (_host, peer) = start(base, &desktop);
    invoke(&peer, "ssh_set_secret", json!({ "id": "box", "secret": null, "save": false })).await;
    assert!(desktop.entries.lock().is_empty());

    // One the desktop refused is not reported as saved.
    desktop.restricted.store(true, Ordering::Relaxed);
    invoke(&peer, "ssh_set_secret", json!({ "id": "refused", "secret": "hunter2-no", "save": true })).await;
    assert!(!password_saved(&peer, "refused").await);
    desktop.restricted.store(false, Ordering::Relaxed);
    assert!(!password_saved(&peer, "refused").await);
}

async fn jupyter_lists_the_servers_whose_token_it_can_read(base: &Path, project: &Path) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = stream.read(&mut [0; 4096]).await;
            let body = r#"{"default":"py","kernelspecs":{"py":{"spec":{"display_name":"Python"}}}}"#;
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all((head + body).as_bytes()).await;
        }
    });
    let listed = |servers: Value| -> Vec<String> {
        let servers = servers.as_array().unwrap().iter();
        servers.map(|s| format!("{} {}", s["url"].as_str().unwrap(), s["kernels"].as_array().unwrap().len())).collect()
    };
    let (with_token, without) = (format!("http://{address}/a/"), format!("http://{address}/b/"));

    let desktop = Arc::new(Desktop::default());
    let (_host, peer) = start(base, &desktop);
    open_project(&peer, project).await;
    invoke(&peer, "jupyter_server_add", json!({ "url": with_token, "token": "hunter2" })).await;
    invoke(&peer, "jupyter_server_add", json!({ "url": without, "token": "" })).await;
    let both = [format!("{with_token} 1"), format!("{without} 1")];
    assert_eq!(listed(invoke(&peer, "jupyter_servers", json!({})).await), both);
    invoke(&peer, "jupyter_server_remove", json!({ "url": with_token })).await;
    assert_eq!(listed(invoke(&peer, "jupyter_servers", json!({})).await), both[1..], "removed");
    peer.kill();

    let (_host, peer) = start(base, &desktop);
    open_project(&peer, project).await;
    desktop.restricted.store(true, Ordering::Relaxed);
    assert!(listed(invoke(&peer, "jupyter_servers", json!({})).await).is_empty());
    desktop.restricted.store(false, Ordering::Relaxed);
    assert_eq!(listed(invoke(&peer, "jupyter_servers", json!({})).await), both[1..], "nothing was forgotten");
}

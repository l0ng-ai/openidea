//! Remote protocol coverage for API 1.26: `problems-changed-paths` crosses the
//! desktop/server RPC, including version skew between a legacy frontend and a
//! path-subscribed plugin.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::remote_host::{PackageSyncReport, RemotePlugins, SYNC_PACKAGES};
use ide_host::plugins::{Consent, PluginHost, PluginStatus};
use ide_host::rpc::{self, Dispatcher, Invoke};
use ide_host::{Host, HostConfig};
use ide_jsonrpc::{Handler, Peer};
use ide_plugin::Limits;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

struct Client;

impl Handler for Client {
    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
    }
}

async fn invoke(peer: &Peer, cmd: &str, args: Value) -> Result<Value, ide_core::IdeError> {
    let call = Invoke { window: "main".into(), cmd: cmd.into(), args };
    peer.request::<_, Value>("invoke", call, None).await.map_err(rpc::error_from_reply)
}

async fn sync(peer: &Peer, desktop: &PluginHost, files: &[&str]) -> PackageSyncReport {
    let files: serde_json::Map<String, Value> = files
        .iter()
        .map(|id| ((*id).to_owned(), serde_json::to_value(desktop.remote_package_files(id).unwrap()).unwrap()))
        .collect();
    let args = json!({ "packages": desktop.remote_packages(), "files": files });
    serde_json::from_value(invoke(peer, SYNC_PACKAGES, args).await.unwrap()).unwrap()
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures").join(name)
}

async fn drain(peer: &Peer) -> String {
    let value = invoke(
        peer,
        "plugin_run_command",
        json!({ "pluginId": "decorations", "commandId": "drain-problems", "arg": null, "editor": null }),
    )
    .await
    .unwrap();
    value.as_str().unwrap_or_default().to_owned()
}

async fn wait_drain(peer: &Peer, what: &str) -> String {
    for _ in 0..250 {
        let text = drain(peer).await;
        if !text.is_empty() {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_problems_paths_cross_the_protocol() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    let info = desktop.install_from_dir(&fixture("decorations"), &Consent::all()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let project = tmp.path().join("remote/demo");
    std::fs::create_dir_all(project.join("src")).unwrap();
    let project = std::fs::canonicalize(project).unwrap();
    let a = project.join("src/a.txt");
    let b = project.join("src/b.txt");
    std::fs::write(&a, "alpha").unwrap();
    std::fs::write(&b, "beta").unwrap();
    let (a_ipc, b_ipc) = (to_ipc(&a), to_ipc(&b));

    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.to_owned()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host.clone(), dispatcher, peer_slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let client = Arc::new(Client);
    let peer = Peer::connect(cr, cw, client);
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    let report = sync(&peer, &desktop, &["decorations"]).await;
    assert_eq!(report.installed, ["decorations"], "{report:?}");
    let remote = plugins.host().info_of("decorations").unwrap();
    assert_eq!(remote.status, PluginStatus::Inactive, "{:?}", remote.error);

    // A path subscription on the remote host advertises both kinds over RPC.
    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "decorations", "commandId": "subscribe-problems-paths", "arg": null, "editor": null }),
    )
    .await
    .unwrap();
    let kinds = invoke(&peer, "plugin_event_kinds", json!({})).await.unwrap();
    assert!(kinds.as_array().unwrap().contains(&json!("problems-changed-paths")), "{kinds}");
    assert!(kinds.as_array().unwrap().contains(&json!("problems-changed")), "{kinds}");

    // The new event crosses the RPC with its bounded, deduplicated payload.
    invoke(
        &peer,
        "plugin_post_events",
        json!({ "events": [{ "kind": "problemsChangedPaths", "value": { "paths": [a_ipc, b_ipc, a_ipc], "full": false } }] }),
    )
    .await
    .unwrap();
    assert_eq!(wait_drain(&peer, "the remote paths event").await, format!("paths:false:{a_ipc},{b_ipc}"));

    // Version skew: a legacy desktop event becomes a full refresh for the path subscriber.
    invoke(&peer, "plugin_post_events", json!({ "events": [{ "kind": "problemsChanged" }] })).await.unwrap();
    assert_eq!(wait_drain(&peer, "the remote legacy event").await, "paths:true:");
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_index_settled_catches_up_after_package_sync_without_frontend_event() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    let id = "test.index-settled";
    desktop.install_from_dir(&fixture("index-settled"), &Consent::all()).unwrap();

    let project = tmp.path().join("remote/demo");
    std::fs::create_dir_all(&project).unwrap();
    let project = ide_core::canonicalize(&project).unwrap();
    let source = project.join("server-only.idx");
    std::fs::write(&source, "def example").unwrap();

    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.to_owned()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host.clone(), dispatcher, peer_slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let peer = Peer::connect(cr, cw, Arc::new(Client));
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    let idx = host.project("main").unwrap().index.clone();
    assert!(tokio::task::spawn_blocking(move || idx.wait_idle(Duration::from_secs(30))).await.unwrap());
    let report = sync(&peer, &desktop, &[id]).await;
    assert_eq!(report.installed, [id], "{report:?}");
    // The desktop never posts an index-settled event. The remote project
    // host and real guest produce the answer on their own.
    let kinds = invoke(&peer, "plugin_event_kinds", json!({})).await.unwrap();
    assert!(kinds.as_array().unwrap().contains(&json!("index-settled")));
    let expected = json!([{ "project": to_ipc(&project), "files": [to_ipc(&source)] }]);
    let mut actual = Value::Null;
    for _ in 0..250 {
        let response = invoke(
            &peer,
            "plugin_run_command",
            json!({"pluginId": id, "commandId": "events", "arg": null, "editor": null}),
        )
        .await
        .unwrap();
        if let Some(s) = response.as_str() {
            actual = serde_json::from_str(s).unwrap();
            if actual == expected {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(actual, expected);
    plugins.host().shutdown();
}

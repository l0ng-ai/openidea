//! Remote protocol coverage for API 1.26: font decorations and inline labels
//! cross the desktop/server RPC with their typography intact.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::remote_host::{
    EVENT_NOTIFICATION, PackageSyncReport, PluginEventMessage, RemotePlugins, SYNC_PACKAGES,
};
use ide_host::plugins::{Consent, PluginEvent, PluginHost, PluginStatus};
use ide_host::rpc::{self, Dispatcher, Invoke};
use ide_host::{Host, HostConfig};
use ide_jsonrpc::{Handler, Peer};
use ide_plugin::Limits;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

#[derive(Default)]
struct Client {
    plugin_events: Mutex<Vec<PluginEventMessage>>,
}

impl Handler for Client {
    fn on_notification(&self, method: &str, params: Value) {
        if method == EVENT_NOTIFICATION {
            self.plugin_events.lock().push(serde_json::from_value(params).unwrap());
        }
    }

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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_font_decorations_cross_the_protocol() {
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
    std::fs::write(&a, "alpha").unwrap();
    let a_ipc = to_ipc(&a);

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
    let client = Arc::new(Client::default());
    let peer = Peer::connect(cr, cw, client.clone());
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    let report = sync(&peer, &desktop, &["decorations"]).await;
    assert_eq!(report.installed, ["decorations"], "{report:?}");
    let remote = plugins.host().info_of("decorations").unwrap();
    assert_eq!(remote.status, PluginStatus::Inactive, "{:?}", remote.error);

    // Font decorations are stored and served by the remote host with their typography.
    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "decorations", "commandId": "fonts", "arg": a_ipc, "editor": null }),
    )
    .await
    .unwrap();
    let sets = invoke(&peer, "plugin_decoration_sets", json!({})).await.unwrap();
    let items = &sets["decorations"][0]["items"];
    assert_eq!(
        items[0]["font"],
        json!({ "family": "editor", "sizePercent": 150, "weight": "bold", "style": "italic" }),
        "{sets}"
    );
    assert_eq!(items[1]["font"], json!({ "weight": "semibold" }), "{sets}");
    assert!(items[2].get("font").is_none(), "an empty override is dropped: {sets}");
    let mut forwarded = false;
    for _ in 0..250 {
        if client.plugin_events.lock().iter().any(|m| {
            matches!(
                &m.event,
                PluginEvent::DecorationsChanged { plugin_id, sets }
                    if plugin_id == "decorations"
                        && sets
                            .first()
                            .and_then(|s| s.items.first())
                            .and_then(|d| d.font.as_ref())
                            .is_some_and(|f| f.size_percent == Some(150))
            )
        }) {
            forwarded = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(forwarded, "remote DecorationsChanged with typography reaches the desktop");

    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "decorations", "commandId": "label-fonts", "arg": a_ipc, "editor": null }),
    )
    .await
    .unwrap();
    let sets = invoke(&peer, "plugin_decoration_sets", json!({})).await.unwrap();
    let labels = &sets["decorations"][0]["items"];
    assert_eq!(labels[0]["label"], "a", "{sets}");
    assert_eq!(
        labels[0]["font"],
        json!({ "family": "ui", "sizePercent": 80, "weight": "medium", "style": "normal" }),
        "{sets}"
    );
    assert_eq!(labels[0]["colors"], json!({ "foreground": "#101010", "background": "#fafafa" }), "{sets}");
    assert_eq!(labels[1]["font"], json!({ "style": "italic" }), "{sets}");

    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "decorations", "commandId": "clear", "arg": null, "editor": null }),
    )
    .await
    .unwrap();
    let sets = invoke(&peer, "plugin_decoration_sets", json!({})).await.unwrap();
    assert!(sets["decorations"].as_array().is_none_or(|s| s.is_empty()), "{sets}");
    plugins.host().shutdown();
}

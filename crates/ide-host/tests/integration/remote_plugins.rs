//! Code plugins of a remote project run on the
//! server. The desktop's plugin host syncs its live
//! code plugins over the remote protocol; Checkstyle then checks the file on
//! the server's disk when it is saved, and secrets come from the desktop.

use crate::common;

use ide_core::IdeEvent;
use ide_host::plugins::remote_host::{
    EVENT_NOTIFICATION, PackageSyncReport, PluginEventMessage, RemotePlugins, SECRET_REQUEST, SYNC_PACKAGES,
    SecretRequest,
};
use ide_host::plugins::{Consent, PluginEvent, PluginHost, PluginStatus, WorkbenchEvent};
use ide_host::rpc::{self, Dispatcher, EventMessage, Invoke};
use ide_host::{Host, HostConfig};
use ide_jsonrpc::{Handler, Peer};
use ide_plugin::Limits;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

#[derive(Default)]
struct Client {
    events: Mutex<Vec<EventMessage>>,
    plugin_events: Mutex<Vec<PluginEventMessage>>,
    secret_requests: Mutex<Vec<SecretRequest>>,
    desktop: Option<Arc<PluginHost>>,
}

impl Handler for Client {
    fn on_notification(&self, method: &str, params: Value) {
        match method {
            "event" => self.events.lock().push(serde_json::from_value(params).unwrap()),
            EVENT_NOTIFICATION => self.plugin_events.lock().push(serde_json::from_value(params).unwrap()),
            _ => {}
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        if method == SECRET_REQUEST {
            let r: SecretRequest = serde_json::from_value(params).unwrap();
            let value = (r.name == "api-key").then(|| "sk-desktop".to_owned());
            self.secret_requests.lock().push(r);
            return Ok(serde_json::to_value(value).unwrap());
        }
        if let Some(desktop) = &self.desktop {
            use ide_host::plugins::remote_host::{AUTH_REQUEST, SECRET_WRITE};
            if method == AUTH_REQUEST {
                return Ok(serde_json::to_value(desktop.remote_auth(
                    None,
                    "main",
                    serde_json::from_value(params).unwrap(),
                ))
                .unwrap());
            }
            if method == SECRET_WRITE {
                return Ok(serde_json::to_value(
                    desktop.remote_secret_write(None, serde_json::from_value(params).unwrap()),
                )
                .unwrap());
            }
        }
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

/// A test fixture plugin (`crates/ide-plugin/tests/fixtures/<name>`).
fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures").join(name)
}

/// A `checkstyle` that reports a tab on line 2 of the file it is given.
fn fake_checkstyle(bin: &Path) {
    std::fs::create_dir_all(bin).unwrap();
    std::fs::write(
        bin.join("checkstyle"),
        "#!/bin/sh\nfor a; do file=\"$a\"; done\ngrep -q '\t' \"$file\" || { echo '<checkstyle/>'; exit 0; }\n\
         echo '<?xml version=\"1.0\"?><checkstyle><file name=\"'\"$file\"'\">'\n\
         echo '<error line=\"2\" column=\"1\" severity=\"warning\" message=\"Line contains a tab character.\" source=\"com.puppycrawl.tools.checkstyle.checks.whitespace.FileTabCharacterCheck\"/>'\n\
         echo '</file></checkstyle>'\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(bin.join("checkstyle"), std::fs::Permissions::from_mode(0o755)).unwrap();
}

async fn until(what: &str, secs: u64, mut done: impl FnMut() -> bool) {
    for _ in 0..secs * 50 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn start_server(home: &Path, project: &Path, client: Arc<Client>) -> Peer {
    let peer = Peer::spawn(
        env!("CARGO_BIN_EXE_openidea-server"),
        &["--stdio".into()],
        home,
        &[
            ("OPENIDEA_SERVER_HOME".into(), home.join("server").to_string_lossy().into_owned()),
            ("OPENIDEA_SKIP_SHELL_ENV".into(), "1".into()),
            ("PATH".into(), format!("{}/bin:/usr/bin:/bin", home.display())),
        ],
        client,
        Box::new(|line| eprintln!("{line}")),
    )
    .unwrap();
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    peer
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_approval_pins_the_servers_executable_only() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let project = home.join("project");
    std::fs::create_dir(&project).unwrap();
    let bin = home.join("desktop/bin");
    fake_checkstyle(&bin);
    let desktop =
        PluginHost::new(home.join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    let path = bin.clone().into_os_string();
    desktop.set_program_path(Arc::new(move || Some(path.clone())));
    desktop.install_from_dir(&fixture("checkstyle"), &Consent::all()).unwrap();
    let client = Arc::new(Client::default());
    let peer = start_server(&home, &project, client.clone()).await;
    let report = sync(&peer, &desktop, &["test.checkstyle"]).await;
    assert_eq!(report.installed, ["test.checkstyle"], "{report:?}");

    // Only the desktop had the tool at consent. Approving a late install must
    // display and pin the server's file, without changing the desktop's pin.
    let server_bin = home.join("bin");
    fake_checkstyle(&server_bin);
    let tool = server_bin.join("checkstyle").canonicalize().unwrap();
    let source = project.join("Empty.java");
    std::fs::write(&source, "class Empty {}").unwrap();
    let args = json!({
        "pluginId": "test.checkstyle", "commandId": "check", "arg": null,
        "editor": { "path": source, "language": "java", "selections": [] }
    });
    let run = invoke(&peer, "plugin_run_command", args.clone());
    let approve = async {
        let prompt = || {
            client.plugin_events.lock().iter().find_map(|m| match &m.event {
                PluginEvent::PromptRequested {
                    prompt_id,
                    prompt: ide_plugin::Prompt::ProgramPermission { path },
                    ..
                } if m.window.as_deref() == Some("main") => Some((prompt_id.clone(), path.clone())),
                _ => None,
            })
        };
        until("server program approval", 15, || prompt().is_some()).await;
        let (id, path) = prompt().unwrap();
        assert_eq!(Path::new(&path), tool);
        let answer = json!({ "promptId": id, "answer": ["allow"] });
        assert_eq!(invoke(&peer, "plugin_answer_prompt", answer).await.unwrap(), json!(true));
    };
    let (result, ()) = tokio::join!(run, approve);
    assert_eq!(result.unwrap(), json!("0 problems"));
    let again = tokio::time::timeout(Duration::from_secs(10), invoke(&peer, "plugin_run_command", args.clone()))
        .await
        .expect("the approved command runs without another prompt");
    assert_eq!(again.unwrap(), json!("0 problems"));

    // A replacement during a command needs a new decision on the desktop.
    std::fs::write(&tool, "#!/bin/sh\n# updated\necho '<checkstyle/>'\n").unwrap();
    let run = invoke(&peer, "plugin_run_command", args.clone());
    let review = async {
        let prompt = || {
            client.plugin_events.lock().iter().find_map(|m| {
                let PluginEvent::PromptRequested {
                    prompt_id,
                    prompt: ide_plugin::Prompt::ProgramChanged { change },
                    ..
                } = &m.event
                else {
                    return None;
                };
                assert_eq!(m.window.as_deref(), Some("main"));
                assert_eq!(Path::new(&change.path), tool);
                assert_eq!(change.capability, "process:checkstyle");
                Some(prompt_id.clone())
            })
        };
        until("server replacement approval", 10, || prompt().is_some()).await;
        // Files that change in the project meanwhile don't end the command. Changes are handled
        // one batch at a time, so the first one is done once the second is reported.
        for name in ["First.java", "Second.java"] {
            let file = project.join(name);
            std::fs::write(&file, "class Other {}").unwrap();
            until("the file change", 10, || {
                client.events.lock().iter().any(|m| {
                    let IdeEvent::FsChanged { created, modified, .. } = &m.event else { return false };
                    created.iter().chain(modified).any(|path| Path::new(&path.0) == file)
                })
            })
            .await;
        }
        let answer = json!({ "promptId": prompt().unwrap(), "answer": ["allow"] });
        assert_eq!(invoke(&peer, "plugin_answer_prompt", answer).await.unwrap(), json!(true));
    };
    let (result, ()) = tokio::join!(run, review);
    assert_eq!(result.unwrap(), json!("0 problems"));
    let again = tokio::time::timeout(Duration::from_secs(10), invoke(&peer, "plugin_run_command", args)).await.unwrap();
    assert_eq!(again.unwrap(), json!("0 problems"));

    // Settings inspects and renews the server's pin, never the desktop's.
    std::fs::write(&tool, "#!/bin/sh\necho '<checkstyle/>'\n").unwrap();
    let selection = json!({ "pluginId": "test.checkstyle", "program": "checkstyle", "scope": "global" });
    let changed = invoke(&peer, "plugin_program", selection.clone()).await.unwrap();
    assert_eq!(changed["kind"], "changed");
    assert_eq!(changed["path"], json!(tool));
    let mut approval = selection.clone();
    approval["revision"] = changed["revision"].clone();
    invoke(&peer, "plugin_reapprove_program", approval).await.unwrap();
    let ready = invoke(&peer, "plugin_program", selection).await.unwrap();
    assert_eq!(ready, json!({ "kind": "ready", "path": tool }));
    assert_eq!(
        desktop.program_for("test.checkstyle", "checkstyle").unwrap(),
        bin.join("checkstyle").canonicalize().unwrap()
    );
    peer.kill();
    peer.exited().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_line_marker_refresh_reaches_the_editor_without_an_edit() {
    let tmp = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(tmp.path()).unwrap();
    let project = home.join("project");
    std::fs::create_dir(&project).unwrap();
    let path = project.join("markers.txt");
    std::fs::write(&path, "target").unwrap();
    let desktop = PluginHost::new(home.join("desktop"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    desktop.install_from_dir(&fixture("timers"), &Consent::default()).unwrap();

    let client = Arc::new(Client::default());
    let peer = start_server(&home, &project, client.clone()).await;
    let report = sync(&peer, &desktop, &["timers"]).await;
    assert_eq!(report.installed, ["timers"], "{report:?}");
    let opened = invoke(&peer, "doc_open", json!({ "path": path })).await.unwrap();
    let args = json!({ "doc": opened["id"] });
    let first = invoke(&peer, "plugin_line_markers", args.clone()).await.unwrap();
    assert_eq!(first["markers"], json!([]));

    invoke(
        &peer,
        "plugin_run_command",
        json!({
            "pluginId": "timers", "commandId": "schedule", "arg": "markers:markers.txt 300", "editor": null
        }),
    )
    .await
    .unwrap();
    until("line marker refresh", 5, || {
        client.plugin_events.lock().iter().any(|m| {
            let PluginEvent::LineMarkersChanged { plugin_id, root, path: Some(file), languages } = &m.event else {
                return false;
            };
            m.window.is_none()
                && plugin_id == "timers"
                && root == &project
                && file == &path
                && languages == &["plaintext"]
        })
    })
    .await;
    let second = invoke(&peer, "plugin_line_markers", args).await.unwrap();
    assert_eq!(second["markers"][0]["tooltip"], "Index ready", "{second}");
    peer.kill();
    peer.exited().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_remote_host_samples_run_metrics() {
    use ide_core::RunId;
    use ide_core::process::{Ownership, OwnershipState};
    use ide_plugin::{Invocation, RunMetricsEvent};

    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("server");
    let host = Arc::new(Host::new(common::host_config(&base)));
    let peer_slot = Arc::new(OnceLock::<Peer>::new());
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot).unwrap();
    let plugins = plugins.host();
    plugins.install_from_dir(&fixture("run-metrics"), &Consent::all()).unwrap();
    let command = |id| {
        let inv = Invocation { client: Some("main".into()), ..Default::default() };
        tokio::task::block_in_place(|| plugins.run_command("test.run-metrics", id, None, inv)).unwrap()
    };
    command("subscribe");
    plugins.track_run_metrics("main", RunId(7), || OwnershipState::Live(Ownership::Root { root: std::process::id() }));
    until("a remote run metrics sample", 5, || {
        let json = command("drain").unwrap();
        let events: Vec<RunMetricsEvent> = serde_json::from_str(&json).unwrap();
        events.iter().any(|event| matches!(event, RunMetricsEvent::Sample { id, .. } if id == "run-7"))
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_projects_run_the_desktops_code_plugins_on_the_server() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    fake_checkstyle(&bin);
    let path_var = {
        let bin = bin.clone();
        Arc::new(move || Some(bin.clone().into_os_string()))
    };

    // The desktop: Checkstyle and AI Completion installed and granted.
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    desktop.set_program_path(path_var.clone());
    for name in ["checkstyle", "ai-completion"] {
        let info = desktop.install_from_dir(&fixture(name), &Consent::all()).unwrap();
        assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    }

    // The server, with the project on "its" disk.
    // Canonical, as the UI reports paths (macOS: /var → /private/var).
    let project = tmp.path().join("remote/demo");
    std::fs::create_dir_all(project.join("src")).unwrap();
    let project = std::fs::canonicalize(project).unwrap();
    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.to_owned()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    plugins.host().set_program_path(path_var);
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

    // Digests first; then the files of what the server lacks; then nothing to do.
    let first = sync(&peer, &desktop, &[]).await;
    assert_eq!(first.missing, ["test.ai-completion", "test.checkstyle"], "{first:?}");
    let second = sync(&peer, &desktop, &["test.ai-completion", "test.checkstyle"]).await;
    assert_eq!(second.installed.len(), 2, "{second:?}");
    assert!(second.failed.is_empty(), "{second:?}");
    assert_eq!(sync(&peer, &desktop, &[]).await, PackageSyncReport::default());
    let remote = plugins.host().info_of("test.checkstyle").unwrap();
    assert_eq!(remote.status, PluginStatus::Inactive, "{:?}", remote.error);
    assert!(remote.capabilities.iter().any(|c| c.id == "process:checkstyle" && c.granted));

    // The remote window's UI routes the run-time commands to the server.
    let kinds = invoke(&peer, "plugin_event_kinds", json!({})).await.unwrap();
    assert!(kinds.as_array().unwrap().contains(&json!("file-saved")), "{kinds}");

    invoke(&peer, "plugin_set_ui_locale", json!({ "tag": "fr" })).await.unwrap();
    assert_eq!(plugins.host().ui_locale(), "fr");
    invoke(&peer, "plugin_set_ui_appearance", json!({ "appearance": "dark" })).await.unwrap();
    assert_eq!(plugins.host().ui_appearance(), ide_plugin::Appearance::Dark);

    // Saving a file that exists only on the server: Checkstyle reads that file.
    let java = project.join("src/A.java");
    std::fs::write(&java, "class A {\n\tint x;\n}\n").unwrap();
    let saved = WorkbenchEvent::FileSaved(java.to_string_lossy().into_owned());
    invoke(&peer, "plugin_post_events", json!({ "events": [saved] })).await.unwrap();
    let published = || {
        client.events.lock().iter().find_map(|m| match &m.event {
            IdeEvent::Diagnostics { path, source, items } if source == "plugin:test.checkstyle" => {
                Some((path.0.clone(), items.clone()))
            }
            _ => None,
        })
    };
    until("remote checkstyle diagnostics", 20, || published().is_some()).await;
    let (path, items) = published().unwrap();
    assert_eq!(path, java);
    assert_eq!((items.len(), items[0].range.start.line), (1, 1));

    // Secrets stay on the desktop: the server asks for them when used.
    let secrets = plugins.host().secrets("test.ai-completion").unwrap();
    assert_eq!(secrets, [("api-key".to_owned(), true)]);
    assert_eq!(client.secret_requests.lock()[0].plugin, "test.ai-completion");

    // A command of a remote plugin, with this window as its client.
    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "test.ai-completion", "commandId": "toggle", "arg": null, "editor": null }),
    )
    .await
    .unwrap();
    until("the command's notification", 5, || {
        client
            .plugin_events
            .lock()
            .iter()
            .any(|m| m.window.as_deref() == Some("main") && matches!(m.event, PluginEvent::Notification { .. }))
    })
    .await;

    // Disabled on the desktop: retained but stopped on the server.
    desktop.set_enabled("test.checkstyle", false).unwrap();
    let removed = sync(&peer, &desktop, &[]).await;
    assert!(removed.removed.is_empty());
    assert_eq!(plugins.host().info_of("test.checkstyle").unwrap().status, PluginStatus::Disabled);
    plugins.host().shutdown();
}

/// CSV Editor and a tool window with a terminal (the `jobs` fixture) in a
/// remote project. The table edits the document on the server; the jobs are
/// the server's `jobs` program's, and the terminal opens in the remote window.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_projects_get_plugin_views_and_custom_editors() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("jobs"), "#!/bin/sh\n[ \"$1\" = list ] && echo remote-job\n").unwrap();
    std::fs::set_permissions(bin.join("jobs"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path_var = {
        let bin = bin.clone();
        Arc::new(move || Some(bin.clone().into_os_string()))
    };
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    desktop.set_program_path(path_var.clone());
    for dir in [fixture("csv-editor"), fixture("jobs"), fixture("settings-pages")] {
        let info = desktop.install_from_dir(&dir, &Consent::all()).unwrap();
        assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    }

    let project = tmp.path().join("remote/demo");
    std::fs::create_dir_all(&project).unwrap();
    let project = std::fs::canonicalize(project).unwrap();
    std::fs::write(project.join("people.csv"), "name,city\nAda,London\n").unwrap();
    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.to_owned()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    plugins.host().set_program_path(path_var);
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
    let report = sync(&peer, &desktop, &["test.csv-editor", "jobs", "settings-pages"]).await;
    assert_eq!(report.installed.len(), 3, "{report:?}");

    // CSV Editor: the document is the server's.
    let opened = invoke(&peer, "doc_open", json!({ "path": project.join("people.csv") })).await.unwrap();
    let doc = opened["id"].as_u64().expect("doc id");
    let args = |extra: Value| {
        let mut a = json!({ "pluginId": "test.csv-editor", "view": "table", "doc": doc });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };
    let view =
        invoke(&peer, "plugin_view_render", args(json!({ "viewport": { "firstRow": 0, "rows": 50 } }))).await.unwrap();
    assert_eq!(view["body"]["kind"], "table");
    assert_eq!(view["body"]["value"]["rows"], json!([["Ada", "London"]]));
    let cell = json!({ "event": { "kind": "cell", "row": 0, "column": 1, "value": "Oslo" } });
    invoke(&peer, "plugin_view_event", args(cell)).await.unwrap();
    let snap = invoke(&peer, "doc_snapshot", json!({ "doc": doc })).await.unwrap();
    assert_eq!(snap["text"], "name,city\nAda,Oslo\n");

    // Jobs: the server's program; the terminal opens in this window.
    let jobs = |event: Value| json!({ "pluginId": "jobs", "view": "jobs", "doc": null, "event": event });
    let view =
        invoke(&peer, "plugin_view_render", json!({ "pluginId": "jobs", "view": "jobs", "doc": null })).await.unwrap();
    assert_eq!(view["body"]["value"][0]["label"], "remote-job", "{view}");
    invoke(&peer, "plugin_view_event", jobs(json!({ "kind": "select", "key": "remote-job" }))).await.unwrap();
    invoke(&peer, "plugin_view_event", jobs(json!({ "kind": "button", "id": "follow" }))).await.unwrap();
    until("the job's terminal", 5, || {
        client.plugin_events.lock().iter().any(|m| {
            m.window.as_deref() == Some("main")
                && matches!(&m.event, PluginEvent::OpenTerminal { program, .. } if program.0.starts_with(bin.canonicalize().unwrap()))
        })
    })
    .await;

    invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "jobs", "commandId": "context", "arg": "mode=true", "editor": null }),
    )
    .await
    .unwrap();
    until("the context key's event", 5, || {
        client.plugin_events.lock().iter().any(|m| {
            m.window.as_deref() == Some("main")
                && matches!(&m.event, PluginEvent::ContextChanged { key, value, .. } if key == "mode" && value.as_deref() == Some("true"))
        })
    })
    .await;
    let keys = invoke(&peer, "plugin_context_keys", json!({})).await.unwrap();
    assert_eq!(keys, json!([{ "pluginId": "jobs", "key": "mode", "value": "true" }]), "{keys}");

    let selected = invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "jobs", "commandId": "selection", "arg": null, "editor": null, "paths": ["/srv/src/a.txt"] }),
    )
    .await
    .unwrap();
    assert_eq!(selected, "/srv/src/a.txt");
    for (scope, name) in [("global", "Global"), ("project", "Project")] {
        let values = json!({ "settings-pages": { "profiles": [{ "name": name, "provider": "local", "baseUrl": "http://localhost", "model": "test", "enabled": true, "temperature": 0.7, "limit": 100 }] } });
        invoke(&peer, "settings_set", json!({ "scope": scope, "key": "plugins", "value": values.to_string() }))
            .await
            .unwrap();
    }
    for (scope, name) in
        [(None, "Project"), (Some("global"), "Global"), (Some("project"), "Project"), (None, "Project")]
    {
        let mut args = json!({ "pluginId": "settings-pages", "commandId": "test", "arg": null, "editor": null });
        if let Some(scope) = scope {
            args["settingsScope"] = json!(scope);
        }
        let result = invoke(&peer, "plugin_run_command", args).await.unwrap();
        let result: Value = serde_json::from_str(result.as_str().unwrap()).unwrap();
        assert_eq!(result["profiles"][0]["name"], name);
        assert_eq!(result["hasProject"], true);
    }

    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn api14_remote_calls_keep_browser_listeners_and_secrets_on_the_desktop() {
    let _providers = common::editor_providers_guard();
    use ide_core::{Diagnostic, Pos, Range, Severity};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let tmp = tempfile::tempdir().unwrap();
    let desktop = Arc::new(
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap(),
    );
    desktop.install_from_dir(&fixture("api14"), &Consent::all()).unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let project = project.canonicalize().unwrap();
    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.into()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    let server = tokio::spawn(rpc::serve(host.clone(), dispatcher, peer_slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let client = Arc::new(Client { desktop: Some(desktop.clone()), ..Client::default() });
    let peer = Peer::connect(cr, cw, client.clone());
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    sync(&peer, &desktop, &[]).await;
    let report = sync(&peer, &desktop, &["api14"]).await;
    assert!(report.failed.is_empty(), "{report:?}");
    let run = |command: &str, arg: Option<&str>| json!({ "pluginId": "api14", "commandId": command, "arg": arg, "editor": null });
    let remote_file = project.join("remote.txt");
    std::fs::write(&remote_file, "remote text").unwrap();
    invoke(&peer, "mcp_set_open_editors", json!({"paths": [remote_file]})).await.unwrap();
    invoke(&peer, "mcp_set_focused_editor", json!({"editor": {"path": remote_file, "selection": {"start": {"line": 0, "col": 0}, "end": {"line": 0, "col": 0}}, "selectedText": ""}, "focused": true})).await.unwrap();
    let editors = invoke(&peer, "plugin_run_command", run("open-editors", None)).await.unwrap();
    assert!(editors.as_str().unwrap().contains("remote.txt"));
    assert!(editors.as_str().unwrap().contains("active: true"));
    let problems = invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap();
    assert_eq!(problems.as_str(), Some("[]"));
    let other_file = project.join("other.txt");
    std::fs::write(&other_file, "other text").unwrap();
    let outside_file = tmp.path().join("outside.txt");
    std::fs::write(&outside_file, "outside").unwrap();
    let problem = |path: &Path, message: &str| {
        json!({"path": path, "items": [{
            "range": {"start": {"line": 0, "col": 1}, "end": {"line": 0, "col": 3}},
            "severity": "warning", "message": message, "source": "remote-check", "code": null
        }]})
    };
    let publish = |path: &Path, source: &str, message: Option<&str>| {
        let items = message
            .map(|message| Diagnostic {
                range: Range::new(Pos::new(0, 1), Pos::new(0, 3)),
                severity: Severity::Warning,
                message: message.into(),
                source: Some(source.into()),
                code: None,
                unnecessary: false,
                deprecated: false,
                server: None,
            })
            .into_iter()
            .collect();
        host.project("main").unwrap().sink.emit(IdeEvent::Diagnostics {
            path: path.to_path_buf().into(),
            source: source.into(),
            items,
        });
    };
    let files = json!([
        problem(&remote_file, "remote warning"),
        problem(&other_file, "other warning"),
        problem(&outside_file, "outside warning")
    ]);
    invoke(&peer, "mcp_report_problems", json!({"reset": true, "files": files})).await.unwrap();
    // UI reports are not the source of the plugin's host-owned snapshot.
    assert_eq!(invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap(), json!("[]"));
    publish(&remote_file, "remote-check", Some("remote warning"));
    publish(&other_file, "remote-check", Some("other warning"));
    publish(&outside_file, "remote-check", Some("outside warning"));

    let problems = invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap();
    let problems = problems.as_str().unwrap();
    assert!(problems.contains("remote warning"), "{problems}");
    assert!(problems.contains("other warning"), "{problems}");
    assert!(problems.contains("outside warning"), "{problems}");
    for path in ["remote.txt", remote_file.to_str().unwrap()] {
        let problems = invoke(&peer, "plugin_run_command", run("problems", Some(path))).await.unwrap();
        let problems = problems.as_str().unwrap();
        assert!(problems.contains("remote warning"), "{problems}");
        assert!(!problems.contains("other warning"), "{problems}");
        assert!(!problems.contains("outside warning"), "{problems}");
        assert!(problems.contains(remote_file.to_str().unwrap()), "{problems}");
    }
    assert_eq!(invoke(&peer, "plugin_run_command", run("problems", Some("missing.txt"))).await.unwrap(), json!("[]"));
    publish(&remote_file, "second-check", Some("second warning"));
    invoke(&peer, "mcp_report_problems", json!({"reset": true, "files": []})).await.unwrap();
    let problems = invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap();
    assert!(problems.as_str().unwrap().contains("remote warning"));
    assert!(problems.as_str().unwrap().contains("second warning"));
    publish(&remote_file, "remote-check", None);
    let problems = invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap();
    assert!(!problems.as_str().unwrap().contains("remote warning"));
    assert!(problems.as_str().unwrap().contains("second warning"));
    assert!(problems.as_str().unwrap().contains("other warning"));
    publish(&remote_file, "second-check", Some("replacement warning"));
    let problems = invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap();
    assert!(problems.as_str().unwrap().contains("replacement warning"));
    assert!(!problems.as_str().unwrap().contains("second warning"));
    assert!(problems.as_str().unwrap().contains("other warning"));
    publish(&remote_file, "second-check", None);
    publish(&other_file, "remote-check", None);
    publish(&outside_file, "remote-check", None);
    assert_eq!(invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap(), json!("[]"));
    invoke(&peer, "plugin_run_command", run("open-editor", Some("remote.txt"))).await.unwrap();
    invoke(&peer, "plugin_run_command", run("decorations", remote_file.to_str())).await.unwrap();
    let sets = invoke(&peer, "plugin_decoration_sets", json!({})).await.unwrap();
    assert_eq!(sets["api14"][0]["root"], project.to_str().unwrap());
    until("forwarded editor and decoration events", 5, || {
        let events = client.plugin_events.lock();
        events.iter().any(|m| m.window.as_deref() == Some("main") && matches!(m.event, PluginEvent::EditorOpen { .. }))
            && events.iter().any(|m| matches!(m.event, PluginEvent::DecorationsChanged { .. }))
    })
    .await;
    invoke(&peer, "plugin_run_command", run("secret", Some("remote-token"))).await.unwrap();
    assert_eq!(desktop.declared_secret(None, "api14", "token").as_deref(), Some("remote-token"));
    invoke(&peer, "plugin_run_command", run("delete-secret", None)).await.unwrap();
    assert_eq!(desktop.declared_secret(None, "api14", "token"), None);
    invoke(&peer, "plugin_run_command", run("window-status", Some("remote"))).await.unwrap();
    let status = invoke(&peer, "plugin_status_items", json!({})).await.unwrap();
    assert!(status.as_array().unwrap().iter().any(|s| s["window"] == true && s["item"]["text"] == "remote"));
    let oauth_peer = peer.clone();
    let oauth = tokio::spawn(async move {
        invoke(
            &oauth_peer,
            "plugin_run_command",
            json!({ "pluginId": "api14", "commandId": "oauth", "arg": null, "editor": null }),
        )
        .await
    });
    until("remote OAuth URI", 5, || {
        client
            .plugin_events
            .lock()
            .iter()
            .any(|m| matches!(&m.event, PluginEvent::OutputChanged { channel, .. } if channel == "oauth"))
    })
    .await;
    let uri = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|m| match &m.event {
            PluginEvent::OutputChanged { channel, text: Some(text), .. } if channel == "oauth" => Some(text.clone()),
            _ => None,
        })
        .unwrap();
    let authority = uri.strip_prefix("http://").unwrap().split('/').next().unwrap();
    let mut stream = tokio::net::TcpStream::connect(authority).await.unwrap();
    stream.write_all(b"GET /oauth/callback?code=desktop%2Bcode HTTP/1.1\r\nHost: localhost\r\n\r\n").await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    assert!(response.contains("You can close this tab"));
    assert_eq!(oauth.await.unwrap().unwrap(), json!("code=desktop%2Bcode"));
    publish(&remote_file, "remote-check", Some("remote warning"));
    invoke(&peer, "close_project", json!({})).await.unwrap();
    invoke(&peer, "open_project", json!({"path": project})).await.unwrap();
    assert_eq!(invoke(&peer, "plugin_run_command", run("problems", None)).await.unwrap(), json!("[]"));
    publish(&remote_file, "remote-check", Some("remote warning"));
    peer.kill();
    tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    let plugin_host = plugins.host().clone();
    let result = tokio::task::spawn_blocking(move || {
        plugin_host
            .run_command(
                "api14",
                "problems",
                None,
                ide_plugin::Invocation {
                    client: Some("main".into()),
                    workspace_root: Some(project),
                    ..Default::default()
                },
            )
            .unwrap()
    })
    .await
    .unwrap();
    // Disconnect clears desktop reports, not the still-live host project snapshot.
    let problems = result.as_deref().unwrap();
    assert!(problems.contains("remote warning"), "{problems}");
    assert!(problems.contains("remote-check"), "{problems}");
    assert!(problems.contains(remote_file.to_str().unwrap()), "{problems}");
    plugins.host().shutdown();
    desktop.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn api14_stage3_remote_terminal_pins_and_exit_events_stay_on_the_execution_host() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let executable = bin.join("execution-tool");
    std::fs::write(&executable, "#!/bin/sh\nif [ \"$1\" = wrapped ]; then printf '<%s>\\n' \"$@\" > \"$PWD/wrapped.txt\"; exit; fi\nif [ \"$1\" = composer ]; then printf '<%s>\\n' \"$@\" > \"$PWD/composer.txt\"; exit; fi\nread line\nprintf '%s\\n' \"$line\"\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path_var = {
        let bin = bin.clone();
        Arc::new(move || Some(bin.clone().into_os_string()))
    };
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    desktop.set_program_path(path_var.clone());
    desktop.install_from_dir(&fixture("execution"), &Consent::all()).unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let project = project.canonicalize().unwrap();
    std::fs::write(project.join("execution.marker"), "").unwrap();
    let base = tmp.path().join("server");
    let peer_slot = Arc::new(OnceLock::new());
    let sink_peer = peer_slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.into()))),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, peer_slot.clone()).unwrap();
    plugins.host().set_program_path(path_var);
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host, dispatcher, peer_slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let client = Arc::new(Client::default());
    let peer = Peer::connect(cr, cw, client.clone());
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    sync(&peer, &desktop, &[]).await;
    assert!(sync(&peer, &desktop, &["execution"]).await.failed.is_empty());
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":"execution", "commandId":"target", "arg":null, "editor":null}),
    )
    .await
    .unwrap();
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":"execution", "commandId":"target-overrides", "arg":"empty", "editor":null}),
    )
    .await
    .unwrap();
    let targets = invoke(&peer, "plugin_run_targets", json!({})).await.unwrap();
    assert_eq!(targets.as_array().unwrap().len(), 1);
    assert_eq!(targets[0]["pluginId"], "execution");
    assert_eq!(targets[0]["target"]["commands"][0]["workdirArgs"], json!([]));
    assert!(desktop.run_targets(&project).is_empty());
    let id = targets[0]["id"].as_str().unwrap();
    let settings = invoke(&peer, "plugin_answer_run_target", json!({"id":id, "useTarget":false})).await.unwrap();
    assert_eq!(settings["run"]["defaultTarget"], "");
    let config = json!({"id":"wrapped-php", "name":"Wrapped PHP", "kind":"php", "command":"php", "args":["x.php", "literal ; $(touch bad)"], "env":{}, "detected":false, "isTest":false, "target":id});
    invoke(&peer, "run_start", json!({"config":config, "onOutput":{"$channel":38}})).await.unwrap();
    let wrapped = "<wrapped>\n<--cwd=/container>\n<php>\n<x.php>\n<literal ; $(touch bad)>\n";
    until("remote wrapped run", 5, || std::fs::read_to_string(project.join("wrapped.txt")).is_ok_and(|s| s == wrapped))
        .await;
    assert!(!project.join("bad").exists());
    let composer = json!({"id":"composer", "name":"Composer", "kind":"shell", "command":"composer", "args":["install"], "env":{}, "detected":false, "isTest":false, "target":id});
    invoke(&peer, "run_start", json!({"config":composer, "onOutput":{"$channel":39}})).await.unwrap();
    until("remote composer override", 5, || {
        std::fs::read_to_string(project.join("composer.txt")).is_ok_and(|s| s == "<composer>\n<install>\n")
    })
    .await;
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":"execution", "commandId":"untarget", "arg":null, "editor":null}),
    )
    .await
    .unwrap();
    assert_eq!(invoke(&peer, "plugin_run_targets", json!({})).await.unwrap(), json!([]));
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":"execution", "commandId":"target", "arg":"refuse", "editor":null}),
    )
    .await
    .unwrap();
    let targets = invoke(&peer, "plugin_run_targets", json!({})).await.unwrap();
    let refused = targets[0]["id"].as_str().unwrap();
    std::fs::remove_file(project.join("wrapped.txt")).unwrap();
    let config = json!({"id":"refused", "name":"Refused", "kind":"shell", "command":"php", "args":[], "env":{}, "detected":false, "isTest":false, "target":refused});
    let error = invoke(&peer, "run_start", json!({"config":config, "onOutput":{"$channel":40}})).await.unwrap_err();
    assert!(error.to_string().contains("Project runtime is stopped"), "{error}");
    assert!(!project.join("wrapped.txt").exists());
    assert!(desktop.run_targets(&project).is_empty());
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":"execution", "commandId":"untarget", "arg":"refuse", "editor":null}),
    )
    .await
    .unwrap();
    client.plugin_events.lock().clear();
    client.events.lock().clear();
    let runner = peer.clone();
    let run = tokio::spawn(async move {
        invoke(
            &runner,
            "plugin_run_command",
            json!({"pluginId": "execution", "commandId": "terminal", "arg": null, "editor": null}),
        )
        .await
        .unwrap()
    });
    until("terminal request", 5, || {
        client.plugin_events.lock().iter().any(|m| matches!(m.event, PluginEvent::WindowRequest { .. }))
    })
    .await;
    let (request_id, operation) = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|m| match &m.event {
            PluginEvent::WindowRequest {
                request_id,
                request: ide_host::plugins::WindowRequest::Terminal { operation, .. },
                ..
            } => {
                assert_eq!(m.window.as_deref(), Some("main"));
                Some((request_id.clone(), operation.clone()))
            }
            _ => None,
        })
        .unwrap();
    let terminal = invoke(
        &peer,
        "plugin_terminal_session_spawn",
        json!({"operation": operation, "cols": 80, "rows": 24, "onOutput": {"$channel": 35}}),
    )
    .await
    .unwrap();
    assert!(terminal["id"].as_u64().is_some());
    assert!(
        invoke(
            &peer,
            "plugin_terminal_session_spawn",
            json!({"operation": operation, "cols": 80, "rows": 24, "onOutput": {"$channel": 36}})
        )
        .await
        .is_err()
    );
    invoke(
        &peer,
        "plugin_answer_command",
        json!({"requestId": request_id, "answer": {"kind": "value", "value": null}}),
    )
    .await
    .unwrap();
    assert_eq!(run.await.unwrap(), operation);
    let attached = invoke(
        &peer,
        "term_attach",
        json!({"id": terminal["id"], "cols": 80, "rows": 24, "onOutput": {"$channel": 41}}),
    )
    .await
    .unwrap();
    assert_eq!(attached["session"]["id"], terminal["id"]);
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId": "execution", "commandId": "write", "arg": "finished\n", "editor": null}),
    )
    .await
    .unwrap();
    until("PTY exit", 5, || client.events.lock().iter().any(|m| matches!(m.event, IdeEvent::TerminalExited { .. })))
        .await;
    let received = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let received = invoke(
                &peer,
                "plugin_run_command",
                json!({"pluginId": "execution", "commandId": "events", "arg": null, "editor": null}),
            )
            .await
            .unwrap();
            if let Some(events) = received.as_str() {
                break serde_json::from_str::<Value>(events).unwrap();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("plugin terminal completion after reattach");
    assert_eq!(received.as_array().unwrap().len(), 1);
    assert_eq!(received[0]["kind"], "terminal-exited");
    let data: Value = serde_json::from_str(received[0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(data["id"], operation);
    assert_eq!(data["status"], 0);
    assert_eq!(data["closed"], false);

    client.plugin_events.lock().clear();
    client.events.lock().clear();
    let runner = peer.clone();
    let run = tokio::spawn(async move {
        invoke(
            &runner,
            "plugin_run_command",
            json!({"pluginId": "execution", "commandId": "run", "arg": null, "editor": null}),
        )
        .await
        .unwrap()
    });
    until("run request", 5, || {
        client.plugin_events.lock().iter().any(|m| {
            matches!(&m.event, PluginEvent::WindowRequest { request: ide_host::plugins::WindowRequest::Run { .. }, .. })
        })
    })
    .await;
    let (request_id, operation, config) = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|m| match &m.event {
            PluginEvent::WindowRequest {
                request_id,
                request: ide_host::plugins::WindowRequest::Run { operation, config, .. },
                ..
            } => Some((request_id.clone(), operation.clone(), config.clone())),
            _ => None,
        })
        .unwrap();
    let info = invoke(&peer, "run_start", json!({"config": config, "onOutput": {"$channel": 37}})).await.unwrap();
    invoke(
        &peer,
        "plugin_answer_command",
        json!({"requestId": request_id, "answer": {"kind": "value", "value": null}}),
    )
    .await
    .unwrap();
    assert_eq!(run.await.unwrap(), operation);
    invoke(&peer, "run_stdin", json!({"id": info["id"], "data": "finished\n"})).await.unwrap();
    until("run exit", 5, || client.events.lock().iter().any(|m| matches!(&m.event, IdeEvent::RunExited { .. }))).await;
    plugins.host().flush_events_at(std::time::Instant::now() + Duration::from_secs(3));
    plugins.host().wait_events(Duration::from_secs(5));
    let received = invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId": "execution", "commandId": "events", "arg": null, "editor": null}),
    )
    .await
    .unwrap();
    let received: Value = serde_json::from_str(received.as_str().unwrap()).unwrap();
    assert_eq!(received.as_array().unwrap().len(), 2);
    assert_eq!(received[1]["kind"], "run-exited");
    let data: Value = serde_json::from_str(received[1]["data"].as_str().unwrap()).unwrap();
    assert_eq!(data["id"], operation);
    assert_eq!(data["status"], 0);
    assert_eq!(data["killed"], false);
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn api14_database_sources_credentials_and_disable_lifetime_run_on_the_server() {
    let _providers = common::editor_providers_guard();
    ide_ssh::secrets::testing::use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let id = "test.data-tools";
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    desktop.install_from_dir(&fixture("data-tools"), &Consent::all()).unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let project = project.canonicalize().unwrap();
    std::fs::write(project.join("data.sqlite"), "").unwrap();
    let base = tmp.path().join("server");
    let slot = Arc::new(OnceLock::new());
    let sink = slot.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |w| rpc::event_sink(sink.clone(), Some(w.into()))),
        local_data_dir: base.join("local"),
        ..common::host_config(&base)
    }));
    let plugins = RemotePlugins::start(&base.join("data"), &host, slot.clone()).unwrap();
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host.clone(), dispatcher, slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let client = Arc::new(Client::default());
    let peer = Peer::connect(cr, cw, client.clone());
    let _: Value = peer.request("initialize", json!({"version":rpc::PROTOCOL_VERSION}), None).await.unwrap();
    invoke(&peer, "open_project", json!({"path":project})).await.unwrap();
    invoke(&peer, "project_trust_set", json!({"path":project,"trusted":true,"folder":false})).await.unwrap();
    assert!(sync(&peer, &desktop, &[id]).await.failed.is_empty());
    let source =
        json!({"id":"local","name":"Remote local","driver":"sqlite","database":"data.sqlite","options":[]}).to_string();
    invoke(&peer, "plugin_run_command", json!({"pluginId":id,"commandId":"upsert","arg":source,"editor":null}))
        .await
        .unwrap();
    invoke(
        &peer,
        "plugin_run_command",
        json!({"pluginId":id,"commandId":"credential","arg":"server-only-secret","editor":null}),
    )
    .await
    .unwrap();
    let sources = invoke(&peer, "db_sources", json!({})).await.unwrap();
    assert_eq!(sources[0]["pluginOwner"], id);
    let internal = sources[0]["id"].as_str().unwrap();
    let store = ide_db::secrets::SecretStore::new(base.join("data/db-passwords.json"), &project);
    assert_eq!(store.get(internal).as_deref(), Some("server-only-secret"));
    until("database source change", 5, || {
        client.events.lock().iter().any(|m| matches!(m.event, IdeEvent::DbSourcesChanged))
    })
    .await;
    desktop.set_enabled(id, false).unwrap();
    let report = sync(&peer, &desktop, &[]).await;
    assert!(report.removed.is_empty());
    assert!(!invoke(&peer, "db_sources", json!({})).await.unwrap().as_array().unwrap().is_empty());
    desktop.set_enabled(id, true).unwrap();
    assert!(sync(&peer, &desktop, &[]).await.failed.is_empty());
    let runner = peer.clone();
    let connection = tokio::spawn(async move {
        invoke(
            &runner,
            "plugin_run_command",
            json!({"pluginId":"test.data-tools","commandId":"connect","arg":null,"editor":null}),
        )
        .await
    });
    until("database connect request", 5, || {
        client.plugin_events.lock().iter().any(|m| {
            matches!(
                m.event,
                PluginEvent::WindowRequest { request: ide_host::plugins::WindowRequest::DatabaseConnect { .. }, .. }
            )
        })
    })
    .await;
    let request = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|m| match &m.event {
            PluginEvent::WindowRequest {
                request_id,
                request: ide_host::plugins::WindowRequest::DatabaseConnect { .. },
                ..
            } => Some(request_id.clone()),
            _ => None,
        })
        .unwrap();
    invoke(&peer, "db_connect", json!({"id":internal})).await.unwrap();
    invoke(&peer, "plugin_answer_command", json!({"requestId":request,"answer":{"kind":"value","value":null}}))
        .await
        .unwrap();
    connection.await.unwrap().unwrap();
    assert!(project.join("data.sqlite").exists());
    desktop.uninstall(id).unwrap();
    assert_eq!(sync(&peer, &desktop, &[]).await.removed, [id]);
    assert!(invoke(&peer, "db_sources", json!({})).await.unwrap().as_array().unwrap().is_empty());
    assert!(store.get(internal).is_none());
    plugins.host().shutdown();
}

async fn command_rpc_fixture() -> (tempfile::TempDir, Arc<RemotePlugins>, Peer, Arc<Client>) {
    let tmp = tempfile::tempdir().unwrap();
    let peer_slot = Arc::new(OnceLock::new());
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    let plugins = RemotePlugins::start(&tmp.path().join("data"), &host, peer_slot.clone()).unwrap();
    plugins.host().install_from_dir(&fixture("misbehave"), &Consent::all()).unwrap();
    plugins.host().install_from_dir(&fixture("jobs"), &Consent::all()).unwrap();
    let mut dispatcher = Dispatcher::standard();
    plugins.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host, dispatcher, peer_slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let client = Arc::new(Client::default());
    let peer = Peer::connect(cr, cw, client.clone());
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();

    let project = tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();

    (tmp, plugins, peer, client)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelled_command_requests_do_not_activate_the_remote_plugin() {
    let _providers = common::editor_providers_guard();
    let (_tmp, plugins, peer, _client) = command_rpc_fixture().await;
    invoke(&peer, "cancel_request", json!({ "id": 91 })).await.unwrap();
    let error = invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "misbehave", "commandId": "echo", "arg": "not delivered", "request": 91 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled, "{error:?}");
    assert_eq!(plugins.host().info_of("misbehave").unwrap().status, PluginStatus::Inactive);
    let reply = invoke(
        &peer,
        "plugin_run_command",
        json!({ "pluginId": "misbehave", "commandId": "echo", "arg": "next request", "request": 92 }),
    )
    .await
    .unwrap();
    assert_eq!(reply, "next request");
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_a_running_remote_command_releases_its_prompt_and_command_lane() {
    let _providers = common::editor_providers_guard();
    let (_tmp, plugins, peer, client) = command_rpc_fixture().await;
    let pending = tokio::spawn({
        let peer = peer.clone();
        async move {
            invoke(&peer, "plugin_run_command", json!({ "pluginId": "jobs", "commandId": "input", "request": 93 }))
                .await
        }
    });
    until("the command's input prompt", 5, || {
        client.plugin_events.lock().iter().any(|event| matches!(event.event, PluginEvent::PromptRequested { .. }))
    })
    .await;
    invoke(&peer, "cancel_request", json!({ "id": 93 })).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(1), pending).await;
    if result.is_err() {
        plugins.host().cancel("jobs");
    }
    let error = result.expect("request cancellation must stop the running command").unwrap().unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled, "{error:?}");
    assert_eq!(plugins.host().info_of("jobs").unwrap().stats.crashes, 0);
    assert_eq!(
        invoke(
            &peer,
            "plugin_run_command",
            json!({ "pluginId": "jobs", "commandId": "selection", "paths": ["/next/file"], "request": 94 }),
        )
        .await
        .unwrap(),
        "/next/file"
    );
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_one_request_does_not_interrupt_another_running_command() {
    let _providers = common::editor_providers_guard();
    let (_tmp, plugins, peer, client) = command_rpc_fixture().await;
    let active = tokio::spawn({
        let peer = peer.clone();
        async move {
            invoke(&peer, "plugin_run_command", json!({ "pluginId": "jobs", "commandId": "input", "request": 95 }))
                .await
        }
    });
    until("the active command's input prompt", 5, || {
        client.plugin_events.lock().iter().any(|event| matches!(event.event, PluginEvent::PromptRequested { .. }))
    })
    .await;
    let prompt = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|message| match &message.event {
            PluginEvent::PromptRequested { prompt_id, .. } => Some(prompt_id.clone()),
            _ => None,
        })
        .unwrap();
    let cancelled = tokio::spawn({
        let peer = peer.clone();
        async move {
            invoke(&peer, "plugin_run_command", json!({ "pluginId": "jobs", "commandId": "selection", "request": 96 }))
                .await
        }
    });
    invoke(&peer, "cancel_request", json!({ "id": 96 })).await.unwrap();
    let error = tokio::time::timeout(Duration::from_secs(1), cancelled).await.unwrap().unwrap().unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(!active.is_finished(), "request cancellation must not cancel another invocation");
    assert_eq!(
        invoke(&peer, "plugin_answer_prompt", json!({ "promptId": prompt, "answer": ["kept running"] })).await.unwrap(),
        true
    );
    assert_eq!(tokio::time::timeout(Duration::from_secs(1), active).await.unwrap().unwrap().unwrap(), "kept running");
    assert_eq!(plugins.host().info_of("jobs").unwrap().stats.crashes, 0);
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_focus_preserves_the_editor_for_following_plugin_events() {
    let _providers = common::editor_providers_guard();
    let (tmp, plugins, peer, _client) = command_rpc_fixture().await;
    plugins.host().install_from_dir(&fixture("api14"), &Consent::all()).unwrap();
    let path = tmp.path().join("project/notes.txt").to_string_lossy().into_owned();
    let selection = json!({"start":{"line":4,"col":2},"end":{"line":4,"col":5}});
    invoke(
        &peer,
        "plugin_set_active_file",
        json!({"path":path,"editor":{"path":path,"language":"text","selections":[selection]}}),
    )
    .await
    .unwrap();
    for focused in [true, false] {
        if !focused {
            invoke(&peer, "plugin_set_active_file", json!({"path":null,"editor":null})).await.unwrap();
        }
        plugins.host().post_events(
            Some("main"),
            vec![WorkbenchEvent::InputModeChanged(ide_plugin::InputMode {
                path: path.clone(),
                mode: "visual".into(),
                sub: None,
            })],
        );
        plugins.host().flush_events_at(std::time::Instant::now() + Duration::from_secs(2));
        assert!(plugins.host().wait_events(Duration::from_secs(5)));
        let received = invoke(
            &peer,
            "plugin_run_command",
            json!({"pluginId":"api14","commandId":"events","arg":null,"editor":null}),
        )
        .await
        .unwrap();
        let events: Value = serde_json::from_str(received.as_str().unwrap()).unwrap();
        let event = events.as_array().unwrap().iter().rev().find(|e| e["kind"] == "input-mode-changed").unwrap();
        if focused {
            assert_eq!(event["editor"], json!([path, [[4, 2, 4, 5]], null]));
        } else {
            assert!(event["editor"].is_null(), "lost focus must clear the previous editor: {event}");
        }
    }
    // Older callers may omit the optional editor payload.
    invoke(&peer, "plugin_set_active_file", json!({"path":path})).await.unwrap();
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_remote_command_reads_the_clipboard_of_the_desktop_window() {
    let _providers = common::editor_providers_guard();
    let (_tmp, plugins, peer, client) = command_rpc_fixture().await;
    plugins.host().install_from_dir(&fixture("clipboard"), &Consent::all()).unwrap();
    let read = tokio::spawn({
        let peer = peer.clone();
        async move {
            invoke(&peer, "plugin_run_command", json!({ "pluginId": "test.clipboard", "commandId": "read" })).await
        }
    });
    until("the server asks the window for its clipboard", 5, || {
        client.plugin_events.lock().iter().any(|m| matches!(m.event, PluginEvent::ClipboardRequested { .. }))
    })
    .await;
    let (window, request) = client
        .plugin_events
        .lock()
        .iter()
        .find_map(|m| match &m.event {
            PluginEvent::ClipboardRequested { request_id, .. } => Some((m.window.clone(), request_id.clone())),
            _ => None,
        })
        .unwrap();
    assert_eq!(window.as_deref(), Some("main"), "the invoking window reads its own clipboard");
    let answer = json!({ "kind": "content", "text": "from the desktop", "png": null });
    let answered = invoke(&peer, "plugin_answer_clipboard", json!({ "requestId": request, "answer": answer }));
    assert_eq!(answered.await.unwrap(), true);
    let reply = tokio::time::timeout(Duration::from_secs(5), read).await.unwrap().unwrap().unwrap();
    assert_eq!(reply, "text=from the desktop image=-");
    plugins.host().shutdown();
}

/// API 1.24 `project-structure.set` from a plugin of a remote project: the server's project
/// takes the contribution live, and it stays out of the server's settings file. The same for
/// API 1.26 `set-script-libraries`, whose files are the server's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_projects_take_a_plugins_project_structure() {
    let tmp = tempfile::tempdir().unwrap();
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    let info = desktop.install_from_dir(&fixture("project-structure"), &Consent::all()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let project = tmp.path().join("remote/demo");
    std::fs::create_dir_all(project.join("java/app")).unwrap();
    let project = std::fs::canonicalize(project).unwrap();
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
    let peer = Peer::connect(cr, cw, Arc::new(Client::default()));
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    invoke(&peer, "open_project", json!({ "path": project })).await.unwrap();
    invoke(&peer, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    assert_eq!(sync(&peer, &desktop, &[]).await.missing, ["test.project-structure"]);
    assert!(sync(&peer, &desktop, &["test.project-structure"]).await.failed.is_empty());

    invoke(
        &peer,
        "plugin_run_command",
        json!({
            "pluginId": "test.project-structure",
            "commandId": "set",
            "arg": "source java/app\nmodule java/app||17\n",
            "editor": null,
        }),
    )
    .await
    .unwrap();
    let contributed = || {
        host.project("main").is_ok_and(|p| {
            let effective = p.settings.effective().project_structure;
            p.roots().roots.iter().any(|r| r.path == "java/app")
                && effective.modules.get("java/app").is_some_and(|m| m.language_level == "17")
        })
    };
    until("the contributed Project Structure on the server", 20, contributed).await;
    assert!(!project.join(".openidea/settings.toml").exists());

    let info = desktop.install_from_dir(&fixture("script-libraries"), &Consent::all()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert_eq!(sync(&peer, &desktop, &[]).await.missing, ["test.script-libraries"]);
    assert!(sync(&peer, &desktop, &["test.script-libraries"]).await.failed.is_empty());
    let set = json!({ "pluginId": "test.script-libraries", "commandId": "set", "arg": null, "editor": null });
    invoke(&peer, "plugin_run_command", set).await.unwrap();
    let libraries = host.project("main").unwrap().lsp.script_libraries();
    assert!(libraries.files[0].starts_with(std::fs::canonicalize(&base).unwrap()), "{libraries:?}");
    assert!(libraries.shared_globals);
    plugins.host().shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_sync_recovers_pending_uninstall_without_desktop_secret_access() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let desktop =
        PluginHost::new(tmp.path().join("desktop/plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap();
    let id = "test.ai-completion";
    desktop.install_from_dir(&fixture("ai-completion"), &Consent::all()).unwrap();
    desktop.set_secret(id, "api-key", Some("keep")).unwrap();

    let data = tmp.path().join("data");
    let root = data.join("remote-plugins");
    let old = root.join(id).join("0.1.0");
    let marker = root.join(".uninstall/test.ai-completion.json");
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join(".awaiting-start"), "").unwrap();
    std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
    std::fs::write(
        &marker,
        json!({
            "id": id, "name": "AI Completion", "version": "0.1.0", "flat": false,
            "secrets": ["api-key"], "error": "cannot delete secret"
        })
        .to_string(),
    )
    .unwrap();

    // No peer: even an attempted secret deletion would fail the sync.
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    let slot = Arc::new(OnceLock::<Peer>::new());
    let remote = RemotePlugins::start(&data, &host, slot).unwrap();
    assert_eq!(remote.host().info_of(id).unwrap().status, PluginStatus::Failed);
    let sync_once = || remote.sync(desktop.remote_packages(), Default::default());
    let first = sync_once();
    assert_eq!(first.missing, [id], "{first:?}");
    assert!(first.failed.is_empty() && !marker.exists() && !old.exists());
    let files = [(id.to_owned(), desktop.remote_package_files(id).unwrap())].into_iter().collect();
    let second = remote.sync(desktop.remote_packages(), files);
    assert_eq!(second.installed, [id], "{second:?}");
    assert_eq!(sync_once(), PackageSyncReport::default());
    let removed = remote.sync(vec![], Default::default());
    assert_eq!(removed.removed, [id], "{removed:?}");
    assert_eq!(desktop.declared_secret(None, id, "api-key").as_deref(), Some("keep"));
    remote.host().shutdown();
}

/// `openidea-server` starts its plugins inside `Runtime::block_on`.
#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_that_connects_while_it_activates_does_not_stop_the_server_from_starting() {
    let tmp = tempfile::Builder::new().prefix("oi").tempdir().unwrap();
    let package = tmp.path().join("package");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    for file in ["settings.json", "dist/plugin.wasm"] {
        std::fs::copy(fixture("api14").join(file), package.join(file)).unwrap();
    }
    let grant = format!("ipc:{}", tmp.path().join("*.sock").display());
    let manifest = std::fs::read_to_string(fixture("api14").join("plugin.toml")).unwrap();
    let manifest = manifest
        .replace("ipc:$TMPDIR/api14-*", &grant)
        .replace("activation = [", "activation = [\"on-startup-finished\", ");
    std::fs::write(package.join("plugin.toml"), manifest).unwrap();
    let socket = tmp.path().join("p.sock");
    let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();

    let data = tmp.path().join("data");
    let start = || {
        let host = Arc::new(Host::new(common::host_config(tmp.path())));
        (RemotePlugins::start(&data, &host, Arc::new(OnceLock::<Peer>::new())).unwrap(), host)
    };
    let (first, _host) = start();
    let plugins = first.host().clone();
    let name = socket.to_str().unwrap().to_owned();
    tokio::task::spawn_blocking(move || {
        plugins.install_from_dir(&package, &Consent::all()).unwrap();
        plugins.run_command("api14", "connect-on-activate", Some(&name), Default::default()).unwrap();
        plugins.shutdown();
    })
    .await
    .unwrap();
    drop(first);

    let (again, _host) = start();
    let accepted = tokio::task::spawn_blocking(move || listener.accept().map(drop));
    tokio::time::timeout(Duration::from_secs(60), accepted).await.expect("the plugin connects").unwrap().unwrap();
    for _ in 0..600 {
        if again.host().info_of("api14").unwrap().status == PluginStatus::Active {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let info = again.host().info_of("api14").unwrap();
    assert_eq!(info.status, PluginStatus::Active, "{:?}", info.error);
    again.host().shutdown();
}

use crate::common;

use ide_core::remote_settings::{SshAuth, SshConfiguration};
use ide_core::{IdeEvent, SharedSink};
use ide_docker::DockerEndpoint;
use ide_host::ops::docker;
use ide_host::{Host, HostConfig};
use ide_ssh::{SshFiles, SshManager};
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

#[tokio::test]
async fn a_failed_credential_save_warns_the_window_but_keeps_the_session_password() {
    let tmp = tempfile::tempdir().unwrap();
    let config = common::host_config(tmp.path());
    std::fs::create_dir_all(config.data_dir.join("ssh-passwords.json")).unwrap();
    let (tx, rx) = mpsc::channel();
    let host = Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let tx = tx.clone();
            Arc::new(move |e| tx.send(e).unwrap())
        }),
        ..config
    });
    ide_host::ops::ssh::ssh_set_secret(&host, "main", "box".into(), Some("test-value".into()), true).await;
    let warning = rx.try_iter().find_map(|e| match e {
        IdeEvent::Notify { level: ide_core::event::NotifyLevel::Warning, body, .. } => body,
        _ => None,
    });
    let warning = warning.expect("the window should be told saving failed");
    assert!(warning.contains("session only"));
    assert!(!warning.contains("test-value"));
    assert_eq!(host.ssh.password("box").as_deref(), Some("test-value"));
}

fn read_until(rx: &mpsc::Receiver<String>, needle: &str) -> String {
    let mut all = String::new();
    while !all.contains(needle) {
        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(s) => all.push_str(&s),
            Err(_) => panic!("timed out waiting for {needle:?}; got {all:?}"),
        }
    }
    all
}

/// A host whose SSH configuration `box` reaches an in-process server answering `exec`.
async fn host_with_ssh_box(tmp: &Path, exec: ide_ssh::testing::ExecFn) -> (Arc<Host>, mpsc::Receiver<IdeEvent>) {
    let port = ide_ssh::testing::sshd(tmp.join("server"), exec).await;
    let ssh = Arc::new(SshManager::with_files(
        tmp.join("secrets.json"),
        SshFiles { known_hosts: tmp.join("known_hosts"), config: None },
    ));
    ssh.set_configs(vec![SshConfiguration {
        id: "box".into(),
        name: "Build box".into(),
        host: "127.0.0.1".into(),
        port: Some(port),
        user: "dev".into(),
        auth: SshAuth::Password,
        save_secret: true,
        ..Default::default()
    }]);
    ide_ssh::secrets::testing::use_memory_store();
    ssh.set_secret("box", Some("secret".into()), true).unwrap();
    assert!(ssh.session("box").await.is_err(), "unknown host key first");
    ssh.trust_host("box").await.unwrap();

    let (events_tx, events) = mpsc::channel();
    let events_tx = Mutex::new(events_tx);
    let sink: SharedSink = Arc::new(move |e: IdeEvent| {
        let _ = events_tx.lock().unwrap().send(e);
    });
    let base = tmp.join("app");
    let mut host =
        Arc::new(Host::new(HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) }));
    let host_mut = Arc::get_mut(&mut host).unwrap();
    host_mut.ssh = ssh.clone();
    host_mut.remote = Arc::new(ide_remote::RemoteService::new(ssh, base.join("remote-cache")));

    (host, events)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_opens_a_shell_with_the_saved_password() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, events) = host_with_ssh_box(tmp.path(), Arc::new(|cmd| panic!("unexpected exec: {cmd}"))).await;

    let (tx, output) = mpsc::channel();
    let tx = Mutex::new(tx);
    let info = ide_host::ops::term::spawn_ssh(
        &host,
        "main",
        "box",
        None,
        100,
        30,
        Arc::new(move |s| {
            let _ = tx.lock().unwrap().send(s);
        }),
    )
    .await
    .unwrap();
    assert_eq!((info.title.as_str(), info.pid), ("Build box", None));
    assert!(read_until(&output, "$ ").contains("pty 100x30"));
    host.terminals.write(info.id, "hello ").unwrap();
    read_until(&output, "hello ");
    host.terminals.resize(info.id, 120, 40).unwrap();
    read_until(&output, "resized 120x40");
    host.terminals.write(info.id, "exit\r").unwrap();
    let code = loop {
        match events.recv_timeout(Duration::from_secs(10)).expect("exit event") {
            IdeEvent::TerminalExited { terminal, code } if terminal == info.id => break code,
            _ => {}
        }
    };
    assert_eq!(code, Some(0));
    assert!(!host.terminals.contains(info.id));

    // Closing the tab hangs up a running shell.
    let info = ide_host::ops::term::spawn_ssh(&host, "main", "box", None, 80, 24, Arc::new(|_| {})).await.unwrap();
    host.terminals.kill(info.id).unwrap();
    let code = loop {
        match events.recv_timeout(Duration::from_secs(10)).expect("exit event") {
            IdeEvent::TerminalExited { terminal, code } if terminal == info.id => break code,
            _ => {}
        }
    };
    assert_eq!(code, None);
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_session_in_a_directory_starts_the_login_shell_there() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, _events) = host_with_ssh_box(tmp.path(), Arc::new(|cmd| (format!("ran: {cmd}\n"), 0))).await;
    let (tx, output) = mpsc::channel();
    let tx = Mutex::new(tx);
    ide_host::ops::term::spawn_ssh(
        &host,
        "main",
        "box",
        Some("~/my app's"),
        80,
        24,
        Arc::new(move |s| {
            let _ = tx.lock().unwrap().send(s);
        }),
    )
    .await
    .unwrap();
    // The server answers the PTY request ("pty 80x24") first, in its own packet on Linux.
    let out = read_until(&output, "-l\n");
    assert!(out.contains(r#"ran: cd -- ~/'my app'\''s'; exec "${SHELL:-/bin/sh}" -l"#), "{out:?}");
    host.shutdown().await;
}

/// Reads what a connection to the local end of a Docker tunnel gets back.
async fn dial(port: u16) -> std::io::Result<String> {
    use tokio::io::AsyncReadExt;
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    let mut out = String::new();
    socket.read_to_string(&mut out).await?;
    Ok(out)
}

fn tunnel_port(endpoint: &DockerEndpoint) -> u16 {
    let DockerEndpoint::Tcp { host, .. } = endpoint else { panic!("not a tunnel: {endpoint:?}") };
    host.rsplit(':').next().unwrap().parse().unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disconnecting_a_docker_connection_closes_its_tunnel_and_unused_ssh_session() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, _events) = host_with_ssh_box(
        tmp.path(),
        Arc::new(|cmd| match cmd {
            "docker version --format {{.Client.Version}}" => ("27.0.3\n".into(), 0),
            "docker system dial-stdio" => ("daemon".into(), 0),
            other => panic!("unexpected exec: {other}"),
        }),
    )
    .await;
    let ssh = DockerEndpoint::Ssh { config: "box".into() };

    let port = tunnel_port(&docker::resolve(&host, ssh.clone()).await.unwrap());
    assert_eq!(dial(port).await.unwrap(), "daemon");
    assert_eq!(host.ssh.connected(), ["box"]);

    docker::disconnect(&host, &ssh).await;
    assert!(dial(port).await.is_err(), "the tunnel stopped listening");
    assert!(host.ssh.connected().is_empty(), "nothing else used the SSH connection");

    // Connecting again opens a new tunnel; a terminal on the same host keeps the session open.
    let port = tunnel_port(&docker::resolve(&host, ssh.clone()).await.unwrap());
    assert_eq!(dial(port).await.unwrap(), "daemon");
    let terminal = host.ssh.session("box").await.unwrap();
    docker::disconnect(&host, &ssh).await;
    assert!(dial(port).await.is_err());
    assert_eq!(host.ssh.connected(), ["box"]);
    assert!(!terminal.is_closed());

    // Nothing to close: a second disconnect and other endpoints are no-ops.
    docker::disconnect(&host, &ssh).await;
    docker::disconnect(&host, &DockerEndpoint::Default).await;
    assert_eq!(host.ssh.connected(), ["box"]);
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn direct_ssh_host_ops_work_without_an_open_project() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("server/home/dev")).unwrap();
    let (host, _events) = host_with_ssh_box(tmp.path(), Arc::new(|cmd| (format!("ran: {cmd}\n"), 0))).await;
    let conn = ide_ssh::FsConnection::Sftp { ssh: "box".into() };

    let root = ide_host::ops::deploy::remote_resolve_root(&host, conn.clone(), "~".into()).await.unwrap();
    assert_eq!(root, "/home/dev");

    let local_src = tmp.path().join("local-upload");
    std::fs::create_dir_all(local_src.join("bundle/nested")).unwrap();
    std::fs::write(local_src.join("bundle/nested/hello.txt"), "from mac").unwrap();
    std::fs::write(local_src.join("notes.md"), "# hello\n").unwrap();

    // Upload without any project open in window "main".
    let upload = ide_host::ops::deploy::remote_upload_into(
        "main",
        &host,
        conn.clone(),
        vec![local_src.join("bundle").into(), local_src.join("notes.md").into()],
        root.clone(),
        false,
        ide_core::RequestId(1),
    )
    .await
    .unwrap();
    assert_eq!((upload.files, upload.errors.len()), (2, 0), "{upload:?}");

    let entries = ide_host::ops::deploy::remote_list(&host, conn.clone(), root.clone()).await.unwrap();
    assert!(entries.iter().any(|e| e.name == "bundle" && e.is_dir));
    assert!(entries.iter().any(|e| e.name == "notes.md" && !e.is_dir));

    // Download into a local folder without any project open.
    let download_dir = tmp.path().join("downloads");
    std::fs::create_dir_all(&download_dir).unwrap();
    let dl = ide_host::ops::deploy::remote_download_into(
        "main",
        &host,
        conn.clone(),
        vec![format!("{root}/notes.md")],
        download_dir.clone().into(),
        ide_core::RequestId(2),
    )
    .await
    .unwrap();
    assert_eq!((dl.files, dl.errors.len()), (1, 0), "{dl:?}");
    assert_eq!(std::fs::read_to_string(download_dir.join("notes.md")).unwrap(), "# hello\n");

    // Exact-destination promise download (simulating macOS Finder collision rename).
    let promised_dir = tmp.path().join("finder-drop");
    std::fs::create_dir_all(&promised_dir).unwrap();
    let renamed_bundle = promised_dir.join("bundle 2");
    let promise_report = host
        .remote
        .download_entry_to(
            &conn,
            &format!("{root}/bundle"),
            &renamed_bundle,
            &ide_core::CancellationToken::new(),
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
    assert_eq!((promise_report.files, promise_report.errors.len()), (1, 0), "{promise_report:?}");
    assert_eq!(std::fs::read_to_string(renamed_bundle.join("nested/hello.txt")).unwrap(), "from mac");

    host.shutdown().await;
}

/// Runs a configuration on the SSH target `box`, whose answer to a command is `served over SSH` and exit
/// code 4, and gives what an agent's `read_run_output` and `list_runs` say once it failed.
async fn read_ssh_run(sync: bool) -> (serde_json::Value, serde_json::Value) {
    use ide_host::mcp::Registry;
    use ide_mcp::ToolRegistry;
    use serde_json::{Value, json};

    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (host, _events) = host_with_ssh_box(&base, Arc::new(|_| ("served over SSH\n".into(), 4))).await;
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("app.js"), "1").unwrap();
    // A file where the target folder should be: nothing can be uploaded.
    std::fs::create_dir_all(base.join("server")).unwrap();
    std::fs::write(base.join("server/taken"), "").unwrap();
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let folder = if sync { "/taken" } else { "/srv" };
    let target = json!([{ "kind": "ssh", "id": "t", "name": "Build box", "sshConfig": "box", "projectRoot": folder,
        "syncBeforeRun": sync }]);
    let project = ide_workspace::settings::SettingsScope::Project;
    ide_host::ops::project::set_settings(&host, "main", project, "runTargets", &target.to_string()).unwrap();
    let config: ide_run::RunConfig = serde_json::from_value(json!({
        "id": "far", "name": "far", "kind": "shell", "command": "serve", "args": [], "cwd": null, "env": {},
        "detected": false, "isTest": false, "debugAdapter": null, "target": "t",
    }))
    .unwrap();
    let on_output = ide_host::ops::Channel::new(|_| {});
    let run = ide_host::ops::run::run_start(&host, "main", config, on_output, None).await.unwrap().id;
    let call = |name: &'static str, args: Value| {
        let (host, root) = (host.clone(), root.clone());
        async move {
            let call = move || {
                Registry::new(host).call(&root, name, &args.to_string(), ide_core::CancellationToken::new()).unwrap()
            };
            serde_json::from_str::<Value>(&tokio::task::spawn_blocking(call).await.unwrap()).unwrap()
        }
    };
    let mut read = Value::Null;
    for _ in 0..1000 {
        read = call("read_run_output", json!({ "runId": run.0 })).await;
        if read["state"] == "failed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let listed = call("list_runs", json!({})).await["runs"][0].clone();
    assert_eq!((&listed["runId"], &listed["startedBy"]), (&json!(run.0), &json!("user")), "{listed}");
    host.close_project("main");
    (read, listed)
}

/// An SSH run has no process on this machine; an agent still sees it and reads its output.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_reads_a_run_on_an_ssh_target() {
    let (read, listed) = read_ssh_run(false).await;
    assert_eq!((read["output"].as_str(), read["exitCode"].as_i64()), (Some("served over SSH\n"), Some(4)), "{read}");
    assert!(listed.get("pid").is_none() && read.get("error").is_none(), "{listed}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_is_told_why_a_run_could_not_run_on_its_target() {
    let (read, listed) = read_ssh_run(true).await;
    let error = read["error"].as_str().unwrap_or_default();
    assert!(error.starts_with("Cannot run on the target: "), "{read}");
    assert_eq!((read["output"].as_str(), &listed["error"]), (Some(""), &read["error"]), "nothing else: {read}");
}

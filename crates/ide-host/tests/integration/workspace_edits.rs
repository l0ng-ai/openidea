use crate::common;

use ide_core::{IdeEvent, SharedSink, WorkspaceEdit, error::ErrorKind};
use ide_host::{Host, HostConfig, ops};
use parking_lot::Mutex;
use serde_json::json;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preview_apply_and_grouped_undo_use_the_shared_host_commands() {
    let tmp = tempfile::tempdir().unwrap();
    let first = tmp.path().join("first.txt");
    let second = tmp.path().join("second.txt");
    for path in [&first, &second] {
        std::fs::write(path, "old\n").unwrap();
    }
    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |event| events.lock().push(event))
    };
    let host = Host::new(HostConfig {
        local_data_dir: tmp.path().join("local-data"),
        sink_for: Box::new(move |_| sink.clone()),
        ..common::host_config(tmp.path())
    });
    host.open_light("main", &first).unwrap();
    let info = ops::doc::doc_open(&host, "main", first.clone()).await.unwrap();
    let edit: WorkspaceEdit = serde_json::from_value(json!({ "files": [
        { "kind": "edit", "path": first, "version": info.version, "edits": [{ "range": { "start": { "line": 0, "col": 0 }, "end": { "line": 0, "col": 3 } }, "new_text": "new" }] },
        { "kind": "edit", "path": second, "edits": [{ "range": { "start": { "line": 0, "col": 0 }, "end": { "line": 0, "col": 3 } }, "new_text": "new" }] }
    ] })).unwrap();
    let preview = ops::lsp::prepare_workspace_edit(&host, "main", edit.clone()).await.unwrap();
    assert_eq!(preview.preconditions.len(), 2);
    std::fs::write(&second, "own\n").unwrap();
    let error = ops::lsp::apply_workspace_edit(&host, "main", preview).await.unwrap_err();
    assert_eq!(error.kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "old\n");

    let preview = ops::lsp::prepare_workspace_edit(&host, "main", edit).await.unwrap();
    ops::lsp::apply_workspace_edit(&host, "main", preview).await.unwrap();
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "new\n");
    assert_eq!(std::fs::read_to_string(&second).unwrap(), "new\n");
    let id = events
        .lock()
        .iter()
        .find_map(|event| match event {
            IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
            _ => None,
        })
        .unwrap();
    ops::lsp::undo_workspace_edit(&host, "main", id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "old\n");
    assert_eq!(std::fs::read_to_string(&second).unwrap(), "own\n");
    assert_eq!(ops::doc::doc_snapshot(&host, "main", info.id).await.unwrap().text, "old\n");
    ops::lsp::redo_workspace_edit(&host, "main", id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "new\n");
    assert_eq!(std::fs::read_to_string(&second).unwrap(), "new\n");
    host.clear_workspace_edit_history_on_exit();
    assert_eq!(ops::lsp::undo_workspace_edit(&host, "main", id).await.unwrap_err().kind, ErrorKind::NotFound);
}

#[tokio::test(flavor = "current_thread")]
async fn contended_version_reads_do_not_block_the_async_worker() {
    use ide_core::{LanguageId, Pos, Range, RequestId};
    use ide_workspace::documents::DocumentObserver;
    use std::sync::mpsc;
    use std::time::Duration;

    struct PausedWrite {
        entered: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl DocumentObserver for PausedWrite {
        fn changed(
            &self,
            _: ide_core::DocId,
            _: &std::path::Path,
            _: u32,
            _: &[ide_text::AppliedChange],
            _: &dyn Fn() -> String,
        ) {
            if let Some(entered) = self.entered.lock().take() {
                let _ = entered.send(());
                self.release.lock().recv_timeout(Duration::from_secs(10)).unwrap();
            }
        }
    }

    for request_kind in 0..5 {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("main.txt");
        std::fs::write(&file, "old").unwrap();
        let host = Arc::new(Host::new(HostConfig {
            local_data_dir: tmp.path().join("local-data"),
            ..common::host_config(tmp.path())
        }));
        let project = host.open_light("main", &file).unwrap();
        let doc = project.documents.open(&file).unwrap().id;
        assert_eq!(project.documents.snapshot(doc).unwrap().language, LanguageId::plain_text());
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        project.documents.add_observer(Arc::new(PausedWrite {
            entered: Mutex::new(Some(entered_tx)),
            release: Mutex::new(release_rx),
        }));
        let documents = project.documents.clone();
        let writer = std::thread::spawn(move || {
            documents
                .apply_workspace_edit(
                    &serde_json::from_value(json!({ "files": [{
                "kind": "edit", "path": file, "edits": [{ "range": {
                    "start": { "line": 0, "col": 0 }, "end": { "line": 0, "col": 3 }
                }, "new_text": "new" }]
            }] }))
                    .unwrap(),
                )
                .unwrap();
        });
        entered_rx.await.unwrap();
        let (heartbeat_tx, heartbeat_rx) = mpsc::channel();
        // Always release the writer, even on the old blocking implementation.
        let watchdog = std::thread::spawn(move || {
            let responsive = heartbeat_rx.recv_timeout(Duration::from_secs(2)).is_ok();
            release_tx.send(()).unwrap();
            responsive
        });
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let _ = started_tx.send(());
            let action =
                || serde_json::from_value(json!({ "title": "test", "isPreferred": false, "server": 1 })).unwrap();
            match request_kind {
                0 => {
                    let _ = ops::lsp::lsp_code_actions(&host, "main", doc, Range::point(Pos::new(0, 0)), vec![]).await;
                }
                1 => {
                    let _ = ops::lsp::lsp_code_action_query(
                        &host,
                        "main",
                        RequestId(1),
                        doc,
                        Range::point(Pos::new(0, 0)),
                        vec![],
                    )
                    .await;
                }
                2 => {
                    let _ = ops::lsp::lsp_resolve_code_action(&host, "main", doc, action()).await;
                }
                3 => {
                    let _ = ops::lsp::lsp_apply_code_action(&host, "main", doc, action()).await;
                }
                _ => {
                    let _ =
                        ops::lsp::lsp_rename(&host, "main", RequestId(1), doc, Pos::new(0, 0), "other".into()).await;
                }
            }
        });
        started_rx.await.unwrap();
        let _ = heartbeat_tx.send(());
        task.await.unwrap();
        writer.join().unwrap();
        assert!(watchdog.join().unwrap(), "request {request_kind} blocked the only async worker");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn code_actions_skip_a_command_no_server_provides_after_their_edit() {
    use ide_lsp::types::{CodeAction, Command};
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("imports.txt");
    std::fs::write(&file, "unused\nused\n").unwrap();
    let host =
        Host::new(HostConfig { local_data_dir: tmp.path().join("local-data"), ..common::host_config(tmp.path()) });
    host.open_light("main", &file).unwrap();
    let info = ops::doc::doc_open(&host, "main", file.clone()).await.unwrap();
    // Optimize Imports as vtsls offers it: the edit, then a command its client runs itself.
    let action = |edit: bool| CodeAction {
        diagnostics: Vec::new(),
        original_diagnostics: None,
        title: "Organize Imports".into(),
        kind: Some("source.organizeImports".into()),
        is_preferred: false,
        disabled_reason: None,
        edit: edit.then(|| {
            serde_json::from_value(json!({ "files": [{ "kind": "edit", "path": file, "edits": [
                { "range": { "start": { "line": 0, "col": 0 }, "end": { "line": 1, "col": 0 } }, "new_text": "" }
            ] }] }))
            .unwrap()
        }),
        command: Some(Command {
            title: String::new(),
            command: "_typescript.didOrganizeImports".into(),
            arguments: vec![],
        }),
        data: None,
        server: ide_core::ServerId(1),
    };
    let follow_up = action(true).command.unwrap();
    let asked = ops::lsp::lsp_resolve_command(
        &host,
        "main",
        ide_core::RequestId(1),
        info.id,
        ide_core::ServerId(1),
        follow_up,
        vec![],
    )
    .await;
    assert!(matches!(asked, Ok(None)), "{asked:?}");
    ops::lsp::lsp_execute_code_action(&host, "main", ide_core::RequestId(2), info.id, action(true), vec![])
        .await
        .unwrap();
    assert_eq!(ops::doc::doc_snapshot(&host, "main", info.id).await.unwrap().text, "used\n");
    ops::lsp::lsp_apply_code_action(&host, "main", info.id, action(true)).await.unwrap();
    assert_eq!(ops::doc::doc_snapshot(&host, "main", info.id).await.unwrap().text, "");
    // Without an edit the command is the action: it still can't run.
    let ran =
        ops::lsp::lsp_execute_code_action(&host, "main", ide_core::RequestId(3), info.id, action(false), vec![]).await;
    assert!(ran.is_err(), "{ran:?}");
}

const ADD_GO: &str = "package x\n\n// Add returns the sum.\nfunc Add(a, b int) int { return a + b }\n\n// Two is a declaration to extract.\nfunc Two() int { return 2 }\n";

/// gopls running "Add test for …" and "Extract declarations to new file": it answers
/// `workspace/executeCommand` with `workspace/applyEdit` and fails the command when the edit is
/// not applied. A file it read from disk has version `0` in its edits.
struct Gopls {
    root: std::path::PathBuf,
    peer: Mutex<Option<ide_jsonrpc::Peer>>,
    /// The version of `add.go` the editor last sent.
    seen: Mutex<Option<i64>>,
}

impl Gopls {
    fn edit(&self, command: &str, arguments: &serde_json::Value) -> serde_json::Value {
        let uri = |name: &str| ide_lsp::path_to_uri_string(&self.root.join(name));
        let at = |line: u32| json!({"line": line, "character": 0});
        let insert = |text: &str| json!({"range": {"start": at(0), "end": at(0)}, "newText": text});
        let new_file = |name: &str, edits: serde_json::Value| {
            [
                json!({"kind": "create", "uri": uri(name)}),
                json!({"textDocument": {"uri": uri(name), "version": 0}, "edits": edits}),
            ]
        };
        let changes = match command {
            "gopls.add_test" => new_file(
                "add_test.go",
                json!([
                    insert("package x_test\n"),
                    insert("\nimport \"testing\"\n"),
                    insert("\nfunc TestAdd(t *testing.T) {}\n")
                ]),
            )
            .to_vec(),
            _ => {
                let version = arguments.get("version").cloned().unwrap_or(json!(*self.seen.lock()));
                let extracted = json!({"textDocument": {"uri": uri("add.go"), "version": version},
                    "edits": [{"range": {"start": at(5), "end": at(7)}, "newText": ""}]});
                let mut changes = vec![extracted];
                changes.extend(new_file("two.go", json!([insert("package x\n\nfunc Two() int { return 2 }\n")])));
                changes
            }
        };
        json!({ "documentChanges": changes })
    }
}

impl ide_jsonrpc::Handler for Gopls {
    fn on_notification(&self, method: &str, p: serde_json::Value) {
        if matches!(method, "textDocument/didOpen" | "textDocument/didChange") {
            *self.seen.lock() = p["textDocument"]["version"].as_i64();
        }
    }

    fn on_request(&self, method: &str, p: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
        match method {
            "initialize" => Ok(json!({"capabilities": {"textDocumentSync": {"openClose": true, "change": 1},
                "executeCommandProvider": {"commands": ["gopls.add_test", "gopls.extract_to_new_file"]}}})),
            "workspace/executeCommand" => {
                let edit = self.edit(p["command"].as_str().unwrap_or_default(), &p["arguments"][0]);
                let peer = self.peer.lock().clone().expect("connected");
                let reply: serde_json::Value = tokio::runtime::Handle::current()
                    .block_on(peer.request("workspace/applyEdit", json!({ "edit": edit }), None))
                    .map_err(|e| (ide_jsonrpc::codes::INTERNAL_ERROR, e.to_string()))?;
                if reply["applied"] == true {
                    Ok(serde_json::Value::Null)
                } else {
                    Err((
                        ide_jsonrpc::codes::INTERNAL_ERROR,
                        format!("edits not applied because of {}", reply["failureReason"]),
                    ))
                }
            }
            _ => Ok(serde_json::Value::Null),
        }
    }
}

/// A server's edit arrives without a preview, so the files it read from disk can't be checked
/// against a version: what they hold when it arrives is what it was made from.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_edit_may_version_files_the_editor_never_opened() {
    use ide_lsp::types::Command;
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("goapp");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("go.mod"), "module example.com/x\n\ngo 1.22\n").unwrap();
    let source = root.join("add.go");
    std::fs::write(&source, ADD_GO).unwrap();
    let host =
        Host::new(HostConfig { local_data_dir: tmp.path().join("local-data"), ..common::host_config(tmp.path()) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let gopls = Arc::new(Gopls { root: root.clone(), peer: Mutex::default(), seen: Mutex::default() });
    let accept = {
        let gopls = gopls.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (r, w) = stream.into_split();
                *gopls.peer.lock() = Some(ide_jsonrpc::Peer::connect(r, w, gopls.clone()));
            }
        })
    };
    let config: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name='gopls'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'")).unwrap();
    host.project("main").unwrap().lsp.set_servers_hook(Box::new(move |language, _| {
        if language.as_str() == "go" { vec![config.clone()] } else { Vec::new() }
    }));
    let info = ops::doc::doc_open(&host, "main", source.clone()).await.unwrap();
    for _ in 0..500 {
        if gopls.seen.lock().is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let run = |command: &str, argument: serde_json::Value| {
        let command = Command { title: String::new(), command: command.into(), arguments: vec![argument] };
        ops::lsp::lsp_execute_command(&host, "main", info.id, command)
    };

    // A created file takes the system line separator (CRLF on Windows).
    let read = |name: &str| std::fs::read_to_string(root.join(name)).unwrap().replace("\r\n", "\n");
    run("gopls.add_test", json!({})).await.unwrap();
    assert_eq!(read("add_test.go"), "package x_test\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {}\n");

    // The open file must still be at the version the server names: an edit made before the
    // user typed is refused.
    let end = ADD_GO.len() as u32;
    let typed =
        ide_core::ChangeSet { changes: vec![ide_core::TextChange { from: end, to: end, insert: "// more\n".into() }] };
    ops::doc::doc_edit(&host, "main", info.id, info.version, typed).await.unwrap();
    let stale = run("gopls.extract_to_new_file", json!({"version": info.version})).await;
    assert!(stale.is_err(), "{stale:?}");
    assert_eq!(ops::doc::doc_snapshot(&host, "main", info.id).await.unwrap().text, format!("{ADD_GO}// more\n"));
    assert!(!root.join("two.go").exists());

    // Made from the current version, it applies to the open file and creates the new one.
    for _ in 0..500 {
        if *gopls.seen.lock() == Some(i64::from(info.version) + 1) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    run("gopls.extract_to_new_file", json!({})).await.unwrap();
    assert_eq!(
        ops::doc::doc_snapshot(&host, "main", info.id).await.unwrap().text,
        "package x\n\n// Add returns the sum.\nfunc Add(a, b int) int { return a + b }\n\n// more\n"
    );
    assert_eq!(read("two.go"), "package x\n\nfunc Two() int { return 2 }\n");
    accept.abort();
}

//! java-analyzer gets the excluded folders of every project in the window when it starts, and a new
//! list when they change, without a restart.
use crate::common;

use ide_host::{Host, HostConfig, ops};
use ide_jsonrpc::{Handler, Peer};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

#[derive(Default)]
struct JavaAnalyzer {
    started: Mutex<Vec<Value>>,
    configured: Mutex<Vec<Value>>,
}

impl Handler for JavaAnalyzer {
    fn on_notification(&self, method: &str, p: Value) {
        if method == "workspace/didChangeConfiguration" {
            self.configured.lock().push(p["settings"]["excludedFolders"].clone());
        }
    }
    fn on_request(&self, method: &str, p: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => {
                self.started.lock().push(p["initializationOptions"]["excludedFolders"].clone());
                json!({ "capabilities": { "textDocumentSync": 1 } })
            }
            _ => Value::Null,
        })
    }
}

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..500 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_excluded_in_an_attached_project_reaches_the_running_server() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, lib) = (base.join("app"), base.join("lib"));
    for project in [&app, &lib] {
        std::fs::create_dir_all(project).unwrap();
        std::fs::write(project.join("pom.xml"), "<project/>").unwrap();
    }
    std::fs::create_dir_all(app.join(".worktrees")).unwrap();
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();
    let host = Arc::new(Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) }));
    for path in [&app, &lib] {
        host.set_project_trust(path, true, false).await.unwrap();
    }
    host.open_project("main", &app).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Arc::new(JavaAnalyzer::default());
    let state = server.clone();
    tokio::spawn(async move {
        let mut peers = Vec::<Peer>::new();
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            peers.push(Peer::connect(r, w, state.clone()));
        }
    });
    let cfg: ide_language::LanguageServerConfig = toml::from_str(&format!(
        "name='java-analyzer'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'\nroot-markers=['pom.xml']"
    ))
    .unwrap();
    let project = host.project("main").unwrap();
    project.lsp.set_servers_hook(Box::new(move |_, _| vec![cfg.clone()]));
    let path = app.join("Foo.java");
    std::fs::write(&path, "class Foo {}\n").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path.clone()).await.unwrap().id;
    project.lsp.did_open(doc, &path, &ide_core::LanguageId::new("java"), 0, "class Foo {}\n");
    eventually("the server to be configured", || !server.configured.lock().is_empty()).await;
    assert_eq!(*server.started.lock(), [json!([app.join(".worktrees")])]);

    // Mark Directory as › Excluded in the attached project.
    let set = |folders: &str| {
        let key = "projectStructure.excluded".into();
        ops::project::project_workspace_member_set(&host, "main", lib.clone(), key, folders.into()).unwrap();
    };
    set(r#"["copy"]"#);
    let marked = json!([app.join(".worktrees"), lib.join("copy")]);
    eventually("the marked folder", || server.configured.lock().last() == Some(&marked)).await;
    set("[]");
    let unmarked = json!([app.join(".worktrees")]);
    eventually("the list without it", || server.configured.lock().last() == Some(&unmarked)).await;
    assert_eq!(server.started.lock().len(), 1);
    host.close_project("main");
}

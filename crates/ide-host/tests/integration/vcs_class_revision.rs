//! A `.class` file opened at a Git revision is decompiled by the Java server, cached per revision
//! content, and fails with a message that names the class and revision.
use crate::common;

use ide_host::{Host, ops};
use ide_jsonrpc::{Handler, Peer};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{path::Path, process::Command, sync::Arc, time::Duration};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

struct Decompiler {
    requests: Mutex<Vec<String>>,
    answer: Mutex<Result<String, String>>,
}

impl Default for Decompiler {
    fn default() -> Self {
        Self { requests: Mutex::default(), answer: Mutex::new(Ok(String::new())) }
    }
}

impl Handler for Decompiler {
    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => json!({ "capabilities": {} }),
            "java/classFileContents" => {
                let uri = params["uri"].as_str().unwrap_or_default().to_owned();
                self.requests.lock().push(uri);
                match self.answer.lock().clone() {
                    Ok(text) => json!(text),
                    Err(message) => return Err((-32603, message)),
                }
            }
            _ => Value::Null,
        })
    }
}

async fn fixture() -> (tempfile::TempDir, Host, Arc<Decompiler>, String, String) {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-b", "main"]);
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(root.join("Main.java"), "class Main {}\n").unwrap();
    std::fs::write(root.join("Foo.class"), b"version one").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "one"]);
    let first = git(&root, &["rev-parse", "HEAD"]);
    std::fs::write(root.join("Foo.class"), b"version two").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "two"]);
    let second = git(&root, &["rev-parse", "HEAD"]);

    let decompiler = Arc::new(Decompiler::default());
    *decompiler.answer.lock() = Ok("package p;\nclass Foo {\n  int value = 1;\n}\n".into());
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = decompiler.clone();
    tokio::spawn(async move {
        let mut peers = Vec::<Peer>::new();
        while let Ok((stream, _)) = listener.accept().await {
            let (read, write) = stream.into_split();
            peers.push(Peer::connect(read, write, state.clone()));
        }
    });
    let config: ide_language::LanguageServerConfig = toml::from_str(&format!(
        "name='jdtls'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'\nroot-markers=['pom.xml']"
    ))
    .unwrap();
    host.project("main").unwrap().lsp.set_servers_hook(Box::new(move |language, _| {
        if language.as_str() == "java" { vec![config.clone()] } else { Vec::new() }
    }));
    (temp, host, decompiler, first, second)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn class_revisions_decompile_are_cached_and_fail_clearly() {
    let (temp, host, decompiler, first, second) = fixture().await;
    let root = ide_core::canonicalize(temp.path()).unwrap().join("project");
    for _ in 0..500 {
        if !host.project("main").unwrap().repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!host.project("main").unwrap().repos().is_empty(), "the repository is discovered");
    let class = root.join("Foo.class");
    let uri = |revision: &str| common::revision_uri(&root, revision, &class);

    let old = ops::vcs::revision_virtual_document(&host, "main", &uri(&first), None).await.unwrap();
    assert!(old.decompiled);
    assert_eq!(old.title, "Foo.class");
    assert_eq!(old.language_id.as_str(), "java");
    assert_eq!(old.text, "package p;\nclass Foo {\n  int value = 1;\n}\n");
    assert!(!old.can_reload_encoding);
    assert!(old.description.as_deref().is_some_and(|d| d.contains(&first)));
    // The decompiler saw a materialized class outside the repository, not the working file.
    let requested = decompiler.requests.lock().clone();
    assert_eq!(requested.len(), 1);
    assert!(requested[0].ends_with("/Foo.class") && !requested[0].contains("/project/"));

    // The same revision is served from the cached decompiled document.
    let again = ops::vcs::revision_virtual_document(&host, "main", &uri(&first), None).await.unwrap();
    assert_eq!(again.text, old.text);
    assert_eq!(decompiler.requests.lock().len(), 1);

    *decompiler.answer.lock() = Ok("package p;\nclass Foo {\n  int value = 2;\n}\n".into());
    let new = ops::vcs::revision_virtual_document(&host, "main", &uri(&second), None).await.unwrap();
    assert_eq!(new.text, "package p;\nclass Foo {\n  int value = 2;\n}\n");
    assert_eq!(decompiler.requests.lock().len(), 2);

    // Missing class at a revision: clear not-found error before any decompilation.
    let missing = ops::vcs::revision_virtual_document(
        &host,
        "main",
        &common::revision_uri(&root, &first, &root.join("Missing.class")),
        None,
    )
    .await
    .unwrap_err();
    assert!(missing.message.contains("absent at this revision"), "{missing}");

    // A server decompile failure names the class and revision.
    *decompiler.answer.lock() = Err("mock decompiler failed".into());
    let failed = ops::vcs::revision_virtual_document(
        &host,
        "main",
        &common::revision_uri(&root, &second, &root.join("Main.java")),
        None,
    )
    .await;
    assert!(failed.is_ok(), "a .java file still opens as text");

    std::fs::write(root.join("Bar.class"), b"version three").unwrap();
    git(&root, &["add", "Bar.class"]);
    git(&root, &["commit", "-m", "three"]);
    let third = git(&root, &["rev-parse", "HEAD"]);
    let failed = ops::vcs::revision_virtual_document(
        &host,
        "main",
        &common::revision_uri(&root, &third, &root.join("Bar.class")),
        None,
    )
    .await
    .unwrap_err();
    assert!(failed.message.contains("Cannot decompile Bar.class at"), "{failed}");
    assert!(failed.message.contains("mock decompiler failed"), "{failed}");
    host.close_project("main");
}

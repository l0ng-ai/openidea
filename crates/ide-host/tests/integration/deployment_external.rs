//! Automatic upload set to Always: files other programs change below an open project reach the
//! default deployment server through the project's watcher.

use crate::common;

use ide_host::Host;
use ide_workspace::settings::SettingsScope;
use std::{path::Path, time::Duration};

async fn wait_for(file: &Path, text: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while std::fs::read_to_string(file).ok().as_deref() != Some(text) {
        assert!(tokio::time::Instant::now() < deadline, "{} never became {text:?}", file.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_changed_outside_the_ide_are_uploaded() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (root, server, prepared) = (base.join("project"), base.join("server"), base.join("prepared"));
    for dir in [&root, &server, &prepared.join("deep/node_modules")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(root.join("a.txt"), "v1").unwrap();
    std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    std::fs::write(prepared.join("deep/b.txt"), "moved").unwrap();
    std::fs::write(prepared.join("deep/c.log"), "ignored").unwrap();
    std::fs::write(prepared.join("deep/node_modules/d.js"), "excluded").unwrap();

    let host = Host::new(common::host_config(&base)).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    for (key, value) in [
        (
            "deployment.servers",
            serde_json::json!([{ "id": "s", "name": "s", "kind": "local", "rootPath": server, "mappings": [{}] }]),
        ),
        ("deployment.defaultServer", serde_json::json!("s")),
        ("deployment.autoUpload", serde_json::json!("always")),
    ] {
        project.settings.set(SettingsScope::Project, key, value).unwrap();
    }

    std::fs::write(root.join("a.txt"), "changed by a tool").unwrap();
    wait_for(&server.join("a.txt"), "changed by a tool").await;

    // A folder moved in brings its files, without the ignored and excluded ones.
    std::fs::rename(&prepared, root.join("moved")).unwrap();
    wait_for(&server.join("moved/deep/b.txt"), "moved").await;
    for dir in ["node_modules", "logs.log"] {
        let dir = root.join(dir);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("e.txt"), "generated").unwrap();
    }
    // Uploaded after that folder, so its files would be there by now.
    std::fs::write(root.join("last.txt"), "last").unwrap();
    wait_for(&server.join("last.txt"), "last").await;
    assert!(!server.join("moved/deep/c.log").exists());
    assert!(!server.join("moved/deep/node_modules").exists());
    assert!(!server.join("node_modules").exists());
    assert!(!server.join("logs.log").exists());
}

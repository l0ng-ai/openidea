//! A folder renamed below an open project: the OS reports the folder, listeners also need its files.

use crate::common;

use ide_core::IdeEvent;
use ide_host::Host;
use ide_workspace::settings::SettingsScope;
use std::{path::PathBuf, sync::Arc, time::Duration};

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_a_folder_reports_its_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    for file in ["src/a.txt", "src/deep/b.txt"] {
        std::fs::write(root.join(file), "x").unwrap();
    }
    let seen: Arc<parking_lot::Mutex<[Vec<PathBuf>; 2]>> = Arc::default();
    let mut config = common::host_config(&base);
    config.sink_for = Box::new({
        let seen = seen.clone();
        move |_| {
            let seen = seen.clone();
            Arc::new(move |event| {
                if let IdeEvent::FsChanged { created, removed, .. } = event {
                    let mut seen = seen.lock();
                    seen[0].extend(created.into_iter().map(PathBuf::from));
                    seen[1].extend(removed.into_iter().map(PathBuf::from));
                }
            })
        }
    });
    let host = Host::new(config);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));

    std::fs::rename(root.join("src"), root.join("moved")).unwrap();
    for (side, folder) in ["moved", "src"].into_iter().enumerate() {
        for file in ["a.txt", "deep/b.txt"] {
            let path = root.join(folder).join(file);
            wait_until(&format!("{folder}/{file}"), || seen.lock()[side].contains(&path)).await;
        }
    }
}

/// Deleting the remote copies stops at a mapped folder, and its files are part of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_a_mapped_folder_keeps_its_deployed_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (root, server) = (base.join("project"), base.join("server"));
    for file in ["src/main.txt", "other/gone.txt"] {
        for dir in [&root, &server] {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), "x").unwrap();
        }
    }
    let host = Host::new(common::host_config(&base)).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    let mappings = ["src", "other"].map(|dir| serde_json::json!({ "local": dir, "deployment": dir }));
    for (key, value) in [
        (
            "deployment.servers",
            serde_json::json!([{ "id": "s", "name": "s", "kind": "local", "rootPath": server, "mappings": mappings }]),
        ),
        ("deployment.defaultServer", serde_json::json!("s")),
        ("deployment.autoUpload", serde_json::json!("always")),
        ("deployment.deleteRemote", serde_json::json!(true)),
    ] {
        project.settings.set(SettingsScope::Project, key, value).unwrap();
    }
    assert!(project.index.wait_idle(Duration::from_secs(20)));

    std::fs::rename(root.join("src"), root.join("src-old")).unwrap();
    // Seen before the next deletion, so that one is handled after it.
    wait_until("the index to follow", || project.index.files_named("main.txt") == [root.join("src-old/main.txt")])
        .await;
    std::fs::remove_file(root.join("other/gone.txt")).unwrap();
    wait_until("the other file to be deleted", || !server.join("other/gone.txt").exists()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(server.join("src/main.txt").exists());
}

/// Only what the OS reported is deleted on the server: files a replaced folder lacks are not, and
/// don't connect to it either (an error for each server that is offline).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replacing_a_folder_does_not_connect_to_the_server() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    for file in ["project/a/old.txt", "project/last.txt", "next/new.txt"] {
        std::fs::create_dir_all(base.join(file).parent().unwrap()).unwrap();
        std::fs::write(base.join(file), "x").unwrap();
    }
    let failed: Arc<parking_lot::Mutex<Vec<String>>> = Arc::default();
    let removed: Arc<parking_lot::Mutex<Vec<PathBuf>>> = Arc::default();
    let mut config = common::host_config(&base);
    config.sink_for = Box::new({
        let (failed, removed) = (failed.clone(), removed.clone());
        move |_| {
            let (failed, gone) = (failed.clone(), removed.clone());
            Arc::new(move |event| match event {
                IdeEvent::Notify { title, .. } => failed.lock().push(title),
                IdeEvent::FsChanged { removed, .. } => gone.lock().extend(removed.into_iter().map(PathBuf::from)),
                _ => {}
            })
        }
    });
    let host = Host::new(config).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    for (key, value) in [
        (
            "deployment.servers",
            serde_json::json!([{ "id": "s", "name": "s", "kind": "sftp", "sshConfig": "missing", "mappings": [{}] }]),
        ),
        ("deployment.defaultServer", serde_json::json!("s")),
        ("deployment.autoUpload", serde_json::json!("onExplicitSave")),
        ("deployment.deleteRemote", serde_json::json!(true)),
    ] {
        project.settings.set(SettingsScope::Project, key, value).unwrap();
    }
    assert!(project.index.wait_idle(Duration::from_secs(20)));

    std::fs::rename(root.join("a"), base.join("a")).unwrap();
    std::fs::rename(base.join("next"), root.join("a")).unwrap();
    #[cfg(target_os = "macos")]
    wait_until("the old file to be reported", || removed.lock().contains(&root.join("a/old.txt"))).await;
    std::fs::remove_file(root.join("last.txt")).unwrap();
    wait_until("the last deletion to fail", || failed.lock().iter().any(|title| title.ends_with("last.txt"))).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(failed.lock().iter().filter(|title| title.starts_with("Delete on server")).count(), 1, "{failed:?}");
}

/// Local History takes a limited number of files per batch: those of a moved folder don't crowd out
/// a file that was edited. (Linux lists the new files while it adds watches: they count there.)
#[cfg(not(target_os = "linux"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_edit_next_to_a_big_renamed_folder_reaches_local_history() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(root.join("a")).unwrap();
    for n in 0..600 {
        std::fs::write(root.join(format!("a/{n}.txt")), "x").unwrap();
    }
    let edited = root.join("z.txt");
    std::fs::write(&edited, "before").unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));

    std::fs::rename(root.join("a"), root.join("b")).unwrap();
    std::fs::write(&edited, "after").unwrap();
    wait_until("the edit in Local History", || project.history.list(&edited).is_ok_and(|list| !list.is_empty())).await;
}

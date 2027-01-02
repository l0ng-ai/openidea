//! A repository folder moved into an open project is registered while the project is open:
//! the folder brings no `.git` event of its own, so the watcher's "created path" is what the
//! rescan has to answer to (the open scan already ran).

use crate::common;

use ide_host::Host;
use std::{path::Path, time::Duration};

fn git_init(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(dir).status();
    assert!(status.is_ok_and(|status| status.success()), "git init in {}", dir.display());
}

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_a_repository_into_the_project_registers_it() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    git_init(&root);
    // Prepared outside the project, as a restored or moved folder would be.
    let prepared = base.join("prepared");
    git_init(&prepared);

    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    // The scan on project open runs in the background: wait for it before moving anything in.
    wait_until("the project's own repository", || project.repos().roots().len() == 1).await;

    std::fs::rename(&prepared, root.join("moved")).unwrap();
    wait_until("the moved repository to be registered", || {
        project.repos().roots().iter().any(|r| r.ends_with("moved"))
    })
    .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn symlinking_and_removing_a_repository_updates_project_roots() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("workspace");
    let external = base.join("external");
    std::fs::create_dir_all(&root).unwrap();
    git_init(&external);

    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    assert!(project.repos().is_empty());

    let link = root.join("linked");
    std::os::unix::fs::symlink(&external, &link).unwrap();
    wait_until("the symlinked repository to be registered", || project.repos().roots() == vec![link.clone()]).await;

    std::fs::remove_file(&link).unwrap();
    wait_until("the removed symlinked repository to be unregistered", || project.repos().is_empty()).await;
}

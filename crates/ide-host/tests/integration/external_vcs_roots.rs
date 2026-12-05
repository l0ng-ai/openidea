//! A window's external worktrees appear as read-only roots with their own changes.
use crate::common;

use ide_host::{Host, ops::vcs};
use std::{path::Path, process::Command};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_worktrees_report_as_roots_and_status_of_their_window() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-b", "main"]);
    std::fs::write(root.join("tracked.txt"), "one\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "initial"]);
    let worktree = base.join("agent-worktree");
    git(&root, &["worktree", "add", "-b", "agent", &worktree.to_string_lossy()]);

    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    host.open_project("other", &root).unwrap();

    let before = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(before[0].root, root.as_path());
    assert!(!before[0].external);

    vcs::vcs_open_external_log(&host, "main", worktree.clone()).await.unwrap();
    std::fs::write(worktree.join("tracked.txt"), "changed in the worktree\n").unwrap();

    // The registering window sees the worktree; another window of the same project does not.
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    let external = roots.iter().find(|r| r.root == worktree.as_path()).unwrap();
    assert!(external.external);
    assert!(!external.unavailable);
    assert_eq!(external.head.as_deref(), Some("agent"));
    assert_eq!(external.branch_root, worktree.as_path());
    let project_root = roots.iter().find(|r| r.root == root.as_path()).unwrap();
    assert!(!project_root.external);
    assert_eq!(project_root.branch_root, root.as_path());
    assert!(vcs::vcs_roots(&host, "other").await.unwrap().iter().all(|r| !r.external));

    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(status.len(), 1);
    assert_eq!(status[0].path.0, worktree.join("tracked.txt"));
    assert!(vcs::vcs_status(&host, "other").await.unwrap().is_empty());

    // A path refresh routes into the worktree; other paths stay outside it.
    let refreshed = vcs::vcs_status_paths(&host, "main", vec![worktree.join("tracked.txt")]).await.unwrap();
    assert_eq!(refreshed.len(), 1);
    let outside = vcs::vcs_status_paths(&host, "main", vec![root.join("tracked.txt")]).await.unwrap();
    assert!(outside.is_empty());

    assert!(vcs::vcs_stashes(&host, "main", Some(worktree.clone())).await.unwrap().is_empty());
    assert!(vcs::vcs_stashes(&host, "other", None).await.unwrap().is_empty());

    // The task ended and removed its worktree: no row, no warning, no error.
    git(&root, &["worktree", "remove", "--force", &worktree.to_string_lossy()]);
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert!(roots.iter().all(|r| r.root != worktree.as_path()));
    assert!(vcs::vcs_status(&host, "main").await.unwrap().is_empty());

    host.close_project("main");
    host.close_project("other");
}

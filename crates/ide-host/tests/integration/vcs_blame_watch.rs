use crate::common;

use ide_host::{Host, ops::vcs};
use std::{path::Path, process::Command, time::Duration};

fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// The revision blame kept for edited text is dropped when the project watcher sees a
/// `.mailmap` change, so the next blame shows the mapped author without a new commit.
#[tokio::test(flavor = "multi_thread")]
async fn a_mailmap_written_outside_the_ide_reaches_the_kept_blame() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-b", "main"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "test@example.com"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    let path = root.join("a.txt");
    std::fs::write(&path, "one\n").unwrap();
    git(&root, &["add", "a.txt"]);
    git(&root, &["commit", "-m", "first"]);
    let mailmap = root.join(".mailmap");
    std::fs::write(&mailmap, "First Name <test@example.com>\n").unwrap();
    let mtime = std::fs::metadata(&mailmap).unwrap().modified().unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    for _ in 0..500 {
        if !project.repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let author = || async {
        vcs::vcs_blame(&host, "main", path.clone(), Some("one\ntwo\n".into()), None).await.unwrap()[0].author.clone()
    };
    assert_eq!(author().await, "First Name");
    // Preserve both metadata stamps so the watcher itself must invalidate the cached author.
    std::fs::write(&mailmap, "Other Name <test@example.com>\n").unwrap();
    std::fs::OpenOptions::new().write(true).open(&mailmap).unwrap().set_modified(mtime).unwrap();
    for _ in 0..200 {
        if author().await == "Other Name" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the kept blame still shows the old author");
}

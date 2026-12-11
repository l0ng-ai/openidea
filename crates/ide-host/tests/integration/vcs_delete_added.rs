//! #7333: Delete of a file that was only added to Git also drops it from the index, as IDEA
//! does, so it does not linger as `AD`; Undo brings the content back without touching the index.

use crate::common;

use ide_host::{Host, Project};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
}

fn repo() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-b", "main"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "test@example.com"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    (temp, base, root)
}

async fn open(base: &Path, root: &Path) -> (Host, Arc<Project>) {
    let host = Host::new(common::host_config(base));
    host.trust.decide(root, true, false).unwrap();
    let project = host.open_project("main", root).unwrap();
    for _ in 0..500 {
        if !project.repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (host, project)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_an_added_file_drops_it_from_the_index_and_undo_keeps_the_index() {
    let (_temp, base, root) = repo();
    std::fs::write(root.join("staged.txt"), "base\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    std::fs::create_dir(root.join("dir")).unwrap();
    std::fs::write(root.join("dir/new file.txt"), "new\n").unwrap();
    std::fs::write(root.join("staged.txt"), "staged\n").unwrap();
    git(&root, &["add", "."]);
    let (host, project) = open(&base, &root).await;

    // What Delete does (`delete_recorded`: the same paths, history, removal and backend hook),
    // without the system Trash `fs_delete_with_undo` moves things to.
    let delete = |path: &Path| {
        let paths = ide_workspace::file_ops::deletion_paths(path).unwrap();
        let undo = project.history.capture_deletion_undo(&paths, 1 << 20);
        if path.is_dir() {
            std::fs::remove_dir_all(path).unwrap()
        } else {
            std::fs::remove_file(path).unwrap()
        }
        project.with_backend_of(path, |b| b.files_deleted(&paths)).unwrap();
        undo
    };
    let undo_dir = delete(&root.join("dir"));
    let undo_staged = delete(&root.join("staged.txt"));
    assert_eq!(git(&root, &["status", "--porcelain"]), "MD staged.txt");

    ide_host::ops::fs::fs_undo_delete(&host, "main", undo_dir).await.unwrap();
    ide_host::ops::fs::fs_undo_delete(&host, "main", undo_staged).await.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("dir/new file.txt")).unwrap(), "new\n");
    // The staged edit stays staged; the added file comes back unversioned.
    assert_eq!(git(&root, &["status", "--porcelain", "-uall"]), "M  staged.txt\n?? \"dir/new file.txt\"");
}

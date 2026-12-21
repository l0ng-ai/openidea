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
    let base = ide_core::canonicalize(temp.path()).unwrap();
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
    let (host, _project) = open(&base, &root).await;

    // Delete Permanently: the same paths, history, removal and backend hook, without the system Trash.
    let delete = |path: PathBuf| ide_host::ops::fs::fs_delete_with_undo(&host, "main", path, Some(true));
    let undo_dir = delete(root.join("dir")).await.unwrap();
    let undo_staged = delete(root.join("staged.txt")).await.unwrap();
    assert_eq!(git(&root, &["status", "--porcelain"]), "MD staged.txt");

    ide_host::ops::fs::fs_undo_delete(&host, "main", undo_dir).await.unwrap();
    ide_host::ops::fs::fs_undo_delete(&host, "main", undo_staged).await.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("dir/new file.txt")).unwrap(), "new\n");
    // The staged edit stays staged; the added file comes back unversioned.
    assert_eq!(git(&root, &["status", "--porcelain", "-uall"]), "M  staged.txt\n?? \"dir/new file.txt\"");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn batch_delete_preserves_history_and_only_drops_successful_additions() {
    use ide_core::RequestId;
    use ide_host::ops::fs::fs_delete_many;

    let (_temp, base, root) = repo();
    git(&root, &["commit", "--allow-empty", "-qm", "base"]);
    let files: Vec<_> = (0..150).map(|i| root.join(format!("file-{i}.txt"))).collect();
    for path in &files {
        std::fs::write(path, "content\n").unwrap();
    }
    git(&root, &["add", "file-0.txt", "file-1.txt"]);
    std::fs::remove_file(&files[1]).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let wrapper = root.join("git-wrapper");
        std::fs::write(
            &wrapper,
            "#!/bin/sh\ncase \"$*\" in *--diff-filter=A*) echo diff >> .git/delete-checks;; esac\nexec git \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(root.join(".openidea")).unwrap();
        std::fs::write(root.join(".openidea/settings.toml"), "[vcs.git]\nexecutable = \"./git-wrapper\"\n").unwrap();
    }
    let (host, project) = open(&base, &root).await;
    host.cancel_request(RequestId(1));
    let cancelled = fs_delete_many(&host, "main", files.clone(), true, RequestId(1)).await.unwrap();
    assert!(cancelled.is_empty());
    assert!(files[0].exists());

    let results = fs_delete_many(&host, "main", files.clone(), true, RequestId(2)).await.unwrap();
    assert_eq!(results.len(), files.len());
    assert!(results[1].is_some());
    assert_eq!(results.iter().flatten().count(), 1);
    assert!(files.iter().all(|p| !p.exists()));
    assert_eq!(git(&root, &["ls-files"]), "file-1.txt");
    for path in [&files[0], &files[149]] {
        let history = project.history.list(path).unwrap();
        assert!(history.iter().any(|e| project.history.content(&e.id).is_ok_and(|s| s == "content\n")));
    }
    #[cfg(unix)]
    assert_eq!(std::fs::read_to_string(root.join(".git/delete-checks")).unwrap(), "diff\n");
}

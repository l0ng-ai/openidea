//! #9582: Rename/Move in the project tree carries Git's index entries along, as `git mv` does.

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

fn init(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["config", "user.name", "Test"]);
    git(root, &["config", "user.email", "test@example.com"]);
    git(root, &["config", "commit.gpgsign", "false"]);
}

async fn open(base: &Path, root: &Path, repos: usize) -> (Host, Arc<Project>) {
    let host = Host::new(common::host_config(base));
    host.trust.decide(root, true, false).unwrap();
    let project = host.open_project("main", root).unwrap();
    for _ in 0..500 {
        if project.repos().all().len() >= repos {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (host, project)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_in_the_project_tree_moves_the_index_entry_within_and_across_repositories() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    let nested = root.join("nested");
    init(&root);
    init(&nested);
    std::fs::write(root.join(".gitignore"), "nested/\n").unwrap();
    std::fs::write(root.join("committed.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    std::fs::write(nested.join("base.txt"), "base\n").unwrap();
    git(&nested, &["add", "."]);
    git(&nested, &["commit", "-qm", "base"]);
    std::fs::write(root.join("added.txt"), "added\n").unwrap();
    std::fs::write(root.join("leaving.txt"), "leaving\n").unwrap();
    git(&root, &["add", "added.txt", "leaving.txt"]);
    let (host, _project) = open(&base, &root, 2).await;

    let rename = |from: &str, to: &str| {
        let (from, to): (PathBuf, PathBuf) = (root.join(from), root.join(to));
        ide_host::ops::fs::fs_rename(&host, "main", from, to)
    };
    rename("committed.txt", "renamed.txt").await.unwrap();
    rename("added.txt", "added2.txt").await.unwrap();
    rename("leaving.txt", "nested/leaving.txt").await.unwrap();
    // Another repository has no index entry to take: the file arrives unversioned, as before.
    assert_eq!(
        git(&root, &["status", "--porcelain", "-uall"]),
        "A  added2.txt\nAD leaving.txt\nR  committed.txt -> renamed.txt"
    );
    assert_eq!(git(&nested, &["status", "--porcelain", "-uall"]), "?? leaving.txt");
    host.close_project("main");
}

/// A Unity asset's `.meta` moves with it, on disk and in the index.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_a_unity_asset_moves_its_meta_in_the_index_too() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    init(&root);
    std::fs::create_dir_all(root.join("Assets")).unwrap();
    std::fs::create_dir_all(root.join("ProjectSettings")).unwrap();
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.62f1\n").unwrap();
    std::fs::write(root.join("Assets/Player.cs"), "class Player {}\n").unwrap();
    std::fs::write(
        root.join("Assets/Player.cs.meta"),
        "fileFormatVersion: 2\nguid: 11111111111111111111111111111111\n",
    )
    .unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let (host, _project) = open(&base, &root, 1).await;
    let (from, to) = (root.join("Assets/Player.cs"), root.join("Assets/Hero.cs"));
    ide_host::ops::fs::fs_rename(&host, "main", from, to).await.unwrap();
    assert_eq!(
        git(&root, &["status", "--porcelain", "-uall"]),
        "R  Assets/Player.cs -> Assets/Hero.cs\nR  Assets/Player.cs.meta -> Assets/Hero.cs.meta"
    );
    host.close_project("main");
}

/// A nested repository owns its files even where the enclosing one still tracks the same path:
/// moving one out does not stage the enclosing repository's old copy under the new name.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_a_file_out_of_a_nested_repository_stages_nothing_in_the_enclosing_one() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::create_dir_all(root.join("web")).unwrap();
    std::fs::write(root.join("web/page.html"), "outer\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let nested = root.join("web");
    init(&nested);
    std::fs::write(nested.join("page.html"), "inner\n").unwrap();
    git(&nested, &["add", "."]);
    git(&nested, &["commit", "-qm", "base"]);
    let (host, _project) = open(&base, &root, 2).await;
    ide_host::ops::fs::fs_rename(&host, "main", nested.join("page.html"), root.join("page.html")).await.unwrap();
    assert_eq!(git(&root, &["diff", "--cached", "--name-status"]), "");
    host.close_project("main");
}

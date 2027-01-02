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
    wait_for_repositories(&project, repos).await;
    (host, project)
}

async fn wait_for_repositories(project: &Project, repos: usize) {
    for _ in 0..500 {
        if project.repos().all().len() >= repos {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_mode_renames_on_disk_without_writing_the_git_index() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::write(root.join("old.txt"), "stage me\n").unwrap();
    git(&root, &["add", "old.txt"]);
    let index = root.join(".git/index");
    let before = std::fs::read(&index).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, false, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    wait_for_repositories(&project, 1).await;
    assert!(!project.is_trusted());
    assert_eq!(project.repos().all().len(), 1);

    ide_host::ops::fs::fs_rename(&host, "main", root.join("old.txt"), root.join("new.txt")).await.unwrap();
    assert!(!root.join("old.txt").exists());
    assert_eq!(std::fs::read_to_string(root.join("new.txt")).unwrap(), "stage me\n");
    assert_eq!(std::fs::read(&index).unwrap(), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_index_move_notifies_without_losing_the_file_move_or_its_undo() {
    use ide_core::{IdeEvent, event::NotifyLevel};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::write(root.join("old.txt"), "stage me\n").unwrap();
    git(&root, &["add", "old.txt"]);
    let index = root.join(".git/index");
    let before = std::fs::read(&index).unwrap();
    let notifications = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let received = notifications.clone();
    let host = Host::new(ide_host::HostConfig {
        sink_for: Box::new(move |_| {
            let received = received.clone();
            Arc::new(move |event| {
                if let IdeEvent::Notify { level: NotifyLevel::Error, title, body } = event {
                    received.lock().push((title, body));
                }
            })
        }),
        ..common::host_config(&base)
    });
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    wait_for_repositories(&project, 1).await;
    let lock = root.join(".git/index.lock");
    std::fs::write(&lock, b"another writer").unwrap();
    let id = ide_host::ops::refactor::refactor_move_files(
        &host,
        "main",
        vec![ide_workspace::FileMove { from: root.join("old.txt").into(), to: root.join("new.txt").into() }],
        ide_core::WorkspaceEdit::default(),
        "Rename".into(),
    )
    .await
    .unwrap();
    assert!(root.join("new.txt").is_file());
    assert_eq!(std::fs::read(&index).unwrap(), before);
    assert!(
        notifications
            .lock()
            .iter()
            .any(|(title, body)| { title == "Could not update version control for the moved files" && body.is_some() })
    );

    std::fs::remove_file(lock).unwrap();
    ide_host::ops::refactor::refactor_undo_file_move(&host, "main", id).await.unwrap();
    assert!(root.join("old.txt").is_file());
    assert!(!root.join("new.txt").exists());
    assert_eq!(git(&root, &["ls-files"]), "old.txt");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_in_the_project_tree_moves_the_index_entry_within_and_across_repositories() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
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
    let base = ide_core::canonicalize(temp.path()).unwrap();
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
    let base = ide_core::canonicalize(temp.path()).unwrap();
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

/// Undo of a project-tree move takes back the index entries that move carried, and only those: a
/// staged file whose name the move reused keeps its entry.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undoing_a_project_tree_move_takes_back_only_the_entries_it_moved() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::write(root.join("committed.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    std::fs::write(root.join("kept.txt"), "kept\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    std::fs::write(root.join("kept.txt"), "staged\n").unwrap();
    git(&root, &["add", "kept.txt"]);
    std::fs::remove_file(root.join("kept.txt")).unwrap();
    std::fs::write(root.join("loose.txt"), "loose\n").unwrap();
    let (host, _project) = open(&base, &root, 1).await;

    let mv = |from: &str, to: &str| {
        let moves = vec![ide_core::FileMove { from: root.join(from).into(), to: root.join(to).into() }];
        ide_host::ops::refactor::refactor_move_files(&host, "main", moves, Default::default(), "Rename".into())
    };
    let renamed = mv("committed.txt", "renamed.txt").await.unwrap();
    let reused = mv("loose.txt", "kept.txt").await.unwrap();
    assert_eq!(
        git(&root, &["diff", "--cached", "--name-status", "-M"]),
        "M\tkept.txt\nR100\tcommitted.txt\trenamed.txt"
    );
    ide_host::ops::refactor::refactor_undo_file_move(&host, "main", reused).await.unwrap();
    ide_host::ops::refactor::refactor_undo_file_move(&host, "main", renamed).await.unwrap();
    assert_eq!(git(&root, &["status", "--porcelain", "-uall"]), "MD kept.txt\n?? loose.txt");
    assert_eq!(git(&root, &["show", ":kept.txt"]), "staged");
    host.close_project("main");
}

/// #9582 as reported: files renamed in the project tree commit as renames, staged content stays
/// staged and unstaged edits stay unstaged, and the commit leaves no changes behind; an edit
/// after it is the only change listed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renamed_files_commit_as_renames_and_leave_no_changes_behind() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::write(root.join("committed.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    std::fs::write(root.join("edited.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    std::fs::write(root.join("added.txt"), "added\n").unwrap();
    git(&root, &["add", "--intent-to-add", "added.txt"]);
    std::fs::write(root.join("edited.txt"), "one\ntwo\nthree\nfour\nstaged\n").unwrap();
    git(&root, &["add", "edited.txt"]);
    std::fs::write(root.join("edited.txt"), "one\ntwo\nthree\nfour\nstaged\nunstaged\n").unwrap();
    let (host, _project) = open(&base, &root, 1).await;

    for (from, to) in [("added.txt", "added2.txt"), ("committed.txt", "renamed.txt"), ("edited.txt", "edited2.txt")] {
        ide_host::ops::fs::fs_rename(&host, "main", root.join(from), root.join(to)).await.unwrap();
    }
    assert_eq!(git(&root, &["show", ":edited2.txt"]), "one\ntwo\nthree\nfour\nstaged");
    assert_eq!(git(&root, &["diff", "--name-only"]), "added2.txt\nedited2.txt");
    let status = ide_host::ops::vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(status.len(), 3, "{status:?}");

    // What the Commit window sends with every file checked: the files with unstaged changes.
    let stage = status.iter().filter(|f| f.unstaged.is_some()).map(|f| f.path.clone()).collect();
    let options = ide_vcs::CommitOptions { stage, ..Default::default() };
    ide_host::ops::vcs::vcs_commit(
        &host,
        "main",
        None,
        "rename".into(),
        options,
        ide_core::RequestId::next(),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    assert_eq!(
        git(&root, &["show", "--format=", "--name-status", "-M", "HEAD"]),
        "A\tadded2.txt\nR054\tedited.txt\tedited2.txt\nR100\tcommitted.txt\trenamed.txt"
    );
    let status = ide_host::ops::vcs::vcs_status(&host, "main").await.unwrap();
    assert!(status.is_empty(), "{status:?}");

    std::fs::write(root.join("renamed.txt"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
    let status = ide_host::ops::vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(status.iter().map(|f| f.rel_path.as_str()).collect::<Vec<_>>(), ["renamed.txt"]);
    host.close_project("main");
}

/// Moving behind a symlink Git does not track leaves the index alone, as on main.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_behind_an_untracked_symlink_leaves_the_index_alone() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    init(&root);
    std::fs::create_dir(root.join("real")).unwrap();
    std::fs::write(root.join("real/keep.txt"), "keep\n").unwrap();
    std::fs::write(root.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    std::os::unix::fs::symlink("real", root.join("link")).unwrap();
    let (host, _project) = open(&base, &root, 1).await;
    let moves = vec![ide_core::FileMove { from: root.join("a.txt").into(), to: root.join("link/a.txt").into() }];
    ide_host::ops::refactor::refactor_move_files(&host, "main", moves, Default::default(), "Move".into())
        .await
        .unwrap();
    assert_eq!(git(&root, &["status", "--porcelain", "-uall"]), " D a.txt\n?? link\n?? real/a.txt");
    host.close_project("main");
}

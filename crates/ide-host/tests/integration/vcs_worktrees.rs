use crate::common;

use ide_core::RequestId;
use ide_host::{Host, Project, ops::vcs};
use std::{path::PathBuf, process::Command, sync::Arc, time::Duration};

fn git(root: &std::path::Path, args: &[&str]) {
    let out = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

async fn wait_for_repos(project: &Arc<Project>, count: usize) {
    for _ in 0..200 {
        if project.repos().all().len() >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("expected {} repositories, found {}", count, project.repos().all().len());
}

struct Fixture {
    host: Host,
    project: Arc<Project>,
    root: PathBuf,
    _temp: tempfile::TempDir,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_sink(Arc::new(ide_core::NullSink)).await
    }

    async fn with_sink(sink: ide_core::SharedSink) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        git(&root, &["init", "-b", "main"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "test@example.com"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        git(&root, &["config", "core.autocrlf", "false"]);
        std::fs::write(root.join("file.txt"), "original\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-m", "original"]);
        let host =
            Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        wait_for_repos(&project, 1).await;
        Self { host, project, root, _temp: temp }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.host.close_project("main");
    }
}

fn setup_script(root: &std::path::Path, unix: &str, windows: &str) -> PathBuf {
    let file = root.join(if cfg!(windows) { "local setup.cmd" } else { "local setup.sh" });
    if cfg!(windows) {
        std::fs::write(&file, format!("@echo off\r\n{}", windows.replace('\n', "\r\n"))).unwrap();
    } else {
        std::fs::write(&file, format!("#!/bin/sh\n{unix}")).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    file
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn command_added_worktree_joins_the_repository_set() {
    let f = Fixture::new().await;
    let linked = f.root.join("linked");
    vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "main".into(), Some("topic".into()), None, None)
        .await
        .unwrap();
    let roots = f.project.repos().roots();
    assert!(roots.contains(&linked), "worktree below the project did not join the repository set: {roots:?}");
    assert_eq!(roots.len(), 2);
    std::fs::write(f.root.join(".worktreeinclude"), ".env\n").unwrap();
    let primary = vcs::vcs_worktree_include(&f.host, "main", Some(f.root.clone())).await.unwrap();
    let include = vcs::vcs_worktree_include(&f.host, "main", Some(linked.clone())).await.unwrap();
    assert!(primary.exists);
    assert!(!include.exists);
    assert_eq!(include.path.into_path_buf(), linked.join(".worktreeinclude"));
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    assert_eq!(roots[0].root, f.root);
    assert_eq!(roots[0].branch_root, f.root);
    assert_eq!(roots[0].head.as_deref(), Some("main"));
    assert_eq!(roots[1].root, linked);
    assert_eq!(roots[1].branch_root, f.root);
    assert_eq!(roots[1].head.as_deref(), Some("topic"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removed_worktree_leaves_the_repository_set() {
    let f = Fixture::new().await;
    let linked = f.root.join("linked");
    vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "main".into(), Some("topic".into()), None, None)
        .await
        .unwrap();
    assert_eq!(f.project.repos().all().len(), 2);
    vcs::vcs_remove_worktree(&f.host, "main", None, linked, false).await.unwrap();
    assert_eq!(f.project.repos().all().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn new_worktree_copies_requested_local_configuration() {
    let f = Fixture::new().await;
    let write = |name: &str, contents: &str| std::fs::write(f.root.join(name), contents).unwrap();
    write(".env.target", "checkout content");
    git(&f.root, &["add", ".env.target"]);
    git(&f.root, &["commit", "-m", "track a destination file"]);
    git(&f.root, &["branch", "older"]);
    git(&f.root, &["rm", ".env.target"]);
    write("old-only.txt", "committed");
    git(&f.root, &["add", "old-only.txt"]);
    git(&f.root, &["commit", "-m", "track another file"]);
    std::fs::create_dir_all(f.root.join(".openidea")).unwrap();
    write(".openidea/settings.toml", "local settings");
    write(".env", "local environment");
    write(".env.secret", "excluded by negated pattern");
    write(".env.staged", "local staged addition");
    write(".env.target", "local collision");
    git(&f.root, &["add", ".env.staged"]);
    write("file.txt", "local edits to a committed file");
    write(".worktreeinclude", ".openidea/settings.toml\n.env*\n!.env.secret\nfile.txt\nold-only.txt\n");

    let linked = f.root.with_file_name("with config");
    let result = vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "older".into(), None, Some(true), None)
        .await
        .unwrap();
    assert_eq!(result.copy_warning, None);
    for (name, contents) in [
        (".openidea/settings.toml", "local settings"),
        (".env", "local environment"),
        (".env.staged", "local staged addition"),
        (".env.target", "checkout content"),
        ("file.txt", "original\n"),
    ] {
        assert_eq!(std::fs::read_to_string(linked.join(name)).unwrap(), contents);
    }
    assert!(!linked.join(".env.secret").exists());
    assert!(!linked.join("old-only.txt").exists());

    let no_copy = f.root.with_file_name("without config");
    vcs::vcs_add_worktree(&f.host, "main", None, no_copy.clone(), "main".into(), Some("opt-out".into()), None, None)
        .await
        .unwrap();
    assert!(!no_copy.join(".env").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn configuration_copy_failure_keeps_the_created_worktree() {
    let f = Fixture::new().await;
    std::fs::create_dir(f.root.join(".worktreeinclude")).unwrap();
    let include = vcs::vcs_worktree_include(&f.host, "main", None).await;
    assert!(matches!(include, Err(err) if err.kind == ide_core::error::ErrorKind::InvalidInput));
    let linked = f.root.with_file_name("still created");
    let result = vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "HEAD".into(), None, Some(true), None)
        .await
        .unwrap();
    assert!(result.copy_warning.is_some_and(|error| error.contains(".worktreeinclude")));
    assert!(linked.join("file.txt").exists());
    assert_eq!(vcs::vcs_worktrees(&f.host, "main", None).await.unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_runs_after_copy_in_the_new_worktree() {
    let f = Fixture::new().await;
    std::fs::write(f.root.join(".worktreeinclude"), ".env\n").unwrap();
    std::fs::write(f.root.join(".env"), "copied contents").unwrap();
    let script = setup_script(
        &f.root,
        "test \"$#\" -eq 1 || exit 11\npwd >setup-cwd.txt\nprintf '%s' \"$1\" >setup-arg.txt\ncat .env >setup-copy.txt\n",
        "if not \"%~2\"==\"\" exit /b 11\ncd >setup-cwd.txt\necho %1>setup-arg.txt\ntype .env >setup-copy.txt\n",
    );
    let linked = f.root.with_file_name("initialized worktree");
    let setup = vcs::WorktreeSetup { script, request: RequestId(1) };
    let result =
        vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "HEAD".into(), None, Some(true), Some(setup))
            .await
            .unwrap();
    assert_eq!(result.copy_warning, None);
    assert_eq!(result.setup_warning, None);
    for name in ["setup-cwd.txt", "setup-arg.txt"] {
        let value = std::fs::read_to_string(linked.join(name)).unwrap();
        assert_eq!(ide_core::canonicalize(value.trim().trim_matches('"')).unwrap(), linked);
    }
    assert_eq!(std::fs::read_to_string(linked.join("setup-copy.txt")).unwrap(), "copied contents");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalid_setup_refuses_creation_and_failed_setup_keeps_the_checkout() {
    let f = Fixture::new().await;
    let linked = f.root.with_file_name("failed setup");
    let setup = vcs::WorktreeSetup { script: f.root.join("does-not-exist"), request: RequestId(1) };
    assert!(
        vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "HEAD".into(), None, None, Some(setup))
            .await
            .is_err()
    );
    assert!(!linked.exists());
    let script = setup_script(&f.root, "echo failed-script >&2\nexit 7\n", "echo failed-script 1>&2\nexit /b 7\n");
    let setup = vcs::WorktreeSetup { script, request: RequestId(2) };
    let result = vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "HEAD".into(), None, None, Some(setup))
        .await
        .unwrap();
    let warning = result.setup_warning.unwrap();
    assert!(warning.contains("code 7") && warning.contains("failed-script"), "{warning}");
    assert!(linked.join("file.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skipping_setup_stops_the_process_and_keeps_the_checkout() {
    let f = Fixture::new().await;
    let script = setup_script(&f.root, "touch started\nsleep 45\n", "echo started>started\n:wait\ngoto wait\n");
    let linked = f.root.with_file_name("skipped setup");
    let request = RequestId(3);
    let setup = vcs::WorktreeSetup { script, request };
    let (result, ()) = tokio::join!(
        vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "HEAD".into(), None, None, Some(setup)),
        async {
            let started = tokio::time::timeout(Duration::from_secs(5), async {
                while !linked.join("started").is_file() {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await;
            f.host.cancel_request(request);
            started.unwrap();
        },
    );
    assert_eq!(result.unwrap().setup_warning, None);
    assert!(linked.join("file.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tagged_worktree_can_be_locked_unlocked_and_pruned() {
    let f = Fixture::new().await;
    // The tag and branch share a short name but point to different commits.
    git(&f.root, &["tag", "release"]);
    let first = vcs::vcs_worktrees(&f.host, "main", None).await.unwrap()[0].head.clone();
    git(&f.root, &["commit", "--allow-empty", "-m", "next"]);
    git(&f.root, &["branch", "release"]);

    let linked = f.root.with_file_name("release copy");
    vcs::vcs_add_worktree(&f.host, "main", None, linked.clone(), "refs/tags/release".into(), None, None, None)
        .await
        .unwrap();
    let list = vcs::vcs_worktrees(&f.host, "main", None).await.unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1].branch, None);
    assert_eq!(list[1].head, first);

    vcs::vcs_set_worktree_locked(&f.host, "main", None, linked.clone(), true).await.unwrap();
    assert!(vcs::vcs_worktrees(&f.host, "main", None).await.unwrap()[1].locked);
    vcs::vcs_prune_worktrees(&f.host, "main", None).await.unwrap();
    assert!(linked.join("file.txt").exists());
    vcs::vcs_set_worktree_locked(&f.host, "main", None, linked.clone(), false).await.unwrap();
    assert!(!vcs::vcs_worktrees(&f.host, "main", None).await.unwrap()[1].locked);

    std::fs::remove_dir_all(&linked).unwrap();
    assert!(vcs::vcs_worktrees(&f.host, "main", None).await.unwrap()[1].prunable);
    vcs::vcs_prune_worktrees(&f.host, "main", None).await.unwrap();
    assert_eq!(vcs::vcs_worktrees(&f.host, "main", None).await.unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watcher_picks_up_a_worktree_added_below_the_project() {
    let f = Fixture::new().await;
    let linked = f.root.join("watched");
    git(&f.root, &["worktree", "add", "watched", "-b", "watched"]);
    wait_for_repos(&f.project, 2).await;
    let roots = f.project.repos().roots();
    assert!(roots.contains(&linked), "watcher did not discover the worktree added below the project: {roots:?}");
}

/// A repository outside the project, so the project's watcher sees none of its changes.
fn external_repo(dir: &std::path::Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.name", "Test"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
    std::fs::write(dir.join("file.txt"), "hello\n").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", "initial"]);
}

/// Maps `worktree` into the project, as Directory Mappings › Add does.
fn map(f: &Fixture, worktree: &std::path::Path) {
    use ide_workspace::settings::SettingsScope;
    f.project.settings.set(SettingsScope::Project, "vcs.mappings.added", serde_json::json!([worktree])).unwrap();
    f.project.refresh_repositories();
    assert!(f.project.repos().roots().contains(&worktree.to_path_buf()));
}

/// The roots `vcs_roots` lists, each with whether it is unavailable and whether it was deleted.
async fn listed(f: &Fixture) -> Vec<(PathBuf, bool, bool)> {
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    roots.into_iter().map(|r| (r.root.into_path_buf(), r.unavailable, r.deleted)).collect()
}

/// Worktrees removed where the project's watcher can't see it are marked deleted in the first answer
/// after it, and are available again when they are created again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removed_worktrees_are_marked_deleted_until_created_again() {
    let f = Fixture::new().await;
    let base = f.root.parent().unwrap().to_path_buf();
    let main = base.join("external-main");
    external_repo(&main);
    let linked = ["wt-a", "wt-b", "wt-c"].map(|name| base.join(name));
    for wt in &linked {
        git(&main, &["worktree", "add", "--detach", wt.to_str().unwrap()]);
    }
    f.project
        .settings
        .set(ide_workspace::settings::SettingsScope::Project, "vcs.mappings.added", serde_json::json!(linked))
        .unwrap();
    f.project.refresh_repositories();
    let [a, b, c] = linked;
    let roots = |gone| {
        [(f.root.clone(), false, false), (a.clone(), gone, gone), (b.clone(), gone, gone), (c.clone(), false, false)]
    };
    assert_eq!(listed(&f).await, roots(false));

    std::fs::write(a.join("file.txt"), "changed\n").unwrap();
    git(&main, &["worktree", "remove", "--force", a.to_str().unwrap()]);
    std::fs::remove_dir_all(&b).unwrap();
    git(&main, &["worktree", "prune", "--expire=now"]);
    assert_eq!(listed(&f).await, roots(true));

    for wt in [&a, &b] {
        git(&main, &["worktree", "add", "--detach", wt.to_str().unwrap()]);
    }
    assert_eq!(listed(&f).await, roots(false));
}

/// Neither `git worktree remove` nor deleting the folder of a worktree found in the project is ever
/// a warning, until the watcher's scan drops it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleted_worktrees_of_the_project_are_never_warned_about() {
    let f = Fixture::new().await;
    let (removed, deleted) = (f.root.join("worktrees/removed"), f.root.join("worktrees/deleted"));
    for wt in [&removed, &deleted] {
        git(&f.root, &["worktree", "add", "--detach", wt.to_str().unwrap()]);
    }
    f.project.refresh_repositories();
    assert_eq!(listed(&f).await.len(), 3);

    git(&f.root, &["worktree", "remove", removed.to_str().unwrap()]);
    std::fs::remove_dir_all(&deleted).unwrap();
    for _ in 0..20 {
        let roots = listed(&f).await;
        assert!(roots.iter().all(|(_, unavailable, deleted)| unavailable == deleted), "{roots:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A mapped worktree whose folder is gone may have been moved without Git, so its mapping needs a
/// look: it is reported until Git no longer registers it, or as long as nothing else is left.
// Windows can't rename a folder whose repository the Git metadata watch holds open.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mapped_worktree_moved_without_git_is_reported() {
    use ide_workspace::settings::SettingsScope;
    let f = Fixture::new().await;
    let base = f.root.parent().unwrap().to_path_buf();
    let (main, linked, moved) = (base.join("external-main"), base.join("feature-x"), base.join("feature-y"));
    external_repo(&main);
    git(&main, &["worktree", "add", "-b", "feature-x", linked.to_str().unwrap()]);
    let added = serde_json::json!(["../feature-x"]);
    f.project.settings.set(SettingsScope::Project, "vcs.mappings.added", added).unwrap();
    f.project.refresh_repositories();
    let roots = |unavailable, deleted| [(f.root.clone(), false, false), (linked.clone(), unavailable, deleted)];

    std::fs::rename(&linked, &moved).unwrap();
    assert_eq!(listed(&f).await, roots(true, false));
    std::fs::rename(&moved, &linked).unwrap();
    assert_eq!(listed(&f).await, roots(false, false));

    std::fs::remove_dir_all(&linked).unwrap();
    git(&main, &["worktree", "prune", "--expire=now"]);
    assert_eq!(listed(&f).await, roots(true, true));
    // Nothing else is left to show.
    std::fs::rename(f.root.join(".git"), f.root.join("git-away")).unwrap();
    assert_eq!(listed(&f).await, [(f.root.clone(), true, false), (linked, true, false)]);
}

/// A worktree removed while the project's watcher couldn't see it stays in `vcs_roots` as
/// unavailable until Retry looks for the repositories again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retry_drops_a_worktree_removed_unseen() {
    let f = Fixture::new().await;
    let base = f.root.parent().unwrap().to_path_buf();
    let main = base.join("external-main");
    let linked = base.join("feature-x");
    external_repo(&main);
    git(&main, &["worktree", "add", "-b", "feature-x", linked.to_str().unwrap()]);
    map(&f, &linked);
    git(&main, &["worktree", "remove", linked.to_str().unwrap()]);
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    assert!(roots.iter().any(|r| r.root.0 == linked && r.unavailable));

    vcs::vcs_refresh_roots(&f.host, "main").await.unwrap();
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    let roots: Vec<_> = roots.iter().map(|r| r.root.0.as_path()).collect();
    assert_eq!(roots, [f.root.as_path()]);
}

/// A mapped worktree on a drive that went away is unreachable, not removed: Retry keeps it, and
/// it is available again once the drive is back.
// Windows can't rename a folder whose repository the Git metadata watch holds open.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retry_keeps_a_worktree_whose_drive_went_away() {
    let f = Fixture::new().await;
    let base = f.root.parent().unwrap().to_path_buf();
    let drive = base.join("drive");
    let main = drive.join("main");
    let linked = drive.join("feature-x");
    external_repo(&main);
    git(&main, &["worktree", "add", "-b", "feature-x", linked.to_str().unwrap()]);
    map(&f, &linked);
    let unplugged = base.join("unplugged");
    std::fs::rename(&drive, &unplugged).unwrap();

    vcs::vcs_refresh_roots(&f.host, "main").await.unwrap();
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    assert!(roots.iter().any(|r| r.root.0 == linked && r.unavailable));

    std::fs::rename(&unplugged, &drive).unwrap();
    let roots = vcs::vcs_roots(&f.host, "main").await.unwrap();
    assert!(roots.iter().any(|r| r.root.0 == linked && !r.unavailable));
}

/// `git worktree add` writes the worktree's gitfile before its gitdir's `commondir` and `HEAD`; a
/// slow git lets the watcher rescan in between and find no repository there yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watcher_picks_up_a_worktree_whose_head_is_written_after_a_rescan() {
    let changes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = changes.clone();
    let sink: ide_core::SharedSink = Arc::new(move |event: ide_core::IdeEvent| {
        if matches!(event, ide_core::IdeEvent::VcsChanged { .. }) {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let f = Fixture::with_sink(sink).await;
    // The watcher reports a batch that rescans only once the rescan is done.
    let next_change = || {
        let (changes, seen) = (changes.clone(), changes.load(std::sync::atomic::Ordering::SeqCst));
        async move {
            for _ in 0..200 {
                if changes.load(std::sync::atomic::Ordering::SeqCst) > seen {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("the watcher reported no change");
        }
    };
    let linked = f.root.join("watched");
    let gitdir = f.root.join(".git/worktrees/watched");
    let registered = next_change();
    std::fs::create_dir_all(&gitdir).unwrap();
    std::fs::write(gitdir.join("gitdir"), format!("{}\n", linked.join(".git").display())).unwrap();
    registered.await;
    let rescanned = next_change();
    std::fs::create_dir_all(&linked).unwrap();
    std::fs::write(linked.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
    rescanned.await;
    assert_eq!(f.project.repos().all().len(), 1, "a gitfile without its gitdir's HEAD is no repository yet");
    std::fs::write(gitdir.join("commondir"), "../..\n").unwrap();
    // As git does: through a lock file.
    std::fs::write(gitdir.join("HEAD.lock"), "ref: refs/heads/main\n").unwrap();
    std::fs::rename(gitdir.join("HEAD.lock"), gitdir.join("HEAD")).unwrap();
    wait_for_repos(&f.project, 2).await;
    assert!(f.project.repos().roots().contains(&linked));
}

impl Fixture {
    async fn open(&self, root: &std::path::Path) {
        self.host.trust.decide(root, true, false).unwrap();
        let project = self.host.open_project("main", root).unwrap();
        wait_for_repos(&project, 1).await;
    }

    fn linked(&self, path: &std::path::Path, branch: &str) {
        git(&self.root, &["worktree", "add", "-b", branch, path.to_str().unwrap()]);
    }

    async fn assert_protected(&self, path: &std::path::Path) {
        for force in [false, true] {
            let error =
                vcs::vcs_remove_worktree(&self.host, "main", None, path.to_path_buf(), force).await.unwrap_err();
            assert_eq!(error.message, "Cannot remove a worktree containing the open project.");
            assert!(path.join("file.txt").exists());
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cannot_remove_the_open_linked_worktree_or_its_ancestor() {
    let f = Fixture::new().await;
    let linked = f.root.with_file_name("front");
    f.linked(&linked, "front");
    let nested = linked.join("src");
    std::fs::create_dir(&nested).unwrap();
    std::fs::write(linked.join("file.txt"), "uncommitted changes\n").unwrap();
    for root in [&linked, &nested] {
        f.open(root).await;
        f.assert_protected(&linked).await;
        assert_eq!(std::fs::read_to_string(linked.join("file.txt")).unwrap(), "uncommitted changes\n");
        // Relative paths must be judged from the same repository as git uses.
        let error = vcs::vcs_remove_worktree(&f.host, "main", None, ".".into(), true).await.unwrap_err();
        assert_eq!(error.message, "Cannot remove a worktree containing the open project.");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sibling_with_a_shared_prefix_and_worktrees_below_the_project_stay_removable() {
    for force in [false, true] {
        let f = Fixture::new().await;
        let linked = f.root.with_file_name("front");
        let sibling = f.root.with_file_name("front-wt");
        f.linked(&linked, "front");
        f.linked(&sibling, "sibling");
        f.open(&sibling).await;
        vcs::vcs_remove_worktree(&f.host, "main", None, linked.clone(), force).await.unwrap();
        assert!(!linked.exists());
        assert!(sibling.exists());

        let below = sibling.join("below");
        f.linked(&below, "below");
        vcs::vcs_remove_worktree(&f.host, "main", Some(sibling.clone()), below.clone(), force).await.unwrap();
        assert!(!below.exists());

        let parent = f.root.parent().unwrap();
        f.open(parent).await;
        vcs::vcs_remove_worktree(&f.host, "main", Some(f.root.clone()), sibling.clone(), force).await.unwrap();
        assert!(!sibling.exists());
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn symlinked_project_root_is_protected() {
    let f = Fixture::new().await;
    let linked = f.root.with_file_name("front");
    f.linked(&linked, "front");
    let alias = f.root.with_file_name("alias");
    std::os::unix::fs::symlink(&linked, &alias).unwrap();
    f.open(&alias).await;
    f.assert_protected(&linked).await;
    f.assert_protected(&alias).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn missing_project_and_worktree_paths_still_use_canonical_ancestors() {
    let f = Fixture::new().await;
    let linked = f.root.with_file_name("front");
    f.linked(&linked, "front");
    let nested = linked.join("src");
    std::fs::create_dir(&nested).unwrap();
    f.open(&nested).await;
    std::fs::remove_dir(&nested).unwrap();
    f.assert_protected(&linked).await;
    std::fs::remove_dir_all(&linked).unwrap();
    for force in [false, true] {
        let error =
            vcs::vcs_remove_worktree(&f.host, "main", Some(f.root.clone()), linked.clone(), force).await.unwrap_err();
        assert_eq!(error.message, "Cannot remove a worktree containing the open project.");
    }
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tmp_alias_is_protected() {
    let f = Fixture::new().await;
    let linked = f.root.with_file_name("front");
    f.linked(&linked, "front");
    f.open(&linked).await;
    // The /tmp -> /private/tmp alias exists only when the fixture lives under
    // /private (macOS canonicalizes $TMPDIR there); other sandboxes have no alias.
    let Some(real) = linked.strip_prefix("/private").ok() else {
        eprintln!("skipping: {linked:?} is not under /private");
        return;
    };
    let alias = std::path::Path::new("/").join(real);
    f.assert_protected(&alias).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_worktree_below_project_repo_is_excluded_until_unmarked_or_attached() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let workspace = base.join("workspace");
    let repo = workspace.join("app");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("Cargo.toml"), "[package]\nname = \"app\"\nversion = \"0.1.0\"\n").unwrap();
    std::fs::write(
        repo.join("src/lib.rs"),
        "pub fn unique_worktree_symbol() -> &'static str { \"unique_worktree_needle\" }\n",
    )
    .unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "commit.gpgsign", "false"]);
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "initial"]);

    // Linked worktree of `repo` placed below `repo` at a custom path (not `.worktrees`).
    let nested = repo.join("topics/feature");
    git(&repo, &["worktree", "add", "-b", "feature", nested.to_str().unwrap()]);
    // Sibling linked worktree outside `repo`, inside the non-repo parent folder `workspace`.
    let sibling = workspace.join("app-sibling");
    git(&repo, &["worktree", "add", "-b", "sibling", sibling.to_str().unwrap()]);

    let host = Host::new(common::host_config(&base));
    host.trust.decide(&repo, true, false).unwrap();
    let project = host.open_project("main", &repo).unwrap();
    wait_for_repos(&project, 2).await;
    assert!(project.index.wait_idle(Duration::from_secs(10)));

    let search = |include_excluded: bool| {
        let host = &host;
        async move {
            let hits = Arc::new(std::sync::Mutex::new(Vec::new()));
            let out = hits.clone();
            let query = serde_json::from_value(serde_json::json!({
                "pattern": "unique_worktree_needle",
                "isRegex": false,
                "caseSensitive": true,
                "wholeWord": false,
                "include": [],
                "exclude": [],
                "scope": { "kind": "project" },
                "maxMatches": 100,
                "includeExcluded": include_excluded
            }))
            .unwrap();
            ide_host::ops::search::search_start(
                host,
                "main",
                RequestId::next(),
                query,
                ide_host::ops::Channel::new(move |event| {
                    if let ide_host::ops::search::SearchEvent::File { file } = event {
                        out.lock().unwrap().push(file.rel_path);
                    }
                }),
            )
            .await
            .unwrap();
            let mut found = hits.lock().unwrap().clone();
            found.sort();
            found
        }
    };

    // Detected as excluded root; skipped in file index, symbol index, and Find in Files.
    assert!(project.roots().excluded_globs().contains(&"/topics/feature".to_owned()));
    let indexed_files: Vec<String> = project.index.find_files("lib.rs", 20).into_iter().map(|m| m.rel_path).collect();
    assert_eq!(indexed_files, vec!["src/lib.rs"]);
    let indexed_syms: Vec<String> = project
        .index
        .find_symbols("unique_worktree_symbol", ide_index::SymbolFilter::All, 20)
        .into_iter()
        .map(|m| m.rel_path)
        .collect();
    assert_eq!(indexed_syms, vec!["src/lib.rs"]);
    assert_eq!(search(false).await, vec!["src/lib.rs"]);
    assert_eq!(search(true).await, vec!["src/lib.rs", "topics/feature/src/lib.rs"]);

    // Adding a worktree below `repo` via VCS command excludes it immediately; removing drops it.
    let live_wt = repo.join("live-worktree");
    vcs::vcs_add_worktree(&host, "main", None, live_wt.clone(), "main".into(), Some("live".into()), None, None)
        .await
        .unwrap();
    assert!(project.roots().excluded_globs().contains(&"/live-worktree".to_owned()));
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    assert_eq!(search(false).await, vec!["src/lib.rs"]);
    vcs::vcs_remove_worktree(&host, "main", None, live_wt, false).await.unwrap();
    assert!(!project.roots().excluded_globs().contains(&"/live-worktree".to_owned()));

    // Unmarking the detected exclusion (Cancel Exclusion) opts the worktree back in.
    ide_host::ops::project::set_settings(
        &host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.unmarked",
        r#"["topics/feature"]"#,
    )
    .unwrap();
    let expected_both = vec!["src/lib.rs".to_owned(), "topics/feature/src/lib.rs".to_owned()];
    let mut after_unmark = Vec::new();
    for _ in 0..100 {
        assert!(project.index.wait_idle(Duration::from_secs(10)));
        after_unmark = project.index.find_files("lib.rs", 20).into_iter().map(|m| m.rel_path).collect();
        after_unmark.sort();
        if after_unmark == expected_both {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(after_unmark, expected_both);
    assert_eq!(search(false).await, expected_both);

    // Clear the unmark so the worktree is excluded again, then verify `attach_workspace` opts it back in.
    ide_host::ops::project::set_settings(
        &host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.unmarked",
        "[]",
    )
    .unwrap();
    for _ in 0..100 {
        assert!(project.index.wait_idle(Duration::from_secs(10)));
        if project.index.find_files("lib.rs", 20).len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(search(false).await, vec!["src/lib.rs"]);
    host.trust.decide(&nested, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&host, "main", &nested).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    let mut after_attach: Vec<String> =
        project.index.find_files("lib.rs", 20).into_iter().map(|m| m.rel_path).collect();
    after_attach.sort();
    assert_eq!(after_attach, expected_both);
    assert_eq!(search(false).await, expected_both);

    // Opening the linked worktree directly as the project root indexes and searches it normally.
    host.close_project("main");
    host.trust.decide(&nested, true, false).unwrap();
    let wt_project = host.open_project("main", &nested).unwrap();
    assert!(wt_project.index.wait_idle(Duration::from_secs(10)));
    assert!(wt_project.roots().excluded_globs().is_empty());
    let wt_files: Vec<String> = wt_project.index.find_files("lib.rs", 20).into_iter().map(|m| m.rel_path).collect();
    assert_eq!(wt_files, vec!["src/lib.rs"]);
    assert_eq!(search(false).await, vec!["src/lib.rs"]);

    // Opening a non-repository parent folder holding `app` and sibling `app-sibling` keeps both indexed.
    host.close_project("main");
    host.trust.decide(&workspace, true, false).unwrap();
    let parent_project = host.open_project("main", &workspace).unwrap();
    assert!(parent_project.index.wait_idle(Duration::from_secs(10)));
    assert!(!parent_project.roots().excluded_globs().contains(&"/app-sibling".to_owned()));
    let parent_found = search(false).await;
    assert!(parent_found.contains(&"app/src/lib.rs".to_owned()), "{parent_found:?}");
    assert!(parent_found.contains(&"app-sibling/src/lib.rs".to_owned()), "{parent_found:?}");
    host.close_project("main");
}

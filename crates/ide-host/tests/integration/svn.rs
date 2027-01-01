//! Subversion working copies through the shared `vcs_*` commands and the
//! `svn_*` ones, against throwaway `svnadmin` repositories (`file://` URLs).
//! Skipped when `svn` or `svnadmin` is not installed.
use crate::common;

use ide_core::CancellationToken;
use ide_host::Host;
use ide_host::ops::{fs, svn, vcs};
use ide_vcs::{ChangeKind, CommitOptions, FileStatus, LogQuery, VcsKind};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

fn which(name: &str) -> Option<PathBuf> {
    let names = [name.to_owned(), format!("{name}.exe")];
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
}

/// Whether svn is installed: skipped locally without it, a failure in CI (`CI` set).
fn have_svn() -> bool {
    have(&["svn", "svnadmin"])
}

/// Whether `tools` are installed, likewise.
fn have(tools: &[&str]) -> bool {
    let missing: Vec<&str> = tools.iter().copied().filter(|t| which(t).is_none()).collect();
    if missing.is_empty() {
        return true;
    }
    // Windows CI runners have no Subversion from a trusted source: the tests skip there.
    if !cfg!(windows) && std::env::var_os("CI").is_some_and(|v| !v.is_empty() && v != "false") {
        panic!("CI must install {missing:?} for the Subversion tests");
    }
    false
}

/// `path` as a `file://` URL, `file:///C:/…` on Windows.
fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
}

pub(crate) struct Fixture {
    _temp: tempfile::TempDir,
    pub(crate) base: PathBuf,
    pub(crate) url: String,
}

/// A configuration folder of svn's for the test (no password stores, nothing remembered), and
/// global settings of the test's host (`<base>/config`) that point svn at it.
fn private_svn_config(base: &Path) {
    let svn = base.join("svn-config");
    std::fs::create_dir_all(&svn).unwrap();
    std::fs::write(svn.join("config"), "[auth]\npassword-stores =\n").unwrap();
    std::fs::write(svn.join("servers"), "[global]\nstore-passwords = no\nstore-auth-creds = no\n").unwrap();
    std::fs::create_dir_all(base.join("config")).unwrap();
    std::fs::write(
        base.join("config/settings.toml"),
        format!("[vcs.svn]\nuseCustomConfigDir = true\nconfigDir = {:?}\n", svn.to_string_lossy()),
    )
    .unwrap();
}

/// A repository with `trunk` and `branches`, and an `svn` that never reads the user's own
/// configuration or stores a login.
pub(crate) fn fixture() -> Option<Fixture> {
    if !have_svn() {
        return None;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    // The hosts below read svn's configuration and logins from here, never ~/.subversion.
    private_svn_config(&base);
    assert!(Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap().success());
    let fixture = Fixture { url: file_url(&base.join("repo")), base, _temp: temp };
    let (trunk, branches) = (format!("{}/trunk", fixture.url), format!("{}/branches", fixture.url));
    fixture.svn(&fixture.base, &["mkdir", "-q", "-m", "layout", &trunk, &branches]);
    Some(fixture)
}

impl Fixture {
    pub(crate) fn svn(&self, cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("svn")
            .args(args)
            .args(["--non-interactive", "--config-dir"])
            .arg(self.base.join("svn-config"))
            .current_dir(cwd)
            .env_remove("LC_ALL")
            .env("LC_MESSAGES", "C")
            .output()
            .unwrap();
        assert!(out.status.success(), "svn {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    pub(crate) fn checkout(&self, name: &str) -> PathBuf {
        let dest = self.base.join(name);
        self.svn(&self.base, &["checkout", "-q", &format!("{}/trunk", self.url), dest.to_str().unwrap()]);
        dest
    }
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..1000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

/// A trusted project at `root`, with its working copy found.
async fn open(base: &Path, root: &Path) -> (Host, Arc<ide_host::Project>) {
    let host = Host::new(common::host_config(base)).with_subversion(false);
    host.trust.decide(root, true, false).unwrap();
    let project = host.open_project("main", root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    (host, project)
}

fn kinds(status: &[FileStatus]) -> Vec<(String, ChangeKind)> {
    let mut out: Vec<_> = status.iter().map(|f| (f.rel_path.clone(), f.unstaged.unwrap())).collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Get from Version Control › Subversion, its progress lines dropped.
async fn checkout(host: &Host, url: String, dest: PathBuf) -> ide_core::IdeResult<()> {
    let channel = ide_host::ops::Channel::new(|_: String| {});
    svn::svn_checkout(host, "main", ide_core::RequestId::next(), url, dest, channel, None, None, None, None).await
}

fn commit_options(paths: &[PathBuf]) -> CommitOptions {
    CommitOptions { stage: paths.iter().cloned().map(Into::into).collect(), ..Default::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn creating_and_copying_files_waits_for_version_control_confirmation() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let original = root.join("tracked.txt");
    std::fs::write(&original, "before").unwrap();
    fx.svn(&root, &["add", "-q", "tracked.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "tracked"]);
    let (host, _) = open(&fx.base, &root).await;
    let empty = root.join("empty.txt");
    let content = root.join("content.txt");
    let copy = root.join("copy.txt");
    fs::fs_create_file(&host, "main", empty.clone()).await.unwrap();
    fs::fs_create_file_bytes(&host, "main", content.clone(), b"text".to_vec().into()).await.unwrap();
    fs::fs_copy(&host, "main", original.clone(), copy.clone()).await.unwrap();
    let rows = kinds(&vcs::vcs_status(&host, "main").await.unwrap());
    assert_eq!(rows, ["content.txt", "copy.txt", "empty.txt"].map(|path| (path.to_owned(), ChangeKind::Untracked)),);
    vcs::vcs_stage(&host, "main", vec![empty, content, copy]).await.unwrap();
    let rows = kinds(&vcs::vcs_status(&host, "main").await.unwrap());
    assert_eq!(rows, ["content.txt", "copy.txt", "empty.txt"].map(|path| (path.to_owned(), ChangeKind::Added)));

    fx.svn(&root, &["delete", "-q", "tracked.txt"]);
    fs::fs_create_file_bytes(&host, "main", original, b"after".to_vec().into()).await.unwrap();
    assert!(
        kinds(&vcs::vcs_status(&host, "main").await.unwrap()).contains(&("tracked.txt".into(), ChangeKind::Modified))
    );
}

/// A committed file or folder deleted in the IDE is removed from Subversion only when the
/// "Remove File from SVN" confirmation accepts it: cancelled, it stays missing (`!`) and a
/// file another program puts back at the same path is clean or modified by its content.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_schedules_the_removal_only_when_confirmed() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    for name in ["same.txt", "changed.txt", "confirmed.txt"] {
        std::fs::write(root.join(name), "base\n").unwrap();
    }
    for dir in ["keep-dir", "remove-dir"] {
        std::fs::create_dir(root.join(dir)).unwrap();
        std::fs::write(root.join(dir).join("inside.txt"), "base\n").unwrap();
    }
    fx.svn(&root, &["add", "-q", "same.txt", "changed.txt", "confirmed.txt", "keep-dir", "remove-dir"]);
    fx.svn(&root, &["commit", "-q", "-m", "files"]);
    let (host, _project) = open(&fx.base, &root).await;
    let delete = |path: PathBuf| ide_host::ops::fs::fs_delete_with_undo(&host, "main", path, Some(true));
    let status = |name: &str| fx.svn(&root, &["status", name]);
    let rows = || async { kinds(&vcs::vcs_status(&host, "main").await.unwrap()) };

    // Cancelled: the deletion is not scheduled.
    delete(root.join("same.txt")).await.unwrap();
    assert_eq!(status("same.txt"), "!       same.txt\n");
    assert!(rows().await.contains(&("same.txt".into(), ChangeKind::Deleted)));
    // Another program generates the same file again: it matches the base and leaves Local Changes.
    std::fs::write(root.join("same.txt"), "base\n").unwrap();
    assert_eq!(status("same.txt"), "");
    assert!(rows().await.iter().all(|(path, _)| path != "same.txt"));

    // Cancelled, then rewritten with other content: modified.
    delete(root.join("changed.txt")).await.unwrap();
    assert_eq!(status("changed.txt"), "!       changed.txt\n");
    std::fs::write(root.join("changed.txt"), "changed\n").unwrap();
    assert_eq!(status("changed.txt"), "M       changed.txt\n");
    assert!(rows().await.contains(&("changed.txt".into(), ChangeKind::Modified)));

    // Accepted: the deletion is scheduled.
    delete(root.join("confirmed.txt")).await.unwrap();
    assert_eq!(status("confirmed.txt"), "!       confirmed.txt\n");
    vcs::vcs_stage(&host, "main", vec![root.join("confirmed.txt")]).await.unwrap();
    assert_eq!(status("confirmed.txt"), "D       confirmed.txt\n");

    // Folders follow the same confirmation.
    delete(root.join("keep-dir")).await.unwrap();
    let kept = status("keep-dir");
    assert!(kept.lines().all(|l| l.starts_with("!       ")), "{kept}");
    assert!(kept.lines().any(|l| l.ends_with("keep-dir/inside.txt")), "{kept}");
    delete(root.join("remove-dir")).await.unwrap();
    vcs::vcs_stage(&host, "main", vec![root.join("remove-dir")]).await.unwrap();
    assert_eq!(status("remove-dir"), "D       remove-dir\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_through_the_shared_commands() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let (host, _project) = open(&fx.base, &root).await;

    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!((roots.len(), roots[0].kind, roots[0].head.as_deref()), (1, VcsKind::Subversion, Some("trunk")));
    // svn reads the test's own configuration, never the user's ~/.subversion.
    let svn_settings = _project.svn.as_ref().unwrap().settings();
    assert_eq!(svn_settings.config_dir, Some(fx.base.join("svn-config")));

    // Add, commit, log.
    let a = root.join("a.txt");
    std::fs::write(&a, "one\n").unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Untracked)]);
    vcs::vcs_stage(&host, "main", vec![a.clone()]).await.unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Added)]);
    let rev = vcs::vcs_commit(
        &host,
        "main",
        None,
        "add a 中文".into(),
        commit_options(std::slice::from_ref(&a)),
        ide_core::RequestId::next(),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    assert_eq!(rev, "2");
    let log = vcs::vcs_log(&host, "main", None, LogQuery { limit: 10, ..Default::default() }).await.unwrap();
    assert_eq!(log.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["add a 中文", "layout"]);
    assert_eq!(vcs::vcs_log_details(&host, "main", None, "2".into()).await.unwrap().message, "add a 中文");
    // What the post-commit checks read of the new revision (they name the root).
    let changes = vcs::vcs_commit_selection_changes(
        &host,
        "main",
        Some(root.clone()),
        vec![rev.clone()],
        ide_core::RequestId::next(),
    )
    .await
    .unwrap();
    assert_eq!(
        changes.iter().map(|c| (c.path.as_str(), c.after.as_deref())).collect::<Vec<_>>(),
        [("a.txt", Some("2"))]
    );

    // New Branch is Create Branch or Tag, then a switch; the widget lists trunk and branches.
    let outcome = vcs::vcs_checkout(&host, "main", None, "feature".into(), true, None, None).await.unwrap();
    assert_eq!(outcome, ide_vcs::CheckoutOutcome::Done);
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("branches/feature"));
    let branches = vcs::vcs_branches(&host, "main", None).await.unwrap();
    let names: Vec<(&str, bool)> = branches.iter().map(|b| (b.name.as_str(), b.current)).collect();
    assert_eq!(names, [("trunk", false), ("branches/feature", true)]);
    vcs::vcs_checkout(&host, "main", None, "trunk".into(), false, None, None).await.unwrap();
    // Review #3 Medium-9: a tag is made on the server; the working copy stays on its line.
    vcs::vcs_checkout(&host, "main", None, "tags/v1".into(), true, None, None).await.unwrap();
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("trunk"));
    assert!(fx.svn(&fx.base, &["list", &format!("{}/tags", fx.url)]).contains("v1/"));

    // Update Project with a conflict, resolved in the merge editor (which stages the result).
    let other = fx.checkout("other");
    std::fs::write(other.join("a.txt"), "theirs\n").unwrap();
    fx.svn(&other, &["commit", "-q", "-m", "theirs"]);
    std::fs::write(&a, "mine\n").unwrap();
    let channel = ide_host::ops::Channel::new(|_: String| {});
    let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
    vcs::vcs_remote(&host, "main", None, ide_core::RequestId::next(), op, channel, None).await.unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Conflicted)]);
    let versions = vcs::vcs_conflict_versions(&host, "main", a.clone()).await.unwrap();
    assert_eq!((versions.ours.as_deref(), versions.theirs.as_deref()), (Some("mine\n"), Some("theirs\n")));
    assert_eq!(versions.base.as_deref(), Some("one\n"));
    assert!(versions.merged.unwrap().contains("<<<<<<< .mine"));
    std::fs::write(&a, "merged\n").unwrap();
    vcs::vcs_stage(&host, "main", vec![a.clone()]).await.unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Modified)]);
    vcs::vcs_commit(
        &host,
        "main",
        None,
        "merged".into(),
        commit_options(std::slice::from_ref(&a)),
        ide_core::RequestId::next(),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();

    // VCS › Subversion: properties, locks, repository info, cleanup.
    svn::svn_set_property_options(&host, "main", a.clone(), "review".into(), Some("yes".into()), false).await.unwrap();
    let props = svn::svn_properties_diff(&host, "main", a.clone()).await.unwrap();
    assert_eq!(props.len(), 1);
    assert_eq!((props[0].name.as_str(), props[0].value.as_deref()), ("review", Some("yes")));
    svn::svn_lock(&host, "main", vec![a.clone()], "editing".into(), false).await.unwrap();
    svn::svn_unlock(&host, "main", vec![a.clone()], false).await.unwrap();
    let info = svn::svn_repository_info(&host, "main", None).await.unwrap();
    assert!(info.url.ends_with("/repo/trunk"), "{}", info.url);
    // What the Working Copies tab shows (issue #7433).
    assert!(info.root_url.ends_with("/repo") && !info.uuid.is_empty(), "{} {}", info.root_url, info.uuid);
    assert_eq!(info.depth, "infinity");
    assert!(info.format.is_none() || info.format.as_deref().is_some_and(|f| f.starts_with("1.")), "{:?}", info.format);
    svn::svn_cleanup(&host, "main", None).await.unwrap();
    assert!(svn::svn_version(&host, "main", String::new()).await.unwrap().version.is_some());
    let fresh = fx.base.join("fresh");
    checkout(&host, format!("{}/trunk", fx.url), fresh.clone()).await.unwrap();
    assert_eq!(std::fs::read_to_string(fresh.join("a.txt")).unwrap(), "merged\n");
    let _ = CancellationToken::new();
}

/// Review #2 P1-11: the image diff of a working copy's file reads it at the revision through
/// Subversion (the command read Git only).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_image_at_a_revision() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let (host, _project) = open(&fx.base, &root).await;
    let png = root.join("pic.png");
    std::fs::write(&png, b"\x89PNG first").unwrap();
    vcs::vcs_stage(&host, "main", vec![png.clone()]).await.unwrap();
    let rev = vcs::vcs_commit(
        &host,
        "main",
        None,
        "pic".into(),
        commit_options(std::slice::from_ref(&png)),
        ide_core::RequestId::next(),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    std::fs::write(&png, b"\x89PNG second").unwrap();
    let image = vcs::vcs_image_at(&host, "main", png.clone(), rev).await.unwrap().unwrap();
    assert_eq!(image, format!("data:image/png;base64,{}", ide_vfs::base64(b"\x89PNG first")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn svn_merge_eligible_revisions_and_revert_revision() {
    let Some(fx) = fixture() else { return };
    let trunk_url = format!("{}/trunk", fx.url);
    let branch_url = format!("{}/branches/feat", fx.url);
    fx.svn(&fx.base, &["copy", "-q", "-m", "branch feat", &trunk_url, &branch_url]);

    let branch_wc = fx.base.join("branch-wc");
    fx.svn(&fx.base, &["checkout", "-q", &branch_url, branch_wc.to_str().unwrap()]);
    std::fs::write(branch_wc.join("feat.txt"), "feature line\n").unwrap();
    fx.svn(&branch_wc, &["add", "-q", "feat.txt"]);
    fx.svn(&branch_wc, &["commit", "-q", "-m", "feat commit"]);

    let root = fx.checkout("wc");
    let (host, _project) = open(&fx.base, &root).await;

    let layout = svn::svn_branch_layout(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert!(layout.branches.iter().any(|b| b.name == "feat" && b.url == branch_url));

    let eligible =
        svn::svn_eligible_revisions(&host, "main", None, branch_url.clone(), None, None, ide_core::RequestId::next())
            .await
            .unwrap();
    assert_eq!(eligible.items.len(), 1);
    assert!(!eligible.has_more);
    assert_eq!(eligible.total, 1);
    assert_eq!(eligible.items[0].message, "feat commit");
    let rev = eligible.items[0].revision;

    let channel = ide_host::ops::Channel::new(|_: String| {});
    let merged = svn::svn_merge(
        &host,
        "main",
        None,
        ide_core::RequestId::next(),
        svn::SvnMergeOptions {
            source_url: branch_url,
            revisions: Some(rev.to_string()),
            reintegrate: false,
            dry_run: false,
            record_only: false,
            ignore_ancestry: false,
            force: false,
            ignore_whitespace: Some("all".into()),
            depth: None,
        },
        channel,
    )
    .await
    .unwrap();
    assert_eq!(merged.added, 1);
    assert!(root.join("feat.txt").exists());

    fx.svn(&root, &["commit", "-q", "-m", "merge feat"]);
    fx.svn(&root, &["update", "-q"]);
    let channel2 = ide_host::ops::Channel::new(|_: String| {});
    let reverted =
        svn::svn_revert_revision(&host, "main", None, ide_core::RequestId::next(), rev + 1, channel2).await.unwrap();
    assert_eq!(reverted.deleted, 1);
    assert!(!root.join("feat.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn svn_wc_ops_ignore_property_diff_cleanup_update_options_and_url() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    fx.svn(&root, &["add", "-q", "a.txt"]);
    fx.svn(&root, &["propset", "-q", "svn:eol-style", "native", "a.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "add a"]);

    let (host, _project) = open(&fx.base, &root).await;
    let a = root.join("a.txt");

    assert!(svn::svn_item_url(&host, "main", a.clone()).await.unwrap().ends_with("/repo/trunk/a.txt"));

    svn::svn_set_property_options(&host, "main", a.clone(), "svn:eol-style".into(), Some("LF".into()), false)
        .await
        .unwrap();
    let diffs = svn::svn_properties_diff(&host, "main", a.clone()).await.unwrap();
    assert_eq!(diffs.len(), 1);
    assert_eq!(
        (diffs[0].name.as_str(), diffs[0].base_value.as_deref(), diffs[0].value.as_deref()),
        ("svn:eol-style", Some("native"), Some("LF"))
    );

    let ignored = root.join("build.log");
    std::fs::write(&ignored, "log\n").unwrap();
    svn::svn_ignore_pattern(&host, "main", ignored.clone(), "*.log".into()).await.unwrap();
    assert!(vcs::vcs_status(&host, "main").await.unwrap().iter().all(|f| f.rel_path != "build.log"));

    // Ignoring a new unversioned directory sets svn:ignore on its versioned parent directory.
    let new_dir = root.join("unversioned-dir");
    std::fs::create_dir_all(&new_dir).unwrap();
    svn::svn_ignore_pattern(&host, "main", new_dir.clone(), "unversioned-dir".into()).await.unwrap();
    assert!(vcs::vcs_status(&host, "main").await.unwrap().iter().all(|f| f.rel_path != "unversioned-dir"));

    let untracked = root.join("scratch.tmp");
    std::fs::write(&untracked, "tmp").unwrap();
    svn::svn_cleanup_options(
        &host,
        "main",
        None,
        svn::SvnCleanupOptions {
            remove_unversioned: true,
            remove_ignored: false,
            include_externals: false,
            vacuum_pristines: false,
        },
    )
    .await
    .unwrap();
    assert!(!untracked.exists());

    let channel = ide_host::ops::Channel::new(|_: String| {});
    let res = svn::svn_update_options(
        &host,
        "main",
        None,
        ide_core::RequestId::next(),
        vec![],
        svn::SvnUpdateOptions {
            revision: Some("HEAD".into()),
            depth: Some(svn::SvnDepth::Infinity),
            set_depth: false,
            ignore_externals: true,
        },
        channel,
    )
    .await
    .unwrap();
    assert!(res.revision.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn svn_changelists_through_the_backend_changelist_commands() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    for name in ["a.txt", "b.txt"] {
        std::fs::write(root.join(name), "base\n").unwrap();
    }
    fx.svn(&root, &["add", "-q", "a.txt", "b.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "base"]);
    // A nested Git repository keeps the IDE's own lists.
    let git = root.join("tool");
    std::fs::create_dir(&git).unwrap();
    assert!(Command::new("git").arg("init").arg("-q").arg(&git).status().unwrap().success());
    std::fs::write(git.join("g.txt"), "g\n").unwrap();
    let (host, project) = open(&fx.base, &root).await;
    until("the nested Git repository", || !project.repos().is_empty()).await;
    let (a, b) = (root.join("a.txt"), root.join("b.txt"));
    let lists = || async {
        let lists = vcs::vcs_backend_changelists(&host, "main", Some(root.clone())).await.unwrap().unwrap();
        lists.into_iter().map(|l| (l.name, l.files.into_iter().map(|f| f.0).collect::<Vec<_>>())).collect::<Vec<_>>()
    };

    // A list made with the svn CLI shows up.
    std::fs::write(&a, "a\n").unwrap();
    std::fs::write(&b, "b\n").unwrap();
    fx.svn(&root, &["changelist", "-q", "from cli", "a.txt"]);
    assert_eq!(lists().await, [("from cli".to_owned(), vec![a.clone()])]);
    assert_eq!(vcs::vcs_backend_changelists(&host, "main", Some(git.clone())).await.unwrap(), None);

    // The Commit window's moves and the backend's renames and deletions use `svn changelist`.
    let id = vcs::vcs_backend_changelist_create(&host, "main", Some(root.clone()), "ui".into(), String::new())
        .await
        .unwrap();
    vcs::vcs_backend_changelist_move(&host, "main", vec![b.clone()], id.clone()).await.unwrap();
    let status = fx.svn(&root, &["status"]);
    assert!(status.contains("--- Changelist 'ui':") && status.contains("b.txt"), "{status}");
    project.with_backend_at(Some(&root), |b| b.edit_changelist(&id, "UI", "")).unwrap();
    assert!(fx.svn(&root, &["status"]).contains("--- Changelist 'UI':"));
    let default = ide_vcs::changelists::DEFAULT_ID.to_owned();
    vcs::vcs_backend_changelist_move(&host, "main", vec![b.clone()], default).await.unwrap();
    assert!(!fx.svn(&root, &["status", "b.txt"]).contains("Changelist"));
    project.with_backend_at(Some(&root), |b| b.delete_changelist("list:from cli")).unwrap();
    assert!(lists().await.is_empty());
    // A Git file is not the working copy's to list.
    assert!(vcs::vcs_backend_changelist_move(&host, "main", vec![git.join("g.txt")], "list:ui".into()).await.is_err());

    // A commit drops the committed file's list.
    fx.svn(&root, &["changelist", "-q", "ui", "a.txt"]);
    vcs::vcs_commit(
        &host,
        "main",
        Some(root.clone()),
        "a".into(),
        commit_options(std::slice::from_ref(&a)),
        ide_core::RequestId::next(),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    assert!(lists().await.is_empty());
}

/// An executable script `name` in `dir` (unix).
#[cfg(unix)]
fn script(dir: &Path, name: &str, text: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    std::fs::write(&path, text).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// A project nobody trusted runs no svn at all, not even the one its own
/// `.openidea/settings.toml` names; trusting it looks for working copies again, with that svn.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_untrusted_project_runs_no_svn() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let log = fx.base.join("runs.log");
    let real = which("svn").unwrap();
    let svn = script(
        &fx.base,
        "project-svn",
        &format!("#!/bin/sh\necho \"$*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), real.display()),
    );
    std::fs::create_dir(root.join(".openidea")).unwrap();
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[vcs.svn]\nexecutable = {:?}\n", svn.to_string_lossy()),
    )
    .unwrap();

    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    let project = host.open_project("main", &root).unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(project.backends().is_empty());
    assert!(vcs::vcs_roots(&host, "main").await.unwrap().is_empty());
    assert!(!log.exists(), "svn ran: {}", std::fs::read_to_string(&log).unwrap_or_default());
    // Get from Version Control in its window checks out with the global settings' svn.
    let fresh = fx.base.join("fresh");
    checkout(&host, format!("{}/trunk", fx.url), fresh.clone()).await.unwrap();
    assert!(fresh.join(".svn").is_dir());
    assert!(
        !log.exists(),
        "the project's svn ran for a checkout: {}",
        std::fs::read_to_string(&log).unwrap_or_default()
    );
    // Settings › Subversion › Test with the project's svn is refused; auto-detection works.
    assert!(svn::svn_version(&host, "main", svn.to_string_lossy().into_owned()).await.is_err());
    assert!(svn::svn_version(&host, "main", String::new()).await.unwrap().version.is_some());
    assert!(!log.exists());

    host.set_project_trust(&root, true, false).await.unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!(roots.iter().map(|r| r.kind).collect::<Vec<_>>(), [VcsKind::Subversion]);
    assert!(std::fs::read_to_string(&log).unwrap().contains("info"), "the project's own svn runs once trusted");
    // Restricted again: nothing of it is reported.
    host.set_project_trust(&root, false, false).await.unwrap();
    until("no working copy", || project.backends().is_empty()).await;
}

/// A running `svnserve`, ended when dropped (also when a test fails).
#[cfg(unix)]
struct Svnserve(std::process::Child);

#[cfg(unix)]
impl Drop for Svnserve {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// `svnserve` on a free port that asks every client for alice / secret.
#[cfg(unix)]
fn serve_with_login(fx: &Fixture) -> (Svnserve, String) {
    let repo = fx.base.join("repo");
    std::fs::write(
        repo.join("conf/svnserve.conf"),
        "[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nrealm = Test\n",
    )
    .unwrap();
    std::fs::write(repo.join("conf/passwd"), "[users]\nalice = secret\n").unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let child = Command::new("svnserve")
        .args([
            "-d",
            "--foreground",
            "--threads",
            "--listen-host",
            "127.0.0.1",
            "--listen-port",
            &port.to_string(),
            "-r",
        ])
        .arg(&repo)
        .spawn()
        .unwrap();
    let started = std::time::Instant::now();
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(started.elapsed() < Duration::from_secs(10), "svnserve did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    (Svnserve(child), format!("svn://127.0.0.1:{port}"))
}

/// Two projects with their own Settings › Subversion: each runs its own svn, and svn's
/// prompts open in the window of the project whose command asked, answered there.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_projects_keep_their_settings_and_prompts() {
    let Some(fx) = fixture() else { return };
    if !have(&["svnserve"]) {
        return;
    }
    let (_server, url) = serve_with_login(&fx);
    let checkout = |name: &str| {
        let dest = fx.base.join(name);
        fx.svn(
            &fx.base,
            &[
                "checkout",
                "-q",
                "--username",
                "alice",
                "--password",
                "secret",
                "--no-auth-cache",
                &format!("{url}/trunk"),
                dest.to_str().unwrap(),
            ],
        );
        dest
    };
    let (one, two) = (checkout("one"), checkout("two"));
    // Project one runs its svn through a wrapper of its own.
    let log = fx.base.join("one.log");
    let real = which("svn").unwrap();
    let wrapper = script(
        &fx.base,
        "one-svn",
        &format!("#!/bin/sh\necho \"$*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), real.display()),
    );
    for (root, settings) in [
        (
            &one,
            format!(
                "[vcs.svn]\nexecutable = {:?}\nuseCustomConfigDir = true\nconfigDir = {:?}\n",
                wrapper.to_string_lossy(),
                fx.base.join("cfg-one").to_string_lossy()
            ),
        ),
        (
            &two,
            format!(
                "[vcs.svn]\nuseCustomConfigDir = true\nconfigDir = {:?}\n",
                fx.base.join("cfg-two").to_string_lossy()
            ),
        ),
    ] {
        std::fs::create_dir(root.join(".openidea")).unwrap();
        fx.svn(root, &["propset", "-q", "svn:ignore", ".openidea", "."]);
        std::fs::write(root.join(".openidea/settings.toml"), settings).unwrap();
    }
    for name in ["cfg-one", "cfg-two"] {
        std::fs::create_dir(fx.base.join(name)).unwrap();
        std::fs::write(fx.base.join(name).join("config"), "[auth]\npassword-stores =\n").unwrap();
        std::fs::write(fx.base.join(name).join("servers"), "[global]\nstore-passwords = no\nstore-auth-creds = no\n")
            .unwrap();
    }

    // Each window's prompts, answered as a user there would.
    type Asked = Arc<parking_lot::Mutex<Vec<(String, String)>>>;
    let asked: Asked = Arc::default();
    let mut config = common::host_config(&fx.base);
    let seen = asked.clone();
    config.sink_for = Box::new(move |window: &str| {
        let (seen, window) = (seen.clone(), window.to_owned());
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Askpass { id, prompt, .. } = event {
                seen.lock().push((window.clone(), prompt.clone()));
                let answer = if prompt.contains("username") { "alice" } else { "secret" };
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(20));
                    ide_host::svn::answer_prompt(id, Some(answer.into()));
                });
            }
        })
    });
    let host = Host::new(config).with_subversion(true);
    for (window, root) in [("w1", &one), ("w2", &two)] {
        host.trust.decide(root, true, false).unwrap();
        let project = host.open_project(window, root).unwrap();
        until("the working copy", || !project.backends().is_empty()).await;
    }
    let ran_before = std::fs::read_to_string(&log).unwrap_or_default().lines().count();
    assert!(ran_before > 0, "project one's svn found its working copy");

    let update = |window: &'static str| {
        let channel = ide_host::ops::Channel::new(|_: String| {});
        let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
        vcs::vcs_remote(&host, window, None, ide_core::RequestId::next(), op, channel, None)
    };
    update("w2").await.unwrap();
    let prompts = asked.lock().clone();
    assert!(!prompts.is_empty() && prompts.iter().all(|(w, _)| w == "w2"), "{prompts:?}");
    assert_eq!(
        std::fs::read_to_string(&log).unwrap_or_default().lines().count(),
        ran_before,
        "project two used its own svn"
    );
    asked.lock().clear();
    update("w1").await.unwrap();
    let prompts = asked.lock().clone();
    assert!(!prompts.is_empty() && prompts.iter().all(|(w, _)| w == "w1"), "{prompts:?}");
    assert!(
        std::fs::read_to_string(&log).unwrap().lines().any(|l| l.starts_with("update")),
        "project one used its wrapper"
    );
}

fn git_init(dir: &Path) {
    assert!(Command::new("git").arg("init").arg("-q").arg(dir).status().unwrap().success());
}

/// A folder that is both a Git repository and an svn working copy is reported once, as Git;
/// a Git repository inside a working copy keeps its own files.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_and_svn_in_one_folder_or_nested() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    git_init(&root.join("tool"));
    std::fs::write(root.join("tool/g.txt"), "g\n").unwrap();
    std::fs::write(root.join("s.txt"), "s\n").unwrap();
    let (host, project) = open(&fx.base, &root).await;
    until("the nested Git repository", || !project.repos().is_empty()).await;
    let mut roots: Vec<(VcsKind, String)> = vcs::vcs_roots(&host, "main")
        .await
        .unwrap()
        .into_iter()
        .map(|r| (r.kind, r.root.0.file_name().unwrap().to_string_lossy().into_owned()))
        .collect();
    roots.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(roots, [(VcsKind::Git, "tool".to_owned()), (VcsKind::Subversion, "wc".to_owned())]);
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    let mut rows: Vec<String> =
        status.iter().map(|f| f.path.0.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/")).collect();
    rows.sort();
    let rows: Vec<&str> = rows.iter().map(String::as_str).collect();
    assert!(rows.contains(&"s.txt") && rows.contains(&"tool/g.txt"), "{rows:?}");
    assert!(!rows.contains(&"tool"), "the Git repository is no unversioned folder of the working copy: {rows:?}");

    // Both in one folder.
    let both = fx.checkout("both");
    git_init(&both);
    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&both, true, false).unwrap();
    let project = host.open_project("both", &both).unwrap();
    until("the Git repository", || !project.repos().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let kinds: Vec<VcsKind> = vcs::vcs_roots(&host, "both").await.unwrap().into_iter().map(|r| r.kind).collect();
    assert_eq!(kinds, [VcsKind::Git]);
}

/// A working copy inside a Git project's folder is found, as a nested Git repository is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_inside_a_git_project() {
    let Some(fx) = fixture() else { return };
    let root = fx.base.join("gitproject");
    std::fs::create_dir(&root).unwrap();
    git_init(&root);
    // Not `vendor/`: dependency folders are skipped, for nested Git repositories too.
    fx.svn(&root, &["checkout", "-q", &format!("{}/trunk", fx.url), "parts"]);
    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    assert_eq!(project.backends()[0].root(), root.join("parts"));
}

/// Importing a module checked out elsewhere: its working copy is known at once, without a build
/// sync or reopening the project, and forgotten when the module is removed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_imported_module_is_a_root_of_its_own_at_once() {
    use ide_workspace::settings::SettingsScope;
    let Some(fx) = fixture() else { return };
    let (wc, module) = (fx.checkout("wc"), fx.checkout("module"));
    let (host, project) = open(&fx.base, &wc).await;
    for p in [&wc, &module] {
        std::fs::write(p.join("pom.xml"), "<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>").unwrap();
    }
    let known = || project.backends().iter().any(|b| b.root() == module);
    assert!(!known());
    for (key, value) in [
        ("projectStructure.contentRoots", module.clone()),
        ("languages.java.maven.linkedProjects", module.join("pom.xml")),
    ] {
        let set = |list: &[PathBuf]| {
            let value = serde_json::to_string(list).unwrap();
            ide_host::ops::project::set_settings(&host, "main", SettingsScope::Project, key, &value).unwrap();
        };
        set(&[value]);
        until(&format!("{key}: the module's working copy"), known).await;
        set(&[]);
        until(&format!("{key}: no working copy of the removed module"), || !known()).await;
    }
}

/// Review #3 Medium-10: a Git project in an unversioned folder of a checkout is the Git
/// repository's alone; the whole checkout was a root of it too, its files the project's changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_git_project_in_an_unversioned_folder_of_a_checkout() {
    let Some(fx) = fixture() else { return };
    let wc = fx.checkout("wc");
    std::fs::write(wc.join("main.txt"), "m\n").unwrap();
    fx.svn(&wc, &["add", "-q", "main.txt"]);
    let root = wc.join("mygit");
    std::fs::create_dir(&root).unwrap();
    git_init(&root);
    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the Git repository", || !project.repos().is_empty()).await;
    project.refresh_backends();
    assert!(
        project.backends().is_empty(),
        "{:?}",
        project.backends().iter().map(|b| b.root().to_owned()).collect::<Vec<_>>()
    );
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert!(!status.iter().any(|f| f.path.0.ends_with("main.txt")), "{status:?}");
}

/// Review of #7266: a refresh of a folder with a checkout of its own below it refreshes that
/// checkout's rows too (they dropped out: no path was its own).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_refresh_includes_a_nested_working_copy() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    std::fs::create_dir(root.join("sub")).unwrap();
    std::fs::write(root.join("sub/s.txt"), "s\n").unwrap();
    fx.svn(&root, &["add", "-q", "sub"]);
    fx.svn(&root, &["commit", "-q", "-m", "a folder"]);
    let inner = root.join("sub/inner");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/trunk", fx.url), inner.to_str().unwrap()]);
    fx.svn(&root, &["propset", "-q", "svn:ignore", "inner", "sub"]);
    std::fs::write(inner.join("sub/s.txt"), "s\nchanged\n").unwrap();
    let (host, project) = open(&fx.base, &root).await;
    until("both working copies", || project.backends().len() == 2).await;
    let rows = vcs::vcs_status_paths(&host, "main", vec![root.join("sub")]).await.unwrap();
    assert!(rows.iter().any(|f| f.path.0 == inner.join("sub/s.txt")), "{rows:?}");
}

/// The project tree's Delete leaves a file missing until the confirmation schedules it; its
/// Undo brings the file back and takes the deletion back, keeping the restored content. (Review A4.)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undo_of_a_delete_takes_the_deletion_back() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let file = root.join("notes.txt");
    std::fs::write(&file, "base\n").unwrap();
    std::fs::create_dir(root.join("docs")).unwrap();
    std::fs::write(root.join("docs/a.txt"), "a\n").unwrap();
    std::fs::write(root.join("docs/b.txt"), "b\n").unwrap();
    fx.svn(&root, &["add", "-q", "notes.txt", "docs"]);
    fx.svn(&root, &["commit", "-q", "-m", "notes"]);
    std::fs::write(&file, "edited before the delete\n").unwrap();
    let (host, _project) = open(&fx.base, &root).await;

    // Delete Permanently: the same paths, history, removal and backend hook, without the system Trash.
    let delete = |path: PathBuf| ide_host::ops::fs::fs_delete_with_undo(&host, "main", path, Some(true));
    let undo = delete(file.clone()).await.unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("notes.txt".into(), ChangeKind::Deleted)]);
    ide_host::ops::fs::fs_undo_delete(&host, "main", undo).await.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "edited before the delete\n");
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("notes.txt".into(), ChangeKind::Modified)]);
    assert!(fx.svn(&root, &["status", "notes.txt"]).starts_with('M'), "no longer scheduled for deletion");

    // A folder: every file in it comes back, none scheduled for deletion.
    let undo = delete(root.join("docs")).await.unwrap();
    assert!(fx.svn(&root, &["status", "docs"]).lines().all(|l| l.starts_with("!       ")));
    ide_host::ops::fs::fs_undo_delete(&host, "main", undo).await.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("docs/b.txt")).unwrap(), "b\n");
    assert_eq!(fx.svn(&root, &["status", "docs"]), "", "the folder is as committed");

    // Review #3 High-4: a file just added and one just moved keep their schedule; the Undo used to
    // leave them unversioned and the move's source deleted (a commit would delete it on the server).
    let added = root.join("added.txt");
    std::fs::write(&added, "new\n").unwrap();
    fx.svn(&root, &["add", "-q", "added.txt"]);
    fx.svn(&root, &["move", "-q", "docs/a.txt", "moved.txt"]);
    let before = kinds(&vcs::vcs_status(&host, "main").await.unwrap());
    for path in [added.clone(), root.join("moved.txt")] {
        let undo = delete(path.clone()).await.unwrap();
        ide_host::ops::fs::fs_undo_delete(&host, "main", undo).await.unwrap();
        assert!(path.is_file());
    }
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), before);
    let status = fx.svn(&root, &["status"]);
    assert!(status.contains("A       added.txt") && status.contains("A  +    moved.txt"), "{status}");
}

/// In a project with a Git repository and a working copy, a working copy that cannot report
/// its changes does not hide the Git ones, and the window is told once. (Review A13.)
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_that_cannot_report_is_told() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    git_init(&root.join("tool"));
    std::fs::write(root.join("tool/g.txt"), "g\n").unwrap();
    // svn as the project has it: fails `status` once told to.
    let broken = fx.base.join("broken");
    let real = which("svn").unwrap();
    let svn = script(
        &fx.base,
        "flaky-svn",
        &format!(
            "#!/bin/sh\nif [ -e '{}' ] && [ \"$1\" = status ]; then echo 'svn: E155036: format too old' >&2; exit 1; fi\nexec '{}' \"$@\"\n",
            broken.display(),
            real.display()
        ),
    );
    std::fs::create_dir(root.join(".openidea")).unwrap();
    fx.svn(&root, &["propset", "-q", "svn:ignore", ".openidea\ntool", "."]);
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[vcs.svn]\nexecutable = {:?}\n", svn.to_string_lossy()),
    )
    .unwrap();

    let told: Arc<parking_lot::Mutex<Vec<String>>> = Arc::default();
    let mut config = common::host_config(&fx.base);
    let seen = told.clone();
    config.sink_for = Box::new(move |_: &str| {
        let seen = seen.clone();
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Notify { title, .. } = event {
                seen.lock().push(title);
            }
        })
    });
    let host = Host::new(config).with_subversion(false);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    until("the Git repository", || !project.repos().is_empty()).await;

    // A change of the working copy, read while it still answers.
    std::fs::write(root.join("w.txt"), "w\n").unwrap();
    std::fs::write(root.join("gone.txt"), "g\n").unwrap();
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert!(status.iter().any(|f| f.path.0.ends_with("w.txt")), "{status:?}");
    // A row a refresh of its path then drops (the file went) does not come back below.
    std::fs::remove_file(root.join("gone.txt")).unwrap();
    let scoped = vcs::vcs_status_paths(&host, "main", vec![root.join("gone.txt")]).await.unwrap();
    assert!(scoped.is_empty(), "{scoped:?}");
    std::fs::write(&broken, "").unwrap();
    for _ in 0..3 {
        let status = vcs::vcs_status(&host, "main").await.unwrap();
        assert!(status.iter().any(|f| f.path.0.ends_with("tool/g.txt")), "{status:?}");
        // Review of #7266: its rows stay while it cannot answer (they vanished).
        assert!(status.iter().any(|f| f.path.0.ends_with("w.txt")), "{status:?}");
        assert!(!status.iter().any(|f| f.path.0.ends_with("gone.txt")), "{status:?}");
    }
    let told = told.lock().clone();
    assert_eq!(told.iter().filter(|t| t.starts_with("Changes of ")).count(), 1, "{told:?}");
    // Review #2 P1-17: a refresh of the working copy's own paths fails (its rows stay), one of
    // the Git repository's paths alone does not.
    let err = vcs::vcs_status_paths(&host, "main", vec![root.join("a.txt")]).await.unwrap_err();
    assert!(err.message.contains("E155036"), "{err:?}");
    let git = vcs::vcs_status_paths(&host, "main", vec![root.join("tool/g.txt")]).await.unwrap();
    assert!(git.iter().any(|f| f.path.0.ends_with("tool/g.txt")), "{git:?}");
}

/// Get from Version Control › Subversion reports svn's progress line by line, and its Cancel
/// stops a checkout the server holds up. (Review A7, F3.)
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkout_reports_progress_and_can_be_cancelled() {
    let Some(fx) = fixture() else { return };
    if !have(&["svnserve"]) {
        return;
    }
    let seed = fx.checkout("seed");
    for name in ["a.txt", "b.txt"] {
        std::fs::write(seed.join(name), "x\n").unwrap();
    }
    fx.svn(&seed, &["add", "-q", "a.txt", "b.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "files"]);
    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    let lines: Arc<parking_lot::Mutex<Vec<String>>> = Arc::default();
    let seen = lines.clone();
    let channel = ide_host::ops::Channel::new(move |line: String| seen.lock().push(line));
    let dest = fx.base.join("fresh");
    svn::svn_checkout(
        &host,
        "main",
        ide_core::RequestId::next(),
        format!("{}/trunk", fx.url),
        dest.clone(),
        channel,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let lines = lines.lock().clone();
    assert!(lines.iter().any(|l| l.ends_with("a.txt")) && lines.iter().any(|l| l.ends_with("b.txt")), "{lines:?}");

    // A server that stops answering: Cancel returns at once.
    std::fs::write(fx.base.join("repo/conf/svnserve.conf"), "[general]\nanon-access = read\n").unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let server = Svnserve(
        Command::new("svnserve")
            .args([
                "-d",
                "--foreground",
                "--threads",
                "--listen-host",
                "127.0.0.1",
                "--listen-port",
                &port.to_string(),
                "-r",
            ])
            .arg(fx.base.join("repo"))
            .spawn()
            .unwrap(),
    );
    let started = std::time::Instant::now();
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(started.elapsed() < Duration::from_secs(10), "svnserve did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    let pid = server.0.id().to_string();
    assert!(Command::new("kill").args(["-STOP", &pid]).status().unwrap().success());
    let request = ide_core::RequestId::next();
    let host = Arc::new(host);
    let running = {
        let host = host.clone();
        let channel = ide_host::ops::Channel::new(|_: String| {});
        let url = format!("svn://127.0.0.1:{port}/trunk");
        let dest = fx.base.join("stuck");
        tokio::spawn(async move {
            svn::svn_checkout(&host, "main", request, url, dest, channel, None, None, None, None).await
        })
    };
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let started = std::time::Instant::now();
    host.cancel_request(request);
    let result = tokio::time::timeout(Duration::from_secs(20), running).await;
    let _ = Command::new("kill").args(["-CONT", &pid]).status();
    drop(server);
    let err = result.expect("cancel stops the checkout").unwrap().unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled, "{err:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
}

/// What `smoke/svn.test.ts` checks, through `openidea-server`'s protocol (in-memory, as
/// `tests/rpc.rs` does) so that CI's Rust job runs it: the server finds the working copy of a
/// trusted project and lists, commits and logs it with svn non-interactive. (Review T2.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_working_copy_through_the_server_protocol() {
    use ide_host::rpc::{self, Dispatcher, Invoke};
    use serde_json::{Value, json};

    struct Client;
    impl ide_jsonrpc::Handler for Client {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
            Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
        }
    }
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let slot = Arc::new(std::sync::OnceLock::new());
    let sink_peer = slot.clone();
    // As openidea-server builds its host: svn without prompts.
    let host = Arc::new(
        Host::new(ide_host::HostConfig {
            sink_for: Box::new(move |w| rpc::event_sink(sink_peer.clone(), Some(w.to_owned()))),
            ..common::host_config(&fx.base)
        })
        .with_subversion(false),
    );
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(rpc::serve(host.clone(), Dispatcher::standard(), slot, sr, sw));
    let (cr, cw) = tokio::io::split(client_io);
    let peer = ide_jsonrpc::Peer::connect(cr, cw, Arc::new(Client));
    let _: Value = peer.request("initialize", json!({ "version": rpc::PROTOCOL_VERSION }), None).await.unwrap();
    let invoke = |cmd: &str, args: Value| {
        let call = Invoke { window: "main".into(), cmd: cmd.into(), args };
        let peer = &peer;
        async move { peer.request::<_, Value>("invoke", call, None).await.map_err(rpc::error_from_reply) }
    };

    invoke("open_project", json!({ "path": root })).await.unwrap();
    invoke("project_trust_set", json!({ "path": root, "trusted": true, "folder": false })).await.unwrap();
    let mut kinds = Value::Null;
    for _ in 0..500 {
        kinds = invoke("vcs_roots", json!({})).await.unwrap();
        if kinds.as_array().is_some_and(|r| !r.is_empty()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(kinds[0]["kind"], "subversion", "{kinds}");
    assert_eq!(invoke("vcs_branch_info", json!({ "repo": null })).await.unwrap()["head"], "trunk");

    let notes = root.join("notes.txt");
    std::fs::write(&notes, "first\n").unwrap();
    let status = invoke("vcs_status", json!({})).await.unwrap();
    assert_eq!(status[0]["relPath"], "notes.txt");
    assert_eq!(status[0]["unstaged"], "untracked");
    let options = json!({ "amend": false, "signOff": false, "author": null, "runHooks": true, "stage": [notes] });
    let commit = json!({
        "repo": null, "message": "Add notes", "options": options, "request": 1, "onOutput": { "$channel": 1 },
    });
    let revision = invoke("vcs_commit", commit).await.unwrap();
    assert_eq!(revision, "2");
    assert_eq!(invoke("vcs_status", json!({})).await.unwrap(), json!([]));
    let query = json!({ "branch": null, "path": null, "author": null, "text": null, "skip": 0, "limit": 10 });
    let log = invoke("vcs_log", json!({ "repo": null, "query": query })).await.unwrap();
    let summaries: Vec<&str> = log.as_array().unwrap().iter().filter_map(|c| c["summary"].as_str()).collect();
    assert_eq!(summaries, ["Add notes", "layout"]);
}

/// Review #2 asked: Lock and Unlock of files in two working copies (a checkout nested in the
/// project's), run in the first file's working copy, lock both (svn takes targets of several
/// working copies in one command).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lock_and_unlock_across_working_copies() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    fx.svn(&root, &["add", "-q", "a.txt", "b.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "a and b"]);
    let nested = root.join("nested");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/trunk", fx.url), nested.to_str().unwrap()]);
    fx.svn(&root, &["propset", "-q", "svn:ignore", "nested", "."]);
    let (host, project) = open(&fx.base, &root).await;
    until("both working copies", || project.backends().len() == 2).await;
    let (a, b) = (root.join("a.txt"), nested.join("b.txt"));
    svn::svn_lock(&host, "main", vec![a.clone(), b.clone()], "both".into(), false).await.unwrap();
    let locked = |wc: &Path, name: &str| fx.svn(wc, &["status", name]);
    assert!(locked(&root, "a.txt").starts_with("     K"), "{}", locked(&root, "a.txt"));
    assert!(locked(&nested, "b.txt").starts_with("     K"), "{}", locked(&nested, "b.txt"));
    svn::svn_unlock(&host, "main", vec![a, b], false).await.unwrap();
    assert_eq!((locked(&root, "a.txt"), locked(&nested, "b.txt")), (String::new(), String::new()));
}

/// Review #3 Medium-6: a rename or move in the project tree (`refactor_move_files`) and its Undo
/// reach the working copy, as `fs_rename` does: svn records the move, so history follows the file
/// (it saw a missing file and an unversioned one).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_tree_move_and_its_undo_reach_the_working_copy() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    fx.svn(&root, &["add", "-q", "a.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "a"]);
    let (host, _project) = open(&fx.base, &root).await;
    let moves = vec![ide_core::FileMove { from: root.join("a.txt").into(), to: root.join("b.txt").into() }];
    let id = ide_host::ops::refactor::refactor_move_files(&host, "main", moves, Default::default(), "Rename".into())
        .await
        .unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("b.txt".into(), ChangeKind::Renamed)]);
    ide_host::ops::refactor::refactor_undo_file_move(&host, "main", id).await.unwrap();
    assert!(root.join("a.txt").is_file());
    assert_eq!(fx.svn(&root, &["status"]), "", "back as committed");
}

/// A working copy with `.openidea` (where the shelf is kept) ignored, and committed files.
fn shelf_fixture(fx: &Fixture, files: &[(&str, &[u8])]) -> PathBuf {
    let root = fx.checkout("wc");
    fx.svn(&root, &["propset", "-q", "svn:ignore", ".openidea", "."]);
    for (name, bytes) in files {
        std::fs::write(root.join(name), bytes).unwrap();
        fx.svn(&root, &["add", "-q", name]);
    }
    fx.svn(&root, &["commit", "-q", "-m", "base"]);
    root
}

/// Issue #7433: Shelve Changes in a Subversion working copy saves text, binary and property
/// changes, added and deleted files, and rolls them back; Unshelve puts them back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shelve_and_unshelve_in_a_working_copy() {
    let Some(fx) = fixture() else { return };
    let files: &[(&str, &[u8])] =
        &[("a.txt", b"one\n"), ("gone.txt", b"bye\n"), ("pic.bin", b"\0\x01\x02"), ("prop.txt", b"p\n")];
    let root = shelf_fixture(&fx, files);
    let (host, _project) = open(&fx.base, &root).await;
    let path = |name: &str| root.join(name);
    std::fs::write(path("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(path("new.txt"), "new\n").unwrap();
    fx.svn(&root, &["add", "-q", "new.txt"]);
    fx.svn(&root, &["rm", "-q", "gone.txt"]);
    std::fs::write(path("pic.bin"), b"\0\x03\x04\x05").unwrap();
    fx.svn(&root, &["propset", "-q", "review", "yes", "prop.txt"]);
    let changed = fx.svn(&root, &["status"]);

    // An unversioned file is not in the patch: shelving it is refused and nothing is reverted.
    std::fs::write(path("loose.txt"), "loose\n").unwrap();
    let refused = vcs::vcs_shelve(&host, "main", "loose".into(), vec![path("a.txt"), path("loose.txt")]).await;
    assert!(refused.unwrap_err().message.contains("loose.txt"));
    assert_eq!(std::fs::read_to_string(path("a.txt")).unwrap(), "one\ntwo\n");
    std::fs::remove_file(path("loose.txt")).unwrap();

    let selected: Vec<PathBuf> = ["a.txt", "new.txt", "gone.txt", "pic.bin", "prop.txt"].map(path).to_vec();
    let entry = vcs::vcs_shelve(&host, "main", "work".into(), selected).await.unwrap();
    assert_eq!(fx.svn(&root, &["status"]), "", "rolled back");
    assert!(!path("new.txt").exists(), "an added file is gone from disk");
    assert_eq!(std::fs::read_to_string(path("a.txt")).unwrap(), "one\n");
    assert_eq!(std::fs::read_to_string(path("gone.txt")).unwrap(), "bye\n");
    assert_eq!(std::fs::read(path("pic.bin")).unwrap(), b"\0\x01\x02");

    let shelves = vcs::vcs_shelves(&host, "main").await.unwrap();
    assert_eq!(shelves.len(), 1);
    assert_eq!(shelves[0].repo.as_deref(), Some(root.as_path()));
    let mut names: Vec<_> = shelves[0].files.iter().map(|f| (f.path.as_str(), f.kind)).collect();
    names.sort_by_key(|(path, _)| *path);
    assert_eq!(
        names,
        [
            ("a.txt", ChangeKind::Modified),
            ("gone.txt", ChangeKind::Deleted),
            ("new.txt", ChangeKind::Added),
            ("pic.bin", ChangeKind::Modified),
            ("prop.txt", ChangeKind::Modified),
        ]
    );

    // The shelved diff: the base, and the base with the shelved hunks applied.
    let diff = vcs::vcs_shelf_diff(&host, "main", entry.id.clone()).await.unwrap();
    let sides = |name: &str| {
        let file = diff.iter().find(|f| f.path == name).unwrap();
        (file.before.clone(), file.after.clone())
    };
    assert_eq!(sides("a.txt"), (Some("one\n".into()), Some("one\ntwo\n".into())));
    assert_eq!(sides("new.txt"), (Some(String::new()), Some("new\n".into())));
    assert_eq!(sides("gone.txt"), (Some("bye\n".into()), Some(String::new())));
    assert_eq!(sides("pic.bin"), (None, None));

    let outcome = vcs::vcs_unshelve(&host, "main", entry.id, true, None).await.unwrap();
    assert!(outcome.conflicts.is_empty(), "{outcome:?}");
    let mut applied = outcome.applied.clone();
    applied.sort();
    assert_eq!(applied, ["a.txt", "gone.txt", "new.txt", "pic.bin", "prop.txt"]);
    assert_eq!(fx.svn(&root, &["status"]), changed, "every change is back, the added file scheduled again");
    assert_eq!(std::fs::read_to_string(path("a.txt")).unwrap(), "one\ntwo\n");
    assert_eq!(std::fs::read(path("pic.bin")).unwrap(), b"\0\x03\x04\x05");
    assert_eq!(fx.svn(&root, &["propget", "review", "prop.txt"]).trim(), "yes");
    assert!(vcs::vcs_shelves(&host, "main").await.unwrap().is_empty(), "removed from the shelf");
}

/// Unshelving onto a conflicting local edit reports the file and keeps it on the shelf.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unshelve_onto_a_conflicting_edit() {
    let Some(fx) = fixture() else { return };
    let root = shelf_fixture(&fx, &[("a.txt", b"one\n"), ("b.txt", b"b\n")]);
    let (host, _project) = open(&fx.base, &root).await;
    let (a, b) = (root.join("a.txt"), root.join("b.txt"));
    std::fs::write(&a, "one\ntwo\n").unwrap();
    std::fs::write(&b, "b\nmore\n").unwrap();
    let entry = vcs::vcs_shelve(&host, "main", "work".into(), vec![a.clone(), b.clone()]).await.unwrap();
    std::fs::write(&a, "mine\n").unwrap();

    let outcome = vcs::vcs_unshelve(&host, "main", entry.id.clone(), true, None).await.unwrap();
    assert_eq!((outcome.applied, outcome.conflicts), (vec!["b.txt".to_owned()], vec!["a.txt".to_owned()]));
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "mine\n", "the local edit is kept");
    assert_eq!(std::fs::read_to_string(&b).unwrap(), "b\nmore\n");
    let shelves = vcs::vcs_shelves(&host, "main").await.unwrap();
    assert_eq!(shelves.len(), 1, "a conflict keeps the shelved changes");
    assert_eq!(shelves[0].files.len(), 2);
}

/// Subversion › Update File / Update Directory (issue #7433): `svn update` of the selected
/// paths only, each in its own working copy; a Git repository refuses it.
#[tokio::test]
async fn update_selected_paths_of_two_working_copies() {
    let Some(fx) = fixture() else { return };
    let seed = fx.checkout("seed");
    std::fs::create_dir(seed.join("dir")).unwrap();
    for name in ["a.txt", "c.txt", "dir/b.txt"] {
        std::fs::write(seed.join(name), "one\n").unwrap();
    }
    fx.svn(&seed, &["add", "-q", "a.txt", "c.txt", "dir"]);
    fx.svn(&seed, &["commit", "-q", "-m", "seed"]);
    let project_root = fx.base.join("project");
    std::fs::create_dir(&project_root).unwrap();
    let trunk = format!("{}/trunk", fx.url);
    for name in ["boot", "antd"] {
        fx.svn(&fx.base, &["checkout", "-q", &trunk, project_root.join(name).to_str().unwrap()]);
    }
    let (boot, antd) = (project_root.join("boot"), project_root.join("antd"));
    for name in ["a.txt", "c.txt", "dir/b.txt"] {
        std::fs::write(seed.join(name), "two\n").unwrap();
    }
    fx.svn(&seed, &["commit", "-q", "-m", "two"]);

    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&project_root, true, false).unwrap();
    let project = host.open_project("main", &project_root).unwrap();
    until("both working copies", || project.backends().len() == 2).await;
    let update = |repo: &Path, paths: Vec<PathBuf>| {
        let channel = ide_host::ops::Channel::new(|_: String| {});
        let op = vcs::RemoteOp::UpdateFiles { paths };
        vcs::vcs_remote(&host, "main", Some(repo.to_path_buf()), ide_core::RequestId::next(), op, channel, None)
    };
    let updated_files = |report: Option<vcs::RemoteOpReport>| match report {
        Some(vcs::RemoteOpReport::Update(report)) => report.updated_files,
        _ => panic!("no update report"),
    };
    // A file and a folder of one working copy, one file of the other.
    assert_eq!(updated_files(update(&boot, vec![boot.join("a.txt"), boot.join("dir")]).await.unwrap()), 2);
    assert_eq!(updated_files(update(&antd, vec![antd.join("c.txt")]).await.unwrap()), 1);
    assert_eq!(updated_files(update(&antd, vec![antd.join("c.txt")]).await.unwrap()), 0, "already up to date");
    let read = |path: PathBuf| std::fs::read_to_string(path).unwrap();
    assert_eq!(
        [read(boot.join("a.txt")), read(boot.join("dir/b.txt")), read(boot.join("c.txt"))],
        ["two\n", "two\n", "one\n"],
        "only the selected paths of boot"
    );
    assert_eq!(
        [read(antd.join("c.txt")), read(antd.join("a.txt")), read(antd.join("dir/b.txt"))],
        ["two\n", "one\n", "one\n"],
        "only the selected file of antd"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn incoming_wc_info_branch_layout_compare_switch_and_restricted_mode() {
    let Some(fx) = fixture() else { return };
    let wc1 = fx.checkout("wc1");
    std::fs::write(wc1.join("a.txt"), "v1\n").unwrap();
    fx.svn(&wc1, &["add", "-q", "a.txt"]);
    fx.svn(&wc1, &["commit", "-q", "-m", "initial"]);

    // Second WC commits an incoming change while wc1 stays behind.
    let wc2 = fx.checkout("wc2");
    std::fs::write(wc2.join("a.txt"), "v2\n").unwrap();
    fx.svn(&wc2, &["commit", "-q", "-m", "remote update"]);

    // Create a branch & a custom branch container on the server.
    let trunk_url = format!("{}/trunk", fx.url);
    let feat_url = format!("{}/branches/feat", fx.url);
    fx.svn(&fx.base, &["copy", "-q", "-m", "create feat", &trunk_url, &feat_url]);
    let custom_exp_url = format!("{}/custom-branches/exp", fx.url);
    fx.svn(&fx.base, &["mkdir", "-q", "--parents", "-m", "custom exp", &custom_exp_url]);

    let (host, _project) = open(&fx.base, &wc1).await;

    // 1. svn_incoming sees remote change to a.txt with revision/author/timestamp metadata.
    let incoming = svn::svn_incoming(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert_eq!(incoming.iter().map(|c| c.rel_path.as_str()).collect::<Vec<_>>(), vec!["a.txt"]);
    assert!(incoming[0].revision.is_some());
    assert!(incoming[0].time_ms > 0.0);

    // 2. svn_working_copy_info returns info for all SVN roots in the project.
    let infos = svn::svn_working_copy_info(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert_eq!(infos.len(), 1);
    assert_eq!(infos[0].url, trunk_url);
    assert_eq!(infos[0].repository_root, fx.url);
    assert_eq!(infos[0].depth, "infinity");

    // 3. svn_branch_layout picks up auto branches, and respects explicit per-root branch_configurations
    // (propagated to Backend::branches / VCS branches popup as well).
    let auto_layout = svn::svn_branch_layout(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert!(auto_layout.branches.iter().any(|b| b.name == "feat"));

    let cfg_json = serde_json::json!({
        wc1.display().to_string(): {
            "trunkUrl": trunk_url.clone(),
            "branchLocations": [format!("{}/custom-branches", fx.url)]
        }
    });
    host.project("main")
        .unwrap()
        .settings
        .set(ide_workspace::settings::SettingsScope::Project, "vcs.svn.branchConfigurations", cfg_json)
        .unwrap();
    let cfg_layout = svn::svn_branch_layout(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert_eq!(cfg_layout.branches.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), vec!["exp"]);
    let backend_branches = vcs::vcs_branches(&host, "main", None).await.unwrap();
    assert!(backend_branches.iter().any(|b| b.name == "custom-branches/exp"));

    // 4. svn_switch_url switches wc1 to branches/feat, commits a file, and svn_compare_with_url detects it.
    let reached = svn::svn_switch_url(
        &host,
        "main",
        ide_core::RequestId::next(),
        None,
        feat_url.clone(),
        None,
        Some(svn::SvnDepth::Infinity),
        Some(true),
    )
    .await
    .unwrap();
    assert!(reached.is_some());
    assert_eq!(
        svn::svn_working_copy_info(&host, "main", ide_core::RequestId::next(), None).await.unwrap()[0].url,
        feat_url
    );

    std::fs::write(wc1.join("branch.txt"), "branch\n").unwrap();
    fx.svn(&wc1, &["add", "-q", "branch.txt"]);
    fx.svn(&wc1, &["commit", "-q", "-m", "branch file"]);
    let diff = svn::svn_compare_with_url(&host, "main", ide_core::RequestId::next(), None, trunk_url.clone(), None)
        .await
        .unwrap();
    assert!(diff.iter().any(|e| e.path == "branch.txt"));

    // Comparing a single locally-modified file against an equal branch URL reports it.
    std::fs::write(wc1.join("branch.txt"), "branch local edit\n").unwrap();
    let file_diff = svn::svn_compare_with_url(
        &host,
        "main",
        ide_core::RequestId::next(),
        None,
        feat_url.clone(),
        Some(wc1.join("branch.txt")),
    )
    .await
    .unwrap();
    assert!(file_diff.iter().any(|e| e.path == "branch.txt" && e.item == "modified"), "{file_diff:?}");
    fx.svn(&wc1, &["revert", "-q", "branch.txt"]);

    // Switched descendant sharing parent `.svn` appears in svn_working_copy_info(None).
    fx.svn(&fx.base, &["mkdir", "-q", "-m", "sub", &format!("{trunk_url}/sub")]);
    fx.svn(&wc1, &["switch", "-q", "--ignore-ancestry", &feat_url]);
    fx.svn(&fx.base, &["mkdir", "-q", "-m", "feat sub", &format!("{feat_url}/sub")]);
    fx.svn(&wc1, &["update", "-q"]);
    let sub_dir = wc1.join("sub");
    svn::svn_switch_url(
        &host,
        "main",
        ide_core::RequestId::next(),
        Some(sub_dir.clone()),
        format!("{trunk_url}/sub"),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    let all_infos = svn::svn_working_copy_info(&host, "main", ide_core::RequestId::next(), None).await.unwrap();
    assert!(
        all_infos.iter().any(|i| i.root == sub_dir.display().to_string() && i.is_switched),
        "expected switched descendant in wc info: {all_infos:?}"
    );

    // 5. Restricted Mode rejects all 5 commands with ErrorKind::Unavailable.
    let untrusted_wc = fx.checkout("wc-untrusted");
    let untrusted_host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    untrusted_host.open_project("restricted", &untrusted_wc).unwrap();
    for err in [
        svn::svn_incoming(&untrusted_host, "restricted", ide_core::RequestId::next(), None).await.unwrap_err(),
        svn::svn_working_copy_info(&untrusted_host, "restricted", ide_core::RequestId::next(), None).await.unwrap_err(),
        svn::svn_branch_layout(&untrusted_host, "restricted", ide_core::RequestId::next(), None).await.unwrap_err(),
        svn::svn_compare_with_url(&untrusted_host, "restricted", ide_core::RequestId::next(), None, trunk_url, None)
            .await
            .unwrap_err(),
        svn::svn_switch_url(
            &untrusted_host,
            "restricted",
            ide_core::RequestId::next(),
            None,
            feat_url,
            None,
            None,
            None,
        )
        .await
        .unwrap_err(),
        // The Subversion tool window's commands (review of #8212, M11).
        svn::svn_incoming_revisions(&untrusted_host, "restricted", ide_core::RequestId::next(), true)
            .await
            .unwrap_err(),
        svn::svn_revisions_between(
            &untrusted_host,
            "restricted",
            ide_core::RequestId::next(),
            untrusted_wc.clone(),
            1,
            2,
        )
        .await
        .unwrap_err(),
        svn::svn_upgrade(
            &untrusted_host,
            "restricted",
            ide_core::RequestId::next(),
            untrusted_wc.clone(),
            "1.8".into(),
        )
        .await
        .unwrap_err(),
    ] {
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable, "{err:?}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_browser_export_checkout_options_and_restricted_mode() {
    let Some(fx) = fixture() else { return };
    let wc = fx.checkout("wc");
    std::fs::write(wc.join("readme.txt"), "rev2\n").unwrap();
    fx.svn(&wc, &["add", "-q", "readme.txt"]);
    fx.svn(&wc, &["commit", "-q", "-m", "add readme"]);
    std::fs::write(wc.join("readme.txt"), "rev3\n").unwrap();
    std::fs::create_dir_all(wc.join("sub")).unwrap();
    std::fs::write(wc.join("sub/nested.txt"), "nested\n").unwrap();
    fx.svn(&wc, &["add", "-q", "sub"]);
    fx.svn(&wc, &["commit", "-q", "-m", "update readme and add sub"]);

    let (host, _project) = open(&fx.base, &wc).await;
    let trunk = format!("{}/trunk", fx.url);

    // 1. Browse list, remote log, cat at revision 2 and HEAD.
    let entries = svn::svn_list_url(&host, "main", ide_core::RequestId::next(), trunk.clone(), None).await.unwrap();
    assert_eq!(
        entries.iter().map(|e| (e.name.as_str(), e.kind.as_str())).collect::<Vec<_>>(),
        vec![("sub", "dir"), ("readme.txt", "file")]
    );
    let log =
        svn::svn_remote_log(&host, "main", ide_core::RequestId::next(), trunk.clone(), None, Some(10)).await.unwrap();
    assert_eq!(log[0].summary, "update readme and add sub");
    let text_head = svn::svn_cat_url(&host, "main", ide_core::RequestId::next(), format!("{trunk}/readme.txt"), None)
        .await
        .unwrap();
    assert_eq!(text_head, "rev3\n");
    let text_r2 =
        svn::svn_cat_url(&host, "main", ide_core::RequestId::next(), format!("{trunk}/readme.txt"), Some("2".into()))
            .await
            .unwrap();
    assert_eq!(text_r2, "rev2\n");

    // 2. Export with depth=files into a clean folder.
    let exp_dir = fx.base.join("exported");
    let lines = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let seen = lines.clone();
    svn::svn_export(
        &host,
        "main",
        ide_core::RequestId::next(),
        trunk.clone(),
        exp_dir.clone(),
        Some("2".into()),
        Some(svn::SvnDepth::Files),
        Some(true),
        Some(false),
        ide_host::ops::Channel::new(move |line: String| seen.lock().push(line)),
    )
    .await
    .unwrap();
    assert!(!exp_dir.join(".svn").exists());
    assert_eq!(std::fs::read_to_string(exp_dir.join("readme.txt")).unwrap(), "rev2\n");
    assert!(!exp_dir.join("sub").exists());
    assert!(!lines.lock().is_empty());

    // 3. Checkout with explicit revision and depth=files.
    let co_dir = fx.base.join("co-r2-files");
    svn::svn_checkout(
        &host,
        "main",
        ide_core::RequestId::next(),
        trunk.clone(),
        co_dir.clone(),
        ide_host::ops::Channel::new(|_: String| {}),
        Some("2".into()),
        Some(svn::SvnDepth::Files),
        Some(true),
        None,
    )
    .await
    .unwrap();
    assert!(co_dir.join(".svn").exists());
    assert_eq!(std::fs::read_to_string(co_dir.join("readme.txt")).unwrap(), "rev2\n");
    assert!(!co_dir.join("sub").exists());

    // 4. Remote mutations succeed in trusted project.
    let tags_url = format!("{}/tags", fx.url);
    assert!(
        svn::svn_remote_mkdir(&host, "main", ide_core::RequestId::next(), tags_url.clone(), "mkdir tags".into())
            .await
            .unwrap()
            .is_some()
    );
    let tag_v1 = format!("{tags_url}/v1");
    assert!(
        svn::svn_remote_copy(
            &host,
            "main",
            ide_core::RequestId::next(),
            trunk.clone(),
            tag_v1.clone(),
            Some("3".into()),
            "tag v1".into(),
        )
        .await
        .unwrap()
        .is_some()
    );
    assert!(
        svn::svn_remote_delete(&host, "main", ide_core::RequestId::next(), tag_v1.clone(), "delete v1".into())
            .await
            .unwrap()
            .is_some()
    );

    // 5. Restricted Mode rejects remote mutations (`mkdir`/`copy`/`delete`) in untrusted window.
    let untrusted_dir = fx.base.join("untrusted");
    std::fs::create_dir_all(&untrusted_dir).unwrap();
    let untrusted_host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    untrusted_host.open_project("restricted", &untrusted_dir).unwrap();
    let mkdir_err = svn::svn_remote_mkdir(
        &untrusted_host,
        "restricted",
        ide_core::RequestId::next(),
        format!("{}/blocked", fx.url),
        "blocked".into(),
    )
    .await
    .unwrap_err();
    assert_eq!(mkdir_err.kind, ide_core::error::ErrorKind::Unavailable, "{mkdir_err:?}");
    assert!(mkdir_err.message.contains("Restricted Mode"), "{mkdir_err:?}");
    let copy_err = svn::svn_remote_copy(
        &untrusted_host,
        "restricted",
        ide_core::RequestId::next(),
        trunk,
        tag_v1.clone(),
        None,
        "blocked".into(),
    )
    .await
    .unwrap_err();
    assert_eq!(copy_err.kind, ide_core::error::ErrorKind::Unavailable, "{copy_err:?}");
    let del_err =
        svn::svn_remote_delete(&untrusted_host, "restricted", ide_core::RequestId::next(), tags_url, "blocked".into())
            .await
            .unwrap_err();
    assert_eq!(del_err.kind, ide_core::error::ErrorKind::Unavailable, "{del_err:?}");
}

/// Update Project in two working copies (issue #7433): the console gets svn's own output for
/// each, the files it changed and the revision reached, not only a summary line.
#[tokio::test]
async fn update_output_of_two_working_copies() {
    let Some(fx) = fixture() else { return };
    let seed = fx.checkout("seed");
    for name in ["a.txt", "gone.txt"] {
        std::fs::write(seed.join(name), "one\n").unwrap();
    }
    fx.svn(&seed, &["add", "-q", "a.txt", "gone.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "seed"]);
    let project_root = fx.base.join("project");
    std::fs::create_dir(&project_root).unwrap();
    let trunk = format!("{}/trunk", fx.url);
    for name in ["boot", "antd"] {
        fx.svn(&fx.base, &["checkout", "-q", &trunk, project_root.join(name).to_str().unwrap()]);
    }
    std::fs::write(seed.join("a.txt"), "two\n").unwrap();
    std::fs::write(seed.join("new.txt"), "new\n").unwrap();
    fx.svn(&seed, &["add", "-q", "new.txt"]);
    fx.svn(&seed, &["rm", "-q", "gone.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "two"]);

    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&project_root, true, false).unwrap();
    let project = host.open_project("main", &project_root).unwrap();
    until("both working copies", || project.backends().len() == 2).await;
    for name in ["boot", "antd"] {
        let lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = lines.clone();
        let channel = ide_host::ops::Channel::new(move |line: String| sink.lock().unwrap().push(line));
        let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
        let repo = Some(project_root.join(name));
        vcs::vcs_remote(&host, "main", repo, ide_core::RequestId::next(), op, channel, None).await.unwrap();
        let lines = lines.lock().unwrap().clone();
        let changed: Vec<&str> = lines
            .iter()
            .filter_map(|l| {
                l.split_once(char::is_whitespace).filter(|(code, _)| code.len() == 1).map(|(_, p)| p.trim())
            })
            .map(|p| p.rsplit(['/', '\\']).next().unwrap())
            .collect();
        assert!(lines.iter().any(|l| l.starts_with("Updating ")), "{name}: {lines:?}");
        for file in ["a.txt", "new.txt", "gone.txt"] {
            assert!(changed.contains(&file), "{name}: {file} in {lines:?}");
        }
        assert!(lines.last().is_some_and(|l| l.starts_with("Updated to revision ")), "{name}: {lines:?}");
    }
}

/// Get from VCS › Subversion › SVN Checkout Options (issue #7433): checking out into a folder
/// that already has a file of the working copy leaves a tree conflict without `--force`; with
/// it, as IntelliJ's checkout passes, the file stays as a local change. The flow asks for the
/// repository root first.
#[tokio::test]
async fn checkout_into_a_folder_with_files_needs_force() {
    let Some(fx) = fixture() else { return };
    let seed = fx.checkout("seed");
    std::fs::write(seed.join("a.txt"), "one\n").unwrap();
    fx.svn(&seed, &["add", "-q", "a.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "seed"]);
    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    let trunk = format!("{}/trunk", fx.url);

    let root = svn::svn_url_repository_root(&host, "main", ide_core::RequestId::next(), trunk.clone()).await.unwrap();
    assert_eq!(root, fx.url);

    let dest = fx.base.join("existing");
    std::fs::create_dir(&dest).unwrap();
    std::fs::write(dest.join("a.txt"), "local\n").unwrap();
    std::fs::write(dest.join("notes.txt"), "mine\n").unwrap();
    let run = |force: Option<bool>| {
        let channel = ide_host::ops::Channel::new(|_: String| {});
        let (url, dest) = (trunk.clone(), dest.clone());
        svn::svn_checkout(&host, "main", ide_core::RequestId::next(), url, dest, channel, None, None, None, force)
    };
    run(None).await.unwrap();
    let status = fx.svn(&dest, &["status"]);
    assert!(status.lines().any(|l| l.contains('C') && l.ends_with("a.txt")), "a tree conflict: {status}");
    std::fs::remove_dir_all(dest.join(".svn")).unwrap();
    run(Some(true)).await.unwrap();
    assert!(dest.join(".svn").exists());
    assert_eq!(std::fs::read_to_string(dest.join("a.txt")).unwrap(), "local\n");
    assert_eq!(std::fs::read_to_string(dest.join("notes.txt")).unwrap(), "mine\n");
    let status = fx.svn(&dest, &["status"]);
    assert!(status.lines().any(|l| l.starts_with('M') && l.ends_with("a.txt")), "{status}");
    assert!(status.lines().any(|l| l.starts_with('?') && l.ends_with("notes.txt")), "{status}");
}

/// Update Info (issue #7433): an update's report keeps what svn did to each file, as IntelliJ's
/// Update Info tree groups it (updated, created, deleted, merged, merged with conflicts), and the
/// revisions before and after.
#[tokio::test]
async fn update_report_keeps_each_files_action() {
    let Some(fx) = fixture() else { return };
    let seed = fx.checkout("seed");
    for name in ["a.txt", "gone.txt", "merge.txt", "conflict.txt"] {
        std::fs::write(seed.join(name), "one\ntwo\nthree\n").unwrap();
    }
    fx.svn(&seed, &["add", "-q", "a.txt", "gone.txt", "merge.txt", "conflict.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "seed"]);
    let root = fx.checkout("project");
    // Local edits: one that merges, one that conflicts.
    std::fs::write(root.join("merge.txt"), "ONE\ntwo\nthree\n").unwrap();
    std::fs::write(root.join("conflict.txt"), "one\nmine\nthree\n").unwrap();
    std::fs::write(seed.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    std::fs::write(seed.join("new.txt"), "new\n").unwrap();
    std::fs::write(seed.join("merge.txt"), "one\ntwo\nTHREE\n").unwrap();
    std::fs::write(seed.join("conflict.txt"), "one\ntheirs\nthree\n").unwrap();
    fx.svn(&seed, &["add", "-q", "new.txt"]);
    fx.svn(&seed, &["rm", "-q", "gone.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "two"]);

    let (host, _project) = open(&fx.base, &root).await;
    let channel = ide_host::ops::Channel::new(|_: String| {});
    let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
    let report = vcs::vcs_remote(&host, "main", None, ide_core::RequestId::next(), op, channel, None).await.unwrap();
    let Some(vcs::RemoteOpReport::Update(report)) = report else { panic!("no update report") };
    let mut items: Vec<(String, String)> = report
        .items
        .iter()
        .map(|i| (i.path.strip_prefix(&root).unwrap().display().to_string(), i.action.clone()))
        .collect();
    items.sort();
    assert_eq!(
        items,
        [
            ("a.txt".to_owned(), "U   ".to_owned()),
            ("conflict.txt".to_owned(), "C   ".to_owned()),
            ("gone.txt".to_owned(), "D   ".to_owned()),
            ("merge.txt".to_owned(), "G   ".to_owned()),
            ("new.txt".to_owned(), "A   ".to_owned()),
        ]
    );
    assert_eq!(report.updated_files, 5);
    assert_eq!((report.from_revision.as_deref(), report.to_revision.as_deref()), (Some("2"), Some("3")));
}

/// Incoming (issue #7433): every working copy's revisions from BASE+1 to HEAD, newest first,
/// with their files where they are in that working copy; an updated copy has none left.
#[tokio::test]
async fn incoming_revisions_of_two_working_copies() {
    let Some(fx) = fixture() else { return };
    let seed = fx.checkout("seed");
    std::fs::write(seed.join("a.txt"), "one\n").unwrap();
    fx.svn(&seed, &["add", "-q", "a.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "seed"]);
    let project_root = fx.base.join("project");
    std::fs::create_dir(&project_root).unwrap();
    let trunk = format!("{}/trunk", fx.url);
    for name in ["boot", "antd"] {
        fx.svn(&fx.base, &["checkout", "-q", &trunk, project_root.join(name).to_str().unwrap()]);
    }
    std::fs::write(seed.join("a.txt"), "two\n").unwrap();
    fx.svn(&seed, &["commit", "-q", "-m", "change a"]);
    std::fs::write(seed.join("b.txt"), "new\n").unwrap();
    fx.svn(&seed, &["add", "-q", "b.txt"]);
    fx.svn(&seed, &["commit", "-q", "-m", "add b"]);

    let host = Host::new(common::host_config(&fx.base)).with_subversion(false);
    host.trust.decide(&project_root, true, false).unwrap();
    let project = host.open_project("main", &project_root).unwrap();
    until("both working copies", || project.backends().len() == 2).await;
    let incoming = || svn::svn_incoming_revisions(&host, "main", ide_core::RequestId::next(), false);
    let found = incoming().await.unwrap();
    assert!(found.errors.is_empty(), "{:?}", found.errors);
    for name in ["boot", "antd"] {
        let root = project_root.join(name);
        let mine: Vec<_> = found.revisions.iter().filter(|r| r.root == root.display().to_string()).collect();
        assert_eq!(
            mine.iter().map(|r| (r.revision, r.message.as_str())).collect::<Vec<_>>(),
            [(4, "add b"), (3, "change a")]
        );
        let b = &mine[0].paths[0];
        assert_eq!((b.action.as_str(), b.path.as_str()), ("A", "/trunk/b.txt"));
        assert_eq!(b.local.as_deref(), Some(root.join("b.txt").display().to_string().as_str()));
    }

    // Updated, boot has nothing incoming; antd still has both revisions.
    fx.svn(&project_root.join("boot"), &["update", "-q"]);
    let after = incoming().await.unwrap();
    let roots: Vec<_> = after.revisions.iter().map(|r| (r.root.clone(), r.revision)).collect();
    let antd = project_root.join("antd").display().to_string();
    assert_eq!(roots, [(antd.clone(), 4), (antd, 3)]);
}

/// Review of #8212, H5: Incoming reads under the project's requests, so taking the project's
/// trust back stops an svn still waiting on the server.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_mode_stops_an_incoming_read() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let real = which("svn").unwrap();
    let started = fx.base.join("started");
    // `svn status -u` (Incoming's server read) hangs; everything else is the real svn.
    let svn = script(
        &fx.base,
        "slow-svn",
        &format!(
            "#!/bin/sh\ncase \"$*\" in *status*-u*) touch '{}'; exec sleep 60;; esac\nexec '{}' \"$@\"\n",
            started.display(),
            real.display()
        ),
    );
    std::fs::create_dir(root.join(".openidea")).unwrap();
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[vcs.svn]\nexecutable = {:?}\n", svn.to_string_lossy()),
    )
    .unwrap();
    let (host, _project) = open(&fx.base, &root).await;
    let host = Arc::new(host);
    let read = tokio::spawn({
        let host = host.clone();
        async move { svn::svn_incoming_revisions(&host, "main", ide_core::RequestId::next(), true).await }
    });
    until("svn status -u", || started.exists()).await;
    let at = std::time::Instant::now();
    host.set_project_trust(&root, false, false).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(20), read).await.expect("the read stopped").unwrap();
    assert!(at.elapsed() < Duration::from_secs(20));
    assert!(result.is_err(), "{result:?}");
}

/// Review of #8212, H1: a project inside a larger checkout cannot change the checkout's format.
#[tokio::test]
async fn a_project_inside_a_checkout_cannot_change_its_format() {
    let Some(fx) = fixture() else { return };
    let outer = fx.checkout("outer");
    std::fs::create_dir(outer.join("sub")).unwrap();
    std::fs::write(outer.join("sub/x.txt"), "x\n").unwrap();
    fx.svn(&outer, &["add", "-q", "sub"]);
    fx.svn(&outer, &["commit", "-q", "-m", "add a folder"]);
    let sub = outer.join("sub");
    let (host, _project) = open(&fx.base, &sub).await;
    let infos =
        svn::svn_working_copy_info(&host, "main", ide_core::RequestId::next(), Some(sub.clone())).await.unwrap();
    let newest = infos[0].formats.last().cloned().expect("the formats this svn writes");
    // `.svn/wc.db`'s SQLite user version: the format (no `svn info --show-item wc-format` before 1.10).
    let format = || std::fs::read(outer.join(".svn/wc.db")).unwrap()[60..64].to_vec();
    let before = format();
    let err = svn::svn_upgrade(&host, "main", ide_core::RequestId::next(), sub, newest).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput, "{err:?}");
    assert_eq!(format(), before);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn checkout_continues_in_background_after_closing_dialog_and_project_window() {
    let Some(fx) = fixture() else { return };
    let events = Arc::new(parking_lot::Mutex::new(Vec::<ide_core::IdeEvent>::new()));
    let sink_events = events.clone();
    let sink: ide_core::SharedSink = Arc::new(move |e: ide_core::IdeEvent| sink_events.lock().push(e));
    let mut cfg = common::host_config(&fx.base);
    cfg.sink_for = Box::new(move |_| sink.clone());
    let host = Arc::new(ide_host::Host::new(cfg).with_subversion(false));
    let root = fx.checkout("open");
    let real = which("svn").unwrap();
    let started = fx.base.join("checkout-started");
    let release = fx.base.join("checkout-release");
    let svn = script(
        &fx.base,
        "gated-checkout-svn",
        &format!(
            "#!/bin/sh\ncase \"$*\" in *checkout*) touch '{}'; while [ ! -f '{}' ]; do sleep 0.02; done;; esac\nexec '{}' \"$@\"\n",
            started.display(),
            release.display(),
            real.display()
        ),
    );
    std::fs::create_dir(root.join(".openidea")).unwrap();
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[vcs.svn]\nexecutable = {:?}\n", svn.to_string_lossy()),
    )
    .unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    host.open_project("main", &root).unwrap();

    let co_dir = fx.base.join("bg-co");
    let request = ide_core::RequestId::next();
    let checkout = tokio::spawn({
        let host = host.clone();
        let url = format!("{}/trunk", fx.url);
        let dest = co_dir.clone();
        async move {
            svn::svn_checkout(
                &host,
                "main",
                request,
                url,
                dest,
                ide_host::ops::Channel::new(|_: String| {}),
                None,
                None,
                None,
                None,
            )
            .await
        }
    });

    until("svn checkout started", || started.exists()).await;
    until("active checkout task", || !host.active_tasks().is_empty()).await;
    assert_eq!(host.active_tasks()[0].title, "Checking out");
    ide_host::ops::vcs::commands::vcs_clone_background(&host, request);
    checkout.await.unwrap().unwrap();
    host.close_project("main");
    std::fs::write(&release, "").unwrap();

    until("background clone finished", || {
        events.lock().iter().any(|e| {
            matches!(
                e,
                ide_core::IdeEvent::CloneFinished { request: r, cancelled: false, error: None, .. } if *r == request
            )
        })
    })
    .await;
    assert!(co_dir.join(".svn").exists());
    assert!(host.active_tasks().is_empty());
}

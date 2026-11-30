//! Subversion working copies through the shared `vcs_*` commands and the
//! `svn_*` ones, against throwaway `svnadmin` repositories (`file://` URLs).
//! Skipped when `svn` or `svnadmin` is not installed.
mod common;

use ide_core::CancellationToken;
use ide_host::Host;
use ide_host::ops::{svn, vcs};
use ide_vcs::{ChangeKind, ChangelistState, CommitOptions, FileStatus, LogQuery, VcsKind};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

fn which(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(name)).find(|p| p.is_file())
}

struct Fixture {
    _temp: tempfile::TempDir,
    base: PathBuf,
    url: String,
}

/// A repository with `trunk` and `branches`, and an `svn` that never reads the user's own
/// configuration or stores a login.
fn fixture() -> Option<Fixture> {
    which("svn")?;
    which("svnadmin")?;
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    assert!(Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap().success());
    let fixture = Fixture { url: format!("file://{}", base.join("repo").display()), base, _temp: temp };
    let (trunk, branches) = (format!("{}/trunk", fixture.url), format!("{}/branches", fixture.url));
    fixture.svn(&fixture.base, &["mkdir", "-q", "-m", "layout", &trunk, &branches]);
    Some(fixture)
}

impl Fixture {
    fn svn(&self, cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("svn")
            .args(args)
            .args(["--non-interactive", "--config-dir"])
            .arg(self.base.join("svn-config"))
            .current_dir(cwd)
            .env("LC_MESSAGES", "C")
            .output()
            .unwrap();
        assert!(out.status.success(), "svn {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn checkout(&self, name: &str) -> PathBuf {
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

fn commit_options(paths: &[PathBuf]) -> CommitOptions {
    CommitOptions { stage: paths.iter().cloned().map(Into::into).collect(), ..Default::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_through_the_shared_commands() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let (host, _project) = open(&fx.base, &root).await;

    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!((roots.len(), roots[0].kind, roots[0].head.as_deref()), (1, VcsKind::Subversion, Some("trunk")));

    // Add, commit, log.
    let a = root.join("a.txt");
    std::fs::write(&a, "one\n").unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Untracked)]);
    vcs::vcs_stage(&host, "main", vec![a.clone()]).await.unwrap();
    assert_eq!(kinds(&vcs::vcs_status(&host, "main").await.unwrap()), [("a.txt".into(), ChangeKind::Added)]);
    let rev = vcs::vcs_commit(&host, "main", None, "add a 中文".into(), commit_options(std::slice::from_ref(&a)))
        .await
        .unwrap();
    assert_eq!(rev, "2");
    let log = vcs::vcs_log(&host, "main", None, LogQuery { limit: 10, ..Default::default() }).await.unwrap();
    assert_eq!(log.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["add a 中文", "layout"]);
    assert_eq!(vcs::vcs_log_details(&host, "main", None, "2".into()).await.unwrap().message, "add a 中文");

    // New Branch is Create Branch or Tag, then a switch; the widget lists trunk and branches.
    let outcome = vcs::vcs_checkout(&host, "main", None, "feature".into(), true, None, None).await.unwrap();
    assert_eq!(outcome, ide_vcs::CheckoutOutcome::Done);
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("branches/feature"));
    let branches = vcs::vcs_branches(&host, "main", None).await.unwrap();
    let names: Vec<(&str, bool)> = branches.iter().map(|b| (b.name.as_str(), b.current)).collect();
    assert_eq!(names, [("trunk", false), ("branches/feature", true)]);
    vcs::vcs_checkout(&host, "main", None, "trunk".into(), false, None, None).await.unwrap();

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
    vcs::vcs_commit(&host, "main", None, "merged".into(), CommitOptions::default()).await.unwrap();

    // VCS › Subversion: properties, locks, repository info, cleanup.
    svn::svn_set_property(&host, "main", a.clone(), "review".into(), Some("yes".into())).await.unwrap();
    let props = svn::svn_properties(&host, "main", a.clone()).await.unwrap();
    assert_eq!(props.iter().map(|p| (p.name.as_str(), p.value.as_str())).collect::<Vec<_>>(), [("review", "yes")]);
    svn::svn_lock(&host, "main", vec![a.clone()], "editing".into(), false).await.unwrap();
    svn::svn_unlock(&host, "main", vec![a.clone()], false).await.unwrap();
    let info = svn::svn_repository_info(&host, "main", None).await.unwrap();
    assert!(info.url.ends_with("/repo/trunk"), "{}", info.url);
    svn::svn_cleanup(&host, "main", None).await.unwrap();
    assert!(svn::svn_version(String::new()).await.unwrap().version.is_some());
    let fresh = fx.base.join("fresh");
    svn::svn_checkout(&host, "main", format!("{}/trunk", fx.url), fresh.clone()).await.unwrap();
    assert_eq!(std::fs::read_to_string(fresh.join("a.txt")).unwrap(), "merged\n");
    let _ = CancellationToken::new();
}

fn list_of<'a>(state: &'a ChangelistState, key: &str) -> Option<&'a str> {
    let id = state.files.get(key)?;
    state.lists.iter().find(|l| &l.id == id).map(|l| l.name.as_str())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_commit_window_lists_follow_svn_changelists() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    for name in ["a.txt", "b.txt"] {
        std::fs::write(root.join(name), "base\n").unwrap();
    }
    fx.svn(&root, &["add", "-q", "a.txt", "b.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "base"]);
    // A nested Git repository: its files keep the IDE's own lists.
    let git = root.join("tool");
    std::fs::create_dir(&git).unwrap();
    assert!(Command::new("git").arg("init").arg("-q").arg(&git).status().unwrap().success());
    std::fs::write(git.join("g.txt"), "g\n").unwrap();
    let (host, project) = open(&fx.base, &root).await;
    until("the nested Git repository", || !project.repos().is_empty()).await;

    // A list made with the svn CLI shows up in the Commit window.
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    fx.svn(&root, &["changelist", "-q", "from cli", "a.txt"]);
    let state = vcs::vcs_changelists_load(&host, "main").await.unwrap();
    assert_eq!(list_of(&state, "a.txt"), Some("from cli"));
    assert_eq!(list_of(&state, "b.txt"), None);

    // Moving a file in the Commit window moves it in svn; so do renames and deletions.
    let mut state = state;
    let id = state.files["a.txt"].clone();
    state.files.insert("b.txt".into(), id.clone());
    state.files.insert("tool/g.txt".into(), id.clone());
    vcs::vcs_changelists_save(&host, "main", state.clone()).unwrap();
    let status = fx.svn(&root, &["status"]);
    assert!(status.contains("--- Changelist 'from cli':") && status.contains("b.txt"), "{status}");
    state.lists.iter_mut().find(|l| l.id == id).unwrap().name = "renamed".into();
    vcs::vcs_changelists_save(&host, "main", state.clone()).unwrap();
    assert!(fx.svn(&root, &["status"]).contains("--- Changelist 'renamed':"));
    let reloaded = vcs::vcs_changelists_load(&host, "main").await.unwrap();
    assert_eq!(list_of(&reloaded, "a.txt"), Some("renamed"));
    assert_eq!(list_of(&reloaded, "tool/g.txt"), Some("renamed"), "the Git file keeps the IDE's list");
    // Back to the default list: out of every svn changelist.
    state.files.insert("b.txt".into(), ide_vcs::changelists::DEFAULT_ID.into());
    vcs::vcs_changelists_save(&host, "main", state.clone()).unwrap();
    assert!(!fx.svn(&root, &["status", "b.txt"]).contains("Changelist"));
    // Deleting the list: its files go to the default list, in svn too.
    state.lists.retain(|l| l.id != id);
    state.files.retain(|_, list| *list != id);
    vcs::vcs_changelists_save(&host, "main", state.clone()).unwrap();
    assert!(!fx.svn(&root, &["status"]).contains("Changelist"));

    // A commit drops the committed file's list.
    fx.svn(&root, &["changelist", "-q", "ui", "a.txt"]);
    let a = root.join("a.txt");
    vcs::vcs_commit(&host, "main", Some(root.clone()), "a".into(), commit_options(&[a])).await.unwrap();
    let reloaded = vcs::vcs_changelists_load(&host, "main").await.unwrap();
    assert_eq!(list_of(&reloaded, "a.txt"), None);
}

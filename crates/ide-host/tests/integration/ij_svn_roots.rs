//! Subversion roots a project finds inside a working copy (externals, inner checkouts) and one
//! IDE commit across them, through the shared `vcs_*` commands. Follows IntelliJ's svn4idea
//! SvnExternalTest, SvnExternalCommitNoticedTest and SvnCommitTest (scenarios only); the
//! working copies themselves are checked in crates/ide-svn/tests/ij_files.rs.
//! Skipped when `svn` or `svnadmin` is not installed (a failure in CI).
use crate::common;

use ide_host::Host;
use ide_host::ops::vcs;
use ide_vcs::{ChangeKind, CommitOptions, FileStatus, VcsKind};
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
    let missing: Vec<&str> = ["svn", "svnadmin"].into_iter().filter(|t| which(t).is_none()).collect();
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

/// A repository with `trunk`, `branches/shared/part.txt` (an external's target) and a second
/// repository holding `lib/inside.txt`.
struct Fixture {
    _temp: tempfile::TempDir,
    base: PathBuf,
    url: String,
    another: String,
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

fn fixture() -> Option<Fixture> {
    if !have_svn() {
        return None;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    // The hosts below read svn's configuration and logins from here, never ~/.subversion.
    private_svn_config(&base);
    for name in ["repo", "another"] {
        assert!(Command::new("svnadmin").arg("create").arg(base.join(name)).status().unwrap().success());
    }
    let fx = Fixture { url: file_url(&base.join("repo")), another: file_url(&base.join("another")), base, _temp: temp };
    fx.svn(&fx.base, &["mkdir", "-q", "-m", "layout", &format!("{}/trunk", fx.url), &format!("{}/branches", fx.url)]);
    fx.import("part.txt", "shared part\n", &format!("{}/branches/shared", fx.url));
    fx.import("inside.txt", "from another repository\n", &format!("{}/lib", fx.another));
    Some(fx)
}

impl Fixture {
    fn svn(&self, cwd: &Path, args: &[&str]) -> String {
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

    fn import(&self, name: &str, text: &str, url: &str) {
        let dir = self.base.join(format!("import-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), text).unwrap();
        self.svn(&self.base, &["import", "-q", "-m", "import", dir.to_str().unwrap(), url]);
    }

    /// `trunk` checked out at `name` with `main.txt` committed.
    fn checkout(&self, name: &str) -> PathBuf {
        let dest = self.base.join(name);
        self.svn(&self.base, &["checkout", "-q", &format!("{}/trunk", self.url), dest.to_str().unwrap()]);
        std::fs::write(dest.join("main.txt"), "main\n").unwrap();
        self.svn(&dest, &["add", "-q", "main.txt"]);
        self.svn(&dest, &["commit", "-q", "-m", "main"]);
        self.svn(&dest, &["update", "-q"]);
        dest
    }

    /// The externals definition of both kinds: this repository's and the other one's.
    fn externals(&self) -> String {
        format!("^/branches/shared ext-same\n{}/lib ext-other\n", self.another)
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

/// The project's version-control roots, relative to `root` (`.` for itself), sorted.
async fn roots(host: &Host, project: &ide_host::Project, root: &Path) -> Vec<(VcsKind, String)> {
    project.refresh_repositories();
    listed(host, root).await
}

/// [`roots`] as the project has them now, without looking for them again.
async fn listed(host: &Host, root: &Path) -> Vec<(VcsKind, String)> {
    let mut out: Vec<(VcsKind, String)> = vcs::vcs_roots(host, "main")
        .await
        .unwrap()
        .into_iter()
        .map(|r| {
            let rel = r.root.0.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            (r.kind, if rel.is_empty() { ".".to_owned() } else { rel })
        })
        .collect();
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

fn svn_roots(names: &[&str]) -> Vec<(VcsKind, String)> {
    names.iter().map(|n| (VcsKind::Subversion, (*n).to_owned())).collect()
}

fn rows(status: &[FileStatus], root: &Path) -> Vec<String> {
    let mut out: Vec<String> = status
        .iter()
        .map(|f| {
            let rel = f.path.0.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            format!("{rel}:{:?}", f.unstaged.unwrap_or(ChangeKind::Modified))
        })
        .collect();
    out.sort();
    out
}

/// Externals from this repository and from another one, their definition committed, are
/// version-control roots of their own next to the working copy holding them.
/// IntelliJ SvnExternalTest.testExternalCopyIsDetected, testExternalCopyIsDetectedAnotherRepo.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn externals_are_roots_of_their_own() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("source");
    fx.svn(&root, &["propset", "-q", "svn:externals", &fx.externals(), "."]);
    fx.svn(&root, &["commit", "-q", "-m", "externals"]);
    fx.svn(&root, &["update", "-q"]);
    assert!(root.join("ext-same/part.txt").exists() && root.join("ext-other/inside.txt").exists());
    let (host, project) = open(&fx.base, &root).await;
    assert_eq!(roots(&host, &project, &root).await, svn_roots(&[".", "ext-other", "ext-same"]));
}

/// Review #3 Medium-11: externals in folders the nested search skips (`vendor/`) or deeper than
/// it goes are roots too; their changes dropped out of the working copy's status.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn externals_in_skipped_or_deep_folders_are_roots() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("source");
    std::fs::create_dir_all(root.join("vendor/a/b/c/d")).unwrap();
    fx.svn(&root, &["add", "-q", "vendor"]);
    fx.svn(&root, &["propset", "-q", "svn:externals", &fx.externals(), "vendor/a/b/c/d"]);
    fx.svn(&root, &["commit", "-q", "-m", "externals"]);
    fx.svn(&root, &["update", "-q"]);
    assert!(root.join("vendor/a/b/c/d/ext-same/part.txt").exists());
    let (host, project) = open(&fx.base, &root).await;
    assert_eq!(
        roots(&host, &project, &root).await,
        svn_roots(&[".", "vendor/a/b/c/d/ext-other", "vendor/a/b/c/d/ext-same"])
    );
}

/// A definition set and not committed, fetched by the IDE's Update Project: the externals the
/// update brings become roots. IntelliJ SvnExternalTest.testUncommittedExternalCopyIsDetected,
/// testUncommittedExternalCopyIsDetectedAnother.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn externals_an_update_brings_become_roots() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("source");
    fx.svn(&root, &["propset", "-q", "svn:externals", &fx.externals(), "."]);
    let (host, project) = open(&fx.base, &root).await;
    assert_eq!(roots(&host, &project, &root).await, svn_roots(&["."]));

    let channel = ide_host::ops::Channel::new(|_: String| {});
    let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
    vcs::vcs_remote(&host, "main", None, ide_core::RequestId::next(), op, channel, None).await.unwrap();
    assert!(root.join("ext-same/part.txt").exists() && root.join("ext-other/inside.txt").exists());
    // Found by the update itself (review #2: the roots were only looked for again by hand).
    let _ = &project;
    assert_eq!(listed(&host, &root).await, svn_roots(&[".", "ext-other", "ext-same"]));
}

/// A checkout made deep inside a working copy (`inner1/inner2/inner`), from this repository or
/// from another one, is a root of its own. IntelliJ SvnExternalTest.testInnerCopyDetected.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inner_checkouts_are_roots_of_their_own() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("source");
    let inner = root.join("inner1/inner2/inner");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/branches/shared", fx.url), inner.to_str().unwrap()]);
    let other = root.join("other-repo");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/lib", fx.another), other.to_str().unwrap()]);
    let (host, project) = open(&fx.base, &root).await;
    assert_eq!(roots(&host, &project, &root).await, svn_roots(&[".", "inner1/inner2/inner", "other-repo"]));
}

/// Edits in a working copy, in checkouts inside it (same and another repository) and in its
/// externals show in the Changes view; one IDE commit (one `vcs_commit` per root, as the
/// Commit window sends it) commits them all. IntelliJ SvnCommitTest.testSameRepoPlusInnerCopyCommit,
/// testAnotherRepoPlusInnerCopyCommit, testPlusExternalCopyCommit; SvnExternalTest
/// testSimpleExternalsStatus at the host; SvnExternalCommitNoticedTest.testExternalCommitInExternals.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_commit_across_a_working_copy_and_the_ones_inside_it() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("source");
    fx.svn(&root, &["propset", "-q", "svn:externals", &fx.externals(), "."]);
    fx.svn(&root, &["commit", "-q", "-m", "externals"]);
    fx.svn(&root, &["update", "-q"]);
    // Checkouts of folders of their own: two working copies of one file would make the
    // second commit out of date, as svn rightly says.
    fx.import("part.txt", "inner part\n", &format!("{}/branches/inner", fx.url));
    fx.import("inside.txt", "other inside\n", &format!("{}/lib2", fx.another));
    let inner = root.join("inner1/inner2/inner");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/branches/inner", fx.url), inner.to_str().unwrap()]);
    let other = root.join("other-repo");
    fx.svn(&fx.base, &["checkout", "-q", &format!("{}/lib2", fx.another), other.to_str().unwrap()]);
    let (host, _project) = open(&fx.base, &root).await;

    let files = [
        root.join("main.txt"),
        root.join("ext-same/part.txt"),
        root.join("ext-other/inside.txt"),
        inner.join("part.txt"),
        other.join("inside.txt"),
    ];
    for file in &files {
        std::fs::write(file, "edited\n").unwrap();
    }
    let expected = [
        "ext-other/inside.txt:Modified",
        "ext-same/part.txt:Modified",
        "inner1/inner2/inner/part.txt:Modified",
        "main.txt:Modified",
        "other-repo/inside.txt:Modified",
    ];
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(rows(&status, &root), expected);

    // The Commit window: each path goes to the deepest root holding it.
    let all: Vec<PathBuf> = vcs::vcs_roots(&host, "main").await.unwrap().into_iter().map(|r| r.root.0).collect();
    let root_of = |p: &Path| all.iter().filter(|r| p.starts_with(r)).max_by_key(|r| r.components().count()).cloned();
    for repo in &all {
        let stage: Vec<PathBuf> = files.iter().filter(|f| root_of(f).as_ref() == Some(repo)).cloned().collect();
        let options = CommitOptions { stage: stage.into_iter().map(Into::into).collect(), ..Default::default() };
        vcs::vcs_commit(
            &host,
            "main",
            Some(repo.clone()),
            "everywhere".into(),
            options,
            ide_core::RequestId::next(),
            ide_host::ops::Channel::new(|_| {}),
        )
        .await
        .unwrap();
    }
    assert!(vcs::vcs_status(&host, "main").await.unwrap().is_empty());
    for url in [
        format!("{}/branches/shared/part.txt", fx.url),
        format!("{}/branches/inner/part.txt", fx.url),
        format!("{}/lib/inside.txt", fx.another),
        format!("{}/lib2/inside.txt", fx.another),
    ] {
        assert_eq!(fx.svn(&fx.base, &["cat", &url]), "edited\n", "{url}");
    }
}

/// The project's working copy switched to a branch from a terminal: the branch widget shows
/// the branch once the roots are looked at again. IntelliJ SvnExternalCommitNoticedTest
/// .testExternalRootSwitch.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_root_switched_in_a_terminal_shows_its_new_line() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    fx.svn(&fx.base, &["copy", "-q", "-m", "branch", &format!("{}/trunk", fx.url), &format!("{}/branches/b", fx.url)]);
    let (host, project) = open(&fx.base, &root).await;
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("trunk"));

    // A second later, as a person in a terminal: the working copy's database is then newer than
    // what the IDE read (nothing is looked for again by hand).
    std::thread::sleep(Duration::from_millis(1100));
    fx.svn(&root, &["switch", "-q", &format!("{}/branches/b", fx.url)]);
    let _ = &project;
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("branches/b"));
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!(roots[0].head.as_deref(), Some("branches/b"));
}

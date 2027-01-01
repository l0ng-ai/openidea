use crate::common;

use ide_core::{IdeEvent, SharedSink};
use ide_host::{Host, HostConfig, ops::vcs};
use ide_vcs::LogQuery;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

fn commit_as(root: &Path, name: &str, email: &str) {
    let out = Command::new("git")
        .current_dir(root)
        .args(["commit", "--allow-empty", "-qm", name])
        .env("GIT_AUTHOR_NAME", name)
        .env("GIT_AUTHOR_EMAIL", email)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// A project with commits by two addresses of one person, the second not mapped yet.
async fn project(base: &Path, configure: impl FnOnce(&Path)) -> (Host, PathBuf, Arc<Mutex<Vec<PathBuf>>>) {
    project_in(base, configure, None, true).await
}

/// The repository is created at `base/project`; the IDE opens `folder` of it (its root by
/// default), trusted or in Restricted Mode.
async fn project_in(
    base: &Path,
    configure: impl FnOnce(&Path),
    folder: Option<&str>,
    trusted: bool,
) -> (Host, PathBuf, Arc<Mutex<Vec<PathBuf>>>) {
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "test@example.com"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    commit_as(&root, "Canonical Name", "canonical@example.com");
    commit_as(&root, "Variant Name", "variant@example.com");
    configure(&root);
    let opened = folder.map_or(root.clone(), |folder| root.join(folder));
    std::fs::create_dir_all(&opened).unwrap();
    let seen: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let into = seen.clone();
    let sink: SharedSink = Arc::new(move |event: IdeEvent| {
        if let IdeEvent::MailmapChanged { root } = event {
            into.lock().unwrap().push(root.0);
        }
    });
    let host = Host::new(HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(base) });
    host.trust.decide(&opened, trusted, false).unwrap();
    let project = host.open_project("main", &opened).unwrap();
    for _ in 0..500 {
        if !project.repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (host, root, seen)
}

/// Runs `action` again until the Log is told something, under load the watcher may still be settling.
async fn until_told(seen: &Mutex<Vec<PathBuf>>, action: impl Fn()) {
    for _ in 0..60 {
        action();
        tokio::time::sleep(Duration::from_millis(500)).await;
        if !seen.lock().unwrap().is_empty() {
            return;
        }
    }
}

/// What the Log shows after a `.mailmap` edit it was told about: the User filter's matches, its
/// list of authors, and the authors of a page loaded before the edit.
async fn assert_follows_the_edit(host: &Host, root: &Path, seen: &Mutex<Vec<PathBuf>>, edit: impl Fn()) {
    let filter = LogQuery {
        authors: vec!["Canonical Name <canonical@example.com>".into()],
        authors_exact: true,
        summary_only: true,
        ..Default::default()
    };
    let page = LogQuery { summary_only: true, ..Default::default() };
    let log = |query: &LogQuery| vcs::vcs_log(host, "main", Some(root.to_path_buf()), query.clone());
    assert_eq!(log(&filter).await.unwrap().len(), 1);
    let authors = |commits: Vec<ide_vcs::Commit>| commits.into_iter().map(|c| c.author).collect::<Vec<_>>();
    assert_eq!(authors(log(&page).await.unwrap()), ["Variant Name", "Canonical Name"]);
    let users = || vcs::vcs_log_users(host, "main", Some(root.to_path_buf()));
    assert_eq!(users().await.unwrap().len(), 2);
    until_told(seen, edit).await;
    let root = ide_core::canonicalize(root).unwrap();
    assert!(seen.lock().unwrap().iter().all(|seen| *seen == root), "{:?}", seen.lock().unwrap());
    assert!(!seen.lock().unwrap().is_empty(), "the Log was not told about the edit");
    // What the Log reloads on that event.
    assert_eq!(log(&filter).await.unwrap().len(), 2);
    assert_eq!(authors(log(&page).await.unwrap()), ["Canonical Name", "Canonical Name"]);
    assert_eq!(users().await.unwrap(), ["Canonical Name <canonical@example.com>"]);
}

const MAPPING: &str = "Canonical Name <canonical@example.com> Variant Name <variant@example.com>\n";

#[tokio::test(flavor = "multi_thread")]
async fn a_mailmap_edit_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (host, root, seen) = project(&base, |_| {}).await;
    let mailmap = root.join(".mailmap");
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

/// `mailmap.file` set to a file outside the project after it was opened.
#[tokio::test(flavor = "multi_thread")]
async fn a_mailmap_file_named_after_opening_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, "# none yet\n").unwrap();
    let (host, root, seen) = project(&base, |_| {}).await;
    until_told(&seen, || git(&root, &["config", "mailmap.file", mailmap.to_str().unwrap()])).await;
    assert!(!seen.lock().unwrap().is_empty(), "the Log was not told about the config");
    // An edit of the file alone: the config change has already been told.
    seen.lock().unwrap().clear();
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

/// `mailmap.file` outside the project: no project watcher sees it.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_of_the_file_mailmap_file_names_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, "# none yet\n").unwrap();
    let (host, root, seen) =
        project(&base, |root| git(root, &["config", "mailmap.file", mailmap.to_str().unwrap()])).await;
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relative_mailmap_inside_git_info_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (host, root, seen) = project(&base, |root| {
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/mailmap"), "# none yet\n").unwrap();
        git(root, &["config", "mailmap.file", ".git/info/mailmap"]);
    })
    .await;
    let mailmap = root.join(".git/info/mailmap");
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_of_a_configured_mailmap_symlink_target_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let target = base.join("authors.map");
    std::fs::write(&target, "# none yet\n").unwrap();
    let (host, root, seen) = project(&base, |root| {
        let link = root.join("authors.link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        git(root, &["config", "mailmap.file", link.to_str().unwrap()]);
    })
    .await;
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&target, MAPPING).unwrap()).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn retargeting_a_mailmap_link_watches_the_new_target() {
    check_retarget(None).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn retargeting_a_mailmap_link_above_the_project_watches_the_new_target() {
    check_retarget(Some("sub")).await;
}

#[cfg(unix)]
async fn check_retarget(folder: Option<&str>) {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    // Separate folders so even a directory watch on the first target cannot see the second.
    let (old, new) = (base.join("a/authors.map"), base.join("b/authors.map"));
    std::fs::create_dir(base.join("a")).unwrap();
    std::fs::create_dir(base.join("b")).unwrap();
    std::fs::write(&old, MAPPING).unwrap();
    std::fs::write(&new, "# none yet\n").unwrap();
    let (host, root, seen) = project_in(
        &base,
        |root| {
            let link = root.join("authors.link");
            std::os::unix::fs::symlink(&old, &link).unwrap();
            git(root, &["config", "mailmap.file", link.to_str().unwrap()]);
        },
        folder,
        true,
    )
    .await;
    assert_eq!(vcs::vcs_log_users(&host, "main", Some(root.clone())).await.unwrap().len(), 1);
    until_told(&seen, || {
        let replacement = root.join("replacement.link");
        std::os::unix::fs::symlink(&new, &replacement).unwrap();
        std::fs::rename(replacement, root.join("authors.link")).unwrap();
    })
    .await;
    assert!(!seen.lock().unwrap().is_empty(), "the Log was not told about the replacement");
    seen.lock().unwrap().clear();
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&new, MAPPING).unwrap()).await;
}

/// `mailmap.file` pointed from one existing map to another: no map was edited.
#[tokio::test(flavor = "multi_thread")]
async fn naming_another_mailmap_file_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (old, new) = (base.join("old.map"), base.join("new.map"));
    std::fs::write(&old, "# none\n").unwrap();
    std::fs::write(&new, MAPPING).unwrap();
    let (host, root, seen) = project(&base, |root| git(root, &["config", "mailmap.file", old.to_str().unwrap()])).await;
    let repo = root.clone();
    assert_follows_the_edit(&host, &root, &seen, || git(&repo, &["config", "mailmap.file", new.to_str().unwrap()]))
        .await;
}

/// The same, with the project a subfolder of its repository: only the Git metadata watch sees
/// the config.
#[tokio::test(flavor = "multi_thread")]
async fn naming_another_mailmap_file_reaches_a_log_opened_in_a_subfolder() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (old, new) = (base.join("old.map"), base.join("new.map"));
    std::fs::write(&old, "# none\n").unwrap();
    std::fs::write(&new, MAPPING).unwrap();
    let (host, root, seen) =
        project_in(&base, |root| git(root, &["config", "mailmap.file", old.to_str().unwrap()]), Some("sub"), true)
            .await;
    let repo = root.clone();
    assert_follows_the_edit(&host, &root, &seen, || git(&repo, &["config", "mailmap.file", new.to_str().unwrap()]))
        .await;
}

/// A project trusted after it was opened: Restricted Mode didn't read `mailmap.file` until then.
#[tokio::test(flavor = "multi_thread")]
async fn a_mailmap_file_of_a_project_trusted_after_opening_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, "# none yet\n").unwrap();
    let (host, root, seen) =
        project_in(&base, |root| git(root, &["config", "mailmap.file", mailmap.to_str().unwrap()]), None, false).await;
    host.set_project_trust(&root, true, false).await.unwrap();
    // An edit of the file alone: the trust change has already been told.
    seen.lock().unwrap().clear();
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

/// Trusting the project applies its `mailmap.file` to commits the Log already shows.
#[tokio::test(flavor = "multi_thread")]
async fn trusting_a_project_applies_its_mailmap_file_to_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, MAPPING).unwrap();
    let (host, root, seen) =
        project_in(&base, |root| git(root, &["config", "mailmap.file", mailmap.to_str().unwrap()]), None, false).await;
    let page = LogQuery { summary_only: true, ..Default::default() };
    let log = || vcs::vcs_log(&host, "main", Some(root.clone()), page.clone());
    let authors = |commits: Vec<ide_vcs::Commit>| commits.into_iter().map(|c| c.author).collect::<Vec<_>>();
    assert_eq!(authors(log().await.unwrap()), ["Variant Name", "Canonical Name"]);
    host.set_project_trust(&root, true, false).await.unwrap();
    assert_eq!(*seen.lock().unwrap(), std::slice::from_ref(&root), "the Log was not told");
    assert_eq!(authors(log().await.unwrap()), ["Canonical Name", "Canonical Name"]);
}

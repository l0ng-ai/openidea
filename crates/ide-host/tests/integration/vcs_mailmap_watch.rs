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
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "test@example.com"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    commit_as(&root, "Canonical Name", "canonical@example.com");
    commit_as(&root, "Variant Name", "variant@example.com");
    configure(&root);
    let seen: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let into = seen.clone();
    let sink: SharedSink = Arc::new(move |event: IdeEvent| {
        if let IdeEvent::MailmapChanged { root } = event {
            into.lock().unwrap().push(root.0);
        }
    });
    let host = Host::new(HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(base) });
    host.trust.decide(&root, true, false).unwrap();
    let opened = host.open_project("main", &root).unwrap();
    for _ in 0..500 {
        if !opened.repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (host, root, seen)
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
    // Written again until the watcher, which may still be settling under load, reports it.
    for _ in 0..60 {
        edit();
        tokio::time::sleep(Duration::from_millis(500)).await;
        if !seen.lock().unwrap().is_empty() {
            break;
        }
    }
    let root = dunce::canonicalize(root).unwrap();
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
    let base = dunce::canonicalize(temp.path()).unwrap();
    let (host, root, seen) = project(&base, |_| {}).await;
    let mailmap = root.join(".mailmap");
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

/// `mailmap.file` set to a file outside the project after it was opened.
#[tokio::test(flavor = "multi_thread")]
async fn a_mailmap_file_named_after_opening_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, "# none yet\n").unwrap();
    let (host, root, seen) = project(&base, |_| {}).await;
    git(&root, &["config", "mailmap.file", mailmap.to_str().unwrap()]);
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

/// `mailmap.file` outside the project: no project watcher sees it.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_of_the_file_mailmap_file_names_reaches_the_log() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let mailmap = base.join("authors.map");
    std::fs::write(&mailmap, "# none yet\n").unwrap();
    let (host, root, seen) =
        project(&base, |root| git(root, &["config", "mailmap.file", mailmap.to_str().unwrap()])).await;
    assert_follows_the_edit(&host, &root, &seen, || std::fs::write(&mailmap, MAPPING).unwrap()).await;
}

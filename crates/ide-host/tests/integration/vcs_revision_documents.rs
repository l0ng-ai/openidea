//! An open `git-revision:` document of a revision that moves (`HEAD`, a branch, a tag) shows
//! what the revision names now once the project publishes a repository change; one of a
//! commit id never changes.
use crate::common;

use ide_core::{DocId, IdeEvent, SharedSink};
use ide_host::{Host, HostConfig, Project, ops::vcs};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

struct Fixture {
    host: Host,
    project: Arc<Project>,
    root: PathBuf,
    /// What the window was told about documents (`DocPatched`, `DocDirty`, `DocEncoding`).
    events: Arc<Mutex<Vec<IdeEvent>>>,
    _temp: tempfile::TempDir,
}

impl Fixture {
    /// A repository on `main` whose `a.txt` reads `one\n`, tagged `v1`.
    async fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        git(&root, &["init", "-b", "main"]);
        git(&root, &["config", "core.autocrlf", "false"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-m", "one"]);
        git(&root, &["tag", "v1"]);
        let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
        let record = events.clone();
        let config = HostConfig {
            sink_for: Box::new(move |_| {
                let record = record.clone();
                let sink: SharedSink = Arc::new(move |event: IdeEvent| {
                    if matches!(
                        event,
                        IdeEvent::DocPatched { .. } | IdeEvent::DocDirty { .. } | IdeEvent::DocEncoding { .. }
                    ) {
                        record.lock().push(event);
                    }
                });
                sink
            }),
            ..common::host_config(&base)
        };
        let host = Host::new(config);
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        until("the repository", || !project.repos().is_empty()).await;
        Self { host, project, root, events, _temp: temp }
    }

    fn file(&self) -> PathBuf {
        self.root.join("a.txt")
    }

    /// Opens `path` at `revision` the way a diff's revision pane does; returns its document and address.
    async fn open(&self, revision: &str, path: &Path) -> (DocId, String) {
        let uri = common::revision_uri(&self.root, revision, path);
        let info = ide_host::ops::doc::doc_open_virtual(&self.host, "main", uri.clone()).await.unwrap();
        (info.id, uri)
    }

    fn text(&self, uri: &str) -> Option<String> {
        self.project.documents.text_of(Path::new(uri))
    }

    fn version(&self, doc: DocId) -> u32 {
        self.project.documents.snapshot(doc).unwrap().version
    }

    /// The events the window got about `doc`.
    fn events_of(&self, doc: DocId) -> Vec<IdeEvent> {
        let of = |event: &IdeEvent| match event {
            IdeEvent::DocPatched { doc, .. } | IdeEvent::DocDirty { doc, .. } | IdeEvent::DocEncoding { doc, .. } => {
                Some(*doc)
            }
            _ => None,
        };
        self.events.lock().iter().filter(|e| of(e) == Some(doc)).cloned().collect()
    }

    /// Commits `bytes` as `a.txt` on the current branch.
    fn commit_bytes(&self, bytes: &[u8]) {
        std::fs::write(self.file(), bytes).unwrap();
        git(&self.root, &["commit", "-qam", "bytes"]);
    }

    /// Commits `text` as `a.txt` on the current branch.
    fn commit(&self, text: &str) -> String {
        std::fs::write(self.file(), text).unwrap();
        git(&self.root, &["commit", "-qam", text.trim()]);
        git(&self.root, &["rev-parse", "HEAD"])
    }

    /// Waits for every refresh the project has been asked for so far.
    async fn settled(&self) {
        vcs::vcs_refresh_revision_documents(&self.host, "main").await.unwrap();
    }
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn documents_of_head_a_branch_and_a_tag_follow_them_and_a_commit_id_stays() {
    let f = Fixture::new().await;
    let first = git(&f.root, &["rev-parse", "HEAD"]);
    git(&f.root, &["branch", "kept"]);
    let file = f.file();
    let (_, head) = f.open("HEAD", &file).await;
    let (_, branch) = f.open("main", &file).await;
    let (_, tag) = f.open("v1", &file).await;
    let (kept_doc, kept) = f.open("kept", &file).await;
    let (id_doc, id) = f.open(&first, &file).await;
    let (kept_version, id_version) = (f.version(kept_doc), f.version(id_doc));

    f.commit("one\ntwo\n");
    git(&f.root, &["tag", "-f", "v1"]);
    f.project.vcs_changed();

    for uri in [&head, &branch, &tag] {
        until("the moved revision's text", || f.text(uri).as_deref() == Some("one\ntwo\n")).await;
    }
    f.settled().await;
    assert_eq!(f.text(&kept).as_deref(), Some("one\n"));
    assert_eq!(f.text(&id).as_deref(), Some("one\n"));
    // A read that finds the same text changes nothing: no new version, no event.
    assert_eq!((f.version(kept_doc), f.version(id_doc)), (kept_version, id_version));
    assert!(f.events_of(kept_doc).is_empty() && f.events_of(id_doc).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quick_moves_end_on_the_last_text() {
    let f = Fixture::new().await;
    let (_, head) = f.open("HEAD", &f.file()).await;
    for text in ["one\ntwo\n", "one\ntwo\nthree\n", "one\ntwo\nthree\nfour\n"] {
        f.commit(text);
        f.project.vcs_changed();
    }
    until("the last HEAD's text", || f.text(&head).as_deref() == Some("one\ntwo\nthree\nfour\n")).await;
    f.settled().await;
    assert_eq!(f.text(&head).as_deref(), Some("one\ntwo\nthree\nfour\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_path_gone_from_the_revision_empties_and_a_revision_that_stops_resolving_keeps_its_text() {
    let f = Fixture::new().await;
    let other = f.root.join("b.txt");
    std::fs::write(&other, "bee\n").unwrap();
    git(&f.root, &["add", "b.txt"]);
    git(&f.root, &["commit", "-qm", "bee"]);
    git(&f.root, &["branch", "feature"]);
    let (_, gone) = f.open("HEAD", &other).await;
    let (_, deleted) = f.open("feature", &other).await;

    git(&f.root, &["rm", "-q", "b.txt"]);
    git(&f.root, &["commit", "-qm", "no bee"]);
    git(&f.root, &["branch", "-D", "feature"]);
    f.project.vcs_changed();

    // As the diff shows a side it reads itself: absent at the revision is an empty side.
    until("the removed file's revision to empty", || f.text(&gone).as_deref() == Some("")).await;
    f.settled().await;
    // A revision Git no longer resolves is an error, not an empty file: the pane keeps its text.
    assert_eq!(f.text(&deleted).as_deref(), Some("bee\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_the_document_while_a_refresh_runs_is_harmless() {
    let f = Fixture::new().await;
    let (doc, _) = f.open("HEAD", &f.file()).await;
    f.commit("one\ntwo\n");
    f.project.vcs_changed();
    ide_host::ops::doc::doc_close(&f.host, "main", doc).await.unwrap();
    f.settled().await;

    let (_, head) = f.open("HEAD", &f.file()).await;
    assert_eq!(f.text(&head).as_deref(), Some("one\ntwo\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_the_project_while_a_refresh_runs_is_harmless() {
    let f = Fixture::new().await;
    f.open("HEAD", &f.file()).await;
    f.commit("one\ntwo\n");
    f.project.vcs_changed();
    f.host.close_project("main");
    // The closed project's refresh ends on its own; the host keeps working.
    assert!(vcs::vcs_refresh_revision_documents(&f.host, "main").await.is_err());
    let reopened = f.host.open_project("main", &f.root).unwrap();
    until("the reopened repository", || !reopened.repos().is_empty()).await;
    let (_, head) = f.open("HEAD", &f.file()).await;
    assert_eq!(reopened.documents.text_of(Path::new(&head)).as_deref(), Some("one\ntwo\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_commit_that_converts_the_file_is_read_in_its_new_encoding() {
    let f = Fixture::new().await;
    let mut defaults = (*f.project.documents.file_defaults()).clone();
    defaults.project_fallback = "windows-1251".into();
    f.project.documents.set_file_defaults(defaults);
    f.commit("привет\n");
    let (doc, head) = f.open("HEAD", &f.file()).await;
    assert_eq!(f.project.documents.snapshot(doc).unwrap().encoding, "utf-8");

    f.commit_bytes(&ide_vfs::encode("привет\nмир\n", "windows-1251", false).unwrap());
    f.project.vcs_changed();

    until("the converted text", || f.text(&head).as_deref() == Some("привет\nмир\n")).await;
    assert_eq!(f.project.documents.snapshot(doc).unwrap().encoding, "windows-1251");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_encoding_the_user_chose_survives_a_refresh() {
    let f = Fixture::new().await;
    let (doc, head) = f.open("HEAD", &f.file()).await;
    ide_host::ops::doc::doc_set_encoding(&f.host, "main", doc, "utf-16le".into(), true).await.unwrap();

    f.commit("one\ntwo\n");
    f.project.vcs_changed();

    let chosen = vcs::revision_virtual_document(&f.host, "main", &head, Some("utf-16le")).await.unwrap().text;
    until("the new blob in the chosen encoding", || f.text(&head).as_deref() == Some(chosen.as_str())).await;
    assert_eq!(f.project.documents.snapshot(doc).unwrap().encoding, "utf-16le");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_commit_that_changes_only_the_line_endings_or_the_bom_reaches_the_editor() {
    let f = Fixture::new().await;
    let (doc, _) = f.open("HEAD", &f.file()).await;
    let encoding_events = || {
        f.events_of(doc)
            .into_iter()
            .filter_map(|e| match e {
                IdeEvent::DocEncoding { line_ending, has_bom, .. } => Some((line_ending, has_bom)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    f.commit_bytes(b"one\r\n");
    f.project.vcs_changed();
    f.settled().await;
    let shown = f.project.documents.snapshot(doc).unwrap();
    assert_eq!((shown.line_ending.name(), shown.has_bom), ("crLf", false));
    assert_eq!(encoding_events(), [("crLf".to_owned(), false)]);

    f.commit_bytes(b"\xef\xbb\xbfone\r\n");
    f.project.vcs_changed();
    f.settled().await;
    assert!(f.project.documents.snapshot(doc).unwrap().has_bom);
    assert_eq!(encoding_events(), [("crLf".to_owned(), false), ("crLf".to_owned(), true)]);

    // Nothing changed: nothing is sent.
    let before = f.events_of(doc).len();
    f.project.vcs_changed();
    f.settled().await;
    assert_eq!(f.events_of(doc).len(), before);
}

//! A version control system besides Git plugs in through `BackendProvider`, the way
//! Perforce and Subversion do: an in-memory fake here, so nothing but `git` has to be
//! installed.
use crate::common;

use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_host::{
    Host,
    ops::{fs, vcs},
};
use ide_vcs::{
    Backend, BackendChangelist, BackendProvider, BlameLine, BlockHistory, Branch, ChangeKind, ChangedFile, Commit,
    CommitOptions, FileStatus, LineHunk, LogDetails, LogQuery, PendingChange, RevisionChange, TextEncoding, VcsKind,
};
use parking_lot::Mutex;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// A working copy whose root holds a `.fake-vcs` file. Its changes are whatever the test
/// says; it remembers what it was asked to stage and open for edit.
struct Fake {
    root: PathBuf,
    changed: Mutex<Vec<PathBuf>>,
    unreachable: AtomicBool,
    staged: Mutex<Vec<PathBuf>>,
    opened: Mutex<Vec<PathBuf>>,
    added: Mutex<Vec<PathBuf>>,
    release: AtomicBool,
    released_in_time: AtomicBool,
    /// The line of development checked out (`trunk` until switched).
    head: Mutex<String>,
    /// Its own changelists, named lists like Subversion's.
    lists: Mutex<Vec<BackendChangelist>>,
    /// The text every file has at every revision; none until a test sets it.
    committed: Mutex<Option<String>>,
    /// While set, a text read takes the committed text and waits before answering it.
    hold_reads: AtomicBool,
    /// A text read is waiting.
    held: AtomicBool,
}

impl Backend for Fake {
    fn root(&self) -> &Path {
        &self.root
    }
    fn kind(&self) -> VcsKind {
        VcsKind::Perforce
    }
    fn head_label(&self) -> Option<String> {
        Some(self.head.lock().clone())
    }
    fn update(
        &self,
        _: &[PathBuf],
        _: &CancellationToken,
        output: &dyn Fn(String),
    ) -> IdeResult<ide_vcs::UpdateSummary> {
        std::fs::write(self.root.join("a.txt"), "updated\n")?;
        output("Updated to revision 8.".into());
        Ok(ide_vcs::UpdateSummary { changed: 1, ..Default::default() })
    }
    fn branches(&self) -> IdeResult<Vec<Branch>> {
        let head = self.head.lock().clone();
        Ok(["trunk", "branches/x"]
            .map(|name| Branch {
                name: name.into(),
                remote: false,
                current: name == head,
                upstream: None,
                tracked_tip: None,
                ahead: 0,
                behind: 0,
                outgoing: None,
                last_commit_ms: 0.0,
                commit: String::new(),
            })
            .into())
    }
    fn switch_to(&self, branch: &str) -> IdeResult<()> {
        *self.head.lock() = branch.into();
        Ok(())
    }
    fn changelists(&self) -> IdeResult<Option<Vec<BackendChangelist>>> {
        Ok(Some(self.lists.lock().clone()))
    }
    fn create_changelist(&self, name: &str, comment: &str) -> IdeResult<String> {
        let list = BackendChangelist { id: name.into(), name: name.into(), comment: comment.into(), files: Vec::new() };
        self.lists.lock().push(list);
        Ok(name.into())
    }
    fn edit_changelist(&self, id: &str, name: &str, comment: &str) -> IdeResult<()> {
        let mut lists = self.lists.lock();
        let list = lists.iter_mut().find(|l| l.id == id).ok_or_else(|| IdeError::not_found(id))?;
        (list.name, list.comment) = (name.into(), comment.into());
        Ok(())
    }
    fn delete_changelist(&self, id: &str) -> IdeResult<()> {
        self.lists.lock().retain(|l| l.id != id);
        Ok(())
    }
    fn move_to_changelist(&self, paths: &[PathBuf], id: &str) -> IdeResult<()> {
        let mut lists = self.lists.lock();
        for list in lists.iter_mut() {
            list.files.retain(|f| !paths.contains(&f.0));
        }
        if let Some(list) = lists.iter_mut().find(|l| l.id == id) {
            list.files.extend(paths.iter().map(|p| p.clone().into()));
        }
        Ok(())
    }
    fn status(&self) -> IdeResult<Vec<FileStatus>> {
        if self.unreachable.load(Ordering::Acquire) {
            return Err(IdeError::unavailable("server unreachable"));
        }
        Ok(self
            .changed
            .lock()
            .iter()
            .map(|p| FileStatus {
                path: p.clone().into(),
                rel_path: p.strip_prefix(&self.root).unwrap().to_string_lossy().into_owned(),
                staged: None,
                unstaged: Some(ChangeKind::Modified),
                renamed_from: None,
                dir: p.is_dir(),
                staged_version: None,
            })
            .collect())
    }
    fn file_bytes_at(&self, _: &Path, _: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        Ok(self.committed.lock().clone().map(String::into_bytes))
    }
    fn file_at(&self, _: &Path, _: Option<&str>, _: TextEncoding) -> IdeResult<Option<String>> {
        let text = self.committed.lock().clone();
        while self.hold_reads.load(Ordering::Acquire) {
            self.held.store(true, Ordering::Release);
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(text)
    }
    fn file_mode_at(&self, _: &Path, _: Option<&str>) -> IdeResult<Option<String>> {
        Ok(None)
    }
    fn diff_text(&self, _: &Path, _: bool, _: TextEncoding) -> IdeResult<String> {
        Ok(String::new())
    }
    fn working_tree_patch(
        &self,
        _: Option<&Path>,
        _: Option<&str>,
        _: usize,
        _: &CancellationToken,
    ) -> IdeResult<String> {
        Ok(String::new())
    }
    fn line_hunks(&self, _: &Path, _: &str, _: bool, _: TextEncoding) -> IdeResult<Vec<LineHunk>> {
        Ok(Vec::new())
    }
    fn blame(&self, _: &Path, _: Option<&str>, _: Option<&str>, _: TextEncoding) -> IdeResult<Vec<BlameLine>> {
        Ok(Vec::new())
    }
    fn block_history(
        &self,
        _: &Path,
        _: Option<&str>,
        _: (u32, u32),
        _: TextEncoding,
        _: &CancellationToken,
    ) -> IdeResult<BlockHistory> {
        Err(IdeError::unavailable("no block history"))
    }
    fn log(&self, _: &LogQuery, _: &CancellationToken) -> IdeResult<Vec<Commit>> {
        Ok(Vec::new())
    }
    fn log_details(&self, revision: &str) -> IdeResult<LogDetails> {
        Ok(LogDetails {
            message: format!("change {revision}"),
            containing_branches: Vec::new(),
            signature: "N".into(),
            signer: String::new(),
            key: String::new(),
            fingerprint: String::new(),
        })
    }
    fn commit_files(&self, _: &str) -> IdeResult<Vec<ChangedFile>> {
        Ok(Vec::new())
    }
    fn commits_changes(&self, _: &[String]) -> IdeResult<Vec<RevisionChange>> {
        Ok(Vec::new())
    }
    fn diff_revisions(&self, _: &str, _: &str) -> IdeResult<Vec<ChangedFile>> {
        Ok(Vec::new())
    }
    fn diff_with_worktree(&self, _: &str) -> IdeResult<Vec<ChangedFile>> {
        Ok(Vec::new())
    }
    fn numstat_with_worktree(&self, _: &str) -> IdeResult<Vec<(String, u32, u32)>> {
        Ok(Vec::new())
    }
    fn stage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.staged.lock().extend_from_slice(paths);
        Ok(())
    }
    fn unstage(&self, _: &[PathBuf]) -> IdeResult<()> {
        Ok(())
    }
    /// Reverts: the file gets its depot text back.
    fn discard(&self, paths: &[PathBuf]) -> IdeResult<()> {
        for path in paths {
            std::fs::write(path, "depot\n")?;
        }
        self.changed.lock().retain(|p| !paths.contains(p));
        Ok(())
    }
    fn commit(&self, _: &str, _: &CommitOptions, _: &dyn Fn(&Path) -> IdeResult<TextEncoding>) -> IdeResult<String> {
        Err(IdeError::unavailable("no submit"))
    }
    fn pending_changes(
        &self,
        _: &CommitOptions,
        _: usize,
        _: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<Vec<PendingChange>> {
        Ok(vec![PendingChange {
            path: self.root.join("a.txt"),
            old_path: None,
            status: "modified",
            diff: Some("pending\n".into()),
            truncated: false,
        }])
    }
    fn open_for_edit(&self, paths: &[PathBuf]) -> IdeResult<bool> {
        self.opened.lock().extend_from_slice(paths);
        Ok(true)
    }
    fn files_added(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.added.lock().extend_from_slice(paths);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if self.release.load(Ordering::Acquire) {
                self.released_in_time.store(true, Ordering::Release);
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(())
    }
}

/// Finds the folder holding `.fake-vcs` at or above the one asked about; counts the questions.
#[derive(Default)]
struct Provider {
    asked: AtomicUsize,
    /// While set, `discover` waits (a slow client); `answered` counts the answers given.
    hold: AtomicBool,
    answered: AtomicUsize,
    found: Mutex<Vec<Arc<Fake>>>,
}

impl Provider {
    fn fake(&self) -> Arc<Fake> {
        self.found.lock().first().cloned().expect("a working copy was discovered")
    }
    fn fake_at(&self, root: &Path) -> Arc<Fake> {
        self.found.lock().iter().find(|f| f.root == root).cloned().expect("a working copy at that root")
    }
}

impl BackendProvider for Provider {
    fn marker(&self) -> Option<&str> {
        Some(".fake-vcs")
    }
    fn discover(&self, folder: &Path) -> IdeResult<Option<Arc<dyn Backend>>> {
        self.asked.fetch_add(1, Ordering::AcqRel);
        while self.hold.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let _answered = Answered(&self.answered);
        let Some(root) = folder.ancestors().find(|dir| dir.join(".fake-vcs").is_file()) else { return Ok(None) };
        let mut found = self.found.lock();
        let fake = match found.iter().find(|f| f.root == root) {
            Some(fake) => fake.clone(),
            None => {
                let fake = Arc::new(Fake {
                    root: root.to_path_buf(),
                    changed: Mutex::default(),
                    unreachable: AtomicBool::new(false),
                    staged: Mutex::default(),
                    opened: Mutex::default(),
                    added: Mutex::default(),
                    release: AtomicBool::new(false),
                    released_in_time: AtomicBool::new(false),
                    head: Mutex::new("trunk".into()),
                    lists: Mutex::default(),
                    committed: Mutex::default(),
                    hold_reads: AtomicBool::new(false),
                    held: AtomicBool::new(false),
                });
                found.push(fake.clone());
                fake
            }
        };
        Ok(Some(fake))
    }
}

/// Counts an answer when `discover` returns, whichever way.
struct Answered<'a>(&'a AtomicUsize);

impl Drop for Answered<'_> {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::AcqRel);
    }
}

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn host(base: &Path, provider: &Arc<Provider>) -> Host {
    Host::new(common::host_config(base)).with_vcs_provider(provider.clone())
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

fn paths(status: &[FileStatus]) -> BTreeSet<PathBuf> {
    status.iter().map(|f| f.path.0.clone()).collect()
}

/// A synchronous command blocks Tauri's main thread while the VCS answers, so a task
/// on that same thread cannot release the backend.
#[tokio::test(flavor = "current_thread")]
async fn creating_a_file_keeps_the_calling_thread_free_while_the_vcs_answers() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    let fake = provider.fake();
    let path = root.join("new.txt");

    let backend = fake.clone();
    tokio::spawn(async move {
        until("files_added", || !backend.added.lock().is_empty()).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        backend.release.store(true, Ordering::Release);
    });
    fs::fs_create_file(&host, "main", path.clone()).await.unwrap();

    assert!(path.is_file());
    assert_eq!(*fake.added.lock(), [path]);
    assert!(fake.released_in_time.load(Ordering::Acquire));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_answers_the_shared_vcs_commands() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "edited\n").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    let fake = provider.fake();
    fake.changed.lock().push(file.clone());

    assert_eq!(paths(&vcs::vcs_status(&host, "main").await.unwrap()), BTreeSet::from([file.clone()]));
    assert_eq!(paths(&vcs::vcs_status_paths(&host, "main", vec![file.clone()]).await.unwrap()).len(), 1);
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!((roots[0].root.0.as_path(), roots[0].kind), (root.as_path(), VcsKind::Perforce));
    assert_eq!(roots[0].head.as_deref(), Some("trunk"));
    let info = vcs::vcs_branch_info(&host, "main", None).await.unwrap();
    assert_eq!(info.head.as_deref(), Some("trunk"));
    // The log comes from the working copy; Git-only reads (refs, stashes) answer nothing.
    assert!(vcs::vcs_log(&host, "main", None, LogQuery::default()).await.unwrap().is_empty());
    assert_eq!(vcs::vcs_log_details(&host, "main", None, "7".into()).await.unwrap().message, "change 7");
    assert!(vcs::vcs_log_refs(&host, "main", Some(root.clone())).await.unwrap().is_empty());
    assert!(vcs::vcs_stashes(&host, "main", None).await.unwrap().is_empty());

    // The commit message's changes come from the working copy too, not from Git.
    let patch = vcs::vcs_pending_patch(&host, "main", Some(root.clone()), CommitOptions::default()).await.unwrap();
    assert_eq!(patch, "pending\n");

    vcs::vcs_stage(&host, "main", vec![file.clone()]).await.unwrap();
    assert_eq!(*fake.staged.lock(), std::slice::from_ref(&file));
    fs::fs_set_writable(&host, "main", file.clone(), true).await.unwrap();
    assert_eq!(*fake.opened.lock(), std::slice::from_ref(&file));

    // Rollback rewrites the file: Local History keeps the text from before, and both labels.
    vcs::vcs_discard(&host, "main", vec![file.clone()]).await.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "depot\n");
    let history = project.history.list(&file).unwrap();
    let labels: Vec<&str> = history.iter().map(|e| e.label.as_str()).collect();
    assert!(labels.contains(&"After Rollback") && labels.contains(&"Before Rollback"), "{labels:?}");
    // Kept once: under "External change" when the file watcher recorded that text first.
    assert!(history.iter().any(|e| project.history.content(&e.id).is_ok_and(|s| s == "edited\n")), "{labels:?}");

    // Update Project and the branch widget use the shared commands too.
    let output = Arc::new(Mutex::new(Vec::new()));
    let lines = output.clone();
    let channel = ide_host::ops::Channel::new(move |line: String| lines.lock().push(line));
    let op = vcs::RemoteOp::UpdateProjectBranch { rebase: false };
    let report = vcs::vcs_remote(&host, "main", None, ide_core::RequestId::next(), op, channel, None).await.unwrap();
    assert!(matches!(report, Some(vcs::RemoteOpReport::Update(vcs::UpdateReport { updated_files: 1, .. }))));
    assert_eq!(*output.lock(), ["Updated to revision 8."]);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "updated\n");
    let labels: Vec<String> = project.history.list(&file).unwrap().into_iter().map(|e| e.label).collect();
    assert!(labels.iter().any(|l| l == "Before Update") && labels.iter().any(|l| l == "After Update"), "{labels:?}");
    let branches = vcs::vcs_branches(&host, "main", None).await.unwrap();
    assert_eq!(
        branches.iter().map(|b| (b.name.as_str(), b.current)).collect::<Vec<_>>(),
        [("trunk", true), ("branches/x", false)]
    );
    let outcome = vcs::vcs_checkout(&host, "main", None, "branches/x".into(), false, None, None).await.unwrap();
    assert_eq!(outcome, ide_vcs::CheckoutOutcome::Done);
    assert_eq!(vcs::vcs_branch_info(&host, "main", None).await.unwrap().head.as_deref(), Some("branches/x"));
    assert!(vcs::vcs_checkout(&host, "main", None, "branches/y".into(), true, None, None).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_inside_a_working_copy_keeps_its_files_and_its_changes() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    let lib = root.join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    git(&lib, &["init", "-q", "-b", "main"]);
    git(&lib, &["config", "user.name", "Test"]);
    git(&lib, &["config", "user.email", "test@example.com"]);
    std::fs::write(lib.join("tracked.txt"), "one\n").unwrap();
    git(&lib, &["add", "."]);
    git(&lib, &["commit", "-qm", "first"]);
    let (outside, tracked, untracked) = (root.join("a.txt"), lib.join("tracked.txt"), lib.join("new.txt"));
    std::fs::write(&outside, "edited\n").unwrap();
    std::fs::write(&untracked, "new\n").unwrap();

    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("Git and the working copy", || !project.backends().is_empty() && !project.repos().is_empty()).await;
    let fake = provider.fake();
    // The working copy claims a file of the nested Git repository too: Git keeps it.
    fake.changed.lock().extend([outside.clone(), tracked.clone()]);
    assert!(project.backend_of(&outside).is_some());
    assert!(project.backend_of(&tracked).is_none() && project.backend_of(&lib).is_none());

    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(paths(&status), BTreeSet::from([outside.clone(), untracked.clone()]));
    let kinds: Vec<VcsKind> = vcs::vcs_roots(&host, "main").await.unwrap().iter().map(|r| r.kind).collect();
    assert_eq!(kinds, [VcsKind::Git, VcsKind::Perforce]);

    // Each path goes to its own backend.
    vcs::vcs_stage(&host, "main", vec![outside.clone(), untracked.clone()]).await.unwrap();
    assert_eq!(*fake.staged.lock(), std::slice::from_ref(&outside));
    assert_eq!(git(&lib, &["status", "--porcelain", "new.txt"]), "A  new.txt");

    // The working copy's own changelists; the Git root keeps the IDE's lists.
    assert_eq!(vcs::vcs_backend_changelists(&host, "main", Some(lib.clone())).await.unwrap(), None);
    let id = vcs::vcs_backend_changelist_create(&host, "main", Some(root.clone()), "ui".into(), String::new())
        .await
        .unwrap();
    vcs::vcs_backend_changelist_move(&host, "main", vec![outside.clone()], id.clone()).await.unwrap();
    assert!(vcs::vcs_backend_changelist_move(&host, "main", vec![untracked.clone()], id.clone()).await.is_err());
    // A list with a path in no working copy is refused whole: nothing moves, not even the
    // paths that would have been valid on their own.
    vcs::vcs_backend_changelist_move(&host, "main", vec![outside.clone()], "default".into()).await.unwrap();
    let mixed = vec![outside.clone(), untracked.clone()];
    assert!(vcs::vcs_backend_changelist_move(&host, "main", mixed, id.clone()).await.is_err());
    let lists = vcs::vcs_backend_changelists(&host, "main", Some(root.clone())).await.unwrap().unwrap();
    assert!(lists.iter().all(|l| l.files.is_empty()), "{lists:?}");
    vcs::vcs_backend_changelist_move(&host, "main", vec![outside.clone()], id.clone()).await.unwrap();
    vcs::vcs_backend_changelist_edit(&host, "main", Some(root.clone()), id.clone(), "UI".into(), "menus".into())
        .await
        .unwrap();
    let lists = vcs::vcs_backend_changelists(&host, "main", Some(root.clone())).await.unwrap().unwrap();
    assert_eq!(lists.len(), 1);
    assert_eq!((lists[0].name.as_str(), lists[0].comment.as_str()), ("UI", "menus"));
    assert_eq!(lists[0].files.iter().map(|f| f.0.clone()).collect::<Vec<_>>(), std::slice::from_ref(&outside));
    vcs::vcs_backend_changelist_delete(&host, "main", Some(root.clone()), id).await.unwrap();
    assert_eq!(vcs::vcs_backend_changelists(&host, "main", Some(root.clone())).await.unwrap(), Some(Vec::new()));
    assert!(
        vcs::vcs_backend_changelist_create(&host, "main", Some(lib.clone()), "x".into(), String::new()).await.is_err()
    );

    // A server that cannot be reached leaves the Git changes visible, and the working copy's
    // last rows stay (they vanished from the Changes view).
    fake.unreachable.store(true, Ordering::Release);
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(paths(&status), BTreeSet::from([outside.clone(), untracked.clone()]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_at_a_git_root_is_left_to_git() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    let untracked = root.join("new.txt");
    std::fs::write(&untracked, "new\n").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends.read().is_empty()).await;
    provider.fake().changed.lock().push(untracked.clone());

    // Found, but shadowed: the root is reported once, as Git's, and Git answers for it.
    assert!(project.backends().is_empty() && project.backend_at(Some(&root)).is_none());
    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    let roots: Vec<_> = roots.iter().map(|r| (r.root.0.clone(), r.kind)).collect();
    assert_eq!(roots, [(root.clone(), VcsKind::Git)]);
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(paths(&status), BTreeSet::from([root.join(".fake-vcs"), untracked.clone()]));
    assert!(status.iter().all(|f| f.unstaged == Some(ChangeKind::Untracked)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_mode_asks_no_provider_until_the_project_is_trusted() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    std::fs::create_dir_all(root.join("inner")).unwrap();
    std::fs::write(root.join("inner/.fake-vcs"), "").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    let project = host.open_project("main", &root).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    project.refresh_backends();
    assert_eq!(provider.asked.load(Ordering::Acquire), 0);
    assert!(project.backends().is_empty() && project.backend_of(&root.join("a.txt")).is_none());
    assert!(vcs::vcs_status(&host, "main").await.is_err());

    host.set_project_trust(&root, true, false).await.unwrap();
    until("both working copies", || project.backends().len() == 2).await;
    assert!(provider.asked.load(Ordering::Acquire) > 0);
    assert!(vcs::vcs_status(&host, "main").await.unwrap().is_empty());

    host.set_project_trust(&root, false, false).await.unwrap();
    assert!(project.backends().is_empty());
    until("the working copy to go", || project.backends.read().is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_scan_started_before_restricting_does_not_bring_the_working_copy_back() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    let provider = Arc::new(Provider::default());
    provider.hold.store(true, Ordering::Release);
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the opening scan to ask", || provider.asked.load(Ordering::Acquire) > 0).await;

    // Restricted while the opening scan still waits for its answer: the rescan this starts
    // must come after it, not before.
    host.set_project_trust(&root, false, false).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    provider.hold.store(false, Ordering::Release);
    until("the opening scan's answer", || provider.answered.load(Ordering::Acquire) > 0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(project.backends.read().is_empty());
}

fn roots_of(project: &ide_host::Project) -> BTreeSet<PathBuf> {
    project.backends().iter().map(|b| b.root().to_path_buf()).collect()
}

fn marked(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join(".fake-vcs"), "").unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn working_copies_nested_in_a_working_copy_are_found_like_nested_git_repositories() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    // A separate checkout inside the working copy, a directory external two levels down, and
    // one in a dependency folder that is never searched.
    let (inner, external) = (root.join("inner"), root.join("ext/lib"));
    for dir in [&root, &inner, &external, &root.join("node_modules/pkg")] {
        marked(dir);
    }
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the nested working copies", || project.backends().len() == 3).await;
    assert_eq!(roots_of(&project), BTreeSet::from([root.clone(), inner.clone(), external.clone()]));

    // The deepest working copy owns a path.
    let owner = |path: &Path| project.backend_of(path).map(|b| b.root().to_path_buf());
    assert_eq!(owner(&inner.join("b.txt")), Some(inner.clone()));
    assert_eq!(owner(&external.join("x.txt")), Some(external.clone()));
    assert_eq!(owner(&root.join("ext/y.txt")), Some(root.clone()));
    assert_eq!(owner(&root.join("node_modules/pkg/z.txt")), Some(root.clone()));

    // Each changed file is listed once, by its own working copy.
    let (outer_file, inner_file) = (root.join("a.txt"), inner.join("b.txt"));
    provider.fake_at(&root).changed.lock().extend([outer_file.clone(), inner_file.clone()]);
    provider.fake_at(&inner).changed.lock().push(inner_file.clone());
    let status = vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(status.len(), 2, "{status:?}");
    assert_eq!(paths(&status), BTreeSet::from([outer_file, inner_file]));
    let kinds: Vec<VcsKind> = vcs::vcs_roots(&host, "main").await.unwrap().iter().map(|r| r.kind).collect();
    assert_eq!(kinds, [VcsKind::Perforce; 3]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_inside_a_git_project_is_found() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    let wc = root.join("vendor-src/wc");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    marked(&wc);
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("Git and the working copy", || !project.repos().is_empty() && !project.backends().is_empty()).await;
    assert_eq!(roots_of(&project), BTreeSet::from([wc.clone()]));
    assert!(project.backend_of(&wc.join("a.txt")).is_some());
    assert!(project.backend_of(&root.join("a.txt")).is_none());
    let roots: Vec<_> =
        vcs::vcs_roots(&host, "main").await.unwrap().iter().map(|r| (r.root.0.clone(), r.kind)).collect();
    assert_eq!(roots, [(root.clone(), VcsKind::Git), (wc.clone(), VcsKind::Perforce)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_working_copy_checked_out_in_the_open_project_shows_up_and_goes() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/main.txt"), "x\n").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the opening scan", || provider.answered.load(Ordering::Acquire) > 0).await;
    assert!(project.backends().is_empty());

    // A checkout writes its folder, the marker, then the files.
    let checkout = root.join("checkout");
    marked(&checkout);
    std::fs::write(checkout.join("a.txt"), "a\n").unwrap();
    until("the new working copy", || roots_of(&project) == BTreeSet::from([checkout.clone()])).await;

    std::fs::remove_dir_all(&checkout).unwrap();
    until("the removed working copy to go", || project.backends().is_empty()).await;
}

/// A folder with a marker that never becomes a working copy (svn missing, an old format) is
/// asked about once, not again on every file saved in it, until its marker changes. (Review N3.)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_that_is_no_working_copy_is_not_asked_about_on_every_save() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the opening scan", || provider.answered.load(Ordering::Acquire) > 0).await;

    // The fake provider finds working copies by a marker file; a marker folder is none.
    let broken = root.join("broken");
    std::fs::create_dir_all(broken.join(".fake-vcs")).unwrap();
    std::fs::write(broken.join("a.txt"), "a\n").unwrap();
    let asked = || provider.asked.load(Ordering::Acquire);
    until("the folder to be asked about", || asked() > 1).await;
    // Let the scan finish, then save there again and again.
    until("the scan's answers", || provider.answered.load(Ordering::Acquire) == asked()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let after_first = asked();
    for i in 0..5 {
        std::fs::write(broken.join(format!("b{i}.txt")), "b\n").unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(asked(), after_first, "saving in it scans no more");
    assert!(project.backends().is_empty());
}

/// A revision pane's document goes through the backend-agnostic history surface, so another
/// system's revision follows its changes as Git's does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_revision_document_of_a_working_copy_follows_what_its_revision_names() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "edited\n").unwrap();
    let provider = Arc::new(Provider::default());
    let host = host(&base, &provider);
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    let fake = provider.fake();
    *fake.committed.lock() = Some("have\n".into());
    let uri = common::revision_uri(&root, "HEAD", &file);
    ide_host::ops::doc::doc_open_virtual(&host, "main", uri.clone()).await.unwrap();
    assert_eq!(project.documents.text_of(Path::new(&uri)).as_deref(), Some("have\n"));

    *fake.committed.lock() = Some("submitted\n".into());
    project.vcs_changed();
    until("the revision's new text", || project.documents.text_of(Path::new(&uri)).as_deref() == Some("submitted\n"))
        .await;
}

/// A change published while a revision pane's document is being read, before it is open, is not
/// lost: the text the read took is already the old one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_published_while_a_revision_document_opens_reaches_it() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".fake-vcs"), "").unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "edited\n").unwrap();
    let provider = Arc::new(Provider::default());
    let host = Arc::new(host(&base, &provider));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    until("the working copy", || !project.backends().is_empty()).await;
    let fake = provider.fake();
    *fake.committed.lock() = Some("have\n".into());
    let uri = common::revision_uri(&root, "HEAD", &file);

    fake.hold_reads.store(true, Ordering::Release);
    let opening = {
        let (host, uri) = (host.clone(), uri.clone());
        tokio::spawn(async move { ide_host::ops::doc::doc_open_virtual(&host, "main", uri).await })
    };
    until("the read to take the old text", || fake.held.load(Ordering::Acquire)).await;
    *fake.committed.lock() = Some("submitted\n".into());
    project.vcs_changed();
    // That change's refresh is over before the document exists.
    vcs::vcs_refresh_revision_documents(&host, "main").await.unwrap();
    fake.hold_reads.store(false, Ordering::Release);
    opening.await.unwrap().unwrap();

    until("the submitted text", || project.documents.text_of(Path::new(&uri)).as_deref() == Some("submitted\n")).await;
}

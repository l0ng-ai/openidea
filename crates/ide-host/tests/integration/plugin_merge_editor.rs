//! API 1.26 merge editors: `[[contributes.mergeEditor]]` and `vcs.mark-resolved`, through the
//! `test.merge-editor` fixture on a real Git conflict.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::commands::plugin_run_command;
use ide_host::plugins::{Consent, HostWorkspace, PluginEvent, PluginHost};
use ide_host::{Host, ops};
use ide_plugin::Limits;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

const PLUGIN: &str = "test.merge-editor";
type Events = Arc<Mutex<Vec<(Option<String>, PluginEvent)>>>;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/merge-editor")
}

fn git(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .current_dir(dir)
        .args(["-c", "init.defaultBranch=main", "-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(args)
        .output()
        .unwrap()
}

fn ok(dir: &Path, args: &[&str]) {
    let out = git(dir, args);
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// `git status --porcelain` of `file`: `UU a.txt` while it is in conflict.
fn status(root: &Path, file: &str) -> String {
    String::from_utf8(git(root, &["status", "--porcelain", "--", file]).stdout).unwrap().trim_end().to_owned()
}

/// A repository whose `a.txt` is in conflict after merging `theirs`; `b.txt` is unchanged.
fn conflicted_repo(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    ok(root, &["init", "-q"]);
    std::fs::write(root.join("a.txt"), "base\n").unwrap();
    std::fs::write(root.join("b.txt"), "base\n").unwrap();
    ok(root, &["add", "-A"]);
    ok(root, &["commit", "-qm", "base"]);
    ok(root, &["checkout", "-qb", "theirs"]);
    std::fs::write(root.join("a.txt"), "theirs\n").unwrap();
    ok(root, &["commit", "-qam", "theirs"]);
    ok(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("a.txt"), "ours\n").unwrap();
    ok(root, &["commit", "-qam", "ours"]);
    assert!(!git(root, &["merge", "-q", "theirs"]).status.success(), "the merge conflicts");
    assert_eq!(status(root, "a.txt"), "UU a.txt");
}

struct Fixture {
    host: Arc<Host>,
    plugins: Arc<PluginHost>,
    events: Events,
    root: PathBuf,
    outside: PathBuf,
    _tmp: tempfile::TempDir,
}

impl Fixture {
    async fn new(consent: Consent, trusted: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        conflicted_repo(&root);
        let outside = base.join("outside.txt");
        std::fs::write(&outside, "elsewhere\n").unwrap();
        let host = Arc::new(Host::new(common::host_config(tmp.path())));
        host.open_project("main", &root).unwrap();
        if trusted {
            ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
        }
        host.project("main").unwrap().refresh_repositories();
        let events: Events = Arc::default();
        let sink = events.clone();
        let plugins = Arc::new(
            PluginHost::new(
                tmp.path().join("plugins"),
                Arc::new(move |client: Option<&str>, event| sink.lock().push((client.map(str::to_owned), event))),
                Limits::default(),
            )
            .unwrap(),
        );
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
        plugins.install_from_dir(&fixture(), &consent).unwrap();
        Self { host, plugins, events, root, outside, _tmp: tmp }
    }

    /// Resolving a conflict with the plugin chosen: its command gets the file as argument and selected path.
    async fn open(&self, path: &Path) -> ide_core::IdeResult<Option<String>> {
        let path = to_ipc(path);
        plugin_run_command(
            &self.host,
            &self.plugins,
            "main",
            PLUGIN.into(),
            "open".into(),
            Some(path.clone()),
            None,
            Some(vec![PathBuf::from(path)]),
            None,
            None,
            None,
        )
        .await
    }

    fn resolved_events(&self) -> Vec<(Option<String>, PluginEvent)> {
        self.events.lock().iter().filter(|(_, e)| matches!(e, PluginEvent::ConflictResolved { .. })).cloned().collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_merge_editor_is_offered_while_its_plugin_is_enabled() {
    let f = Fixture::new(Consent::all(), true).await;
    let items = f.plugins.ui_items("mergeEditor");
    assert_eq!(items.len(), 1);
    assert_eq!((items[0].plugin_id.as_str(), items[0].key.as_str()), (PLUGIN, "open"));
    assert_eq!(items[0].decl["command"], "open");
    // Disabled or uninstalled, it is no longer a choice: the IDE opens the built-in editor.
    f.plugins.set_enabled(PLUGIN, false).unwrap();
    assert!(f.plugins.ui_items("mergeEditor").is_empty());
    f.plugins.set_enabled(PLUGIN, true).unwrap();
    assert_eq!(f.plugins.ui_items("mergeEditor").len(), 1);
    f.plugins.uninstall(PLUGIN).unwrap();
    assert!(f.plugins.ui_items("mergeEditor").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn marking_the_file_resolved_stages_it_and_refreshes_the_window() {
    let f = Fixture::new(Consent::all(), true).await;
    let file = f.root.join("a.txt");
    let answer = f.open(&file).await.unwrap().unwrap();
    assert_eq!(answer, format!("{0}|{0}", to_ipc(&file)), "the path is the argument and the selected path");
    assert_eq!(status(&f.root, "a.txt"), "M  a.txt", "staged as the merge result, conflict markers and all");
    assert_eq!(
        f.resolved_events(),
        [(Some("main".to_owned()), PluginEvent::ConflictResolved { plugin_id: PLUGIN.into(), path: file.into() })]
    );
}

/// A path the plugin got through a symlink: the event names the file the operation marked,
/// under the project root the window knows, so the window refreshes the right conflict.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_event_names_the_file_that_was_marked() {
    let f = Fixture::new(Consent::all(), true).await;
    let link = f.root.with_file_name("link");
    std::os::unix::fs::symlink(&f.root, &link).unwrap();
    f.open(&link.join("a.txt")).await.unwrap();
    assert_eq!(status(&f.root, "a.txt"), "M  a.txt");
    let marked = f.host.project("main").unwrap().root.join("a.txt");
    assert_eq!(
        f.resolved_events(),
        [(Some("main".to_owned()), PluginEvent::ConflictResolved { plugin_id: PLUGIN.into(), path: marked.into() })]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_conflicted_files_inside_the_project_are_marked_resolved() {
    let f = Fixture::new(Consent::all(), true).await;
    for path in [f.outside.clone(), f.root.join("../outside.txt"), f.root.join("missing.txt")] {
        let error = f.open(&path).await.unwrap_err();
        assert!(error.message.contains("outside the project") || error.message.contains("no such file"), "{error:?}");
    }
    let error = f.open(&f.root.join("b.txt")).await.unwrap_err();
    assert!(error.message.contains("not in conflict"), "{error:?}");
    assert_eq!(status(&f.root, "a.txt"), "UU a.txt");
    assert_eq!(status(&f.root, "b.txt"), "");
    assert!(f.resolved_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn marking_a_file_resolved_needs_vcs_write() {
    let f = Fixture::new(Consent { optional: Vec::new(), signer_change: false }, true).await;
    let error = f.open(&f.root.join("a.txt")).await.unwrap_err();
    assert!(error.message.contains("vcs.write"), "{error:?}");
    assert_eq!(status(&f.root, "a.txt"), "UU a.txt");
    assert!(f.resolved_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn marking_a_file_resolved_needs_a_trusted_project() {
    let f = Fixture::new(Consent::all(), false).await;
    assert!(f.open(&f.root.join("a.txt")).await.is_err());
    assert_eq!(status(&f.root, "a.txt"), "UU a.txt");
    assert!(f.resolved_events().is_empty());
}

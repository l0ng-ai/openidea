//! `commit.pending-commit` and the shared commit checks on a real Subversion working copy,
//! through `test.commit` and a scripted window answering `CommitRequested`.
use crate::common;
use crate::svn::fixture;

use ide_core::ipc_path::to_ipc;
use ide_host::Host;
use ide_host::plugins::{
    CommitAnswer, CommitRequest, CommitSelection, CommitSelectionRepo, Consent, HostWorkspace, PluginCommitCheckRef,
    PluginEvent, PluginHost,
};
use ide_plugin::{Invocation, Limits};
use ide_vcs::CommitOptions;
use ide_workspace::SettingsScope;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/commit")
}

#[derive(Default)]
struct Window {
    revision: u64,
    message: String,
    selection: Option<CommitSelection>,
    requests: Vec<CommitRequest>,
}

struct Harness {
    host: Arc<Host>,
    plugins: Arc<PluginHost>,
    window: Arc<Mutex<Window>>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

impl Harness {
    fn new(base: &Path, root: &Path) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let host = Arc::new(Host::new(common::host_config(base)).with_subversion(false));
        host.trust.decide(root, true, false).unwrap();
        let project = host.open_project("main", root).unwrap();
        project.refresh_backends();

        let window = Arc::new(Mutex::new(Window { revision: 7, ..Window::default() }));
        let host_slot: Arc<Mutex<Option<Weak<PluginHost>>>> = Arc::default();
        let (w, slot) = (window.clone(), host_slot.clone());
        let sink = Arc::new(move |_: Option<&str>, e: PluginEvent| {
            let PluginEvent::CommitRequested { request_id, request, .. } = e else { return };
            let (w, slot) = (w.clone(), slot.clone());
            std::thread::spawn(move || {
                let answer = {
                    let mut w = w.lock();
                    w.requests.push(request.clone());
                    match request {
                        CommitRequest::Selection => match w.selection.clone() {
                            Some(selection) => CommitAnswer::Selection { selection },
                            None => CommitAnswer::NoRepository,
                        },
                        CommitRequest::SetMessage { revision, message } if revision == w.revision => {
                            w.message = message;
                            w.revision += 1;
                            CommitAnswer::Done
                        }
                        CommitRequest::SetMessage { .. } => CommitAnswer::Stale,
                    }
                };
                if let Some(plugins) = slot.lock().as_ref().and_then(Weak::upgrade) {
                    let _ = plugins.answer_commit(&request_id, answer);
                }
            });
        });
        let plugins = Arc::new(PluginHost::new(tmp.path().join("plugins"), sink, Limits::default()).unwrap());
        *host_slot.lock() = Some(Arc::downgrade(&plugins));
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
        host.set_plugin_host(&plugins);
        plugins.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
        Self { host, plugins, window, root: root.to_path_buf(), _tmp: tmp }
    }

    fn inv(&self) -> Invocation {
        Invocation { client: Some("main".into()), workspace_root: Some(self.root.clone()), ..Invocation::default() }
    }

    fn choose(&self, stage: &Path, message: &str) {
        let mut window = self.window.lock();
        window.selection = Some(CommitSelection {
            revision: window.revision,
            message: message.into(),
            amend: false,
            repositories: vec![CommitSelectionRepo {
                root: self.root.clone().into(),
                options: CommitOptions { stage: vec![stage.to_path_buf().into()], ..Default::default() },
            }],
        });
    }

    fn selection(&self, stage: &Path) -> CommitSelection {
        CommitSelection {
            revision: self.window.lock().revision,
            message: "fix: check".into(),
            amend: false,
            repositories: vec![CommitSelectionRepo {
                root: self.root.clone().into(),
                options: CommitOptions { stage: vec![stage.to_path_buf().into()], ..Default::default() },
            }],
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_commit_and_shared_checks_read_only_the_selected_svn_change() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let a = root.join("a.txt");
    let b = root.join("b.txt");
    std::fs::write(&a, "one\ntwo\nthree\n").unwrap();
    std::fs::write(&b, "base b\n").unwrap();
    fx.svn(&root, &["add", "-q", "a.txt", "b.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "base"]);
    std::fs::write(&a, "one\nDO NOT COMMIT\nthree\n").unwrap();
    std::fs::write(&b, "changed b\nDO NOT COMMIT\n").unwrap();
    let head_before = fx.svn(&root, &["log", "-q", "--xml", "-r", "HEAD"]);

    let h = Harness::new(&fx.base, &root);
    h.choose(&a, "");
    let out = h.plugins.run_command("test.commit", "describe", None, h.inv()).unwrap();
    assert_eq!(out.as_deref(), Some("chore: modified a.txt"));
    assert_eq!(h.window.lock().message, "chore: modified a.txt");
    assert_eq!(h.window.lock().revision, 8);
    assert!(h.window.lock().requests.iter().any(|r| matches!(r, CommitRequest::Selection)));
    assert_eq!(fx.svn(&root, &["log", "-q", "--xml", "-r", "HEAD"]), head_before, "reading the draft commits nothing");

    let results = ide_host::plugins::commit::plugin_commit_checks(
        &h.host,
        &h.plugins,
        "main",
        h.selection(&a),
        vec![PluginCommitCheckRef { plugin_id: "test.commit".into(), check: "markers".into() }],
        ide_core::RequestId::next(),
    )
    .await
    .unwrap();
    assert_eq!(results.len(), 1);
    let result = &results[0];
    assert_eq!(result.error, None);
    assert_eq!(result.problems.len(), 1);
    let problem = &result.problems[0];
    assert_eq!(problem.message, "Remove the DO NOT COMMIT marker.");
    assert_eq!(problem.path.as_deref(), Some(to_ipc(&a).as_str()), "only the selected file is checked");
    assert_eq!(problem.range.map(|range| range.start.line), Some(1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn svn_pending_commit_works_with_git_disabled_and_respects_trust() {
    let Some(fx) = fixture() else { return };
    let root = fx.checkout("wc");
    let a = root.join("a.txt");
    std::fs::write(&a, "one\n").unwrap();
    fx.svn(&root, &["add", "-q", "a.txt"]);
    fx.svn(&root, &["commit", "-q", "-m", "base"]);
    std::fs::write(&a, "two\n").unwrap();

    let h = Harness::new(&fx.base, &root);
    h.host
        .project("main")
        .unwrap()
        .settings
        .set(SettingsScope::Project, "vcs.git.enabled", serde_json::json!(false))
        .unwrap();
    h.choose(&a, "");
    let out = h.plugins.run_command("test.commit", "describe", None, h.inv()).unwrap();
    assert_eq!(out.as_deref(), Some("chore: modified a.txt"));

    h.host.set_project_trust(&root, false, false).await.unwrap();
    h.window.lock().requests.clear();
    let err = h.plugins.run_command("test.commit", "describe", None, h.inv()).unwrap_err();
    assert!(err.message.contains("Restricted Mode"), "{}", err.message);
    assert!(h.window.lock().requests.is_empty(), "the window is not asked in Restricted Mode");

    let err = ide_host::plugins::commit::plugin_commit_checks(
        &h.host,
        &h.plugins,
        "main",
        h.selection(&a),
        vec![PluginCommitCheckRef { plugin_id: "test.commit".into(), check: "markers".into() }],
        ide_core::RequestId::next(),
    )
    .await
    .unwrap_err();
    assert!(err.message.contains("Restricted Mode"), "{}", err.message);
}

//! A folder open in two windows (the desktop's and a paired phone's) is one project: the same
//! documents, index, language servers, agents and terminals, with its events reaching both.

use crate::common;

use ide_core::{ChangeSet, IdeEvent, SharedSink, TextChange};
use ide_host::{Host, HostConfig, ops};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
#[cfg(unix)]
use std::time::{Duration, Instant};

const DESKTOP: &str = "main";
const PHONE: &str = "mobile-0123456789ab-main";

type Seen = Arc<Mutex<HashMap<String, Vec<IdeEvent>>>>;

/// A host whose window sinks record what each window was sent.
fn host(base: &std::path::Path) -> (Arc<Host>, Seen) {
    let seen: Seen = Arc::default();
    let record = seen.clone();
    let config = HostConfig {
        sink_for: Box::new(move |window| {
            let (record, window) = (record.clone(), window.to_owned());
            let sink: SharedSink = Arc::new(move |event: IdeEvent| {
                record.lock().entry(window.clone()).or_default().push(event);
            });
            sink
        }),
        ..common::host_config(base)
    };
    (Arc::new(Host::new(config)), seen)
}

fn received(seen: &Seen, window: &str, matches: impl Fn(&IdeEvent) -> bool) -> bool {
    seen.lock().get(window).is_some_and(|events| events.iter().any(matches))
}

#[cfg(unix)]
fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
fn shell(root: &std::path::Path) -> ide_terminal::TerminalOptions {
    ide_terminal::TerminalOptions {
        cwd: root.to_path_buf().into(),
        shell: Some("/bin/sh".into()),
        args: vec![],
        env: Default::default(),
        cols: 80,
        rows: 24,
        shell_integration: false,
        use_project_sdks: false,
    }
}

fn project_root(tmp: &tempfile::TempDir) -> std::path::PathBuf {
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.txt"), "hello\n").unwrap();
    root
}

#[test]
fn a_second_window_on_the_same_folder_joins_its_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = project_root(&tmp);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let (host, seen) = host(tmp.path());
        host.trust.decide(&root, true, false).unwrap();
        let desktop = host.open_project(DESKTOP, &root).unwrap();
        let phone = host.open_project(PHONE, &root).unwrap();
        assert!(Arc::ptr_eq(&desktop, &phone), "one project for both windows");
        assert_eq!(host.projects().len(), 1);
        assert_eq!(desktop.views.windows(), [DESKTOP, PHONE]);

        // Project events reach both windows.
        desktop.sink.emit(IdeEvent::VcsChanged { root: root.clone().into() });
        for window in [DESKTOP, PHONE] {
            assert!(received(&seen, window, |e| matches!(e, IdeEvent::VcsChanged { .. })), "{window}");
        }

        // An edit on the phone is the desktop's unsaved edit too, sent to it as a patch.
        let doc = ops::doc::doc_open(&host, PHONE, root.join("a.txt")).await.unwrap();
        let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "phone: ".into() }] };
        let version = ops::doc::doc_edit(&host, PHONE, doc.id, doc.version, edit).await.unwrap();
        let on_desktop = ops::doc::doc_open(&host, DESKTOP, root.join("a.txt")).await.unwrap();
        assert_eq!((on_desktop.id, on_desktop.text.as_str(), on_desktop.dirty), (doc.id, "phone: hello\n", true));
        let patched = |e: &IdeEvent| matches!(e, IdeEvent::DocPatched { version: v, .. } if *v == version);
        assert!(received(&seen, DESKTOP, patched));
        assert!(!received(&seen, PHONE, patched), "the phone already shows its own edit");

        // The phone leaving keeps the project open for the desktop.
        host.close_project(PHONE);
        assert!(host.project(PHONE).is_err());
        let still = host.project(DESKTOP).unwrap();
        assert!(Arc::ptr_eq(&still, &desktop));
        assert_eq!(still.views.windows(), [DESKTOP]);
        assert!(still.documents.by_path(&root.join("a.txt")).is_some(), "unsaved edit kept");
        seen.lock().clear();
        still.sink.emit(IdeEvent::VcsChanged { root: root.clone().into() });
        assert!(!received(&seen, PHONE, |_| true), "a window that left gets no more events");

        // Back on the phone: the same project again.
        let again = host.open_project(PHONE, &root).unwrap();
        assert!(Arc::ptr_eq(&again, &desktop));
        host.close_project(DESKTOP);
        host.close_project(PHONE);
        assert!(host.projects().is_empty());
    });
}

#[cfg(unix)]
#[test]
fn terminals_belong_to_the_project_and_close_with_its_last_window() {
    let tmp = tempfile::tempdir().unwrap();
    let root = project_root(&tmp);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let (host, seen) = host(tmp.path());
        host.trust.decide(&root, true, false).unwrap();
        host.open_project(DESKTOP, &root).unwrap();
        host.open_project(PHONE, &root).unwrap();

        let desktop_output = Arc::new(Mutex::new(String::new()));
        let into = desktop_output.clone();
        let info = ops::term::term_spawn(
            &host,
            DESKTOP,
            shell(&root),
            ops::Channel::new(move |s: String| into.lock().push_str(&s)),
        )
        .await
        .unwrap();
        let opened = |e: &IdeEvent| matches!(e, IdeEvent::TerminalOpened { terminal, .. } if *terminal == info.id);
        assert!(received(&seen, PHONE, opened), "the phone hears of the desktop's terminal");
        assert!(!received(&seen, DESKTOP, opened));

        let listed = ops::term::term_list(&host, PHONE).await;
        assert_eq!(listed.iter().map(|s| (s.id, s.shown)).collect::<Vec<_>>(), [(info.id, false)]);
        assert!(ops::term::term_list(&host, DESKTOP).await[0].shown);

        let phone_output = Arc::new(Mutex::new(String::new()));
        let into = phone_output.clone();
        ops::term::term_attach(
            &host,
            PHONE,
            info.id,
            0,
            0,
            ops::Channel::new(move |s: String| into.lock().push_str(&s)),
        )
        .await
        .unwrap();
        ops::term::term_write(&host, info.id, "echo shared-$((40+2))\n".into()).unwrap();
        until("output in both windows", || {
            desktop_output.lock().contains("shared-42") && phone_output.lock().contains("shared-42")
        });

        // The desktop leaving the project releases the terminal once it has left (its UI hears of
        // the switch after the backend made it); the phone still shows it.
        host.close_project(DESKTOP);
        ops::term::term_release(&host, DESKTOP, info.id).unwrap();
        assert!(host.terminals.contains(info.id), "the phone still shows the project");
        assert!(!ops::term::term_list(&host, PHONE).await.is_empty());
        // Released by its last window, it ends.
        ops::term::term_release(&host, PHONE, info.id).unwrap();
        until("the terminal to close", || !host.terminals.contains(info.id));
        host.close_project(PHONE);
    });
}

#[test]
fn each_window_of_a_shared_project_gets_agent_events() {
    let tmp = tempfile::tempdir().unwrap();
    let root = project_root(&tmp);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let (host, _) = host(tmp.path());
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project(DESKTOP, &root).unwrap();
        host.open_project(PHONE, &root).unwrap();
        // Both windows call themselves `main`.
        let desktop = ops::agent::agent_subscribe(&host, DESKTOP, ops::Channel::new(|_| {}), "main".into()).unwrap();
        let phone =
            ops::agent::agent_subscribe_mobile(&host, PHONE, ops::Channel::new(|_| {}), "main".into()).await.unwrap();
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD.decode(phone).unwrap();
        let snapshot: serde_json::Value = serde_json::from_reader(flate2::read::GzDecoder::new(&bytes[..])).unwrap();
        assert_eq!(snapshot[0], serde_json::to_value(desktop).unwrap());
        let mut subscribers = project.agents.subscribers();
        subscribers.retain(|s| !s.starts_with("__"));
        subscribers.sort();
        assert_eq!(subscribers, ["main".to_owned(), format!("{PHONE}/main")]);
        host.close_project(PHONE);
        let mut subscribers = project.agents.subscribers();
        subscribers.retain(|s| !s.starts_with("__"));
        assert_eq!(subscribers, ["main"], "a window that left stops getting agent events");
        host.close_project(DESKTOP);
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn joining_an_open_project_keeps_its_untitled_buffer_of_the_same_key() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (root_a, root_b) = (base.join("a"), base.join("b"));
    std::fs::create_dir_all(&root_a).unwrap();
    std::fs::create_dir_all(&root_b).unwrap();
    let (host, _seen) = host(&base.join("app"));
    let draft = |text: &str| ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: text.into() }] };

    let a = host.open_project("w1", &root_a).unwrap();
    let a_doc = a.documents.open_untitled(None).unwrap();
    a.documents.edit(a_doc.id, a_doc.version, draft("draft of A")).unwrap();
    let b = host.open_project("w2", &root_b).unwrap();
    let b_doc = b.documents.open_untitled(None).unwrap();
    b.documents.edit(b_doc.id, b_doc.version, draft("draft of B")).unwrap();
    assert_eq!(a_doc.path, b_doc.path, "both are untitled:Untitled-1");
    assert!(!Arc::ptr_eq(&a, &b));

    let joined = host.open_project("w1", &root_b).unwrap();
    assert!(Arc::ptr_eq(&joined, &b), "w1 joined w2's project");
    let after = b.documents.snapshot(b_doc.id).unwrap();
    assert_eq!(after.text, "draft of B", "w2's draft must not be replaced by the joining window's");
    let mut buffers = b.documents.untitled_buffers();
    buffers.sort_by(|x, y| x.0.cmp(&y.0));
    assert_eq!(
        buffers,
        vec![
            ("untitled:Untitled-1".to_owned(), "draft of B".to_owned(), true),
            ("untitled:Untitled-2".to_owned(), "draft of A".to_owned(), true),
        ]
    );
    host.close_project("w1");
    host.close_project("w2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_phone_switching_between_desktop_projects_keeps_their_untitled_buffers() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (root_a, root_b) = (base.join("a"), base.join("b"));
    std::fs::create_dir_all(&root_a).unwrap();
    std::fs::create_dir_all(&root_b).unwrap();
    let (host, _seen) = host(&base.join("app"));
    let draft = |text: &str| ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: text.into() }] };

    let a = host.open_project(DESKTOP, &root_a).unwrap();
    let a_doc = a.documents.open_untitled(None).unwrap();
    a.documents.edit(a_doc.id, a_doc.version, draft("draft of A")).unwrap();
    let b = host.open_project("project-1", &root_b).unwrap();
    let b_doc = b.documents.open_untitled(None).unwrap();
    b.documents.edit(b_doc.id, b_doc.version, draft("draft of B")).unwrap();

    assert!(Arc::ptr_eq(&host.open_project(PHONE, &root_a).unwrap(), &a));
    assert!(Arc::ptr_eq(&host.open_project(PHONE, &root_b).unwrap(), &b));
    assert_eq!(b.documents.snapshot(b_doc.id).unwrap().text, "draft of B");
    assert_eq!(a.documents.untitled_buffers(), vec![("untitled:Untitled-1".to_owned(), "draft of A".to_owned(), true)]);
    assert_eq!(b.documents.untitled_buffers(), vec![("untitled:Untitled-1".to_owned(), "draft of B".to_owned(), true)]);
    host.close_project(PHONE);
    host.close_project(DESKTOP);
    host.close_project("project-1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_light_edit_window_joining_an_open_project_keeps_its_untitled_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root_b = base.join("b");
    std::fs::create_dir_all(&root_b).unwrap();
    let (host, _seen) = host(&base.join("app"));
    let draft = |text: &str| ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: text.into() }] };

    let light = host.open_light_empty("w1").unwrap();
    let light_doc = light.documents.open_untitled(None).unwrap();
    light.documents.edit(light_doc.id, light_doc.version, draft("draft of the LightEdit window")).unwrap();
    let b = host.open_project("w2", &root_b).unwrap();
    let b_doc = b.documents.open_untitled(None).unwrap();
    b.documents.edit(b_doc.id, b_doc.version, draft("draft of B")).unwrap();

    let opened = ops::project::open_project(&host, "w1", root_b.clone()).await.unwrap();
    assert!(Arc::ptr_eq(&host.project("w1").unwrap(), &b));
    let renamed = opened.carried_untitled.unwrap();
    assert_eq!(renamed["untitled:Untitled-1"], "untitled:Untitled-2");
    assert_eq!(b.documents.snapshot(b_doc.id).unwrap().text, "draft of B");
    let mut buffers = b.documents.untitled_buffers();
    buffers.sort_by(|x, y| x.0.cmp(&y.0));
    assert_eq!(
        buffers,
        vec![
            ("untitled:Untitled-1".to_owned(), "draft of B".to_owned(), true),
            ("untitled:Untitled-2".to_owned(), "draft of the LightEdit window".to_owned(), true),
        ]
    );
    let carried = ops::doc::doc_open_untitled(&host, "w1", Some(renamed["untitled:Untitled-1"].clone())).await.unwrap();
    assert_ne!(carried.id, light_doc.id);
    assert_ne!(carried.id, b_doc.id);
    assert_eq!(carried.text, "draft of the LightEdit window");
    assert!(carried.dirty);
    assert!(ops::project::open_project(&host, "w1", root_b).await.unwrap().carried_untitled.is_none());
    ops::doc::doc_close(&host, "w1", carried.id).await.unwrap();
    assert!(b.documents.snapshot(carried.id).is_err(), "the carried tab owns the only reference");
    assert_eq!(b.documents.snapshot(b_doc.id).unwrap().text, "draft of B");
    host.close_project("w1");
    host.close_project("w2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_open_failure_keeps_the_source_draft() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let source = project_root(&tmp);
    let destination = base.join("destination");
    std::fs::create_dir(&destination).unwrap();
    let app = base.join("app");
    let (host, _) = host(&app);
    let active = host.open_project(DESKTOP, &source).unwrap();
    let doc = active.documents.open_untitled(None).unwrap();
    let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "source draft".into() }] };
    active.documents.edit(doc.id, doc.version, edit).unwrap();

    let hash = blake3::hash(destination.to_string_lossy().as_bytes()).to_hex();
    std::fs::write(app.join("data/history").join(&hash.as_str()[..16]), "blocks Local History").unwrap();
    assert!(ops::project::open_project(&host, DESKTOP, destination).await.is_err());
    let remaining = host.project(DESKTOP).expect("the source project remains attached");
    assert!(Arc::ptr_eq(&active, &remaining));
    let draft = remaining.documents.snapshot(doc.id).unwrap();
    assert_eq!((draft.text.as_str(), draft.dirty), ("source draft", true));
    host.close_project(DESKTOP);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_and_phone_share_task_organization() {
    use ide_agent::{AgentEvent, AgentTaskGroup, AgentTaskOrganization};
    use ops::agent::agent_organize;

    let tmp = tempfile::tempdir().unwrap();
    let root = project_root(&tmp);
    let (host, _) = host(tmp.path());
    host.open_project(PHONE, &root).unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let subscribe = |window: &'static str| {
        let seen = events.clone();
        let channel = ops::Channel::new(move |event| {
            if let AgentEvent::TaskOrganization { revision, organization } = event {
                seen.lock().push((window, revision, organization.pinned));
            }
        });
        ops::agent::agent_subscribe(&host, window, channel, "main".into()).unwrap();
    };
    subscribe(PHONE);
    let (_, initial, _) = agent_organize(&host, PHONE, root.clone().into(), 0, None).await.unwrap();
    assert_eq!(initial, 0);
    host.open_project(DESKTOP, &root).unwrap();
    subscribe(DESKTOP);
    let desktop = AgentTaskOrganization {
        pinned: vec!["a".into(), "b".into(), "c".into()],
        groups: vec![AgentTaskGroup { id: "g".into(), name: "组".into() }],
        group_of: [("old".into(), "g".into())].into(),
        order: [("pinned".into(), vec!["b".into(), "a".into()])].into(),
    };
    let (accepted, revision, mut list) =
        agent_organize(&host, DESKTOP, root.clone().into(), 0, Some(desktop.clone())).await.unwrap();
    assert!(accepted);
    assert!(events.lock().contains(&(PHONE, revision, desktop.pinned.clone())));
    list.pinned.pop();
    let (accepted, next, _) =
        agent_organize(&host, PHONE, root.clone().into(), revision, Some(list.clone())).await.unwrap();
    assert!(accepted);
    assert!(events.lock().contains(&(DESKTOP, next, list.pinned.clone())));
    let (accepted, _, _) =
        agent_organize(&host, DESKTOP, root.clone().into(), revision, Some(desktop.clone())).await.unwrap();
    assert!(!accepted, "a stale write cannot undo the phone edit");
    host.close_project(PHONE);
    host.close_project(DESKTOP);
    host.open_project(DESKTOP, &root).unwrap();
    let (accepted, _, saved) = agent_organize(&host, DESKTOP, root.into(), 0, Some(desktop)).await.unwrap();
    assert!(!accepted, "reopening must keep the latest shared list");
    assert_eq!(serde_json::to_value(saved).unwrap(), serde_json::to_value(list).unwrap());
    host.close_project(DESKTOP);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notebook_close_releases_only_the_last_window() {
    use ide_notebook::NotebookEdit;
    let tmp = tempfile::tempdir().unwrap();
    let root = project_root(&tmp);
    let path = root.join("shared.ipynb");
    let file = serde_json::json!({
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [{"id": "a", "cell_type": "code", "metadata": {}, "source": "before",
                   "outputs": [], "execution_count": null}]
    });
    std::fs::write(&path, file.to_string()).unwrap();
    let (host, _) = host(tmp.path());
    let path = path.to_string_lossy().into_owned();
    host.open_project(DESKTOP, &root).unwrap();
    host.open_project(PHONE, &root).unwrap();
    let open = |window| ops::notebook::notebook_open(&host, window, path.clone());
    let first = open(DESKTOP).await.unwrap();
    let id = first.id;
    assert_eq!(open(PHONE).await.unwrap().id, id);
    assert_eq!(open(PHONE).await.unwrap().id, id);
    let edit = NotebookEdit::SetSource { cell: "a".into(), source: "unsaved".into() };
    ops::notebook::notebook_edit(&host, DESKTOP, id.clone(), first.version, edit).await.unwrap();
    ops::notebook::notebook_close(&host, PHONE, id.clone()).await.unwrap();
    ops::notebook::notebook_close(&host, PHONE, id.clone()).await.unwrap();
    let current = ops::notebook::notebook_get(&host, DESKTOP, id.clone()).unwrap();
    assert!(current.dirty);
    assert_eq!(current.cells[0].source, "unsaved");
    ops::notebook::notebook_close(&host, DESKTOP, id.clone()).await.unwrap();
    assert!(ops::notebook::notebook_get(&host, DESKTOP, id).is_err());

    let orphan = open(PHONE).await.unwrap().id;
    host.close_project(PHONE);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while ops::notebook::notebook_get(&host, DESKTOP, orphan.clone()).is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    host.close_project(DESKTOP);
}

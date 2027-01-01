//! Closing a project takes the background processes of its window with it, as IDEA does,
//! and leaves the other windows' processes alone.

use crate::common;

use ide_host::{Host, ops};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn options(root: &std::path::Path) -> ide_terminal::TerminalOptions {
    ide_terminal::TerminalOptions {
        cwd: root.to_path_buf().into(),
        // A fixed shell: the test must not depend on the login shell of this machine.
        shell: Some("/bin/sh".into()),
        args: vec![],
        env: Default::default(),
        cols: 80,
        rows: 24,
        shell_integration: false,
        use_project_sdks: false,
    }
}

#[test]
fn closing_a_project_closes_its_terminals_and_keeps_other_windows() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = Arc::new(Host::new(common::host_config(tmp.path())));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project_shell = ops::term::term_spawn(&host, "main", options(&root), ops::Channel::new(|_| {}))
            .await
            .expect("project terminal");
        let other_shell = ops::term::term_spawn(&host, "other", options(&root), ops::Channel::new(|_| {}))
            .await
            .expect("other terminal");
        assert_eq!(host.terminals.list().len(), 2);

        host.close_project("main");

        let left: Vec<_> = host.terminals.list().into_iter().map(|t| t.id).collect();
        assert!(!left.contains(&project_shell.id), "the closing window's shell is gone");
        assert!(left.contains(&other_shell.id), "another window keeps its shell");
        host.terminals.kill_key("other");
    });
}

/// The desktop closes a project on the event-loop thread while runtime workers may be
/// blocked waiting for that thread (IPC responses, window queries): closing must not
/// wait for workers that need the runtime, and exit still waits for them once free.
#[test]
fn detached_close_returns_while_runtime_workers_wait_for_the_closing_thread() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
    let _guard = runtime.enter();
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    // Occupy the only runtime worker until "the event loop" answers.
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    runtime.spawn(async move {
        started_tx.send(()).unwrap();
        let _ = release_rx.recv();
    });
    started_rx.recv().unwrap();

    let (closed_tx, closed_rx) = std::sync::mpsc::channel();
    let closer = host.clone();
    std::thread::spawn(move || {
        closer.close_project_detached("main");
        let _ = closed_tx.send(());
    });
    let returned = closed_rx.recv_timeout(Duration::from_secs(5));
    release_tx.send(()).unwrap();
    assert!(returned.is_ok(), "closing waited for a runtime worker that waits for the closing thread");
    assert!(host.project("main").is_err(), "the window no longer has the project");
    host.open_project("main", &root).expect("the window opens a project once the close has finished");

    let started = Instant::now();
    host.shutdown_notebooks_on_exit();
    assert!(started.elapsed() < Duration::from_secs(5), "exit joined the finished close instead of timing out");
}

/// `Documents` keeps the language manager alive through its observers and the manager once held the
/// documents back, so a closed project's documents (and everything they reference) were never freed.
/// Checked for the synchronous close and for the detached close that a window uses.
#[test]
fn closing_a_project_frees_its_documents() {
    for detached in [false, true] {
        assert_close_frees_documents(detached);
    }
}

fn assert_close_frees_documents(detached: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _guard = runtime.enter();
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let (documents, languages) = {
        let project = host.project("main").unwrap();
        (Arc::downgrade(&project.documents), Arc::downgrade(&project.languages))
    };
    assert!(documents.upgrade().is_some(), "the open project owns its documents");

    if detached {
        host.close_project_detached("main");
    } else {
        host.close_project("main");
    }
    // The detached close drops the project on its own thread.
    let deadline = Instant::now() + Duration::from_secs(5);
    while documents.upgrade().is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }

    assert!(documents.upgrade().is_none(), "detached={detached}: the documents of a closed project are still alive");
    assert!(
        languages.upgrade().is_none(),
        "detached={detached}: the language registry of a closed project is still alive"
    );
}

/// `begin_close` runs on the UI thread; it must not wait on the `operations`
/// mutex while a workspace edit is in flight.
#[test]
fn detached_close_returns_while_workspace_edit_holds_operations() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _guard = runtime.enter();
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let documents_ref = {
        let project = host.project("main").unwrap();
        Arc::downgrade(&project.documents)
    };
    let documents = host.project("main").unwrap().documents.clone();
    std::thread::spawn(move || documents.test_hold_operations_until(&ready_tx, release_rx));
    ready_rx.recv_timeout(Duration::from_secs(5)).expect("workspace edit holds operations");

    let (closed_tx, closed_rx) = std::sync::mpsc::channel();
    let closer = host.clone();
    std::thread::spawn(move || {
        closer.close_project_detached("main");
        let _ = closed_tx.send(());
    });
    let returned = closed_rx.recv_timeout(Duration::from_secs(5));
    assert!(returned.is_ok(), "closing waited on a workspace edit in flight");
    assert!(host.project("main").is_err(), "the window no longer has the project");
    release_tx.send(()).unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    while documents_ref.upgrade().is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(documents_ref.upgrade().is_none(), "documents are freed after the held workspace edit finishes");
}

#[test]
fn switching_projects_closes_active_tasks_and_prompts_in_the_window() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let project_a = base.join("java-app");
    let project_b = base.join("branchlog");
    std::fs::create_dir_all(&project_a).unwrap();
    std::fs::create_dir_all(&project_b).unwrap();
    std::fs::write(project_b.join("README.md"), "# branchlog\n").unwrap();

    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _guard = runtime.enter();
    let seen: Arc<std::sync::Mutex<Vec<ide_core::IdeEvent>>> = Arc::default();
    let record = seen.clone();
    let host = Arc::new(Host::new(ide_host::HostConfig {
        sink_for: Box::new(move |_| {
            let record = record.clone();
            Arc::new(move |event: ide_core::IdeEvent| record.lock().unwrap().push(event))
        }),
        ..common::host_config(&base)
    }));
    host.trust.decide(&project_a, true, false).unwrap();
    host.trust.decide(&project_b, true, false).unwrap();

    let a = host.open_project("main", &project_a).unwrap();
    let import_task = ide_core::TaskId::next();
    a.sink.emit(ide_core::IdeEvent::Task {
        id: import_task,
        title: "Importing project".into(),
        message: None,
        fraction: None,
        done: false,
        cancellable: false,
    });
    a.sink.emit(ide_core::IdeEvent::LspMessageRequest {
        id: 42,
        server: "dart".into(),
        message: "Rename anyway?".into(),
        actions: vec!["Rename".into()],
    });
    seen.lock().unwrap().clear();

    // Switching in place detaches "main" from project_a before project_a finishes shutting down.
    host.open_project("main", &project_b).unwrap();

    let events = seen.lock().unwrap().clone();
    assert!(
        events.iter().any(|e| matches!(
            e,
            ide_core::IdeEvent::Task { id, title, done: true, cancellable: false, .. }
                if *id == import_task && title == "Importing project"
        )),
        "switching projects must end the previous project's active task in this window: {events:?}"
    );
    assert!(
        events.iter().any(|e| matches!(e, ide_core::IdeEvent::LspMessageRequestDone { id: 42 })),
        "switching projects must close the previous project's open LSP prompt: {events:?}"
    );
    host.close_project("main");
}

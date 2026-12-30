//! Its own binary: the test ignores SIGINT for the whole process.
#![cfg(unix)]

use ide_core::{IdeEvent, SharedSink};
use ide_run::{ProcessManager, RunConfig, StartOptions};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

#[test]
fn a_stop_ends_a_program_although_the_ide_was_started_with_sigint_ignored() {
    // SAFETY: plain syscall, before anything else runs in this process.
    unsafe { libc::signal(libc::SIGINT, libc::SIG_IGN) };
    let tmp = tempfile::tempdir().unwrap();
    let (tx, events) = mpsc::channel();
    let tx = Mutex::new(tx);
    let sink: SharedSink = Arc::new(move |e: IdeEvent| {
        let _ = tx.lock().unwrap().send(e);
    });
    let config = RunConfig {
        id: "app".into(),
        name: "app".into(),
        kind: "shell".into(),
        command: "sleep".into(),
        args: vec!["60".into()],
        cwd: None,
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let pm = ProcessManager::new();
    let info = pm.start(tmp.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).expect("start");

    pm.stop(info.id).unwrap();
    let exit = events.recv_timeout(Duration::from_secs(5));
    pm.kill_all();
    assert!(matches!(exit, Ok(IdeEvent::RunExited { run, .. }) if run == info.id), "still running: {exit:?}");
}

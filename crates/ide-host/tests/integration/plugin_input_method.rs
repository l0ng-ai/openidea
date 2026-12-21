//! API 1.25 `input-method-changed`: capability gating and delivery of OS input-method state.
use crate::common;

use ide_core::error::ErrorKind;
use ide_host::plugins::{Consent, PluginHost};
use ide_host::{Host, HostConfig};
use ide_plugin::{EventKind, InputMethodChangedEvent, Invocation, Limits, WorkbenchEvent};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const ID: &str = "test.input-method";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/input-method")
}

#[tokio::test(flavor = "multi_thread")]
async fn input_method_changed_requires_events_input_and_delivers_state() {
    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();

    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();

    let inv = || Invocation { client: Some("main".into()), workspace_root: Some(root.clone()), ..Default::default() };

    // 1. Denied without `events.input`.
    let denied = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-denied"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    denied.install_from_dir(&fixture(), &Consent { optional: vec![], signer_change: true }).unwrap();

    let (p, i) = (denied.clone(), inv());
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe", None, i)).await.unwrap().unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);

    // 2. Granted `events.input`: subscribing makes the host ask the UI for the event,
    //    and a posted state change reaches the plugin as `Event::Other`.
    let granted = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-granted"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    host.set_plugin_host(&granted);
    granted.install_from_dir(&fixture(), &Consent::all()).unwrap();

    let (p, i) = (granted.clone(), inv());
    tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe", None, i)).await.unwrap().unwrap();
    assert!(granted.event_kinds().contains(&EventKind::InputMethodChanged));

    granted.post_events(
        Some("main"),
        vec![WorkbenchEvent::InputMethodChanged(InputMethodChangedEvent {
            language: "CN".into(),
            hkl: "08040804".into(),
            ime_open: true,
            ..Default::default()
        })],
    );

    let (p, i) = (granted.clone(), inv());
    let drained = tokio::task::spawn_blocking(move || {
        // Input-method changes bypass the idle batch so the plugin can react before the next keystroke.
        p.flush_events_at(std::time::Instant::now());
        assert!(p.wait_events(Duration::from_secs(5)), "input-method-changed event was not delivered");
        p.run_command(ID, "drain", None, i).unwrap().unwrap_or_default()
    })
    .await
    .unwrap();
    let event: serde_json::Value = serde_json::from_str(&drained).unwrap();
    assert_eq!(event["language"], "CN");
    assert_eq!(event["hkl"], "08040804");
    assert_eq!(event["imeOpen"], true);
    assert_eq!(event["seq"], 1);
    assert_eq!(event["activation_reason"], "activated");
    assert!(event.get("surface").is_none_or(|s| s.is_null()));
}

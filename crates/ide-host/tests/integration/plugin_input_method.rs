//! Optional input-method event delivery (API 1.25) and read-only state queries (API 1.26).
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

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures").join(name)
}

#[tokio::test(flavor = "multi_thread")]
async fn input_method_changed_requires_events_input_and_delivers_state() {
    check_event_fixture("input-method").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn released_api_125_input_method_component_still_receives_the_original_event() {
    // Frozen release binary, not the fixture recompiled against today's SDK.
    check_event_fixture("input-method-api125").await;
}

async fn check_event_fixture(name: &str) {
    let fixture = fixture(name);
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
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
    denied.install_from_dir(&fixture, &Consent { optional: vec![], signer_change: true }).unwrap();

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
    granted.install_from_dir(&fixture, &Consent::all()).unwrap();

    let (p, i) = (granted.clone(), inv());
    tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe", None, i)).await.unwrap().unwrap();
    assert!(granted.event_kinds().contains(&EventKind::InputMethodChanged));

    granted.post_events(
        Some("main"),
        vec![WorkbenchEvent::InputMethodChanged(InputMethodChangedEvent {
            language: "CN".into(),
            hkl: "08040804".into(),
            ime_open: true,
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
    assert_eq!(drained, r#"{"language":"CN","hkl":"08040804","imeOpen":true}"#);
}

#[tokio::test(flavor = "multi_thread")]
async fn current_input_method_is_a_fresh_window_scoped_read_under_the_optional_grant() {
    const SNAPSHOT_ID: &str = "test.input-method-snapshot";
    use ide_plugin::InputMethodSnapshot;
    use std::sync::Mutex;

    let tmp = tempfile::tempdir().unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    host.open_project("main", &root).unwrap();
    host.open_project("second", &root).unwrap();
    let plugins = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    host.set_plugin_host(&plugins);
    let fixture = fixture("input-method-snapshot");
    plugins.install_from_dir(&fixture, &Consent { optional: vec![], signer_change: true }).unwrap();

    tokio::task::spawn_blocking(move || {
        let query = |client: Option<&str>| {
            let inv = Invocation {
                client: client.map(str::to_owned),
                workspace_root: client.map(|_| root.clone()),
                ..Default::default()
            };
            plugins.run_command(SNAPSHOT_ID, "current", None, inv)
        };
        let read = |client| -> serde_json::Value {
            serde_json::from_str(&query(client).unwrap().expect("fixture must return a JSON result")).unwrap()
        };

        // Even a headless host must distinguish missing consent from a missing reader.
        assert_eq!(query(Some("main")).unwrap_err().kind, ErrorKind::PermissionDenied);
        plugins.set_capability(SNAPSHOT_ID, "events.input", true).unwrap();

        // The component is real. This test does not change or inspect the test machine's input method.
        assert_eq!(read(Some("main")), serde_json::Value::Null, "headless host has no desktop reader");
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = calls.clone();
        plugins.set_input_method_reader(Arc::new(move |client| {
            let mut seen = recorded.lock().unwrap();
            seen.push(client.to_owned());
            // Simulate a foreground main window, an unfocused second window and a later
            // change without a plugin event. The returned identifier is intentionally opaque.
            Ok((client == "main").then(|| InputMethodSnapshot {
                source_id: format!("fixture.source.{}", seen.len()),
                language: (seen.len() == 1).then(|| "zh-Hant".to_owned()),
                ime_open: (seen.len() == 1).then_some(true),
            }))
        }));
        assert_eq!(read(None), serde_json::Value::Null, "a windowless invocation must not pick a window");
        assert!(calls.lock().unwrap().is_empty());
        assert_eq!(
            read(Some("main")),
            serde_json::json!({
                "sourceId": "fixture.source.1", "language": "zh-Hant", "imeOpen": true,
            })
        );
        assert_eq!(read(Some("second")), serde_json::Value::Null, "must not reuse main's previous value");
        assert_eq!(
            read(Some("main")),
            serde_json::json!({"sourceId": "fixture.source.3", "language": null, "imeOpen": null}),
            "must sample without waiting for an event and preserve unknown fields",
        );
        assert_eq!(*calls.lock().unwrap(), ["main", "second", "main"]);

        plugins.set_capability(SNAPSHOT_ID, "events.input", false).unwrap();
        let error = query(Some("main")).unwrap_err();
        assert_eq!(error.kind, ErrorKind::PermissionDenied);
        assert_eq!(calls.lock().unwrap().len(), 3, "reject a revoked grant before reaching the reader");
    })
    .await
    .unwrap();
}

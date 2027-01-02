//! End-to-end WASM fixture test for API 1.24 `run.refresh-configurations(project)`:
//! re-entrancy rejection inside `execution_configurations`, async refresh without
//! command deadlock, `ops::run::configs` + `run_detection()` update, and unrelated-project no-op.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::ops;
use ide_host::plugins::{Consent, HostWorkspace, PluginEvent, PluginHost};
use ide_host::{Host, HostConfig};
use ide_plugin::{Invocation, Limits};
use parking_lot::Mutex;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// A plugin event and the window it was sent to.
type WindowEvent = (Option<String>, PluginEvent);

const ID: &str = "test.run-refresh";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-refresh")
}

#[tokio::test(flavor = "multi_thread")]
async fn plugin_refresh_run_configurations_end_to_end() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    let other_root = base.join("other-project");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&other_root).unwrap();
    std::fs::write(root.join("run-refresh.marker"), "ok\n").unwrap();

    let host = Arc::new(Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) }));
    host.trust.decide(&root, true, false).unwrap();
    host.trust.decide(&other_root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    host.open_project("other", &other_root).unwrap();

    let events: Arc<Mutex<Vec<WindowEvent>>> = Arc::default();
    let sink = {
        let events = events.clone();
        Arc::new(move |client: Option<&str>, event: PluginEvent| {
            events.lock().push((client.map(str::to_owned), event));
        })
    };
    let plugins = Arc::new(
        PluginHost::new(base.join("plugins"), sink, Limits { timeout: Duration::from_secs(5), ..Default::default() })
            .unwrap(),
    );
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    host.set_plugin_host(&plugins);
    plugins.install_from_dir(&fixture(), &Consent::all()).unwrap();

    let tool = base.join("refresh-tool");
    std::fs::write(&tool, "").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    plugins.choose_program(ID, "process:refresh-tool", Some(&root), Some(&tool)).unwrap();

    // Initial `ops::run::configs` listing refreshes plugins and proves re-entrant call was rejected.
    let h = host.clone();
    tokio::task::spawn_blocking(move || ops::run::configs(&h, "main").unwrap()).await.unwrap();
    let initial = plugins.run_detection().detect(&root);
    assert!(initial.iter().any(|c| c.id == format!("plugin:{ID}:initial")), "expected initial config: {initial:?}");

    let (p, r) = (plugins.clone(), root.clone());
    let reentrant = tokio::task::spawn_blocking(move || {
        let inv = Invocation { client: Some("main".into()), workspace_root: Some(r), ..Default::default() };
        p.run_command(ID, "reentrant-status", None, inv)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(reentrant.as_deref(), Some("rejected"));

    // Updating targets inside a command triggers async refresh without deadlock.
    events.lock().clear();
    let (p, r) = (plugins.clone(), root.clone());
    tokio::task::spawn_blocking(move || {
        let inv = Invocation { client: Some("main".into()), workspace_root: Some(r), ..Default::default() };
        p.run_command(ID, "set-targets", Some("alpha,beta"), inv)
    })
    .await
    .unwrap()
    .unwrap();

    assert!(events.lock().iter().any(|(client, event)| {
        client.as_deref() == Some("main")
            && matches!(event, PluginEvent::RunConfigurationsChanged { plugin_id, root: ev_root }
                if plugin_id == ID && ev_root.0 == to_ipc(&root))
    }));

    let h = host.clone();
    tokio::task::spawn_blocking(move || ops::run::configs(&h, "main").unwrap()).await.unwrap();
    let updated = plugins.run_detection().detect(&root);
    assert!(updated.iter().any(|c| c.id == format!("plugin:{ID}:alpha")), "missing alpha: {updated:?}");
    assert!(updated.iter().any(|c| c.id == format!("plugin:{ID}:beta")), "missing beta: {updated:?}");
    assert!(!updated.iter().any(|c| c.id == format!("plugin:{ID}:initial")), "stale initial remained: {updated:?}");

    // Refreshing from a window whose project has no marker or cache is a no-op.
    events.lock().clear();
    let (p, r) = (plugins.clone(), other_root.clone());
    tokio::task::spawn_blocking(move || {
        let inv = Invocation { client: Some("other".into()), workspace_root: Some(r), ..Default::default() };
        p.run_command(ID, "refresh-none", None, inv)
    })
    .await
    .unwrap()
    .unwrap();
    assert!(events.lock().is_empty(), "unrelated project emitted events: {:?}", *events.lock());
}

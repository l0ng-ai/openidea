//! API 1.26 `problems-changed-paths`: capability/API gating, path filtering,
//! bounded payloads, and version skew with the legacy `problems-changed` event.
use crate::common;

use ide_core::error::ErrorKind;
use ide_core::ipc_path::to_ipc;
use ide_core::{Diagnostic, Pos, Range, Severity};
use ide_host::plugins::*;
use ide_host::{Host, HostConfig};
use ide_plugin::{EventKind, Invocation, Limits, ProblemsChangedPathsEvent, WorkbenchEvent};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const ID: &str = "decorations";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/decorations")
}

fn limits() -> Limits {
    Limits { timeout: Duration::from_secs(5), ..Default::default() }
}

fn setup(tmp: &Path, plugins: &str) -> (Arc<Host>, Arc<PluginHost>, PathBuf) {
    let root = ide_core::canonicalize(tmp).unwrap().join("project");
    std::fs::create_dir_all(root.join("src")).unwrap();
    let host = Arc::new(Host::new(HostConfig { local_data_dir: tmp.join("local"), ..common::host_config(tmp) }));
    host.open_project("main", &root).unwrap();
    let plugins = Arc::new(PluginHost::new(tmp.join(plugins), Arc::new(|_: Option<&str>, _| {}), limits()).unwrap());
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    host.set_plugin_host(&plugins);
    plugins.install_from_dir(&fixture(), &Consent::all()).unwrap();
    (host, plugins, root)
}

fn inv(root: &Path) -> Invocation {
    Invocation { client: Some("main".into()), workspace_root: Some(root.to_path_buf()), ..Default::default() }
}

fn publish(host: &Host, root: &Path, name: &str, message: &str) -> PathBuf {
    let path = root.join("src").join(name);
    std::fs::write(&path, "text").unwrap();
    host.project("main").unwrap().sink.emit(ide_core::IdeEvent::Diagnostics {
        path: path.clone().into(),
        source: "test".into(),
        items: vec![Diagnostic {
            range: Range::new(Pos::new(0, 0), Pos::new(0, 4)),
            severity: Severity::Warning,
            message: message.into(),
            source: Some("test".into()),
            code: None,
            unnecessary: false,
            deprecated: false,
            server: None,
        }],
    });
    path
}

async fn run(plugins: &Arc<PluginHost>, command: &'static str, arg: Option<String>, inv: Invocation) -> String {
    let plugins = plugins.clone();
    tokio::task::spawn_blocking(move || plugins.run_command(ID, command, arg.as_deref(), inv).unwrap())
        .await
        .unwrap()
        .unwrap_or_default()
}

async fn deliver(plugins: &Arc<PluginHost>, inv: Invocation) -> String {
    let plugins = plugins.clone();
    tokio::task::spawn_blocking(move || {
        plugins.flush_events_at(Instant::now());
        assert!(plugins.wait_events(Duration::from_secs(5)), "problem event was not delivered");
        plugins.run_command(ID, "drain-problems", None, inv).unwrap().unwrap_or_default()
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn problems_changed_paths_require_events_and_advertise_legacy() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();

    // 1. Denied without the `events` capability, without trapping the instance.
    let denied = Arc::new(
        PluginHost::new(tmp.path().join("plugins-denied"), Arc::new(|_: Option<&str>, _| {}), limits()).unwrap(),
    );
    host.set_plugin_host(&denied);
    denied.install_from_dir(&fixture(), &Consent { optional: vec![], signer_change: true }).unwrap();
    let (p, i) = (denied.clone(), inv(&root));
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe-problems-paths", None, i))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("events"), "{err:?}");
    let info = denied.info_of(ID).unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");

    // 2. A pre-1.26 plugin is refused by `require_api` when subscribing to paths; the legacy
    //    subscription still works on 1.25.
    let old_pkg = tmp.path().join("decorations-125");
    std::fs::create_dir_all(old_pkg.join("dist")).unwrap();
    let mut manifest: toml::Table = std::fs::read_to_string(fixture().join("plugin.toml")).unwrap().parse().unwrap();
    manifest["engines"]["openidea"] = "^1.25".into();
    std::fs::write(old_pkg.join("plugin.toml"), toml::to_string(&manifest).unwrap()).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), old_pkg.join("dist/plugin.wasm")).unwrap();
    let old =
        Arc::new(PluginHost::new(tmp.path().join("plugins-old"), Arc::new(|_: Option<&str>, _| {}), limits()).unwrap());
    host.set_plugin_host(&old);
    old.install_from_dir(&old_pkg, &Consent::all()).unwrap();
    let (p, i) = (old.clone(), inv(&root));
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe-problems-paths", None, i))
        .await
        .unwrap()
        .unwrap_err();
    assert!(err.message.contains("1.26"), "{err:?}");
    assert!(err.message.contains("set engines.openidea"), "{err:?}");
    let info = old.info_of(ID).unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
    let (p, i) = (old.clone(), inv(&root));
    tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe-problems", None, i)).await.unwrap().unwrap();
    let kinds = old.event_kinds();
    assert!(kinds.contains(&EventKind::ProblemsChanged));
    assert!(!kinds.contains(&EventKind::ProblemsChangedPaths));

    // 3. On API 1.26 the path subscription is advertised together with the legacy kind,
    //    so older frontends keep sending the payload-less event.
    let granted = Arc::new(
        PluginHost::new(tmp.path().join("plugins-granted"), Arc::new(|_: Option<&str>, _| {}), limits()).unwrap(),
    );
    host.set_plugin_host(&granted);
    granted.install_from_dir(&fixture(), &Consent::all()).unwrap();
    let (p, i) = (granted.clone(), inv(&root));
    tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe-problems-paths", None, i)).await.unwrap().unwrap();
    let kinds = granted.event_kinds();
    assert!(kinds.contains(&EventKind::ProblemsChangedPaths));
    assert!(kinds.contains(&EventKind::ProblemsChanged), "legacy kind stays advertised for older frontends");
}

#[tokio::test(flavor = "multi_thread")]
async fn problems_changed_paths_deliver_typed_payloads_and_fall_back_to_full() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), "plugins");
    let a = publish(&host, &root, "a.txt", "alpha");
    let b = publish(&host, &root, "b.txt", "beta");
    let at = || inv(&root);

    run(&plugins, "subscribe-problems-paths", None, at()).await;

    // In-root paths are deduplicated and delivered typed; the plugin can read one path.
    plugins.post_events(
        Some("main"),
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent {
            paths: vec![to_ipc(&a), to_ipc(&b), to_ipc(&a)],
            full: false,
        })],
    );
    assert_eq!(deliver(&plugins, at()).await, format!("paths:false:{},{}", to_ipc(&a), to_ipc(&b)));
    let one = run(&plugins, "read-problems", Some(to_ipc(&a)), at()).await;
    assert!(one.contains("alpha"), "{one}");
    assert!(!one.contains("beta"), "{one}");

    // A path outside the window's project downgrades the event to a full refresh.
    let outside = to_ipc(&ide_core::canonicalize(tmp.path()).unwrap().join("outside.txt"));
    plugins.post_events(
        Some("main"),
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: vec![outside], full: false })],
    );
    assert_eq!(deliver(&plugins, at()).await, "paths:true:");

    // More than 256 paths become a full refresh.
    let many: Vec<String> = (0..257).map(|i| to_ipc(&root.join(format!("src/f{i}.txt")))).collect();
    plugins.post_events(
        Some("main"),
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: many, full: false })],
    );
    assert_eq!(deliver(&plugins, at()).await, "paths:true:");

    // A post without a window has no project root to validate against: full refresh.
    plugins.post_events(
        None,
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: vec![to_ipc(&a)], full: false })],
    );
    assert_eq!(deliver(&plugins, at()).await, "paths:true:");

    // An older frontend's payload-less event becomes a full refresh for a path subscriber.
    plugins.post_events(Some("main"), vec![WorkbenchEvent::ProblemsChanged]);
    assert_eq!(deliver(&plugins, at()).await, "paths:true:");

    // The UI posts the legacy companion alongside paths while a legacy kind is advertised;
    // a path subscriber still gets the incremental payload rather than a full refresh.
    plugins.post_events(
        Some("main"),
        vec![
            WorkbenchEvent::ProblemsChanged,
            WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: vec![to_ipc(&a)], full: false }),
        ],
    );
    assert_eq!(deliver(&plugins, at()).await, format!("paths:false:{}", to_ipc(&a)));

    // Subscribing to both kinds: a paths payload also produces the legacy notification, and a
    // burst of legacy events coalesces into one legacy + one full paths event.
    run(&plugins, "subscribe-problems", None, at()).await;
    plugins.post_events(
        Some("main"),
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: vec![to_ipc(&a)], full: false })],
    );
    assert_eq!(deliver(&plugins, at()).await, format!("paths:false:{}\nlegacy:{{}}", to_ipc(&a)));
    plugins.post_events(Some("main"), vec![WorkbenchEvent::ProblemsChanged; 600]);
    assert_eq!(deliver(&plugins, at()).await, "legacy:{}\npaths:true:");
}

#[tokio::test(flavor = "multi_thread")]
async fn legacy_subscriber_receives_legacy_event_for_paths_payload() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), "plugins");
    let a = publish(&host, &root, "a.txt", "alpha");
    let at = || inv(&root);

    run(&plugins, "subscribe-problems", None, at()).await;
    let kinds = plugins.event_kinds();
    assert!(kinds.contains(&EventKind::ProblemsChanged));
    assert!(!kinds.contains(&EventKind::ProblemsChangedPaths));

    plugins.post_events(
        Some("main"),
        vec![WorkbenchEvent::ProblemsChangedPaths(ProblemsChangedPathsEvent { paths: vec![to_ipc(&a)], full: false })],
    );
    assert_eq!(deliver(&plugins, at()).await, "legacy:{}");
    plugins.post_events(Some("main"), vec![WorkbenchEvent::ProblemsChanged]);
    assert_eq!(deliver(&plugins, at()).await, "legacy:{}");
}

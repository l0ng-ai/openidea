//! API 1.24 `agents.limits`: capability gating, reading cached per-provider usage limits,
//! empty results when unavailable or cleared, and live `agent-limits-changed` delivery.
use crate::common;

use ide_agent::AgentLimit;
use ide_core::error::ErrorKind;
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, HostConfig};
use ide_plugin::{AgentUsageLimit, Invocation, Limits};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const ID: &str = "test.agent-limits";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/agent-limits")
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_usage_limits_enforces_grants_and_delivers_change_events() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();

    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();

    let inv = || Invocation { client: Some("main".into()), workspace_root: Some(root.clone()), ..Default::default() };

    // 1. Denied without `agents.limits`.
    let denied = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-denied"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    denied.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    denied.install_from_dir(&fixture(), &Consent { optional: vec![], signer_change: true }).unwrap();

    let (p, i) = (denied.clone(), inv());
    let err =
        tokio::task::spawn_blocking(move || p.run_command(ID, "limits", Some("codex"), i)).await.unwrap().unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);

    let (p, i) = (denied.clone(), inv());
    let err = tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe", None, i)).await.unwrap().unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);

    // 2. Granted `agents.limits`: empty initially, returns cached windows, and notifies on change/clear.
    let granted = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-granted"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    granted.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    host.set_plugin_host(&granted);
    granted.install_from_dir(&fixture(), &Consent::all()).unwrap();

    let (p, i) = (granted.clone(), inv());
    tokio::task::spawn_blocking(move || p.run_command(ID, "subscribe", None, i)).await.unwrap().unwrap();

    let (p, i) = (granted.clone(), inv());
    let initial =
        tokio::task::spawn_blocking(move || p.run_command(ID, "limits", Some("codex"), i).unwrap().unwrap_or_default())
            .await
            .unwrap();
    let parsed: Vec<AgentUsageLimit> = serde_json::from_str(&initial).unwrap();
    assert!(parsed.is_empty(), "expected empty limits initially, got {parsed:?}");

    let project = host.project("main").unwrap();
    let windows = vec![
        AgentLimit { window: "five_hour".into(), used_percent: 37.5, resets_ms: Some(1_700_000_000_000.0) },
        AgentLimit { window: "seven_day".into(), used_percent: 14.0, resets_ms: None },
    ];
    project.agents.set_usage_limits("codex", windows.clone());

    let (p, i) = (granted.clone(), inv());
    let (codex_json, claude_json, events_after_set) = tokio::task::spawn_blocking(move || {
        p.flush_events_at(std::time::Instant::now() + Duration::from_secs(3));
        assert!(p.wait_events(Duration::from_secs(5)), "agent-limits-changed event was not delivered");
        let codex = p.run_command(ID, "limits", Some("codex"), i.clone()).unwrap().unwrap_or_default();
        let claude = p.run_command(ID, "limits", Some("claude"), i.clone()).unwrap().unwrap_or_default();
        let drained = p.run_command(ID, "drain", None, i).unwrap().unwrap_or_default();
        (codex, claude, drained)
    })
    .await
    .unwrap();

    let parsed: Vec<AgentUsageLimit> = serde_json::from_str(&codex_json).unwrap();
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].window, "five_hour");
    assert_eq!(parsed[0].used_percent, 37.5);
    assert_eq!(parsed[0].resets_ms, Some(1_700_000_000_000.0));
    assert_eq!(parsed[1].window, "seven_day");
    assert_eq!(parsed[1].used_percent, 14.0);
    assert_eq!(parsed[1].resets_ms, None);

    let claude_parsed: Vec<AgentUsageLimit> = serde_json::from_str(&claude_json).unwrap();
    assert!(claude_parsed.is_empty(), "unrelated provider should remain empty, got {claude_parsed:?}");
    assert!(events_after_set.contains(r#""provider":"codex""#), "unexpected payload: {events_after_set:?}");

    // Clearing limits (sign-out / account change) drops cached data and notifies again.
    project.agents.clear_usage_limits("codex");

    let (p, i) = (granted.clone(), inv());
    let (after_clear_json, events_after_clear) = tokio::task::spawn_blocking(move || {
        p.flush_events_at(std::time::Instant::now() + Duration::from_secs(3));
        assert!(p.wait_events(Duration::from_secs(5)), "agent-limits-changed clear event was not delivered");
        let codex = p.run_command(ID, "limits", Some("codex"), i.clone()).unwrap().unwrap_or_default();
        let drained = p.run_command(ID, "drain", None, i).unwrap().unwrap_or_default();
        (codex, drained)
    })
    .await
    .unwrap();

    let cleared: Vec<AgentUsageLimit> = serde_json::from_str(&after_clear_json).unwrap();
    assert!(cleared.is_empty(), "expected cleared limits, got {cleared:?}");
    assert!(events_after_clear.contains(r#""provider":"codex""#), "unexpected clear payload: {events_after_clear:?}");

    // Client-scoped queries must not fall through to another open project's cache.
    let other_root = ide_core::canonicalize(tmp.path()).unwrap().join("other-project");
    std::fs::create_dir(&other_root).unwrap();
    host.open_project("other", &other_root).unwrap();
    host.project("other").unwrap().agents.set_usage_limits("codex", windows);
    let (p, i) = (granted.clone(), inv());
    let main_after_other =
        tokio::task::spawn_blocking(move || p.run_command(ID, "limits", Some("codex"), i).unwrap().unwrap_or_default())
            .await
            .unwrap();
    let main_parsed: Vec<AgentUsageLimit> = serde_json::from_str(&main_after_other).unwrap();
    assert!(main_parsed.is_empty(), "empty project cache must not fall through to another project: {main_parsed:?}");

    let (p, mut closed) = (granted.clone(), inv());
    closed.client = Some("closed".into());
    let result = tokio::task::spawn_blocking(move || p.run_command(ID, "limits", Some("codex"), closed))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(serde_json::from_str::<Vec<AgentUsageLimit>>(&result).unwrap().is_empty());
}

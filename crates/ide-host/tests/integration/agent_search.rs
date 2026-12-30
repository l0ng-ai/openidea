//! Host-level RPC tests for `agent_search_history` (open project search, cancellation,
//! missing-project fallback, and headless `--scheduler` non-writable indexing).

use crate::common;
use ide_core::RequestId;
use ide_core::error::ErrorKind;
use ide_host::ops::agent::agent_search_history;
use ide_host::{Host, HostConfig};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_search_history_handles_missing_window_cancellation_and_live_reconciliation() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();

    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));

    // Missing project window returns an empty result gracefully without failing.
    let missing =
        agent_search_history(&host, "no-such-window", RequestId(1), "backoff".into(), false, 20).await.unwrap();
    assert!(missing.results.is_empty());
    assert!(!missing.indexing);

    // Open project once to discover its store_dir, then close, plant a saved task, and reopen.
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let store_dir = host.project("main").unwrap().agents.store_dir();
    host.close_project("main");

    std::fs::create_dir_all(&store_dir).unwrap();
    let task_id = "22222222222242228222222222222222";
    let saved_task = json!({
        "task": {
            "id": task_id,
            "title": "Pool timeout investigation",
            "provider": "claude",
            "model": "sonnet",
            "status": "ready",
            "isolation": "local",
            "cwd": root,
            "branch": "feat/pool-backoff",
            "base": null,
            "baseCommit": null,
            "error": null,
            "createdMs": 100.0,
            "updatedMs": 250.0,
            "config": [],
            "commands": [],
            "usage": null,
            "queue": [],
            "capabilities": {},
            "resetsMs": null,
            "retry": null
        },
        "sessionId": "s-rpc-1",
        "entries": [
            {"type": "user", "text": "Why did Kubernetes pods flap under load?", "attachments": [], "sentMs": 100.0, "doneMs": 200.0, "steered": false},
            {"type": "agent", "text": "Adjusted retry_backoff_ms and pool drain window.", "sentMs": 210.0}
        ],
        "wanted": []
    });
    std::fs::write(store_dir.join(format!("{task_id}.json")), serde_json::to_vec(&saved_task).unwrap()).unwrap();

    // Headless scheduler mode must never create or write `search-index/`.
    let scheduler_host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    scheduler_host.automations.set_headless_worker_mode(true);
    scheduler_host.trust.decide(&root, true, false).unwrap();
    scheduler_host.open_project("sched", &root).unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!store_dir.join("search-index").exists());
    scheduler_host.close_project("sched");

    // Interactive host opens the project and asynchronously reconciles the saved task.
    host.open_project("main", &root).unwrap();

    // Pre-cancelled RequestId returns ErrorKind::Cancelled.
    let cancel_id = RequestId(99);
    host.cancel_request(cancel_id);
    let cancelled = agent_search_history(&host, "main", cancel_id, "kubernets".into(), false, 20).await;
    assert_eq!(cancelled.unwrap_err().kind, ErrorKind::Cancelled);

    // Background reconciliation makes the persisted task searchable via RPC (including typos).
    let mut matched = None;
    for attempt in 0..100u32 {
        let res =
            agent_search_history(&host, "main", RequestId(100 + attempt), "kubernets".into(), false, 20).await.unwrap();
        if !res.results.is_empty() {
            matched = Some(res);
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let res = matched.expect("expected agent_search_history RPC to return indexed task");
    assert_eq!(res.results.len(), 1);
    assert_eq!(res.results[0].task_id, task_id);
    assert_eq!(res.results[0].top_hits[0].entry_index, 0);
    host.close_project("main");
}

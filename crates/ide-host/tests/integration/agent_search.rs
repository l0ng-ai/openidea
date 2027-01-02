//! `agent_search_history` on an open project's saved conversations.

use crate::common;
use ide_core::RequestId;
use ide_core::error::ErrorKind;
use ide_host::Host;
use ide_host::ops::agent::{agent_search_history, agent_search_task};
use serde_json::json;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn searches_saved_conversations_of_the_window_s_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    let search = |window: &'static str, request, query: &'static str| {
        let host = host.clone();
        async move { agent_search_history(&host, window, RequestId(request), query.into(), 20).await }
    };
    let search_task = |window: &'static str, request, task: &'static str, query: &'static str| {
        let host = host.clone();
        async move { agent_search_task(&host, window, RequestId(request), task.into(), query.into(), 20).await }
    };
    assert!(search("none", 1, "backoff").await.is_err());
    assert!(search_task("none", 10, "any", "backoff").await.is_err());

    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let store = host.project("main").unwrap().agents.store_dir();
    std::fs::create_dir_all(&store).unwrap();
    let id = "22222222222242228222222222222222";
    let other_id = "33333333333343338333333333333333";
    let task = json!({
        "task": {"id": id},
        "entries": [
            {"type": "user", "text": "Why do the pods restart?", "attachments": []},
            {"type": "agent", "text": "Raised retry_backoff_ms."},
        ],
    });
    let sidecar = json!({
        "subagents": [{
            "id": "sub-1",
            "parent": null,
            "entries": [{"type": "agent", "text": "Subagent checked retry_backoff_ms limit."}]
        }],
        "cards": []
    });
    let other_task = json!({
        "task": {"id": other_id},
        "entries": [{"type": "agent", "text": "Other task also mentions retry_backoff_ms."}],
    });
    std::fs::write(store.join(format!("{id}.json")), task.to_string()).unwrap();
    std::fs::write(store.join(format!("{id}.subagents")), sidecar.to_string()).unwrap();
    std::fs::write(store.join(format!("{other_id}.json")), other_task.to_string()).unwrap();

    host.cancel_request(RequestId(2));
    assert_eq!(search("main", 2, "backoff").await.unwrap_err().kind, ErrorKind::Cancelled);
    host.cancel_request(RequestId(11));
    assert_eq!(search_task("main", 11, id, "backoff").await.unwrap_err().kind, ErrorKind::Cancelled);

    let scoped = loop {
        let found = search_task("main", 12, id, "backoff").await.unwrap();
        if !found.indexing {
            break found;
        }
    };
    assert_eq!(scoped.match_count, 2);
    assert_eq!(scoped.hits.len(), 2);
    assert!(scoped.hits.iter().any(|h| h.subagent_id.is_none() && h.entry_index == 1));
    assert!(scoped.hits.iter().any(|h| h.subagent_id.as_deref() == Some("sub-1") && h.entry_index == 0));

    let found = loop {
        let found = search("main", 3, "backoff").await.unwrap();
        if !found.indexing {
            break found.results;
        }
    };
    assert_eq!(found.len(), 2);
    assert!(found.iter().any(|t| t.task_id == id && t.match_count == 2));
    assert!(found.iter().any(|t| t.task_id == other_id && t.match_count == 1));
    host.close_project("main");
}

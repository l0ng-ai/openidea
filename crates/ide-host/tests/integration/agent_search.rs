//! `agent_search_history` on an open project's saved conversations.

use crate::common;
use ide_core::RequestId;
use ide_core::error::ErrorKind;
use ide_host::Host;
use ide_host::ops::agent::agent_search_history;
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
    assert!(search("none", 1, "backoff").await.is_err());

    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let store = host.project("main").unwrap().agents.store_dir();
    std::fs::create_dir_all(&store).unwrap();
    let id = "22222222222242228222222222222222";
    let task = json!({
        "task": {"id": id},
        "entries": [
            {"type": "user", "text": "Why do the pods restart?", "attachments": []},
            {"type": "agent", "text": "Raised retry_backoff_ms."},
        ],
    });
    std::fs::write(store.join(format!("{id}.json")), task.to_string()).unwrap();

    host.cancel_request(RequestId(2));
    assert_eq!(search("main", 2, "backoff").await.unwrap_err().kind, ErrorKind::Cancelled);

    let found = loop {
        let found = search("main", 3, "backoff").await.unwrap();
        if !found.indexing {
            break found.results;
        }
    };
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].task_id.as_str(), found[0].top_hits[0].entry_index), (id, 1));
    host.close_project("main");
}

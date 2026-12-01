//! Proofreading › Grammar through the host: the diagnostics line-end annotations read.

mod common;

use ide_core::RequestId;
use ide_host::{Host, ops};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_check_clears_the_last_runs_diagnostics() {
    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let file = root.join("notes.md");
    std::fs::write(&file, "This is an test.\n").unwrap();
    let host = Arc::new(Host::new(common::host_config(&tmp.path().join("app"))));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let doc = ops::doc::doc_open(&host, "main", file.clone()).await.unwrap().id;

    let problems = ops::grammar::grammar_check(&host, "main", doc, RequestId(1)).await.unwrap();
    assert!(problems.iter().any(|p| p.rule == "AnA"), "{problems:?}");
    assert!(!host.diagnostics.file(&file).get("Grammar").is_none_or(Vec::is_empty));

    // Cancelled before it starts: the check fails, and the old ranges go.
    host.cancel_request(RequestId(2));
    assert!(ops::grammar::grammar_check(&host, "main", doc, RequestId(2)).await.is_err());
    assert!(host.diagnostics.file(&file).get("Grammar").is_none_or(Vec::is_empty));

    // The commit message check needs the window's project.
    let err = ops::grammar::grammar_check_text(&host, "other", "This is an test.".into(), RequestId(3)).await;
    assert!(err.is_err());
}

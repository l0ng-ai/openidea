//! Typo inspection of an open document.
use crate::common;

use ide_core::{ChangeSet, RequestId, TextChange};
use ide_host::{Host, ops};
use ide_spell::{SpellScope, Typo};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn checks_from_the_documents_cached_syntax_tree() {
    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("A.java"), "// a mesage\nclass A {}\n").unwrap();
    let host = Arc::new(Host::new(common::host_config(&tmp.path().join("app"))));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    let doc = ops::doc::doc_open(&host, "main", root.join("A.java")).await.unwrap();
    let words = |typos: Vec<Typo>| typos.into_iter().map(|t| t.word).collect::<Vec<_>>();

    let typos = ops::spell::spell_check(&host, "main", doc.id, SpellScope::default(), RequestId(1)).await.unwrap();
    assert_eq!(words(typos), ["mesage"]);
    let changes = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "/* wrng */\n".into() }] };
    ops::doc::doc_edit(&host, "main", doc.id, doc.version, changes).await.unwrap();
    let typos = ops::spell::spell_check(&host, "main", doc.id, SpellScope::default(), RequestId(2)).await.unwrap();
    assert_eq!(words(typos), ["wrng", "mesage"]);

    // One parse from scratch, then the edited tree is re-parsed incrementally.
    let stats = project.syntax.stats();
    assert_eq!((stats.full_parses, stats.incremental_parses), (1, 1), "{stats:?}");
    host.shutdown().await;
}

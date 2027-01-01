//! `syntax_functions`: the functions of a search result's file.
use crate::common;

use ide_core::{ChangeSet, LanguageId, TextChange};
use ide_host::{Host, ops};
use std::path::{Path, PathBuf};
use std::sync::Arc;

async fn functions(host: &Host, path: PathBuf) -> Vec<(String, u32, u32)> {
    let found = ops::syntax::syntax_functions(host, "main", path).await.unwrap();
    found.into_iter().map(|f| (f.name, f.range.start.line, f.range.end.line)).collect()
}

fn write(root: &Path, name: &str, text: &str) -> PathBuf {
    let path = root.join(name);
    std::fs::write(&path, text).unwrap();
    path
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lists_the_functions_of_open_and_closed_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let java = write(
        &root,
        "A.java",
        "class A {\r\n  int size;\r\n  A() {\r\n  }\r\n  void run() {\r\n    size++;\r\n  }\r\n}\r\n",
    );
    let python = write(&root, "a.py", "LIMIT = 1\ndef outer():\n    def inner():\n        pass\n    inner()\n");
    let typed = write(&root, "notes.typed", "x = 1\ndef hidden():\n    pass\n");
    let json = write(&root, "a.json", "{\"run\": 1}\n");
    let text = write(&root, "notes.unknown", "run()\n");
    let huge = root.join("huge.py");
    std::fs::File::create(&huge).unwrap().set_len(100 << 20).unwrap();
    let host = Arc::new(Host::new(common::host_config(&tmp.path().join("app"))));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    let in_java = |by: u32| vec![("A".to_owned(), 2 + by, 3 + by), ("run".to_owned(), 4 + by, 6 + by)];
    assert_eq!(functions(&host, java.clone()).await, in_java(0));
    assert_eq!(functions(&host, python.clone()).await, [("outer".to_owned(), 1, 4), ("inner".to_owned(), 2, 3)]);
    for path in [json, text, huge] {
        assert_eq!(functions(&host, path.clone()).await, [], "{}", path.display());
    }
    assert!(ops::syntax::syntax_functions(&host, "main", root.join("missing.py")).await.is_err());

    // A closed file's functions are cached; a rewrite with different text is parsed again.
    assert_eq!(functions(&host, python.clone()).await, [("outer".to_owned(), 1, 4), ("inner".to_owned(), 2, 3)]);
    std::fs::write(&python, "def replaced():\n    pass\n").unwrap();
    assert_eq!(functions(&host, python).await, [("replaced".to_owned(), 0, 1)]);

    // A File Types change re-detects the language, so the cached empty result is not reused.
    assert_eq!(functions(&host, typed.clone()).await, []);
    let project = host.project("main").unwrap();
    let overrides = std::collections::HashMap::from([(typed.clone(), LanguageId::new("python"))]);
    project.languages.set_file_types(ide_language::FileTypes { overrides, ..Default::default() });
    assert_eq!(functions(&host, typed).await, [("hidden".to_owned(), 1, 2)]);

    // Unsaved text of an open document wins over disk, as in the search.
    let doc = ops::doc::doc_open(&host, "main", java.clone()).await.unwrap();
    let changes = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "// new\n".into() }] };
    ops::doc::doc_edit(&host, "main", doc.id, doc.version, changes).await.unwrap();
    assert_eq!(functions(&host, java).await, in_java(1));
    host.shutdown().await;
}

//! `nav_string_keys`: Go to Declaration on a JavaScript / TypeScript string finds the
//! properties of that name in the project's own code.

use crate::common;

use ide_core::error::ErrorKind;
use ide_core::{DocId, Pos, RequestId};
use ide_host::ops::string_keys::StringKeys;
use ide_host::{Host, ops};
use std::path::PathBuf;
use std::sync::Arc;

const WINDOW: &str = "main";

struct Opened {
    host: Arc<Host>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

async fn open(files: &[(&str, &str)]) -> Opened {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("proj");
    for (rel, text) in files {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let host = Arc::new(Host::new(common::host_config(&tmp.path().join("app"))));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();
    Opened { host, root, _tmp: tmp }
}

impl Opened {
    async fn doc(&self, rel: &str) -> DocId {
        ops::doc::doc_open(&self.host, WINDOW, self.root.join(rel)).await.unwrap().id
    }

    async fn keys(&self, doc: DocId, line: u32, col: u32) -> Option<StringKeys> {
        ops::nav::nav_string_keys(&self.host, WINDOW, doc, Pos { line, col }, RequestId(1)).await.unwrap()
    }

    /// `file:line:col container` of each target.
    fn list(&self, keys: &StringKeys) -> Vec<String> {
        let row = |t: &ops::string_keys::StringKeyTarget| {
            let rel = t.location.path.0.strip_prefix(&self.root).unwrap().to_string_lossy().replace('\\', "/");
            let start = t.location.range.start;
            format!("{rel}:{}:{} {}", start.line, start.col, t.container.as_deref().unwrap_or("-"))
        };
        keys.targets.iter().map(row).collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn finds_the_properties_of_the_projects_code() {
    let p = open(&[
        (".gitignore", "node_modules/\n"),
        ("src/use.ts", "const ar = ['key1', 'other', 'a-b'];\nconst local = { key1: 0 };\n"),
        ("src/a.js", "\u{feff}export const ob = {\r\n  'key1': 1,\r\n  'a-b': 2,\r\n};\r\n"),
        ("src/b.tsx", "interface Props { key1: string }\n"),
        ("src/c.vue", "<template/>\n<script>\nexport default { data: () => ({ key1: 1 }) }\n</script>\n"),
        ("src/calls.ts", "f('key1'); x.key1 = key1;\n"),
        ("src/open.ts", "// nothing on disk mentions it\n"),
        ("data.json", "{ \"key1\": 1 }\n"),
        ("node_modules/lib/index.js", "module.exports = { key1: 1 };\n"),
    ])
    .await;
    // Another file's unsaved text counts, and so does this one's.
    let unsaved = p.doc("src/open.ts").await;
    let insert = |text: &str| ide_core::ChangeSet {
        changes: vec![ide_core::TextChange { from: 0, to: 0, insert: text.into() }],
    };
    ops::doc::doc_edit(&p.host, WINDOW, unsaved, 0, insert("const live = { key1: 1 };\n")).await.unwrap();
    let doc = p.doc("src/use.ts").await;

    let found = p.keys(doc, 0, 14).await.unwrap();
    assert_eq!(found.name, "key1");
    assert!(!found.limit_hit);
    assert_eq!(
        p.list(&found),
        [
            "src/use.ts:1:16 local",
            "src/a.js:1:3 ob",
            "src/b.tsx:0:18 Props",
            "src/c.vue:2:32 data",
            "src/open.ts:0:15 live"
        ]
    );

    let dashed = p.keys(doc, 0, 30).await.unwrap();
    assert_eq!(p.list(&dashed), ["src/a.js:2:3 ob"]);
    assert!(p.keys(doc, 0, 22).await.unwrap().targets.is_empty(), "nothing declares `other`");
    assert!(p.keys(doc, 0, 7).await.is_none(), "not a string");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn says_when_there_are_more() {
    let many: String = (0..150).map(|i| format!("const o{i} = {{ key1: {i} }};\n")).collect();
    let p = open(&[("use.ts", "f('key1');\n"), ("a.ts", &many), ("b.ts", &many)]).await;
    let doc = p.doc("use.ts").await;
    let found = p.keys(doc, 0, 4).await.unwrap();
    assert_eq!((found.targets.len(), found.limit_hit), (200, true));

    // A file that can't be decoded may declare it too.
    std::fs::write(p.root.join("a.ts"), "const o = { key1: 1 };\n").unwrap();
    std::fs::write(p.root.join("b.ts"), b"// caf\xe9\nconst o = { key1: 1 };\n").unwrap();
    let found = p.keys(doc, 0, 4).await.unwrap();
    assert_eq!((p.list(&found), found.limit_hit), (vec!["a.ts:0:12 o".to_owned()], true));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancelled_search_is_no_answer() {
    let p = open(&[("use.ts", "f('key1');\n"), ("a.ts", "const o = { key1: 1 };\n")]).await;
    let doc = p.doc("use.ts").await;
    let request = RequestId(7);
    p.host.cancel_request(request);
    let result = ops::nav::nav_string_keys(&p.host, WINDOW, doc, Pos { line: 0, col: 4 }, request).await;
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
}

use crate::common;

use ide_core::RequestId;
use ide_host::{Host, ops};
use std::sync::{Arc, Mutex};

async fn find(host: &Host, pattern: &str) -> Vec<ide_search::FileMatches> {
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({"pattern": pattern, "isRegex": false, "caseSensitive": false, "wholeWord": false, "include": [], "exclude": [], "scope": {"kind": "project"}, "maxMatches": 100})).unwrap();
    ops::search::search_start(
        host,
        "main",
        RequestId::next(),
        query,
        ops::Channel::new(move |event| {
            if let ops::search::SearchEvent::File { file } = event {
                out.lock().unwrap().push(file);
            }
        }),
    )
    .await
    .unwrap();
    std::mem::take(&mut *hits.lock().unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn find_in_files_decodes_closed_files_with_the_project_encoding() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let text = "class CreditQuerySendUtils {\n    //中文搜索验证 Chinese Chinese Chinese\n}\n";
    std::fs::write(root.join("CreditQuerySendUtils.java"), ide_vfs::encode(text, "gbk", false).unwrap()).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    let mut defaults = (*project.documents.file_defaults()).clone();
    defaults.project_fallback = "gbk".into();
    project.documents.set_file_defaults(defaults);

    let files = find(&host, "中文搜索验证").await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].matches[0].text, "    //中文搜索验证 Chinese Chinese Chinese");
    assert_eq!(find(&host, "Chinese").await[0].matches[0].text, "    //中文搜索验证 Chinese Chinese Chinese");

    // The configured encoding is used rather than a guess.
    let mut defaults = (*project.documents.file_defaults()).clone();
    defaults.project_fallback = "big5".into();
    project.documents.set_file_defaults(defaults);
    assert!(find(&host, "中文搜索验证").await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn find_in_files_decodes_closed_files_with_the_editorconfig_charset() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join(".editorconfig"), "root = true\n[*.java]\ncharset = iso-8859-15\n").unwrap();
    std::fs::write(root.join("A.java"), b"// a\xe7\xe3o \xa4 needle\n").unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    let mut defaults = (*project.documents.file_defaults()).clone();
    defaults.project_fallback = "gbk".into();
    project.documents.set_file_defaults(defaults);

    let files = find(&host, "ação €").await;

    assert_eq!(files.len(), 1);
    assert_eq!(files[0].matches[0].text, "// ação € needle", "the text the editor shows");
    assert_eq!(find(&host, "needle").await[0].matches[0].text, "// ação € needle");
}

/// The editor ends a line at a lone `\r`: a result in a file that is not open is where the
/// editor shows it, and Replace changes that one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_result_after_a_lone_carriage_return_is_the_one_replaced() {
    let long = "x".repeat(600);
    let (long_text, long_expected) = (format!("head\r{long}price(2)\nend\n"), format!("head\n{long}it(2)\nend\n"));
    let cases = [
        (long_text.as_str(), 0, (1, 600), long_expected.as_str()),
        ("head\rnone\nprice(2)\n", 0, (2, 0), "head\nnone\nit(2)\n"),
        ("head\rprice(1)\nprice(2)\n", 1, (2, 0), "head\nprice(1)\nit(2)\n"),
        ("price(1)\rprice(2)\rprice(3)\r", 1, (1, 0), "price(1)\rit(2)\rprice(3)\r"),
        ("price(1)\r\nprice(2)\r\n", 1, (1, 0), "price(1)\r\nit(2)\r\n"),
    ];
    for open in [false, true] {
        for (text, nth, (line, col), expected) in cases {
            let temp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(temp.path()).unwrap();
            let root = base.join("project");
            std::fs::create_dir(&root).unwrap();
            let path = root.join("a.txt");
            std::fs::write(&path, text).unwrap();
            let host = Host::new(common::host_config(&base));
            host.trust.decide(&root, true, false).unwrap();
            let project = host.open_project("main", &root).unwrap();
            if open {
                project.documents.open(&path).unwrap();
            }
            let files = find(&host, "price").await;
            let found =
                files[0].matches.iter().flat_map(|m| m.ranges.iter().map(|r| (m.line, m.text_offset + r.0))).nth(nth);
            assert_eq!(found, Some((line, col)), "{text:?} open: {open}");
            let query = serde_json::json!({"pattern": "price", "isRegex": false, "caseSensitive": false, "wholeWord": false, "include": [], "exclude": [], "scope": {"kind": "project"}, "maxMatches": 100});
            let target = serde_json::json!({"path": path, "only": [{"line": line, "col": col}]});
            ops::search::replace_in_files(
                &host,
                "main",
                RequestId::next(),
                serde_json::from_value(query).unwrap(),
                "it".into(),
                false,
                vec![serde_json::from_value(target).unwrap()],
                false,
                ops::Channel::new(|_| {}),
            )
            .await
            .unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), expected, "{text:?} open: {open}");
        }
    }
}

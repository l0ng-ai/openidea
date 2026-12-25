//! Replace All when the search hit its match limit (#4083): every match in the
//! scope is replaced, not just the listed ones.

use crate::common;

use ide_core::{Pos, Range, RequestId, TextEdit};
use ide_host::{Host, ops};
use ide_search::{ReplaceEvent, ReplaceSummary, ReplaceTarget, SearchQuery, SearchScope};
use std::sync::{Arc, Mutex};

fn query(pattern: &str, is_regex: bool) -> SearchQuery {
    serde_json::from_value(serde_json::json!({"pattern": pattern, "isRegex": is_regex, "caseSensitive": true, "wholeWord": false, "include": [], "exclude": [], "scope": {"kind": "project"}, "maxMatches": 2000})).unwrap()
}

struct Case {
    name: &'static str,
    files: Vec<(&'static str, String)>,
    pattern: &'static str,
    is_regex: bool,
    replacement: &'static str,
    /// `(file, positions)` sent as targets: `skip` with `all_in_scope`, else `only`.
    targets: Vec<(&'static str, Vec<Pos>)>,
    all_in_scope: bool,
    expected: Vec<(&'static str, String)>,
    replaced: u32,
}

fn lines(n: usize, text: &str) -> String {
    format!("{text}\n").repeat(n)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replace_all_covers_matches_past_the_limit() {
    let cases = vec![
        Case {
            name: "one file, 2001 matches (the report)",
            files: vec![("repeated.txt", lines(2001, "CAP_PROBE"))],
            pattern: "CAP_PROBE",
            is_regex: false,
            replacement: "CAP_CHANGED",
            targets: vec![],
            all_in_scope: true,
            expected: vec![("repeated.txt", lines(2001, "CAP_CHANGED"))],
            replaced: 2001,
        },
        Case {
            name: "several files, unlisted ones too",
            files: vec![("a.txt", lines(1500, "CAP")), ("b.txt", lines(1500, "CAP")), ("sub/c.txt", "x CAP\n".into())],
            pattern: "CAP",
            is_regex: false,
            replacement: "Z",
            targets: vec![],
            all_in_scope: true,
            expected: vec![("a.txt", lines(1500, "Z")), ("b.txt", lines(1500, "Z")), ("sub/c.txt", "x Z\n".into())],
            replaced: 3001,
        },
        Case {
            name: "excluded usages are kept",
            files: vec![("repeated.txt", lines(2001, "CAP_PROBE"))],
            pattern: "CAP_PROBE",
            is_regex: false,
            replacement: "CAP_CHANGED",
            targets: vec![("repeated.txt", vec![Pos::new(0, 0), Pos::new(2000, 0)])],
            all_in_scope: true,
            expected: vec![("repeated.txt", format!("CAP_PROBE\n{}CAP_PROBE\n", lines(1999, "CAP_CHANGED")))],
            replaced: 1999,
        },
        Case {
            name: "regex with groups",
            files: vec![("repeated.txt", lines(2001, "CAP_PROBE"))],
            pattern: r"CAP_(\w+)",
            is_regex: true,
            replacement: "${1}_CAP",
            targets: vec![],
            all_in_scope: true,
            expected: vec![("repeated.txt", lines(2001, "PROBE_CAP"))],
            replaced: 2001,
        },
        Case {
            name: "Replace Selected keeps to the selected usages",
            files: vec![("repeated.txt", lines(3, "CAP_PROBE"))],
            pattern: "CAP_PROBE",
            is_regex: false,
            replacement: "CAP_CHANGED",
            targets: vec![("repeated.txt", vec![Pos::new(1, 0)])],
            all_in_scope: false,
            expected: vec![("repeated.txt", "CAP_PROBE\nCAP_CHANGED\nCAP_PROBE\n".into())],
            replaced: 1,
        },
    ];
    for case in cases {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        for (path, text) in &case.files {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let host = Host::new(common::host_config(&base));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let targets = case
            .targets
            .iter()
            .map(|(path, at)| {
                let path = root.join(path).into();
                if case.all_in_scope {
                    ReplaceTarget { path, only: None, skip: Some(at.clone()), found: None }
                } else {
                    ReplaceTarget { path, only: Some(at.clone()), skip: None, found: None }
                }
            })
            .collect();
        let summary = Arc::new(Mutex::new(ReplaceSummary::default()));
        let out = summary.clone();
        ops::search::replace_in_files(
            &host,
            "main",
            RequestId::next(),
            query(case.pattern, case.is_regex),
            case.replacement.into(),
            false,
            targets,
            case.all_in_scope,
            ops::Channel::new(move |e| {
                if let ReplaceEvent::Done { summary } = e {
                    *out.lock().unwrap() = summary;
                }
            }),
        )
        .await
        .unwrap();
        for (path, text) in &case.expected {
            assert_eq!(&std::fs::read_to_string(root.join(path)).unwrap(), text, "{}: {path}", case.name);
        }
        assert_eq!(summary.lock().unwrap().replacements, case.replaced, "{}", case.name);
        host.close_project("main");
    }
}

/// #4202: a file the search preview holds open (no unsaved changes) is saved like a closed
/// one; a buffer with unsaved edits is replaced in place and left for the editor to save.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replace_all_saves_open_buffers_without_unsaved_changes() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let scope = base.join("scope");
    let root = scope.join("project");
    std::fs::create_dir_all(&root).unwrap();
    for name in ["previewed.txt", "edited.txt", "closed.txt"] {
        std::fs::write(root.join(name), "TOKEN\n").unwrap();
    }
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let project = host.project("main").unwrap();
    project.documents.open(&root.join("previewed.txt")).unwrap();
    let edited = project.documents.open(&root.join("edited.txt")).unwrap().id;
    project.documents.replace_all(edited, "TOKEN\nmore\n").unwrap();
    // Search the parent folder so Replace All also covers a clean buffer outside the project watch.
    let stale_path = scope.join("stale.txt");
    std::fs::write(&stale_path, "TOKEN\n").unwrap();
    let stale = project.documents.open(&stale_path).unwrap().id;
    std::fs::write(&stale_path, "TOKEN\nexternal\n").unwrap();
    let mut search = query("TOKEN", false);
    search.scope = SearchScope::Directory { path: scope.into() };
    let summary = Arc::new(Mutex::new(None));
    let out = summary.clone();
    ops::search::replace_in_files(
        &host,
        "main",
        RequestId::next(),
        search,
        "DONE".into(),
        false,
        vec![],
        true,
        ops::Channel::new(move |e| {
            if let ReplaceEvent::Done { summary } = e {
                *out.lock().unwrap() = Some(summary);
            }
        }),
    )
    .await
    .unwrap();
    let summary = summary.lock().unwrap().take().expect("Done");
    // #7273: the stale tab is replaced (counted in `files`) and reported as not saved; the
    // user's own unsaved buffer is not.
    assert_eq!((summary.files, summary.replacements, summary.failed, summary.unsaved), (4, 4, 0, 1));
    let disk = |name: &str| std::fs::read_to_string(root.join(name)).unwrap();
    assert_eq!(disk("previewed.txt"), "DONE\n");
    assert_eq!(disk("closed.txt"), "DONE\n");
    assert_eq!(disk("edited.txt"), "TOKEN\n", "unsaved edits stay unsaved");
    assert_eq!(project.documents.text_snapshot(edited).unwrap().text, "DONE\nmore\n");
    assert_eq!(std::fs::read_to_string(&stale_path).unwrap(), "TOKEN\nexternal\n", "the external change is kept");
    assert_eq!(project.documents.text_snapshot(stale).unwrap().text, "DONE\n");
    assert!(project.documents.is_dirty(stale).unwrap(), "the replacement stays unsaved");
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replace_reports_edits_retained_in_an_open_buffer_after_a_save_failure() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    let open = root.join("open.txt");
    let saved = root.join("saved.txt");
    let before = "needle first\nneedle second\n";
    let after = "😀\nfirst\nneedle second\n";
    for path in [&open, &saved] {
        std::fs::write(path, before).unwrap();
    }
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let project = host.project("main").unwrap();
    let doc = project.documents.open(&open).unwrap().id;
    project.documents.set_encoding(doc, "windows-1252", true).unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    ops::search::replace_in_files(
        &host,
        "main",
        RequestId::next(),
        query(r"needle (first)\n", true),
        r"😀\n$1\n".into(),
        false,
        vec![
            ReplaceTarget { path: open.clone().into(), only: None, skip: None, found: None },
            ReplaceTarget { path: saved.clone().into(), only: None, skip: None, found: None },
        ],
        false,
        ops::Channel::new(move |event| out.lock().unwrap().push(event)),
    )
    .await
    .unwrap();

    let expected = [TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(1, 0)), new_text: "😀\nfirst\n".into() }];
    assert!(matches!(events.lock().unwrap().as_slice(), [
        ReplaceEvent::Failed { edits: failed, .. },
        ReplaceEvent::File { edits: applied, .. },
        ReplaceEvent::Done { summary },
    ] if failed == &expected && applied == &expected && summary.failed == 1 && summary.replacements == 1));
    assert_eq!(project.documents.text_snapshot(doc).unwrap().text, after);
    assert_eq!(std::fs::read_to_string(&open).unwrap(), before);
    assert_eq!(std::fs::read_to_string(&saved).unwrap(), after);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replacement_with_an_unknown_group_changes_no_file() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let names = ["a.txt", "b.txt"];
    for all_in_scope in [false, true] {
        for name in names {
            std::fs::write(root.join(name), "foo.old();\n").unwrap();
        }
        let err = ops::search::replace_in_files(
            &host,
            "main",
            RequestId::next(),
            query(r"(\w+)\.old", true),
            "$name".into(),
            false,
            names.map(|n| ReplaceTarget { path: root.join(n).into(), only: None, skip: None, found: None }).into(),
            all_in_scope,
            ops::Channel::new(|_| {}),
        )
        .await
        .unwrap_err();
        assert_eq!(err.message, "Invalid replacement: the pattern has no group name");
        for name in names {
            assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), "foo.old();\n");
        }
    }
    let preview = ops::search::replace_preview(
        &host,
        "main",
        query(r"(\w+)\.old", true),
        "$2".into(),
        false,
        root.join("a.txt"),
        None,
        None,
    );
    assert_eq!(preview.await.unwrap_err().message, "Invalid replacement: the pattern has no group 2");
    assert!(ops::search::search_validate(query("a", true), Some("$1".into())).is_err());
    assert!(ops::search::search_validate(query("(a)", true), Some("$1_x".into())).is_ok());
    assert!(ops::search::search_validate(query("a", true), None).is_ok());
    host.close_project("main");
}

/// Replace All past the limit replaces what the search lists: only the matches its Search
/// Context keeps (comments, string literals or code), as below the limit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replace_all_past_the_limit_keeps_to_the_search_context() {
    use ide_search::SearchContext as C;
    let comments = |word: &str| lines(2001, &format!("// {word}"));
    let code = |name: &str, string: &str| format!("fn {name}() -> &'static str {{ \"{string}\" }}\n");
    let original = format!("{}{}", comments("tok"), code("tok", "tok"));
    let cases = [
        (C::Any, format!("{}{}", comments("X"), code("X", "X"))),
        (C::InComments, format!("{}{}", comments("X"), code("tok", "tok"))),
        (C::InStringLiterals, format!("{}{}", comments("tok"), code("tok", "X"))),
        (C::ExceptComments, format!("{}{}", comments("tok"), code("X", "X"))),
        (C::ExceptStringLiterals, format!("{}{}", comments("X"), code("X", "tok"))),
        (C::ExceptCommentsAndStringLiterals, format!("{}{}", comments("tok"), code("X", "tok"))),
    ];
    for (context, expected) in cases {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("lib.rs"), &original).unwrap();
        let host = Host::new(common::host_config(&base));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        ops::search::replace_in_files(
            &host,
            "main",
            RequestId::next(),
            SearchQuery { context, ..query("tok", false) },
            "X".into(),
            false,
            vec![],
            true,
            ops::Channel::new(|_| {}),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(root.join("lib.rs")).unwrap(), expected, "{context:?}");
        host.close_project("main");
    }
}

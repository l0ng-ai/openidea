use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_search::{
    FileMatches, LineMatch, SearchQuery, SearchScope, SearchSummary, TextSource, replace_in_text, search,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::TempDir;

fn project(files: &[(&str, &[u8])]) -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, content) in files {
        let path = dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    dir
}

fn query(pattern: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.into(),
        is_regex: false,
        case_sensitive: false,
        whole_word: false,
        include: vec![],
        exclude: vec![],
        scope: SearchScope::Project,
        max_matches: 0,
        context: Default::default(),
        include_excluded: false,
        skip_large_files: false,
    }
}

fn regex(pattern: &str) -> SearchQuery {
    SearchQuery { is_regex: true, ..query(pattern) }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    rel_path: String,
    matches: Vec<LineMatch>,
}

fn run_with(
    root: &Path,
    q: &SearchQuery,
    overlay: &(dyn Fn(&Path) -> Option<String> + Sync),
    cancel: &CancellationToken,
) -> (Vec<FileMatches>, SearchSummary) {
    let out = Mutex::new(Vec::new());
    let summary = search(root, q, overlay, cancel, &|f| out.lock().unwrap().push(f)).unwrap();
    let mut files = out.into_inner().unwrap();
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    (files, summary)
}

fn run(root: &Path, q: &SearchQuery) -> (Vec<View>, SearchSummary) {
    let (files, summary) = run_with(root, q, &|_| None, &CancellationToken::new());
    for f in &files {
        assert!(f.path.starts_with(root) || !f.path.is_absolute(), "{:?}", f.path);
    }
    let views = files.into_iter().map(|f| View { rel_path: f.rel_path, matches: f.matches }).collect();
    (views, summary)
}

fn paths(views: &[View]) -> Vec<&str> {
    views.iter().map(|v| v.rel_path.as_str()).collect()
}

fn total(views: &[View]) -> usize {
    views.iter().flat_map(|v| &v.matches).map(|m| m.ranges.len()).sum()
}

#[test]
fn literal_search_shape() {
    let p = project(&[
        ("src/main.rs", b"fn main() {\n    let foo = Foo::new();\n    foo.run(foo);\n}\n"),
        ("src/lib.rs", b"pub mod foo;\n"),
        ("README.md", b"nothing here\n"),
    ]);
    let (views, summary) = run(p.path(), &query("foo"));
    assert_eq!(summary.files, 2);
    assert_eq!(summary.matches, 5);
    assert!(!summary.limit_hit && !summary.cancelled);
    insta::assert_yaml_snapshot!(views);
}

#[test]
fn literal_escapes_regex_metacharacters() {
    let p = project(&[("a.txt", b"a.b\naxb\n(a.b)\n")]);
    let (views, _) = run(p.path(), &query("a.b"));
    assert_eq!(views[0].matches.iter().map(|m| m.line).collect::<Vec<_>>(), vec![0, 2]);
    let (views, _) = run(p.path(), &query("(a.b)"));
    assert_eq!(views[0].matches[0].ranges, vec![(0, 5)]);
}

#[test]
fn case_sensitivity() {
    let p = project(&[("a.txt", b"Foo foo FOO\n")]);
    let (views, _) = run(p.path(), &query("foo"));
    assert_eq!(views[0].matches[0].ranges, vec![(0, 3), (4, 7), (8, 11)]);
    let (views, _) = run(p.path(), &SearchQuery { case_sensitive: true, ..query("foo") });
    assert_eq!(views[0].matches[0].ranges, vec![(4, 7)]);
    // No smart case: an uppercase letter does not imply case sensitivity.
    let (views, _) = run(p.path(), &query("Foo"));
    assert_eq!(views[0].matches[0].ranges.len(), 3);
}

#[test]
fn regex_search() {
    let p = project(&[("a.txt", b"let x1 = 10;\nlet yy = 2;\nconst z = 3;\n")]);
    let (views, summary) = run(p.path(), &regex(r"let (\w+) = \d+"));
    assert_eq!(summary.matches, 2);
    assert_eq!(views[0].matches[0].ranges, vec![(0, 11)]);
    assert_eq!(views[0].matches[1].ranges, vec![(0, 10)]);
    let (views, _) = run(p.path(), &regex(r"^\w+"));
    assert_eq!(total(&views), 3);
    let (views, _) = run(p.path(), &regex(r"\d+;$"));
    assert_eq!(views[0].matches.iter().map(|m| m.ranges[0]).collect::<Vec<_>>(), vec![(9, 12), (9, 11), (10, 12)]);
}

#[test]
fn whole_word() {
    let p = project(&[("a.txt", b"foo foobar barfoo foo_bar (foo) foo\n")]);
    let (views, _) = run(p.path(), &SearchQuery { whole_word: true, ..query("foo") });
    assert_eq!(views[0].matches[0].ranges, vec![(0, 3), (27, 30), (32, 35)]);
    let (views, _) = run(p.path(), &SearchQuery { whole_word: true, ..regex("fo+") });
    assert_eq!(views[0].matches[0].ranges, vec![(0, 3), (27, 30), (32, 35)]);
}

/// IDEA's whole word: a word boundary is needed only at an edge where the match has an
/// identifier character; a punctuation edge only needs a different character beside it.
#[test]
fn whole_word_needs_a_boundary_only_at_identifier_edges() {
    let starts = |text: &str, q: SearchQuery| -> Vec<usize> {
        let q = SearchQuery { whole_word: true, ..q };
        ide_search::match_ranges(text, &q).unwrap().into_iter().map(|r| r.0).collect()
    };
    let text = "doWork(arg); redoWork(x); list: string[] = [];";
    assert_eq!(starts(text, query("doWork(")), [0]);
    assert_eq!(starts(text, query("(arg)")), [6]);
    assert_eq!(starts(text, query("[]")), [38, 43]);
    assert_eq!(starts(text, query("list")), [26]);
    assert_eq!(starts("a == b; c === d", query("==")), [2]);
    // `$` is part of an identifier (Java, Kotlin, JavaScript).
    assert_eq!(starts("foo$bar foo", query("foo")), [8]);
    // After an escape such as `\n`, a word starts.
    assert_eq!(starts(r#"s = "\nfoo";"#, query("foo")), [7]);
    assert_eq!(starts("é1 1 éé", query("1")), [4]);
    // Regex matches follow the same rule.
    assert_eq!(starts(text, regex(r"\w+\(")), [0, 13]);
    assert_eq!(starts(text, regex(r"\[\]")), [38, 43]);

    let p = project(&[("a.ts", text.as_bytes())]);
    let (views, summary) = run(p.path(), &SearchQuery { whole_word: true, ..query("[]") });
    assert_eq!((summary.matches, views[0].matches[0].ranges.clone()), (2, vec![(38, 40), (43, 45)]));
    let (out, n) = replace_in_text(text, &SearchQuery { whole_word: true, ..query("doWork(") }, "run(").unwrap();
    assert_eq!((out.as_str(), n), ("run(arg); redoWork(x); list: string[] = [];", 1));
}

#[test]
fn invalid_regex_is_reported() {
    let p = project(&[("a.txt", b"x\n")]);
    let err = search(p.path(), &regex("a(b"), &|_| None, &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("Invalid regular expression"), "{}", err.message);
    let err = search(p.path(), &regex("[z-a]"), &|_| None, &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
}

#[test]
fn invalid_mask_is_reported() {
    let p = project(&[("a.txt", b"x\n")]);
    let q = SearchQuery { include: vec!["*.{rs".into()], ..query("x") };
    let err = search(p.path(), &q, &|_| None, &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
}

#[test]
fn empty_pattern_finds_nothing() {
    let p = project(&[("a.txt", b"x\n")]);
    let (views, summary) = run(p.path(), &query(""));
    assert!(views.is_empty());
    assert_eq!(summary.matches, 0);
}

fn mask_project() -> TempDir {
    project(&[
        ("src/Main.kt", b"hit\n"),
        ("src/MainTest.kt", b"hit\n"),
        ("src/Util.java", b"hit\n"),
        ("src/web/app.ts", b"hit\n"),
        ("lib/other.ts", b"hit\n"),
        ("notes.md", b"hit\n"),
    ])
}

#[test]
fn file_masks() {
    let p = mask_project();
    let with = |include: &[&str], exclude: &[&str]| {
        let q = SearchQuery {
            include: include.iter().map(|s| s.to_string()).collect(),
            exclude: exclude.iter().map(|s| s.to_string()).collect(),
            ..query("hit")
        };
        let (views, _) = run(p.path(), &q);
        paths(&views).into_iter().map(String::from).collect::<Vec<_>>()
    };
    assert_eq!(with(&["*.kt"], &[]), ["src/Main.kt", "src/MainTest.kt"]);
    assert_eq!(with(&["*.kt, *.java, !*Test.kt"], &[]), ["src/Main.kt", "src/Util.java"]);
    assert_eq!(with(&["*.kt", "*.java"], &["*Test.kt"]), ["src/Main.kt", "src/Util.java"]);
    assert_eq!(with(&["*.{kt,java}, !*Test.kt"], &[]), ["src/Main.kt", "src/Util.java"]);
    assert_eq!(with(&["src/**/*.ts"], &[]), ["src/web/app.ts"]);
    assert_eq!(with(&["*.ts"], &["src/**"]), ["lib/other.ts"]);
    assert_eq!(with(&["!*.md"], &[]).len(), 5);
    assert_eq!(with(&[], &["*.kt,*.ts"]), ["notes.md", "src/Util.java"]);
}

/// The files of `scope` under `root` (relative), sorted.
fn scope_rels(root: &Path, scope: &SearchScope) -> Vec<String> {
    let none = ide_search::FileMask::new(&[], &[]).unwrap();
    let files = ide_search::scope_files(root, scope, &none, None, &CancellationToken::new()).unwrap();
    let mut rels: Vec<_> = files.into_iter().map(|f| f.rel_path).collect();
    rels.sort();
    rels
}

#[test]
fn searches_ignored_and_hidden_files_but_not_ignored_folders() {
    // #1317: like IDEA, only ignored folders are left out; ignored files and dotfiles are searched.
    // (path, content, walked): every file mentions `needle`.
    let files: &[(&str, &[u8], bool)] = &[
        (".gitignore", b"# needle\ntarget/\n*.log\n.env\nsrc/local/\n", true),
        (".ignore", b"# needle\ngenerated.rs\nout/\n", true),
        ("src/a.rs", b"needle\n", true),
        // Ignored files outside ignored folders.
        ("src/generated.rs", b"needle\n", true),
        ("build.log", b"needle\n", true),
        (".env", b"needle\n", true),
        ("sub/.gitignore", b"# needle\nlocal.txt\ncache/\n", true),
        ("sub/local.txt", b"needle\n", true),
        ("sub/kept.txt", b"needle\n", true),
        // Hidden files and folders.
        (".eslintrc", b"needle\n", true),
        (".github/workflows/ci.yml", b"needle\n", true),
        (".hidden/secret.rs", b"needle\n", true),
        // Ignored folders, whatever they hold.
        ("target/debug/out.rs", b"needle\n", false),
        ("target/.env", b"needle\n", false),
        ("src/local/notes.txt", b"needle\n", false),
        ("out/gen.rs", b"needle\n", false),
        ("sub/cache/blob.txt", b"needle\n", false),
        // Never: Git's own folder.
        (".git/config", b"needle\n", false),
    ];
    let p = project(&files.iter().map(|(path, text, _)| (*path, *text)).collect::<Vec<_>>());
    let mut expected: Vec<&str> = files.iter().filter(|(_, _, walked)| *walked).map(|(path, _, _)| *path).collect();
    expected.sort();

    let (views, _) = run(p.path(), &query("needle"));
    assert_eq!(paths(&views), expected, "Find in Files");

    assert_eq!(scope_rels(p.path(), &SearchScope::Project), expected, "scope files");

    // A directory scope and an explicit ignored file are searched the same way.
    let dir = SearchScope::Directory { path: ide_core::IpcPath(p.path().join("sub")) };
    let (views, _) = run(p.path(), &SearchQuery { scope: dir, ..query("needle") });
    assert_eq!(paths(&views), ["sub/.gitignore", "sub/kept.txt", "sub/local.txt"]);
    let one = SearchScope::Files { paths: vec![ide_core::IpcPath(p.path().join("build.log"))] };
    let (views, _) = run(p.path(), &SearchQuery { scope: one, ..query("needle") });
    assert_eq!(paths(&views), ["build.log"]);
}

#[test]
fn directory_scope_keeps_the_projects_ignore_rules_below_a_folder_they_do_not_exclude() {
    let p = project(&[
        (".gitignore", b"node_modules/\n"),
        ("web/app.js", b"needle\n"),
        ("web/node_modules/lib/index.js", b"needle\n"),
    ]);
    let scope = SearchScope::Directory { path: ide_core::IpcPath(p.path().join("web")) };
    let (views, _) = run(p.path(), &SearchQuery { scope, ..query("needle") });
    assert_eq!(paths(&views), ["web/app.js"]);
}

#[test]
fn directory_scope_searches_recursively_inside_an_ignored_folder() {
    let p = project(&[
        (".gitignore", b"venv/\n"),
        ("venv/pkg/one.py", b"needle\n"),
        ("venv/pkg/nested/two.py", b"needle\n"),
    ]);
    let scope = SearchScope::Directory { path: ide_core::IpcPath(p.path().join("venv/pkg")) };
    let (views, summary) = run(p.path(), &SearchQuery { scope, ..query("needle") });
    assert_eq!(paths(&views), ["venv/pkg/nested/two.py", "venv/pkg/one.py"]);
    assert_eq!(summary.matches, 2);
}

#[test]
fn nested_repository_ignores_outer_repository_rules() {
    // #1254: the opened project is a Git repository inside a folder its parent repository ignores.
    let p = project(&[
        (".git/HEAD", b"ref: refs/heads/main\n"),
        ("projects/.gitignore", b"*\n!.gitignore\n"),
        ("projects/nested/.git/HEAD", b"ref: refs/heads/main\n"),
        ("projects/nested/.gitignore", b"logs/\n"),
        ("projects/nested/search-test.txt", b"somesss\n"),
        ("projects/nested/src/main.txt", b"somesss\n"),
        ("projects/nested/logs/debug.txt", b"somesss\n"),
    ]);
    let nested = p.path().join("projects/nested");
    let (views, _) = run(&nested, &query("somesss"));
    assert_eq!(paths(&views), ["search-test.txt", "src/main.txt"]);
    assert_eq!(scope_rels(&nested, &SearchScope::Project), [".gitignore", "search-test.txt", "src/main.txt"]);
}

#[test]
fn skips_binary_files() {
    let mut late_nul = b"needle\n".to_vec();
    late_nul.extend(std::iter::repeat_n(b'a', 200_000));
    late_nul.extend(b"\0\nneedle\n");
    let p = project(&[("text.txt", b"needle\n"), ("image.bin", b"\x89PNG\0\0needle\0"), ("late.bin", &late_nul)]);
    let (views, summary) = run(p.path(), &query("needle"));
    assert_eq!(paths(&views), ["text.txt"]);
    assert_eq!(summary.matches, 1);
}

#[test]
fn overlay_takes_precedence() {
    let p = project(&[("a.txt", b"old needle\n"), ("b.txt", b"nothing\n")]);
    let b = p.path().join("b.txt");
    let a = p.path().join("a.txt");
    let overlay = move |path: &Path| -> Option<String> {
        if path == b {
            Some("first\nunsaved needle here\n".into())
        } else if path == a {
            Some("edited away\n".into())
        } else {
            None
        }
    };
    let (files, _) = run_with(p.path(), &query("needle"), &overlay, &CancellationToken::new());
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].rel_path, "b.txt");
    assert_eq!(files[0].path, p.path().join("b.txt"));
    assert_eq!(files[0].matches[0].line, 1);
    assert_eq!(files[0].matches[0].ranges, vec![(8, 14)]);
}

#[test]
fn match_limit() {
    let line = b"x x x x x\n";
    let p = project(&[("a.txt", line), ("b.txt", line), ("c.txt", line)]);
    let (views, summary) = run(p.path(), &SearchQuery { max_matches: 7, ..query("x") });
    assert!(summary.limit_hit);
    assert_eq!(summary.matches, 7);
    assert_eq!(total(&views), 7);
    assert_eq!(summary.files as usize, views.len());

    let (views, summary) = run(p.path(), &SearchQuery { max_matches: 15, ..query("x") });
    assert!(!summary.limit_hit);
    assert_eq!(total(&views), 15);

    let (_, summary) = run(p.path(), &SearchQuery { max_matches: 14, ..query("x") });
    assert!(summary.limit_hit);
    assert_eq!(summary.matches, 14);
}

#[test]
fn match_limit_across_parallel_files() {
    // One file per folder, so several walker threads search at once.
    let content = "x\n".repeat(50);
    let names: Vec<String> = (0..16).map(|i| format!("m{i}/a.txt")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), content.as_bytes())).collect();
    let p = project(&files);
    for _ in 0..20 {
        let (views, summary) = run(p.path(), &SearchQuery { max_matches: 800, ..query("x") });
        assert!(!summary.limit_hit);
        assert_eq!((total(&views), summary.matches, summary.files), (800, 800, 16));

        let (views, summary) = run(p.path(), &SearchQuery { max_matches: 799, ..query("x") });
        assert!(summary.limit_hit);
        assert_eq!((total(&views), summary.matches), (799, 799));
        assert_eq!(summary.files as usize, views.len());
    }
}

#[test]
fn default_limit_is_ten_thousand() {
    let content = "a\n".repeat(10_050);
    let p = project(&[("a.txt", content.as_bytes())]);
    let (views, summary) = run(p.path(), &query("a"));
    assert!(summary.limit_hit);
    assert_eq!(summary.matches, 10_000);
    assert_eq!(views[0].matches.len(), 10_000);
}

#[test]
fn cancelled_before_start() {
    let p = project(&[("a.txt", b"x\n")]);
    let cancel = CancellationToken::new();
    cancel.cancel();
    let (files, summary) = run_with(p.path(), &query("x"), &|_| None, &cancel);
    assert!(summary.cancelled);
    assert!(files.is_empty());
}

#[test]
fn cancelled_mid_search() {
    let files: Vec<(String, Vec<u8>)> =
        (0..400).map(|i| (format!("d{}/f{i}.txt", i % 10), b"hit\n".to_vec())).collect();
    let refs: Vec<(&str, &[u8])> = files.iter().map(|(p, c)| (p.as_str(), c.as_slice())).collect();
    let p = project(&refs);
    let cancel = CancellationToken::new();
    let seen = AtomicUsize::new(0);
    let summary = search(p.path(), &query("hit"), &|_| None, &cancel, &|_| {
        seen.fetch_add(1, Ordering::SeqCst);
        cancel.cancel();
    })
    .unwrap();
    assert!(summary.cancelled);
    let seen = seen.load(Ordering::SeqCst);
    assert!(seen < 400, "search kept going after cancel: {seen}");
    assert_eq!(summary.files as usize, seen);
}

#[test]
fn cancel_interrupts_large_file() {
    // Cancelled once the file is picked, just before its disk read: nothing from it is reported.
    // Cancelling from the overlay lookup instead of a timer keeps this independent of how fast the
    // machine reads the file (a 5 ms timer fired after the whole file was read on Windows CI).
    let p = project(&[]);
    let big = p.path().join("big.txt");
    let line = "abcdefghijklmnopqrstuvwxyz0123456789\n".repeat(1024);
    {
        use std::io::Write;
        let mut f = std::io::BufWriter::new(std::fs::File::create(&big).unwrap());
        for _ in 0..(8 * 1024 * 1024 / line.len()) {
            f.write_all(line.as_bytes()).unwrap();
        }
        f.write_all(b"needle\n").unwrap();
    }
    let cancel = CancellationToken::new();
    let overlay = |_: &Path| {
        cancel.cancel();
        None
    };
    let (files, summary) = run_with(p.path(), &regex("ne+dle"), &overlay, &cancel);
    assert!(summary.cancelled);
    assert!(files.is_empty());
}

#[test]
fn unicode_columns_are_utf16() {
    let p = project(&[("i18n.txt", "中文字符 needle 😀 needle\n🎉🎉needle\nnaïve Needle ünïcödé\n".as_bytes())]);
    let (views, _) = run(p.path(), &query("needle"));
    assert_eq!(views[0].matches[0].ranges, vec![(5, 11), (15, 21)]);
    assert_eq!(views[0].matches[1].ranges, vec![(4, 10)]);
    assert_eq!(views[0].matches[2].ranges, vec![(6, 12)]);
    let (cjk, _) = run(p.path(), &query("字符"));
    assert_eq!(cjk[0].matches[0].ranges, vec![(2, 4)]);
    let (emoji, _) = run(p.path(), &query("😀"));
    assert_eq!(emoji[0].matches[0].ranges, vec![(12, 14)]);
    // Unicode-aware case folding.
    let (folded, _) = run(p.path(), &query("ÜNÏCÖDÉ"));
    assert_eq!(folded[0].matches[0].ranges, vec![(13, 20)]);
    insta::assert_yaml_snapshot!(views);
}

#[test]
fn long_lines_are_truncated() {
    let long = format!("{}needle{}needle{}\nshort needle\n", "a".repeat(2000), "b".repeat(100), "c".repeat(2000));
    let p = project(&[("min.js", long.as_bytes())]);
    let (views, _) = run(p.path(), &query("needle"));
    let first = &views[0].matches[0];
    assert_eq!(first.text_offset, 1900);
    assert_eq!(first.ranges, vec![(100, 106), (206, 212)]);
    assert_eq!(first.text.encode_utf16().count(), 500);
    assert_eq!(&first.text[100..106], "needle");
    let second = &views[0].matches[1];
    assert_eq!(second.text_offset, 0);
    assert_eq!(second.text, "short needle");
}

#[test]
fn every_match_of_a_long_line_is_reported_in_its_own_window() {
    let long = format!("a='needle';{}b='needle';{}needle!\n", "x".repeat(2000), "y".repeat(2000));
    let p = project(&[("min.js", long.as_bytes())]);
    let (views, summary) = run(p.path(), &query("needle"));
    assert_eq!(summary.matches, 3);
    let lines = &views[0].matches;
    assert_eq!(lines.len(), 3, "one window per far-apart match");
    let line_utf16: Vec<u16> = long.trim_end().encode_utf16().collect();
    let mut starts = Vec::new();
    for m in lines {
        assert_eq!(m.line, 0);
        assert!(m.text.encode_utf16().count() <= 500);
        let [(a, b)] = m.ranges[..] else { panic!("{:?}", m.ranges) };
        let text: Vec<u16> = m.text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&text[a as usize..b as usize]).unwrap(), "needle");
        let col = (m.text_offset + a) as usize;
        assert_eq!(String::from_utf16(&line_utf16[col..col + 6]).unwrap(), "needle");
        starts.push(ide_core::Pos::new(0, m.text_offset + a));
    }
    // The reported positions are the ones Replace takes: all of them are replaced.
    let edits = ide_search::replacement_edits(&long, &query("needle"), "pin", false, Some(&starts)).unwrap();
    assert_eq!(edits.len(), 3);
    assert!(!ide_search::apply_edits(&long, &edits).contains("needle"));
}

#[test]
fn match_limit_counts_every_match_of_a_long_line() {
    let long = format!("needle{}needle{}needle\n", "x".repeat(1000), "y".repeat(1000));
    let p = project(&[("min.js", long.as_bytes())]);
    let (views, summary) = run(p.path(), &SearchQuery { max_matches: 2, ..query("needle") });
    assert!(summary.limit_hit);
    assert_eq!((summary.matches, total(&views)), (2, 2));
}

#[test]
fn multi_line_matches() {
    let p = project(&[("a.rs", b"fn foo() {\n    bar();\n}\nfoo\nbar\n")]);
    let (views, summary) = run(p.path(), &regex(r"\{\n\s*bar"));
    assert_eq!(summary.matches, 1);
    insta::assert_yaml_snapshot!("multi_line_regex", views);

    let (views, _) = run(p.path(), &query("foo\nbar"));
    assert_eq!(views[0].matches.len(), 1);
    assert_eq!(views[0].matches[0].line, 3);
    assert_eq!(views[0].matches[0].ranges, vec![(0, 3)]);
}

#[test]
fn adjacent_multi_line_matches() {
    let p = project(&[("a.txt", b"a\nb\na\nb\n")]);
    let (views, summary) = run(p.path(), &regex(r"a\nb"));
    assert_eq!(summary.matches, 2);
    assert_eq!(
        views[0].matches.iter().map(|m| (m.line, m.ranges.clone())).collect::<Vec<_>>(),
        [(0, vec![(0, 1)]), (2, vec![(0, 1)])]
    );
}

#[test]
fn empty_matches_respect_char_boundaries() {
    let p = project(&[("e.txt", "😀中x\n".as_bytes())]);
    let (views, _) = run(p.path(), &regex("x*"));
    assert_eq!(views[0].matches[0].ranges, vec![(0, 0), (2, 2), (3, 4)]);
}

#[test]
fn crlf_lines() {
    let p = project(&[("win.txt", b"alpha beta\r\ngamma beta\r\n")]);
    let (views, _) = run(p.path(), &regex("beta$"));
    assert_eq!(views[0].matches.len(), 2);
    assert_eq!(views[0].matches[0].text, "alpha beta");
    assert_eq!(views[0].matches[1].ranges, vec![(6, 10)]);
}

#[test]
fn directory_scope() {
    let p = mask_project();
    let q = SearchQuery { scope: SearchScope::Directory { path: "src/web".into() }, ..query("hit") };
    let (views, _) = run(p.path(), &q);
    assert_eq!(paths(&views), ["src/web/app.ts"]);
    let q = SearchQuery { scope: SearchScope::Directory { path: p.path().join("lib").into() }, ..query("hit") };
    let (views, _) = run(p.path(), &q);
    assert_eq!(paths(&views), ["lib/other.ts"]);
    let q = SearchQuery { scope: SearchScope::Directory { path: "missing".into() }, ..query("hit") };
    let err = search(p.path(), &q, &|_| None, &CancellationToken::new(), &|_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound);
}

#[test]
fn pattern_scope_intersects_the_file_mask() {
    let p = mask_project();
    let scope = SearchScope::Pattern { pattern: "file:src//*&&!file:*Test*".into() };
    let q = SearchQuery { scope: scope.clone(), ..query("hit") };
    let (views, _) = run(p.path(), &q);
    assert_eq!(paths(&views), ["src/Main.kt", "src/Util.java", "src/web/app.ts"]);
    let q = SearchQuery { scope, include: vec!["*.ts".into()], ..query("hit") };
    let (views, _) = run(p.path(), &q);
    assert_eq!(paths(&views), ["src/web/app.ts"]);
    let bad = SearchQuery { scope: SearchScope::Pattern { pattern: "a &&".into() }, ..query("hit") };
    assert_eq!(ide_search::validate_query(&bad).unwrap_err().kind, ErrorKind::InvalidInput);
}

#[test]
fn files_scope_searches_ignored_and_unsaved_files() {
    let p = project(&[(".gitignore", b"*.log\n"), ("a.log", b"hit\n"), ("b.txt", b"hit\n"), ("c.txt", b"hit\n")]);
    let unsaved = p.path().join("new.txt");
    let unsaved2 = unsaved.clone();
    let overlay = move |path: &Path| (path == unsaved2).then(|| "hit\n".to_string());
    let q = SearchQuery {
        scope: SearchScope::Files {
            paths: vec!["a.log".into(), p.path().join("b.txt").into(), "a.log".into(), unsaved.clone().into()],
        },
        ..query("hit")
    };
    let (files, summary) = run_with(p.path(), &q, &overlay, &CancellationToken::new());
    let names: Vec<_> = files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(names, ["a.log", "b.txt", "new.txt"]);
    assert_eq!(summary.files, 3);
}

#[test]
fn utf16_encoded_files_are_transcoded() {
    let mut bytes = vec![0xFF, 0xFE];
    for unit in "hello needle\n".encode_utf16() {
        bytes.extend(unit.to_le_bytes());
    }
    let p = project(&[("utf16.txt", &bytes)]);
    let (views, _) = run(p.path(), &query("needle"));
    assert_eq!(views[0].matches[0].text, "hello needle");
    assert_eq!(views[0].matches[0].ranges, vec![(6, 12)]);
}

// ---- replace ----

#[test]
fn replace_literal() {
    let (out, n) = replace_in_text("a.b axb A.B", &query("a.b"), "$1-x").unwrap();
    assert_eq!((out.as_str(), n), ("$1-x axb $1-x", 2));
    let (out, n) = replace_in_text("a.b A.B", &SearchQuery { case_sensitive: true, ..query("a.b") }, "z").unwrap();
    assert_eq!((out.as_str(), n), ("z A.B", 1));
}

#[test]
fn replace_regex_groups() {
    let q = regex(r"(\w+)\s*=\s*(?P<value>\d+)");
    let (out, n) = replace_in_text("x = 1; yy=22;", &q, "${value} => $1 ($$)").unwrap();
    assert_eq!((out.as_str(), n), ("1 => x ($); 22 => yy ($);", 2));
    let (out, _) = replace_in_text("ab", &regex("(a)(b)"), "$2$1${1}x").unwrap();
    assert_eq!(out, "baax");
}

#[test]
fn replace_escapes() {
    let (out, n) = replace_in_text("a,b,c", &regex(","), r"\n").unwrap();
    assert_eq!((out.as_str(), n), ("a\nb\nc", 2));
    let (out, _) = replace_in_text("a,b", &regex(","), r"\t\$\\").unwrap();
    assert_eq!(out, "a\t$\\b");
    // Literal queries never interpret escapes.
    let (out, _) = replace_in_text("a,b", &query(","), r"\n").unwrap();
    assert_eq!(out, r"a\nb");
}

#[test]
fn replace_whole_word_and_case() {
    let q = SearchQuery { whole_word: true, ..query("foo") };
    let (out, n) = replace_in_text("foo foobar Foo (foo)", &q, "bar").unwrap();
    assert_eq!((out.as_str(), n), ("bar foobar bar (bar)", 3));
}

#[test]
fn replace_is_line_oriented_unless_multi_line() {
    // `\s` must not cross lines, exactly as in search.
    let (out, n) = replace_in_text("a \nb", &regex(r"a\s+"), "X").unwrap();
    assert_eq!((out.as_str(), n), ("X\nb", 1));
    let (out, n) = replace_in_text("foo\n  bar\nfoo\nbaz", &regex(r"foo\n\s*bar"), "joined").unwrap();
    assert_eq!((out.as_str(), n), ("joined\nfoo\nbaz", 1));
    let (out, n) = replace_in_text("l1\nl2\r\nl3", &regex("^"), "> ").unwrap();
    assert_eq!((out.as_str(), n), ("> l1\n> l2\r\n> l3", 3));
    let (out, n) = replace_in_text("l1\r\nl2", &regex("$"), ";").unwrap();
    assert_eq!((out.as_str(), n), ("l1;\r\nl2;", 2));
}

#[test]
fn replace_unicode_and_empty() {
    let (out, n) = replace_in_text("中文 😀 中文", &query("中文"), "zh").unwrap();
    assert_eq!((out.as_str(), n), ("zh 😀 zh", 2));
    let (out, n) = replace_in_text("😀😀", &regex("x*"), "-").unwrap();
    assert_eq!((out.as_str(), n), ("-😀-😀-", 3));
    let (out, n) = replace_in_text("abc", &query(""), "-").unwrap();
    assert_eq!((out.as_str(), n), ("abc", 0));
    assert_eq!(replace_in_text("abc", &regex("("), "").unwrap_err().kind, ErrorKind::InvalidInput);
}

#[test]
fn replace_matches_search_count() {
    let text = "foo Foo fooFoo foo_bar\nbar foo\n";
    for q in [query("foo"), SearchQuery { whole_word: true, ..query("foo") }, regex("f[o]+")] {
        let p = project(&[("a.txt", text.as_bytes())]);
        let (_, summary) = run(p.path(), &q);
        let (_, n) = replace_in_text(text, &q, "x").unwrap();
        assert_eq!(summary.matches, n, "{q:?}");
    }
}

/// `OPENIDEA_SEARCH_BENCH=/path/to/repo PATTERN cargo test --release -- --ignored bench`
#[test]
#[ignore]
fn bench_large_tree() {
    let Ok(root) = std::env::var("OPENIDEA_SEARCH_BENCH") else { return };
    let pattern = std::env::var("OPENIDEA_SEARCH_PATTERN").unwrap_or_else(|_| "fn main".into());
    let q = SearchQuery { max_matches: u32::MAX, is_regex: true, case_sensitive: true, ..query(&pattern) };
    if let Ok(dump) = std::env::var("OPENIDEA_SEARCH_DUMP") {
        let (files, _) = run_with(Path::new(&root), &q, &|_| None, &CancellationToken::new());
        let list: Vec<_> = files.iter().map(|f| f.path.display().to_string()).collect();
        std::fs::write(dump, list.join("\n") + "\n").unwrap();
    }
    for _ in 0..3 {
        let (_, s) = run_with(Path::new(&root), &q, &|_| None, &CancellationToken::new());
        eprintln!("{} files, {} matches in {} ms", s.files, s.matches, s.elapsed_ms);
    }
}

#[test]
fn file_set_scope_applies_the_path_filter() {
    let p = project(&[
        ("src/main/java/App.java", b"needle\n"),
        ("src/test/java/AppTest.java", b"needle\n"),
        ("README.md", b"needle\n"),
    ]);
    let q = SearchQuery { scope: SearchScope::FileSet { set: ide_search::ProjectFileSet::Test }, ..query("needle") };
    let out = Mutex::new(Vec::new());
    let keep = |rel: &str, _: &Path| rel.starts_with("src/test/");
    ide_search::search_filtered(p.path(), &q, Some(&keep), &|_| None, &CancellationToken::new(), &|f| {
        out.lock().unwrap().push(f.rel_path)
    })
    .unwrap();
    assert_eq!(out.into_inner().unwrap(), vec!["src/test/java/AppTest.java"]);
    // Without a filter the file set walks the whole project.
    let (all, _) = run(p.path(), &q);
    assert_eq!(paths(&all), vec!["README.md", "src/main/java/App.java", "src/test/java/AppTest.java"]);
}

/// Test classifier: `//` to end of line is a comment, `"…"` a string (only in `.rs` files).
fn toy_literals(path: &Path, text: &str) -> Option<Vec<ide_search::LiteralRange>> {
    use ide_search::{LiteralKind, LiteralRange};
    if path.extension().is_none_or(|e| e != "rs") {
        return None;
    }
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"//") {
            let end = memchr_newline(bytes, i);
            out.push(LiteralRange { start: i, end, kind: LiteralKind::Comment });
            i = end;
        } else if bytes[i] == b'"' {
            let end = bytes[i + 1..].iter().position(|&b| b == b'"').map_or(bytes.len(), |p| i + p + 2);
            out.push(LiteralRange { start: i, end, kind: LiteralKind::String });
            i = end;
        } else {
            i += 1;
        }
    }
    Some(out)
}

fn memchr_newline(bytes: &[u8], from: usize) -> usize {
    bytes[from..].iter().position(|&b| b == b'\n').map_or(bytes.len(), |p| from + p)
}

/// `(rel_path, line, ranges)` of every matched line.
type Row = (String, u32, Vec<(u32, u32)>);

fn run_context(root: &Path, context: ide_search::SearchContext) -> Vec<Row> {
    context_rows(root, context, &|_| None)
}

fn context_rows(root: &Path, context: ide_search::SearchContext, overlay: ide_search::Overlay) -> Vec<Row> {
    let out = Mutex::new(Vec::new());
    let q = SearchQuery { context, max_matches: u32::MAX, ..query("foo") };
    ide_search::search_in_context(
        root,
        &q,
        None,
        Some(&toy_literals),
        TextSource::detected(overlay),
        &CancellationToken::new(),
        &|f| out.lock().unwrap().push(f),
    )
    .unwrap();
    let mut rows: Vec<_> = out
        .into_inner()
        .unwrap()
        .into_iter()
        .flat_map(|f| f.matches.into_iter().map(move |m| (f.rel_path.clone(), m.line, m.ranges)))
        .collect();
    rows.sort();
    rows
}

#[test]
fn search_context_filters_comments_and_strings() {
    use ide_search::SearchContext as C;
    let p = project(&[("a.rs", b"foo(\"foo\"); // foo\nfoo\n"), ("b.txt", b"foo // foo\n")]);
    let rows = |c| run_context(p.path(), c);
    let s = |r: &str, l: u32, ranges: &[(u32, u32)]| (r.to_owned(), l, ranges.to_vec());
    assert_eq!(
        rows(C::Any),
        vec![s("a.rs", 0, &[(0, 3), (5, 8), (15, 18)]), s("a.rs", 1, &[(0, 3)]), s("b.txt", 0, &[(0, 3), (7, 10)])]
    );
    assert_eq!(rows(C::InComments), vec![s("a.rs", 0, &[(15, 18)])]);
    assert_eq!(rows(C::InStringLiterals), vec![s("a.rs", 0, &[(5, 8)])]);
    // Files without a syntax tree have no comments or strings.
    assert_eq!(
        rows(C::ExceptComments),
        vec![s("a.rs", 0, &[(0, 3), (5, 8)]), s("a.rs", 1, &[(0, 3)]), s("b.txt", 0, &[(0, 3), (7, 10)])]
    );
    assert_eq!(
        rows(C::ExceptCommentsAndStringLiterals),
        vec![s("a.rs", 0, &[(0, 3)]), s("a.rs", 1, &[(0, 3)]), s("b.txt", 0, &[(0, 3), (7, 10)])]
    );
}

#[test]
fn archives_are_skipped() {
    // A stored (uncompressed) zip entry would otherwise match before the first NUL byte.
    let p = project(&[("lib/needle.jar", b"needle in a jar"), ("docs.zip", b"needle"), ("src/a.txt", b"needle\n")]);
    let (views, _) = run(p.path(), &query("needle"));
    assert_eq!(paths(&views), ["src/a.txt"]);
}

#[test]
fn a_nested_repository_is_not_hidden_by_the_outer_repositorys_gitignore() {
    // parent/.git, parent/projects/.gitignore ignores everything, parent/projects/nested is its own repository.
    let p = project(&[
        ("projects/.gitignore", b"*\n!.gitignore\n"),
        ("projects/nested/search-test.txt", b"somesss\n"),
        ("projects/nested/src/main.txt", b"somesss\n"),
        ("projects/nested/.gitignore", b"logs/\n"),
        ("projects/nested/logs/debug.txt", b"somesss\n"),
    ]);
    std::fs::create_dir(p.path().join(".git")).unwrap();
    std::fs::create_dir(p.path().join("projects/nested/.git")).unwrap();
    let (views, _) = run(&p.path().join("projects/nested"), &query("somesss"));
    assert_eq!(
        paths(&views),
        ["search-test.txt", "src/main.txt"],
        "the nested repository's own .gitignore still applies"
    );
}

#[test]
fn a_project_inside_a_repository_keeps_the_repositorys_gitignore() {
    let p = project(&[(".gitignore", b"build/\n"), ("app/build/out.txt", b"hit\n"), ("app/src/a.txt", b"hit\n")]);
    std::fs::create_dir(p.path().join(".git")).unwrap();
    let (views, _) = run(&p.path().join("app"), &query("hit"));
    assert_eq!(paths(&views), ["src/a.txt"]);
}

/// `proj` is opened below a repository with the rules `outer`.
fn project_below(outer: &[u8]) -> TempDir {
    project(&[
        (".git/HEAD", b"ref: refs/heads/main\n"),
        (".gitignore", outer),
        ("proj/plain/Bar.java", b"hit\n"),
        ("proj/plain/build/out.txt", b"hit\n"),
        ("proj/mod/.git/HEAD", b"ref: refs/heads/main\n"),
        ("proj/mod/.gitignore", b"target/\n"),
        ("proj/mod/src/Foo.java", b"hit\n"),
        ("proj/mod/target/Foo.txt", b"hit\n"),
        ("proj/group/loose.txt", b"hit\n"),
        ("proj/group/sub/.git/HEAD", b"ref: refs/heads/main\n"),
        ("proj/group/sub/Sub.java", b"hit\n"),
    ])
}

#[test]
fn a_repository_in_the_project_is_searched_whatever_the_outer_one_ignores() {
    let repositories = ["group/sub/Sub.java", "mod/src/Foo.java"];
    let listed = ["group/loose.txt", "group/sub/Sub.java", "mod/src/Foo.java", "plain/Bar.java"];
    for (outer, all) in [
        ("/proj/*\nbuild/\n", &repositories[..]),
        ("*\n!.gitignore\nbuild/\n", &repositories),
        ("/proj/mod/\n/proj/group/sub/\nbuild/\n", &listed),
        ("build/\n", &listed),
    ] {
        let p = project_below(outer.as_bytes());
        let root = p.path().join("proj");
        assert_eq!(paths(&run(&root, &query("hit")).0), all, "{outer:?}");
        let q = SearchQuery { scope: SearchScope::Directory { path: "".into() }, ..query("hit") };
        // `*` matches `proj` itself: choosing such a folder searches all of it.
        if !outer.starts_with('*') {
            assert_eq!(paths(&run(&root, &q).0), all, "directory scope, {outer:?}");
        }
    }
}

#[test]
fn a_repository_in_a_nested_content_root_or_excluded_folder_is_left_to_it() {
    let p = project_below(b"/proj/*\n");
    let root = p.path().join("proj");
    let found = |nested_roots: &[PathBuf], exclude: &[&str]| {
        let q = SearchQuery { exclude: exclude.iter().map(|e| e.to_string()).collect(), ..query("hit") };
        let priority = ide_search::SearchPriority {
            open_files: &[],
            indexed_priority_files: &[],
            defer_non_priority: None,
            nested_roots,
            project_root: None,
        };
        let files = Mutex::new(Vec::new());
        ide_search::search_prioritized(
            &root,
            &q,
            None,
            None,
            TextSource::detected(&|_| None),
            Some(priority),
            &CancellationToken::new(),
            &|f| files.lock().unwrap().push(f.rel_path),
        )
        .unwrap();
        let mut files = files.into_inner().unwrap();
        files.sort();
        files
    };
    assert_eq!(found(&[], &[]), ["group/sub/Sub.java", "mod/src/Foo.java"]);
    assert_eq!(found(&[root.join("group")], &[]), ["mod/src/Foo.java"]);
    assert_eq!(found(&[root.join("mod/src")], &[]), ["group/sub/Sub.java"]);
    assert_eq!(found(&[], &["group/**"]), ["mod/src/Foo.java"]);
}

fn gbk(text: &str) -> Vec<u8> {
    encoding_rs::GBK.encode(text).0.into_owned()
}

fn utf16(text: &str, le: bool) -> Vec<u8> {
    let units = text.encode_utf16();
    if le {
        [0xFF, 0xFE].into_iter().chain(units.flat_map(u16::to_le_bytes)).collect()
    } else {
        [0xFE, 0xFF].into_iter().chain(units.flat_map(u16::to_be_bytes)).collect()
    }
}

#[test]
fn non_utf8_files_are_searched_as_text() {
    let java = gbk("class A {\n    //中文搜索验证 Chinese Chinese Chinese\n    log.info(\"新增档案开始\");\n}\n");
    // Only bytes past the first read buffer are not UTF-8.
    let late = [b"x\n".repeat(200_000), gbk("新增档案开始\n")].concat();
    let p = project(&[
        ("src/A.java", &java),
        ("src/late.log", &late),
        ("le.txt", &utf16("a\n新增档案开始\n", true)),
        ("be.txt", &utf16("新增档案开始\n", false)),
        ("utf8.txt", "新增档案开始\n".as_bytes()),
        ("bin.dat", &[gbk("新增档案开始").as_slice(), &[0, 0, 1, 2]].concat()),
    ]);

    let (views, summary) = run(p.path(), &query("新增档案开始"));
    assert_eq!(paths(&views), ["be.txt", "le.txt", "src/A.java", "src/late.log", "utf8.txt"]);
    assert_eq!(summary.matches, 5);
    let line = |path: &str| views.iter().find(|v| v.rel_path == path).unwrap().matches[0].clone();
    assert_eq!((line("le.txt").line, line("le.txt").ranges), (1, vec![(0, 6)]));
    assert_eq!((line("src/late.log").line, line("src/late.log").text), (200_000, "新增档案开始".to_owned()));
    assert_eq!(line("src/A.java").text, "    log.info(\"新增档案开始\");");

    // ASCII matches in a GBK file show its other characters decoded.
    let (views, _) = run(p.path(), &query("Chinese"));
    assert_eq!(paths(&views), ["src/A.java"]);
    assert_eq!(views[0].matches[0].text, "    //中文搜索验证 Chinese Chinese Chinese");
    assert_eq!(views[0].matches[0].ranges, [(13, 20), (21, 28), (29, 36)]);
}

#[test]
fn dropped_matches_give_back_their_budget() {
    // Matches claimed before a late NUL (binary) or late GBK bytes (searched again as text).
    let head = b"needle\n".repeat(100);
    let filler = b"a".repeat(200_000);
    let binary = [head.as_slice(), &filler, b"\0\n"].concat();
    let late_gbk = [head.as_slice(), &filler, b"\n", &gbk("中文\n")].concat();
    // One project each: a thread's searcher keeps its grown buffer for the next file.
    for (file, bytes, found) in [("bin.dat", binary, 0), ("late.txt", late_gbk, 100)] {
        let p = project(&[(file, &bytes)]);
        let (views, summary) = run(p.path(), &query("needle"));
        assert_eq!((total(&views), summary.matches), (found, found as u32), "{file}");
        assert!(!summary.limit_hit);
    }
}

#[test]
fn non_utf8_files_past_the_limit_show_decoded_text() {
    let p = project(&[("a.txt", &gbk(&"x 中文\n".repeat(200)))]);
    let (views, summary) = run(p.path(), &SearchQuery { max_matches: 100, ..query("x") });
    assert!(summary.limit_hit);
    assert_eq!((total(&views), summary.matches), (100, 100));
    assert!(views[0].matches.iter().all(|m| m.text == "x 中文"));
}

#[test]
fn non_utf8_files_use_the_given_decoder() {
    // Text too short to detect reliably decodes with the configured encoding.
    let p = project(&[("a.txt", &gbk("中文\n"))]);
    let out = Mutex::new(Vec::new());
    let source = TextSource { overlay: &|_| None, fallback: &|_| Some("gbk".into()) };
    ide_search::search_in_context(p.path(), &query("中文"), None, None, source, &CancellationToken::new(), &|f| {
        out.lock().unwrap().push(f)
    })
    .unwrap();
    let files = out.into_inner().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].matches[0].text, "中文");
}

#[test]
fn search_context_reads_non_utf8_files() {
    use ide_search::SearchContext as C;
    let p = project(&[("a.rs", &gbk("foo(\"新增\"); // 中文 foo\n"))]);
    assert_eq!(run_context(p.path(), C::InComments), vec![("a.rs".to_owned(), 0, vec![(17, 20)])]);
}

#[test]
fn a_byte_order_mark_does_not_shift_the_search_context() {
    use ide_search::SearchContext as C;
    let text = "foo(\"foo\")//foo\nfoo\n";
    let marked = format!("\u{feff}{text}");
    let p = project(&[
        ("be.rs", &utf16(text, false)),
        ("le.rs", &utf16(text, true)),
        ("plain.rs", text.as_bytes()),
        ("utf8.rs", marked.as_bytes()),
    ]);
    let (call, string, comment, last) = ((0, (0, 3)), (0, (5, 8)), (0, (12, 15)), (1, (0, 3)));
    for (context, expected) in [
        (C::InComments, vec![comment]),
        (C::InStringLiterals, vec![string]),
        (C::ExceptComments, vec![call, string, last]),
        (C::ExceptStringLiterals, vec![call, comment, last]),
        (C::ExceptCommentsAndStringLiterals, vec![call, last]),
    ] {
        let rows = run_context(p.path(), context);
        for file in ["utf8.rs", "plain.rs", "be.rs", "le.rs"] {
            let found: Vec<_> = rows
                .iter()
                .filter(|(path, ..)| path == file)
                .flat_map(|(_, line, ranges)| ranges.iter().map(|r| (*line, *r)))
                .collect();
            assert_eq!(found, expected, "{file} {context:?}");
        }
    }
}

#[test]
fn a_directory_scope_lifts_only_its_containing_project_marks() {
    let p = project(&[
        ("gen/sub/keep.rs", b"hit"),
        ("gen/sub/skip.log", b"hit"),
        ("gen/private/hidden.rs", b"hit"),
        ("gen/.ignore", b"ignored/"),
        ("gen/ignored/hidden.rs", b"hit"),
        ("gen/.git/hidden.rs", b"hit"),
        ("src.rs", b"hit"),
    ]);
    let marked = vec!["/gen".to_owned(), "/gen/private".to_owned()];
    let find = |scope: SearchScope| {
        let mut exclude = vec!["*.log".to_owned()];
        exclude.extend(scope.project_path_masks(p.path(), &marked));
        run(p.path(), &SearchQuery { scope, exclude, ..query("hit") }).0
    };
    assert_eq!(paths(&find(SearchScope::Project)), ["src.rs"]);
    for dir in ["gen", "gen/sub"] {
        assert_eq!(paths(&find(SearchScope::Directory { path: dir.into() })), ["gen/sub/keep.rs"]);
    }
}

#[cfg(unix)]
#[test]
fn explicitly_searching_a_marked_external_link_keeps_other_exclusions() {
    let p = project(&[("local.txt", b"hit")]);
    let shared = project(&[
        ("src/keep.txt", b"hit"),
        ("src/skip.log", b"hit"),
        ("private/secret.txt", b"hit"),
        (".git/objects/file", b"hit"),
    ]);
    let other = project(&[("outside.txt", b"hit")]);
    std::os::unix::fs::symlink(shared.path(), p.path().join("tools")).unwrap();
    std::os::unix::fs::symlink(other.path(), shared.path().join("nested")).unwrap();
    std::os::unix::fs::symlink(shared.path().join(".git/objects"), p.path().join("metadata")).unwrap();
    let find = |scope: SearchScope, marked: &[String]| {
        let mut exclude = scope.project_path_masks(p.path(), marked);
        exclude.push("*.log".into());
        run(p.path(), &SearchQuery { scope, exclude, ..query("hit") }).0
    };
    let directory = |dir: &str| SearchScope::Directory { path: p.path().join(dir).into() };
    for mut marks in [vec![], vec!["/tools".into()]] {
        assert_eq!(paths(&find(SearchScope::Project, &marks)), ["local.txt"]);
        assert_eq!(paths(&find(directory("tools"), &marks)), ["tools/private/secret.txt", "tools/src/keep.txt"]);
        assert_eq!(paths(&find(directory("tools/private"), &marks)), ["tools/private/secret.txt"]);
        marks.push("/tools/private".into());
        assert_eq!(paths(&find(directory("tools"), &marks)), ["tools/src/keep.txt"]);
        assert_eq!(paths(&find(directory("tools/private"), &marks)), ["tools/private/secret.txt"]);
        assert_eq!(paths(&find(SearchScope::Project, &marks)), ["local.txt"]);
    }
    let marked = ["/tools".into(), "/metadata".into()];
    assert_eq!(paths(&find(directory("tools/src"), &marked)), ["tools/src/keep.txt"]);
    assert!(find(directory("tools/nested"), &marked).is_empty());
    assert!(find(directory("metadata"), &marked).is_empty());
}

#[cfg(unix)]
#[test]
fn a_marked_internal_link_cannot_extend_the_search_beyond_its_project() {
    let p = project(&[("src/a", b"hit"), ("src/private/b", b"hit"), (".git/objects/c", b"hit")]);
    let outside = project(&[("sub/d", b"hit")]);
    let link = |from: &Path, to: &str| std::os::unix::fs::symlink(from, p.path().join(to)).unwrap();
    link(Path::new("src"), "alias");
    link(outside.path(), "src/out");
    link(Path::new("../.git"), "src/metadata");
    let marked = vec!["/alias".into(), "/src/private".into()];
    let find = |dir: &str| {
        let scope = SearchScope::Directory { path: p.path().join(dir).into() };
        let exclude = scope.project_path_masks(p.path(), &marked);
        run(p.path(), &SearchQuery { scope, exclude, ..query("hit") }).0
    };
    assert_eq!(paths(&find("alias")), ["alias/a"]);
    for dir in ["alias/private", "alias/out", "alias/out/sub", "alias/metadata/objects"] {
        assert!(find(dir).is_empty(), "{dir}");
    }
}

#[test]
fn subtree_masks_preserve_results_across_search_scopes() {
    let p = project(&[
        ("edge/build/deep/generated.go", b"hit"),
        ("edge/src/main.go", b"hit"),
        ("internal/build/build.go", b"hit"),
        ("edge/build-notes.go", b"hit"),
    ]);
    let q = SearchQuery { exclude: vec!["edge/build/**".into()], ..query("hit") };
    let (views, _) = run(p.path(), &q);
    assert_eq!(paths(&views), ["edge/build-notes.go", "edge/src/main.go", "internal/build/build.go"]);
    let mask = ide_search::FileMask::new(&q.include, &q.exclude).unwrap();
    for scope in [
        SearchScope::Directory { path: "edge/build".into() },
        SearchScope::Files { paths: vec!["edge/build/deep/generated.go".into()] },
    ] {
        let (views, _) = run(p.path(), &SearchQuery { scope: scope.clone(), ..q.clone() });
        assert!(views.is_empty());
        assert!(ide_search::scope_files(p.path(), &scope, &mask, None, &CancellationToken::new()).unwrap().is_empty());
    }
    // A file-name exclusion must not prune a same-named directory.
    let (views, _) = run(p.path(), &SearchQuery { exclude: vec!["build".into()], ..query("hit") });
    assert_eq!(views.len(), 4);
}

#[test]
fn ignore_whitelists_do_not_override_explicit_subtree_masks() {
    let p = project(&[
        (".gitignore", b"generated/*\n!generated/keep/\n"),
        ("generated/keep/.gitignore", b"!keep.go\n"),
        ("generated/keep/keep.go", b"needle"),
        ("src/main.go", b"needle"),
    ]);
    let (views, _) = run(p.path(), &query("needle"));
    assert_eq!(paths(&views), ["generated/keep/keep.go", "src/main.go"]);
    let (views, _) = run(p.path(), &SearchQuery { exclude: vec!["generated/**".into()], ..query("needle") });
    assert_eq!(paths(&views), ["src/main.go"]);
}

#[test]
fn background_scans_skip_files_over_the_code_insight_limit() {
    let limit = ide_search::MAX_CODE_INSIGHT_FILE_BYTES as usize;
    let at_limit = format!("// TODO keep\n{}", "x".repeat(limit - 13));
    let over = format!("-- TODO dump\n{}", "x".repeat(limit));
    let p = project(&[("src/a.rs", at_limit.as_bytes()), ("dump.sql", over.as_bytes())]);
    let (views, _) = run(p.path(), &query("TODO"));
    assert_eq!(paths(&views), vec!["dump.sql", "src/a.rs"]);
    let (views, _) = run(p.path(), &SearchQuery { skip_large_files: true, ..query("TODO") });
    assert_eq!(paths(&views), vec!["src/a.rs"]);
}

/// The editor ends a line at a lone `\r` too: a closed file's results are on its lines.
#[test]
fn a_lone_carriage_return_ends_a_line() {
    let found = |text: &[u8], q: SearchQuery| {
        let p = project(&[("a.txt", text)]);
        let (views, _) = run(p.path(), &q);
        views
            .into_iter()
            .flat_map(|v| v.matches)
            .flat_map(|m| m.ranges.into_iter().map(move |r| (m.line, r.0, r.1, m.text.clone())))
            .collect::<Vec<_>>()
    };
    let at = |line: u32, from: u32, to: u32, text: &str| (line, from, to, text.to_owned());
    // Before the match, in its `\n` line, and at the end of the file.
    assert_eq!(found(b"head\rnone\nhit 1\n", query("hit")), [at(2, 0, 3, "hit 1")]);
    let both = [at(1, 0, 3, "hit 1"), at(2, 1, 4, " hit")];
    assert_eq!(found(b"head\rhit 1\r hit\r", query("hit")), both);
    assert_eq!(found(b"head\r\nhit 1\r hit\r\n", query("hit")), both);
    assert_eq!(found(b"\r\r\nhit\r\r\n", query("hit")), [at(2, 0, 3, "hit")]);
    // Windows-1252, and a UTF-8 byte order mark the searcher drops.
    assert_eq!(found(b"\xe9\rhit \xe9\n", query("hit")), [at(1, 0, 3, "hit é")]);
    assert_eq!(found(b"\xef\xbb\xbfa\rhit\rb\nhit\n", query("hit")), [at(1, 0, 3, "hit"), at(3, 0, 3, "hit")]);
    assert_eq!(found(&utf16("a\rhit\n", true), query("hit")), [at(1, 0, 3, "hit")]);
    // Regexes, over several lines too.
    assert_eq!(found(b"a\rhit\rb\n", regex("^hit$")), [at(1, 0, 3, "hit")]);
    assert_eq!(found(b"x\ry\rhit\nend\n", regex(r"hit\nend")), [at(2, 0, 3, "hit")]);
    assert_eq!(found(b"x\rhit\ry\n", regex(r"hit\r")), [at(1, 0, 3, "hit")]);
}

/// A search context reads the whole text: its results together are those of the open file.
#[test]
fn a_closed_file_has_the_lines_of_the_open_one_in_a_search_context() {
    use ide_search::SearchContext as C;
    let pieces = ["foo", "// foo", "\r", "\n", "\r\n"];
    let mut texts = Vec::new();
    for n in 0..pieces.len().pow(5) {
        let text: String = (0..5).map(|i| pieces[n / pieces.len().pow(i) % pieces.len()]).collect();
        texts.push(format!("\u{feff}{text}"));
        texts.push(text);
    }
    texts.push(format!("\u{feff}{}foo // foo\r{}foo\r", "a\rb\n".repeat(20_000), "foo\n".repeat(20_000)));
    let names: Vec<String> = (0..texts.len()).map(|i| format!("{i:05}.rs")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().zip(&texts).map(|(n, t)| (n.as_str(), t.as_bytes())).collect();
    let p = project(&files);
    let opened = |path: &Path| {
        let i: usize = path.file_stem()?.to_str()?.parse().ok()?;
        let text = &texts[i];
        Some(ide_text::normalize_line_endings(text.strip_prefix('\u{feff}').unwrap_or(text)).into_owned())
    };
    let hits = |rows: Vec<Row>| {
        rows.into_iter().flat_map(|(file, line, at)| at.into_iter().map(move |r| (file.clone(), line, r)))
    };
    let (comments, code) = (run_context(p.path(), C::InComments), run_context(p.path(), C::ExceptComments));
    assert!(comments.len() > 1000 && code.len() > 1000);
    let mut closed: Vec<_> = hits(comments).chain(hits(code)).collect();
    closed.sort();
    let open: Vec<_> = hits(context_rows(p.path(), C::Any, &opened)).collect();
    assert!(closed == open, "{:?}", closed.iter().zip(&open).find(|(a, b)| a != b));

    // Only one byte order mark is not text, and a NUL character still marks the file binary.
    let lines = "x\n".repeat(40_000);
    let marks = format!("\u{feff}\u{feff}{lines}foo\nfoo\n{lines}x\ry\n");
    let nul = format!("\u{feff}foo\rbar\n{lines}\0x\n");
    let p = project(&[("a.txt", marks.as_bytes()), ("b.txt", nul.as_bytes())]);
    let rows = run_context(p.path(), C::ExceptComments);
    assert_eq!(rows, [("a.txt".to_owned(), 40_000, vec![(0, 3)]), ("a.txt".to_owned(), 40_001, vec![(0, 3)])]);
}

/// Every text of a few pieces reads like the same text open in the editor, wherever reads split it.
#[test]
fn a_closed_file_has_the_lines_of_the_open_one() {
    let pieces = ["hit", "\r", "\n", "\r\n", "é x"];
    let mut texts = Vec::new();
    for len in 1..=5 {
        for n in 0..pieces.len().pow(len) {
            texts.push((0..len).map(|i| pieces[n / pieces.len().pow(i) % pieces.len()]).collect());
        }
    }
    // A `\r` and what follows it on both sides of the searcher's 64 KiB reads.
    for pad in 65_530..65_540 {
        for end in ["\r\nhit\r\n", "\rhit\r", "\r\rhit\n"] {
            texts.push(format!("{}\n{}{end}", "a".repeat(9), "b".repeat(pad - 10)));
            texts.push(format!("{}{end}", "hit\r\n".repeat(pad / 5) + &"b".repeat(pad % 5)));
        }
    }
    // Several reads, with matches that skip some of them.
    texts.push(("a\rb\n".repeat(20_000) + "\rhit\n").repeat(3) + "\rhit\r");
    let names: Vec<String> = (0..texts.len()).map(|i| format!("{i:05}.txt")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().zip(&texts).map(|(n, t)| (n.as_str(), t.as_bytes())).collect();
    let p = project(&files);
    let opened = |path: &Path| {
        let i: usize = path.file_stem()?.to_str()?.parse().ok()?;
        Some(ide_text::normalize_line_endings(&texts[i]).into_owned())
    };
    for q in [query("hit"), regex("^hit$"), regex("(?:hit)?x?$"), regex("[^h]it|é"), regex(r"hit(?:\r\n|\r|\n)")] {
        let q = SearchQuery { max_matches: u32::MAX, ..q };
        let (closed, _) = run_with(p.path(), &q, &|_| None, &CancellationToken::new());
        let (open, _) = run_with(p.path(), &q, &opened, &CancellationToken::new());
        assert_eq!(closed.len(), open.len(), "{}", q.pattern);
        for (closed, open) in closed.iter().zip(&open) {
            let i: usize = open.rel_path[..5].parse().unwrap();
            let text = &texts[i][texts[i].len().saturating_sub(40)..];
            assert_eq!(format!("{:?}", closed.matches), format!("{:?}", open.matches), "{} in {text:?}", q.pattern);
        }
    }
}

#[test]
fn known_binary_extensions_are_skipped_without_reading() {
    // Even plain ASCII bytes inside known binary formats are skipped without opening them in a
    // default walk, while text/mixed formats (.svg, .obj, .mo, .hdr, .lib, .pdb, .prefab, .meta)
    // remain searchable.
    let p = project(&[
        ("tex/hero.png", b"needle\n"),
        ("tex/real.png", b"\x89PNG\r\n\x1a\n\0\0needle\0"),
        ("tex/diffuse.TIF", b"needle\n"),
        ("audio/shot.wav", b"needle\n"),
        ("fonts/ui.woff2", b"needle\n"),
        ("bin/native.dll", b"needle\n"),
        ("src/Game.cs", b"needle\n"),
        ("src/Actor.mo", b"needle\n"),
        ("gis/map.hdr", b"needle\n"),
        ("spice/parts.lib", b"needle\n"),
        ("chem/mol.pdb", b"needle\n"),
        ("ui/icon.svg", b"needle\n"),
        ("mesh/cube.obj", b"needle\n"),
        ("assets/shop.prefab", b"needle\n"),
        ("assets/shop.prefab.meta", b"needle\n"),
    ]);
    let (views, summary) = run(p.path(), &query("needle"));
    assert_eq!(
        paths(&views),
        [
            "assets/shop.prefab",
            "assets/shop.prefab.meta",
            "chem/mol.pdb",
            "gis/map.hdr",
            "mesh/cube.obj",
            "spice/parts.lib",
            "src/Actor.mo",
            "src/Game.cs",
            "ui/icon.svg",
        ]
    );
    assert_eq!((summary.files, summary.matches), (9, 9));

    // An explicit include mask or `SearchScope::Files` falls back to content-based NUL detection.
    let (views, _) = run(p.path(), &SearchQuery { include: vec!["*.png".into()], ..query("needle") });
    assert_eq!(paths(&views), ["tex/hero.png"], "real binary .png is still rejected by NUL check");
    let (views, _) = run(
        p.path(),
        &SearchQuery {
            scope: SearchScope::Files { paths: vec!["tex/hero.png".into(), "tex/real.png".into()] },
            ..query("needle")
        },
    );
    assert_eq!(paths(&views), ["tex/hero.png"]);

    // An open text overlay in Wave 0 is searched even if its extension is in KNOWN_BINARY_EXTENSIONS.
    let png = p.path().join("tex/hero.png");
    let png_ref = png.clone();
    let overlay = move |path: &Path| (path == png_ref).then(|| "overlay needle\n".to_owned());
    let out = Mutex::new(Vec::new());
    ide_search::search_prioritized(
        p.path(),
        &query("overlay needle"),
        None,
        None,
        TextSource::detected(&overlay),
        Some(ide_search::SearchPriority {
            open_files: &[png],
            indexed_priority_files: &[],
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        }),
        &CancellationToken::new(),
        &|f| out.lock().unwrap().push(f.rel_path),
    )
    .unwrap();
    assert_eq!(out.into_inner().unwrap(), ["tex/hero.png"]);
}

#[test]
fn prioritized_search_streams_open_then_code_then_other_without_duplicates() {
    let p = project(&[
        (".gitignore", b"ignored/\n"),
        (".git/open_git.cs", b"needle\n"),
        ("ignored/open_ignored.cs", b"needle\n"),
        ("ignored/stale_indexed.cs", b"needle\n"),
        ("assets/01.meta", b"needle\n"),
        ("assets/02.prefab", b"needle\n"),
        ("assets/03.json", b"needle\n"),
        ("notes/open.json", b"needle\n"),
        ("src/y_shader.hlsl", b"needle\n"),
        ("src/z_code.cs", b"needle needle\n"),
    ]);
    let open = vec![
        p.path().join("notes/open.json"),
        p.path().join("ignored/open_ignored.cs"),
        p.path().join(".git/open_git.cs"),
        p.path().join("notes/open.json"), // duplicate open path
    ];
    let is_code = |path: &Path| {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cs") || e.eq_ignore_ascii_case("hlsl"))
    };
    let collect = |q: &SearchQuery, priority: ide_search::SearchPriority<'_>| {
        let order = Mutex::new(Vec::new());
        let summary = ide_search::search_prioritized(
            p.path(),
            q,
            None,
            None,
            TextSource::detected(&|_| None),
            Some(priority),
            &CancellationToken::new(),
            &|f| order.lock().unwrap().push(f.rel_path),
        )
        .unwrap();
        (order.into_inner().unwrap(), summary)
    };

    // Unindexed walk: Wave 0 (open) -> Wave 1 (code during walk) -> Wave 2 (deferred non-code).
    let (order, summary) = collect(
        &query("needle"),
        ide_search::SearchPriority {
            open_files: &open,
            indexed_priority_files: &[],
            defer_non_priority: Some(&is_code),
            nested_roots: &[],
            project_root: None,
        },
    );
    assert_eq!((summary.files, summary.matches), (6, 7));
    assert_eq!(order.len(), 6);
    assert_eq!(order[0], "notes/open.json");
    let mut wave1 = order[1..3].to_vec();
    wave1.sort();
    assert_eq!(wave1, ["src/y_shader.hlsl", "src/z_code.cs"]);
    let mut wave2 = order[3..].to_vec();
    wave2.sort();
    assert_eq!(wave2, ["assets/01.meta", "assets/02.prefab", "assets/03.json"]);

    // Indexed priority files: Wave 0 -> Wave 1 (indexed, stale gitignored entry filtered out) -> Wave 2.
    let indexed = vec![
        p.path().join("src/z_code.cs"),
        p.path().join("notes/open.json"),
        p.path().join("ignored/stale_indexed.cs"),
    ];
    let (order, summary) = collect(
        &query("needle"),
        ide_search::SearchPriority {
            open_files: &open,
            indexed_priority_files: &indexed,
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        },
    );
    assert_eq!((summary.files, summary.matches), (6, 7));
    assert_eq!(order.len(), 6);
    assert_eq!(order[0], "notes/open.json");
    assert_eq!(order[1], "src/z_code.cs");
    let mut rest = order[2..].to_vec();
    rest.sort();
    assert_eq!(rest, ["assets/01.meta", "assets/02.prefab", "assets/03.json", "src/y_shader.hlsl"]);

    // Match limit exceeded inside Wave 1 (`open.json` has 1, `z_code.cs` has 2 > budget 2): stops before Wave 2.
    let (order, summary) = collect(
        &SearchQuery { max_matches: 2, ..query("needle") },
        ide_search::SearchPriority {
            open_files: &open,
            indexed_priority_files: &indexed,
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        },
    );
    assert!(summary.limit_hit);
    assert_eq!((summary.files, summary.matches), (2, 2));
    assert_eq!(order, ["notes/open.json", "src/z_code.cs"]);

    // Explicit include mask skips Wave 1 code prioritization while still searching open files first.
    let (order, summary) = collect(
        &SearchQuery { include: vec!["*.json".into()], ..query("needle") },
        ide_search::SearchPriority {
            open_files: &open,
            indexed_priority_files: &indexed,
            defer_non_priority: Some(&is_code),
            nested_roots: &[],
            project_root: None,
        },
    );
    assert_eq!((summary.files, summary.matches), (2, 2));
    assert_eq!(order, ["notes/open.json", "assets/03.json"]);
}

#[test]
fn prioritized_search_guards_dotgit_traversal_ignored_dirs_and_case_dedup() {
    let outside = project(&[("secret.cs", b"needle\n")]);
    let p = project(&[
        (".gitignore", b"venv/\n"),
        (".git/config", b"needle\n"),
        ("sub/keep.cs", b"needle\n"),
        ("venv/pkg/open.py", b"needle\n"),
        ("venv/pkg/other.py", b"needle\n"),
    ]);
    let collect = |q: &SearchQuery, priority: ide_search::SearchPriority<'_>| {
        let order = Mutex::new(Vec::new());
        let summary = ide_search::search_prioritized(
            p.path(),
            q,
            None,
            None,
            TextSource::detected(&|_| None),
            Some(priority),
            &CancellationToken::new(),
            &|f| order.lock().unwrap().push(f.rel_path),
        )
        .unwrap();
        (order.into_inner().unwrap(), summary)
    };

    // 1. Nested `.git` inside a directory scope must never emit open files, matching `walk_files`.
    let p_git = project(&[("gen/keep.cs", b"needle\n"), ("gen/.git/config", b"needle\n")]);
    let git_open = vec![p_git.path().join("gen/.git/config")];
    let git_order = Mutex::new(Vec::new());
    let git_summary = ide_search::search_prioritized(
        p_git.path(),
        &SearchQuery {
            scope: SearchScope::Directory { path: "gen".into() },
            include_excluded: true,
            ..query("needle")
        },
        None,
        None,
        TextSource::detected(&|_| None),
        Some(ide_search::SearchPriority {
            open_files: &git_open,
            indexed_priority_files: &git_open,
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        }),
        &CancellationToken::new(),
        &|f| git_order.lock().unwrap().push(f.rel_path),
    )
    .unwrap();
    assert_eq!(git_order.into_inner().unwrap(), ["gen/keep.cs"]);
    assert_eq!((git_summary.files, git_summary.matches), (1, 1));

    // 2. `..` path traversal must never escape `scope_root` (even with `include_excluded: true`).
    let escape = p.path().join("sub").join("..").join("..").join(outside.path().file_name().unwrap()).join("secret.cs");
    let unnormalized = p.path().join("sub").join("..").join("sub").join("keep.cs");
    let (order, summary) = collect(
        &SearchQuery {
            scope: SearchScope::Directory { path: "sub".into() },
            include_excluded: true,
            ..query("needle")
        },
        ide_search::SearchPriority {
            open_files: &[escape.clone(), unnormalized],
            indexed_priority_files: &[escape],
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        },
    );
    assert_eq!(order, ["sub/keep.cs"]);
    assert_eq!((summary.files, summary.matches), (1, 1));

    // 3. Directory scope inside an ignored folder still prioritizes open files within it.
    let venv_open = vec![p.path().join("venv/pkg/open.py")];
    let (order, summary) = collect(
        &SearchQuery { scope: SearchScope::Directory { path: "venv/pkg".into() }, ..query("needle") },
        ide_search::SearchPriority {
            open_files: &venv_open,
            indexed_priority_files: &[],
            defer_non_priority: None,
            nested_roots: &[],
            project_root: None,
        },
    );
    assert_eq!(order, ["venv/pkg/open.py", "venv/pkg/other.py"]);
    assert_eq!((summary.files, summary.matches), (2, 2));

    // 4. Case-variant open path on Windows/macOS must not duplicate the file in Wave 2.
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let cased = vec![p.path().join("sub/KEEP.CS")];
        let (order, summary) = collect(
            &SearchQuery { scope: SearchScope::Directory { path: "sub".into() }, ..query("needle") },
            ide_search::SearchPriority {
                open_files: &cased,
                indexed_priority_files: &[],
                defer_non_priority: None,
                nested_roots: &[],
                project_root: None,
            },
        );
        assert_eq!(order.len(), 1, "duplicate match for case variant: {order:?}");
        assert_eq!((summary.files, summary.matches), (1, 1));
    }
}

#[cfg(unix)]
#[test]
fn prioritized_search_never_follows_symlinked_ancestors_or_files() {
    let outside = project(&[("secret.cs", b"needle\n"), ("deep/nested.cs", b"needle\n")]);
    let p = project(&[("local.cs", b"needle\n")]);
    std::os::unix::fs::symlink(outside.path(), p.path().join("link")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("secret.cs"), p.path().join("file_link.cs")).unwrap();

    let linked_paths =
        vec![p.path().join("link/secret.cs"), p.path().join("link/deep/nested.cs"), p.path().join("file_link.cs")];
    for include_excluded in [false, true] {
        let out = Mutex::new(Vec::new());
        let q = SearchQuery { include_excluded, ..query("needle") };
        let summary = ide_search::search_prioritized(
            p.path(),
            &q,
            None,
            None,
            TextSource::detected(&|_| None),
            Some(ide_search::SearchPriority {
                open_files: &linked_paths,
                indexed_priority_files: &linked_paths,
                defer_non_priority: None,
                nested_roots: &[],
                project_root: None,
            }),
            &CancellationToken::new(),
            &|f| out.lock().unwrap().push(f.rel_path),
        )
        .unwrap();
        assert_eq!(out.into_inner().unwrap(), ["local.cs"], "include_excluded={include_excluded}");
        assert_eq!((summary.files, summary.matches), (1, 1));
    }
}

//! Replace in Files with the results of a search made before the file changed (#12591).

use crate::common;
use ide_core::{Pos, RequestId};
use ide_host::{Host, ops};
use ide_search::{FileMatches, ReplaceEvent, ReplaceSummary, ReplaceTarget, SearchContext, SearchQuery};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

fn query(pattern: &str) -> SearchQuery {
    serde_json::from_value(serde_json::json!({"pattern": pattern, "isRegex": false, "caseSensitive": true, "wholeWord": false, "include": [], "exclude": [], "scope": {"kind": "project"}, "maxMatches": 0})).unwrap()
}

struct Project {
    host: Arc<Host>,
    root: PathBuf,
    _temp: tempfile::TempDir,
}

impl Project {
    fn new(files: &[(&str, &[u8])]) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        for (name, bytes) in files {
            std::fs::write(root.join(name), bytes).unwrap();
        }
        let host = Arc::new(Host::new(common::host_config(&base)));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        Self { host, root, _temp: temp }
    }

    async fn search(&self, query: &SearchQuery) -> Vec<FileMatches> {
        let found: Arc<Mutex<Vec<FileMatches>>> = Arc::default();
        let out = found.clone();
        let events = ops::Channel::new(move |e| {
            if let ops::search::SearchEvent::File { file } = e {
                out.lock().unwrap().push(file);
            }
        });
        ops::search::search_start(&self.host, "main", RequestId::next(), query.clone(), events).await.unwrap();
        std::mem::take(&mut *found.lock().unwrap())
    }

    async fn replace(&self, query: &SearchQuery, with: &str, target: ReplaceTarget) -> ReplaceSummary {
        let summary = Arc::new(Mutex::new(ReplaceSummary::default()));
        let out = summary.clone();
        let events = ops::Channel::new(move |e| {
            if let ReplaceEvent::Done { summary } = e {
                *out.lock().unwrap() = summary;
            }
        });
        let (request, targets) = (RequestId::next(), vec![target]);
        ops::search::replace_in_files(
            &self.host,
            "main",
            request,
            query.clone(),
            with.into(),
            true,
            targets,
            false,
            events,
        )
        .await
        .unwrap();
        std::mem::take(&mut *summary.lock().unwrap())
    }

    async fn preview(&self, query: &SearchQuery, with: &str, target: ReplaceTarget) -> String {
        let ReplaceTarget { path, only, found, .. } = target;
        ops::search::replace_preview(&self.host, "main", query.clone(), with.into(), true, path.into(), only, found)
            .await
            .unwrap()
            .after
    }

    /// The text the editor shows, saved or not.
    fn text(&self, path: &Path) -> String {
        self.host.project("main").unwrap().text_of(path).unwrap()
    }
}

/// Replaces the matches `at` (counted through the file), as the UI asks for it.
fn only(file: &FileMatches, at: &[usize]) -> ReplaceTarget {
    let starts = |m: &ide_search::LineMatch| -> Vec<Pos> {
        m.ranges.iter().map(|r| Pos::new(m.line, m.text_offset + r.0)).collect()
    };
    let all: Vec<Pos> = file.matches.iter().flat_map(starts).collect();
    let only: Vec<Pos> = at.iter().map(|&i| all[i]).collect();
    let found = file.matches.iter().filter(|m| starts(m).iter().any(|p| only.contains(p))).cloned().collect();
    ReplaceTarget { path: file.path.clone(), only: Some(only), skip: None, found: Some(found) }
}

/// Searches `text`, makes it `now`, then replaces the matches `at` with "it": the text after it and
/// how many matches were skipped. The same for a closed file and for one open in the editor.
async fn replace_after(text: &str, now: &str, q: &SearchQuery, at: &[usize]) -> (String, u32) {
    let mut results = Vec::new();
    for open in [false, true] {
        let p = Project::new(&[("a.txt", text.as_bytes())]);
        let path = p.root.join("a.txt");
        let docs = &p.host.project("main").unwrap().documents;
        let doc = open.then(|| docs.open(&path).unwrap().id);
        let found = p.search(q).await;
        match doc {
            _ if now == text => {}
            Some(doc) => {
                docs.replace_all(doc, now).unwrap();
            }
            None => std::fs::write(&path, now).unwrap(),
        }
        let preview = p.preview(q, "it", only(&found[0], at)).await;
        let summary = p.replace(q, "it", only(&found[0], at)).await;
        assert_eq!(summary.failed, 0);
        assert_eq!(preview, p.text(&path), "the preview shows what Replace does");
        results.push((p.text(&path), summary.skipped));
        p.host.close_project("main");
    }
    assert_eq!(results[0], results[1], "closed and open");
    results.swap_remove(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn results_in_an_open_document_name_the_version_they_were_found_in() {
    let p = Project::new(&[("closed.txt", b"price\n"), ("open.txt", b"price\n")]);
    let docs = &p.host.project("main").unwrap().documents;
    let id = docs.open(&p.root.join("open.txt")).unwrap().id;
    docs.replace_all(id, "// 1\nprice\n").unwrap();
    let mut found = p.search(&query("price")).await;
    found.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let version = docs.text_snapshot(id).unwrap().version;
    assert_eq!(found[0].doc, None);
    assert_eq!(found[1].doc, Some(ide_search::SearchedDoc { id, version }));
    assert_eq!(found[1].matches[0].line, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_match_that_is_no_longer_there_is_skipped() {
    let q = query("price");
    let line = |n: u32| format!("log(price({n}));\n");
    let shown = |n: u32| format!("log(it({n}));\n");
    let found = line(1) + &line(2) + &line(3);
    let added = format!("// new\n{found}");
    let deleted = line(1) + &line(3);
    let below = line(1) + &line(2) + "\n" + &line(3);
    let cases: [(&str, &str, &[usize], String, u32); 9] = [
        ("nothing changed", &found, &[1], line(1) + &shown(2) + &line(3), 0),
        ("nothing changed, all", &found, &[0, 1, 2], shown(1) + &shown(2) + &shown(3), 0),
        ("a line added above", &added, &[1], added.clone(), 1),
        ("a line added above, all", &added, &[0, 1, 2], added.clone(), 3),
        ("the line deleted", &deleted, &[1], deleted.clone(), 1),
        ("the line deleted, all but the excluded first", &deleted, &[1, 2], deleted.clone(), 2),
        ("a line added below it", &below, &[1], line(1) + &shown(2) + "\n" + &line(3), 0),
        ("only the last one moved", &below, &[0, 1, 2], shown(1) + &shown(2) + "\n" + &line(3), 1),
        // A file and its rows can be selected together.
        ("the same match twice", &added, &[1, 1], added.clone(), 1),
    ];
    for (case, now, at, expected, skipped) in cases {
        assert_eq!(replace_after(&found, now, &q, at).await, (expected, skipped), "{case}");
    }
    let q = query("tok");
    // The line itself changed.
    assert_eq!(replace_after("tok a\n", "tok b\n", &q, &[0]).await, ("tok b\n".into(), 1));
    assert_eq!(replace_after("tok\n", "tok tok\n", &q, &[0]).await, ("tok tok\n".into(), 1));
    // Lines that read the same can't be told apart.
    assert_eq!(replace_after("tok\ntok\n", "\ntok\ntok\n", &q, &[1]).await, ("\nit\ntok\n".into(), 0));
    let q = SearchQuery { is_regex: true, ..query(r"b\nc") };
    let (found, now) = ("ab\ncd\nab\ncd\n", "ab\ncd\n-ab\ncd\n");
    assert_eq!(replace_after(found, now, &q, &[1]).await, (now.into(), 1));
    // A match spanning lines counts as changed wherever it did.
    let q = SearchQuery { is_regex: true, ..query(r"price\n\d+") };
    assert_eq!(replace_after("price\n12\n", "price\n99\n", &q, &[0]).await, ("price\n99\n".into(), 1));
    assert_eq!(replace_after("price\n12\n", "price\n12\n1\n", &q, &[0]).await, ("it\n1\n".into(), 0));
    // The search stops at its limit right after the second one.
    let first = SearchQuery { max_matches: 1, ..q.clone() };
    let found = "price\n12\nprice\n34\n";
    assert_eq!(replace_after(found, found, &first, &[0]).await, ("it\nprice\n34\n".into(), 0));
    let digits = "1".repeat(1000);
    let now = format!("price\n{digits}2\n");
    assert_eq!(replace_after(&format!("price\n{digits}1\n"), &now, &q, &[0]).await, (now, 1));
    // Also when only the line end is new, or what changed is past the text that the result holds.
    let q = SearchQuery { is_regex: true, ..query(r"price\n?") };
    assert_eq!(replace_after("price", "price\nnext", &q, &[0]).await, ("price\nnext".into(), 1));
    assert_eq!(replace_after("price\r\nnext", "price\r\nnext", &q, &[0]).await.1, 0);
    let q = SearchQuery { is_regex: true, ..query(r"price.*(\n\d+)?") };
    for (before, after) in [("1\n", "2\n"), ("1\n5\n", "2\n5\n"), ("1\n5\n", "1\n6\n")] {
        let [found, now] = [before, after].map(|end| format!("price{}{end}", "-".repeat(600)));
        assert_eq!(replace_after(&found, &now, &q, &[0]).await, (now, 1));
        assert_eq!(replace_after(&found, &found, &q, &[0]).await, ("it\n".into(), 0));
    }
    // Only the match that changed, not another one on its line.
    let q = SearchQuery { is_regex: true, ..query(r"tok|price\n\d+") };
    let (found, now) = ("tok price\n12\n", "tok price\n99\n");
    assert_eq!(replace_after(found, now, &q, &[0, 1]).await, ("it price\n99\n".into(), 1));
}

/// A result holds a part of a very long line: each is compared by itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parts_of_a_long_line_are_compared_one_by_one() {
    let q = query("tok");
    let pad = "😀é ".repeat(200);
    let line = |words: [&str; 3]| format!("{pad}{}{pad}{}{pad}{}{pad}\n", words[0], words[1], words[2]);
    let found = line(["tok"; 3]);
    let changed = line(["tok", "tik", "tok"]);
    let shifted = format!("+{found}");
    for (now, at, expected, skipped) in [
        (&found, &[0, 1, 2][..], line(["it"; 3]), 0),
        (&found, &[2], line(["tok", "tok", "it"]), 0),
        (&changed, &[2], line(["tok", "tik", "it"]), 0),
        (&changed, &[1], changed.clone(), 1),
        (&changed, &[0, 1], line(["it", "tik", "tok"]), 1),
        (&shifted, &[0, 1, 2], shifted.clone(), 3),
    ] {
        assert!(replace_after(&found, now, &q, at).await == (expected, skipped), "{at:?}, {skipped}");
    }
    // Text added after the part that the result holds is not a change of the result.
    for (len, skipped) in [(499, 1), (500, 0), (501, 0)] {
        let found = format!("tok{}\n", "-".repeat(len - 3));
        let now = format!("{}more\n", &found[..len]);
        let expected = if skipped == 1 { now.clone() } else { now.replacen("tok", "it", 1) };
        assert_eq!(replace_after(&found, &now, &q, &[0]).await, (expected, skipped), "{len}");
    }
}

/// A lone `\r` ends a line in the results and in the editor: a match after one is compared there.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_match_after_a_lone_carriage_return_is_compared_on_its_line() {
    let q = query("price");
    let found = "head\rprice(1)\nprice(2)\rprice(3)\r\n";
    let shown = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    let second = shown(found).replace("price(2)", "it(2)");
    let added = format!("new\r{found}");
    let changed = found.replace("(2)", "(20)");
    let below = found.replace("price(3)", "\rprice(3)");
    let cases: [(&str, &str, &[usize], String, u32); 7] = [
        ("nothing changed", found, &[1], second.clone(), 0),
        ("nothing changed, all", found, &[0, 1, 2], shown(found).replace("price", "it"), 0),
        ("a line added above", &added, &[1], shown(&added), 1),
        ("a line added above, all", &added, &[0, 1, 2], shown(&added), 3),
        ("the line changed", &changed, &[1], shown(&changed), 1),
        ("only the last one moved", &below, &[1, 2], shown(&below).replace("price(2)", "it(2)"), 1),
        ("only the line ends changed", &shown(found), &[1], second.clone(), 0),
    ];
    for (case, now, at, expected, skipped) in cases {
        assert_eq!(replace_after(found, now, &q, at).await, (expected, skipped), "{case}");
    }
    // What a match has on further lines, too.
    let lines = SearchQuery { is_regex: true, ..query(r"price\(2\)[\r\n]price\(\d") };
    assert_eq!(replace_after(found, found, &lines, &[0]).await, ("head\nprice(1)\nit)\n".into(), 0));
    let changed = found.replace("(3)", "(4)");
    assert_eq!(replace_after(found, &changed, &lines, &[0]).await, (shown(&changed), 1));

    // Found in the closed file, which then has unsaved changes below or above.
    for (q, at, expected) in [(&q, 1, second), (&lines, 0, "head\nprice(1)\nit)\n".into())] {
        for above in [false, true] {
            let p = Project::new(&[("a.txt", found.as_bytes())]);
            let path = p.root.join("a.txt");
            let results = p.search(q).await;
            let docs = &p.host.project("main").unwrap().documents;
            let doc = docs.open(&path).unwrap().id;
            let edited = |text: &str| if above { format!("new\n{text}") } else { format!("{text}new\n") };
            docs.replace_all(doc, &edited(&shown(found))).unwrap();
            let summary = p.replace(q, "it", only(&results[0], &[at])).await;
            let expected = if above { edited(&shown(found)) } else { edited(&expected) };
            assert_eq!((p.text(&path), summary.skipped), (expected, u32::from(above)));
        }
    }
}

/// The search and the editor don't read every file alike. While a file has not changed, each match
/// of it is replaced as it is by its position alone, wherever the search read it from.
/// One test per group of queries: opening a project takes a Windows runner seconds.
async fn nothing_of_an_unchanged_file_is_skipped(chosen: std::ops::Range<usize>) {
    let text = "价格 tok\r\n中文注释说明 tok Tok\r\n// tok\r\n";
    let utf16: Vec<u8> = format!("\u{feff}{text}").encode_utf16().flat_map(u16::to_le_bytes).collect();
    let dashes = "-".repeat(550);
    let files: [(&str, Vec<u8>); 16] = [
        ("bom.txt", format!("\u{feff}{text}").into_bytes()),
        ("chosen-1252.txt", "tok é\né tok\n".into()),
        // Not the UTF-8 chosen for it: opened in the project's encoding.
        ("chosen-utf8.txt", b"// a\xe7\xe3o tok\ntok \xe9\n".to_vec()),
        ("cr.txt", b"tok a\rtok b\r".to_vec()),
        ("cr-long.txt", format!("tok{dashes}\r{dashes}tok\n").into_bytes()),
        ("cr-mixed.txt", b"top\rtok(1)\ntok(2)\r\n".to_vec()),
        ("crlf.txt", text.into()),
        ("empty-lines.txt", b"\n\r\n\ntok\n\ntok".to_vec()),
        ("gbk.txt", ide_vfs::encode(text, "gbk", false).unwrap()),
        ("latin.txt", b"caf\xe9 tok \xe9t\xe9 tok\n".to_vec()),
        ("many.txt", "tok tok tok\n".repeat(20).into()),
        ("long.txt", "tok é ".repeat(900).into()),
        ("source.js", b"let tok = 'tok'; // tok tok\n/* tok\n tok */\n".to_vec()),
        ("source.properties", b"tok=\\u00e9 tok\nother=\\u4e2d tok\n".to_vec()),
        ("utf16.txt", utf16),
        ("whole.txt", format!("tok{}\n", "-".repeat(497)).into_bytes()),
    ];
    let regex = |pattern: &str| SearchQuery { is_regex: true, ..query(pattern) };
    let queries = [
        query("tok"),
        SearchQuery { case_sensitive: false, ..query("tok") },
        SearchQuery { context: SearchContext::InComments, ..query("tok") },
        SearchQuery { context: SearchContext::ExceptComments, ..query("tok") },
        // Ends in the middle of a line's matches.
        SearchQuery { max_matches: 4, ..query("tok") },
        SearchQuery { whole_word: true, ..query("tok") },
        regex(r"tok.*\n+.*tok"),
        regex(r"^|tok$"),
    ];
    for (n, q) in queries.iter().enumerate().filter(|(n, _)| chosen.contains(n)) {
        // Opening a project takes most of the time: the files share one, unless a limit counts them together.
        for files in files.chunks(if q.max_matches > 0 { 1 } else { files.len() }) {
            // Closed, opened by the preview after the search, or closed since the search.
            let states = [(false, false), (false, true), (true, false), (true, true)];
            for (before, after) in if n == 0 { &states[..] } else { &states[n % 4..][..1] } {
                let mut results = Vec::new();
                for compared in [false, true] {
                    let contents: Vec<(&str, &[u8])> = files.iter().map(|(name, bytes)| (*name, &bytes[..])).collect();
                    let p = Project::new(&contents);
                    let docs = &p.host.project("main").unwrap().documents;
                    let mut defaults = (*docs.file_defaults()).clone();
                    defaults.encoding = "iso-8859-15".into();
                    defaults.mappings.push((p.root.join("chosen-1252.txt"), "windows-1252".into()));
                    defaults.mappings.push((p.root.join("chosen-utf8.txt"), "utf-8".into()));
                    docs.set_file_defaults(defaults);
                    let paths: Vec<PathBuf> = files.iter().map(|(name, _)| p.root.join(name)).collect();
                    let open: Vec<_> =
                        paths.iter().filter(|_| *before).map(|path| docs.open(path).unwrap().id).collect();
                    let found = p.search(q).await;
                    if !*after {
                        open.into_iter().for_each(|doc| docs.close(doc));
                    } else if !*before {
                        paths.iter().for_each(|path| drop(docs.open(path).unwrap()));
                    }
                    let mut outcomes = Vec::new();
                    for ((name, _), path) in files.iter().zip(&paths) {
                        let Some(file) = found.iter().find(|file| file.path.0 == *path) else { continue };
                        let count: usize = file.matches.iter().map(|m| m.ranges.len()).sum();
                        let mut texts = Vec::new();
                        // One, only previewed, then all.
                        for (at, write) in [(vec![count - 1], false), ((0..count).collect(), true)] {
                            let target = |found| ReplaceTarget { found, ..only(file, &at) };
                            let target = target(only(file, &at).found.filter(|_| compared));
                            let preview = p.preview(q, "item", target.clone()).await;
                            if !write {
                                texts.push((preview, 0, 0));
                                continue;
                            }
                            let summary = p.replace(q, "item", target).await;
                            texts.push((preview, summary.replacements, summary.skipped));
                        }
                        outcomes.push((*name, texts, std::fs::read(path).unwrap()));
                    }
                    results.push(outcomes);
                    p.host.close_project("main");
                }
                let [by_position, compared] = &results[..] else { unreachable!() };
                assert_eq!(by_position.len(), compared.len());
                assert!(!compared.is_empty(), "{n}");
                for (by_position, compared) in by_position.iter().zip(compared) {
                    assert!(by_position == compared, "{} {n} {before} {after}: {:?}", compared.0, compared.1);
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_of_an_unchanged_file_is_skipped_in_any_state() {
    nothing_of_an_unchanged_file_is_skipped(0..1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_of_an_unchanged_file_is_skipped_whatever_the_case_or_context() {
    nothing_of_an_unchanged_file_is_skipped(1..4).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_of_an_unchanged_file_is_skipped_past_a_limit_or_by_word() {
    nothing_of_an_unchanged_file_is_skipped(4..6).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_of_an_unchanged_file_is_skipped_across_lines() {
    nothing_of_an_unchanged_file_is_skipped(6..8).await;
}

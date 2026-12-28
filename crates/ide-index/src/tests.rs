use super::*;
use ide_core::{IdeEvent, NullSink};
use std::sync::atomic::Ordering;

const WAIT: Duration = Duration::from_secs(30);

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    cache: PathBuf,
}

impl Fixture {
    fn new(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        std::fs::create_dir_all(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let cache = dir.path().join("cache");
        let f = Self { _dir: dir, root, cache };
        for (rel, text) in files {
            f.write(rel, text);
        }
        f
    }

    fn write(&self, rel: &str, text: &str) -> PathBuf {
        let p = self.root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, text).unwrap();
        p
    }

    fn open_with(&self, sink: SharedSink) -> Arc<ProjectIndex> {
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let syntax = Arc::new(Syntax::new());
        let idx = ProjectIndex::open(
            &self.root,
            &self.cache,
            Vec::new(),
            vec!["**/node_modules".into(), "**/target".into()],
            languages,
            syntax,
            sink,
        )
        .unwrap();
        assert!(idx.wait_idle(WAIT), "indexing did not finish");
        idx
    }

    fn open(&self) -> Arc<ProjectIndex> {
        self.open_with(Arc::new(NullSink))
    }
}

fn files(idx: &ProjectIndex, q: &str) -> Vec<String> {
    idx.find_files(q, 20).into_iter().map(|m| m.rel_path).collect()
}

fn assert_filename_only(idx: &ProjectIndex, path: &str) {
    assert!(files(idx, path).iter().any(|found| found == path), "{path} must be findable");
    let data = idx.shared.data.read();
    let slot = data.hot.rows.iter().position(|row| row.live && row.rel(data.hot.text()) == path).unwrap();
    let entry = data.files[slot].as_ref().unwrap();
    assert!(data.ignored_of(slot as u32), "{path} must remain classified as ignored");
    assert_eq!(entry.hash, [0; 32], "{path} must not be content-hashed");
    assert_eq!(data.hot.rows[slot].sym_len, 0, "{path} must not have symbols");
}

/// Hash, mtime, size and symbol count of the indexed file at `rel`.
fn file_entry(idx: &ProjectIndex, rel: &str) -> ([u8; 32], u64, u64, u32) {
    let data = idx.shared.data.read();
    let slot = data.hot.rows.iter().position(|row| row.live && row.rel(data.hot.text()) == rel).unwrap();
    let entry = data.files[slot].as_ref().unwrap();
    (entry.hash, entry.mtime, entry.size, data.hot.rows[slot].sym_len)
}

#[test]
fn exact_file_names_keep_all_source_candidates() {
    let f = Fixture::new(&[
        ("src/OtherOrders.kt", "package other"),
        ("src/Orders.kt.bak", "backup"),
        ("target/Orders.kt", "excluded"),
        ("src/orders.kt", "different case"),
    ]);
    for i in 0..65 {
        f.write(&format!("module{i}/Orders.kt"), &format!("package module{i}"));
    }
    let source = f.write("service/src/Orders.kt", "package com.example.orders");
    let idx = f.open();
    let candidates = idx.files_named("Orders.kt");
    assert_eq!(candidates.len(), 66);
    assert!(candidates.contains(&source));
    assert!(candidates.iter().all(|path| path.file_name().unwrap() == "Orders.kt"));
    assert_eq!(candidates, idx.files_named("Orders.kt"));
    assert!(idx.files_named("Missing.kt").is_empty());
    assert!(idx.source_candidates("Orders.kt", 65).is_none());
    assert_eq!(idx.source_candidates("Orders.kt", 66).unwrap().len(), 66);
    assert_eq!(idx.source_candidates("Missing.kt", 0), Some(Vec::new()));
}

fn symbols(idx: &ProjectIndex, q: &str, filter: SymbolFilter) -> Vec<String> {
    idx.find_symbols(q, filter, 20).into_iter().map(|m| m.name).collect()
}

fn sample() -> Fixture {
    Fixture::new(&[
        ("src/main.rs", "fn main() {}\nstruct Config { port: u16 }\nimpl Config { fn load() -> Self { todo!() } }\n"),
        ("src/order/OrderController.java", "class OrderController {\n  void save() {}\n  void cancel() {}\n}\n"),
        ("src/order/Order.java", "class Order { int id; }\n"),
        ("src/other/OtherCollection.ts", "export class OtherCollection {\n  add(x: number) {}\n}\n"),
        ("src/ui/Button.tsx", "export function Button() { return <button/>; }\n"),
        ("web/app.py", "class App:\n    def run(self):\n        pass\n\ndef main():\n    pass\n"),
        ("docs/maintenance.md", "# Maintenance\n"),
        ("node_modules/lib/index.js", "function hidden() {}\n"),
        ("target/debug/gen.rs", "fn generated() {}\n"),
        ("data.json", "{\"a\": 1}\n"),
    ])
}

#[test]
fn paused_scan_resumes_or_closes_and_ignores_stale_requests() {
    for close in [false, true] {
        let fx = Fixture::new(&[("main.rs", "fn main() {}")]);
        let (started, scan) = std::sync::mpsc::sync_channel(1);
        let (release, gate) = std::sync::mpsc::sync_channel(1);
        let gate = Mutex::new(Some(gate));
        let sink: SharedSink = Arc::new(move |event| {
            if let IdeEvent::IndexState { scan: Some(scan), .. } = event {
                let first = gate.lock().take();
                if let Some(gate) = first {
                    started.send(scan.id).unwrap();
                    gate.recv_timeout(WAIT).unwrap();
                }
            }
        });
        let index = ProjectIndex::open(
            &fx.root,
            &fx.cache,
            Vec::new(),
            Vec::new(),
            Arc::new(LanguageRegistry::load(None).unwrap()),
            Arc::new(Syntax::new()),
            sink,
        )
        .unwrap();
        let id = scan.recv_timeout(WAIT).unwrap();
        index.set_scan_paused(id, true);
        release.send(()).unwrap();
        index.set_scan_paused(ide_core::TaskId::next(), false);
        assert!(index.status().scan.unwrap().paused);
        assert!(!index.wait_idle(Duration::from_millis(50)));
        assert_eq!(index.settled_revision(), None, "paused startup cannot settle");
        assert_eq!(index.status().files, 0);
        if close {
            let shared = index.shared.clone();
            drop(index);
            assert_eq!(shared.settled_revision(), None, "cancelled startup cannot settle");
        } else {
            let changed = fx.write("later.rs", "fn later() {}");
            index.update(&[changed], &[]);
            index.set_scan_paused(id, false);
            assert!(index.wait_idle(WAIT));
            assert_eq!(index.status().files, 2);
            assert!(index.status().scan.is_none());
            assert!(wait_settled(&index) > 0);
        }
    }
}

// wait_idle() and settled_revision() take separate queue locks. The deferred
// snapshot/reconcile worker may start between them (tests use a 50 ms snapshot
// delay). Wait for the observable settled state, not a particular idle instant.
fn wait_settled(index: &ProjectIndex) -> u64 {
    let deadline = std::time::Instant::now() + WAIT;
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        assert!(!remaining.is_zero(), "index did not report a settled revision");
        assert!(index.wait_idle(remaining), "indexing did not finish");
        if let Some(revision) = index.settled_revision() {
            return revision;
        }
        std::thread::yield_now();
    }
}

#[test]
fn settled_revision_tracks_successful_scans_but_not_ordinary_updates() {
    let fx = Fixture::new(&[("first.rs", "fn first() {}")]);
    let index = fx.open();
    let startup = wait_settled(&index);
    assert_eq!(files(&index, "first.rs"), ["first.rs"]);
    let edited = fx.write("second.rs", "fn second() {}");
    index.update(&[edited], &[]);
    assert!(index.wait_idle(WAIT));
    assert_eq!(wait_settled(&index), startup, "ordinary edits are not scans");

    // A foreground full rescan, then an actual bulk filesystem reindex.
    let late = fx.write("late.rs", "fn late() {}");
    index.shared.enqueue(Job::Rescan);
    assert!(index.wait_idle(WAIT));
    let rescanned = wait_settled(&index);
    assert!(rescanned > startup);
    assert_eq!(index.files_named("late.rs"), [late]);
    let bulk: Vec<_> = (0..250).map(|i| fx.write(&format!("many/{i}.rs"), "fn bulk() {}")).collect();
    index.update(&bulk, &[]);
    assert!(index.wait_idle(WAIT));
    let updated = wait_settled(&index);
    assert!(updated > rescanned);
    assert_eq!(index.files_named("249.rs"), [bulk[249].clone()]);
    // Remove the directory from the project atomically, so the deferred
    // reconciliation cannot observe a partially deleted filesystem batch.
    std::fs::rename(fx.root.join("many"), fx._dir.path().join("removed-many")).unwrap();
    index.update(&[], &[fx.root.join("many")]);
    assert!(index.wait_idle(WAIT));
    let removed = wait_settled(&index);
    assert!(removed > updated);
    assert!(index.files_named("249.rs").is_empty());
    drop(index);

    // New project incarnation, including fast/warm startup, has its own revision.
    let reopened = fx.open();
    assert!(wait_settled(&reopened) > removed);
}

#[test]
fn warm_snapshot_reports_its_own_settle_without_a_scan_task() {
    let f = Fixture::new(&[("warm.rs", "fn ready() {}")]);
    let first = f.open();
    let cold = wait_settled(&first);
    assert!(first.shared.store.as_ref().unwrap().snapshot_exists());
    drop(first);
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let warm = f.open_with(Arc::new(move |event| captured.lock().push(event)));
    assert!(wait_settled(&warm) > cold);
    assert_eq!(files(&warm, "warm.rs"), ["warm.rs"]);
    assert!(
        !events
            .lock()
            .iter()
            .any(|event| matches!(event, IdeEvent::Task { title, done: false, .. } if title == "Indexing")),
        "warm snapshot must not launch a full scan"
    );
}

#[test]
fn warm_snapshot_settles_after_relisting_a_changed_folder() {
    let f = Fixture::new(&[("src/existing.rs", "fn existing() {}"), ("kept/kept.rs", "fn kept() {}")]);
    let first = f.open();
    let cold = wait_settled(&first);
    assert!(first.shared.store.as_ref().unwrap().snapshot_exists());
    drop(first);
    // Leave a distinct folder mtime after closing the cached index.
    std::thread::sleep(Duration::from_millis(20));
    let added = f.write("src/added.rs", "fn added_symbol() {}");
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let warm = f.open_with(Arc::new(move |event| captured.lock().push(event)));
    let settled = wait_settled(&warm);
    assert!(settled > cold);
    assert_eq!(warm.files_named("added.rs"), [added]);
    assert_eq!(symbols(&warm, "added_symbol", SymbolFilter::All), ["added_symbol"]);
    let events = events.lock();
    assert!(
        !events.iter().any(|event| matches!(event, IdeEvent::Task { title, done: false, .. } if title == "Indexing")),
        "the stale folder must be relisted from the warm snapshot, not via a full walk"
    );
    assert_eq!(
        events.iter().find_map(|event| match event {
            IdeEvent::IndexState { indexing: false, files, .. } => Some(*files),
            _ => None,
        }),
        Some(3),
        "the first non-indexing state must already include the relisted file"
    );
    drop(events);
    assert_eq!(wait_settled(&warm), settled, "relisting publishes one startup revision");
}

#[test]
fn indexes_files_and_symbols_honouring_excludes() {
    let fx = sample();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let idx = fx.open_with(sink);
    let st = idx.status();
    assert!(!st.indexing);
    assert_eq!(st.files, 8, "node_modules and target are excluded");
    assert!(st.symbols >= 12, "{st:?}");
    assert!(files(&idx, "index.js").is_empty());
    assert!(symbols(&idx, "generated", SymbolFilter::All).is_empty());

    let states: Vec<bool> = events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::IndexState { indexing, .. } => Some(*indexing),
            _ => None,
        })
        .collect();
    assert_eq!(states.first(), Some(&true));
    assert_eq!(states.last(), Some(&false));
    assert!(events.lock().iter().any(|e| matches!(e, IdeEvent::Task { done: true, .. })));

    let m = &idx.find_symbols("load", SymbolFilter::All, 5)[0];
    assert_eq!((m.name.as_str(), m.container.as_deref(), m.kind), ("load", Some("Config"), SymbolKind::Method));
    assert_eq!(m.rel_path, "src/main.rs");
    assert_eq!(m.range.start.line, 2);
    assert_eq!(m.path, fx.root.join("src/main.rs"));
}

#[test]
fn counts_file_extensions_most_common_first() {
    let fx = Fixture::new(&[
        ("src/a.rs", "fn a() {}\n"),
        ("src/b.RS", "fn b() {}\n"),
        ("src/lib.rs", "fn c() {}\n"),
        ("Cargo.toml", "[package]\n"),
        ("README.md", "# r\n"),
        ("docs/guide.md", "# g\n"),
        (".gitignore", "target\n"),
        ("Makefile", "all:\n"),
        ("target/debug/gen.rs", "fn generated() {}\n"),
    ]);
    let idx = fx.open();
    let counts: Vec<(String, u32)> = idx.file_extensions().into_iter().map(|c| (c.extension, c.files)).collect();
    assert_eq!(
        counts,
        [("rs".into(), 3), ("md".into(), 2), ("toml".into(), 1)],
        "case-folded, excluded folders and extension-less files left out"
    );
}

#[test]
fn file_extensions_cover_nested_folders_and_take_the_last_one() {
    let fx = Fixture::new(&[("src/drivers/display.pio", ""), ("blink.pio.txt", ""), ("target/generated.uf2", "")]);
    let found: Vec<String> = fx.open().file_extensions().into_iter().map(|c| c.extension).collect();
    assert_eq!(found, ["pio", "txt"]);
}

#[test]
fn file_ranking_is_idea_like() {
    let fx = sample();
    let idx = fx.open();
    // File-name matches beat directory matches.
    assert_eq!(files(&idx, "main")[..2], ["src/main.rs".to_owned(), "docs/maintenance.md".to_owned()]);
    assert_eq!(files(&idx, "order")[0], "src/order/Order.java");
    // Path segments.
    assert_eq!(files(&idx, "ui/btn")[0], "src/ui/Button.tsx");
    assert_eq!(files(&idx, "src/order/")[..2].len(), 2);
    assert!(files(&idx, "web/main").is_empty());
    // CamelHump.
    let oco = files(&idx, "OCo");
    assert!(oco[..2].contains(&"src/order/OrderController.java".to_owned()), "{oco:?}");
    assert!(oco[..2].contains(&"src/other/OtherCollection.ts".to_owned()), "{oco:?}");
    assert_eq!(files(&idx, "OrCo")[0], "src/order/OrderController.java");
    assert_eq!(files(&idx, "ordcon")[0], "src/order/OrderController.java");
    // `file:line` suffixes are ignored.
    assert_eq!(files(&idx, "Button.tsx:12")[0], "src/ui/Button.tsx");

    let m = &idx.find_files("main", 1)[0];
    assert_eq!(m.indices, vec![4, 5, 6, 7]);
    let m = &idx.find_files("ui/btn", 1)[0];
    let units: Vec<u16> = m.rel_path.encode_utf16().collect();
    let shown = String::from_utf16_lossy(&m.indices.iter().map(|&i| units[i as usize]).collect::<Vec<_>>());
    assert_eq!(shown.to_lowercase(), "uibtn");
}

#[test]
fn a_pasted_absolute_path_finds_the_indexed_file() {
    let fx = sample();
    let idx = fx.open();
    let abs = fx.root.join("src/ui/Button.tsx");
    let abs = abs.to_string_lossy().into_owned();
    assert_eq!(files(&idx, &abs)[0], "src/ui/Button.tsx");
    // A trailing `:line:col`, and a path outside the project that names no file.
    assert_eq!(files(&idx, &format!("{abs}:12:4"))[0], "src/ui/Button.tsx");
    let outside = fx.root.parent().unwrap().join("elsewhere/Button.tsx");
    assert!(files(&idx, &outside.to_string_lossy()).is_empty());
}

#[test]
fn find_dirs_ranks_folder_names() {
    let f = sample();
    let idx = f.open();
    let dirs = |q: &str| idx.find_dirs(q, 20).into_iter().map(|m| m.rel_path).collect::<Vec<_>>();
    assert_eq!(dirs("order"), ["src/order/"]);
    assert_eq!(dirs("src")[0], "src/");
    assert!(dirs("src").contains(&"src/ui/".to_owned()), "{:?}", dirs("src"));
    assert_eq!(dirs("src/ui/"), ["src/ui/"]);
    assert!(dirs("").is_empty());
    assert!(dirs("main").is_empty());

    let m = &idx.find_dirs("ui", 1)[0];
    assert_eq!(m.path.0, f.root.join("src/ui"));
    assert_eq!(m.indices, vec![4, 5]);
}

#[test]
fn shorter_paths_win_ties_and_recent_files_boost() {
    let fx = Fixture::new(&[("a/b/c/util.rs", ""), ("x/util.rs", ""), ("y/util.rs", "")]);
    let idx = fx.open();
    assert_eq!(files(&idx, "util"), vec!["x/util.rs", "y/util.rs", "a/b/c/util.rs"]);
    idx.mark_recent(&fx.root.join("a/b/c/util.rs"));
    assert_eq!(files(&idx, "util")[0], "a/b/c/util.rs");
    // Empty query lists recent files.
    assert_eq!(files(&idx, ""), vec!["a/b/c/util.rs"]);
}

#[test]
fn c_function_symbols_carry_whether_they_are_definitions() {
    let f = Fixture::new(&[
        ("src/proto.h", "int add(int a, int b);\nint add(int a, int b) { return a + b; }\n"),
        ("src/inline.h", "static inline int min(int a, int b) { return a < b ? a : b; }\n"),
    ]);
    let idx = f.open();
    let add: Vec<bool> = idx.symbols_named("add", None, 10).into_iter().map(|s| s.definition).collect();
    assert_eq!(add, [false, true], "a prototype is not a definition");
    assert!(idx.symbols_named("min", None, 10).iter().all(|s| s.definition), "static inline is a definition");
}

#[test]
fn symbol_ranking_is_idea_like() {
    let fx = sample();
    let idx = fx.open();
    assert_eq!(symbols(&idx, "OrCo", SymbolFilter::Types)[0], "OrderController");
    assert_eq!(symbols(&idx, "OtCo", SymbolFilter::Types)[0], "OtherCollection");
    assert_eq!(symbols(&idx, "ordcon", SymbolFilter::All)[0], "OrderController");
    assert_eq!(
        symbols(&idx, "OC", SymbolFilter::Types)[..2],
        ["OrderController".to_owned(), "OtherCollection".to_owned()]
    );
    // Exact beats prefix.
    assert_eq!(symbols(&idx, "order", SymbolFilter::Types)[0], "Order");
    // Types filter.
    let types = symbols(&idx, "a", SymbolFilter::Types);
    assert!(types.contains(&"App".to_owned()));
    assert!(!types.contains(&"add".to_owned()));
    // Container-qualified queries.
    let m = idx.find_symbols("OrderController.save", SymbolFilter::All, 5);
    assert_eq!(m.len(), 1);
    assert_eq!(m[0].container.as_deref(), Some("OrderController"));
    let m = idx.find_symbols("App.run", SymbolFilter::All, 5);
    assert_eq!(m[0].name, "run");
    // A route or a namespace names the method the way its framework does.
    for query in ["order/orderController/save", r"\app\order\OrderController::save", "order.OrderController/save"] {
        let m = idx.find_symbols(query, SymbolFilter::All, 5);
        assert_eq!(m.len(), 1, "{query}");
        assert_eq!((m[0].name.as_str(), m[0].container.as_deref()), ("save", Some("OrderController")), "{query}");
    }
    // Indices into the name.
    let m = &idx.find_symbols("OCo", SymbolFilter::Types, 1)[0];
    assert_eq!(m.indices, vec![0, 5, 6]);
    // UTF-16 units, as the UI slices the name: the astral char takes two.
    let f = Fixture::new(&[("src/app.js", "function 𠮷Order() {}\n")]);
    let m = &f.open().find_symbols("Order", SymbolFilter::All, 1)[0];
    assert_eq!((m.name.as_str(), &m.indices[..]), ("𠮷Order", &[2, 3, 4, 5, 6][..]));
    assert!(idx.find_symbols("", SymbolFilter::All, 5).is_empty());
}

#[test]
fn camel_hump_abbreviations_rank_their_word_starts_first() {
    // IDEA's matcher: each query letter group starts a word of the name, in order.
    let fx = Fixture::new(&[
        ("boot/SpringBootApplication.java", "public @interface SpringBootApplication {}\n"),
        ("batch/SampleBatchApplication.java", "public class SampleBatchApplication {}\n"),
        ("web/WebEndpointResponse.java", "class WebEndpointResponse { static final int STATUS_BAD_REQUEST = 400; }\n"),
        ("bind/Beans.java", "class Foo { void setBar(int v) {} void setBaz(int v) {} void setBanner(String b) {} }\n"),
        ("bind/SettableBase.java", "class SettableBase {}\n"),
        ("docs/sbom.adoc", ""),
        ("bin/spring.bat", ""),
        (
            "auto/AutoConfigurationImportSelector.java",
            "class AutoConfigurationImportSelector { Object getAutoConfigurationEntry() { return null; } }\n",
        ),
        (
            "docker/DockerRegistryConfigAuthentication.java",
            "class DockerRegistryConfigAuthentication { Object getAuthConfigEntry() { return null; } Object getAsyncExecutor() { return null; } Object getAllSources() { return null; } }\n",
        ),
        (
            "jdbc/JdbcTemplate.java",
            "class JdbcTemplate { int queryForInt() { return 0; } Object queryForObject() { return null; } }\n",
        ),
    ]);
    let idx = fx.open();
    let mut sba = symbols(&idx, "SBA", SymbolFilter::Types);
    sba.truncate(2);
    sba.sort();
    assert_eq!(sba, ["SampleBatchApplication", "SpringBootApplication"]);
    let sba = symbols(&idx, "SBA", SymbolFilter::All);
    assert!(sba[..2].contains(&"SpringBootApplication".to_owned()), "{sba:?}");
    // `getAuthConfigEntry` abbreviates to `gACE` too.
    let mut ace = symbols(&idx, "gACE", SymbolFilter::All);
    ace.truncate(2);
    ace.sort();
    assert_eq!(ace, ["getAuthConfigEntry", "getAutoConfigurationEntry"]);
    assert_eq!(symbols(&idx, "qFO", SymbolFilter::All)[0], "queryForObject");
    // Highlighted where the abbreviation matched: `O` of `Object`, not `o` of `For`.
    let qfo = idx.find_symbols("qFO", SymbolFilter::All, 5);
    assert_eq!(qfo[0].indices, [0, 5, 8]);
    let sba = files(&idx, "SBA");
    assert!(sba[..2].contains(&"boot/SpringBootApplication.java".to_owned()), "{sba:?}");
    // A typed prefix still ranks above an abbreviation of the same letters.
    let set = symbols(&idx, "setBa", SymbolFilter::All);
    let base = set.iter().position(|s| s == "SettableBase").unwrap();
    assert!(set[..base].contains(&"setBanner".to_owned()), "{set:?}");
}

#[test]
fn recent_files_skip_deleted_files_but_keep_virtual_documents() {
    let fx = sample();
    let idx = fx.open();
    let app = fx.root.join("web/app.py");
    let virt = PathBuf::from("jdt://contents/rt.jar/java.lang/String.class");
    idx.mark_recent(&app);
    idx.mark_recent(&virt);
    assert_eq!(idx.recent_files(), vec![virt.clone(), app.clone()]);
    std::fs::remove_file(&app).unwrap();
    assert_eq!(idx.recent_files(), vec![virt]);
}

#[test]
fn recent_files_keep_files_outside_the_project() {
    let fx = sample();
    let scratches = tempfile::tempdir().unwrap();
    let scratch = ide_core::canonicalize(scratches.path()).unwrap().join("generated-requests.http");
    std::fs::write(&scratch, "GET http://localhost\n").unwrap();
    let app = fx.root.join("web/app.py");
    {
        let idx = fx.open();
        idx.mark_recent(&app);
        idx.mark_recent(&scratch);
        assert_eq!(idx.recent_files(), vec![scratch.clone(), app.clone()]);
        assert!(idx.wait_idle(WAIT));
    }
    let idx = fx.open();
    assert_eq!(idx.recent_files(), vec![scratch.clone(), app.clone()], "persisted by absolute path");
    idx.remove_recent(&scratch);
    assert_eq!(idx.recent_files(), vec![app]);
}

/// Writes `text` with a set modification time, so two files can match in size and time.
pub(crate) fn write_at(path: &Path, text: &str, modified: std::time::SystemTime) {
    std::fs::write(path, text).unwrap();
    std::fs::File::options().write(true).open(path).unwrap().set_modified(modified).unwrap();
}

/// The names of the symbols indexed for `path`.
pub(crate) fn symbol_names(data: &crate::data::IndexData, path: &Path) -> Vec<String> {
    data.slot(path).map_or_else(Vec::new, |slot| data.symbols_of(slot).map(|s| s.name.to_owned()).collect())
}

/// A file whose name is not UTF-8 and one really named with U+FFFD, which both are shown as,
/// of equal size and time. Only the first line can tell the language of an unreadable name.
#[cfg(target_os = "linux")]
fn unreadable_twins() -> (Fixture, PathBuf, PathBuf) {
    use std::os::unix::ffi::OsStrExt;
    let fx = Fixture::new(&[]);
    let unreadable = fx.root.join(OsStr::from_bytes(b"bad-\xff.py"));
    let readable = fx.root.join("bad-\u{fffd}.py");
    let time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    write_at(&unreadable, "#!/usr/bin/env python3\ndef lossy(): pass\n", time);
    write_at(&readable, "#!/usr/bin/env python3\ndef plain(): pass\n", time);
    (fx, unreadable, readable)
}

#[cfg(target_os = "linux")]
#[test]
fn unreadable_twins_keep_their_own_symbols_across_starts() {
    let (fx, unreadable, readable) = unreadable_twins();
    for start in ["first", "second", "database only"] {
        if start == "database only" {
            std::fs::remove_file(fx.cache.join("index.snapshot")).unwrap();
        }
        let idx = fx.open();
        let data = idx.shared.data.read();
        assert_eq!(symbol_names(&data, &unreadable), ["lossy"], "{start} start");
        assert_eq!(symbol_names(&data, &readable), ["plain"], "{start} start");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn deleting_an_unreadable_twin_keeps_the_other_files_record() {
    let (fx, unreadable, _) = unreadable_twins();
    let idx = fx.open();
    std::fs::remove_file(&unreadable).unwrap();
    idx.update(&[], &[unreadable]);
    assert!(idx.wait_idle(WAIT));
    let records = idx.shared.store.as_ref().unwrap().load().unwrap();
    let kept: Vec<_> = records.iter().map(|(key, rec)| (key.as_str(), rec.symbols[0].name.as_str())).collect();
    assert_eq!(kept, [("bad-\u{fffd}.py", "plain")]);
}

#[cfg(target_os = "linux")]
#[test]
fn recent_files_never_show_an_unreadable_file_as_its_twin() {
    let (fx, unreadable, _) = unreadable_twins();
    let idx = fx.open();
    idx.mark_recent(&unreadable);
    assert!(idx.wait_idle(WAIT));
    drop(idx);
    assert!(fx.open().recent_files().is_empty());
}

#[test]
fn persistence_skips_unchanged_files_on_reopen() {
    let fx = sample();
    {
        let idx = fx.open();
        assert_eq!(idx.shared.parsed.load(Ordering::SeqCst), 8);
        idx.mark_recent(&fx.root.join("web/app.py"));
        assert!(idx.wait_idle(WAIT));
    }
    {
        let idx = fx.open();
        assert_eq!(idx.shared.parsed.load(Ordering::SeqCst), 0, "nothing changed");
        assert_eq!(idx.status().files, 8);
        assert_eq!(symbols(&idx, "OrderController", SymbolFilter::Types)[0], "OrderController");
        assert_eq!(idx.recent_files(), vec![fx.root.join("web/app.py")]);
        idx.remove_recent(&fx.root.join("web/app.py"));
        assert!(idx.recent_files().is_empty());
        assert!(idx.wait_idle(WAIT));
    }
    assert!(fx.open().recent_files().is_empty(), "removal is persisted");
    std::thread::sleep(Duration::from_millis(20));
    fx.write("src/main.rs", "fn main() {}\nfn renamed_fn() {}\n");
    std::fs::remove_file(fx.root.join("docs/maintenance.md")).unwrap();
    {
        let idx = fx.open();
        assert_eq!(idx.shared.parsed.load(Ordering::SeqCst), 1, "only the changed file is re-parsed");
        assert_eq!(idx.status().files, 7);
        assert_eq!(symbols(&idx, "renamed_fn", SymbolFilter::All), vec!["renamed_fn"]);
        assert!(symbols(&idx, "Config", SymbolFilter::Types).is_empty());
    }
}

#[test]
fn incremental_updates() {
    let fx = sample();
    let idx = fx.open();
    let before = idx.status();

    // New file.
    let p = fx.write("src/new/Fresh.kt", "class FreshThing {\n  fun go() {}\n}\n");
    idx.update(std::slice::from_ref(&p), &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "FreshThing", SymbolFilter::Types), vec!["FreshThing"]);
    assert_eq!(idx.status().files, before.files + 1);

    // Modified file.
    std::thread::sleep(Duration::from_millis(20));
    fx.write("src/new/Fresh.kt", "class Renamed {\n}\n");
    idx.update(std::slice::from_ref(&p), &[]);
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "FreshThing", SymbolFilter::Types).is_empty());
    assert_eq!(symbols(&idx, "Renamed", SymbolFilter::Types), vec!["Renamed"]);

    // Removed file and removed directory.
    std::fs::remove_file(&p).unwrap();
    std::fs::remove_dir_all(fx.root.join("src/order")).unwrap();
    idx.update(&[], &[p, fx.root.join("src/order")]);
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "Fresh").is_empty());
    assert!(symbols(&idx, "OrderController", SymbolFilter::All).is_empty());
    assert_eq!(idx.status().files, before.files - 2);

    // New directory (reported as a directory), excluded and outside paths are ignored.
    fx.write("lib/a/one.go", "package a\nfunc One() {}\n");
    fx.write("lib/a/two.go", "package a\nfunc Two() {}\n");
    let ignored = fx.write("node_modules/x/y.js", "function nope() {}\n");
    idx.update(&[fx.root.join("lib"), ignored, PathBuf::from("/definitely/not/here.rs")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "One", SymbolFilter::All), vec!["One"]);
    assert_eq!(symbols(&idx, "Two", SymbolFilter::All), vec!["Two"]);
    assert!(symbols(&idx, "nope", SymbolFilter::All).is_empty());
}

#[test]
fn binary_and_huge_files_are_listed_without_symbols() {
    let fx = Fixture::new(&[("img/logo.rs", "")]);
    std::fs::write(fx.root.join("img/logo.rs"), b"fn a() {}\0\x01\x02").unwrap();
    let huge = "fn x() {}\n".repeat((MAX_SYMBOL_FILE as usize / 10) + 10);
    fx.write("big/huge.rs", &huge);
    let idx = fx.open();
    assert_eq!(files(&idx, "logo"), vec!["img/logo.rs"]);
    assert_eq!(files(&idx, "huge"), vec!["big/huge.rs"]);
    assert_eq!(idx.status().symbols, 0);
}

#[test]
fn binary_files_are_classified_from_their_head_and_text_is_read_past_it() {
    let fx = Fixture::new(&[("img/logo.rs", "")]);
    let mut binary = b"fn head() {}\0".to_vec();
    binary.extend(std::iter::repeat_n(b'x', 64 * 1024));
    std::fs::write(fx.root.join("img/logo.rs"), &binary).unwrap();
    let long = format!("{}fn past_the_sniff() {{}}\n", "// pad\n".repeat(2000));
    assert!(long.len() > 8192);
    fx.write("src/long.rs", &long);
    let idx = fx.open();
    assert_eq!(symbols(&idx, "past_the_sniff", SymbolFilter::All), vec!["past_the_sniff"]);
    assert!(symbols(&idx, "head", SymbolFilter::All).is_empty());
    let data = idx.shared.data.read();
    let slot = data.hot.rows.iter().position(|row| row.live && row.rel(data.hot.text()) == "img/logo.rs").unwrap();
    let logo = data.files[slot].as_ref().unwrap();
    assert_eq!(logo.hash, [0; 32], "a binary file is not read whole to be hashed");
}

#[test]
fn unsupported_files_are_listed_without_hash_or_symbols_and_survive_a_restart() {
    let fx = Fixture::new(&[
        ("src/app.py", "def greet():\n    pass\n"),
        ("data.json", "{\"answer\": 42}\n"),
        ("notes.txt", "plain notes\n"),
    ]);
    let check = |idx: &ProjectIndex| {
        assert_eq!(symbols(idx, "greet", SymbolFilter::All), ["greet"]);
        assert_eq!(files(idx, "data.json"), ["data.json"]);
        assert_eq!(files(idx, "notes.txt"), ["notes.txt"]);
        for rel in ["data.json", "notes.txt"] {
            let (hash, _, _, syms) = file_entry(idx, rel);
            assert_eq!(hash, [0; 32], "{rel} must not be content-hashed");
            assert_eq!(syms, 0, "{rel} must not have symbols");
        }
        let (hash, _, _, syms) = file_entry(idx, "src/app.py");
        assert_ne!(hash, [0; 32], "a supported file is content-hashed");
        assert!(syms > 0);
    };
    let idx = fx.open();
    check(&idx);
    drop(idx);
    let (idx, walked) = reopen(&fx);
    assert!(!walked, "the unsupported files were not in the snapshot");
    check(&idx);
}

#[test]
fn a_shebang_only_script_is_indexed_from_its_head() {
    let fx = Fixture::new(&[("scripts/run", "#!/usr/bin/env python3\ndef scripted():\n    pass\n")]);
    let idx = fx.open();
    assert_eq!(symbols(&idx, "scripted", SymbolFilter::All), ["scripted"]);
    let (hash, _, _, syms) = file_entry(&idx, "scripts/run");
    assert_ne!(hash, [0; 32]);
    assert!(syms > 0);
}

#[test]
fn a_multibyte_character_cut_by_the_head_sniff_keeps_shebang_detection() {
    let line = format!("#!/usr/bin/env python3 {}\n", "é".repeat(5000));
    let script = format!("{line}def after_long_line():\n    pass\n");
    assert!(script.len() > 8192);
    let fx = Fixture::new(&[("scripts/long", &script)]);
    let idx = fx.open();
    assert_eq!(symbols(&idx, "after_long_line", SymbolFilter::All), ["after_long_line"]);
}

#[test]
fn unsupported_files_store_updated_metadata_on_touch_and_watcher_edits() {
    let fx = Fixture::new(&[("notes.txt", "one\n")]);
    let idx = fx.open();
    let notes = fx.root.join("notes.txt");
    let stored_mtime = |path: &Path| crate::filter::mtime_of(&std::fs::metadata(path).unwrap());
    let first = file_entry(&idx, "notes.txt");
    assert_eq!(first.1, stored_mtime(&notes));
    assert_eq!((first.0, first.2, first.3), ([0; 32], 4, 0));

    // Touched without new content: a stale record must get its new mtime, not stay stale forever.
    let base = std::time::SystemTime::now() + Duration::from_secs(1_000);
    write_at(&notes, "one\n", base);
    idx.update(std::slice::from_ref(&notes), &[]);
    assert!(idx.wait_idle(WAIT));
    let touched = file_entry(&idx, "notes.txt");
    assert_eq!(touched.1, stored_mtime(&notes));
    assert_ne!(touched.1, first.1);
    assert_eq!((touched.0, touched.2, touched.3), ([0; 32], 4, 0));

    // Edited via a watcher event: both mtime and size are stored.
    write_at(&notes, "one changed\n", base + Duration::from_secs(10));
    idx.update(std::slice::from_ref(&notes), &[]);
    assert!(idx.wait_idle(WAIT));
    let edited = file_entry(&idx, "notes.txt");
    assert_eq!(edited.1, stored_mtime(&notes));
    assert_eq!((edited.0, edited.2, edited.3), ([0; 32], 12, 0));
}

#[test]
fn go_to_file_finds_ignored_files_but_not_their_symbols() {
    let fx = Fixture::new(&[
        (".gitignore", ".env\n*.local.ts\ndist/\n"),
        (".env", "SECRET=1\n"),
        ("src/app.ts", "export function app() {}\n"),
        ("src/config.local.ts", "export function localOnly() {}\n"),
        ("dist/bundle.js", "function bundled() {}\n"),
    ]);
    let idx = fx.open();
    assert_eq!(files(&idx, ".env"), vec![".env"], "the reported case: a git-ignored root file");
    assert_eq!(files(&idx, "config.local"), vec!["src/config.local.ts"]);
    assert_eq!(files(&idx, "bundle"), ["dist/bundle.js"]);
    assert!(symbols(&idx, "localOnly", SymbolFilter::All).is_empty(), "ignored files are listed by name only");
    assert_eq!(symbols(&idx, "app", SymbolFilter::All), vec!["app"]);

    // Watcher updates keep the distinction.
    let fresh = fx.write("src/fresh.local.ts", "export function freshLocal() {}\n");
    let bundled = fx.write("dist/more.js", "function more() {}\n");
    idx.update(&[fresh, bundled], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(files(&idx, "fresh.local"), vec!["src/fresh.local.ts"]);
    assert!(symbols(&idx, "freshLocal", SymbolFilter::All).is_empty());
    assert_eq!(files(&idx, "more.js"), ["dist/more.js"]);
    assert!(symbols(&idx, "more", SymbolFilter::All).is_empty());

    // Nested ignore files apply to watcher updates as they do to the scan.
    fx.write("pkg/.gitignore", "gen.ts\n");
    let generated = fx.write("pkg/gen.ts", "export function generatedThing() {}\n");
    let kept = fx.write("pkg/kept.ts", "export function keptThing() {}\n");
    idx.update(&[generated, kept], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(files(&idx, "pkg/gen"), vec!["pkg/gen.ts"]);
    assert!(symbols(&idx, "generatedThing", SymbolFilter::All).is_empty());
    assert_eq!(symbols(&idx, "keptThing", SymbolFilter::All), vec!["keptThing"]);
    drop(idx);

    // No longer ignored: the next scan parses it although its mtime is unchanged.
    std::fs::write(fx.root.join(".gitignore"), ".env\ndist/\n").unwrap();
    let idx = fx.open();
    assert_eq!(symbols(&idx, "localOnly", SymbolFilter::All), vec!["localOnly"]);
    assert_eq!(files(&idx, ".env"), vec![".env"]);
    drop(idx);

    // Ignored again: its symbols are dropped.
    std::fs::write(fx.root.join(".gitignore"), "*.local.ts\n").unwrap();
    let idx = fx.open();
    assert!(symbols(&idx, "localOnly", SymbolFilter::All).is_empty());
    assert_eq!(files(&idx, "bundle"), vec!["dist/bundle.js"]);
}

#[test]
fn go_to_file_finds_files_in_ignored_folders() {
    let fx = Fixture::new(&[
        (".git/info/exclude", "/notes/\n"),
        (".gitignore", "/local/\n"),
        (".ignore", "/scratch/\n"),
        ("pkg/.gitignore", "private/\n"),
        ("notes/todo.ts", "export class IgnoredNote {}\n"),
        ("notes/deep/other.ts", "export class IgnoredOther {}\n"),
        ("local/config.ts", "export class IgnoredConfig {}\n"),
        ("scratch/draft.ts", "export class IgnoredDraft {}\n"),
        ("pkg/private/data.ts", "export class IgnoredData {}\n"),
        ("pkg/public.ts", "export class PublicThing {}\n"),
        ("node_modules/dep.ts", "export class Dependency {}\n"),
        ("target/gen.ts", "export class Generated {}\n"),
    ]);
    std::fs::create_dir(fx.root.join("notes/empty")).unwrap();
    let idx = fx.open();
    for path in ["notes/todo.ts", "notes/deep/other.ts", "local/config.ts", "scratch/draft.ts", "pkg/private/data.ts"] {
        assert_filename_only(&idx, path);
    }
    assert!(symbols(&idx, "Ignored", SymbolFilter::All).is_empty());
    assert_eq!(symbols(&idx, "PublicThing", SymbolFilter::Types), ["PublicThing"]);
    assert!(files(&idx, "node_modules/dep.ts").is_empty());
    assert!(files(&idx, "target/gen.ts").is_empty());

    let fresh = fx.write("pkg/private/new.ts", "export class IgnoredFresh {}\n");
    fx.write("notes/new/deep.ts", "export class IgnoredDeep {}\n");
    let dependency = fx.write("node_modules/new.ts", "export class DependencyFresh {}\n");
    idx.update(&[fresh.clone(), fx.root.join("notes/new"), dependency], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_filename_only(&idx, "pkg/private/new.ts");
    assert_filename_only(&idx, "notes/new/deep.ts");
    assert!(files(&idx, "node_modules/new.ts").is_empty());
    assert!(symbols(&idx, "Ignored", SymbolFilter::All).is_empty());

    std::fs::remove_file(&fresh).unwrap();
    std::fs::remove_dir_all(fx.root.join("notes/deep")).unwrap();
    idx.update(&[], &[fresh, fx.root.join("notes/deep")]);
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "pkg/private/new.ts").is_empty());
    assert!(files(&idx, "notes/deep/other.ts").is_empty());
    drop(idx);

    // New files in populated and previously empty ignored directories invalidate the manifest.
    let idx = fx.open();
    assert_eq!(files(&idx, "notes/todo.ts"), ["notes/todo.ts"]);
    drop(idx);
    fx.write("notes/offline.ts", "export class IgnoredOffline {}\n");
    fx.write("notes/empty/offline.ts", "export class IgnoredEmptyOffline {}\n");
    let idx = fx.open();
    assert_filename_only(&idx, "notes/offline.ts");
    assert_filename_only(&idx, "notes/empty/offline.ts");
    assert!(symbols(&idx, "Ignored", SymbolFilter::All).is_empty());
}

#[test]
fn explicit_content_roots_keep_their_own_ignored_files_filename_only() {
    let fx = Fixture::new(&[("src/app.ts", "export class App {}\n")]);
    let shared = fx._dir.path().join("shared");
    std::fs::create_dir_all(shared.join("private")).unwrap();
    std::fs::create_dir_all(shared.join("node_modules")).unwrap();
    std::fs::write(shared.join(".ignore"), "private/\n").unwrap();
    std::fs::write(shared.join("private/local.ts"), "export class SharedIgnored {}\n").unwrap();
    std::fs::write(shared.join("public.ts"), "export class SharedPublic {}\n").unwrap();
    std::fs::write(shared.join("node_modules/dep.ts"), "export class SharedDependency {}\n").unwrap();
    let idx = fx.open();
    idx.set_scope(vec![shared.clone()], vec!["**/node_modules".into(), "**/target".into()]);
    assert!(idx.wait_idle(WAIT));
    assert_filename_only(&idx, "shared/private/local.ts");
    assert_eq!(symbols(&idx, "SharedPublic", SymbolFilter::Types), ["SharedPublic"]);
    assert!(symbols(&idx, "SharedIgnored", SymbolFilter::All).is_empty());
    assert!(files(&idx, "shared/node_modules/dep.ts").is_empty());

    std::fs::create_dir(shared.join("private/new")).unwrap();
    std::fs::write(shared.join("private/new/fresh.ts"), "export class SharedFresh {}\n").unwrap();
    idx.update(&[shared.join("private/new")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_filename_only(&idx, "shared/private/new/fresh.ts");
    assert!(symbols(&idx, "SharedFresh", SymbolFilter::All).is_empty());
    std::fs::remove_dir_all(shared.join("private/new")).unwrap();
    idx.update(&[], &[shared.join("private/new")]);
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "shared/private/new/fresh.ts").is_empty());
    assert_filename_only(&idx, "shared/private/local.ts");
}

#[test]
fn second_window_on_same_project_works_in_memory() {
    let fx = sample();
    let a = fx.open();
    let b = fx.open();
    assert_eq!(a.status().files, b.status().files);
    assert_eq!(symbols(&b, "Order", SymbolFilter::Types)[0], "Order");
}

/// Synthetic 100k-file project. Run with:
/// `cargo test --release -p ide-index bench_large_project -- --ignored --nocapture`
#[test]
#[ignore]
fn bench_large_project() {
    use std::time::Instant;
    let n: usize = std::env::var("OPENIDEA_BENCH_FILES").ok().and_then(|v| v.parse().ok()).unwrap_or(100_000);
    let fx = Fixture::new(&[]);
    let t = Instant::now();
    let words = ["order", "user", "invoice", "payment", "cart", "session", "report", "config", "event", "queue"];
    for i in 0..n {
        let w = words[i % words.len()];
        let w2 = words[(i / 10) % words.len()];
        let cap = |s: &str| format!("{}{}", s[..1].to_uppercase(), &s[1..]);
        let dir = format!("mod{}/{}/{}", i % 50, w2, i % 7);
        let (rel, text) = match i % 4 {
            0 => (
                format!("{dir}/{w}_{i}.rs"),
                format!(
                    "pub struct {C}{i} {{ id: u64 }}\nimpl {C}{i} {{\n    pub fn new() -> Self {{ Self {{ id: {i} }} }}\n    pub fn process_{w}(&self) {{}}\n}}\n",
                    C = cap(w)
                ),
            ),
            1 => (
                format!("{dir}/{C}{D}Service{i}.ts", C = cap(w), D = cap(w2)),
                format!(
                    "export class {C}{D}Service{i} {{\n  handle{C}(x: number) {{ return x; }}\n}}\n",
                    C = cap(w),
                    D = cap(w2)
                ),
            ),
            2 => (
                format!("{dir}/{w}_{i}.py"),
                format!("class {C}Model{i}:\n    def save(self):\n        pass\n", C = cap(w)),
            ),
            _ => (
                format!("{dir}/{C}Controller{i}.java", C = cap(w)),
                format!("class {C}Controller{i} {{\n  void get() {{}}\n}}\n", C = cap(w)),
            ),
        };
        fx.write(&rel, &text);
    }
    eprintln!("generated {n} files in {:?}", t.elapsed());

    let t = Instant::now();
    let idx = fx.open();
    let first = t.elapsed();
    let st = idx.status();
    eprintln!("first index: {first:?} ({} files, {} symbols)", st.files, st.symbols);
    assert_eq!(st.files as usize, n);
    drop(idx);

    let t = Instant::now();
    let idx = fx.open();
    eprintln!("re-open (cache hit): {:?}, parsed {}", t.elapsed(), idx.shared.parsed.load(Ordering::SeqCst));

    let mut times = Vec::new();
    for q in ["order", "OCo", "usrsvc", "mod3/cart", "payment_1234", "Contr", "x", "InvoiceUserService", "zzzz"] {
        for _ in 0..5 {
            let t = Instant::now();
            let r = idx.find_files(q, 50);
            times.push(t.elapsed());
            std::hint::black_box(r);
        }
    }
    let mut stimes = Vec::new();
    for q in ["OCo", "process_order", "handleCart", "save", "UserModel1", "Order.new", "q", "zzzz"] {
        for _ in 0..5 {
            let t = Instant::now();
            let r = idx.find_symbols(q, SymbolFilter::All, 50);
            stimes.push(t.elapsed());
            std::hint::black_box(r);
        }
    }
    times.sort();
    stimes.sort();
    eprintln!(
        "find_files p50 {:?} p90 {:?} max {:?}",
        times[times.len() / 2],
        times[times.len() * 9 / 10],
        times.last().unwrap()
    );
    eprintln!(
        "find_symbols p50 {:?} p90 {:?} max {:?}",
        stimes[stimes.len() / 2],
        stimes[stimes.len() * 9 / 10],
        stimes.last().unwrap()
    );
    if n >= 100_000 {
        assert!(first < Duration::from_secs(30), "first index took {first:?}");
    }
}

#[test]
fn compact_keeps_results() {
    let f = Fixture::new(&[("src/order.rs", "struct Order;\nfn place_order() {}\n"), ("b.rs", "fn b() {}\n")]);
    let idx = f.open();
    let before = (files(&idx, "order"), symbols(&idx, "Order", SymbolFilter::All));
    std::fs::remove_file(f.root.join("b.rs")).unwrap();
    idx.update(&[], &[f.root.join("b.rs")]);
    assert!(idx.wait_idle(WAIT));
    idx.compact();
    assert_eq!((files(&idx, "order"), symbols(&idx, "Order", SymbolFilter::All)), before);
    assert_eq!(idx.status().files, 1);
}

#[test]
fn synthetic_index_answers_queries() {
    let s = bench_support::SyntheticIndex::new(3_000, 4);
    assert_eq!((s.file_count(), s.symbol_count()), (3_000, 12_000));
    assert!(!s.find_files("ordcon", 20).is_empty());
    assert!(!s.find_symbols("PaySe", SymbolFilter::All, 20).is_empty());
    assert!(s.find_symbols("PaySe", SymbolFilter::Types, 20).iter().all(|m| m.kind == SymbolKind::Class));
}

#[test]
fn css_selectors_are_found_by_exact_name() {
    let f = Fixture::new(&[
        ("web/a.css", ".card { --gap: 1px }\n.cardigan {}\n"),
        ("web/b.scss", ".list { .card { } }\n"),
        ("web/index.html", "<style>.card{}</style>\n<div class=\"card\"></div>\n"),
    ]);
    let idx = f.open();
    let found: Vec<(String, u32)> = idx
        .symbols_named(".card", Some(ide_language::CSS_CLASS), 10)
        .into_iter()
        .map(|m| (m.rel_path, m.range.start.line))
        .collect();
    assert_eq!(found, vec![("web/a.css".into(), 0), ("web/b.scss".into(), 0), ("web/index.html".into(), 0)]);
    assert_eq!(idx.symbols_named("--gap", None, 10).len(), 1);
    assert!(idx.symbols_named(".card", Some(SymbolKind::Field), 10).is_empty());
}

#[test]
fn css_selectors_are_symbols_not_classes() {
    let f = Fixture::new(&[
        ("web/a.css", ".card {}\n"),
        ("web/b.scss", ".list { .card { } }\n"),
        ("web/index.html", "<style>.card{}</style>\n"),
        ("src/Card.java", "class Card {}\n"),
    ]);
    let idx = f.open();
    assert_eq!(symbols(&idx, "card", SymbolFilter::Types), ["Card"]);
    assert_eq!(symbols(&idx, "card", SymbolFilter::All).iter().filter(|n| *n == ".card").count(), 3);
    assert_eq!(idx.inheritance().into_iter().map(|c| c.name).collect::<Vec<_>>(), ["Card"]);
}

#[test]
fn css_custom_properties_are_listed_with_their_values_and_follow_edits() {
    let f = Fixture::new(&[
        ("theme/light.css", ":root {\n  --bg: #fff;\n  --gap:\n    4px  8px;\n}\n"),
        ("theme/dark.scss", "[data-theme=dark] { .x { --bg: rgb(0 0 0) !important; } }\n"),
        ("theme/extra.less", ".a { --ring: var(--bg); color: red; }\n"),
    ]);
    let idx = f.open();
    let vars = |idx: &ProjectIndex| -> Vec<(String, String, Option<String>)> {
        idx.symbols_prefixed("--", SymbolKind::Variable, 100)
            .into_iter()
            .map(|m| (m.rel_path, m.name, m.container))
            .collect()
    };
    assert_eq!(
        vars(&idx),
        vec![
            ("theme/dark.scss".into(), "--bg".into(), Some("rgb(0 0 0) !important".into())),
            ("theme/extra.less".into(), "--ring".into(), Some("var(--bg)".into())),
            ("theme/light.css".into(), "--bg".into(), Some("#fff".into())),
            ("theme/light.css".into(), "--gap".into(), Some("4px 8px".into())),
        ]
    );
    let light = f.root.join("theme/light.css");
    std::fs::write(&light, ":root { --fg: #222; }\n").unwrap();
    idx.update(std::slice::from_ref(&light), &[]);
    assert!(idx.wait_idle(WAIT));
    let names: Vec<String> = vars(&idx).into_iter().filter(|v| v.0 == "theme/light.css").map(|v| v.1).collect();
    assert_eq!(names, vec!["--fg".to_string()]);
}

#[test]
fn symbols_named_within_keeps_out_of_root_matches_from_evicting_a_root() {
    let f = Fixture::new(&[
        ("a/w.rs", "struct Decoder;\nstruct Decoder;\n"),
        ("b/x.rs", "struct Decoder;\nstruct Decoder;\nstruct Decoder;\n"),
        ("dep/b.rs", "struct Decoder;\n"),
    ]);
    let idx = f.open();
    let own = f.root.join("a");
    let dep = f.root.join("dep");
    // Unfiltered, the cap fills in rel-path order — own root, then the out-of-root
    // content root b/ — so dep/ is evicted before the caller's root filter runs.
    let unfiltered = idx.symbols_named("Decoder", None, 3);
    let unfiltered: Vec<&str> = unfiltered.iter().map(|m| m.rel_path.as_ref()).collect();
    assert_eq!(unfiltered, vec!["a/w.rs", "a/w.rs", "b/x.rs"]);
    let found: Vec<String> =
        idx.symbols_named_within("Decoder", None, &[own, dep], 3).into_iter().map(|m| m.rel_path).collect();
    assert_eq!(found, vec!["a/w.rs".to_string(), "a/w.rs".to_string(), "dep/b.rs".to_string()]);
    assert!(idx.symbols_named_within("Decoder", None, &[f.root.join("none")], 3).is_empty());
}

#[test]
fn symbols_named_any_answers_every_name_inside_the_root_in_one_walk() {
    let fixture = Fixture::new(&[
        ("app/a.rs", "struct Config;\nfn load() {}\nfn load_all() {}\n"),
        ("app/b.rs", "fn load() {}\nfn load() {}\n"),
        ("other/c.rs", "struct Config;\n"),
    ]);
    let idx = fixture.open();
    let names = ["Config".to_string(), "load".to_string(), "missing".to_string()];
    let found: Vec<(String, String)> = idx
        .symbols_named_any(&names, &fixture.root.join("app"), 2)
        .into_iter()
        .map(|symbol| (symbol.name, symbol.rel_path))
        .collect();
    let expected = [("Config", "app/a.rs"), ("load", "app/a.rs"), ("load", "app/b.rs")];
    assert_eq!(found, expected.map(|(name, path)| (name.to_string(), path.to_string())));
}

#[test]
fn symbols_named_any_resolves_directory_case_aliases() {
    let fixture = Fixture::new(&[("app/a.rs", "struct Config;\n")]);
    let alias = fixture.root.join("APP");
    let expected = if alias.is_dir() {
        "app/a.rs"
    } else {
        std::fs::create_dir(&alias).unwrap();
        std::fs::write(alias.join("b.rs"), "struct Config;\n").unwrap();
        "APP/b.rs"
    };
    let idx = fixture.open();
    let found = idx.symbols_named_any(&["Config".to_string()], &alias, 2);
    assert_eq!(found.into_iter().map(|m| m.rel_path).collect::<Vec<_>>(), vec![expected]);
}

#[test]
fn symbols_named_any_handles_long_names_duplicates_and_large_batches() {
    let long_name = "VeryLongSymbolIdentifierExceedingSixtyFourCharactersForLengthBitsetCoverage";
    assert!(long_name.len() > 64);
    let mut source = format!("struct {long_name};\n");
    for i in 0..60 {
        source.push_str(&format!("fn sym_{i}() {{}}\n"));
    }
    let fixture = Fixture::new(&[
        ("app/sub/a.rs", source.as_str()),
        ("app/sub/b.rs", &format!("struct {long_name};\nfn sym_0() {{}}\nfn sym_0() {{}}\n")),
        ("app/sub2/c.rs", &format!("struct {long_name};\nfn sym_0() {{}}\n")),
    ]);
    let idx = fixture.open();
    let sub = fixture.root.join("app/sub");
    assert!(idx.symbols_named_any(&[], &sub, 10).is_empty());
    assert!(idx.symbols_named_any(&["sym_0".to_string()], &sub, 0).is_empty());

    let mut names: Vec<String> = (0..60).map(|i| format!("sym_{i}")).collect();
    names.push(long_name.to_string());
    names.push("sym_0".to_string()); // duplicate
    names.push("missing_name".to_string());
    // Trailing slash and boundary check: `app/sub/` must not match `app/sub2/`.
    let sub_with_slash = PathBuf::from(format!("{}/", sub.display()));
    let found = idx.symbols_named_any(&names, &sub_with_slash, 2);
    assert!(found.iter().all(|m| m.rel_path.starts_with("app/sub/")));
    assert_eq!(found.iter().filter(|m| m.name == long_name).count(), 2);
    assert_eq!(found.iter().filter(|m| m.name == "sym_0").count(), 2);
    assert_eq!(found.len(), 60 + 1 + 2);
}

#[test]
fn inheritance_reports_python_classes_and_their_bases() {
    let f = Fixture::new(&[(
        "app.py",
        "class Base:\n    pass\n\nclass Child(Base, other.Mixin):\n    pass\n\nclass Plain:\n    pass\n",
    )]);
    let idx = f.open();
    let mut found: Vec<(String, u32, Vec<String>)> =
        idx.inheritance().into_iter().map(|c| (c.name, c.range.start.line, c.bases)).collect();
    found.sort();
    assert_eq!(
        found,
        vec![
            ("Base".to_string(), 0, Vec::new()),
            ("Child".to_string(), 3, vec!["Base".to_string(), "Mixin".to_string()]),
            ("Plain".to_string(), 6, Vec::new()),
        ]
    );
    // Every class of the project is reported, even without a superclass: the UI needs
    // them to resolve the base names of other files.
    assert_eq!(idx.inheritance().len(), 3);
}

#[test]
fn content_roots_and_excludes_change_without_reopening() {
    let fx = Fixture::new(&[("src/main.rs", "fn alpha() {}\n"), ("src/gen/out.rs", "fn generated() {}\n")]);
    let shared = fx._dir.path().join("shared-lib");
    std::fs::create_dir_all(shared.join("src")).unwrap();
    std::fs::write(shared.join("src/lib.rs"), "fn gamma() {}\n").unwrap();
    let idx = fx.open();
    assert!(files(&idx, "lib.rs").is_empty());

    let excludes = vec!["**/node_modules".to_owned(), "**/target".to_owned()];
    assert!(idx.set_scope(vec![shared.clone()], excludes.clone()));
    assert!(!idx.set_scope(vec![shared.clone()], excludes.clone()), "unchanged scope");
    assert!(idx.wait_idle(WAIT));
    assert_eq!(files(&idx, "lib.rs"), ["shared-lib/src/lib.rs"]);
    let gamma = &idx.find_symbols("gamma", SymbolFilter::All, 5)[0];
    assert_eq!(gamma.path, ide_core::canonicalize(shared.join("src/lib.rs")).unwrap());

    // Files created in a content root are picked up incrementally.
    std::fs::write(shared.join("src/more.rs"), "fn delta() {}\n").unwrap();
    idx.update(&[shared.join("src/more.rs")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "delta", SymbolFilter::All), ["delta"]);

    // A new exclude drops what it matches; removing the root drops its files.
    let mut more = excludes.clone();
    more.push("gen".into());
    idx.set_scope(Vec::new(), more);
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "out.rs").is_empty());
    assert!(files(&idx, "lib.rs").is_empty());
    assert_eq!(idx.status().files, 1);
    drop(idx);

    // Extra roots are not persisted: reopening without them lists only the project.
    let idx = fx.open();
    assert!(symbols(&idx, "gamma", SymbolFilter::All).is_empty());
}

#[test]
fn file_type_changes_reparse_affected_files() {
    let fx = Fixture::new(&[("src/main.rs", "fn alpha() {}\n"), ("src/legacy.inc", "fn beta() {}\n")]);
    let languages = Arc::new(LanguageRegistry::load(None).unwrap());
    let idx = ProjectIndex::open(
        &fx.root,
        &fx.cache,
        Vec::new(),
        Vec::new(),
        languages.clone(),
        Arc::new(Syntax::new()),
        Arc::new(NullSink),
    )
    .unwrap();
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "beta", SymbolFilter::All).is_empty(), "plain text has no symbols");
    let parsed = idx.shared.parsed.load(Ordering::SeqCst);

    let before = Arc::new(languages.snapshot());
    let mut ft = ide_language::FileTypes::default();
    ft.associations.insert(
        "rust".into(),
        ide_core::settings::FileTypeAssociation { patterns: vec!["*.inc".into()], ..Default::default() },
    );
    assert!(languages.set_file_types(ft));
    idx.languages_changed(before);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "beta", SymbolFilter::All), ["beta"]);
    assert_eq!(idx.shared.parsed.load(Ordering::SeqCst), parsed + 1, "only the affected file is re-parsed");
}

#[test]
fn unindexed_index_never_scans_or_persists() {
    let fx = Fixture::new(&[("a.rs", "fn alpha() {}\n")]);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let languages = Arc::new(LanguageRegistry::load(None).unwrap());
    let idx = ProjectIndex::unindexed(&fx.root, languages, Arc::new(Syntax::new()), sink).unwrap();
    assert!(idx.wait_idle(WAIT));
    let st = idx.status();
    assert!(!st.indexing);
    assert_eq!(st.files, 0);
    assert_eq!(idx.settled_revision(), None, "loose files are never indexed");
    assert!(files(&idx, "a").is_empty());
    idx.mark_recent(&fx.root.join("a.rs"));
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.recent_files(), vec![fx.root.join("a.rs")]);
    assert!(!fx.cache.exists());
    assert!(!events.lock().iter().any(|e| matches!(e, IdeEvent::Task { .. })), "no indexing task");
}

#[test]
fn workspace_scope_excludes_state_from_scans_updates_and_cached_results() {
    let fx = Fixture::new(&[(".openidea/workspace.json", "{}"), ("internal.rs", "fn hidden() {}")]);
    // Simulate a cache produced before the settings root was excluded.
    let old = fx.open();
    old.mark_recent(&fx.root.join("internal.rs"));
    assert!(old.wait_idle(WAIT));
    drop(old);
    let member = fx.root.join("member");
    std::fs::create_dir_all(&member).unwrap();
    std::fs::write(member.join("visible.rs"), "fn visible() {}").unwrap();
    let idx = ProjectIndex::open(
        &fx.root,
        &fx.cache,
        crate::IndexRoots { include_root: false, folders: vec![member.clone()], ..Default::default() },
        Vec::new(),
        Arc::new(LanguageRegistry::load(None).unwrap()),
        Arc::new(Syntax::new()),
        Arc::new(NullSink),
    )
    .unwrap();
    assert!(idx.wait_idle(WAIT));
    assert!(idx.find_files("internal", 100).is_empty());
    assert!(idx.find_files("workspace.json", 100).is_empty());
    assert!(idx.recent_files().is_empty());
    assert_eq!(idx.find_files("visible", 100).len(), 1);
    idx.update(&[fx.root.join("internal.rs"), fx.root.join(".openidea/workspace.json")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "hidden", SymbolFilter::All).is_empty());
    assert_eq!(symbols(&idx, "visible", SymbolFilter::All), ["visible"]);
    idx.set_scope(crate::IndexRoots { include_root: false, folders: Vec::new(), ..Default::default() }, Vec::new());
    assert!(idx.wait_idle(WAIT));
    assert!(idx.find_files("", 100).is_empty());
}

#[test]
fn plugin_inventory_respects_excludes_and_ignores_and_symbols_require_matching_text() {
    let java = "package demo; interface UserMapper { void find(); }";
    let f = Fixture::new(&[
        ("src/UserMapper.java", java),
        ("src/mapper.xml", "<mapper/>"),
        ("target/Generated.java", "class Generated {}"),
        ("other.txt", "ignored"),
        (".gitignore", "gen/\n"),
        ("gen/Ignored.java", "class Ignored {}"),
    ]);
    let index = f.open();
    // Go to File lists the git-ignored file; plugin navigation leaves it out.
    assert_eq!(files(&index, "Ignored"), ["gen/Ignored.java"]);
    let paths = index.files_with_extensions(&["java".into(), "xml".into()], 100);
    assert_eq!(paths.len(), 2);
    assert!(paths.iter().all(|p| p.starts_with(f.root.join("src"))));
    assert_eq!(index.files_with_extensions(&["java".into(), "xml".into()], 1).len(), 1);
    let path = f.root.join("src/UserMapper.java");
    let symbols = index.symbols_for_text(&path, java).unwrap();
    assert!(symbols.iter().any(|s| s.name == "find"));
    assert!(index.symbols_for_text(&path, &java.replace("find", "renamed")).is_none());
}

#[test]
fn files_matching_until_uses_hot_files_skips_ignored_and_stops_on_lock_waits() {
    let f = Fixture::new(&[
        ("charts/app/Chart.yaml", "name: app\n"),
        ("charts/app/values.yaml", "replicas: 1\n"),
        ("ignored/Chart.yaml", "name: ignored\n"),
        (".git/HEAD", "ref: refs/heads/main\n"),
    ]);
    f.write(".gitignore", "ignored/\n");
    let idx = f.open();

    // Exact basename pre-filter matches non-ignored files at root and below a subdirectory.
    let root_charts = match idx.files_matching_until(&f.root, |n| n == "Chart.yaml", |_| true, 10, &|| false) {
        FilesMatch::Found(paths) => paths,
        other => panic!("expected Found, got {other:?}"),
    };
    assert_eq!(root_charts, vec![f.root.join("charts/app/Chart.yaml")]);

    let sub_yaml = match idx.files_matching_until(
        &f.root.join("charts/app"),
        |n| n.ends_with(".yaml"),
        |rel| rel.components().count() == 1,
        10,
        &|| false,
    ) {
        FilesMatch::Found(mut paths) => {
            paths.sort();
            paths
        }
        other => panic!("expected Found, got {other:?}"),
    };
    assert_eq!(sub_yaml, vec![f.root.join("charts/app/Chart.yaml"), f.root.join("charts/app/values.yaml")]);

    // Unignoring refreshes `FileRow.ignored` in place so the previously ignored file appears.
    f.write(".gitignore", "");
    idx.update(&[f.root.join("ignored/Chart.yaml")], &[]);
    assert!(idx.wait_idle(WAIT));
    let mut all_charts =
        idx.files_matching(&f.root, |rel| rel.file_name() == Some(OsStr::new("Chart.yaml")), 10).unwrap();
    all_charts.sort();
    assert_eq!(all_charts, vec![f.root.join("charts/app/Chart.yaml"), f.root.join("ignored/Chart.yaml")]);

    // Cooperative interruption stops immediately both during scan and while blocked on a write lock.
    assert_eq!(idx.files_matching_until(&f.root, |_| true, |_| true, 10, &|| true), FilesMatch::Interrupted);
    let _write_guard = idx.shared.data.write();
    let deadline = std::time::Instant::now() + Duration::from_millis(10);
    assert_eq!(
        idx.files_matching_until(&f.root, |_| true, |_| true, 10, &|| std::time::Instant::now() >= deadline),
        FilesMatch::Interrupted
    );
}

#[cfg(unix)]
#[test]
fn files_matching_uses_original_bytes_for_non_utf8_paths() {
    use crate::data::{FileRecord, NewFile};
    use std::os::unix::ffi::OsStrExt;

    let f = Fixture::new(&[("src/bad-�.rs", "")]);
    let idx = f.open();
    let rel = Path::new(OsStr::from_bytes(b"src/bad-\xff.rs"));
    let invalid = f.root.join(rel);
    // Insert directly so the case runs even on filesystems that reject this filename.
    let (entry, symbols) = NewFile::new(invalid.clone(), filter::rel_string(rel), FileRecord::default());
    idx.shared.data.write().insert(entry, symbols);

    for (glob, expected) in [("bad-?.rs", invalid), ("bad-�.rs", f.root.join("src/bad-�.rs"))] {
        let matcher = globset::Glob::new(glob).unwrap().compile_matcher();
        let dir = f.root.join("src");
        assert_eq!(
            idx.files_matching_until(&dir, |name| matcher.is_match(name), |rel| matcher.is_match(rel), 10, &|| false),
            FilesMatch::Found(vec![expected.clone()]),
            "hot scan for {glob}"
        );
        assert_eq!(idx.files_matching(&dir, |rel| matcher.is_match(rel), 10), Some(vec![expected]));
    }
}

#[test]
fn symbol_search_can_stop_during_scanning_and_lock_waits() {
    use std::sync::atomic::AtomicUsize;
    let fx = sample();
    let idx = fx.open();
    let calls = AtomicUsize::new(0);
    let stopped = || calls.fetch_add(1, Ordering::Relaxed) >= 5;
    assert!(idx.find_symbols_until("a", SymbolFilter::All, 20, &|_| true, &stopped).is_none());
    assert!(calls.load(Ordering::Relaxed) > 5);
    for recent in [false, true] {
        let _data = (!recent).then(|| idx.shared.data.write());
        let _recent = recent.then(|| idx.shared.recent.lock());
        let deadline = std::time::Instant::now() + Duration::from_millis(10);
        assert!(
            idx.find_symbols_until("a", SymbolFilter::All, 20, &|_| true, &|| std::time::Instant::now() >= deadline)
                .is_none()
        );
    }
}

#[test]
fn scoped_symbol_search_preserves_fuzzy_ranking_within_allowed_paths() {
    let fx = sample();
    let idx = fx.open();
    let allowed = fx.root.join("src/order");
    let symbols =
        idx.find_symbols_until("OCo", SymbolFilter::All, 1, &|path| path.starts_with(&allowed), &|| false).unwrap();
    assert_eq!(symbols.len(), 1);
    assert_eq!(symbols[0].name, "OrderController");
    assert!(
        idx.find_symbols_until("OtherCollection", SymbolFilter::All, 1, &|path| path.starts_with(&allowed), &|| false)
            .unwrap()
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn incremental_symbols_resolve_symlink_ancestors_before_scope_checks() {
    let fx = Fixture::new(&[("src/inside.rs", "fn inside_symbol() {}\n")]);
    let outside = fx._dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret.rs"), "fn secret_symbol() {}\n").unwrap();
    std::os::unix::fs::symlink(&outside, fx.root.join("escape")).unwrap();
    std::os::unix::fs::symlink(fx.root.join("src"), fx.root.join("alias")).unwrap();
    let idx = fx.open();
    idx.update(&[fx.root.join("escape/secret.rs"), fx.root.join("alias/inside.rs")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "secret_symbol", SymbolFilter::All).is_empty());
    let inside = idx.find_symbols("inside_symbol", SymbolFilter::All, 10);
    assert_eq!(inside.len(), 1);
    assert_eq!(inside[0].path.0, fx.root.join("src/inside.rs"));
}

#[cfg(unix)]
#[test]
fn persisted_symbols_do_not_load_through_escaping_symlink_ancestors() {
    let fx = Fixture::new(&[("src/old.rs", "fn old_symbol() {}\n")]);
    drop(fx.open());
    let outside = fx._dir.path().join("outside");
    std::fs::rename(fx.root.join("src"), &outside).unwrap();
    std::os::unix::fs::symlink(outside, fx.root.join("src")).unwrap();
    let initial = Arc::new(Mutex::new(Vec::new()));
    let events = initial.clone();
    let sink: SharedSink = Arc::new(move |event: IdeEvent| {
        if let IdeEvent::IndexState { symbols, .. } = event {
            events.lock().push(symbols);
        }
    });
    let languages = Arc::new(LanguageRegistry::load(None).unwrap());
    let idx = ProjectIndex::open(&fx.root, &fx.cache, Vec::new(), Vec::new(), languages, Arc::new(Syntax::new()), sink)
        .unwrap();
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "old_symbol", SymbolFilter::All).is_empty());
    assert_eq!(initial.lock()[0], 0, "unsafe cached symbols must never be published");
}

#[test]
fn incremental_changes_refresh_the_warm_start_snapshot() {
    let f = Fixture::new(&[("src/a.rs", "fn a() {}\n")]);
    let idx = f.open();
    let changed = f.write("src/a.rs", "fn renamed() {}\n");
    idx.update(&[changed], &[]);
    assert!(idx.wait_idle(WAIT));
    // The snapshot is written after a short delay, on the worker's next round.
    let snapshot = f.cache.join("index.snapshot");
    let deadline = std::time::Instant::now() + WAIT;
    while !snapshot.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(snapshot.exists(), "a watcher update must regenerate the snapshot");
}

#[test]
fn warm_start_detects_changed_ignore_rules() {
    let f = Fixture::new(&[("sub/generated/a.rs", "fn a() {}\n"), (".git/HEAD", "ref: refs/heads/main\n")]);
    f.write("sub/.gitignore", "");
    let idx = f.open();
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"]);
    drop(idx);

    std::thread::sleep(Duration::from_millis(20));
    f.write("sub/.gitignore", "generated/\n");
    let idx = f.open();
    assert_filename_only(&idx, "sub/generated/a.rs");
    assert!(symbols(&idx, "a", SymbolFilter::All).is_empty(), "changed rules invalidate cached symbols");
    drop(idx);

    f.write("sub/.gitignore", "");
    let idx = f.open();
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"], "unchanged contents are parsed after unignoring");
}

#[test]
fn warm_start_detects_changed_ignore_rules_above_the_project() {
    // The project is a folder of a repository whose ignore files sit above it.
    let f = Fixture::new(&[("generated/a.rs", "fn a() {}\n"), ("src/b.rs", "fn b() {}\n")]);
    let repo = f.root.parent().unwrap().to_owned();
    std::fs::create_dir_all(repo.join(".git/info")).unwrap();
    std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let idx = f.open();
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"]);
    assert_eq!(symbols(&idx, "b", SymbolFilter::All), ["b"]);
    drop(idx);

    std::fs::write(repo.join(".gitignore"), "proj/generated/\n").unwrap();
    let idx = f.open();
    assert_filename_only(&idx, "generated/a.rs");
    assert!(symbols(&idx, "a", SymbolFilter::All).is_empty(), "new ancestor rules invalidate cached symbols");
    assert_eq!(symbols(&idx, "b", SymbolFilter::All), ["b"]);
    drop(idx);

    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(repo.join(".gitignore"), "").unwrap();
    std::fs::write(repo.join(".git/info/exclude"), "proj/src/\n").unwrap();
    let idx = f.open();
    assert_filename_only(&idx, "src/b.rs");
    assert!(symbols(&idx, "b", SymbolFilter::All).is_empty());
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"], "unignored contents are re-parsed unchanged");
}

/// `proj` with a repository and an ordinary folder, below a repository with `rules`.
fn below_a_repository_with(rules: &str) -> Fixture {
    let f = Fixture::new(&[
        ("mod/.git/HEAD", "ref: refs/heads/main\n"),
        ("mod/.gitignore", "gen/\n"),
        ("mod/src/a.rs", "fn a() {}\n"),
        ("mod/gen/c.rs", "fn c() {}\n"),
        ("plain/b.rs", "fn b() {}\n"),
        ("plain/build/d.rs", "fn d() {}\n"),
    ]);
    let repo = f.root.parent().unwrap();
    std::fs::create_dir(repo.join(".git")).unwrap();
    std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(repo.join(".gitignore"), rules).unwrap();
    f
}

#[test]
fn a_repository_in_the_project_is_indexed_whatever_the_outer_one_ignores() {
    for (rules, plain) in [("/proj/*\nbuild/\n", false), ("/proj/mod/\nbuild/\n", true)] {
        let f = below_a_repository_with(rules);
        let idx = f.open();
        assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"], "{rules:?}");
        assert_eq!(symbols(&idx, "b", SymbolFilter::All).len(), usize::from(plain), "{rules:?}");
        assert_filename_only(&idx, "mod/gen/c.rs");
        assert_filename_only(&idx, "plain/build/d.rs");
        drop(idx);
        std::thread::sleep(Duration::from_millis(20));
        let (idx, walked) = reopen(&f);
        assert!(!walked, "{rules:?}: the snapshot is reused");
        assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"], "{rules:?}");
        // The files a change names are told apart by the same rules.
        let path = f.write("mod/src/new.rs", "fn fresh() {}\n");
        idx.update(&[path], &[]);
        assert!(idx.wait_idle(WAIT));
        assert_eq!(symbols(&idx, "fresh", SymbolFilter::All), ["fresh"], "{rules:?}");
    }
}

#[test]
fn warm_start_detects_changed_rules_and_kind_of_a_repository_the_outer_one_ignores() {
    let f = below_a_repository_with("/proj/*\n");
    let reopened = |f: &Fixture| {
        std::thread::sleep(Duration::from_millis(20));
        let (idx, _) = reopen(f);
        symbols(&idx, "a", SymbolFilter::All).len()
    };
    assert_eq!(symbols(&f.open(), "a", SymbolFilter::All), ["a"]);
    f.write("mod/.git/info/exclude", "src/\n");
    assert_eq!(reopened(&f), 0, "its own exclude file");
    f.write("mod/.git/info/exclude", "");
    assert_eq!(reopened(&f), 1);
    // Also that of a repository in it, which the snapshot now holds.
    f.write("mod/src/.git/HEAD", "ref: refs/heads/main\n");
    assert_eq!(reopened(&f), 1);
    f.write("mod/src/.git/info/exclude", "a.rs\n");
    assert_eq!(reopened(&f), 0, "the exclude file of a nested repository");
    std::fs::remove_dir_all(f.root.join("mod/src/.git")).unwrap();
    // Another checkout of a repository follows the outer rules.
    std::fs::remove_dir_all(f.root.join("mod/.git")).unwrap();
    f.write("mod/.git", "gitdir: ../../.git/worktrees/mod\n");
    assert_eq!(reopened(&f), 0, "a linked worktree");
    // Both have the exclude file of the same Git directory.
    let common = f.root.parent().unwrap().join("common");
    for file in ["HEAD", "worktrees/mod/HEAD"] {
        std::fs::create_dir_all(common.join(file).parent().unwrap()).unwrap();
        std::fs::write(common.join(file), "ref: refs/heads/main\n").unwrap();
    }
    std::fs::write(common.join("worktrees/mod/commondir"), common.to_str().unwrap()).unwrap();
    f.write("mod/.git", &format!("gitdir: {}\n", common.display()));
    assert_eq!(reopened(&f), 1, "its Git directory is elsewhere");
    f.write("mod/.git", "gitdir: ../../common/worktrees/mod\n");
    assert_eq!(reopened(&f), 0, "a linked worktree with the same exclude file");
}

#[test]
fn warm_start_detects_a_changed_exclude_file_of_a_linked_worktree() {
    // The project is a linked worktree: its `.git` file points into the main repository,
    // whose shared `info/exclude` the walker reads through `commondir`.
    let f = Fixture::new(&[("generated/a.rs", "fn a() {}\n"), ("src/b.rs", "fn b() {}\n")]);
    let main = f.root.parent().unwrap().join("main/.git");
    let worktree = main.join("worktrees/proj");
    std::fs::create_dir_all(main.join("info")).unwrap();
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::write(main.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(worktree.join("HEAD"), "ref: refs/heads/wt\n").unwrap();
    std::fs::write(worktree.join("commondir"), "../..\n").unwrap();
    std::fs::write(f.root.join(".git"), format!("gitdir: {}\n", worktree.display())).unwrap();
    let idx = f.open();
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"]);
    assert_eq!(symbols(&idx, "b", SymbolFilter::All), ["b"]);
    drop(idx);

    std::fs::write(main.join("info/exclude"), "generated/\n").unwrap();
    let idx = f.open();
    assert_filename_only(&idx, "generated/a.rs");
    assert!(symbols(&idx, "a", SymbolFilter::All).is_empty(), "shared exclude rules invalidate cached symbols");
    assert_eq!(symbols(&idx, "b", SymbolFilter::All), ["b"]);
    drop(idx);

    std::fs::write(main.join("info/exclude"), "").unwrap();
    let idx = f.open();
    assert_eq!(symbols(&idx, "a", SymbolFilter::All), ["a"], "unignored contents are re-parsed unchanged");
}

#[test]
fn warm_start_detects_a_new_file_in_an_existing_empty_directory() {
    let f = Fixture::new(&[("src/a.rs", "fn a() {}\n")]);
    std::fs::create_dir(f.root.join("empty")).unwrap();
    let idx = f.open();
    assert_eq!(idx.status().files, 1);
    assert!(idx.find_dirs("empty", 10).is_empty());
    drop(idx);
    let idx = f.open();
    assert!(idx.find_dirs("empty", 10).is_empty(), "empty folders are not searchable after warm start");
    drop(idx);

    f.write("empty/new.rs", "fn new_symbol() {}\n");
    let idx = f.open();
    assert_eq!(idx.status().files, 2);
    assert_eq!(symbols(&idx, "new_symbol", SymbolFilter::All), ["new_symbol"]);
}

/// A start from the snapshot, and whether it walked the whole tree.
fn reopen(f: &Fixture) -> (Arc<ProjectIndex>, bool) {
    let scanned = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seen = scanned.clone();
    let idx = f.open_with(Arc::new(move |event: IdeEvent| {
        if matches!(event, IdeEvent::Task { .. }) {
            seen.store(true, Ordering::Relaxed);
        }
    }));
    (idx, scanned.load(Ordering::Relaxed))
}

/// Indexes `f` and closes it, leaving time for later changes to get mtimes of their own.
fn index_and_close(f: &Fixture) {
    drop(f.open());
    std::thread::sleep(Duration::from_millis(20));
}

fn indexed(idx: &ProjectIndex) -> Vec<String> {
    let data = idx.shared.data.read();
    let mut out: Vec<String> =
        data.hot.rows.iter().filter(|row| row.live).map(|row| row.rel(data.hot.text()).to_owned()).collect();
    out.sort();
    out
}

#[test]
fn warm_start_lists_again_only_the_folders_that_changed() {
    let f = Fixture::new(&[
        ("src/a.rs", "fn aaaa() {}\n"),
        ("src/old.rs", "fn oldfile() {}\n"),
        ("src/removed/deep/r.rs", "fn rrrr() {}\n"),
        ("edited/e.rs", "fn eeee() {}\n"),
        ("kept/k.rs", "fn kkkk() {}\n"),
    ]);
    index_and_close(&f);
    f.write("src/new.rs", "fn newfile() {}\n");
    f.write("src/fresh/deeper/n.rs", "fn nnnn() {}\n");
    std::fs::remove_file(f.root.join("src/old.rs")).unwrap();
    std::fs::remove_dir_all(f.root.join("src/removed")).unwrap();
    // In place: the folder's own mtime stays.
    f.write("edited/e.rs", "fn edited_symbol() {}\n");

    let (idx, walked) = reopen(&f);
    assert!(!walked, "the whole tree was walked");
    assert_eq!(indexed(&idx), ["edited/e.rs", "kept/k.rs", "src/a.rs", "src/fresh/deeper/n.rs", "src/new.rs"]);
    for name in ["aaaa", "newfile", "nnnn", "edited_symbol", "kkkk"] {
        assert_eq!(symbols(&idx, name, SymbolFilter::All), [name]);
    }
    for name in ["oldfile", "rrrr", "eeee"] {
        assert!(symbols(&idx, name, SymbolFilter::All).is_empty(), "{name}");
    }
    assert!(idx.find_dirs("removed", 10).is_empty());
    drop(idx);
    // The snapshot written since serves the next start.
    let (idx, walked) = reopen(&f);
    assert!(!walked);
    assert_eq!(idx.status().files, 5);
}

#[test]
fn warm_start_applies_changed_ignore_files_to_everything_below_them() {
    let f = Fixture::new(&[
        (".git/HEAD", "ref: refs/heads/main\n"),
        ("sub/deep/gen/a.rs", "fn aaaa() {}\n"),
        ("other/b.rs", "fn bbbb() {}\n"),
    ]);
    index_and_close(&f);
    for (change, ignored) in [
        (Some("gen/\n"), true),      // added
        (Some("nothing/\n"), false), // edited
        (Some("*.rs\n"), true),      // edited again
        (None, false),               // removed
    ] {
        match change {
            Some(rules) => drop(f.write("sub/.gitignore", rules)),
            None => std::fs::remove_file(f.root.join("sub/.gitignore")).unwrap(),
        }
        let (idx, walked) = reopen(&f);
        assert!(!walked, "{change:?}: the whole tree was walked");
        if ignored {
            assert_filename_only(&idx, "sub/deep/gen/a.rs");
        } else {
            assert_eq!(symbols(&idx, "aaaa", SymbolFilter::All), ["aaaa"], "{change:?}");
        }
        assert_eq!(symbols(&idx, "bbbb", SymbolFilter::All), ["bbbb"]);
        drop(idx);
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn warm_start_sees_a_repository_created_inside_the_project() {
    let f = Fixture::new(&[
        (".git/HEAD", "ref: refs/heads/main\n"),
        (".gitignore", "*.gen.rs\n"),
        ("member/deep/a.gen.rs", "fn aaaa() {}\n"),
    ]);
    index_and_close(&f);
    // A repository of its own stops the ignore files above it.
    f.write("member/.git/HEAD", "ref: refs/heads/main\n");
    let (idx, walked) = reopen(&f);
    assert!(!walked);
    assert_eq!(symbols(&idx, "aaaa", SymbolFilter::All), ["aaaa"]);
    drop(idx);

    std::thread::sleep(Duration::from_millis(20));
    std::fs::remove_dir_all(f.root.join("member/.git")).unwrap();
    let (idx, _) = reopen(&f);
    assert_filename_only(&idx, "member/deep/a.gen.rs");
}

#[cfg(unix)]
#[test]
fn warm_start_drops_folders_below_one_replaced_by_a_symlink() {
    let f = Fixture::new(&[("a/b/old.rs", "fn old_symbol() {}\n"), ("kept.rs", "fn kept() {}\n")]);
    index_and_close(&f);
    let outside = f._dir.path().join("outside");
    std::fs::rename(f.root.join("a"), &outside).unwrap();
    std::os::unix::fs::symlink(&outside, f.root.join("a")).unwrap();
    let (idx, _) = reopen(&f);
    assert_eq!(indexed(&idx), ["kept.rs"]);
}

#[test]
fn warm_start_walks_the_tree_when_too_many_folders_changed() {
    let paths: Vec<String> = (0..100).map(|i| format!("d{i}/a.rs")).collect();
    let files: Vec<(&str, &str)> = paths.iter().map(|p| (p.as_str(), "fn a() {}\n")).collect();
    let f = Fixture::new(&files);
    index_and_close(&f);
    for i in 0..3 {
        f.write(&format!("d{i}/b.rs"), "fn b() {}\n");
    }
    let (idx, walked) = reopen(&f);
    assert!(!walked);
    assert_eq!(idx.status().files, 103);
    drop(idx);

    std::thread::sleep(Duration::from_millis(20));
    for i in 0..100 {
        f.write(&format!("d{i}/c.rs"), "fn c() {}\n");
    }
    let (idx, walked) = reopen(&f);
    assert!(walked, "a hundred changed folders were listed one by one");
    assert_eq!(idx.status().files, 203);
}

#[test]
fn rule_changes_refresh_only_the_affected_index_subtree() {
    for (rule, subtree) in [(".git/info/exclude", ""), ("sub/.gitignore", "sub"), ("sub/.ignore", "sub")] {
        let fx = Fixture::new(&[
            (".git/HEAD", "ref: refs/heads/main\n"),
            ("sub/generated/file.ts", "export function generated() {}\n"),
            ("sub/local.ts", "export function localOnly() {}\n"),
            ("other/keep.ts", "export function keep() {}\n"),
        ]);
        fx.write(rule, "");
        let idx = fx.open();
        assert_eq!(files(&idx, "file.ts"), ["sub/generated/file.ts"]);
        assert_eq!(symbols(&idx, "generated", SymbolFilter::All), ["generated"]);
        assert_eq!(symbols(&idx, "localOnly", SymbolFilter::All), ["localOnly"]);
        fx.write(rule, "generated/\nlocal.ts\n");
        let dirs = [fx.root.join(subtree)];
        idx.ignore_rules_changed(&dirs);
        assert!(idx.wait_idle(WAIT));
        assert_filename_only(&idx, "sub/generated/file.ts");
        assert!(symbols(&idx, "generated", SymbolFilter::All).is_empty(), "{rule}: ignored symbols remained indexed");
        assert_filename_only(&idx, "sub/local.ts");
        assert!(symbols(&idx, "localOnly", SymbolFilter::All).is_empty());
        assert_eq!(files(&idx, "keep.ts"), ["other/keep.ts"]);
        assert_eq!(symbols(&idx, "keep", SymbolFilter::All), ["keep"]);

        fx.write(rule, "");
        idx.ignore_rules_changed(&dirs);
        assert!(idx.wait_idle(WAIT));
        assert_eq!(files(&idx, "file.ts"), ["sub/generated/file.ts"]);
        assert_eq!(symbols(&idx, "generated", SymbolFilter::All), ["generated"]);
        assert_eq!(symbols(&idx, "localOnly", SymbolFilter::All), ["localOnly"]);
        // The cached root matcher must also follow the rules for later watcher updates.
        let fresh = fx.write("sub/generated/new.ts", "export function fresh() {}\n");
        idx.update(&[fresh], &[]);
        assert!(idx.wait_idle(WAIT));
        assert_eq!(files(&idx, "new.ts"), ["sub/generated/new.ts"]);
    }
}

#[test]
fn repository_rule_changes_refresh_members_of_an_unindexed_container() {
    let fx = Fixture::new(&[
        (".git/HEAD", "ref: refs/heads/main\n"),
        (".git/info/exclude", ""),
        ("member/generated/item.rs", "fn member_item() {}\n"),
    ]);
    let idx = ProjectIndex::open(
        &fx.root,
        &fx.cache,
        IndexRoots { include_root: false, folders: vec![fx.root.join("member")], ..Default::default() },
        vec![],
        Arc::new(LanguageRegistry::load(None).unwrap()),
        Arc::new(Syntax::new()),
        Arc::new(NullSink),
    )
    .unwrap();
    assert!(idx.wait_idle(WAIT));
    assert_eq!(files(&idx, "item.rs"), ["member/generated/item.rs"]);
    assert_eq!(symbols(&idx, "member_item", SymbolFilter::All), ["member_item"]);
    fx.write(".git/info/exclude", "generated/\n");
    idx.ignore_rules_changed(std::slice::from_ref(&fx.root));
    assert!(idx.wait_idle(WAIT));
    assert_filename_only(&idx, "member/generated/item.rs");
    assert!(symbols(&idx, "member_item", SymbolFilter::All).is_empty());
    fx.write(".git/info/exclude", "");
    idx.ignore_rules_changed(std::slice::from_ref(&fx.root));
    assert!(idx.wait_idle(WAIT));
    assert_eq!(files(&idx, "item.rs"), ["member/generated/item.rs"]);
    assert_eq!(symbols(&idx, "member_item", SymbolFilter::All), ["member_item"]);
}

#[test]
fn warm_start_sees_edits_deletions_and_renames_made_while_closed() {
    let f = Fixture::new(&[
        ("src/a.rs", "fn aaaa() {}\n"),
        ("src/deep/b.rs", "fn bbbb() {}\n"),
        ("c.rs", "fn cccc() {}\n"),
    ]);
    let idx = f.open();
    assert!(idx.wait_idle(WAIT));
    drop(idx);
    std::thread::sleep(Duration::from_millis(200));
    // Warm start of an unchanged tree keeps everything.
    let idx = f.open();
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "aaaa", SymbolFilter::All), ["aaaa"]);
    drop(idx);
    std::thread::sleep(Duration::from_millis(20));
    // Same size, new content; a deletion; a new file two levels down; a rename.
    f.write("src/a.rs", "fn zzzz() {}\n");
    std::fs::remove_file(f.root.join("c.rs")).unwrap();
    f.write("src/deep/deeper/n.rs", "fn nnnn() {}\n");
    std::fs::rename(f.root.join("src/deep/b.rs"), f.root.join("src/deep/r.rs")).unwrap();
    let idx = f.open();
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "aaaa", SymbolFilter::All).is_empty(), "stale content");
    assert_eq!(symbols(&idx, "zzzz", SymbolFilter::All), ["zzzz"]);
    assert!(symbols(&idx, "cccc", SymbolFilter::All).is_empty(), "deleted file");
    assert_eq!(symbols(&idx, "nnnn", SymbolFilter::All), ["nnnn"]);
    assert_eq!(symbols(&idx, "bbbb", SymbolFilter::All), ["bbbb"]);
    assert_eq!(idx.status().files, 3);
    drop(idx);
    // After the cold rescan, the next warm start agrees.
    std::thread::sleep(Duration::from_millis(200));
    let idx = f.open();
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.status().files, 3);
    assert_eq!(symbols(&idx, "zzzz", SymbolFilter::All), ["zzzz"]);
}

#[test]
fn queries_during_streaming_scan_do_not_deadlock() {
    // More than `2 * SCAN_BATCH` (4,096) files so a scan both flushes mid-pass
    // (`publish` -> `data.write()`) and fills the bounded parse channel while
    // concurrent queries hold `data.read()` and dispatch onto Rayon.
    const FILES: usize = 4_600;
    let f = Fixture::new(&[]);
    for m in 0..32 {
        std::fs::create_dir_all(f.root.join(format!("mod{m}"))).unwrap();
    }
    for i in 0..FILES {
        std::fs::write(
            f.root.join(format!("mod{}/File{i}.rs", i % 32)),
            format!("pub struct Type{i};\npub fn sym{i}() {{}}\n"),
        )
        .unwrap();
    }

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let syntax = Arc::new(Syntax::new());
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let idx =
            ProjectIndex::open(&f.root, &f.cache, Vec::new(), vec![], languages, syntax, Arc::new(NullSink)).unwrap();

        let readers: Vec<_> = (0..4usize)
            .map(|r| {
                let idx = idx.clone();
                let stop = stop.clone();
                std::thread::spawn(move || {
                    let mut n = r;
                    while !stop.load(Ordering::Relaxed) {
                        match n % 3 {
                            0 => {
                                let _ = idx.find_files("File1", 20);
                            }
                            1 => {
                                let _ = idx.find_dirs("mod", 20);
                            }
                            _ => {
                                let _ = idx.find_symbols("sym1", SymbolFilter::All, 20);
                            }
                        }
                        n = n.wrapping_add(1);
                    }
                })
            })
            .collect();

        assert!(idx.wait_idle(WAIT), "initial streaming scan did not finish");
        let parsed_before = idx.shared.parsed.load(Ordering::SeqCst);
        assert_eq!(parsed_before, FILES);

        // Touch every file without changing its contents so `parse_found` takes
        // the `Extracted::Unchanged` path across multiple `SCAN_BATCH` flushes.
        let bumped = std::fs::FileTimes::new().set_modified(std::time::SystemTime::now() + Duration::from_secs(10));
        for i in 0..FILES {
            let path = f.root.join(format!("mod{}/File{i}.rs", i % 32));
            std::fs::File::options().write(true).open(path).unwrap().set_times(bumped).unwrap();
        }
        idx.shared.enqueue(Job::Rescan);
        assert!(idx.wait_idle(WAIT), "rescan of unchanged-content files did not finish");
        assert_eq!(idx.shared.parsed.load(Ordering::SeqCst), parsed_before, "unchanged content is not re-parsed");
        assert_eq!(symbols(&idx, "sym4599", SymbolFilter::All), ["sym4599"]);

        stop.store(true, Ordering::Relaxed);
        for h in readers {
            h.join().unwrap();
        }
        assert_eq!(idx.status().files, FILES as u32);
        drop(idx);

        let reopened = f.open();
        assert_eq!(reopened.shared.parsed.load(Ordering::SeqCst), 0);
        assert_eq!(symbols(&reopened, "sym4599", SymbolFilter::All), ["sym4599"]);
        let _ = done_tx.send(());
    });

    done_rx.recv_timeout(Duration::from_secs(60)).expect("concurrent index queries deadlocked with streaming scan");
}

#[test]
fn reconciling_a_few_changed_files_does_not_show_indexing() {
    let fx = sample();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let idx = fx.open_with(sink);
    let announced = |events: &Mutex<Vec<IdeEvent>>| {
        events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::IndexState { indexing: true, .. } | IdeEvent::Task { done: false, .. }))
            .count()
    };
    let settle = || {
        assert!(idx.wait_idle(WAIT));
        // The touched folders are reconciled once the snapshot delay has passed.
        std::thread::sleep(Duration::from_millis(300));
        assert!(idx.wait_idle(WAIT));
    };

    // A program appending to its log in the project, as a debugged Spring app does.
    events.lock().clear();
    let log = fx.write("logs/app.log", "start\n");
    for i in 0..3 {
        std::fs::write(&log, format!("line {i}\n").repeat(i + 1)).unwrap();
        idx.update(std::slice::from_ref(&log), &[]);
        settle();
    }
    assert_eq!(announced(&events), 0, "a log being written must not show Indexing");
    assert!(files(&idx, "app.log").contains(&"logs/app.log".to_owned()), "the log is still indexed");
}

/// #5749: a file at the project root changing must not re-walk the whole project when the
/// touched folders are reconciled, yet folders that appear or vanish there are still picked up.
#[test]
fn reconciling_a_root_change_lists_only_that_folder() {
    let fx = sample();
    let idx = fx.open();

    // Written behind the index's back, deep in a folder it already knows.
    fx.write("src/order/Unreported.java", "class Unreported {}\n");
    // A new folder, a vanished one and an unreported file next to the changed root file.
    fx.write("fresh/deep/Fresh.java", "class Fresh {}\n");
    std::fs::remove_dir_all(fx.root.join("docs")).unwrap();
    fx.write("Unlisted.txt", "x\n");
    let log = fx.write("app.log", "line\n");
    idx.update(std::slice::from_ref(&log), &[]);
    assert!(idx.wait_idle(WAIT));
    // The touched folders are reconciled once the snapshot delay has passed.
    std::thread::sleep(Duration::from_millis(300));
    assert!(idx.wait_idle(WAIT));

    assert!(files(&idx, "app.log").contains(&"app.log".to_owned()), "the changed file is indexed");
    assert!(files(&idx, "Unlisted").contains(&"Unlisted.txt".to_owned()), "the root folder is listed");
    assert!(files(&idx, "Fresh").contains(&"fresh/deep/Fresh.java".to_owned()), "a new folder is walked");
    assert!(files(&idx, "maintenance").is_empty(), "a vanished folder's files are dropped");
    assert!(files(&idx, "main.rs").contains(&"src/main.rs".to_owned()), "other folders keep their files");
    assert!(files(&idx, "Unreported").is_empty(), "known subfolders are not re-walked");
}

/// The same for a folder with files and no subfolders, as most Java packages are.
#[test]
fn reconciling_a_folder_without_subfolders_finds_what_changed_in_it() {
    let fx = sample();
    fx.write("pkg/A.java", "class A {}\n");
    fx.write("pkg/Gone.java", "class Gone {}\n");
    fx.write("more/B.java", "class B {}\n");
    let replaced = fx.write("replaced/Old.java", "class Old {}\n");
    fx.write("replaced/Unreported.java", "class Unreported {}\n");
    fx.write("expanded", "x\n");
    let idx = fx.open();

    // Behind the index's back, next to the one reported file.
    std::fs::remove_file(fx.root.join("pkg/Gone.java")).unwrap();
    fx.write("pkg/Unlisted.java", "class Unlisted {}\n");
    let changed = fx.write("pkg/A.java", "class Renamed {}\n");
    let more = fx.write("more/B.java", "class Changed {}\n");
    fx.write("more/sub/deep/Fresh.java", "class Fresh {}\n");
    // Its folder is a file now; only one of the files that were in it is reported.
    std::fs::remove_dir_all(fx.root.join("replaced")).unwrap();
    fx.write("replaced", "x\n");
    // And the other way round.
    std::fs::remove_file(fx.root.join("expanded")).unwrap();
    let inside = fx.write("expanded/Inside.java", "class Inside {}\n");
    idx.update(&[changed, more, inside], &[replaced]);
    assert!(idx.wait_idle(WAIT));
    std::thread::sleep(Duration::from_millis(300));
    assert!(idx.wait_idle(WAIT));

    assert!(symbols(&idx, "Renamed", SymbolFilter::All).contains(&"Renamed".to_owned()));
    assert!(files(&idx, "Unlisted").contains(&"pkg/Unlisted.java".to_owned()), "the folder is listed");
    assert!(files(&idx, "Fresh").contains(&"more/sub/deep/Fresh.java".to_owned()), "a new subfolder is walked");
    assert!(files(&idx, "Gone.java").is_empty(), "a vanished file is dropped");
    assert!(files(&idx, "replaced").contains(&"replaced".to_owned()), "a file in a folder's place is found");
    assert!(!files(&idx, "Unreported").contains(&"replaced/Unreported.java".to_owned()), "and what was in it dropped");
    assert_eq!(files(&idx, "expanded"), ["expanded/Inside.java"], "a file a folder replaced is dropped");
}

#[test]
fn narrowing_excludes_via_set_scope_prunes_without_full_rescan() {
    let fx = sample();
    fx.write("build/gen.rs", "pub fn generated_artifact() {}\n");
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink: SharedSink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let idx = fx.open_with(sink);
    assert!(files(&idx, "gen.rs").contains(&"build/gen.rs".to_owned()));
    assert!(symbols(&idx, "generated_artifact", SymbolFilter::All).contains(&"generated_artifact".to_owned()));

    // Write a file behind the watcher's back: a full walk would discover it, pruning in place won't.
    fx.write("src/order/Unreported.java", "class Unreported {}\n");
    events.lock().clear();

    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into(), "**/target".into(), "/build".into()],));
    assert!(idx.wait_idle(WAIT));

    let indexing_events = events
        .lock()
        .iter()
        .filter(|e| matches!(e, IdeEvent::IndexState { indexing: true, .. } | IdeEvent::Task { done: false, .. }))
        .count();
    assert_eq!(indexing_events, 0, "tightening excludes must not trigger a full Indexing scan");
    assert!(files(&idx, "gen.rs").is_empty(), "newly excluded files must be pruned");
    assert!(symbols(&idx, "generated_artifact", SymbolFilter::All).is_empty(), "pruned symbols must vanish");
    assert!(files(&idx, "Unreported").is_empty(), "pruning must not walk the project");
    assert!(files(&idx, "main.rs").contains(&"src/main.rs".to_owned()), "other files stay indexed");

    // Dropping the one-path exclude walks that folder again, not the project.
    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into(), "**/target".into()]));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "gen.rs").contains(&"build/gen.rs".to_owned()));
    assert!(symbols(&idx, "generated_artifact", SymbolFilter::All).contains(&"generated_artifact".to_owned()));
    assert!(files(&idx, "Unreported").is_empty(), "reopening one folder must not walk the project");

    // Dropping a pattern can let files back in anywhere: that still walks the project.
    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into()]));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "Unreported").contains(&"src/order/Unreported.java".to_owned()));
}

#[test]
fn reopening_and_adding_one_path_excludes_together_walks_only_the_reopened_folder() {
    let fx = sample();
    fx.write("build/gen.rs", "pub fn generated_artifact() {}\n");
    fx.write("out/kept.rs", "pub fn kept_output() {}\n");
    let idx = fx.open();
    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into(), "**/target".into(), "/build".into()]));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "gen.rs").is_empty());
    fx.write("src/order/Unreported.java", "class Unreported {}\n");

    // One build folder leaves the excludes (`mvn clean`) as another one joins them.
    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into(), "**/target".into(), "/out".into()]));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "gen.rs").contains(&"build/gen.rs".to_owned()));
    assert!(files(&idx, "kept.rs").is_empty(), "the newly excluded folder is pruned");
    assert!(files(&idx, "Unreported").is_empty(), "the project is not walked");

    // A folder that no longer exists leaves nothing to walk.
    std::fs::remove_dir_all(fx.root.join("out")).unwrap();
    assert!(idx.set_scope(Vec::new(), vec!["**/node_modules".into(), "**/target".into()]));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "Unreported").is_empty());
    assert!(files(&idx, "main.rs").contains(&"src/main.rs".to_owned()));
}

#[cfg(unix)]
#[test]
fn reopening_a_folder_walks_the_project_when_a_content_root_now_resolves_elsewhere() {
    let fx = sample();
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    for (dir, name) in [("v1", "OldShared"), ("v2", "NewShared")] {
        std::fs::create_dir_all(outside.join(dir).join("src")).unwrap();
        std::fs::write(outside.join(dir).join(format!("src/{name}.java")), format!("class {name} {{}}\n")).unwrap();
    }
    let link = outside.join("current");
    std::os::unix::fs::symlink(outside.join("v1"), &link).unwrap();
    let idx = fx.open();
    let excludes = |build: bool| {
        let mut e = vec!["**/node_modules".to_owned(), "**/target".to_owned()];
        if build {
            e.push("/build".to_owned());
        }
        e
    };
    assert!(idx.set_scope(vec![link.clone()], excludes(true)));
    assert!(idx.wait_idle(WAIT));
    assert!(!files(&idx, "OldShared").is_empty());

    // Same settings, but the content root now points at another folder.
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(outside.join("v2"), &link).unwrap();
    assert!(idx.set_scope(vec![link.clone()], excludes(false)));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "OldShared").is_empty());
    assert!(!files(&idx, "NewShared").is_empty());
}

/// Two content roots resolve to one folder; the first one's own excludes apply there. When it
/// moves into the project, the folder is walked under the second one's rules: what only the
/// first excluded comes back, whether the project's excludes widen or tighten meanwhile.
#[cfg(unix)]
#[test]
fn a_folder_walked_under_another_content_roots_rules_gets_back_what_they_no_longer_exclude() {
    for widen in [true, false] {
        let fx = sample();
        let outside = tempfile::tempdir().unwrap();
        let shared = ide_core::canonicalize(outside.path()).unwrap().join("shared");
        std::fs::create_dir_all(shared.join("generated")).unwrap();
        std::fs::write(shared.join("generated/Foo.java"), "class Foo {}\n").unwrap();
        let a = ide_core::canonicalize(outside.path()).unwrap().join("a");
        std::os::unix::fs::symlink(&shared, &a).unwrap();
        let idx = fx.open();
        let project = |extra: &str| {
            let mut e = vec!["**/node_modules".to_owned(), "**/target".to_owned(), "/build".to_owned()];
            if !extra.is_empty() {
                e.push(extra.to_owned());
            }
            e
        };
        let roots = IndexRoots {
            include_root: true,
            folders: vec![a.clone(), shared.clone()],
            excludes: [(a.clone(), vec!["/generated".to_owned()])].into(),
        };
        assert!(idx.set_scope(roots.clone(), project("")));
        assert!(idx.wait_idle(WAIT));
        assert!(files(&idx, "Foo").is_empty(), "the first root's own exclude applies");

        // `a` now points into the project, so `shared` is walked under the project's excludes.
        std::fs::remove_file(&a).unwrap();
        std::os::unix::fs::symlink(fx.root.join("src"), &a).unwrap();
        let excludes =
            if widen { project("").into_iter().filter(|e| e != "/build").collect() } else { project("/docs") };
        assert!(idx.set_scope(roots, excludes));
        assert!(idx.wait_idle(WAIT));
        assert!(!files(&idx, "Foo").is_empty(), "widen: {widen}");
    }
}

/// A non-UTF-8 folder name reaches the excludes lossily (U+FFFD): reopening it walks the project.
#[cfg(target_os = "linux")]
#[test]
fn reopening_a_lossy_folder_name_walks_the_project() {
    use std::os::unix::ffi::OsStrExt;
    let fx = sample();
    let dir = fx.root.join(std::ffi::OsStr::from_bytes(b"bad\xff"));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("Lossy.java"), "class Lossy {}\n").unwrap();
    let idx = fx.open();
    let base = vec!["**/node_modules".to_owned(), "**/target".to_owned()];
    let mut excluded = base.clone();
    excluded.push("/bad\u{fffd}".to_owned());
    assert!(idx.set_scope(Vec::new(), excluded));
    assert!(idx.wait_idle(WAIT));
    assert!(files(&idx, "Lossy").is_empty());
    assert!(idx.set_scope(Vec::new(), base));
    assert!(idx.wait_idle(WAIT));
    assert!(!files(&idx, "Lossy").is_empty());
}

fn named(idx: &ProjectIndex, root: &Path, name: &str) -> Vec<String> {
    let mut found: Vec<String> = idx
        .files_named(name)
        .iter()
        .map(|p| p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"))
        .collect();
    found.sort();
    found
}

fn replaced_folder_fixture() -> Fixture {
    Fixture::new(&[("a/b/x.txt", "x"), ("a/b/deep/w.txt", "w"), ("a/c/z.txt", "z"), ("keep/k.txt", "k")])
}

/// A folder renamed away and created again is reported as a change to that folder alone:
/// the files the index had below it go, even where a subfolder of the same name came back.
fn assert_replaced_folder_drops_old_files(fx: &Fixture, idx: &ProjectIndex) {
    std::fs::rename(fx.root.join("a"), fx.root.join("a2")).unwrap();
    std::fs::create_dir_all(fx.root.join("a/b")).unwrap();
    idx.update(&[fx.root.join("a"), fx.root.join("a2")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(idx, &fx.root, "x.txt"), ["a2/b/x.txt"]);
    assert_eq!(named(idx, &fx.root, "w.txt"), ["a2/b/deep/w.txt"]);
    assert_eq!(named(idx, &fx.root, "z.txt"), ["a2/c/z.txt"]);
    assert_eq!(idx.status().files, 4);
}

#[test]
fn replaced_folder_drops_files_its_walk_no_longer_finds() {
    let fx = replaced_folder_fixture();
    let idx = fx.open();
    assert_replaced_folder_drops_old_files(&fx, &idx);
}

#[test]
fn replaced_folder_drops_old_files_after_a_warm_start() {
    let fx = replaced_folder_fixture();
    let idx = fx.open();
    // Let the snapshot be written, then start again from it.
    std::thread::sleep(Duration::from_millis(300));
    assert!(idx.wait_idle(WAIT));
    assert!(idx.shared.store.as_ref().unwrap().snapshot_exists());
    drop(idx);
    let idx = fx.open();
    assert_replaced_folder_drops_old_files(&fx, &idx);
}

#[test]
fn files_below_folders_that_left_are_told_until_the_index_hears_of_it() {
    let fx = Fixture::new(&[
        (".gitignore", "*.log\n"),
        ("a/x.txt", "x"),
        ("a/deep/y.txt", "y"),
        ("a/z.log", "z"),
        ("ab/k.txt", "k"),
        ("c/w.txt", "w"),
    ]);
    let idx = fx.open();
    let paths = |rel: &[&str]| rel.iter().map(|p| fx.root.join(p)).collect::<Vec<_>>();
    let below = |folders: &[&str], limit| {
        idx.files_below(&paths(folders), limit).map(|mut files| {
            files.sort();
            files
        })
    };
    std::fs::rename(fx.root.join("a"), fx.root.join("b")).unwrap();
    assert_eq!(below(&["a"], 2), Some(paths(&["a/deep/y.txt", "a/x.txt"])));
    assert_eq!(below(&["a"], 1), None, "past the limit");
    assert_eq!(below(&["a", "a/deep", "a/x.txt", "c"], 9), Some(paths(&["a/deep/y.txt", "a/x.txt", "c/w.txt"])));
    assert_eq!(below(&["b", "c/w.txt", "nowhere"], 9), Some(Vec::new()));
    let writing = idx.shared.data.write();
    assert_eq!(idx.files_below(&paths(&["a"]), 9), None, "the index is busy");
    drop(writing);
    idx.update(&paths(&["b"]), &paths(&["a"]));
    assert!(idx.wait_idle(WAIT));
    assert_eq!(below(&["a"], 9), Some(Vec::new()));
}

#[test]
fn files_below_a_folder_holding_a_content_root_are_told() {
    let fx = Fixture::new(&[("member/x.txt", "x"), ("other/y.txt", "y")]);
    let idx = fx.open();
    let folders = vec![fx.root.join("member"), fx.root.join("other")];
    idx.set_scope(IndexRoots { include_root: false, folders, ..Default::default() }, Vec::new());
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.files_below(&[fx.root.join("member")], 9), Some(vec![fx.root.join("member/x.txt")]));
}

#[test]
fn folder_moved_into_place_drops_files_only_the_old_one_had() {
    let fx = replaced_folder_fixture();
    fx.write("new/b/x.txt", "x2");
    let idx = fx.open();
    std::fs::rename(fx.root.join("a"), fx.root.join("old")).unwrap();
    std::fs::rename(fx.root.join("new"), fx.root.join("a")).unwrap();
    idx.update(&[fx.root.join("a"), fx.root.join("old")], &[fx.root.join("new")]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(&idx, &fx.root, "x.txt"), ["a/b/x.txt", "old/b/x.txt"]);
    assert_eq!(named(&idx, &fx.root, "w.txt"), ["old/b/deep/w.txt"]);
    assert_eq!(named(&idx, &fx.root, "z.txt"), ["old/c/z.txt"]);
    assert_eq!(idx.status().files, 5);
}

#[test]
fn reported_folder_keeps_files_of_a_content_root_its_walk_skips() {
    // Windows reports a folder as modified whenever an entry in it comes or goes.
    let fx = Fixture::new(&[("a/x.txt", "x"), ("a/.ignore", "gen/\n"), ("a/gen/G.java", "class G {}\n")]);
    let idx = fx.open();
    idx.set_scope(vec![fx.root.join("a/gen")], vec!["**/node_modules".into(), "**/target".into()]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "G", SymbolFilter::Types), ["G"], "a/gen is a content root of its own");
    fx.write("a/y.txt", "y");
    let scans = idx.shared.data.read().key_scans();
    idx.update(&[fx.root.join("a"), fx.root.join("a/y.txt")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.shared.data.read().key_scans(), scans, "nothing is stale: no pass over the index");
    assert_eq!(named(&idx, &fx.root, "G.java"), ["a/gen/G.java"]);
    assert_eq!(symbols(&idx, "G", SymbolFilter::Types), ["G"]);
    assert_eq!(named(&idx, &fx.root, "x.txt"), ["a/x.txt"]);
    assert_eq!(named(&idx, &fx.root, "y.txt"), ["a/y.txt"]);
}

#[test]
fn folders_replaced_in_one_batch_cost_one_pass_over_the_index() {
    let fx = Fixture::new(&[("a/b/x.txt", "x"), ("c/d/y.txt", "y"), ("keep/k.txt", "k")]);
    let idx = fx.open();
    for dir in ["a", "c"] {
        std::fs::rename(fx.root.join(dir), fx.root.join(format!("{dir}2"))).unwrap();
        std::fs::create_dir(fx.root.join(dir)).unwrap();
    }
    let scans = idx.shared.data.read().key_scans();
    idx.update(&[fx.root.join("a"), fx.root.join("c"), fx.root.join("a2"), fx.root.join("c2")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.shared.data.read().key_scans(), scans + 1);
    assert_eq!(named(&idx, &fx.root, "x.txt"), ["a2/b/x.txt"]);
    assert_eq!(named(&idx, &fx.root, "y.txt"), ["c2/d/y.txt"]);
}

#[cfg(unix)]
#[test]
fn reported_folder_keeps_files_below_a_subfolder_it_cannot_read() {
    use std::os::unix::fs::PermissionsExt;
    let fx = Fixture::new(&[("a/b/keep.txt", "k"), ("a/b/private/live.txt", "l")]);
    let idx = fx.open();
    let private = fx.root.join("a/b/private");
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_dir(&private).is_ok() {
        // Running as root: the folder stays readable.
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755)).unwrap();
        return;
    }
    idx.update(&[fx.root.join("a")], &[]);
    assert!(idx.wait_idle(WAIT));
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(named(&idx, &fx.root, "live.txt"), ["a/b/private/live.txt"]);
}

#[test]
fn a_cancelled_walk_is_not_complete() {
    let fx = Fixture::new(&[("a/x.txt", "x")]);
    let filter = filter::PathFilter::new(&fx.root, &Vec::new().into(), &[]);
    assert!(filter.walk_checked(&fx.root.join("a"), &std::sync::atomic::AtomicBool::new(false)).1);
    assert!(!filter.walk_checked(&fx.root.join("a"), &std::sync::atomic::AtomicBool::new(true)).1);
}

#[test]
fn same_named_roots_keep_their_counts_apart_without_passes_over_the_index() {
    let fx = Fixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let base = fx._dir.path();
    for (member, file) in [("one", "x"), ("two", "y")] {
        std::fs::create_dir_all(base.join(member).join("lib/src/deep")).unwrap();
        std::fs::write(base.join(member).join(format!("lib/src/deep/{file}.txt")), file).unwrap();
    }
    let one = ide_core::canonicalize(base.join("one/lib")).unwrap();
    let two = ide_core::canonicalize(base.join("two/lib")).unwrap();
    let idx = fx.open();
    idx.set_scope(
        IndexRoots { include_root: false, folders: vec![one.clone(), two.clone()], ..Default::default() },
        Vec::new(),
    );
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.status().files, 2);
    for member in [&one, &two] {
        std::fs::write(member.join("src/new.txt"), "n").unwrap();
        let scans = idx.shared.data.read().key_scans();
        idx.update(&[member.join("src"), member.join("src/new.txt")], &[]);
        assert!(idx.wait_idle(WAIT));
        assert_eq!(idx.shared.data.read().key_scans(), scans, "{}", member.display());
    }
    assert_eq!(idx.status().files, 4);
}

#[test]
fn a_project_folder_named_like_an_outside_root_keeps_its_count_apart() {
    let fx = Fixture::new(&[("lib/a.txt", "a"), ("lib/deep/b.txt", "b")]);
    let outside = fx._dir.path().join("lib");
    std::fs::create_dir_all(outside.join("deep")).unwrap();
    std::fs::write(outside.join("deep/c.txt"), "c").unwrap();
    let idx = fx.open();
    idx.set_scope(vec![outside.clone()], vec!["**/node_modules".into(), "**/target".into()]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.status().files, 3);
    fx.write("lib/new.txt", "n");
    let scans = idx.shared.data.read().key_scans();
    idx.update(&[fx.root.join("lib"), fx.root.join("lib/new.txt")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(idx.shared.data.read().key_scans(), scans);
    assert_eq!(idx.status().files, 4);
}

/// A project attached from an ignored folder of the open one, e.g. a Git worktree in `.wt/`.
#[test]
fn an_ignore_rule_change_keeps_the_files_of_nested_content_roots() {
    let fx = Fixture::new(&[
        (".git/HEAD", "ref: refs/heads/main\n"),
        (".gitignore", ".wt/\n"),
        ("src/outer.ts", "export function outer() {}\n"),
        (".wt/feature/inner.ts", "export function inner() {}\n"),
        (".wt/feature/gen/made.ts", "export function made() {}\n"),
    ]);
    let idx = fx.open();
    let nested = fx.root.join(".wt/feature");
    idx.set_scope(vec![nested.clone()], Vec::new());
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "inner", SymbolFilter::All), ["inner"]);

    fx.write(".gitignore", ".wt/\nother/\n");
    idx.ignore_rules_changed(std::slice::from_ref(&fx.root));
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "inner", SymbolFilter::All), ["inner"]);
    assert_eq!(symbols(&idx, "outer", SymbolFilter::All), ["outer"]);

    // Rules that change in both at once apply to both.
    fx.write(".gitignore", ".wt/\nsrc/\n");
    fx.write(".wt/feature/.gitignore", "gen/\n");
    idx.ignore_rules_changed(&[fx.root.clone(), nested.clone()]);
    assert!(idx.wait_idle(WAIT));
    assert!(symbols(&idx, "outer", SymbolFilter::All).is_empty());
    assert!(symbols(&idx, "made", SymbolFilter::All).is_empty());
    assert_eq!(symbols(&idx, "inner", SymbolFilter::All), ["inner"]);
}

#[test]
fn replaced_subfolder_goes_while_a_content_root_nested_beside_it_stays() {
    let fx = Fixture::new(&[
        ("a/x.txt", "x"),
        ("a/b/old.txt", "o"),
        ("a/.ignore", "gen/\n"),
        ("a/gen/G.java", "class G {}\n"),
    ]);
    let idx = fx.open();
    idx.set_scope(vec![fx.root.join("a/gen")], vec!["**/node_modules".into(), "**/target".into()]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(symbols(&idx, "G", SymbolFilter::Types), ["G"], "a/gen is a content root of its own");
    std::fs::rename(fx.root.join("a/b"), fx.root.join("a/b2")).unwrap();
    std::fs::create_dir(fx.root.join("a/b")).unwrap();
    // Windows reports the parent folder as modified.
    idx.update(&[fx.root.join("a")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(&idx, &fx.root, "old.txt"), ["a/b2/old.txt"]);
    assert_eq!(named(&idx, &fx.root, "G.java"), ["a/gen/G.java"]);
    assert_eq!(symbols(&idx, "G", SymbolFilter::Types), ["G"]);
}

/// Files that keep their display path across a scope change keep their folder counts, so a
/// count can stay above what is there; such a folder pays one pass over the index, not one per event.
#[test]
fn a_folder_with_a_wrong_count_costs_one_pass_only() {
    let fx = Fixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let one = fx._dir.path().join("one");
    std::fs::create_dir_all(one.join("lib/src/deep")).unwrap();
    std::fs::write(one.join("lib/src/deep/x.txt"), "x").unwrap();
    std::fs::write(one.join("lib/src/deep/k.txt"), "k").unwrap();
    let one = ide_core::canonicalize(one).unwrap();
    let member = || IndexRoots { include_root: false, folders: vec![one.join("lib")], ..Default::default() };
    let idx = fx.open();
    idx.set_scope(member(), Vec::new());
    assert!(idx.wait_idle(WAIT));
    idx.set_scope(IndexRoots { include_root: false, folders: vec![one.clone()], ..Default::default() }, Vec::new());
    assert!(idx.wait_idle(WAIT));
    let x = one.join("lib/src/deep/x.txt");
    std::fs::write(&x, "changed content").unwrap();
    idx.update(std::slice::from_ref(&x), &[]);
    assert!(idx.wait_idle(WAIT));
    std::fs::remove_file(&x).unwrap();
    idx.update(&[], &[x]);
    assert!(idx.wait_idle(WAIT));
    idx.set_scope(member(), Vec::new());
    assert!(idx.wait_idle(WAIT));
    let src = one.join("lib/src");
    let mut passes = Vec::new();
    for n in 0..2 {
        let new = src.join(format!("new{n}.txt"));
        std::fs::write(&new, "n").unwrap();
        let scans = idx.shared.data.read().key_scans();
        idx.update(&[src.clone(), new], &[]);
        assert!(idx.wait_idle(WAIT));
        passes.push(idx.shared.data.read().key_scans() - scans);
    }
    assert_eq!(passes, [1, 0]);
    assert_eq!(named(&idx, &one, "k.txt"), ["lib/src/deep/k.txt"]);
    assert_eq!(named(&idx, &one, "new0.txt"), ["lib/src/new0.txt"]);
    assert_eq!(named(&idx, &one, "new1.txt"), ["lib/src/new1.txt"]);

    std::fs::remove_dir_all(&src).unwrap();
    std::fs::create_dir_all(src.join("deep")).unwrap();
    idx.update(&[src], &[]);
    assert!(idx.wait_idle(WAIT));
    assert!(named(&idx, &one, "k.txt").is_empty());
}

#[test]
fn a_folder_replaced_twice_drops_its_old_files_both_times() {
    let fx = replaced_folder_fixture();
    let idx = fx.open();
    assert_replaced_folder_drops_old_files(&fx, &idx);
    fx.write("a/b/n.txt", "n");
    idx.update(&[fx.root.join("a/b/n.txt")], &[]);
    assert!(idx.wait_idle(WAIT));
    std::fs::rename(fx.root.join("a"), fx.root.join("a3")).unwrap();
    std::fs::create_dir_all(fx.root.join("a/b")).unwrap();
    idx.update(&[fx.root.join("a"), fx.root.join("a3")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(&idx, &fx.root, "n.txt"), ["a3/b/n.txt"]);
}

#[test]
fn replaced_folder_now_a_file_drops_descendants() {
    let fx = replaced_folder_fixture();
    let idx = fx.open();
    std::fs::remove_dir_all(fx.root.join("a")).unwrap();
    idx.update(&[fx.write("a", "file")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(&idx, &fx.root, "x.txt"), Vec::<String>::new());
    assert_eq!(named(&idx, &fx.root, "a"), ["a"]);
    assert_eq!(idx.status().files, 2);
}

#[cfg(unix)]
#[test]
fn replaced_folder_now_a_symlink_drops_descendants() {
    let fx = replaced_folder_fixture();
    let idx = fx.open();
    let dir = fx.root.join("a");
    std::fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(fx.root.join("keep"), &dir).unwrap();
    idx.update(&[dir], &[]);
    assert!(idx.wait_idle(WAIT));
    assert_eq!(named(&idx, &fx.root, "x.txt"), Vec::<String>::new());
    assert_eq!(named(&idx, &fx.root, "k.txt"), ["keep/k.txt"]);
    assert_eq!(idx.status().files, 1);
}

#[test]
fn replaced_file_now_a_folder_drops_the_file() {
    let fx = Fixture::new(&[("a", "old")]);
    let idx = fx.open();
    std::fs::remove_file(fx.root.join("a")).unwrap();
    fx.write("a/new.txt", "new");
    idx.update(&[fx.root.join("a")], &[]);
    assert!(idx.wait_idle(WAIT));
    assert!(named(&idx, &fx.root, "a").is_empty());
    assert_eq!(named(&idx, &fx.root, "new.txt"), ["a/new.txt"]);
    assert_eq!(idx.status().files, 1);
}

#[test]
fn disk_changes_lists_what_the_index_has_not_seen() {
    let f = Fixture::new(&[
        ("src/service/Kept.java", "class Kept {}"),
        ("src/service/Edited.java", "class Edited {}"),
        ("src/service/Gone.java", "class Gone {}"),
        ("src/other/Elsewhere.java", "class Elsewhere {}"),
        (".gitignore", "*.log\n"),
    ]);
    let idx = f.open();
    // Changes whose watcher events were dropped: nothing told the index.
    let created = f.write("src/service/capitalisation/Added.java", "class Added {}");
    let edited = f.write("src/service/Edited.java", "class Edited { int longer; }");
    let gone = f.root.join("src/service/Gone.java");
    std::fs::remove_file(&gone).unwrap();
    f.write("src/service/debug.log", "ignored");
    f.write("src/service/target/Built.java", "excluded");
    f.write("src/other/Unselected.java", "class Unselected {}");

    let changes = idx.disk_changes(&[f.root.join("src/service")]);
    assert_eq!(changes, DiskChanges { created: vec![created.clone()], modified: vec![edited], removed: vec![gone] });

    // A file names itself; a path outside the project names nothing.
    assert_eq!(idx.disk_changes(std::slice::from_ref(&created)).created, vec![created.clone()]);
    assert!(idx.disk_changes(&[std::env::temp_dir()]).is_empty());

    // Once the index hears of them (the watcher reports them), nothing is left to find.
    idx.update(&[created, f.root.join("src/service/Edited.java")], &[f.root.join("src/service/Gone.java")]);
    assert!(idx.wait_idle(WAIT));
    assert!(idx.disk_changes(&[f.root.join("src/service")]).is_empty());
}

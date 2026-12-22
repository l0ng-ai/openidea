//! A warm start allocates per file, not per symbol, and holds little more while it hydrates than
//! it keeps. Allocations of the whole process are counted, so this is one test.

use ide_core::{IdeEvent, NullSink, SharedSink};
use ide_index::ProjectIndex;
use ide_language::{LanguageRegistry, Syntax};
use std::alloc::{GlobalAlloc, Layout, System};
use std::fmt::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);

fn grow(by: usize) {
    let live = LIVE.fetch_add(by, Relaxed) + by;
    PEAK.fetch_max(live, Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        ALLOCATIONS.fetch_add(1, Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        ALLOCATIONS.fetch_add(1, Relaxed);
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if new_size >= layout.size() {
            grow(new_size - layout.size());
        } else {
            LIVE.fetch_sub(layout.size() - new_size, Relaxed);
        }
        ALLOCATIONS.fetch_add(1, Relaxed);
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

const FILES: usize = 100;
const METHODS: usize = 400;
const SYMBOLS: usize = FILES * METHODS;
/// The walk, the listing and the entry of one file, and a share of what opening a project costs.
const ALLOCATIONS_PER_FILE: usize = 60;
/// Live bytes at the highest point of the warm start, over those it keeps: the encoded and the
/// decoded snapshot beside the tables being built.
const PEAK_OVER_KEPT: f64 = 2.5;
const WAIT: Duration = Duration::from_secs(120);

/// A scan reports an "Indexing" task; a warm start reports none.
#[derive(Default)]
struct Scanned(AtomicBool);

impl ide_core::EventSink for Scanned {
    fn emit(&self, event: IdeEvent) {
        if matches!(event, IdeEvent::Task { .. }) {
            self.0.store(true, Relaxed);
        }
    }
}

fn open(root: &Path, cache: &Path, languages: &Arc<LanguageRegistry>, sink: SharedSink) -> Arc<ProjectIndex> {
    let index = ProjectIndex::open(
        root,
        cache,
        Vec::<PathBuf>::new(),
        vec![],
        languages.clone(),
        Arc::new(Syntax::new()),
        sink,
    )
    .unwrap();
    assert!(index.wait_idle(WAIT), "indexing did not finish");
    index
}

#[test]
fn a_warm_start_allocates_per_file_and_peaks_near_what_it_keeps() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    let cache = dir.path().join("cache");
    for i in 0..FILES {
        let folder = root.join(format!("module{}", i % 10));
        std::fs::create_dir_all(&folder).unwrap();
        let mut text = format!("pub struct Repository{i};\nimpl Repository{i} {{\n");
        for k in 1..METHODS - 1 {
            writeln!(text, "    pub fn find_by_identifier_{k}(&self) {{}}").unwrap();
        }
        text.push_str("}\n");
        std::fs::write(folder.join(format!("repository{i}.rs")), text).unwrap();
    }
    let languages = Arc::new(LanguageRegistry::load(None).unwrap());

    let first = open(&root, &cache, &languages, Arc::new(NullSink));
    assert!(first.status().symbols as usize >= SYMBOLS - FILES, "{}", first.status().symbols);
    let symbols = first.status().symbols;
    // Without the sidecar, a start reads the recent files from the database.
    first.mark_recent(&root.join("module0/repository0.rs"));
    let deadline = Instant::now() + WAIT;
    while !(cache.join("index.snapshot").is_file() && cache.join("recent.snapshot").is_file()) {
        assert!(Instant::now() < deadline, "no snapshot was written");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(first.wait_idle(WAIT));
    drop(first);

    let sink = Arc::new(Scanned::default());
    let (before, allocations) = (LIVE.load(Relaxed), ALLOCATIONS.load(Relaxed));
    PEAK.store(before, Relaxed);
    let warm = open(&root, &cache, &languages, sink.clone());
    let allocations = ALLOCATIONS.load(Relaxed) - allocations;
    let peak = PEAK.load(Relaxed) - before;
    let kept = LIVE.load(Relaxed) - before;

    assert!(!sink.0.load(Relaxed), "the second start scanned instead of loading the snapshot");
    assert_eq!(warm.status().symbols, symbols);
    let ratio = peak as f64 / kept as f64;
    println!("{symbols} symbols in {FILES} files: {allocations} allocations, peak {peak}, kept {kept} ({ratio:.2}x)");
    assert!(
        allocations < FILES * ALLOCATIONS_PER_FILE,
        "{allocations} allocations for {FILES} files and {symbols} symbols"
    );
    assert!(ratio < PEAK_OVER_KEPT, "peak {peak} bytes is {ratio:.2} times the {kept} kept");
}

//! What the symbol table holds for each symbol. Allocations of the whole process are counted, so
//! this is one test.

use ide_index::bench_support::{SyntheticIndex, hydrate_snapshot};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if new_size >= layout.size() {
            LIVE.fetch_add(new_size - layout.size(), Relaxed);
        } else {
            LIVE.fetch_sub(layout.size() - new_size, Relaxed);
        }
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

const FILES: usize = 5_000;
const CLASSES: usize = 2;
const METHODS: usize = 9;
const SYMBOLS: usize = FILES * CLASSES * (METHODS + 1);
/// Names (15.7 bytes a symbol here), bases (0.5) and each class's name once as a container (1.4);
/// a copy of the container for every member adds 10.9.
const TEXT_PER_SYMBOL: f64 = 18.0;
/// The fixed columns (42 bytes), that text, and an entry for the one symbol in twenty with a base.
/// A base and a flavor slot on every symbol add 9.
const LIVE_PER_SYMBOL: f64 = 62.0;

/// The bytes `build` leaves allocated, and the index.
fn live(build: impl FnOnce() -> SyntheticIndex) -> (usize, SyntheticIndex) {
    let before = LIVE.load(Relaxed);
    let index = build();
    (LIVE.load(Relaxed) - before, index)
}

#[test]
fn symbols_cost_what_their_columns_and_text_hold() {
    let cache = tempfile::tempdir().unwrap();
    let empty_cache = tempfile::tempdir().unwrap();
    let (empty, empty_index) = live(|| SyntheticIndex::with_classes(FILES, 0, 0));
    let (full, index) = live(|| SyntheticIndex::with_classes(FILES, CLASSES, METHODS));
    assert_eq!(index.symbol_count() as usize, SYMBOLS);
    empty_index.save_snapshot(empty_cache.path());
    index.save_snapshot(cache.path());
    let (empty_warm, _a) = live(|| hydrate_snapshot(empty_cache.path()));
    let (full_warm, warm) = live(|| hydrate_snapshot(cache.path()));
    assert_eq!(warm.symbol_count() as usize, SYMBOLS);

    for (label, index, bytes) in [("cold", &index, full - empty), ("warm", &warm, full_warm - empty_warm)] {
        let per_symbol = |n: usize| n as f64 / SYMBOLS as f64;
        println!("{label}: {SYMBOLS} symbols, {bytes} live bytes, {:.2} per symbol", per_symbol(bytes));
        assert!(per_symbol(bytes) < LIVE_PER_SYMBOL, "{label}: {} bytes a symbol", per_symbol(bytes));
        for (column, bytes) in index.symbol_column_bytes() {
            println!("{label}:   {column}: {bytes} bytes, {:.2} per symbol", per_symbol(bytes));
            if column == "text" {
                assert!(per_symbol(bytes) < TEXT_PER_SYMBOL, "{label}: {} bytes of text a symbol", per_symbol(bytes));
            }
        }
    }
}

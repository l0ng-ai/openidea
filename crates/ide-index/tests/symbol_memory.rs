//! What the symbol table holds for each symbol. Allocations of the whole process are counted, so
//! this is one test.

mod common;

use common::live;
use ide_index::bench_support::{SyntheticIndex, hydrate_snapshot};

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

#[test]
fn symbols_cost_what_their_columns_and_text_hold() {
    let cache = tempfile::tempdir().unwrap();
    let empty_cache = tempfile::tempdir().unwrap();
    let (empty, _, empty_index) = live(|| SyntheticIndex::with_classes(FILES, 0, 0));
    let (full, _, index) = live(|| SyntheticIndex::with_classes(FILES, CLASSES, METHODS));
    assert_eq!(index.symbol_count() as usize, SYMBOLS);
    empty_index.save_snapshot(empty_cache.path());
    index.save_snapshot(cache.path());
    let (empty_warm, _, _a) = live(|| hydrate_snapshot(empty_cache.path()));
    let (full_warm, _, warm) = live(|| hydrate_snapshot(cache.path()));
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

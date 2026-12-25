//! What the index holds for each file that has no symbols. Allocations of the whole process are
//! counted, so this is one test.

mod common;

use common::live;
use ide_index::bench_support::{SyntheticIndex, hydrate_snapshot};

const FILES: usize = 100_000;
/// 2% above what a file holds when the name table holds slots and hashes instead of names.
const BYTES_PER_FILE: f64 = 293.8;
const BLOCKS_PER_FILE: f64 = 1.35;

#[test]
fn files_cost_what_their_rows_and_tables_hold() {
    let cache = tempfile::tempdir().unwrap();
    let (cold_bytes, cold_blocks, index) = live(|| {
        let mut index = SyntheticIndex::new(FILES, 0);
        index.shrink();
        index
    });
    assert_eq!(index.file_count() as usize, FILES);
    index.save_snapshot(cache.path());
    let (warm_bytes, warm_blocks, warm) = live(|| hydrate_snapshot(cache.path()));
    assert_eq!(warm.file_count() as usize, FILES);

    for (label, bytes, blocks) in [("cold", cold_bytes, cold_blocks), ("warm", warm_bytes, warm_blocks)] {
        let per_file = |n: usize| n as f64 / FILES as f64;
        println!(
            "{label}: {bytes} live bytes in {blocks} blocks, {:.1} and {:.2} per file",
            per_file(bytes),
            per_file(blocks)
        );
        assert!(per_file(bytes) < BYTES_PER_FILE, "{label}: {} bytes a file", per_file(bytes));
        assert!(per_file(blocks) < BLOCKS_PER_FILE, "{label}: {} blocks a file", per_file(blocks));
    }
}

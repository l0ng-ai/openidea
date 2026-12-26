//! `cargo bench -p ide-index`: fuzzy file / symbol queries over a synthetic
//! 100k-file project (Search Everywhere budget: first results < 50 ms).

use criterion::{BatchSize, Criterion, black_box, criterion_group, criterion_main};
use ide_index::SymbolFilter;
use ide_index::bench_support::{SyntheticIndex, class_files, hydrate_snapshot, namesakes, project_with};
use std::cell::RefCell;
use std::path::{Path, PathBuf};

fn bench(c: &mut Criterion) {
    let mut index = SyntheticIndex::new(100_000, 10);
    assert_eq!(index.file_count(), 100_000);

    let mut g = c.benchmark_group("index_100k");
    g.sample_size(20);
    for q in ["ordcon", "src/user", "PaymentService", "zzzz", "a"] {
        g.bench_function(format!("find_files/{q}"), |b| b.iter(|| black_box(index.find_files(q, 50).len())));
    }
    for q in ["util", "src/ui", "a"] {
        g.bench_function(format!("find_dirs/{q}"), |b| b.iter(|| black_box(index.find_dirs(q, 50).len())));
    }
    for q in ["OCo", "invoiceRepo", "renderView", "q"] {
        g.bench_function(format!("find_symbols/{q}"), |b| {
            b.iter(|| black_box(index.find_symbols(q, SymbolFilter::All, 50).len()))
        });
    }
    g.bench_function("find_symbols_types/UsSe", |b| {
        b.iter(|| black_box(index.find_symbols("UsSe", SymbolFilter::Types, 50).len()))
    });
    let reply_names: Vec<String> = (0..50)
        .map(|i| if i % 5 == 0 { format!("orderService{}", i % 10) } else { format!("MissingSymbolName{i}") })
        .collect();
    let bench_root = std::path::Path::new("/bench");
    let sub_root = std::path::Path::new("/bench/src/core");
    g.bench_function("symbols_named_any/50_root", |b| {
        b.iter(|| black_box(index.symbols_named_any(&reply_names, bench_root, 50).len()))
    });
    g.bench_function("symbols_named_any/50_subdir", |b| {
        b.iter(|| black_box(index.symbols_named_any(&reply_names, sub_root, 50).len()))
    });
    g.bench_function("symbols_named_within/1_root", |b| {
        b.iter(|| black_box(index.symbols_named_within("orderService0", None, &[bench_root.to_path_buf()], 50).len()))
    });
    let cache = tempfile::tempdir().unwrap();
    index.save_snapshot(cache.path());
    let hydrated = hydrate_snapshot(cache.path());
    assert_eq!((hydrated.file_count(), hydrated.symbol_count()), (index.file_count(), index.symbol_count()));
    drop(hydrated);
    g.bench_function("hydrate_snapshot", |b| b.iter_with_large_drop(|| hydrate_snapshot(cache.path())));
    g.bench_function("save_snapshot", |b| b.iter(|| index.save_snapshot(cache.path())));
    index.compact_symbols();
    assert_eq!(index.symbol_count(), 1_000_000);
    g.bench_function("compact_symbols", |b| b.iter(|| index.compact_symbols()));
    g.finish();

    // 100k symbols, most of them members of a class.
    let mut g = c.benchmark_group("class_symbols_100k");
    g.sample_size(20);
    assert_eq!(SyntheticIndex::insert_all(class_files(5_000, 2, 9)).symbol_count(), 100_000);
    g.bench_function("insert", |b| {
        b.iter_batched(|| class_files(5_000, 2, 9), SyntheticIndex::insert_all, BatchSize::LargeInput)
    });
    let mut index = SyntheticIndex::with_classes(5_000, 2, 9);
    let cache = tempfile::tempdir().unwrap();
    index.save_snapshot(cache.path());
    let hydrated = hydrate_snapshot(cache.path());
    assert_eq!((hydrated.file_count(), hydrated.symbol_count()), (index.file_count(), index.symbol_count()));
    drop(hydrated);
    g.bench_function("save_snapshot", |b| b.iter(|| index.save_snapshot(cache.path())));
    index.compact_symbols();
    assert_eq!(index.symbol_count(), 100_000);
    g.bench_function("compact_symbols", |b| b.iter(|| index.compact_symbols()));
    let columns = index.symbol_column_bytes();
    index.insert(class_files(5_000, 2, 9));
    assert_eq!(index.symbol_column_bytes(), columns, "unchanged files are not written again");
    g.bench_function("reinsert", |b| {
        b.iter_batched(|| class_files(5_000, 2, 9), |files| index.insert(files), BatchSize::LargeInput)
    });
    let classes = index.inheritance();
    assert_eq!((classes.len(), classes.iter().filter(|c| !c.bases.is_empty()).count()), (10_000, 5_000));
    drop(classes);
    g.bench_function("inheritance", |b| b.iter_with_large_drop(|| index.inheritance()));
    g.finish();
}

/// The operations on files themselves, over 100k of them and 1,000 more that share a name.
fn files(c: &mut Criterion) {
    let mut all = class_files(100_000, 1, 0);
    all.append(namesakes("mod.rs", 1_000));
    let every = || all.copy_where(|_| true);

    let mut g = c.benchmark_group("files_100k");
    g.sample_size(10);
    assert_eq!(SyntheticIndex::insert_all(every()).file_count(), 101_000);
    g.bench_function("insert", |b| b.iter_batched(every, SyntheticIndex::insert_all, BatchSize::LargeInput));
    // Each removal starts from the whole index: what it took is put back outside the timing.
    let index = RefCell::new(SyntheticIndex::insert_all(every()));
    // 1,000 files. Every second one shares its name with a file that stays.
    let spread = all.copy_where(|i| i < 100_000 && i.is_multiple_of(100));
    let paths: Vec<PathBuf> = spread.paths().map(Path::to_path_buf).collect();
    for path in paths.iter().step_by(2) {
        index.borrow_mut().insert(namesakes(path.file_name().unwrap().to_str().unwrap(), 1));
    }
    assert_eq!((paths.len(), index.borrow_mut().remove(&paths)), (1_000, 1_000));
    g.bench_function("remove", |b| {
        b.iter_batched(
            || index.borrow_mut().insert(spread.copy_where(|_| true)),
            |()| index.borrow_mut().remove(&paths),
            BatchSize::PerIteration,
        )
    });
    index.borrow_mut().insert(spread);

    g.sample_size(20);
    let index = index.into_inner();
    assert_eq!(index.file_count(), 101_500);
    // A tenth of the lookups miss.
    let lookups: Vec<PathBuf> = paths
        .iter()
        .enumerate()
        .map(|(i, path)| if i % 10 == 0 { path.with_extension("gone") } else { path.clone() })
        .collect();
    let dir = tempfile::tempdir().unwrap();
    let project = project_with(every(), dir.path());
    let names: Vec<&str> = lookups.iter().map(|path| path.file_name().unwrap().to_str().unwrap()).collect();
    let named = || {
        let unique: usize = names.iter().map(|name| project.files_named(name).len()).sum();
        (unique, project.files_named("mod.rs").len())
    };
    assert_eq!(named(), (900, 1_000));
    g.bench_function("files_named", |b| b.iter(|| black_box(named())));
    g.finish();
}

criterion_group!(benches, bench, files);
criterion_main!(benches);

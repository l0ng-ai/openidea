//! `cargo bench -p ide-index --bench startup`: open a 20k-file project and
//! wait for the index to become idle, with a persisted index (the full warm-start
//! path: columnar snapshot, directory/file manifest, lazy redb) and with an empty
//! cache (the first scan and its writes).

use criterion::{BatchSize, Criterion, black_box, criterion_group, criterion_main};
use ide_core::NullSink;
use ide_index::ProjectIndex;
use ide_language::{LanguageRegistry, Syntax};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const FILES: usize = 20_000;

fn project(root: &Path) {
    for i in 0..FILES {
        let dir = root.join(format!("mod{}/src", i % 50));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("File{i}.rs")), format!("fn symbol{i}() {{}}\n")).unwrap();
    }
}

fn bench(c: &mut Criterion) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let cache = tmp.path().join("cache");
    project(&root);

    let languages = Arc::new(LanguageRegistry::load(None).unwrap());
    let syntax = Arc::new(Syntax::new());
    let open = |cache: &Path| {
        ProjectIndex::open(
            &root,
            cache,
            Vec::<PathBuf>::new(),
            vec![],
            languages.clone(),
            syntax.clone(),
            Arc::new(NullSink),
        )
        .unwrap()
    };
    let first = open(&cache);
    assert!(first.wait_idle(Duration::from_secs(30)));
    drop(first);

    let mut group = c.benchmark_group("startup_20k");
    group.sample_size(10);
    group.bench_function("reopen_wait_idle", |b| {
        b.iter(|| {
            let index = open(&cache);
            assert!(index.wait_idle(Duration::from_secs(30)));
            black_box(index.status().files)
        })
    });
    group.bench_function("open_cold_wait_idle", |b| {
        b.iter_batched(
            || tempfile::tempdir().unwrap(),
            |empty| {
                // Idle only after the scan has written the database and the snapshot.
                let index = open(empty.path());
                assert!(index.wait_idle(Duration::from_secs(30)));
                black_box(index.status().files);
                // Returned so that closing the index and removing the cache are not timed.
                (index, empty)
            },
            BatchSize::PerIteration,
        )
    });
    group.finish();
}

criterion_group! {
    name = benches;
    config = Criterion::default().measurement_time(Duration::from_secs(3));
    targets = bench
}
criterion_main!(benches);

//! `cargo bench -p ide-vfs`: the natural order of file names on one thread, and a directory
//! listing that sorts with it.

use criterion::{BatchSize, Criterion, black_box, criterion_group, criterion_main};
use ide_vfs::{natural_cmp, read_dir};

struct Lcg(u64);
impl Lcg {
    fn next(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) as usize % n
    }
}

fn shuffled(mut names: Vec<String>) -> Vec<String> {
    let mut rng = Lcg(7);
    for i in (1..names.len()).rev() {
        names.swap(i, rng.next(i + 1));
    }
    names
}

fn numbered(count: usize) -> Vec<String> {
    shuffled((0..count).map(|i| format!("IMG_{i:05}.jpg")).collect())
}

/// Identifiers as source folders hold them: shared prefixes, mixed case, few digits.
fn source_names(count: usize) -> Vec<String> {
    const WORDS: &[&str] = &[
        "User", "Order", "Payment", "Account", "Invoice", "Session", "Report", "Catalog", "Token", "Config", "Audit",
        "Search", "Cart", "Mail", "Route", "Cache",
    ];
    const KINDS: &[&str] = &["Service", "Controller", "Repository", "Handler", "Factory", "Mapper"];
    let names = (0..count).map(|i| {
        let a = WORDS[i % WORDS.len()];
        let b = WORDS[(i / WORDS.len()) % WORDS.len()];
        let kind = KINDS[(i / (WORDS.len() * WORDS.len())) % KINDS.len()];
        let round = i / (WORDS.len() * WORDS.len() * KINDS.len());
        let v = if round < 4 { String::new() } else { format!("V{}", round - 3) };
        match round % 4 {
            0 => format!("{a}{b}{kind}{v}Impl.java"),
            1 => format!("{}_{}_{}{v}_test.go", a.to_lowercase(), b.to_lowercase(), kind.to_lowercase()),
            2 => format!("{}-{}-{}{v}.ts", a.to_lowercase(), b.to_lowercase(), kind.to_lowercase()),
            _ => format!("{a}{b}{kind}{v}.cs"),
        }
    });
    shuffled(names.collect())
}

fn unicode_names(count: usize) -> Vec<String> {
    const WORDS: &[&str] = &[
        "测试",
        "数据",
        "用户",
        "订单",
        "配置",
        "Éléphant",
        "éclair",
        "Über",
        "naïve",
        "Ångström",
        "Ærø",
        "façade",
        "Straße",
        "Σίγμα",
        "Привет",
        "İstanbul",
    ];
    let names = (0..count).map(|i| {
        let a = WORDS[i % WORDS.len()];
        let b = WORDS[(i / WORDS.len()) % WORDS.len()];
        format!("{a}{b}_{}.txt", i / (WORDS.len() * WORDS.len()))
    });
    shuffled(names.collect())
}

fn sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort_by(|a, b| natural_cmp(a, b));
    names
}

fn bench_sort(c: &mut Criterion) {
    let cases = [
        ("numbered_10k", numbered(10_000), 100),
        ("numbered_100k", numbered(100_000), 20),
        ("source_names_10k", source_names(10_000), 100),
        ("unicode_10k", unicode_names(10_000), 100),
    ];
    let mut group = c.benchmark_group("vfs/natural_sort");
    for (id, names, samples) in cases {
        let mut unique = sorted(names.clone());
        unique.dedup();
        assert_eq!(unique.len(), names.len(), "{id}: names must be distinct");
        assert_ne!(unique, names, "{id}: input must not already be sorted");
        group.sample_size(samples);
        group.bench_function(id, |b| {
            b.iter_batched(|| names.clone(), |names| sorted(black_box(names)), BatchSize::LargeInput)
        });
    }
    group.finish();
}

fn bench_read_dir(c: &mut Criterion) {
    let dir = tempfile::tempdir().unwrap();
    // Created shuffled: some file systems list in creation order.
    for name in numbered(10_000) {
        std::fs::File::create(dir.path().join(name)).unwrap();
    }
    let listed = read_dir(dir.path(), &[]).unwrap();
    assert_eq!(listed.len(), 10_000);
    assert_eq!(listed[0].name, "IMG_00000.jpg");
    assert_eq!(listed[9_999].name, "IMG_09999.jpg");

    c.bench_function("vfs/read_dir/numbered_10k", |b| b.iter(|| read_dir(black_box(dir.path()), &[]).unwrap()));
}

criterion_group!(benches, bench_sort, bench_read_dir);
criterion_main!(benches);

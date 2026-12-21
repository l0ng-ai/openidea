//! Queue-to-filter comparisons without OS delivery: correctness, and one limit on a batch's cost.

use super::*;
use notify::event::{CreateKind, Flag, RemoveKind};

fn compare_batches(left: &FsBatch, right: &FsBatch) {
    assert_eq!(
        (
            &left.created,
            &left.modified,
            &left.removed,
            &left.vcs,
            &left.excluded_dirs,
            &left.ignored,
            &left.ignored_changes,
            &left.ignore_rules,
            left.rescan.is_some()
        ),
        (
            &right.created,
            &right.modified,
            &right.removed,
            &right.vcs,
            &right.excluded_dirs,
            &right.ignored,
            &right.ignored_changes,
            &right.ignore_rules,
            right.rescan.is_some()
        )
    );
}

// Preserve the pre-change queue and drain operation for the comparison.
fn original(input: &[Event], filter: &EventFilter) -> (usize, FsBatch) {
    let mut queue = Vec::new();
    for event in input {
        queue.push((event.clone(), Instant::now()));
    }
    let retained = queue.len();
    let events: Vec<Event> = std::mem::take(&mut queue).into_iter().map(|(event, _)| event).collect();
    (retained, filter.batch(&events))
}

fn compact(input: &[Event], filter: &EventFilter) -> (usize, FsBatch) {
    let mut queue = PendingEvents::default();
    for event in input {
        let mut changes = QueuedChanges::default();
        queue_changes(filter, event, &mut changes);
        queue.add(changes, Instant::now());
    }
    let queued = queue.changes.values().map(Vec::len).sum::<usize>();
    (queued, filter.batch(&queue.into_events()))
}

fn event(kind: EventKind, root: &Path, rel: &str) -> Event {
    Event::new(kind).add_path(root.join(rel))
}

fn modify(root: &Path, n: usize) -> Event {
    event(EventKind::Modify(ModifyKind::Any), root, &format!("src/{n}.rs"))
}

fn fixture(files: usize) -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    for dir in ["src", "excluded", ".git/info", "renamed"] {
        std::fs::create_dir_all(tmp.path().join(dir)).unwrap();
    }
    std::fs::write(tmp.path().join(".gitignore"), "*.ignored\n").unwrap();
    std::fs::write(tmp.path().join("file.ignored"), "x").unwrap();
    for n in 0..files {
        std::fs::write(tmp.path().join(format!("src/{n}.rs")), "x").unwrap();
        if n % 8 == 4 {
            std::fs::write(tmp.path().join(format!("excluded/{n}.js")), "x").unwrap();
        }
    }
    tmp
}

fn cases(root: &Path, count: usize) -> Vec<(&'static str, Vec<Event>)> {
    let repeated = vec![modify(root, 0); count];
    let distinct = (0..count).map(|n| modify(root, n)).collect();
    let interleaved = (0..count).map(|n| modify(root, n % 2)).collect();
    let pairs = (0..count).map(|n| modify(root, n / 2)).collect();
    let runs = (0..count).map(|n| modify(root, n / 10)).collect();
    let mixed = (0..count)
        .map(|n| match n % 8 {
            0 | 1 => modify(root, n / 8),
            2 => event(EventKind::Create(CreateKind::File), root, &format!("src/{}.rs", n / 8)),
            3 => event(EventKind::Remove(RemoveKind::File), root, &format!("gone/{n}.rs")),
            4 => event(EventKind::Create(CreateKind::File), root, &format!("excluded/{n}.js")),
            5 => event(EventKind::Remove(RemoveKind::File), root, &format!("excluded/{n}.js")),
            6 => event(EventKind::Modify(ModifyKind::Any), root, "file.ignored"),
            _ => event(EventKind::Modify(ModifyKind::Any), root, ".git/HEAD"),
        })
        .collect();
    vec![
        ("repeated", repeated),
        ("distinct", distinct),
        ("interleaved", interleaved),
        ("pairs", pairs),
        ("runs10", runs),
        ("mixed", mixed),
    ]
}

fn pair(input: &[Event], root: &Path, warm: bool, reverse: bool) -> (usize, usize) {
    let excludes = vec!["excluded".to_owned()];
    let a = EventFilter::new(root.to_path_buf(), &excludes);
    let b = EventFilter::new(root.to_path_buf(), &excludes);
    if warm {
        compare_batches(&a.batch(input), &b.batch(input));
    }
    let (a_retained, a_batch, b_retained, b_batch) = if reverse {
        let (b_retained, b_batch) = compact(input, &b);
        let (a_retained, a_batch) = original(input, &a);
        (a_retained, a_batch, b_retained, b_batch)
    } else {
        let (a_retained, a_batch) = original(input, &a);
        let (b_retained, b_batch) = compact(input, &b);
        (a_retained, a_batch, b_retained, b_batch)
    };
    compare_batches(&a_batch, &b_batch);
    (a_retained, b_retained)
}

#[test]
fn pipeline_comparison_preserves_batches_and_rule_changes() {
    let tmp = fixture(32);
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    for (name, input) in cases(&root, 32) {
        for warm in [false, true] {
            for reverse in [false, true] {
                let (old, new) = pair(&input, &root, warm, reverse);
                assert_eq!(old, 32);
                // The queue holds exactly one merged change per distinct changed path;
                // the batch `pair` already checked is identical to the un-coalesced one.
                let filter = EventFilter::new(root.clone(), &["excluded".to_owned()]);
                let mut queued = PendingEvents::default();
                for event in &input {
                    let mut changes = QueuedChanges::default();
                    queue_changes(&filter, event, &mut changes);
                    queued.add(changes, Instant::now());
                }
                assert_eq!(new, queued.changes.values().map(Vec::len).sum::<usize>(), "{name}");
            }
        }
    }
    let mut special = vec![
        modify(&root, 0).set_flag(Flag::Rescan),
        modify(&root, 0).set_flag(Flag::Rescan),
        modify(&root, 0).set_tracker(1),
        modify(&root, 0).set_tracker(2),
        modify(&root, 0).set_process_id(1),
        modify(&root, 0).set_process_id(2),
        modify(&root, 0).add_path(root.join("src/1.rs")),
    ];
    for mode in [RenameMode::Both, RenameMode::From, RenameMode::To] {
        let rename = event(EventKind::Modify(ModifyKind::Name(mode)), &root, "old.rs");
        special.push(if mode == RenameMode::Both { rename.add_path(root.join("src/0.rs")) } else { rename });
    }
    let (old, new) = pair(&special, &root, true, false);
    assert_eq!(old, special.len());
    // Attributes no longer keep identical paths apart: one merged change per path.
    let mut queued = QueuedChanges::default();
    let filter = EventFilter::new(root.clone(), &[]);
    for event in &special {
        queue_changes(&filter, event, &mut queued);
    }
    assert_eq!(new, queued.paths.values().map(Vec::len).sum::<usize>());
    for rule in [".gitignore", ".ignore", ".git/info/exclude"] {
        let tmp = fixture(1);
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(root.join(".gitignore"), "").unwrap();
        std::fs::write(root.join(rule), "").unwrap();
        let a = EventFilter::new(root.clone(), &[]);
        let b = EventFilter::new(root.clone(), &[]);
        let touch = event(EventKind::Modify(ModifyKind::Any), &root, "file.ignored");
        for filter in [&a, &b] {
            assert_eq!(filter.batch(std::slice::from_ref(&touch)).modified, vec![root.join("file.ignored")]);
        }
        std::fs::write(root.join(rule), "*.ignored\n").unwrap();
        let change = event(EventKind::Modify(ModifyKind::Any), &root, rule);
        let input = [touch.clone(), touch, change.clone(), change];
        let (_, old) = original(&input, &a);
        let (_, new) = compact(&input, &b);
        compare_batches(&old, &new);
        assert_eq!(new.ignored, vec![root.join("file.ignored")]);
        assert_eq!(new.ignore_rules, vec![root]);
    }
}

/// Language servers get the ignored files with their transition, so a generated type file
/// that appears can be added to their project and an edited one only re-read.
#[test]
fn ignored_files_carry_their_change_for_language_servers() {
    let tmp = fixture(1);
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let filter = EventFilter::new(root.clone(), &[]);
    let path = root.join("new.ignored");
    std::fs::write(&path, "x").unwrap();
    let batch = filter.batch(&[event(EventKind::Create(CreateKind::File), &root, "new.ignored")]);
    assert_eq!(batch.ignored, vec![path.clone()]);
    assert_eq!(batch.ignored_changes.created, vec![path.clone()]);

    let batch = filter.batch(&[event(EventKind::Modify(ModifyKind::Any), &root, "new.ignored")]);
    assert!(batch.ignored_changes.created.is_empty());
    assert_eq!(batch.ignored_changes.modified, vec![path.clone()]);

    std::fs::remove_file(&path).unwrap();
    let batch = filter.batch(&[event(EventKind::Remove(RemoveKind::File), &root, "new.ignored")]);
    assert_eq!(batch.ignored_changes.removed, vec![path.clone()]);

    std::fs::create_dir(path).unwrap();
    let batch = filter.batch(&[event(EventKind::Create(CreateKind::Folder), &root, "new.ignored")]);
    assert!(batch.ignored_changes.is_empty());
}

/// An install creates its files faster than the watcher drains them, so they arrive as one batch.
/// A walk of every cached directory rule per created file makes that batch cost files × cached
/// directories, several times the limit here.
#[test]
fn a_batch_of_created_files_does_not_walk_the_cached_rules_once_per_file() {
    const DIRS: usize = 5_000;
    const FILES: usize = 5_000;
    const LIMIT: Duration = Duration::from_secs(2);
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir_all(root.join(".git/info")).unwrap();
    std::fs::create_dir_all(root.join("excluded/node_modules")).unwrap();
    let source = |n: usize| format!("src/group{}/dir{n}/a.rs", n / 100);
    for n in 0..DIRS {
        let file = root.join(source(n));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "x").unwrap();
    }
    let filter = EventFilter::new(root.clone(), &["excluded".to_owned()]);
    // One modified file per directory caches the rules of every directory.
    let warm: Vec<Event> = (0..DIRS).map(|n| event(EventKind::Modify(ModifyKind::Any), &root, &source(n))).collect();
    assert_eq!(filter.batch(&warm).modified.len(), DIRS);

    let created: Vec<Event> = (0..FILES)
        .map(|n| {
            let rel = format!("excluded/node_modules/file{n}.js");
            std::fs::write(root.join(&rel), "x").unwrap();
            event(EventKind::Create(CreateKind::File), &root, &rel)
        })
        .collect();
    let started = Instant::now();
    let batch = filter.batch(&created);
    let took = started.elapsed();
    assert_eq!(batch.created, Vec::<PathBuf>::new(), "every created file is excluded");
    assert_eq!(batch.excluded_dirs, vec![root.join("excluded/node_modules")]);
    assert!(took < LIMIT, "the batch took {took:?}");
}

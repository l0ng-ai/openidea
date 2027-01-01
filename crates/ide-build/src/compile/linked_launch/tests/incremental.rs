use super::*;

/// Verify that real source bytes, rather than the arrival order of VFS events,
/// define the publication. Keep the overflow check in this test to avoid
/// flushing other assertions about warm entries in a parallel test run.
#[test]
fn linked_incremental_invalidations_and_external_edits() {
    let tmp = tempfile::tempdir().unwrap();
    // Runner temp directories can also have a short (8.3) alias.
    let canonical = ide_core::canonicalize(tmp.path()).unwrap();
    let dir = canonical.as_path();
    let root = dir.join("app");
    let model = fixture(dir, "1");
    let producer = model.maven.as_ref().unwrap().projects.iter().find(|p| p.artifact_id == "api").unwrap();
    let step = maven_build_step("mvn", &["-am", "package"], &dir.join("api"));
    let plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
    let cancel = CancellationToken::new();
    let src = dir.join("api/src");
    fs::create_dir_all(&src).unwrap();
    let file = src.join("A.java");
    let other = src.join("B.java");
    fs::write(&file, "class A { int x=1; }").unwrap();
    fs::write(&other, "class B {}").unwrap();
    let key = || {
        fingerprint::REHASHES.with(|n| n.set(0));
        let fp = fingerprint::linked_inputs(&root, &[producer], &plan, None, &cancel).unwrap().unwrap();
        (fp, fingerprint::REHASHES.with(|n| n.get()))
    };
    let (first, cold) = key();
    let (warm, reads) = key();
    assert_eq!(first, warm);
    assert_eq!(reads, 0);
    invalidate_linked_inputs(std::iter::once(&file), false);
    let (notified, reads) = key();
    assert_eq!(notified, first);
    if cold == 2 {
        assert_eq!(reads, 1);
    }
    #[cfg(windows)]
    if cold == 2 {
        let event = PathBuf::from(file.as_os_str().to_ascii_uppercase());
        invalidate_linked_inputs(std::iter::once(&event), false);
        assert_eq!(key(), (first.clone(), 1));
    }
    invalidate_linked_inputs(std::iter::empty(), true);
    let (rescanned, reads) = key();
    assert_eq!(rescanned, first);
    assert_eq!(reads, cold);

    // An editor may preserve size and mtime, and the notification may still be pending.
    let modified = fs::metadata(&file).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(&file, "class A { int x=2; }").unwrap();
    fs::File::options().write(true).open(&file).unwrap().set_modified(modified).unwrap();
    let edited = key().0;
    assert_ne!(edited, first);
    invalidate_linked_inputs(std::iter::empty(), true);
    assert_eq!(edited, key().0);

    let moved = src.join("Moved.java");
    fs::rename(&file, &moved).unwrap();
    let renamed = key().0;
    assert_ne!(renamed, edited);
    fs::remove_file(&moved).unwrap();
    let deleted = key().0;
    assert_ne!(deleted, renamed);
    fs::write(&moved, "class A {}").unwrap();
    assert_ne!(key().0, deleted);
    cancel.cancel();
    assert!(fingerprint::linked_inputs(&root, &[producer], &plan, None, &cancel).is_err());
}

/// Measures only the producer input fingerprint; Maven startup and fixture writes stay outside the timer.
#[test]
#[ignore = "local performance measurement"]
fn linked_fingerprint_benchmark() {
    let tmp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let dir = tmp.path();
    let root = dir.join("app");
    let model = fixture(dir, "1");
    let producer = model.maven.as_ref().unwrap().projects.iter().find(|p| p.artifact_id == "api").unwrap();
    let step = maven_build_step("mvn", &["-am", "package"], &dir.join("api"));
    let plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: vec![step] };
    let cancel = CancellationToken::new();
    let src = dir.join("api/src/main/java");
    for n in 0..40 {
        let package = src.join(format!("p{n}"));
        fs::create_dir_all(&package).unwrap();
        for i in 0..100 {
            fs::write(package.join(format!("A{i}.java")), format!("package p{n}; class A{i} {{}}\n//{:4096}", i))
                .unwrap();
        }
    }
    let file = src.join("p0/A0.java");
    let key = || fingerprint::linked_inputs(&root, &[producer], &plan, None, &cancel).unwrap().unwrap();
    let mut last = key();
    let reference = last.clone();
    for scenario in ["unchanged", "edit"] {
        let mut times = Vec::new();
        for i in 0..9 {
            if scenario == "edit" {
                fs::write(&file, format!("package p0; class A0 {{ int x={i}; }}\n//{:4096}", i)).unwrap();
            }
            if scenario == "edit" {
                invalidate_linked_inputs(std::iter::once(&file), false);
            }
            fingerprint::REHASHES.with(|n| n.set(0));
            let start = std::time::Instant::now();
            let next = key();
            times.push(start.elapsed().as_micros());
            let reads = fingerprint::REHASHES.with(|n| n.get());
            assert_eq!(reads, usize::from(scenario == "edit"));
            assert_eq!(next == last, scenario == "unchanged");
            last = next;
        }
        times.sort();
        eprintln!("BENCH {scenario} median_us={} samples_us={times:?}", times[4]);
        if scenario == "unchanged" {
            assert_eq!(reference, last);
        }
    }
}

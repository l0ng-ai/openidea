use ide_core::error::ErrorKind;
use ide_core::{IdeEvent, SharedSink};
use ide_vfs::*;
use parking_lot::Mutex;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn root() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let path = ide_core::canonicalize(tmp.path()).unwrap();
    (tmp, path)
}

fn write(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

#[test]
fn read_dir_sorting_and_flags() {
    let (_t, r) = root();
    fs::create_dir(r.join(".git")).unwrap();
    write(&r.join(".gitignore"), "*.log\n/build/\n");
    write(&r.join("sub/.gitignore"), "local.txt\n!keep.log\n");
    for name in ["file10.txt", "File2.txt", "file1.txt", "a.log", "B.md"] {
        write(&r.join(name), "x");
    }
    fs::create_dir(r.join("build")).unwrap();
    fs::create_dir(r.join("src")).unwrap();
    fs::create_dir(r.join("node_modules")).unwrap();
    fs::create_dir(r.join("Docs")).unwrap();
    write(&r.join("sub/local.txt"), "x");
    write(&r.join("sub/keep.log"), "x");
    write(&r.join("sub/other.log"), "x");
    write(&r.join("node_modules/pkg/index.js"), "x");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(r.join("src"), r.join("link-dir")).unwrap();
        std::os::unix::fs::symlink(r.join("B.md"), r.join("link-file")).unwrap();
    }

    let excludes = vec!["**/node_modules".to_string(), "**/.git".to_string()];
    let entries = read_dir(&r, &excludes).unwrap();
    #[cfg_attr(not(unix), allow(unused_variables))]
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    #[cfg(unix)]
    assert_eq!(
        names,
        vec![
            ".git",
            "build",
            "Docs",
            "link-dir",
            "node_modules",
            "src",
            "sub",
            ".gitignore",
            "a.log",
            "B.md",
            "file1.txt",
            "File2.txt",
            "file10.txt",
            "link-file"
        ]
    );
    let get = |n: &str| entries.iter().find(|e| e.name == n).unwrap();
    assert!(get(".git").ignored && get(".git").hidden);
    assert!(get("build").ignored);
    assert!(get("a.log").ignored);
    assert!(get("node_modules").ignored);
    // Excluded (settings) vs only git-ignored, like IDEA's excluded folders.
    assert!(get("node_modules").excluded && get(".git").excluded);
    assert!(!get("build").excluded && !get("a.log").excluded);
    assert!(!get("src").ignored && !get("B.md").ignored && !get(".gitignore").ignored);
    assert_eq!(get("src").kind, EntryKind::Dir);
    assert_eq!(get("B.md").kind, EntryKind::File);
    assert_eq!(get("B.md").size, 1);
    assert!(get("B.md").mtime_ms > 1.0e12);
    #[cfg(unix)]
    {
        assert_eq!(get("link-dir").kind, EntryKind::Symlink);
        assert_eq!(get("link-file").kind, EntryKind::Symlink);
        assert_eq!(get("link-file").size, 1);
        assert_eq!(get("link-dir").target_kind, Some(EntryKind::Dir));
        assert_eq!(get("link-file").target_kind, Some(EntryKind::File));
        assert_eq!(get("src").target_kind, None);
        std::os::unix::fs::symlink(r.join("nowhere"), r.join("dangling")).unwrap();
        let again = read_dir(&r, &excludes).unwrap();
        let dangling = again.iter().find(|e| e.name == "dangling").unwrap();
        assert_eq!((dangling.kind, dangling.target_kind), (EntryKind::Symlink, None));
        let json = serde_json::to_value(get("src")).unwrap();
        assert_eq!(json["targetKind"], serde_json::Value::Null, "null for non-symlinks: {json}");
        let json = serde_json::to_value(get("link-dir")).unwrap();
        assert_eq!(json["targetKind"], "dir");
    }

    let sub = read_dir(&r.join("sub"), &excludes).unwrap();
    let ignored: BTreeSet<&str> = sub.iter().filter(|e| e.ignored).map(|e| e.name.as_str()).collect();
    assert_eq!(ignored, BTreeSet::from(["local.txt", "other.log"]));

    let nm = read_dir(&r.join("node_modules"), &excludes).unwrap();
    assert!(nm.iter().all(|e| e.ignored && e.excluded), "children of excluded dirs are excluded");

    assert_eq!(read_dir(&r.join("B.md"), &excludes).unwrap_err().kind, ErrorKind::InvalidInput);
    assert_eq!(read_dir(&r.join("missing"), &excludes).unwrap_err().kind, ErrorKind::NotFound);
}

#[test]
fn load_and_save_round_trips() {
    let (_t, r) = root();
    let cases: Vec<(&str, bool, &str)> = vec![
        ("utf-8", false, "plain ascii\nüñí 😀\n"),
        ("utf-8", true, "with bom\n"),
        ("utf-16le", true, "utf16 le 中文\n"),
        ("utf-16be", true, "utf16 be 😀\n"),
        ("gbk", false, "这是一段比较长的中文文本，用于测试编码检测是否正确。\n"),
        ("shift_jis", false, "これは日本語のテキストです。エンコーディングの検出をテストします。\n"),
    ];
    for (i, (enc, bom, text)) in cases.into_iter().enumerate() {
        let path = r.join(format!("f{i}.txt"));
        let mtime = save_text(&path, text, enc, bom).unwrap();
        let loaded = load_text(&path).unwrap();
        assert_eq!(loaded.text, text, "{enc}");
        assert_eq!(loaded.encoding, enc, "{enc}");
        assert_eq!(loaded.has_bom, bom, "{enc}");
        assert!(!loaded.binary && !loaded.too_large);
        assert_eq!(loaded.mtime_ms, mtime);
    }

    let bin = r.join("bin.dat");
    fs::write(&bin, [0x89, b'P', b'N', b'G', 0, 0, 0, 13, 0xff, 0x00, 0x10]).unwrap();
    let loaded = load_text(&bin).unwrap();
    assert!(loaded.binary);
    assert!(loaded.text.is_empty());

    assert_eq!(load_text(&r.join("nope")).unwrap_err().kind, ErrorKind::NotFound);
    assert_eq!(load_text(&r).unwrap_err().kind, ErrorKind::InvalidInput);
    assert_eq!(save_text(&r.join("x"), "中", "windows-1252", false).unwrap_err().kind, ErrorKind::InvalidInput);
}

#[test]
fn large_files_are_flagged() {
    let (_t, r) = root();
    let path = r.join("big.txt");
    let line = "0123456789abcdef\n".repeat(64);
    let mut content = String::with_capacity(LARGE_FILE_THRESHOLD as usize + line.len());
    while content.len() as u64 <= LARGE_FILE_THRESHOLD {
        content.push_str(&line);
    }
    fs::write(&path, &content).unwrap();
    let loaded = load_text(&path).unwrap();
    assert!(loaded.large && !loaded.too_large);
    assert_eq!(loaded.text.len(), content.len());

    let small = r.join("small.txt");
    fs::write(&small, "x").unwrap();
    let loaded = load_text(&small).unwrap();
    assert!(!loaded.large && !loaded.too_large);

    // Sparse file: read-only threshold without writing 50 MB of data.
    let huge = r.join("huge.txt");
    let f = fs::File::create(&huge).unwrap();
    f.set_len(READ_ONLY_THRESHOLD + 1).unwrap();
    drop(f);
    let loaded = load_text(&huge).unwrap();
    // All NULs: binary; the size flags are still reported.
    assert!(loaded.large && loaded.too_large && loaded.binary);
}

#[cfg(unix)]
#[test]
fn save_preserves_permissions_and_symlinks() {
    use std::os::unix::fs::PermissionsExt;
    let (_t, r) = root();
    let target = r.join("script.sh");
    fs::write(&target, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o751)).unwrap();
    save_text(&target, "#!/bin/sh\necho hi\n", "utf-8", false).unwrap();
    assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o751);

    let link = r.join("link.sh");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    save_text(&link, "via link\n", "utf-8", false).unwrap();
    assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_to_string(&target).unwrap(), "via link\n");

    let leftovers: Vec<_> = fs::read_dir(&r)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains("openidea-tmp"))
        .collect();
    assert!(leftovers.is_empty());
}

#[test]
fn file_operations() {
    let (_t, r) = root();
    let f = r.join("a/b/new.txt");
    create_file(&f).unwrap();
    assert!(f.is_file());
    assert_eq!(create_file(&f).unwrap_err().kind, ErrorKind::AlreadyExists);
    create_dir(&r.join("d/e")).unwrap();
    assert_eq!(create_dir(&r.join("d")).unwrap_err().kind, ErrorKind::AlreadyExists);

    fs::write(&f, "content").unwrap();
    let moved = r.join("moved/x.txt");
    rename(&f, &moved).unwrap();
    assert!(!f.exists());
    assert_eq!(fs::read_to_string(&moved).unwrap(), "content");
    fs::write(r.join("other.txt"), "o").unwrap();
    assert_eq!(rename(&moved, &r.join("other.txt")).unwrap_err().kind, ErrorKind::AlreadyExists);
    assert_eq!(rename(&r.join("missing"), &r.join("m2")).unwrap_err().kind, ErrorKind::NotFound);
    // Case-only rename.
    rename(&r.join("other.txt"), &r.join("Other.txt")).unwrap();
    assert!(fs::read_dir(&r).unwrap().any(|e| e.unwrap().file_name() == "Other.txt"));

    write(&r.join("tree/one.txt"), "1");
    write(&r.join("tree/nested/two.txt"), "2");
    copy(&r.join("tree"), &r.join("tree-copy")).unwrap();
    assert_eq!(fs::read_to_string(r.join("tree-copy/nested/two.txt")).unwrap(), "2");
    assert_eq!(copy(&r.join("tree"), &r.join("tree-copy")).unwrap_err().kind, ErrorKind::AlreadyExists);
    assert_eq!(copy(&r.join("tree"), &r.join("tree/nested/inner")).unwrap_err().kind, ErrorKind::InvalidInput);
    copy(&r.join("tree/one.txt"), &r.join("one-copy.txt")).unwrap();
    assert_eq!(fs::read_to_string(r.join("one-copy.txt")).unwrap(), "1");

    delete_permanently(&r.join("tree-copy")).unwrap();
    assert!(!r.join("tree-copy").exists());
    assert_eq!(delete_permanently(&r.join("tree-copy")).unwrap_err().kind, ErrorKind::NotFound);
}

#[test]
fn same_file_ignores_how_a_path_is_spelled() {
    let (_t, r) = root();
    write(&r.join("dir/a.txt"), "same");
    write(&r.join("other/a.txt"), "same");
    let a = r.join("dir/a.txt");
    assert!(same_file(&a, &a).unwrap());
    assert!(same_file(&a, &r.join("other/../dir/a.txt")).unwrap());
    assert!(same_file(&r.join("dir"), &PathBuf::from(format!("{}/", r.join("dir").display()))).unwrap());
    assert!(!same_file(&a, &r.join("other/a.txt")).unwrap(), "equal content is not the same file");
    assert!(!same_file(&a, &r.join("dir")).unwrap());
    assert_eq!(same_file(&a, &r.join("missing.txt")).unwrap_err().kind, ErrorKind::NotFound);
    assert_eq!(same_file(&r.join("missing.txt"), &a).unwrap_err().kind, ErrorKind::NotFound);

    // Whether another case is the same file depends on the disk, not on the system.
    let upper = r.join("dir/A.TXT");
    if upper.exists() {
        assert!(same_file(&a, &upper).unwrap());
    } else {
        write(&upper, "same");
        assert!(!same_file(&a, &upper).unwrap());
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(r.join("dir"), r.join("linked")).unwrap();
        std::os::unix::fs::symlink(&a, r.join("link.txt")).unwrap();
        assert!(same_file(&a, &r.join("linked/a.txt")).unwrap());
        assert!(same_file(&a, &r.join("link.txt")).unwrap());
    }
}

#[test]
fn walk_honours_ignores() {
    let (_t, r) = root();
    write(&r.join(".gitignore"), "*.log\ngen/\n");
    write(&r.join("src/main.rs"), "");
    write(&r.join("src/lib.rs"), "");
    write(&r.join("app.log"), "");
    write(&r.join("gen/out.rs"), "");
    write(&r.join(".github/ci.yml"), "");
    write(&r.join("node_modules/x/index.js"), "");
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join("deep/.ignore"), "secret.txt\n");
    write(&r.join("deep/secret.txt"), "");
    write(&r.join("deep/open.txt"), "");

    let found = Mutex::new(BTreeSet::new());
    walk_files(&r, &["**/node_modules".into()], |p| {
        found.lock().insert(p.strip_prefix(&r).unwrap().to_string_lossy().replace('\\', "/"));
    });
    let found = found.into_inner();
    let expected: BTreeSet<String> =
        [".github/ci.yml", ".gitignore", "deep/.ignore", "deep/open.txt", "src/lib.rs", "src/main.rs"]
            .into_iter()
            .map(String::from)
            .collect();
    assert_eq!(found, expected);
}

#[test]
fn walk_scopes_gitignore_to_each_repository() {
    let (_t, r) = root();
    // An outer repository ignores everything under `projects/`, nested repository included (#1254).
    write(&r.join("outer/.git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join("outer/top.txt"), "");
    write(&r.join("outer/projects/.gitignore"), "*\n!.gitignore\n");
    write(&r.join("outer/projects/nested/.git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join("outer/projects/nested/.git/info/exclude"), "local.txt\n");
    write(&r.join("outer/projects/nested/.gitignore"), "*.log\n");
    write(&r.join("outer/projects/nested/search-test.txt"), "");
    write(&r.join("outer/projects/nested/src/a.rs"), "");
    write(&r.join("outer/projects/nested/debug.log"), "");
    write(&r.join("outer/projects/nested/local.txt"), "");
    write(&r.join("outer/projects/plain/file.txt"), "");
    write(&r.join("loose/.gitignore"), "*.log\n");
    write(&r.join("loose/a.txt"), "");
    write(&r.join("loose/b.log"), "");

    let walk = |dir: &str| {
        let base = r.join(dir);
        let found = Mutex::new(BTreeSet::new());
        walk_files(&base, &[], |p| {
            found.lock().insert(p.strip_prefix(&base).unwrap().to_string_lossy().replace('\\', "/"));
        });
        found.into_inner().into_iter().collect::<Vec<_>>()
    };
    let cases: [(&str, &[&str]); 4] = [
        // The nested repository's own rules apply; the outer repository's do not.
        ("outer/projects/nested", &[".gitignore", "search-test.txt", "src/a.rs"]),
        // A plain folder inside the outer repository is still governed by it, as in Git.
        ("outer/projects/plain", &[]),
        ("outer", &["projects/.gitignore", "top.txt"]),
        // Outside any repository `.gitignore` still applies.
        ("loose", &[".gitignore", "a.txt"]),
    ];
    for (dir, expected) in cases {
        assert_eq!(walk(dir), expected, "{dir}");
    }
}

fn wait_for(events: &Mutex<Vec<FsBatch>>, pred: impl Fn(&[FsBatch]) -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if pred(&events.lock()) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[test]
fn watcher_read_dir_reuses_its_ignore_rules() {
    let (_t, r) = root();
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join(".gitignore"), "*.log\n");
    write(&r.join("sub/a.log"), "x");
    write(&r.join("sub/b.txt"), "x");
    let sink: SharedSink = Arc::new(|_| {});
    let watcher = Watcher::start(&r, vec![], sink, Box::new(|_| {})).unwrap();
    assert_eq!(watcher.root(), r);
    assert_eq!(watcher.repo_root(), Some(r.as_path()));
    let ignored = |entries: Vec<FileEntry>| -> BTreeSet<String> {
        entries.into_iter().filter(|e| e.ignored).map(|e| e.name).collect()
    };
    let listed = watcher.read_dir(&r.join("sub"), &[]).unwrap();
    assert_eq!(ignored(listed.clone()), BTreeSet::from(["a.log".to_string()]));
    let plain = read_dir(&r.join("sub"), &[]).unwrap();
    assert_eq!(
        listed.iter().map(|e| (&e.name, e.kind, e.size, e.ignored)).collect::<Vec<_>>(),
        plain.iter().map(|e| (&e.name, e.kind, e.size, e.ignored)).collect::<Vec<_>>(),
    );
    // The watcher's events keep the shared rules current.
    std::thread::sleep(Duration::from_millis(300));
    write(&r.join(".gitignore"), "*.txt\n");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let now = ignored(watcher.read_dir(&r.join("sub"), &[]).unwrap());
        if now == BTreeSet::from(["b.txt".to_string()]) {
            break;
        }
        assert!(Instant::now() < deadline, "still ignored: {now:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    // Outside the watched folder: rules of its own.
    let (_o, other) = root();
    write(&other.join("x.log"), "x");
    assert!(watcher.read_dir(&other, &[]).unwrap().iter().all(|e| !e.ignored));
}

/// A repository made after the watch started (`git init` in an open project) and the ignore
/// entries written into it are seen by the next listing once the rules are reloaded.
#[test]
fn watcher_read_dir_sees_a_repository_made_after_it_started() {
    let (_t, r) = root();
    write(&r.join("shared.ignore-me"), "x");
    write(&r.join("private.ignore-me"), "x");
    let sink: SharedSink = Arc::new(|_| {});
    let watcher = Watcher::start(&r, vec![], sink, Box::new(|_| {})).unwrap();
    assert_eq!(watcher.repo_root(), None);
    // Listed once before `git init`: the rules remember that no repository encloses the folder.
    assert!(watcher.read_dir(&r, &[]).unwrap().iter().all(|e| !e.ignored));
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join(".gitignore"), "/shared.ignore-me\n");
    write(&r.join(".git/info/exclude"), "/private.ignore-me\n");
    watcher.reload_ignore_rules();
    let ignored: BTreeSet<String> =
        watcher.read_dir(&r, &[]).unwrap().into_iter().filter(|e| e.ignored).map(|e| e.name).collect();
    assert_eq!(ignored, BTreeSet::from(["private.ignore-me".to_string(), "shared.ignore-me".to_string()]));
}

/// Same as above, but the first listing happens after `git init` and before the
/// ignore files exist. That caches a nested stack that never recorded the
/// filesystem root as a key — the case `reload_ignore_rules` hits when the
/// watcher has already seen the new `.git`.
#[test]
fn watcher_read_dir_sees_ignore_files_written_after_a_post_init_listing() {
    let (_t, r) = root();
    write(&r.join("shared.ignore-me"), "x");
    write(&r.join("private.ignore-me"), "x");
    let sink: SharedSink = Arc::new(|_| {});
    let watcher = Watcher::start(&r, vec![], sink, Box::new(|_| {})).unwrap();
    assert_eq!(watcher.repo_root(), None);
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    assert!(watcher.read_dir(&r, &[]).unwrap().iter().all(|e| !e.ignored));
    write(&r.join(".gitignore"), "/shared.ignore-me\n");
    write(&r.join(".git/info/exclude"), "/private.ignore-me\n");
    watcher.reload_ignore_rules();
    let ignored: BTreeSet<String> =
        watcher.read_dir(&r, &[]).unwrap().into_iter().filter(|e| e.ignored).map(|e| e.name).collect();
    assert_eq!(ignored, BTreeSet::from(["private.ignore-me".to_string(), "shared.ignore-me".to_string()]));
}

#[test]
fn watcher_reports_changes() {
    let (_t, r) = root();
    write(&r.join(".gitignore"), "*.log\n");
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join("existing.txt"), "1");

    let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
    let sunk: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink: SharedSink = {
        let sunk = sunk.clone();
        Arc::new(move |e: IdeEvent| sunk.lock().push(e))
    };
    let watcher = {
        let batches = batches.clone();
        Watcher::start(&r, vec!["**/target".into()], sink, Box::new(move |b| batches.lock().push(b.clone()))).unwrap()
    };
    std::thread::sleep(Duration::from_millis(300));

    write(&r.join("new.txt"), "hello");
    write(&r.join("noise.log"), "ignored");
    write(&r.join("target/debug/out"), "excluded");
    write(&r.join(".git/objects/aa"), "internal");
    write(&r.join(".git/HEAD"), "ref: refs/heads/other\n");
    fs::remove_file(r.join("existing.txt")).unwrap();

    let all = |b: &[FsBatch]| -> BTreeSet<PathBuf> {
        b.iter().flat_map(|b| b.created.iter().chain(&b.modified).chain(&b.removed).chain(&b.vcs).cloned()).collect()
    };
    assert!(
        wait_for(&batches, |b| {
            let paths = all(b);
            paths.contains(&r.join("new.txt"))
                && paths.contains(&r.join(".git/HEAD"))
                && b.iter().any(|b| b.removed.contains(&r.join("existing.txt")))
        }),
        "batches: {:?}",
        batches.lock()
    );
    let paths = all(&batches.lock());
    assert!(!paths.contains(&r.join("noise.log")));
    // `target/` itself is reported so the tree sees the excluded directory
    // appear; its contents still stay filtered out.
    assert!(!paths.iter().any(|p| p.starts_with(r.join("target")) && *p != r.join("target")));
    assert!(!paths.contains(&r.join(".git/objects/aa")));
    assert!(sunk.lock().iter().any(|e| matches!(e, IdeEvent::FsChanged { .. })));

    drop(watcher);
    let n = batches.lock().len();
    write(&r.join("after-drop.txt"), "x");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(batches.lock().len(), n, "no events after drop");
}

#[test]
fn worktree_and_nested_repository_local_excludes_are_reflected_in_listings() {
    fn git(root: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git").current_dir(root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("repo");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q"]);
    std::fs::write(root.join("initial"), "x").unwrap();
    git(&root, &["add", "initial"]);
    git(
        &root,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "initial",
        ],
    );
    let linked = root.parent().unwrap().join("linked");
    git(&root, &["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
    std::fs::write(linked.join("private"), "x").unwrap();
    std::fs::write(root.join(".git/info/exclude"), "/private\n").unwrap();
    let entries = ide_vfs::read_dir(&linked, &[]).unwrap();
    assert!(entries.iter().find(|e| e.name == "private").unwrap().ignored);
    assert!(!entries.iter().find(|e| e.name == "private").unwrap().excluded);
    let nested = linked.join("nested");
    std::fs::create_dir(&nested).unwrap();
    git(&nested, &["init", "-q"]);
    std::fs::write(nested.join("private"), "x").unwrap();
    let entries = ide_vfs::read_dir(&nested, &[]).unwrap();
    assert!(!entries.iter().find(|e| e.name == "private").unwrap().ignored);
    std::fs::write(nested.join(".git/info/exclude"), "/private\n").unwrap();
    let entries = ide_vfs::read_dir(&nested, &[]).unwrap();
    assert!(entries.iter().find(|e| e.name == "private").unwrap().ignored);
}

#[test]
fn watcher_read_dir_anchors_excludes_at_root_outside_git_repo() {
    let (_t, r) = root();
    fs::create_dir_all(r.join("repo.worktrees/task-1")).unwrap();
    fs::create_dir_all(r.join("repo.worktrees/keep")).unwrap();
    let watcher =
        Watcher::start(&r, vec!["/repo.worktrees/task-1".into()], Arc::new(ide_core::NullSink), Box::new(|_| {}))
            .unwrap();
    let entries = watcher.read_dir(&r.join("repo.worktrees"), &["/repo.worktrees/task-1".into()]).unwrap();
    assert!(entries.iter().find(|e| e.name == "task-1").unwrap().excluded);
    assert!(!entries.iter().find(|e| e.name == "keep").unwrap().excluded);
}

#[test]
fn per_directory_set_excludes_unwatches_newly_excluded_dirs() {
    let (_t, r) = root();
    fs::create_dir_all(r.join("src")).unwrap();
    fs::create_dir_all(r.join("wt/sub")).unwrap();
    let watcher =
        Watcher::start_with(&r, vec![], Arc::new(ide_core::NullSink), Box::new(|_| {}), WatchMode::PerDirectory)
            .unwrap();
    assert!(watcher.watch_count() >= 4, "expected root, src, wt, wt/sub watched: {}", watcher.watch_count());
    let before = watcher.watch_count();
    watcher.set_excludes(&["/wt".into()]);
    assert!(watcher.watch_count() < before, "newly excluded subtree should be unwatched");
}

#[test]
fn create_file_bytes_is_exclusive() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("image.png");
    let bytes = [0, 255, 128, 10];
    ide_vfs::create_file_bytes(&path, &bytes).unwrap();
    let error = ide_vfs::create_file_bytes(&path, b"replacement").unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::AlreadyExists);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
}

#[test]
fn create_file_bytes_creates_parents() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nested/assets/image.png");
    ide_vfs::create_file_bytes(&path, &[0, 255]).unwrap();
    assert_eq!(std::fs::read(path).unwrap(), [0, 255]);
}

#[cfg(windows)]
#[test]
fn windows_file_operations_reject_ambiguous_destinations_before_mutating() {
    let (_tmp, root) = root();
    let source = root.join("source.txt");
    write(&source, "original");

    for name in ["example.txt.", "example.txt ", "first/nested./child", "first/nested /child"] {
        let destination = root.join(name);
        for result in [
            create_file(&destination),
            create_file_bytes(&destination, b"new"),
            create_dir(&destination),
            validate_rename(&source, &destination),
            rename(&source, &destination),
            copy(&source, &destination),
        ] {
            assert_eq!(result.unwrap_err().kind, ErrorKind::InvalidInput, "{name:?}");
        }
        let names: Vec<_> = fs::read_dir(&root).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        assert_eq!(names, ["source.txt"], "{name:?}");
        assert_eq!(fs::read(&source).unwrap(), b"original");
    }

    create_file(&root.join(".config.d/file.txt")).unwrap();
    assert!(root.join(".config.d/file.txt").is_file());
}

#[cfg(windows)]
#[test]
fn create_file_preserves_literal_verbatim_path() {
    let (_tmp, root) = root();
    let path = fs::canonicalize(&root).unwrap().join("example.txt.");
    create_file(&path).unwrap();
    assert!(path.is_file());
    assert!(!root.join("example.txt").exists());
    fs::remove_file(path).unwrap();
}

#[cfg(not(windows))]
#[test]
fn create_file_preserves_trailing_dots_and_spaces() {
    let (_tmp, root) = root();
    let path = root.join("folder./example.txt ");
    create_file(&path).unwrap();
    assert!(path.is_file());
}

#[cfg(unix)]
#[test]
fn create_file_bytes_does_not_follow_existing_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("target.png");
    let link = dir.path().join("link.png");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let error = ide_vfs::create_file_bytes(&link, b"data").unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::AlreadyExists);
    assert!(!target.exists());
}

#[test]
fn rule_changes_notify_the_affected_subtree() {
    for (rule, subtree) in [(".git/info/exclude", ""), ("sub/.gitignore", "sub"), ("sub/.ignore", "sub")] {
        let (_t, r) = root();
        write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
        write(&r.join(rule), "");
        write(&r.join("sub/generated/file.txt"), "x");
        let batches: Arc<Mutex<Vec<FsBatch>>> = Arc::default();
        let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
        let sink: SharedSink = {
            let events = events.clone();
            Arc::new(move |event: IdeEvent| events.lock().push(event))
        };
        let watcher = {
            let batches = batches.clone();
            Watcher::start(&r, vec![], sink, Box::new(move |batch| batches.lock().push(batch.clone()))).unwrap()
        };
        std::thread::sleep(Duration::from_millis(300));
        write(&r.join(rule), "generated/\n");
        let expected = r.join(subtree);
        assert!(wait_for(&batches, |batches| batches
            .iter()
            .any(|b| b.ignore_rules.as_slice() == std::slice::from_ref(&expected))));
        assert!(events.lock().iter().any(|event| matches!(
            event,
            IdeEvent::FsChanged { ignore_rules, .. } if ignore_rules.as_slice() == [ide_core::IpcPath::from(expected.clone())]
        )), "{rule}: {:?}", events.lock());
        drop(watcher);
    }
}

fn configured(encoding: &str) -> Option<Fallback<'_>> {
    Some(Fallback { encoding, ascii: true })
}

#[test]
fn ascii_text_takes_the_configured_encoding() {
    let (_tmp, root) = root();
    let path = root.join("A.java");
    fs::write(&path, b"class A {}\n").unwrap();
    let fallback = configured("iso-8859-15");

    let loaded = load_text_with_fallback(&path, fallback).unwrap();
    assert_eq!((loaded.text.as_str(), loaded.encoding.as_str()), ("class A {}\n", "iso-8859-15"));
    let bounded = load_text_bounded(&path, fallback, 1024).unwrap();
    assert_eq!((bounded.text.as_str(), bounded.encoding.as_str()), ("class A {}\n", "iso-8859-15"));
    assert_eq!(detect_encoding(b"class A {}\n", fallback), encoding_rs::ISO_8859_15);
    assert_eq!(decode_text(b"class A {}\n", Some("iso-8859-15")).as_deref(), Some("class A {}\n"));
}

fn configured_label(name: &str, bytes: &[u8], configured: Option<&str>) -> String {
    let (_tmp, root) = root();
    let path = root.join(name);
    fs::write(&path, bytes).unwrap();
    load_text_with_fallback(&path, configured.map(|encoding| Fallback { encoding, ascii: true })).unwrap().encoding
}

#[test]
fn ascii_stays_utf8_without_a_configured_encoding() {
    assert_eq!(configured_label("a.txt", b"abc\n", None), "utf-8");
}

#[test]
fn ascii_ignores_a_configured_encoding_that_is_not_ascii_compatible() {
    assert_eq!(configured_label("a.txt", b"abc\n", Some("utf-16le")), "utf-8");
}

#[test]
fn utf8_with_accents_keeps_utf8() {
    assert_eq!(configured_label("a.txt", "ação\n".as_bytes(), Some("iso-8859-15")), "utf-8");
    assert_eq!(detect_encoding("ação".as_bytes(), configured("iso-8859-15")), encoding_rs::UTF_8);
}

#[test]
fn a_utf8_bom_keeps_utf8() {
    assert_eq!(configured_label("a.txt", b"\xef\xbb\xbfabc\n", Some("iso-8859-15")), "utf-8");
}

#[test]
fn utf16_keeps_utf16_with_or_without_a_bom() {
    assert_eq!(configured_label("a.txt", b"\xff\xfea\x00b\x00", Some("iso-8859-15")), "utf-16le");
    let bomless = b"a\x00b\x00c\x00d\x00";
    assert_eq!(configured_label("b.txt", bomless, Some("iso-8859-15")), "utf-16le");
    assert_eq!(decode_text(bomless, Some("iso-8859-15")).as_deref(), Some("abcd"));
}

#[test]
fn binary_content_keeps_its_label() {
    let elf = b"\x7fELF\x00\x00\x01";
    assert_eq!(configured_label("a.bin", elf, Some("iso-8859-15")), "utf-8");
    assert_eq!(detect_encoding(elf, configured("iso-8859-15")), encoding_rs::UTF_8);
}

#[test]
fn non_utf8_bytes_are_decoded_with_the_configured_encoding() {
    let (_tmp, root) = root();
    let path = root.join("latin.txt");
    fs::write(&path, b"a\xe7\xe3o \xa4\n").unwrap();
    let latin = load_text_with_fallback(&path, configured("iso-8859-15")).unwrap();
    assert_eq!((latin.text.as_str(), latin.encoding.as_str()), ("ação €\n", "iso-8859-15"));
}

#[test]
fn a_fallback_without_ascii_only_decodes_non_utf8_text() {
    let (_tmp, root) = root();
    let decode_only = Some(Fallback { encoding: "iso-8859-1", ascii: false });
    let ascii = root.join("ascii.properties");
    fs::write(&ascii, b"greeting=Hello\n").unwrap();
    let latin = root.join("latin.properties");
    fs::write(&latin, b"greeting=Ol\xe1\n").unwrap();

    assert_eq!(load_text_with_fallback(&ascii, decode_only).unwrap().encoding, "utf-8");
    assert_eq!(load_text_bounded(&ascii, decode_only, 1024).unwrap().encoding, "utf-8");
    assert_eq!(detect_encoding(b"greeting=Hello\n", decode_only), encoding_rs::UTF_8);
    let loaded = load_text_with_fallback(&latin, decode_only).unwrap();
    assert_eq!((loaded.text.as_str(), loaded.encoding.as_str()), ("greeting=Ol\u{e1}\n", "windows-1252"));
    assert_eq!(detect_encoding(b"greeting=Ol\xe1\n", decode_only), encoding_rs::WINDOWS_1252);
}

/// Issue #7419: pnpm links `node_modules` entries with directory junctions (absolute targets).
#[cfg(windows)]
#[test]
fn windows_junctions_list_like_folders() {
    fn junction(link: &Path, target: &Path) {
        // `mklink` reads `/` as a switch.
        let win = |p: &Path| p.to_string_lossy().replace('/', "\\");
        let out =
            std::process::Command::new("cmd").args(["/C", "mklink", "/J", &win(link), &win(target)]).output().unwrap();
        assert!(out.status.success(), "mklink /J {}: {}", link.display(), String::from_utf8_lossy(&out.stderr));
    }
    // The UI sends `/`-separated paths.
    let ui = |p: &Path| PathBuf::from(p.to_string_lossy().replace('\\', "/"));
    let names = |entries: &[FileEntry]| entries.iter().map(|e| e.name.clone()).collect::<Vec<_>>();

    let (_t, r) = root();
    let (_o, outside) = root();
    write(&r.join(".git/HEAD"), "ref: refs/heads/main\n");
    write(&r.join(".gitignore"), "node_modules\n");
    let store = r.join("node_modules/.pnpm/@angular+cdk@17.3.10_rxjs@7.8.1/node_modules/@angular/cdk");
    write(&store.join("package.json"), "{}");
    write(&store.join("a11y/index.d.ts"), "x");
    write(&r.join("packages/pkg/index.ts"), "x");
    write(&outside.join("shared/readme.md"), "x");
    fs::create_dir_all(r.join("node_modules/@angular")).unwrap();
    fs::create_dir_all(r.join("node_modules/@scope")).unwrap();
    junction(&r.join("node_modules/@angular/cdk"), &store);
    junction(&r.join("node_modules/@scope/pkg"), &r.join("packages/pkg"));
    junction(&r.join("node_modules/outside"), &outside.join("shared"));
    junction(&r.join("node_modules/cycle"), &r.join("node_modules"));
    fs::create_dir(r.join("gone")).unwrap();
    junction(&r.join("node_modules/dangling"), &r.join("gone"));
    fs::remove_dir(r.join("gone")).unwrap();
    // A real directory symlink needs Developer Mode or elevation: covered when the runner allows it.
    let symlinked = std::os::windows::fs::symlink_dir(r.join("packages/pkg"), r.join("node_modules/sym")).is_ok();

    let sink: SharedSink = Arc::new(|_| {});
    let watcher = Watcher::start(&r, vec![], sink, Box::new(|_| {})).unwrap();
    let list = |dir: &Path| {
        let plain = read_dir(&ui(dir), &[]).unwrap_or_else(|e| panic!("read_dir {}: {e}", dir.display()));
        let shared = watcher.read_dir(&ui(dir), &[]).unwrap_or_else(|e| panic!("watcher {}: {e}", dir.display()));
        assert_eq!(names(&plain), names(&shared));
        shared
    };

    let modules = list(&r.join("node_modules"));
    let get = |name: &str| modules.iter().find(|e| e.name == name).unwrap_or_else(|| panic!("{name}: {modules:?}"));
    for link in ["cycle", "outside"] {
        let e = get(link);
        assert_eq!((e.kind, e.target_kind, e.size), (EntryKind::Symlink, Some(EntryKind::Dir), 0), "{link}");
    }

    let cdk = list(&r.join("node_modules/@angular")).into_iter().find(|e| e.name == "cdk").unwrap();
    assert_eq!((cdk.kind, cdk.target_kind, cdk.size), (EntryKind::Symlink, Some(EntryKind::Dir), 0));
    assert_eq!(names(&list(&r.join("node_modules/@angular/cdk"))), ["a11y", "package.json"]);
    assert_eq!(names(&list(&r.join("node_modules/@angular/cdk/a11y"))), ["index.d.ts"]);
    assert_eq!(names(&list(&r.join("node_modules/@scope/pkg"))), ["index.ts"]);
    assert_eq!(names(&list(&r.join("node_modules/outside"))), ["readme.md"]);
    assert!(names(&list(&r.join("node_modules/cycle/cycle/@angular"))).contains(&"cdk".to_string()));
    assert!(read_dir(&r.join("node_modules/dangling"), &[]).is_err());
    if symlinked {
        assert_eq!(names(&list(&r.join("node_modules/sym"))), ["index.ts"]);
    }
    // Dangling: not a folder for the UI (it treats a size-0 link as one).
    let dangling = get("dangling");
    assert_eq!((dangling.kind, dangling.target_kind), (EntryKind::Symlink, None));
    assert_ne!(dangling.size, 0, "a dangling junction must not look like a folder");
}

/// `body` after a declaration of `declared`, in the bytes of `actual`.
fn xml(declared: &str, body: &str, actual: &str) -> Vec<u8> {
    encode(&format!("<?xml version=\"1.0\" encoding=\"{declared}\"?>\n{body}\n"), actual, false).unwrap()
}

#[test]
fn xml_is_decoded_as_its_declaration_says() {
    let (_tmp, root) = root();
    let path = root.join("a.xml");
    // Too short to guess from: detection alone reads the first as EUC-KR.
    for (label, body) in [("GBK", "<module>订单</module>"), ("windows-1251", "<a>да</a>"), ("Shift_JIS", "<a>注文</a>")]
    {
        let bytes = xml(label, body, label);
        fs::write(&path, &bytes).unwrap();
        for fallback in [None, configured("windows-1252"), configured("utf-8")] {
            let loaded = load_text_with_fallback(&path, fallback).unwrap();
            assert!(loaded.text.contains(body), "{label}: {}", loaded.text);
            assert_eq!(loaded.encoding, label.to_ascii_lowercase());
            let bounded = load_text_bounded(&path, fallback, 1024).unwrap();
            assert_eq!((bounded.text, bounded.encoding), (loaded.text, loaded.encoding));
            assert_eq!(detect_encoding(&bytes, fallback).name().to_ascii_lowercase(), label.to_ascii_lowercase());
            assert!(decode_text(&bytes, fallback.map(|f| f.encoding)).unwrap().contains(body));
        }
    }
}

#[test]
fn ascii_xml_takes_the_configured_encoding_only_if_it_declares_it_too() {
    let label = |declared: &str, configured| configured_label("a.xml", &xml(declared, "<a/>", "utf-8"), configured);
    assert_eq!(label("UTF-8", Some("gbk")), "utf-8");
    // GBK text saved under this declaration would be read back as windows-1252.
    assert_eq!(label("ISO-8859-1", Some("gbk")), "utf-8");
    assert_eq!(label("GBK", Some("gbk")), "gbk");
    assert_eq!(label("GBK", None), "utf-8");
    assert_eq!(label("X-UNKNOWN", Some("gbk")), "gbk");
    assert_eq!(label("UTF-16", Some("gbk")), "gbk");
}

#[test]
fn a_wrong_xml_declaration_does_not_break_the_text() {
    // Valid UTF-8 with other characters than ASCII is UTF-8 whatever it declares.
    assert_eq!(configured_label("a.xml", &xml("GBK", "<a>订单</a>", "utf-8"), None), "utf-8");
    // Bytes the declared encoding cannot read: configured, as before.
    assert_eq!(configured_label("a.xml", &xml("UTF-8", "<a>订单</a>", "gbk"), Some("gbk")), "gbk");
    assert_eq!(
        configured_label("a.xml", &xml("GBK", "<a>café ÿ</a>", "windows-1252"), Some("windows-1252")),
        "windows-1252"
    );
    let bom = [&b"\xef\xbb\xbf"[..], &xml("GBK", "<a/>", "utf-8")].concat();
    assert_eq!(configured_label("a.xml", &bom, None), "utf-8");
}

/// `body` in a page whose `<meta>` declares `declared`, in the bytes of `actual`.
fn html(declared: &str, body: &str, actual: &str) -> Vec<u8> {
    let page =
        format!("<!DOCTYPE html>\n<html><head><title>{body}</title>\n<meta charset=\"{declared}\"></head></html>\n");
    encode(&page, actual, false).unwrap()
}

#[test]
fn html_is_decoded_as_its_meta_says() {
    let (_tmp, root) = root();
    let path = root.join("a.html");
    let long = "订单".repeat(220);
    for (label, body) in [("GBK", "订单"), ("GBK", long.as_str()), ("windows-1251", "да"), ("Shift_JIS", "注文")]
    {
        let bytes = html(label, body, label);
        fs::write(&path, &bytes).unwrap();
        for fallback in [None, configured("windows-1252"), configured("utf-8")] {
            let loaded = load_text_with_fallback(&path, fallback).unwrap();
            assert!(loaded.text.contains(body), "{label}: {}", loaded.text);
            assert_eq!(loaded.encoding, label.to_ascii_lowercase());
            let bounded = load_text_bounded(&path, fallback, 4096).unwrap();
            assert_eq!((bounded.text, bounded.encoding), (loaded.text, loaded.encoding));
            assert_eq!(detect_encoding(&bytes, fallback).name().to_ascii_lowercase(), label.to_ascii_lowercase());
            assert!(decode_text(&bytes, fallback.map(|f| f.encoding)).unwrap().contains(body));
        }
    }
}

#[test]
fn a_wrong_or_missing_html_meta_does_not_break_the_text() {
    let label = |bytes: &[u8], configured| configured_label("a.html", bytes, configured);
    // ASCII takes the configured encoding only if it declares it too, or nothing.
    assert_eq!(label(&html("utf-8", "a", "utf-8"), Some("gbk")), "utf-8");
    assert_eq!(label(&html("gb2312", "a", "utf-8"), Some("gbk")), "gbk");
    assert_eq!(label(b"<html></html>", Some("gbk")), "gbk");
    // GB18030 is GBK and more: with it configured, a page that says GBK can take any character.
    for body in ["a", "订单"] {
        assert_eq!(label(&html("gb2312", body, "gbk"), Some("gb18030")), "gb18030");
        assert_eq!(label(&xml("GBK", body, "gbk"), Some("gb18030")), "gb18030");
    }
    assert_eq!(label(&html("gbk", "订单", "utf-8"), None), "utf-8");
    // Bytes the declared encoding cannot read: configured, as before.
    assert_eq!(label(&html("utf-8", "订单", "gbk"), Some("gbk")), "gbk");
    // Not a page.
    let script = encode("write('<meta charset=\"windows-1251\">订单')", "gbk", false).unwrap();
    assert_eq!(label(&script, Some("gbk")), "gbk");
}

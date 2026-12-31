//! Integration tests for Subversion working copy operations (ignore, property diffs, cleanup, update options, URL lookup).
use crate::common;

use ide_core::CancellationToken;
use ide_svn::{CleanupOptions, Depth, PropertyDiff, UpdateOptions, WorkingCopy};

#[test]
fn properties_diff_recursive_cleanup_update_options_and_url() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let cancel = CancellationToken::new();

    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::create_dir_all(seed.join("sub")).unwrap();
    std::fs::write(seed.join("a.txt"), "hello\n").unwrap();
    std::fs::write(seed.join("sub/b.txt"), "world\n").unwrap();
    r.svn(&seed, &["add", "-q", "a.txt", "sub"]);
    r.svn(&seed, &["propset", "-q", "svn:eol-style", "native", "a.txt"]);
    r.svn(&seed, &["commit", "-q", "-m", "seed tree"]);

    // Second revision creates sub/c.txt so update_with_options can inspect it.
    std::fs::write(seed.join("sub/c.txt"), "rev3\n").unwrap();
    r.svn(&seed, &["add", "-q", "sub/c.txt"]);
    r.svn(&seed, &["commit", "-q", "-m", "add c"]);

    let wc_dir = r.base.join("wc");
    r.svn(&r.base, &["checkout", "-q", "-r", "2", &trunk_url, wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&wc_dir, common::ctx()).unwrap().expect("svn wc");

    // url_of returns item URL and rejects outside paths.
    let a_url = wc.url_of(&wc_dir.join("a.txt")).unwrap();
    assert_eq!(a_url, format!("{trunk_url}/a.txt"));
    assert!(wc.url_of(&r.base).is_err());

    // properties_diff compares modified/added/deleted against BASE cleanly (including newly added files).
    wc.set_property(&wc_dir.join("a.txt"), "svn:eol-style", Some("LF")).unwrap();
    wc.set_property(&wc_dir.join("a.txt"), "custom:flag", Some("1")).unwrap();
    let diff = wc.properties_diff(&wc_dir.join("a.txt")).unwrap();
    assert_eq!(
        diff,
        vec![
            PropertyDiff { name: "custom:flag".into(), value: Some("1".into()), base_value: None },
            PropertyDiff { name: "svn:eol-style".into(), value: Some("LF".into()), base_value: Some("native".into()) },
        ]
    );

    // Recursive property set applies to nested directory files.
    wc.set_property_recursive(&wc_dir.join("sub"), "svn:mime-type", Some("text/plain"), true).unwrap();
    let b_props = wc.properties(&wc_dir.join("sub/b.txt")).unwrap();
    assert_eq!(b_props, vec![("svn:mime-type".into(), "text/plain".into())]);

    // Newly added file without BASE does not error in properties_diff.
    std::fs::write(wc_dir.join("new.txt"), "new\n").unwrap();
    r.svn(&wc_dir, &["add", "-q", "new.txt"]);
    wc.set_property(&wc_dir.join("new.txt"), "svn:needs-lock", Some("*")).unwrap();
    assert_eq!(
        wc.properties_diff(&wc_dir.join("new.txt")).unwrap(),
        vec![PropertyDiff { name: "svn:needs-lock".into(), value: Some("*".into()), base_value: None }]
    );

    // Cleanup with remove_unversioned deletes untracked files.
    let junk = wc_dir.join("untracked.tmp");
    std::fs::write(&junk, "temp").unwrap();
    wc.cleanup_with_options(&CleanupOptions { remove_unversioned: true, ..CleanupOptions::default() }, &cancel)
        .unwrap();
    assert!(!junk.exists());

    // Update directory with explicit depth & revision.
    let updated = wc
        .update_with_options(
            &[wc_dir.join("sub")],
            &UpdateOptions {
                revision: Some("3".into()),
                depth: Some(Depth::Infinity),
                set_depth: false,
                ignore_externals: true,
            },
            &cancel,
            &|_| {},
        )
        .unwrap();
    assert_eq!(updated.revision, Some(3));
    assert_eq!(updated.added, 1);
    assert!(wc_dir.join("sub/c.txt").exists());
}

#[test]
fn cleanup_only_removes_files_in_externals_when_requested() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let cancel = CancellationToken::new();
    wc.set_property(wc.root(), "svn:externals", Some("^/branches ext\n")).unwrap();
    common::commit(&wc, &[wc.root().to_path_buf()], "external");
    wc.update(&[], None, &cancel).unwrap();
    let ext = wc.root().join("ext");
    r.svn(&ext, &["propset", "svn:ignore", "*.tmp", "."]);
    let untracked = ext.join("notes.txt");
    let ignored = ext.join("scratch.tmp");
    let local = wc.root().join("local.txt");
    for path in [&untracked, &ignored, &local] {
        std::fs::write(path, "data").unwrap();
    }
    let mut opts = CleanupOptions { remove_unversioned: true, remove_ignored: true, ..Default::default() };
    wc.cleanup_with_options(&opts, &cancel).unwrap();
    assert!(!local.exists());
    assert!(untracked.exists());
    assert!(ignored.exists());

    opts.include_externals = true;
    wc.cleanup_with_options(&opts, &cancel).unwrap();
    assert!(!untracked.exists());
    assert!(!ignored.exists());
}

#[test]
fn cleanup_scopes_deletion_to_project_preserves_nested_vcs_and_escapes_ignore_literals() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let cancel = CancellationToken::new();

    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::create_dir_all(seed.join("sub")).unwrap();
    std::fs::write(seed.join("sub/file.txt"), "ok\n").unwrap();
    r.svn(&seed, &["add", "-q", "sub"]);
    r.svn(&seed, &["commit", "-q", "-m", "seed sub"]);

    let full_wc = r.base.join("full-wc");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, full_wc.to_str().unwrap()]);

    // Untracked sibling outside sub/ MUST survive cleanup run on sub/.
    let sibling = full_wc.join("sibling_untracked.txt");
    std::fs::write(&sibling, "keep me\n").unwrap();

    // Untracked normal file inside sub/ MUST be removed, while nested Git repo MUST survive.
    let sub_root = full_wc.join("sub");
    let inside_untracked = sub_root.join("junk.tmp");
    std::fs::write(&inside_untracked, "delete me\n").unwrap();
    let nested_git = sub_root.join("nested-git");
    std::fs::create_dir_all(nested_git.join(".git")).unwrap();
    std::fs::write(nested_git.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(nested_git.join("readme.md"), "repo\n").unwrap();

    let sub_wc = WorkingCopy::discover(&sub_root, common::ctx()).unwrap().expect("sub wc");
    sub_wc
        .cleanup_with_options(&CleanupOptions { remove_unversioned: true, ..CleanupOptions::default() }, &cancel)
        .unwrap();

    assert!(!inside_untracked.exists(), "untracked file inside sub/ should be deleted");
    assert!(sibling.exists(), "untracked sibling outside sub/ must be preserved");
    assert!(nested_git.join(".git/HEAD").exists(), "nested .git repository must not be deleted");
    assert!(nested_git.join("readme.md").exists(), "files inside nested git repository must not be deleted");

    // Escaped literal ignore pattern matches `report[1].log` only, not `report1.log`.
    std::fs::write(sub_root.join("report[1].log"), "a\n").unwrap();
    std::fs::write(sub_root.join("report1.log"), "b\n").unwrap();
    sub_wc.ignore(&sub_root, "report[[]1[]].log").unwrap();
    let visible: Vec<String> = sub_wc.entries(&[]).unwrap().into_iter().map(|e| e.path).collect();
    assert!(!visible.iter().any(|p| p.ends_with("report[1].log")), "{visible:?}");
    assert!(visible.iter().any(|p| p.ends_with("report1.log")), "{visible:?}");
}

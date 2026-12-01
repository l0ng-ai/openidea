//! Integration tests for Subversion working copy operations (ignore, property diffs, cleanup, update options, URL lookup).
mod common;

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

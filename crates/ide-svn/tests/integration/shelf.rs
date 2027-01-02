//! Shelve Changes in a working copy: the patch the shelf keeps and the rollback after it.

use crate::common::{all_changes, commit, repo, svn_status, write};
use ide_core::CancellationToken;

/// A file changed between saving its patch on the shelf and rolling it back is left alone.
#[test]
fn a_file_changed_after_its_patch_was_taken_is_not_reverted() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "one\n");
    repo.svn(wc.root(), &["add", "-q", "a.txt"]);
    repo.svn(wc.root(), &["commit", "-q", "-m", "a"]);
    std::fs::write(&a, "one\ntwo\n").unwrap();
    let patch = wc.shelf_patch(std::slice::from_ref(&a)).unwrap();
    assert!(patch.starts_with("diff --git a/a.txt b/a.txt\n"), "{patch}");
    std::fs::write(&a, "one\ntwo\nthree\n").unwrap();
    assert!(wc.shelf_revert(std::slice::from_ref(&a), &patch).is_err());
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "one\ntwo\nthree\n");
    // Unchanged since: rolled back.
    let patch = wc.shelf_patch(std::slice::from_ref(&a)).unwrap();
    wc.shelf_revert(std::slice::from_ref(&a), &patch).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "one\n");
}

/// A move is shelved as the deletion of its source and the addition of its destination, so
/// rolling back both halves loses nothing.
#[test]
fn a_moved_file_is_shelved_with_its_source() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    write(&wc, "a.txt", "one\n");
    repo.svn(wc.root(), &["add", "-q", "a.txt"]);
    repo.svn(wc.root(), &["commit", "-q", "-m", "a"]);
    repo.svn(wc.root(), &["move", "-q", "a.txt", "b.txt"]);
    let b = wc.root().join("b.txt");
    let patch = wc.shelf_patch(std::slice::from_ref(&b)).unwrap();
    assert!(patch.contains("diff --git a/a.txt b/a.txt\ndeleted file mode"), "{patch}");
    assert!(patch.contains("diff --git a/b.txt b/b.txt\nnew file mode"), "{patch}");
    wc.shelf_revert(std::slice::from_ref(&b), &patch).unwrap();
    assert_eq!(repo.svn(wc.root(), &["status"]), "");
    let outcome = wc.unshelve(&patch).unwrap();
    assert!(outcome.conflicts.is_empty(), "{outcome:?}");
    assert_eq!(std::fs::read_to_string(&b).unwrap(), "one\n");
    assert!(!wc.root().join("a.txt").exists());
}

/// A merge is shelved with the merge information it recorded: without it, the next merge would
/// bring the same revisions again.
#[test]
fn a_merge_keeps_its_merge_information() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    write(&wc, "a.txt", "one\n");
    repo.svn(wc.root(), &["add", "-q", "a.txt"]);
    commit(&wc, &[], "a");
    let (trunk, branch) = (format!("{}/trunk", repo.url), format!("{}/branches/x", repo.url));
    repo.svn(wc.root(), &["copy", "-q", "-m", "x", &trunk, &branch]);
    let on_branch = repo.base.join("x");
    repo.svn(&repo.base, &["checkout", "-q", &branch, "x"]);
    for text in ["one\ntwo\n", "one\ntwo\nthree\n"] {
        std::fs::write(on_branch.join("a.txt"), text).unwrap();
        repo.svn(&on_branch, &["commit", "-q", "-m", "edit"]);
    }
    let merge_shelve_unshelve = |revision: &str, recorded: &str| {
        wc.update(&[], None, &CancellationToken::new()).unwrap();
        wc.merge(&branch, Some(revision), &CancellationToken::new()).unwrap();
        let merged = svn_status(&repo, &wc);
        let patch = wc.shelf_patch(&all_changes(&wc)).unwrap();
        wc.shelf_revert(&all_changes(&wc), &patch).unwrap();
        assert_eq!(svn_status(&repo, &wc), "");
        let outcome = wc.unshelve(&patch).unwrap();
        assert!(outcome.conflicts.is_empty(), "{outcome:?}");
        assert_eq!(svn_status(&repo, &wc), merged);
        assert_eq!(repo.svn(wc.root(), &["propget", "svn:mergeinfo", "."]).trim_end(), recorded);
    };
    // Recorded for the first time, then added to.
    merge_shelve_unshelve("4", "/branches/x:4");
    commit(&wc, &[], "merge r4");
    merge_shelve_unshelve("5", "/branches/x:4-5");
    let eligible = repo.svn(wc.root(), &["mergeinfo", "--show-revs", "eligible", &branch, "."]);
    assert_eq!(eligible, "");
    commit(&wc, &[], "merge r5");

    // Taken away.
    repo.svn(wc.root(), &["propdel", "-q", "svn:mergeinfo", "."]);
    let patch = wc.shelf_patch(&all_changes(&wc)).unwrap();
    wc.shelf_revert(&all_changes(&wc), &patch).unwrap();
    assert!(wc.unshelve(&patch).unwrap().conflicts.is_empty());
    assert_eq!(repo.svn(wc.root(), &["proplist", "."]), "");
}

/// The Changes view lists the files of a new folder and not the folder, whose properties are
/// shelved with them.
#[test]
fn a_new_folder_keeps_its_properties() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let files = ["lib/a.txt", "lib/deep/b.txt"].map(|name| write(&wc, name, "x\n"));
    repo.svn(wc.root(), &["add", "-q", "lib"]);
    repo.svn(wc.root(), &["propset", "-q", "svn:ignore", "*.o\n", "lib"]);
    repo.svn(wc.root(), &["propset", "-q", "note", "kept", "lib/deep"]);
    let changes = all_changes(&wc);
    assert_eq!(changes, files);
    let properties = || {
        let ignore = repo.svn(wc.root(), &["propget", "svn:ignore", "lib"]);
        (ignore.trim_end().to_owned(), repo.svn(wc.root(), &["propget", "note", "lib/deep"]).trim_end().to_owned())
    };
    let before = (svn_status(&repo, &wc), properties());
    let patch = wc.shelf_patch(&changes).unwrap();
    wc.shelf_revert(&changes, &patch).unwrap();
    assert!(!wc.root().join("lib").exists());
    let outcome = wc.unshelve(&patch).unwrap();
    assert!(outcome.conflicts.is_empty(), "{outcome:?}");
    assert_eq!((svn_status(&repo, &wc), properties()), before);

    // Only one of its files: the folder stays, with the properties it has.
    let patch = wc.shelf_patch(&changes[..1]).unwrap();
    assert!(!patch.contains("b.txt"), "{patch}");
    wc.shelf_revert(&changes[..1], &patch).unwrap();
    assert!(files[1].exists() && !files[0].exists());
    let outcome = wc.unshelve(&patch).unwrap();
    assert!(outcome.conflicts.is_empty(), "{outcome:?}");
    assert_eq!((svn_status(&repo, &wc), properties()), before);
}

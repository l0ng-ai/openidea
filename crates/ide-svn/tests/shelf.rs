//! Shelve Changes in a working copy: the patch the shelf keeps and the rollback after it.
mod common;

use common::{repo, write};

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

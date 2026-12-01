//! Renames, moves, undo of moves and Rollback (`discard`) of moved folders, after IntelliJ's
//! svn4idea `SvnRenameTest.kt` and `SvnRollbackTest.java`: the scenarios, in our own words.
//!
//! The IDE changes the disk first and then tells the backend (`file_moved`, `files_added`,
//! `files_deleted`); an undo is the IDE moving the file back the same way. Rollback in the
//! Changes view discards the rows chosen, a folder taking the rows below it.

mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::{Backend, ChangeKind, LogQuery};
use std::path::PathBuf;

/// What the project tree does for a move or rename: the disk first, then `file_moved`.
fn mv(wc: &WorkingCopy, from: &str, to: &str) {
    let (from, to) = (wc.root().join(from), wc.root().join(to));
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    std::fs::rename(&from, &to).unwrap();
    wc.file_moved(&from, &to).unwrap();
}

/// `svn status`, one string per entry with its `> moved …` lines, spaces collapsed, sorted.
/// What is below a deleted folder is left out: svn 1.15 does not list it, IntelliJ's svn did.
fn status_lines(repo: &Repo, wc: &WorkingCopy) -> Vec<String> {
    let mut entries: Vec<(String, Vec<String>)> = Vec::new();
    for line in svn_status(repo, wc).replace('\\', "/").lines().filter(|l| !l.trim().is_empty()) {
        let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
        match entries.last_mut() {
            Some((_, moves)) if line.starts_with('>') => moves.push(line),
            _ => entries.push((line, Vec::new())),
        }
    }
    let deleted: Vec<String> = entries
        .iter()
        .filter_map(|(e, _)| e.strip_prefix("D ").map(|p| format!("{}/", p.trim_start_matches("+ "))))
        .collect();
    let mut lines: Vec<String> = entries
        .into_iter()
        .filter(|(e, _)| {
            !(e.starts_with("D ") && deleted.iter().any(|d| e[2..].trim_start_matches("+ ").starts_with(d)))
        })
        .map(|(entry, mut moves)| {
            moves.sort();
            std::iter::once(entry).chain(moves).collect::<Vec<_>>().join(" ")
        })
        .collect();
    lines.sort();
    lines
}

/// The paths Rollback discards when `under` (a folder, or "" for everything) is chosen in
/// the Changes view: every row at or below it except unversioned files.
fn rollback_paths(wc: &WorkingCopy, under: &str) -> Vec<PathBuf> {
    let dir = wc.root().join(under);
    wc.status()
        .unwrap()
        .into_iter()
        .filter(|f| f.unstaged != Some(ChangeKind::Untracked))
        .map(|f| PathBuf::from(f.path))
        .filter(|p| p.starts_with(&dir))
        .collect()
}

fn renamed(wc: &WorkingCopy) -> Vec<(String, Option<String>)> {
    wc.status()
        .unwrap()
        .into_iter()
        .filter(|f| f.renamed_from.is_some())
        .map(|f| (f.rel_path, f.renamed_from))
        .collect()
}

fn read(wc: &WorkingCopy, rel: &str) -> String {
    std::fs::read_to_string(wc.root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// `app/lib` with two files and `app/vendor` with three, committed: IntelliJ's `SubTree`.
fn tree(repo: &Repo) -> WorkingCopy {
    let wc = repo.checkout("wc");
    write(&wc, "app/lib/one.txt", "one\n");
    write(&wc, "app/lib/two.txt", "two\n");
    for name in ["x", "y", "z"] {
        write(&wc, &format!("app/vendor/{name}.txt"), "vendored\n");
    }
    wc.files_added(&[wc.root().join("app")]).unwrap();
    commit(&wc, &[], "base");
    wc
}

fn update(wc: &WorkingCopy) {
    wc.update(&[], None, &CancellationToken::new()).unwrap();
}

/// SvnRenameTest testSimpleRename, testRenameReplace, testDoubleRename: what svn records for
/// a rename, a rename onto the name another file just left, and two renames in a row.
#[test]
fn renames_of_a_file_as_svn_records_them() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "notes.txt", "notes\n");
    write(&wc, "draft.txt", "draft\n");
    wc.files_added(&[p("notes.txt"), p("draft.txt")]).unwrap();
    commit(&wc, &[], "base");

    mv(&wc, "notes.txt", "renamed.txt");
    assert_eq!(
        status_lines(&repo, &wc),
        ["A + renamed.txt > moved from notes.txt", "D notes.txt > moved to renamed.txt"]
    );
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert!(wc.status().unwrap().is_empty() && read(&wc, "notes.txt") == "notes\n");

    // notes -> notes-old, then draft -> notes: a replacement by a move.
    mv(&wc, "notes.txt", "notes-old.txt");
    mv(&wc, "draft.txt", "notes.txt");
    assert_eq!(
        status_lines(&repo, &wc),
        [
            "A + notes-old.txt > moved from notes.txt",
            "D draft.txt > moved to notes.txt",
            "R + notes.txt > moved from draft.txt > moved to notes-old.txt",
        ]
    );
    assert_eq!(read(&wc, "notes.txt"), "draft\n");
    assert_eq!(read(&wc, "notes-old.txt"), "notes\n");
    assert_eq!(
        renamed(&wc),
        [
            ("notes-old.txt".to_owned(), Some("notes.txt".to_owned())),
            ("notes.txt".to_owned(), Some("draft.txt".to_owned()))
        ]
    );
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));
    assert_eq!((read(&wc, "notes.txt").as_str(), read(&wc, "draft.txt").as_str()), ("notes\n", "draft\n"));
    assert!(!p("notes-old.txt").exists());

    // Two renames in a row: one move, from the first name to the last.
    mv(&wc, "notes.txt", "second.txt");
    mv(&wc, "second.txt", "third.txt");
    assert_eq!(status_lines(&repo, &wc), ["A + third.txt > moved from notes.txt", "D notes.txt > moved to third.txt"]);
}

/// SvnRenameTest testRenameAddedPackage, testMoveToNewPackage, testMoveToNewPackageCommitted:
/// a new folder renamed stays plain new files; a file moved into a folder the IDE just made.
#[test]
fn renames_and_moves_of_new_files_and_folders() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);

    // A new folder with a new file in it, renamed before any commit.
    write(&wc, "fresh/f.txt", "f\n");
    wc.files_added(&[p("fresh")]).unwrap();
    mv(&wc, "fresh", "fresher");
    assert_eq!(status_lines(&repo, &wc), ["A fresher", "A fresher/f.txt"]);
    assert_eq!(rows(&wc), ["fresher/f.txt:Added"]);
    assert!(!p("fresh").exists());
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert!(wc.status().unwrap().is_empty() && !p("fresher").exists());

    // A new file moved into a folder the IDE creates (and adds) for it.
    write(&wc, "loose.txt", "l\n");
    wc.files_added(&[p("loose.txt")]).unwrap();
    std::fs::create_dir(p("pkg")).unwrap();
    wc.files_added(&[p("pkg")]).unwrap();
    mv(&wc, "loose.txt", "pkg/loose.txt");
    assert_eq!(status_lines(&repo, &wc), ["A pkg", "A pkg/loose.txt"]);
    commit(&wc, &[], "new");

    // A committed file moved into a new folder: a move, the folder plainly new.
    std::fs::create_dir(p("pkg2")).unwrap();
    wc.files_added(&[p("pkg2")]).unwrap();
    mv(&wc, "pkg/loose.txt", "pkg2/loose.txt");
    assert_eq!(
        status_lines(&repo, &wc),
        ["A + pkg2/loose.txt > moved from pkg/loose.txt", "A pkg2", "D pkg/loose.txt > moved to pkg2/loose.txt"]
    );
    assert_eq!(renamed(&wc), [("pkg2/loose.txt".to_owned(), Some("pkg/loose.txt".to_owned()))]);
}

/// SvnRenameTest testRenamePackageWithChildren, testRollbackRenameDir, testCommitAfterRenameDir;
/// SvnRollbackTest testRollbackMoveDir: a folder renamed or moved takes everything in it
/// along, Rollback of its row takes it all back, and after a commit history follows.
#[test]
fn a_folder_rename_takes_its_files_rollback_and_commit() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "child/a.txt", "a\n");
    write(&wc, "child/grand/b.txt", "b\n");
    wc.files_added(&[p("child")]).unwrap();
    commit(&wc, &[], "base");

    mv(&wc, "child", "renamed");
    assert_eq!(status_lines(&repo, &wc), ["A + renamed > moved from child", "D child > moved to renamed",]);
    // One row stands for the folder and everything moved with it.
    assert_eq!(rows(&wc), ["renamed:Renamed"]);
    assert_eq!(renamed(&wc), [("renamed".to_owned(), Some("child".to_owned()))]);

    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert!(!p("renamed").exists());
    assert!(p("child/a.txt").is_file() && p("child/grand/b.txt").is_file());
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));

    // Moved into another folder (SvnRollbackTest's source into target), then rolled back.
    let wc2 = tree(&repo);
    let q = |n: &str| wc2.root().join(n);
    mv(&wc2, "app/lib", "app/vendor/lib");
    assert_eq!(rows(&wc2), ["app/vendor/lib:Renamed"]);
    wc2.discard(&rollback_paths(&wc2, "app/vendor")).unwrap();
    assert!(wc2.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc2));
    assert!(q("app/lib/one.txt").is_file() && q("app/lib/two.txt").is_file() && !q("app/vendor/lib").exists());

    // Renamed and committed: the file's history goes back past the rename.
    mv(&wc, "child", "renamed");
    commit(&wc, &[], "rename the folder");
    assert!(wc.status().unwrap().is_empty());
    let history = log(&wc, LogQuery { path: Some(p("renamed/a.txt").into()), ..Default::default() });
    assert_eq!(history.len(), 2, "the rename and the commit that added it: {history:?}");
}

/// SvnRenameTest testMovePackageToParent: a folder moved up out of its parent.
#[test]
fn a_folder_moved_to_its_grandparent() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "child/grand/a.txt", "a\n");
    wc.files_added(&[p("child")]).unwrap();
    commit(&wc, &[], "base");
    mv(&wc, "child/grand", "grand");
    assert_eq!(status_lines(&repo, &wc), ["A + grand > moved from child/grand", "D child/grand > moved to grand"]);
    assert_eq!(renamed(&wc), [("grand".to_owned(), Some("child/grand".to_owned()))]);
    assert!(p("grand/a.txt").is_file() && p("child").is_dir() && !p("child/grand").exists());
}

/// SvnRenameTest testRenameFileRenameDir: a file renamed, then the folder it is in. What svn
/// records; Commit of every change is in
/// `commit_of_every_change_after_a_file_and_then_its_folder_renamed`.
#[test]
fn a_file_then_its_folder_renamed() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "child/a.txt", "a\n");
    write(&wc, "child/grand/b.txt", "b\n");
    wc.files_added(&[p("child")]).unwrap();
    commit(&wc, &[], "base");
    mv(&wc, "child/a.txt", "child/a-new.txt");
    mv(&wc, "child", "renamed");
    assert_eq!(
        status_lines(&repo, &wc),
        [
            "A + renamed > moved from child",
            "A + renamed/a-new.txt > moved from renamed/a.txt",
            "D + renamed/a.txt > moved to renamed/a-new.txt",
            "D child > moved to renamed",
        ]
    );
    assert_eq!(read(&wc, "renamed/a-new.txt"), "a\n");
    // Explicitly naming both halves of both moves commits them.
    commit(&wc, &[p("renamed"), p("child"), p("renamed/a-new.txt"), p("renamed/a.txt")], "both renames");
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));
    let fresh = repo.checkout("fresh");
    assert!(fresh.root().join("renamed/a-new.txt").is_file() && fresh.root().join("renamed/grand/b.txt").is_file());
    assert!(!fresh.root().join("child").exists());
}

/// SvnRenameTest testUndoMovePackage, testUndoMoveCommittedPackage, testUndoNewMove: the IDE
/// moves a folder (or a new file) to another folder and back.
#[test]
fn undo_of_moves_across_folders() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "first/child/a.txt", "a\n");
    std::fs::create_dir_all(p("second")).unwrap();
    std::fs::create_dir_all(p("sink")).unwrap();
    std::fs::create_dir_all(p("source")).unwrap();
    wc.files_added(&[p("first"), p("second"), p("sink"), p("source")]).unwrap();
    commit(&wc, &[], "base");

    mv(&wc, "first/child", "second/child");
    assert_eq!(rows(&wc), ["second/child:Renamed"]);
    mv(&wc, "second/child", "first/child");
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));
    assert!(p("first/child/a.txt").is_file() && !p("second/child").exists());

    // Committed, then undone: a move the other way.
    mv(&wc, "first/child", "second/child");
    commit(&wc, &[], "move");
    mv(&wc, "second/child", "first/child");
    assert_eq!(
        status_lines(&repo, &wc),
        ["A + first/child > moved from second/child", "D second/child > moved to first/child",]
    );
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    update(&wc);

    // A new file moved between committed folders and back: new where it was.
    write(&wc, "source/n.txt", "n\n");
    wc.files_added(&[p("source/n.txt")]).unwrap();
    mv(&wc, "source/n.txt", "sink/n.txt");
    assert_eq!(status_lines(&repo, &wc), ["A sink/n.txt"]);
    mv(&wc, "sink/n.txt", "source/n.txt");
    assert_eq!(status_lines(&repo, &wc), ["A source/n.txt"]);
}

/// SvnRenameTest testMoveToUnversioned, testUndoMoveToUnversioned,
/// testUndoMoveUnversionedToUnversioned, testUndoMoveAddedToUnversioned,
/// testUndoMoveToUnversionedCommitted. A deliberate difference: IntelliJ records a move into
/// an unversioned folder as a deletion and leaves the folder unversioned; here `svn move
/// --parents` adds the folder (only it, not what else is in it) and the move keeps its
/// history. What both agree on: nothing is lost and an undo puts the files back.
#[test]
fn moves_into_an_unversioned_folder_and_back() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "child/a.txt", "a\n");
    wc.files_added(&[p("child")]).unwrap();
    commit(&wc, &[], "base");
    write(&wc, "plain/other.txt", "mine\n");
    assert_eq!(status_lines(&repo, &wc), ["? plain"]);

    mv(&wc, "child", "plain/child");
    assert_eq!(
        status_lines(&repo, &wc),
        ["? plain/other.txt", "A + plain/child > moved from child", "A plain", "D child > moved to plain/child"]
    );
    assert_eq!(read(&wc, "plain/child/a.txt"), "a\n");
    // Undone: the files are back and unchanged; the folder stays added until discarded.
    mv(&wc, "plain/child", "child");
    assert_eq!(status_lines(&repo, &wc), ["? plain/other.txt", "A plain"]);
    assert_eq!(read(&wc, "child/a.txt"), "a\n");
    wc.unstage(&[p("plain")]).unwrap();
    assert_eq!(status_lines(&repo, &wc), ["? plain"]);
    assert_eq!(read(&wc, "plain/other.txt"), "mine\n");

    // An unversioned file moved into the unversioned folder and back: nothing to record.
    write(&wc, "loose.txt", "l\n");
    mv(&wc, "loose.txt", "plain/loose.txt");
    assert_eq!(status_lines(&repo, &wc), ["? plain"]);
    mv(&wc, "plain/loose.txt", "loose.txt");
    assert_eq!(status_lines(&repo, &wc), ["? loose.txt", "? plain"]);

    // A new file moved into it and back: still new (IntelliJ leaves it unversioned).
    wc.files_added(&[p("loose.txt")]).unwrap();
    mv(&wc, "loose.txt", "plain/loose.txt");
    assert_eq!(status_lines(&repo, &wc), ["? plain/other.txt", "A plain", "A plain/loose.txt"]);
    mv(&wc, "plain/loose.txt", "loose.txt");
    assert_eq!(status_lines(&repo, &wc), ["? plain/other.txt", "A loose.txt", "A plain"]);
    wc.discard(&[p("loose.txt")]).unwrap();
    wc.unstage(&[p("plain")]).unwrap();

    // Committed, then undone: the history follows both ways.
    mv(&wc, "child", "plain/child");
    commit(&wc, &[p("plain/child"), p("child")], "into plain");
    mv(&wc, "plain/child", "child");
    assert_eq!(
        status_lines(&repo, &wc),
        ["? plain/other.txt", "A + child > moved from plain/child", "D plain/child > moved to child"]
    );
    assert_eq!(read(&wc, "plain/other.txt"), "mine\n");
}

/// SvnRollbackTest testRollbackDeepEdit, testKeepOneUnderRenamed, testKeepDeepProperty,
/// testRollbackRenameDirWithUnversionedDir (its edit), testListAllChangesForRevert: a folder
/// rename with edits, a property and renames inside it. Deliberate difference: discarding the
/// moved folder discards everything in it (a folder stands for what is below it, as in the
/// Changes tree), where IntelliJ keeps the inner edits and renames when only the folder's
/// rename is rolled back.
#[test]
fn discarding_a_moved_folder_discards_what_changed_inside_it() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);
    write(&wc, "app/lib/inner/deep.txt", "deep\n");
    wc.files_added(&[p("app/lib/inner")]).unwrap();
    commit(&wc, &[], "inner");
    update(&wc);

    // Edits at two depths, a property, an inner rename, then the folder's rename.
    std::fs::write(p("app/lib/one.txt"), "edited\n").unwrap();
    std::fs::write(p("app/lib/inner/deep.txt"), "edited deep\n").unwrap();
    wc.set_property(&p("app/lib/inner/deep.txt"), "review", Some("pending")).unwrap();
    mv(&wc, "app/lib/inner", "app/lib/inner2");
    mv(&wc, "app/lib", "app/renamed");
    let lines = status_lines(&repo, &wc);
    for line in [
        "A + app/renamed > moved from app/lib",
        "A + app/renamed/inner2 > moved from app/renamed/inner",
        "D + app/renamed/inner > moved to app/renamed/inner2",
        "M + app/renamed/one.txt",
        "MM + app/renamed/inner2/deep.txt",
    ] {
        assert!(lines.contains(&line.to_owned()), "{line} in {lines:?}");
    }
    // The property moved with the file, through both renames.
    assert_eq!(
        wc.properties(&p("app/renamed/inner2/deep.txt")).unwrap(),
        [("review".to_owned(), "pending".to_owned())]
    );
    assert_eq!(read(&wc, "app/renamed/inner2/deep.txt"), "edited deep\n");

    // The folder (and one file in it) discarded: everything in it is back as committed.
    wc.discard(&[p("app/renamed"), p("app/renamed/one.txt")]).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));
    assert!(!p("app/renamed").exists());
    assert_eq!(read(&wc, "app/lib/one.txt"), "one\n");
    assert_eq!(read(&wc, "app/lib/two.txt"), "two\n");
    assert_eq!(read(&wc, "app/lib/inner/deep.txt"), "deep\n");
    assert!(wc.properties(&p("app/lib/inner/deep.txt")).unwrap().is_empty());
}

/// SvnRollbackTest testRollbackMOveDirVariant, testRollbackWithDeepUnversioned,
/// testRollbackRenameDirWithUnversionedDir, testRollbackDirRenameWithDeepRenamesAndUnverioned;
/// SvnRenameTest testRollbackRenameWithUnversioned: unversioned files and folders inside a
/// moved folder move with it, and go back to where they were when the folder's move is
/// discarded.
#[test]
#[ignore = "bug: discarding a moved folder deletes the unversioned files that were inside it"]
fn discarding_a_moved_folder_puts_unversioned_files_back() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);
    write(&wc, "app/lib/inner/deep.txt", "deep\n");
    wc.files_added(&[p("app/lib/inner")]).unwrap();
    commit(&wc, &[], "inner");
    update(&wc);
    write(&wc, "app/lib/notes.txt", "mine\n");
    write(&wc, "app/lib/scratch/draft.txt", "mine too\n");
    write(&wc, "app/lib/inner/local.txt", "deeper\n");

    // Into another folder.
    mv(&wc, "app/lib", "app/vendor/lib");
    assert_eq!(read(&wc, "app/vendor/lib/notes.txt"), "mine\n");
    assert!(!p("app/lib/notes.txt").exists());
    wc.discard(&[p("app/vendor/lib")]).unwrap();
    assert!(wc.status().unwrap().iter().all(|f| f.unstaged == Some(ChangeKind::Untracked)), "{:?}", rows(&wc));
    assert!(!p("app/vendor/lib").exists());
    assert_eq!(read(&wc, "app/lib/one.txt"), "one\n");
    assert_eq!(read(&wc, "app/lib/notes.txt"), "mine\n");
    assert_eq!(read(&wc, "app/lib/scratch/draft.txt"), "mine too\n");
    assert_eq!(read(&wc, "app/lib/inner/local.txt"), "deeper\n");

    // Renamed, with an inner folder renamed first.
    mv(&wc, "app/lib/inner", "app/lib/inner2");
    mv(&wc, "app/lib", "app/renamed");
    assert_eq!(read(&wc, "app/renamed/inner2/local.txt"), "deeper\n");
    wc.discard(&[p("app/renamed")]).unwrap();
    assert!(!p("app/renamed").exists());
    assert_eq!(read(&wc, "app/lib/notes.txt"), "mine\n");
    assert_eq!(read(&wc, "app/lib/scratch/draft.txt"), "mine too\n");
    assert_eq!(read(&wc, "app/lib/inner/local.txt"), "deeper\n");
    assert_eq!(
        rows(&wc),
        ["app/lib/inner/local.txt:Untracked", "app/lib/notes.txt:Untracked", "app/lib/scratch:Untracked"]
    );
}

/// SvnRollbackTest testRollbackDirWithIgnored, testRollbackDirWithCommittedIgnored: an ignored
/// file in a renamed folder; Rollback of the folder's row puts it back. With the ignore rule
/// only local, the rule is rolled back too and the file is unversioned again; committed, it
/// stays ignored.
#[test]
#[ignore = "bug: discarding a moved folder deletes the ignored files that were inside it"]
fn discarding_a_moved_folder_puts_ignored_files_back() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);
    write(&wc, "app/lib/cache.bin", "cache\n");
    wc.ignore(&p("app/lib"), "cache.bin").unwrap();
    assert_eq!(rows(&wc), ["app/lib:Modified"]);

    mv(&wc, "app/lib", "app/renamed");
    assert_eq!(rows(&wc), ["app/renamed:Renamed"]);
    assert!(!p("app/lib/cache.bin").exists() && p("app/renamed/cache.bin").exists());
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert_eq!(read(&wc, "app/lib/cache.bin"), "cache\n");
    assert!(!p("app/renamed").exists());
    assert_eq!(rows(&wc), ["app/lib/cache.bin:Untracked"]);

    // The rule committed.
    wc.ignore(&p("app/lib"), "cache.bin").unwrap();
    commit(&wc, &[p("app/lib")], "ignore the cache");
    update(&wc);
    mv(&wc, "app/lib", "app/renamed");
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert_eq!(read(&wc, "app/lib/cache.bin"), "cache\n");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// SvnRollbackTest testListAllChangesForRevert; SvnRenameTest testRollbackRenameWithUnversioned
/// (the folder has a change of its own): a moved folder with an edited or an unversioned file
/// inside still has its own row, so Rollback of every row takes the move back.
#[test]
fn a_moved_folder_keeps_its_row_when_something_inside_it_changes() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);

    std::fs::write(p("app/lib/one.txt"), "edited\n").unwrap();
    mv(&wc, "app/lib", "app/renamed");
    assert_eq!(rows(&wc), ["app/renamed/one.txt:Modified", "app/renamed:Renamed"]);
    wc.discard(&rollback_paths(&wc, "")).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));
    assert_eq!(read(&wc, "app/lib/one.txt"), "one\n");
    assert!(!p("app/renamed").exists());

    write(&wc, "app/lib/notes.txt", "mine\n");
    mv(&wc, "app/lib", "app/renamed");
    assert_eq!(rows(&wc), ["app/renamed/notes.txt:Untracked", "app/renamed:Renamed"]);
}

/// SvnRenameTest testRenameFileRenameDir: a file renamed, then its folder; Commit of every
/// change (nothing chosen) commits both moves.
#[test]
fn commit_of_every_change_after_a_file_and_then_its_folder_renamed() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    mv(&wc, "app/lib/one.txt", "app/lib/uno.txt");
    mv(&wc, "app/lib", "app/renamed");
    commit(&wc, &[], "both renames");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let fresh = repo.checkout("fresh");
    assert!(fresh.root().join("app/renamed/uno.txt").is_file() && !fresh.root().join("app/lib").exists());
}

/// SvnRollbackTest testRollbackLocallyDeletedSimpleDir, testRollbackAddedLocallyDeleted,
/// testRollbackMovedDirectoryLocallyDeleted: files and folders deleted from disk outside the
/// IDE, rolled back by folder.
#[test]
fn rollback_of_folders_deleted_from_disk() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);

    // A committed folder gone from disk: both files listed, the folder restored.
    std::fs::remove_dir_all(p("app/lib")).unwrap();
    assert_eq!(rows(&wc), ["app/lib/one.txt:Deleted", "app/lib/two.txt:Deleted"]);
    wc.discard(&rollback_paths(&wc, "app/lib")).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));
    assert_eq!(read(&wc, "app/lib/two.txt"), "two\n");

    // New files and a new folder, then gone from disk: the folder and the file discarded.
    write(&wc, "app/lib/f1.txt", "1\n");
    write(&wc, "app/lib/newdir/f2.txt", "2\n");
    wc.files_added(&[p("app/lib/f1.txt"), p("app/lib/newdir")]).unwrap();
    std::fs::remove_file(p("app/lib/f1.txt")).unwrap();
    std::fs::remove_dir_all(p("app/lib/newdir")).unwrap();
    assert_eq!(rows(&wc), ["app/lib/f1.txt:Deleted", "app/lib/newdir/f2.txt:Deleted"]);
    wc.discard(&[p("app/lib/newdir"), p("app/lib/f1.txt")]).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{}", svn_status(&repo, &wc));

    // A moved folder gone from disk: discarding it leaves the source's deletion, as in IntelliJ.
    mv(&wc, "app/lib", "app/vendor/lib");
    std::fs::remove_dir_all(p("app/vendor/lib")).unwrap();
    wc.discard(&[p("app/vendor/lib")]).unwrap();
    assert_eq!(status_lines(&repo, &wc), ["D app/lib"]);
    assert_eq!(rows(&wc), ["app/lib:Deleted"]);
    assert!(!p("app/vendor/lib").exists());
}

/// SvnRollbackTest testRollbackAddedLocallyDeleted through the rows the Changes view lists: a
/// new folder gone from disk has no row of its own, only its files.
#[test]
#[ignore = "bug: Rollback of the rows of a new folder deleted from disk leaves the folder as a new Deleted row"]
fn rollback_of_the_rows_of_a_new_folder_deleted_from_disk() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);
    write(&wc, "app/lib/newdir/f2.txt", "2\n");
    wc.files_added(&[p("app/lib/newdir")]).unwrap();
    std::fs::remove_dir_all(p("app/lib/newdir")).unwrap();
    assert_eq!(rows(&wc), ["app/lib/newdir/f2.txt:Deleted"]);
    wc.discard(&rollback_paths(&wc, "app/lib/newdir")).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));
}

/// SvnRollbackTest testRollbackMovedDirectoryLocallyDeleted through the rows the Changes view
/// lists: a moved folder gone from disk shows its files as deleted.
#[test]
#[ignore = "bug: Rollback of the rows of a moved folder deleted from disk fails with E155038"]
fn rollback_of_the_rows_of_a_moved_folder_deleted_from_disk() {
    let Some(repo) = repo() else { return };
    let wc = tree(&repo);
    let p = |n: &str| wc.root().join(n);
    mv(&wc, "app/lib", "app/vendor/lib");
    std::fs::remove_dir_all(p("app/vendor/lib")).unwrap();
    wc.discard(&rollback_paths(&wc, "app/vendor/lib")).unwrap();
    assert_eq!(status_lines(&repo, &wc), ["D app/lib"]);
}

//! End-to-end checks against throwaway repositories (`svnadmin create`,
//! `file://` URLs): no server involved. Skipped when `svn` or `svnadmin` is
//! not installed.

use crate::common::*;
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_svn::{ResolveAccept, WorkingCopy};
use ide_vcs::{Backend, ChangeKind, CommitOptions, LogQuery};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[test]
fn changes_view_diff_annotate_and_log() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    assert!(WorkingCopy::discover(&repo.base, ctx()).unwrap().is_none(), "above the working copy is none");
    std::fs::create_dir(wc.root().join("deep")).unwrap();
    assert_eq!(WorkingCopy::discover(&wc.root().join("deep"), ctx()).unwrap().unwrap().root(), wc.root());
    assert_eq!(wc.repository().path, "/trunk");
    assert_eq!(kinds(&wc), [("deep".to_owned(), ChangeKind::Untracked)]);
    std::fs::remove_dir(wc.root().join("deep")).unwrap();

    let a = write(&wc, "a.txt", "one\ntwo\nthree\n");
    let b = write(&wc, "sub/b.txt", "b\n");
    assert_eq!(
        kinds(&wc),
        [("a.txt".to_owned(), ChangeKind::Untracked), ("sub/b.txt".to_owned(), ChangeKind::Untracked)]
    );
    wc.files_added(&[a.clone(), wc.root().join("sub")]).unwrap();
    assert_eq!(kinds(&wc), [("a.txt".to_owned(), ChangeKind::Added), ("sub/b.txt".to_owned(), ChangeKind::Added)]);
    assert!(wc.line_hunks(&a, "one\n", false, utf8()).unwrap().is_empty(), "a new file has no base");
    assert_eq!(wc.file_at(&a, None, utf8()).unwrap(), None);
    let first = commit(&wc, &[a.clone(), b.clone()], "add files\n\nwith a body");
    assert_eq!(first, "2");
    assert!(wc.status().unwrap().is_empty(), "the new folder went in with its file");

    std::fs::write(&a, "one\nTWO\nthree\nfour\n").unwrap();
    assert_eq!(kinds(&wc), [("a.txt".to_owned(), ChangeKind::Modified)]);
    assert!(wc.status_paths(std::slice::from_ref(&b)).unwrap().is_empty());
    assert_eq!(wc.status_paths(&[repo.base.join("elsewhere")]).unwrap().len(), 0);
    assert_eq!(wc.file_at(&a, None, utf8()).unwrap().as_deref(), Some("one\ntwo\nthree\n"));
    assert_eq!(wc.file_at(&a, Some("WT"), utf8()).unwrap().as_deref(), Some("one\nTWO\nthree\nfour\n"));
    let diff = wc.diff_text(&a, false, utf8()).unwrap();
    assert!(diff.starts_with("diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ "), "{diff}");
    assert!(diff.contains("-two\n+TWO\n") && diff.contains("+four\n"), "{diff}");
    let cancel = CancellationToken::new();
    assert_eq!(wc.working_tree_patch(None, None, 1 << 20, &cancel).unwrap(), diff);
    assert_eq!(wc.working_tree_patch(Some(&a), None, 10, &cancel).unwrap(), &diff[..10]);
    let hunks = wc.line_hunks(&a, "one\nTWO\nthree\n", false, utf8()).unwrap();
    assert_eq!((hunks.len(), hunks[0].start, hunks[0].old_text.as_str()), (1, 1, "two\n"));

    // The working file: its new lines are not committed yet.
    let blame = wc.blame(&a, None, None, utf8()).unwrap();
    assert_eq!(blame.len(), 4);
    assert_eq!((blame[0].commit.as_str(), blame[0].summary.as_str()), ("2", "add files"));
    assert!(blame[0].time_ms > 0.0);
    assert_eq!(blame[1].author, "Not Committed Yet");
    // A buffer that differs from the disk file.
    let blame = wc.blame(&a, Some("zero\none\ntwo\nthree\n"), None, utf8()).unwrap();
    let commits: Vec<&str> = blame.iter().map(|l| l.commit.as_str()).collect();
    assert_eq!(commits, [&"0".repeat(40), "2", "2", "2"]);

    let second = commit(&wc, &[], "change a\n\nwith detail");
    assert_eq!(second, "3");
    assert_eq!(log(&wc, LogQuery::default()), ["3", "2", "1"]);
    assert_eq!(log(&wc, LogQuery { path: Some(b.clone().into()), ..Default::default() }), ["2"]);
    assert_eq!(
        log(&wc, LogQuery { paths: vec![a.clone().into(), b.clone().into()], ..Default::default() }),
        ["3", "2"]
    );
    assert_eq!(log(&wc, LogQuery { text: Some("DETAIL".into()), ..Default::default() }), ["3"]);
    let page = wc.log(&LogQuery { skip: 1, limit: 1, ..Default::default() }, &cancel).unwrap();
    assert_eq!((page[0].id.as_str(), page[0].summary.as_str()), ("2", "add files"));
    assert_eq!(page[0].message, "add files\n\nwith a body");
    assert_eq!(page[0].graph_parents.as_deref(), Some(&["1".to_owned()][..]));

    let files = wc.commit_files("2").unwrap();
    let names: Vec<(&str, ChangeKind)> = files.iter().map(|f| (f.path.as_str(), f.kind)).collect();
    assert_eq!(names, [("a.txt", ChangeKind::Added), ("sub/b.txt", ChangeKind::Added)]);
    assert_eq!(wc.commit_files("3").unwrap()[0].kind, ChangeKind::Modified);
    let changes = wc.commits_changes(&["3".into(), "2".into()]).unwrap();
    assert_eq!(changes[0].path, "a.txt");
    assert_eq!(
        (changes[0].kind, changes[0].before.as_deref(), changes[0].after.as_deref()),
        (ChangeKind::Added, None, Some("3"))
    );
    let between = wc.diff_revisions("2", "3").unwrap();
    assert_eq!((between.len(), between[0].path.as_str(), between[0].kind), (1, "a.txt", ChangeKind::Modified));
    assert_eq!(wc.diff_with_worktree("2").unwrap().len(), 1);
    assert_eq!(wc.numstat_with_worktree("2").unwrap(), [("a.txt".to_owned(), 2, 1)]);
    assert_eq!(wc.file_at(&a, Some("2"), utf8()).unwrap().as_deref(), Some("one\ntwo\nthree\n"));
    assert_eq!(wc.file_at(&a, Some("3^"), utf8()).unwrap().as_deref(), Some("one\ntwo\nthree\n"));
    assert_eq!(wc.file_at(&a, Some("1"), utf8()).unwrap(), None, "not there yet");
    let blame = wc.blame(&a, None, Some("2"), utf8()).unwrap();
    assert_eq!(blame.len(), 3);

    // A newer revision than the working copy has: read through the path at that revision.
    let other = repo.checkout("other");
    let a2 = other.root().join("a.txt");
    std::fs::write(&a2, "from other\n").unwrap();
    assert_eq!(commit(&other, &[a2], "other change"), "4");
    assert_eq!(wc.file_at(&a, Some("4"), utf8()).unwrap().as_deref(), Some("from other\n"));
    assert_eq!(log(&wc, LogQuery::default())[0], "4", "the log shows the repository's newest revisions");

    // File modes come from svn:executable and svn:special.
    assert_eq!(wc.file_mode_at(&a, None).unwrap().as_deref(), Some("100644"));
    // Not `*`: Windows' svn expands it to the files of the folder; svn stores `*` either way.
    repo.svn(wc.root(), &["propset", "-q", "svn:executable", "ON", "a.txt"]);
    assert_eq!(wc.file_mode_at(&a, Some("WT")).unwrap().as_deref(), Some("100755"));
    assert_eq!(wc.file_mode_at(&a, None).unwrap().as_deref(), Some("100644"));
    assert_eq!(wc.file_mode_at(&a, Some("1")).unwrap(), None);
    assert_eq!(wc.file_mode_at(&wc.root().join("nothing"), Some("WT")).unwrap(), None);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("a.txt", wc.root().join("link")).unwrap();
        wc.files_added(&[wc.root().join("link")]).unwrap();
        assert_eq!(wc.file_mode_at(&wc.root().join("link"), Some("WT")).unwrap().as_deref(), Some("120000"));
    }

    assert!(wc.block_history(&a, None, (0, 1), utf8(), &cancel).is_err());
}

#[test]
fn stage_unstage_discard_and_moves() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "a\n");
    let b = write(&wc, "b.txt", "b\n");
    let c = write(&wc, "dir/c.txt", "c\n");
    wc.files_added(&[a.clone(), b.clone(), wc.root().join("dir")]).unwrap();
    commit(&wc, &[], "base");

    // Stage and unstage of new and deleted files leave the disk as it is.
    let n = write(&wc, "n.txt", "n\n");
    wc.stage(std::slice::from_ref(&n)).unwrap();
    assert_eq!(kinds(&wc), [("n.txt".to_owned(), ChangeKind::Added)]);
    wc.unstage(std::slice::from_ref(&n)).unwrap();
    assert_eq!(kinds(&wc), [("n.txt".to_owned(), ChangeKind::Untracked)]);
    assert!(n.exists());
    std::fs::remove_file(&b).unwrap();
    assert_eq!(kinds(&wc)[0], ("b.txt".to_owned(), ChangeKind::Deleted));
    wc.stage(std::slice::from_ref(&b)).unwrap();
    wc.unstage(std::slice::from_ref(&b)).unwrap();
    assert!(!b.exists(), "unstage keeps the file deleted");
    assert_eq!(kinds(&wc)[0], ("b.txt".to_owned(), ChangeKind::Deleted));

    // Discard: back to the base; new and unversioned files go away.
    std::fs::write(&a, "changed\n").unwrap();
    let added = write(&wc, "added.txt", "x\n");
    wc.files_added(std::slice::from_ref(&added)).unwrap();
    wc.discard(&[a.clone(), b.clone(), n.clone(), added.clone()]).unwrap();
    assert!(wc.status().unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "a\n");
    assert!(b.exists() && !n.exists() && !added.exists());

    // The IDE moves on disk first; the move is recorded with history.
    let moved = wc.root().join("new dir/moved.txt");
    std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
    std::fs::rename(&a, &moved).unwrap();
    wc.file_moved(&a, &moved).unwrap();
    assert!(!a.exists() && moved.exists());
    let status = wc.status().unwrap();
    let renamed = status.iter().find(|f| f.rel_path == "new dir/moved.txt").unwrap();
    assert_eq!((renamed.unstaged, renamed.renamed_from.as_deref()), (Some(ChangeKind::Renamed), Some("a.txt")));
    assert_eq!(status.len(), 1, "the source and the new folder are part of the rename: {status:?}");
    let rev = commit(&wc, std::slice::from_ref(&moved), "move a");
    let files = wc.commit_files(&rev).unwrap();
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(
        (files[0].path.as_str(), files[0].kind, files[0].old_path.as_deref()),
        ("new dir/moved.txt", ChangeKind::Renamed, Some("a.txt"))
    );
    assert_eq!(
        log(&wc, LogQuery { path: Some(moved.clone().into()), ..Default::default() }).len(),
        2,
        "history follows"
    );

    // A folder moved on disk.
    let dir2 = wc.root().join("dir2");
    std::fs::rename(wc.root().join("dir"), &dir2).unwrap();
    wc.file_moved(&wc.root().join("dir"), &dir2).unwrap();
    // svn lists the moved folder; its unchanged files move with it.
    assert_eq!(kinds(&wc), [("dir2".to_owned(), ChangeKind::Renamed)]);
    // Discard takes both halves of the move back.
    wc.discard(std::slice::from_ref(&dir2)).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{:?}", wc.status().unwrap());
    assert!(c.exists() && !dir2.exists());

    // Deleted from disk by the IDE.
    std::fs::remove_file(&c).unwrap();
    wc.files_deleted(std::slice::from_ref(&c)).unwrap();
    assert_eq!(kinds(&wc), [("dir/c.txt".to_owned(), ChangeKind::Deleted)]);
    commit(&wc, &[], "delete c");
    assert!(wc.status().unwrap().is_empty());

    // Moving an unversioned file records nothing.
    let u = write(&wc, "u.txt", "u\n");
    std::fs::rename(&u, wc.root().join("v.txt")).unwrap();
    wc.file_moved(&u, &wc.root().join("v.txt")).unwrap();
    assert_eq!(kinds(&wc), [("v.txt".to_owned(), ChangeKind::Untracked)]);
}

#[test]
fn copies_replacements_and_odd_names() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "1\n2\n3\n");
    let name = named("we@ird #1 中文.txt", "we@ird #1 déjà.txt");
    let odd = write(&wc, name, "x\n");
    wc.files_added(&[a.clone(), odd.clone()]).unwrap();
    commit(&wc, &[], "base");
    assert_eq!(wc.file_at(&odd, None, utf8()).unwrap().as_deref(), Some("x\n"));
    std::fs::write(&odd, "y\n").unwrap();
    assert_eq!(kinds(&wc), [(name.to_owned(), ChangeKind::Modified)]);
    commit(&wc, std::slice::from_ref(&odd), "odd 中文");
    assert_eq!(
        wc.log(&LogQuery { limit: 1, ..Default::default() }, &CancellationToken::new()).unwrap()[0].summary,
        "odd 中文"
    );

    // A copy diffs against its source, not as a new file.
    repo.svn(wc.root(), &["copy", "-q", "a.txt", "copy.txt"]);
    let copy = wc.root().join("copy.txt");
    std::fs::write(&copy, "1\n2\n3\n4\n").unwrap();
    assert_eq!(wc.file_at(&copy, None, utf8()).unwrap().as_deref(), Some("1\n2\n3\n"));
    let diff = wc.diff_text(&copy, false, utf8()).unwrap();
    assert!(diff.contains("+4\n") && !diff.contains("+1\n"), "{diff}");
    assert_eq!(wc.line_hunks(&copy, "1\n2\n3\n4\n", false, utf8()).unwrap().len(), 1);
    wc.discard(std::slice::from_ref(&copy)).unwrap();
    assert!(!copy.exists());

    // A replaced file (deleted, then added anew) is a modification of the old one.
    repo.svn(wc.root(), &["delete", "-q", "a.txt"]);
    std::fs::write(&a, "new\n").unwrap();
    repo.svn(wc.root(), &["add", "-q", "a.txt"]);
    assert_eq!(kinds(&wc), [("a.txt".to_owned(), ChangeKind::Modified)]);
    assert_eq!(wc.file_at(&a, None, utf8()).unwrap(), None, "a replacement has no base of its own");
    wc.unstage(std::slice::from_ref(&a)).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "new\n", "unstage leaves a replacement alone");
    wc.discard(std::slice::from_ref(&a)).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "1\n2\n3\n");
    assert!(wc.status().unwrap().is_empty());
}

#[test]
fn conflicts_locks_and_operations() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let mine = repo.checkout("mine");
    let a = write(&mine, "a.txt", "base\n");
    mine.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&mine, &[], "base");
    let theirs = repo.checkout("theirs");
    let a2 = theirs.root().join("a.txt");
    std::fs::write(&a2, "theirs\n").unwrap();
    commit(&theirs, &[], "theirs");

    std::fs::write(&a, "mine\n").unwrap();
    let err = mine.commit("stale", &chosen(&mine, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.starts_with("out of date"), "{err:?}");
    assert_eq!(mine.update(&[], None, &cancel).unwrap(), 3);
    assert_eq!(mine.repository().revision, Some(3));
    assert_eq!(kinds(&mine), [("a.txt".to_owned(), ChangeKind::Conflicted)], "conflict files are part of the conflict");
    let err = mine.commit("conflicted", &chosen(&mine, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.starts_with("resolve the conflicts"), "{err:?}");
    std::fs::write(&a, "merged\n").unwrap();
    mine.resolve(std::slice::from_ref(&a), ResolveAccept::Working).unwrap();
    assert_eq!(kinds(&mine), [("a.txt".to_owned(), ChangeKind::Modified)]);
    assert_eq!(commit(&mine, &[], "merged"), "4");

    // A lock held elsewhere blocks the commit.
    theirs.update(&[], None, &cancel).unwrap();
    theirs.lock(std::slice::from_ref(&a2), "editing", false, &cancel).unwrap();
    let held = theirs.entries(std::slice::from_ref(&a2)).unwrap();
    assert_eq!(held.len(), 1, "{held:?}");
    assert_eq!(held[0].lock.as_ref().map(|l| l.comment.as_str()), Some("editing"));
    std::fs::write(&a, "blocked\n").unwrap();
    let err = mine.commit("blocked", &chosen(&mine, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    theirs.unlock(std::slice::from_ref(&a2), false, &cancel).unwrap();
    assert_eq!(commit(&mine, &[], "unblocked"), "5");

    // Changelists and svn:ignore.
    std::fs::write(&a, "in a list\n").unwrap();
    mine.set_changelist(std::slice::from_ref(&a), Some("ui")).unwrap();
    assert_eq!(mine.entries(&[]).unwrap()[0].changelist.as_deref(), Some("ui"));
    mine.set_changelist(std::slice::from_ref(&a), None).unwrap();
    assert_eq!(mine.entries(&[]).unwrap()[0].changelist, None);
    mine.discard(std::slice::from_ref(&a)).unwrap();
    write(&mine, "build.log", "noise\n");
    mine.ignore(mine.root(), "*.log").unwrap();
    mine.ignore(mine.root(), "*.log").unwrap();
    assert_eq!(mine.ignore_patterns(mine.root()).unwrap(), ["*.log"]);
    assert_eq!(kinds(&mine), [(String::new(), ChangeKind::Modified)], "only the root's property change remains");
    // A folder's property change commits only on an up-to-date folder.
    let err = mine.commit("ignore logs", &chosen(&mine, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.starts_with("out of date"), "{err:?}");
    mine.update(&[], None, &cancel).unwrap();
    commit(&mine, &[mine.root().to_path_buf()], "ignore logs");
    assert!(mine.status().unwrap().is_empty());

    // Branch, switch, merge back.
    repo.svn(
        &repo.base,
        &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &format!("{}/branches/b", repo.url)],
    );
    let branch = mine.switch(&format!("{}/branches/b", repo.url), None, &cancel).unwrap();
    assert_eq!(mine.repository().path, "/branches/b");
    std::fs::write(&a, "on branch\n").unwrap();
    let on_branch = commit(&mine, &[], "branch work");
    assert_eq!(on_branch, (branch + 1).to_string());
    assert_eq!(mine.commit_files(&on_branch).unwrap()[0].path, "a.txt", "paths relative to the switched root");
    mine.switch(&format!("{}/trunk", repo.url), None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "blocked\n", "back on trunk");
    mine.merge("^/branches/b", None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "on branch\n");
    commit(&mine, &[], "merge b");

    // Checkout, cleanup, relocate to a copy of the repository (same UUID).
    let fresh = WorkingCopy::checkout(
        &format!("{}/trunk", repo.url),
        None,
        &repo.base.join("fresh"),
        ide_svn::Depth::Infinity,
        ctx(),
        &cancel,
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(fresh.root().join("a.txt")).unwrap(), "on branch\n");
    fresh.cleanup(&cancel).unwrap();
    let moved_repo = repo.base.join("moved-repo");
    copy_dir(&repo.base.join("repo"), &moved_repo);
    fresh.relocate(&format!("{}/trunk", file_url(&moved_repo)), &cancel).unwrap();
    assert!(fresh.repository().root_url.ends_with("moved-repo"));
}

#[test]
fn a_move_svn_cannot_record_falls_back_to_delete_and_add() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "a\n");
    wc.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&wc, &[], "base");
    // A working copy nested in this one: `svn move` cannot cross into it.
    let dest = wc.root().join("nested");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{}/branches", repo.url), dest.to_str().unwrap()]);
    let nested = WorkingCopy::discover(&dest, ctx()).unwrap().unwrap();
    assert_eq!(nested.root(), dest);
    let to = dest.join("a.txt");
    std::fs::rename(&a, &to).unwrap();
    wc.file_moved(&a, &to).unwrap();
    assert!(!a.exists() && to.exists());
    assert!(kinds(&wc).contains(&("a.txt".to_owned(), ChangeKind::Deleted)), "{:?}", kinds(&wc));
    assert_eq!(kinds(&nested), [("a.txt".to_owned(), ChangeKind::Added)]);
}

#[test]
fn a_commit_never_takes_unselected_changes() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    write(&wc, "b/f.txt", "f\n");
    write(&wc, "p/m.txt", "m\n");
    wc.files_added(&[wc.root().join("b"), wc.root().join("p")]).unwrap();
    commit(&wc, &[], "base");
    wc.update(&[], None, &CancellationToken::new()).unwrap();

    // `a/` is new with two files; `b/` is deleted: svn commits a deleted folder only recursively.
    let x = write(&wc, "a/x.txt", "x\n");
    write(&wc, "a/y.txt", "y\n");
    wc.files_added(&[wc.root().join("a")]).unwrap();
    let b = wc.root().join("b");
    repo.svn(wc.root(), &["delete", "-q", "b"]);
    let p = wc.root().join("p");
    wc.set_property(&p, "svn:ignore", Some("*.tmp")).unwrap();
    std::fs::write(p.join("m.txt"), "changed\n").unwrap();

    // The new folder comes in with the chosen file only; the deleted folder as a whole.
    let rev = commit(&wc, &[x.clone(), b.clone()], "x and b");
    let files: Vec<(String, ChangeKind)> =
        wc.commit_files(&rev).unwrap().into_iter().map(|f| (f.path, f.kind)).collect();
    assert_eq!(files, [("a/x.txt".to_owned(), ChangeKind::Added), ("b".to_owned(), ChangeKind::Deleted)]);
    assert_eq!(
        kinds(&wc),
        [
            ("a/y.txt".to_owned(), ChangeKind::Added),
            ("p".to_owned(), ChangeKind::Modified),
            ("p/m.txt".to_owned(), ChangeKind::Modified),
        ]
    );
    // A folder with changed properties, without the file changed below it.
    commit(&wc, std::slice::from_ref(&p), "p only");
    assert_eq!(kinds(&wc), [("a/y.txt".to_owned(), ChangeKind::Added), ("p/m.txt".to_owned(), ChangeKind::Modified)]);
}

#[test]
fn folder_property_changes_commit() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let f = write(&wc, "d/f.txt", "f\n");
    wc.files_added(&[wc.root().join("d")]).unwrap();
    commit(&wc, &[], "base");
    let d = wc.root().join("d");
    let props = |wc: &WorkingCopy| wc.ignore_patterns(&d).unwrap();

    // Commit all: the folder's own change goes in with the file below it.
    wc.ignore(&d, "*.tmp").unwrap();
    std::fs::write(&f, "f2\n").unwrap();
    assert_eq!(kinds(&wc), [("d".to_owned(), ChangeKind::Modified), ("d/f.txt".to_owned(), ChangeKind::Modified)]);
    commit(&wc, &[], "all");
    assert!(wc.status().unwrap().is_empty(), "{:?}", kinds(&wc));
    assert_eq!(props(&wc), ["*.tmp"]);

    // The folder alone: its properties, not the files below it.
    wc.ignore(&d, "*.bak").unwrap();
    std::fs::write(&f, "f3\n").unwrap();
    commit(&wc, std::slice::from_ref(&d), "folder only");
    assert_eq!(kinds(&wc), [("d/f.txt".to_owned(), ChangeKind::Modified)]);
    let other = repo.checkout("other");
    assert_eq!(other.ignore_patterns(&other.root().join("d")).unwrap(), ["*.tmp", "*.bak"]);
    assert_eq!(std::fs::read_to_string(other.root().join("d/f.txt")).unwrap(), "f2\n");

    // The file alone leaves a folder property change behind.
    wc.ignore(&d, "*.log").unwrap();
    commit(&wc, std::slice::from_ref(&f), "file only");
    assert_eq!(kinds(&wc), [("d".to_owned(), ChangeKind::Modified)]);
}

#[test]
fn lines_of_development_properties_locks_and_changelists() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    assert_eq!(wc.head_label().as_deref(), Some("trunk"));
    let a = write(&wc, "a.txt", "a\n");
    wc.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&wc, &[], "base");
    assert_eq!(wc.log_details("2").unwrap().message, "base");

    // Create Branch or Tag, then the branch widget's list and a switch.
    assert_eq!(wc.create_line("branches/feature", "Create feature", &cancel).unwrap(), 3);
    wc.create_line("tags/v1", "Tag v1", &cancel).unwrap();
    assert!(wc.create_line("trunk", "no", &cancel).is_err());
    let lines: Vec<(String, bool)> = wc.branches().unwrap().into_iter().map(|b| (b.name, b.current)).collect();
    assert_eq!(
        lines,
        [("trunk".to_owned(), true), ("branches/feature".to_owned(), false), ("tags/v1".to_owned(), false)]
    );
    wc.switch_to("branches/feature").unwrap();
    assert_eq!(wc.head_label().as_deref(), Some("branches/feature"));
    assert!(wc.branches().unwrap().iter().any(|b| b.name == "branches/feature" && b.current));
    wc.switch_to("trunk").unwrap();
    assert!(wc.switch_to("elsewhere").is_err());

    // Update Project.
    let other = repo.checkout("other");
    std::fs::write(other.root().join("a.txt"), "from other\n").unwrap();
    commit(&other, &[], "other");
    let lines = std::sync::Mutex::new(Vec::new());
    Backend::update(&wc, &[], &cancel, &|line| lines.lock().unwrap().push(line)).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "from other\n");
    // svn's own output, the file it changed included.
    let lines = lines.into_inner().unwrap();
    assert!(lines.first().is_some_and(|l| l.starts_with("Updating ")), "{lines:?}");
    assert!(lines.iter().any(|l| l.starts_with("U ") && l.ends_with("a.txt")), "{lines:?}");
    assert_eq!(lines.last().map(String::as_str), Some("Updated to revision 5."));

    // Properties.
    wc.set_property(&a, "review", Some("needed\nby ann")).unwrap();
    assert_eq!(wc.properties(&a).unwrap(), [("review".to_owned(), "needed\nby ann".to_owned())]);
    wc.set_property(&a, "review", None).unwrap();
    assert!(wc.properties(&a).unwrap().is_empty());

    // svn:needs-lock keeps the file read-only until opened for edit (locked).
    wc.set_property(&a, "svn:needs-lock", Some("*")).unwrap();
    commit(&wc, &[], "needs lock");
    wc.update(&[], None, &cancel).unwrap();
    assert!(std::fs::metadata(&a).unwrap().permissions().readonly());
    assert!(wc.open_for_edit(std::slice::from_ref(&a)).unwrap());
    assert!(!std::fs::metadata(&a).unwrap().permissions().readonly());
    assert!(wc.entries(std::slice::from_ref(&a)).unwrap()[0].lock.is_some());
    assert!(!wc.open_for_edit(std::slice::from_ref(&a)).unwrap(), "already writable");
    wc.unlock(std::slice::from_ref(&a), false, &cancel).unwrap();

    // Changelists: made with the svn CLI, seen here; set here, seen by svn.
    let lists = |wc: &WorkingCopy| -> Vec<(String, Vec<PathBuf>)> {
        let lists = wc.changelists().unwrap().unwrap();
        lists.into_iter().map(|l| (l.name, l.files.into_iter().map(|f| f.0).collect())).collect()
    };
    let b = write(&wc, "b.txt", "b\n");
    wc.files_added(std::slice::from_ref(&b)).unwrap();
    repo.svn(wc.root(), &["changelist", "-q", "from cli", "b.txt"]);
    assert_eq!(lists(&wc), [("from cli".to_owned(), vec![b.clone()])]);
    // An unchanged versioned file can be in a list; an unversioned one cannot.
    let u = write(&wc, "u.txt", "u\n");
    let ui = wc.create_changelist("ui", "").unwrap();
    assert_eq!(lists(&wc).len(), 1, "svn has no empty lists");
    wc.move_to_changelist(&[a.clone(), u.clone()], &ui).unwrap();
    assert_eq!(lists(&wc), [("from cli".to_owned(), vec![b.clone()]), ("ui".to_owned(), vec![a.clone()])]);
    assert!(repo.svn(wc.root(), &["status"]).contains("--- Changelist 'ui':"));
    // Rename, back to the default list, delete.
    wc.edit_changelist(&ui, "UI", "").unwrap();
    assert!(repo.svn(wc.root(), &["status"]).contains("--- Changelist 'UI':"));
    wc.move_to_changelist(std::slice::from_ref(&a), ide_vcs::changelists::DEFAULT_ID).unwrap();
    assert_eq!(lists(&wc), [("from cli".to_owned(), vec![b.clone()])]);
    wc.move_to_changelist(std::slice::from_ref(&a), "list:from cli").unwrap();
    wc.delete_changelist("list:from cli").unwrap();
    assert!(lists(&wc).is_empty());
    assert!(!repo.svn(wc.root(), &["status"]).contains("Changelist"));
    // A commit drops the committed files' list.
    wc.move_to_changelist(std::slice::from_ref(&b), "list:to commit").unwrap();
    commit(&wc, std::slice::from_ref(&b), "b");
    assert!(lists(&wc).is_empty());
}

/// A handler that answers nothing svn should ask in these tests: any prompt fails the test.
struct NoPrompts;

impl ide_svn::PromptHandler for NoPrompts {
    fn answer(&self, prompt: &ide_svn::Prompt) -> Option<String> {
        panic!("unexpected prompt: {prompt:?}");
    }
}

#[test]
fn text_property_and_tree_conflicts() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let mine = repo.checkout("mine");
    // Interactive mode: svn would open its own conflict menu without `--accept postpone`.
    mine.context().set_prompt_handler(Some(Arc::new(NoPrompts)));
    let names = ["text.txt", "yours.txt", "theirs.txt", "prop.txt", "gone.txt", "merge.txt"];
    for name in names {
        write(&mine, name, "base\n");
    }
    mine.files_added(&names.map(|n| mine.root().join(n))).unwrap();
    mine.set_property(&mine.root().join("prop.txt"), "color", Some("base")).unwrap();
    commit(&mine, &[], "base");
    let theirs = repo.checkout("theirs");
    for name in ["text.txt", "yours.txt", "theirs.txt"] {
        std::fs::write(theirs.root().join(name), "theirs\n").unwrap();
    }
    theirs.set_property(&theirs.root().join("prop.txt"), "color", Some("theirs")).unwrap();
    repo.svn(theirs.root(), &["delete", "-q", "gone.txt"]);
    theirs.update(&[], None, &cancel).unwrap();
    commit(&theirs, &[], "theirs");

    let path = |name: &str| mine.root().join(name);
    for name in ["text.txt", "yours.txt", "theirs.txt", "gone.txt"] {
        std::fs::write(path(name), "mine\n").unwrap();
    }
    mine.set_property(&path("prop.txt"), "color", Some("mine")).unwrap();
    // The update returns at once and leaves every conflict in place.
    let started = std::time::Instant::now();
    mine.update(&[], None, &cancel).unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(30), "svn waited on its conflict menu");
    assert_eq!(
        kinds(&mine),
        ["gone.txt", "prop.txt", "text.txt", "theirs.txt", "yours.txt"].map(|n| (n.to_owned(), ChangeKind::Conflicted)),
        "conflict files (.mine, .rN, .prej) are not listed"
    );

    // Text: base / yours / theirs from the files svn names, the marked file as the merge.
    assert_eq!(mine.conflict_details(&path("text.txt")).unwrap()[0].kind, ide_vcs::ConflictKind::Text);
    let versions = mine.conflict_versions(&path("text.txt"), utf8()).unwrap();
    assert_eq!(
        (versions.base.as_deref(), versions.ours.as_deref(), versions.theirs.as_deref()),
        (Some("base\n"), Some("mine\n"), Some("theirs\n"))
    );
    assert_eq!((versions.sides.operation.as_deref(), versions.sides.commit.as_deref()), (Some("update"), Some("r3")));
    assert!(versions.merged.unwrap().starts_with("<<<<<<< .mine\nmine\n"));
    std::fs::write(path("text.txt"), "merged\n").unwrap();
    mine.mark_resolved(&[path("text.txt")]).unwrap();
    mine.accept_conflict_side(&[path("yours.txt")], ide_vcs::ConflictSide::Ours).unwrap();
    mine.accept_conflict_side(&[path("theirs.txt")], ide_vcs::ConflictSide::Theirs).unwrap();
    assert_eq!(std::fs::read_to_string(path("yours.txt")).unwrap(), "mine\n");
    assert_eq!(std::fs::read_to_string(path("theirs.txt")).unwrap(), "theirs\n");
    assert!(!path("text.txt.mine").exists(), "svn removes its files on resolve");

    // Property: both values, then one of them.
    let details = mine.conflict_details(&path("prop.txt")).unwrap();
    assert_eq!(details.len(), 1);
    assert_eq!(details[0].kind, ide_vcs::ConflictKind::Property);
    assert_eq!(details[0].property.as_deref(), Some("color"));
    assert_eq!((details[0].mine.as_deref(), details[0].theirs.as_deref()), (Some("mine"), Some("theirs")));
    mine.accept_conflict_side(&[path("prop.txt")], ide_vcs::ConflictSide::Theirs).unwrap();
    assert_eq!(mine.properties(&path("prop.txt")).unwrap(), [("color".to_owned(), "theirs".to_owned())]);

    // Tree: edited here, deleted there.
    let details = mine.conflict_details(&path("gone.txt")).unwrap();
    assert_eq!(details[0].kind, ide_vcs::ConflictKind::Tree);
    assert_eq!(details[0].description, "local file edit, incoming file delete or move upon update");
    assert!(details[0].incoming_delete);
    assert_eq!((details[0].left.as_deref(), details[0].right.as_deref()), (Some("2"), Some("3")));
    assert_eq!(mine.file_at(&path("gone.txt"), details[0].left.as_deref(), utf8()).unwrap().as_deref(), Some("base\n"));
    // Not on a file without that conflict (a stale dialog): it stays.
    assert!(mine.accept_incoming_delete(&path("text.txt")).is_err());
    assert!(path("text.txt").exists());
    mine.accept_incoming_delete(&path("gone.txt")).unwrap();
    assert!(!path("gone.txt").exists());
    assert_eq!(
        kinds(&mine),
        [("text.txt".to_owned(), ChangeKind::Modified), ("yours.txt".to_owned(), ChangeKind::Modified)]
    );
    commit(&mine, &[], "resolved");

    // A merge names its sides differently (.working, .merge-left, .merge-right).
    repo.svn(
        &repo.base,
        &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &format!("{}/branches/b", repo.url)],
    );
    mine.update(&[], None, &cancel).unwrap();
    mine.switch_to("branches/b").unwrap();
    std::fs::write(path("merge.txt"), "on branch\n").unwrap();
    commit(&mine, &[], "branch edit");
    mine.switch_to("trunk").unwrap();
    std::fs::write(path("merge.txt"), "on trunk\n").unwrap();
    commit(&mine, &[], "trunk edit");
    mine.update(&[], None, &cancel).unwrap();
    mine.merge("^/branches/b", None, &cancel).unwrap();
    let versions = mine.conflict_versions(&path("merge.txt"), utf8()).unwrap();
    assert_eq!(
        (versions.base.as_deref(), versions.ours.as_deref(), versions.theirs.as_deref()),
        (Some("base\n"), Some("on trunk\n"), Some("on branch\n"))
    );
    assert_eq!(versions.sides.operation.as_deref(), Some("merge"));
    assert_eq!(versions.sides.other_branch.as_deref(), Some("branches/b"));
    assert_eq!(kinds(&mine).iter().filter(|(_, k)| *k == ChangeKind::Conflicted).count(), 1);
}

#[test]
fn a_case_only_rename_keeps_the_file_and_its_history() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "name.txt", "base\n");
    wc.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&wc, &[], "base");
    // The IDE renames on disk first; the file also has edits not committed yet.
    std::fs::write(&a, "edited\n").unwrap();
    let renamed = wc.root().join("Name.txt");
    std::fs::rename(&a, &renamed).unwrap();
    // A case-insensitive file system (macOS, Windows) still finds `name.txt`; a case-sensitive
    // one (Linux) makes it an ordinary move. Both end the same.
    wc.file_moved(&a, &renamed).unwrap();
    assert_eq!(std::fs::read_to_string(&renamed).unwrap(), "edited\n", "the file and its edits are kept");
    let names: Vec<String> =
        std::fs::read_dir(wc.root()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(names.contains(&"Name.txt".to_owned()) && !names.contains(&"name.txt".to_owned()), "{names:?}");
    let status = wc.status().unwrap();
    assert_eq!(status.len(), 1, "{status:?}");
    assert_eq!((status[0].rel_path.as_str(), status[0].unstaged), ("Name.txt", Some(ChangeKind::Renamed)));
    assert_eq!(status[0].renamed_from.as_deref(), Some("name.txt"));
    let names = || -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(wc.root())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.retain(|n| n != ".svn");
        names
    };
    // Rolled back, the file is there under its old name with its base content. (Review N2.)
    wc.discard(std::slice::from_ref(&renamed)).unwrap();
    assert_eq!(names(), ["name.txt"]);
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "base\n");
    assert!(wc.status().unwrap().is_empty(), "{:?}", wc.status());
    // Again, and committed: the file's history goes on through the rename.
    std::fs::write(&a, "edited\n").unwrap();
    std::fs::rename(&a, &renamed).unwrap();
    wc.file_moved(&a, &renamed).unwrap();
    assert_eq!(names(), ["Name.txt"]);
    let r = commit(&wc, &[], "rename");
    let changed = repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]);
    assert!(changed.contains("A /trunk/Name.txt (from /trunk/name.txt:"), "{changed}");
    let history = log(&wc, LogQuery { path: Some(renamed.clone().into()), ..Default::default() });
    assert_eq!(history.len(), 2, "the rename and the file's first commit: {history:?}");
}

#[test]
fn a_folder_row_is_its_own_change_not_everything_below_it() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let f = write(&wc, "dir/f.txt", "base\n");
    let g = write(&wc, "dir/g.txt", "base\n");
    wc.files_added(&[wc.root().join("dir")]).unwrap();
    commit(&wc, &[], "base");
    wc.update(&[], None, &cancel).unwrap();
    let dir = wc.root().join("dir");

    // The folder's own change (a property), an edited file, an unversioned file and a nested
    // Git repository below it; `g.txt` in conflict.
    let other = repo.checkout("other");
    std::fs::write(other.root().join("dir/g.txt"), "theirs\n").unwrap();
    commit(&other, &[], "theirs");
    std::fs::write(&g, "mine\n").unwrap();
    wc.update(&[], None, &cancel).unwrap();
    wc.ignore(&dir, "*.tmp").unwrap();
    std::fs::write(&f, "edited\n").unwrap();
    let notes = write(&wc, "dir/notes.txt", "mine\n");
    let nested = write(&wc, "dir/tool/.git/HEAD", "ref: refs/heads/main\n");

    // Staging the folder row neither adds what is below it nor resolves the conflict there.
    wc.stage(std::slice::from_ref(&dir)).unwrap();
    wc.unstage(std::slice::from_ref(&dir)).unwrap();
    let by_name = |name: &str| kinds(&wc).into_iter().find(|(p, _)| p == name).map(|(_, k)| k);
    assert_eq!(by_name("dir/notes.txt"), Some(ChangeKind::Untracked));
    assert_eq!(by_name("dir/g.txt"), Some(ChangeKind::Conflicted));

    let statuses = wc.status().unwrap();
    assert!(statuses.iter().find(|s| s.rel_path == "dir").is_some_and(|s| s.dir));
    assert!(statuses.iter().find(|s| s.rel_path == "dir/f.txt").is_some_and(|s| !s.dir));

    // Discarding it reverts the property and nothing else.
    wc.discard(std::slice::from_ref(&dir)).unwrap();
    assert!(wc.ignore_patterns(&dir).unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "edited\n");
    assert!(notes.exists() && nested.exists(), "unversioned files and a nested repository stay");
    assert_eq!(by_name("dir"), None);
    assert_eq!(by_name("dir/g.txt"), Some(ChangeKind::Conflicted));

    // A folder without a change of its own stands for what is below it.
    wc.accept_conflict_side(std::slice::from_ref(&g), ide_vcs::ConflictSide::Ours).unwrap();
    std::fs::remove_dir_all(wc.root().join("dir/tool")).unwrap();
    wc.discard(std::slice::from_ref(&dir)).unwrap();
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "base\n");
    assert!(!notes.exists());
    assert!(wc.status().unwrap().is_empty(), "{:?}", kinds(&wc));
}

#[test]
fn commits_of_new_and_deleted_folders_and_ignored_files() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    // An unversioned folder chosen in the Commit window goes in with its files.
    write(&wc, "new/a.txt", "a\n");
    write(&wc, "new/deep/b.txt", "b\n");
    let rev = commit(&wc, &[wc.root().join("new")], "new folder");
    let files: Vec<String> = wc.commit_files(&rev).unwrap().into_iter().map(|f| f.path).collect();
    assert_eq!(files, ["new/a.txt", "new/deep/b.txt"]);
    assert!(wc.status().unwrap().is_empty());

    // Files the IDE creates where svn:ignore applies are not added.
    wc.update(&[], None, &cancel).unwrap();
    wc.ignore(wc.root(), "build").unwrap();
    wc.ignore(&wc.root().join("new"), "*.log").unwrap();
    commit(&wc, &[], "ignores");
    let built = write(&wc, "build/out/x.o", "o\n");
    let log = write(&wc, "new/run.log", "l\n");
    let kept = write(&wc, "new/c.txt", "c\n");
    wc.files_added(&[built, log, kept]).unwrap();
    assert_eq!(kinds(&wc), [("new/c.txt".to_owned(), ChangeKind::Added)]);
    commit(&wc, &[], "c");

    // A deleted folder is one change: leaving a file of it out is refused.
    wc.update(&[], None, &cancel).unwrap();
    repo.svn(wc.root(), &["delete", "-q", "new"]);
    let options = CommitOptions {
        stage: vec![wc.root().join("new").into()],
        exclude: vec![wc.root().join("new/a.txt").into()],
        ..Default::default()
    };
    let err = wc.commit("partial deletion", &options, &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("cannot be left out of the deletion"), "{err:?}");
    let options = CommitOptions { stage: vec![wc.root().join("new/a.txt").into()], ..Default::default() };
    let err = wc.commit("one file of it", &options, &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("no changes") || err.message.contains("deleted folder"), "{err:?}");
    // A refused commit takes back what it scheduled (review #2): a new file stays unversioned.
    let fresh = write(&wc, "fresh.txt", "f\n");
    let options = CommitOptions {
        stage: vec![fresh.clone().into(), wc.root().join("new").into()],
        exclude: vec![wc.root().join("new/a.txt").into()],
        ..Default::default()
    };
    let err = wc.commit("fresh and part of a deletion", &options, &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("cannot be left out of the deletion"), "{err:?}");
    assert_eq!(wc.status_paths(std::slice::from_ref(&fresh)).unwrap()[0].unstaged, Some(ChangeKind::Untracked));
    std::fs::remove_file(&fresh).unwrap();
    // Git-only commit options are refused, not ignored.
    let some = vec![wc.root().join("new").into()];
    let options = CommitOptions { sign_off: true, stage: some.clone(), ..Default::default() };
    let err = wc.commit("signed", &options, &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("Sign-off"), "{err:?}");
    let options = CommitOptions { author: Some("Ann <ann@example.com>".into()), stage: some, ..Default::default() };
    let err = wc.commit("as ann", &options, &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("Another author"), "{err:?}");
    commit(&wc, &[], "delete the folder");
    assert!(wc.status().unwrap().is_empty());
}

#[test]
fn a_folder_inside_a_checkout_is_a_working_copy_of_that_folder() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let whole = repo.checkout("wc");
    write(&whole, "outside.txt", "base\n");
    write(&whole, "sub/project/in.txt", "base\n");
    whole.files_added(&[whole.root().join("outside.txt"), whole.root().join("sub")]).unwrap();
    commit(&whole, &[], "base");

    let project = WorkingCopy::discover(&whole.root().join("sub/project"), ctx()).unwrap().unwrap();
    assert_eq!(project.root(), whole.root().join("sub/project"));
    assert_eq!(project.wc_root(), whole.root());
    assert_eq!(project.repository().path, "/trunk/sub/project");
    assert_eq!(project.head_label().as_deref(), Some("trunk"));
    // An unversioned folder belongs to the versioned one above it.
    std::fs::create_dir(project.root().join("fresh")).unwrap();
    assert_eq!(WorkingCopy::discover(&project.root().join("fresh"), ctx()).unwrap().unwrap().root(), project.root());
    std::fs::remove_dir(project.root().join("fresh")).unwrap();

    // Status, commit-all, the log and update stay inside the opened folder.
    std::fs::write(whole.root().join("outside.txt"), "edited outside\n").unwrap();
    std::fs::write(project.root().join("in.txt"), "edited inside\n").unwrap();
    assert_eq!(kinds(&project), [("in.txt".to_owned(), ChangeKind::Modified)]);
    assert!(
        project
            .diff_text(&project.root().join("in.txt"), false, utf8())
            .unwrap()
            .starts_with("diff --git a/in.txt b/in.txt\n")
    );
    let rev = commit(&project, &[], "inside only");
    assert_eq!(wc_paths(&project, &rev), ["in.txt"]);
    assert_eq!(kinds(&whole), [("outside.txt".to_owned(), ChangeKind::Modified)]);
    let other = repo.checkout("other");
    std::fs::write(other.root().join("outside.txt"), "theirs\n").unwrap();
    std::fs::write(other.root().join("sub/project/in.txt"), "theirs\n").unwrap();
    commit(&other, &[], "both");
    project.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(project.root().join("in.txt")).unwrap(), "theirs\n");
    assert_eq!(std::fs::read_to_string(whole.root().join("outside.txt")).unwrap(), "edited outside\n");
    assert!(project.update(&[repo.base.join("elsewhere")], None, &cancel).is_err(), "not the whole working copy");
}

fn wc_paths(wc: &WorkingCopy, rev: &str) -> Vec<String> {
    wc.commit_files(rev).unwrap().into_iter().map(|f| f.path).collect()
}

#[test]
fn a_commit_of_more_paths_than_fit_a_command_line_uses_a_targets_file() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    // Enough long names to go over what is passed as arguments, one of them non-ASCII.
    let dir = "a-folder-with-a-rather-long-name-to-make-every-path-long-enough/and-one-more-level-below-it";
    let mut paths: Vec<PathBuf> =
        (0..160).map(|i| write(&wc, &format!("{dir}/file-number-{i:03}.txt"), "x\n")).collect();
    // Non-ASCII in the targets file: on Windows svn reads it in the system code page.
    paths.push(write(&wc, &format!("{dir}/{}", named("中文 文件.txt", "café fichier.txt")), "y\n"));
    let total: usize = paths.iter().map(|p| p.as_os_str().len() + 2).sum();
    assert!(total > 20_000, "{total} bytes of paths");
    // svn as a wrapper that notes its arguments, to see the paths went through a file (Unix).
    #[cfg(unix)]
    let (wc, argv_log) = {
        use std::os::unix::fs::PermissionsExt;
        let log = repo.base.join("argv.log");
        let wrapper = repo.base.join("svn-wrapper");
        let real = which("svn").unwrap();
        std::fs::write(
            &wrapper,
            format!("#!/bin/sh\necho \"$*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), real.display()),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
            executable: Some(wrapper),
            config_dir: Some(config_dir().to_path_buf()),
            ..ide_svn::Settings::default()
        }));
        (WorkingCopy::discover(wc.root(), ctx).unwrap().unwrap(), log)
    };
    // Every file, as the Changes view sends them when they are all checked.
    let rev = commit(&wc, &paths, "many");
    assert_eq!(wc.commit_files(&rev).unwrap().len(), 161);
    assert!(wc.status().unwrap().is_empty());
    #[cfg(unix)]
    {
        let argv = std::fs::read_to_string(&argv_log).unwrap();
        let commit_line = argv.lines().find(|l| l.starts_with("commit")).unwrap();
        assert!(commit_line.contains("--targets") && commit_line.len() < 2_000, "{commit_line}");
    }
}

/// The Changes view reads the status and then the changelists: one `svn status` for both,
/// and a list set since (here, or with svn in a terminal) is seen. (Review: two `svn status`
/// per refresh.)
#[cfg(unix)]
#[test]
fn changelists_after_the_status_take_its_svn_status() {
    let Some(repo) = repo() else { return };
    let plain = repo.checkout("wc");
    let a = write(&plain, "a.txt", "a\n");
    plain.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&plain, &[], "a");
    let (wc, log) = logged(&repo, &plain);
    let statuses =
        || std::fs::read_to_string(&log).unwrap_or_default().lines().filter(|l| l.starts_with("status")).count();

    std::fs::write(&a, "changed\n").unwrap();
    let ui = wc.create_changelist("ui", "").unwrap();
    wc.move_to_changelist(std::slice::from_ref(&a), &ui).unwrap();
    // A database written less than a second ago is not relied on (file times in whole seconds).
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let before = statuses();
    wc.status().unwrap();
    assert_eq!(wc.changelists().unwrap().unwrap()[0].name, "ui");
    assert_eq!(statuses(), before + 1, "{}", std::fs::read_to_string(&log).unwrap());

    // Moved to another list with svn in a terminal, between the two reads: seen.
    wc.status().unwrap();
    repo.svn(wc.root(), &["changelist", "-q", "cli", "a.txt"]);
    assert_eq!(wc.changelists().unwrap().unwrap()[0].name, "cli");
}

/// `wc` again, through an svn that notes each command it runs in the returned file (Unix).
#[cfg(unix)]
fn logged(repo: &Repo, wc: &WorkingCopy) -> (WorkingCopy, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let log = repo.base.join("argv.log");
    let wrapper = repo.base.join("svn-wrapper");
    std::fs::write(
        &wrapper,
        format!("#!/bin/sh\necho \"$*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), which("svn").unwrap().display()),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
        executable: Some(wrapper),
        config_dir: Some(config_dir().to_path_buf()),
        ..ide_svn::Settings::default()
    }));
    (WorkingCopy::discover(wc.root(), ctx).unwrap().unwrap(), log)
}

/// The branch widget asks for the line on every refresh: svn reads the working copy's location
/// again only when its database changed (a switch, here or in a terminal). (Review N4.)
#[cfg(unix)]
#[test]
fn the_line_is_read_again_only_when_the_working_copy_changed() {
    let Some(repo) = repo() else { return };
    let plain = repo.checkout("wc");
    let feature = format!("{}/branches/feature", repo.url);
    repo.svn(&repo.base, &["copy", "-q", "--parents", "-m", "feature", &format!("{}/trunk", repo.url), &feature]);
    let (wc, log) = logged(&repo, &plain);
    let infos = || std::fs::read_to_string(&log).unwrap_or_default().lines().filter(|l| l.starts_with("info")).count();
    // A database written less than a second ago is not relied on (file times in whole seconds).
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let before = infos();
    for _ in 0..3 {
        assert_eq!(wc.head_label().as_deref(), Some("trunk"));
    }
    assert!(infos() - before <= 1, "{}", std::fs::read_to_string(&log).unwrap());
    // Switched in a terminal: seen.
    repo.svn(wc.root(), &["switch", "-q", &feature]);
    assert_eq!(wc.head_label().as_deref(), Some("branches/feature"));
}

/// Review #2 P1-16: while one of the IDE's commands writes to a working copy, another is refused
/// at once without running svn (as svn refuses it), so the Cleanup after a stopped one never
/// takes the lock of another still running, and nothing waits for a slow writer. svn as a
/// wrapper that notes when each writer starts and ends, slowly.
#[cfg(unix)]
#[test]
fn a_second_writer_to_one_working_copy_is_refused_at_once() {
    use std::os::unix::fs::PermissionsExt;
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "a\n");
    let b = write(&wc, "b.txt", "b\n");
    commit(&wc, &[a.clone(), b.clone()], "base");
    let log = repo.base.join("writers.log");
    let wrapper = repo.base.join("svn-wrapper");
    let real = which("svn").unwrap();
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = propset ]; then echo start >> '{log}'; sleep 1; fi\n'{real}' \"$@\"; s=$?\nif [ \"$1\" = propset ]; then echo end >> '{log}'; fi\nexit $s\n",
            log = log.display(),
            real = real.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
        executable: Some(wrapper),
        config_dir: Some(config_dir().to_path_buf()),
        ..ide_svn::Settings::default()
    }));
    let one = WorkingCopy::discover(wc.root(), ctx.clone()).unwrap().unwrap();
    let two = WorkingCopy::discover(wc.root(), ctx).unwrap().unwrap();
    std::thread::scope(|s| {
        let first = s.spawn(|| one.set_property(&a, "x", Some("1")));
        while !std::fs::read_to_string(&log).is_ok_and(|l| l.contains("start")) {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let started = std::time::Instant::now();
        let err = two.set_property(&b, "y", Some("2")).unwrap_err();
        assert!(err.message.starts_with("the working copy is locked"), "{err:?}");
        assert!(started.elapsed() < std::time::Duration::from_millis(500), "it did not wait");
        first.join().unwrap().unwrap();
    });
    assert_eq!(std::fs::read_to_string(&log).unwrap(), "start\nend\n", "the second never ran svn");
    two.set_property(&b, "y", Some("2")).unwrap();
}

/// Review #2: after a switch outside the IDE, the log of the whole working copy and the
/// repository info follow the line it is on now, not the one read when it was opened.
#[test]
fn a_switch_outside_the_ide_is_followed() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    commit(&wc, &[write(&wc, "a.txt", "a\n")], "on trunk");
    assert!(wc.current_repository().url.ends_with("/trunk"));
    let branch = format!("{}/branches/b", repo.url);
    repo.svn(wc.root(), &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &branch]);
    let other = repo.base.join("other");
    repo.svn(&repo.base, &["checkout", "-q", &branch, other.to_str().unwrap()]);
    std::fs::write(other.join("b.txt"), "b\n").unwrap();
    repo.svn(&other, &["add", "-q", "b.txt"]);
    repo.svn(&other, &["commit", "-q", "-m", "only on the branch"]);
    // A terminal's svn, a second after the IDE last read the working copy.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    repo.svn(wc.root(), &["switch", "-q", &branch]);
    let summaries: Vec<String> = wc
        .log(&LogQuery { limit: 10, ..Default::default() }, &CancellationToken::new())
        .unwrap()
        .into_iter()
        .map(|c| c.summary)
        .collect();
    assert!(summaries.iter().any(|s| s == "only on the branch"), "{summaries:?}");
    assert!(p("b.txt").is_file());
}

/// Review #2: the branch list of a project whose folder needs escaping in a URL (a folder named
/// `my%20project` was listed as `my project`: W160013), and new line names that would copy
/// elsewhere are refused.
#[test]
fn lines_of_a_project_in_a_folder_that_needs_escaping() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let project = format!("{}/my%2520project", repo.url);
    let (trunk, branches) = (format!("{project}/trunk"), format!("{project}/branches"));
    repo.svn(&repo.base, &["mkdir", "-q", "--parents", "-m", "layout", &trunk, &branches]);
    let dest = repo.base.join("p");
    repo.svn(&repo.base, &["checkout", "-q", &trunk, dest.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&dest, ctx()).unwrap().unwrap();
    wc.create_line("branches/side", "branch", &cancel).unwrap();
    let names: Vec<String> = wc.lines(&cancel).unwrap().into_iter().map(|b| b.name).collect();
    assert_eq!(names, ["trunk", "branches/side"]);
    for bad in ["branches/", "tags/", "branches/./x", "tags/..", "branches//x", "trunk2"] {
        assert!(wc.create_line(bad, "no", &cancel).is_err(), "{bad}");
    }
    assert_eq!(wc.lines(&cancel).unwrap().len(), 2);
    // Review #3 Medium-8: a name that exists is refused (svn copied into it: branches/side/trunk).
    let err = wc.create_line("branches/side", "again", &cancel).unwrap_err();
    assert!(err.message.contains("already exists"), "{err:?}");
    let listed = repo.svn(&repo.base, &["list", &format!("{project}/branches/side")]);
    assert!(!listed.contains("trunk"), "{listed}");
}

/// Review of #7266: an operation that reads, parks files, reverts and puts them back (Rollback)
/// is one write: another of the IDE's writes is refused also between its svn commands. svn as
/// a wrapper whose `status` is slow (Rollback reads the status first).
#[cfg(unix)]
#[test]
fn a_rollback_holds_the_working_copy_between_its_commands() {
    use std::os::unix::fs::PermissionsExt;
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "a\n");
    let b = write(&wc, "b.txt", "b\n");
    commit(&wc, &[a.clone(), b.clone()], "base");
    std::fs::write(&a, "a\nedited\n").unwrap();
    let slow = repo.base.join("slow");
    let wrapper = repo.base.join("svn-wrapper");
    let real = which("svn").unwrap();
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = status ] && [ -e '{slow}' ]; then touch '{slow}.started'; sleep 1; fi\nexec '{real}' \"$@\"\n",
            slow = slow.display(),
            real = real.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
        executable: Some(wrapper),
        config_dir: Some(config_dir().to_path_buf()),
        ..ide_svn::Settings::default()
    }));
    let one = WorkingCopy::discover(wc.root(), ctx.clone()).unwrap().unwrap();
    let two = WorkingCopy::discover(wc.root(), ctx).unwrap().unwrap();
    std::fs::write(&slow, "").unwrap();
    std::thread::scope(|s| {
        let rollback = s.spawn(|| one.discard(std::slice::from_ref(&a)));
        while !repo.base.join("slow.started").exists() {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let err = two.set_property(&b, "y", Some("2")).unwrap_err();
        assert!(err.message.starts_with("the working copy is locked"), "{err:?}");
        rollback.join().unwrap().unwrap();
    });
    std::fs::remove_file(&slow).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "a\n");
    two.set_property(&b, "y", Some("2")).unwrap();
}

/// Review of #7266, point 4: a file's size at a revision without reading it (the image preview
/// refuses one too large before buffering it): on disk, its pristine copy, another revision.
#[test]
fn file_sizes_without_reading_the_files() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.bin", "12345");
    let rev = commit(&wc, std::slice::from_ref(&a), "five");
    std::fs::write(&a, "1234567890").unwrap();
    commit(&wc, std::slice::from_ref(&a), "ten");
    std::fs::write(&a, "123").unwrap();
    assert_eq!(wc.file_size_at(&a, Some("WT")).unwrap(), Some(3));
    assert_eq!(wc.file_size_at(&a, Some("HEAD")).unwrap(), Some(10));
    assert_eq!(wc.file_size_at(&a, Some(&rev)).unwrap(), Some(5));
    assert_eq!(wc.file_size_at(&wc.root().join("none.bin"), Some("HEAD")).unwrap(), None);
}

/// Review of #7266, point 5: without pristine copies (svn 1.15's `--store-pristine=no`) the size
/// at BASE still comes before reading the file (from the server); it was unknown, and a large
/// image was read whole before being refused.
#[test]
fn a_base_size_without_pristine_copies() {
    let Some(repo) = repo() else { return };
    let version = std::process::Command::new("svn").args(["--version", "--quiet"]).output().unwrap();
    let version = String::from_utf8_lossy(&version.stdout).trim().to_owned();
    let minor: u32 = version.split('.').nth(1).and_then(|m| m.parse().ok()).unwrap_or(0);
    if minor < 15 {
        return; // `--store-pristine` is svn 1.15's.
    }
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.bin", "1234567");
    commit(&wc, std::slice::from_ref(&a), "seven");
    let bare = repo.base.join("bare");
    repo.svn(
        &repo.base,
        &["checkout", "-q", "--store-pristine=no", &format!("{}/trunk", repo.url), bare.to_str().unwrap()],
    );
    let bare = WorkingCopy::discover(&bare, ctx()).unwrap().unwrap();
    let a = bare.root().join("a.bin");
    std::fs::write(&a, "12").unwrap();
    assert_eq!(bare.file_size_at(&a, Some("HEAD")).unwrap(), Some(7));
    // Moved and not committed: its base is the source's (second review of #7266, item 5).
    repo.svn(bare.root(), &["move", "-q", "a.bin", "moved.bin"]);
    assert_eq!(bare.file_size_at(&bare.root().join("moved.bin"), Some("HEAD")).unwrap(), Some(7));
}

/// Issue #7433: a folder's own row (its properties changed, the working copy's root here) diffs
/// its properties: `svn cat` has no text for a folder (W195007).
#[test]
fn a_folder_diffs_its_properties() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    repo.svn(wc.root(), &["propset", "-q", "svn:ignore", "target\n", "."]);
    assert_eq!(rows(&wc), [":Modified"]);
    let text = |rev| String::from_utf8(wc.file_bytes_at(wc.root(), rev).unwrap().unwrap()).unwrap();
    assert_eq!(text(Some("HEAD")), "");
    assert_eq!(text(Some("WT")), "svn:ignore = target\n");
    commit(&wc, &[wc.root().to_path_buf()], "ignore target");
    repo.svn(wc.root(), &["propset", "-q", "svn:ignore", "build\n", "."]);
    assert_eq!(text(Some("HEAD")), "svn:ignore = target\n");
    assert_eq!(text(Some("r1")), "");
}

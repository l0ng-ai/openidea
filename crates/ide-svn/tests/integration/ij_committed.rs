//! The files of a revision in the Log, following IntelliJ's svn4idea `SvnCommittedViewTest`
//! (its committed-changes view lists, for each revision, what changed and where it came from).
//! OpenIDEA shows a revision's files in the Log (`commit_files`) and diffs each one against
//! the revision before (`commits_changes`, `file_at`). Skipped without `svn` locally.

use crate::common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::Backend;
use std::path::PathBuf;

/// `path kind [<- old_path]` for each file of revision `rev`, as the Log lists them.
fn files(wc: &WorkingCopy, rev: &str) -> Vec<String> {
    wc.commit_files(rev)
        .unwrap()
        .into_iter()
        .map(|f| match f.old_path {
            Some(old) => format!("{} {:?} <- {old}", f.path, f.kind),
            None => format!("{} {:?}", f.path, f.kind),
        })
        .collect()
}

fn p(wc: &WorkingCopy, rel: &str) -> PathBuf {
    wc.root().join(rel)
}

/// `d1/f11.txt`, `d1/f12.txt` (and an empty `d2` when `with_d2`), added by the IDE and committed.
fn d1(wc: &WorkingCopy, with_d2: bool) -> String {
    write(wc, "d1/f11.txt", "123\n456");
    write(wc, "d1/f12.txt", "----");
    let mut added = vec![p(wc, "d1")];
    if with_d2 {
        std::fs::create_dir(p(wc, "d2")).unwrap();
        added.push(p(wc, "d2"));
    }
    wc.files_added(&added).unwrap();
    commit(wc, &[], "d1")
}

fn update(wc: &WorkingCopy) {
    wc.update(&[], None, &CancellationToken::new()).unwrap();
}

/// `testAdd`: a new folder with two files is the folder's files (the folder itself is not a
/// row of its own: a new folder shows through its files).
#[test]
fn a_new_folder_with_files_lists_its_files_as_added() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let rev = d1(&wc, false);
    assert_eq!(files(&wc, &rev), ["d1/f11.txt Added", "d1/f12.txt Added"]);
}

/// `testDelete`: a deleted file, then its deleted folder, one revision each.
#[test]
fn a_deleted_file_then_its_deleted_folder() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    d1(&wc, false);
    std::fs::remove_file(p(&wc, "d1/f11.txt")).unwrap();
    wc.files_deleted(&[p(&wc, "d1/f11.txt")]).unwrap();
    let file = commit(&wc, &[], "file");
    update(&wc);
    std::fs::remove_dir_all(p(&wc, "d1")).unwrap();
    wc.files_deleted(&[p(&wc, "d1")]).unwrap();
    let folder = commit(&wc, &[], "folder");
    assert_eq!(files(&wc, &file), ["d1/f11.txt Deleted"]);
    assert_eq!(files(&wc, &folder), ["d1 Deleted"]);
}

/// `testReplaced`: a folder deleted and added again in one commit is one changed row.
#[test]
fn a_replaced_folder_is_one_modified_row() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    d1(&wc, false);
    repo.svn(wc.root(), &["delete", "-q", "d1"]);
    std::fs::create_dir(p(&wc, "d1")).unwrap();
    repo.svn(wc.root(), &["add", "-q", "d1"]);
    let rev = commit(&wc, &[], "replaced");
    assert!(repo.svn(wc.root(), &["log", "-v", "-c", &rev]).contains("R /trunk/d1"));
    assert_eq!(files(&wc, &rev), ["d1 Modified"]);
}

/// `testMoveDir`: a folder moved into another is one row, moved from where it was.
#[test]
fn a_moved_folder_is_one_renamed_row() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    d1(&wc, true);
    std::fs::rename(p(&wc, "d1"), p(&wc, "d2/d1")).unwrap();
    wc.file_moved(&p(&wc, "d1"), &p(&wc, "d2/d1")).unwrap();
    let rev = commit(&wc, &[], "moved");
    assert_eq!(files(&wc, &rev), ["d2/d1 Renamed <- d1"]);
}

/// `testMoveDirChangeFile`: a folder moved with a file in it edited: the folder's move, and
/// the file's change, whose older side is the file where it was before the move.
#[test]
fn a_moved_folder_with_an_edited_file() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let before = d1(&wc, true);
    std::fs::rename(p(&wc, "d1"), p(&wc, "d2/d1")).unwrap();
    wc.file_moved(&p(&wc, "d1"), &p(&wc, "d2/d1")).unwrap();
    std::fs::write(p(&wc, "d2/d1/f11.txt"), "new").unwrap();
    let rev = commit(&wc, &[], "moved and edited");
    assert_eq!(files(&wc, &rev), ["d2/d1 Renamed <- d1", "d2/d1/f11.txt Modified"]);
    // The Log's diff of the file: the older side is found through the move.
    let change = wc.commits_changes(std::slice::from_ref(&rev)).unwrap();
    let f11 = change.iter().find(|c| c.path == "d2/d1/f11.txt").unwrap();
    assert_eq!(f11.before.as_deref(), Some(before.as_str()));
    let old = wc.file_at(&p(&wc, "d2/d1/f11.txt"), f11.before.as_deref(), utf8()).unwrap();
    assert_eq!(old.as_deref(), Some("123\n456"));
    let new = wc.file_at(&p(&wc, "d2/d1/f11.txt"), f11.after.as_deref(), utf8()).unwrap();
    assert_eq!(new.as_deref(), Some("new"));
}

/// A checkout of the whole repository, with `trunk/folder/{f1,f2}.txt` committed.
fn whole_repository(repo: &Repo) -> WorkingCopy {
    let dest = repo.base.join("all");
    repo.svn(&repo.base, &["checkout", "-q", &repo.url, dest.to_str().unwrap()]);
    let all = WorkingCopy::discover(&dest, ctx()).unwrap().unwrap();
    write(&all, "trunk/folder/f1.txt", "f1\n");
    write(&all, "trunk/folder/f2.txt", "f2\n");
    all.files_added(&[p(&all, "trunk/folder")]).unwrap();
    commit(&all, &[], "trunk");
    all
}

/// A working copy of `branches/b` (the Log of the branch, as IntelliJ's view of `/branch`).
fn branch(repo: &Repo) -> WorkingCopy {
    let dest = repo.base.join("b");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{}/branches/b", repo.url), dest.to_str().unwrap()]);
    WorkingCopy::discover(&dest, ctx()).unwrap().unwrap()
}

/// `testCopyDir`: a branch made by a server-side copy is one added row, the branch itself.
#[test]
fn a_branch_copied_on_the_server_is_one_added_row() {
    let Some(repo) = repo() else { return };
    whole_repository(&repo);
    let out = repo.svn(
        &repo.base,
        &["copy", "-m", "branch", &format!("{}/trunk", repo.url), &format!("{}/branches/b", repo.url)],
    );
    let rev: String = out.rsplit("Committed revision ").next().unwrap().chars().filter(char::is_ascii_digit).collect();
    let b = branch(&repo);
    assert_eq!(files(&b, &rev), [" Added"]);
    // Nothing of the copy is a change of the trunk's Log.
    let trunk = repo.checkout("wc");
    assert_eq!(files(&trunk, &rev), ["/branches/b Added"]);
}

/// `testCopyAndModify`: a branch copied in the working copy with a property set on a folder
/// inside it, committed together: the branch, and the folder's change.
#[test]
fn a_branch_copied_locally_with_a_property_change_inside() {
    let Some(repo) = repo() else { return };
    let all = whole_repository(&repo);
    // Updated first, as IntelliJ does: from a mixed-revision copy svn records the folder as a
    // copy of its own (`A folder (from /trunk/folder)`), listed as Added.
    update(&all);
    repo.svn(all.root(), &["copy", "-q", "trunk", "branches/b"]);
    repo.svn(all.root(), &["propset", "-q", "testprop", "testval", "branches/b/folder"]);
    let rev = commit(&all, &[], "branch");
    let b = branch(&repo);
    assert_eq!(files(&b, &rev), [" Added", "folder Modified"]);
}

/// A commit answers with the revision it made (the commit balloon's `revision r12`), and a
/// commit over two working copies with each copy's own revision.
#[test]
fn a_commit_returns_each_working_copys_revision() {
    let Some(repo) = repo() else { return };
    let app = repo.checkout("app");
    let lib = repo.checkout("lib");
    let youngest = || repo.svn(&repo.base, &["info", "--show-item", "revision", &repo.url]).trim().to_owned();
    write(&app, "a.txt", "a\n");
    app.files_added(&[p(&app, "a.txt")]).unwrap();
    let first = commit(&app, &[], "app");
    assert_eq!(first, youngest());
    write(&lib, "b.txt", "b\n");
    lib.files_added(&[p(&lib, "b.txt")]).unwrap();
    let second = commit(&lib, &[], "lib");
    assert_eq!(second, youngest());
    assert_eq!(second.parse::<u64>().unwrap(), first.parse::<u64>().unwrap() + 1);
}

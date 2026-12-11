//! Changelists and the Changes view after file operations, following IntelliJ's svn4idea
//! tests `SvnNativeListsTest` (files written into an svn changelist),
//! `SvnChangesCorrectlyRefreshedTest` (the changes after an operation, then after rolling it
//! back) and the switched-status case of `SvnConcurrentChangeListManagerTest`. The rest of
//! `SvnConcurrentChangeListManagerTest` is the IDE's reconciliation, tested in
//! `src/features/vcs/__tests__/ijChangelists.test.ts`.
//!
//! OpenIDEA's default list is "in no svn list"; IntelliJ's tests make a list of their own the
//! default one, so here the files are moved to a named list, as the Commit window does for a
//! list that is not the default one.

use crate::common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::{Backend, ChangeKind};
use std::path::{Path, PathBuf};

/// The `svn status` rows under `--- Changelist 'name':`, as `code path` (`A+` for a copy),
/// without the `> moved` notes.
fn in_list(repo: &Repo, wc: &WorkingCopy, name: &str) -> Vec<String> {
    let status = svn_status(repo, wc);
    let header = format!("--- Changelist '{name}':");
    let mut rows: Vec<String> = status
        .lines()
        .skip_while(|l| *l != header)
        .skip(1)
        .take_while(|l| !l.starts_with("--- Changelist"))
        .filter(|l| l.len() > 8 && !l.trim_start().starts_with('>'))
        .map(|l| {
            let code = format!("{}{}", &l[..1], if &l[3..4] == "+" { "+" } else { "" });
            format!("{code} {}", &l[8..])
        })
        .collect();
    rows.sort();
    rows
}

/// A committed tree: `tree/src/{alpha,beta}.txt`, `tree/dest/{d1,d2,d3}.txt`.
struct Tree {
    wc: WorkingCopy,
}

const ALPHA: &str = "alpha base\n";

impl Tree {
    fn new(repo: &Repo, commit_it: bool) -> Self {
        let wc = repo.checkout("wc");
        write(&wc, "tree/src/alpha.txt", ALPHA);
        write(&wc, "tree/src/beta.txt", "beta base\n");
        for n in 1..=3 {
            write(&wc, &format!("tree/dest/d{n}.txt"), &format!("dest {n}\n"));
        }
        wc.files_added(&[wc.root().join("tree")]).unwrap();
        if commit_it {
            commit(&wc, &[], "the tree");
            assert!(wc.status().unwrap().is_empty());
        }
        Tree { wc }
    }

    fn p(&self, rel: &str) -> PathBuf {
        self.wc.root().join(rel)
    }

    /// The IDE moves on disk, then tells the backend.
    fn moved(&self, from: &str, to: &str) {
        std::fs::rename(self.p(from), self.p(to)).unwrap();
        self.wc.file_moved(&self.p(from), &self.p(to)).unwrap();
    }

    /// Every row of the Changes view, as IntelliJ's rollback of the whole default list.
    fn shown(&self) -> Vec<PathBuf> {
        self.wc.status().unwrap().into_iter().map(|f| f.path.into()).collect()
    }

    fn files(&self) -> Vec<String> {
        let mut files = Vec::new();
        collect(self.wc.root(), self.wc.root(), &mut files);
        files.sort();
        files
    }
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.file_name().is_some_and(|n| n == ".svn") {
            continue;
        }
        if path.is_dir() {
            collect(root, &path, out);
        } else {
            out.push(path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"));
        }
    }
}

const ALL_FILES: [&str; 5] =
    ["tree/dest/d1.txt", "tree/dest/d2.txt", "tree/dest/d3.txt", "tree/src/alpha.txt", "tree/src/beta.txt"];

// ---- SvnNativeListsTest ----

/// `testAdd`, `testEdit`: a new file and an edited one moved to a list are in that svn list.
#[test]
fn a_new_and_an_edited_file_go_into_the_svn_list() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let old = write(&wc, "old.txt", "old\n");
    wc.files_added(std::slice::from_ref(&old)).unwrap();
    commit(&wc, &[], "base");

    let list = wc.create_changelist("feature work", "").unwrap();
    let fresh = write(&wc, "fresh.txt", "fresh\n");
    wc.files_added(std::slice::from_ref(&fresh)).unwrap();
    std::fs::write(&old, "edited\n").unwrap();
    wc.move_to_changelist(&[fresh.clone(), old.clone()], &list).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["A fresh.txt", "M old.txt"], "{}", svn_status(&repo, &wc));
    // The Changes view is unchanged by the list.
    assert_eq!(rows(&wc), ["fresh.txt:Added", "old.txt:Modified"]);
}

/// `testDeleted`: a deleted file moved to a list is in that svn list (`svn changelist` takes
/// a file scheduled for deletion).
#[test]

fn a_deleted_file_goes_into_the_svn_list() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let gone = write(&wc, "gone.txt", "gone\n");
    wc.files_added(std::slice::from_ref(&gone)).unwrap();
    commit(&wc, &[], "base");

    std::fs::remove_file(&gone).unwrap();
    wc.files_deleted(std::slice::from_ref(&gone)).unwrap();
    assert_eq!(rows(&wc), ["gone.txt:Deleted"]);
    let list = wc.create_changelist("feature work", "").unwrap();
    wc.move_to_changelist(std::slice::from_ref(&gone), &list).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["D gone.txt"], "{}", svn_status(&repo, &wc));
}

/// `testEditAndMove`, and the second rename of `testMoveMove`: a file already in a list keeps
/// it through renames, both halves of each move in the list (svn needs both to commit it).
#[test]
fn a_listed_file_keeps_its_list_through_renames() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "first.txt", "text\n");
    wc.files_added(&[p("first.txt")]).unwrap();
    commit(&wc, &[], "base");

    std::fs::write(p("first.txt"), "edited\n").unwrap();
    let list = wc.create_changelist("feature work", "").unwrap();
    wc.move_to_changelist(&[p("first.txt")], &list).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["M first.txt"]);

    std::fs::rename(p("first.txt"), p("second.txt")).unwrap();
    wc.file_moved(&p("first.txt"), &p("second.txt")).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["A+ second.txt", "D first.txt"], "{}", svn_status(&repo, &wc));

    std::fs::rename(p("second.txt"), p("third.txt")).unwrap();
    wc.file_moved(&p("second.txt"), &p("third.txt")).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["A+ third.txt", "D first.txt"], "{}", svn_status(&repo, &wc));
    let status = wc.status().unwrap();
    assert_eq!(status.len(), 1, "{:?}", rows(&wc));
    assert_eq!((status[0].rel_path.as_str(), status[0].renamed_from.as_deref()), ("third.txt", Some("first.txt")));

    // The list is one svn can commit on its own.
    repo.svn(wc.root(), &["commit", "-q", "-m", "the list", "--changelist", "feature work", "."]);
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// `testMove`, and the first rename of `testMoveMove`: a renamed file moved to a list takes
/// both halves of the move into it, so `svn commit --changelist` can commit it.
#[test]

fn a_renamed_file_goes_into_the_svn_list_with_its_source() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "first.txt", "text\n");
    wc.files_added(&[p("first.txt")]).unwrap();
    commit(&wc, &[], "base");

    std::fs::rename(p("first.txt"), p("second.txt")).unwrap();
    wc.file_moved(&p("first.txt"), &p("second.txt")).unwrap();
    // The Changes view shows the move as one row: that row is what the IDE moves to the list.
    assert_eq!(rows(&wc), ["second.txt:Renamed"]);
    let list = wc.create_changelist("feature work", "").unwrap();
    wc.move_to_changelist(&[p("second.txt")], &list).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["A+ second.txt", "D first.txt"], "{}", svn_status(&repo, &wc));

    std::fs::rename(p("second.txt"), p("third.txt")).unwrap();
    wc.file_moved(&p("second.txt"), &p("third.txt")).unwrap();
    assert_eq!(in_list(&repo, &wc, "feature work"), ["A+ third.txt", "D first.txt"], "{}", svn_status(&repo, &wc));
}

// ---- SvnChangesCorrectlyRefreshedTest ----

/// `testModificationAndAfterRevert`: an edit is one row; discard brings the text back and
/// empties the view.
#[test]
fn an_edit_then_discard() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    std::fs::write(t.p("tree/src/alpha.txt"), "edited\n").unwrap();
    assert_eq!(rows(&t.wc), ["tree/src/alpha.txt:Modified"]);
    t.wc.discard(&t.shown()).unwrap();
    assert_eq!(std::fs::read_to_string(t.p("tree/src/alpha.txt")).unwrap(), ALPHA);
    assert!(t.wc.status().unwrap().is_empty(), "{:?}", rows(&t.wc));
}

/// `testRenameFileAndAfterRevert`, `testMoveFileAndAfterRevert`: a rename and a move to
/// another folder are one row each; discard puts the file back where it was.
#[test]
fn a_file_renamed_or_moved_then_discard() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    for to in ["tree/src/renamed.txt", "tree/dest/alpha.txt"] {
        t.moved("tree/src/alpha.txt", to);
        let status = t.wc.status().unwrap();
        assert_eq!(status.len(), 1, "{:?}", rows(&t.wc));
        assert_eq!(
            (status[0].rel_path.as_str(), status[0].unstaged, status[0].renamed_from.as_deref()),
            (to, Some(ChangeKind::Renamed), Some("tree/src/alpha.txt"))
        );
        t.wc.discard(&t.shown()).unwrap();
        assert_eq!(t.files(), ALL_FILES);
        assert!(t.wc.status().unwrap().is_empty(), "{:?}", rows(&t.wc));
    }
}

/// `testRenameDirAndAfterRevert`: a renamed folder is one row (its unchanged files move with
/// it); discard puts the folder and its files back.
#[test]
fn a_folder_renamed_then_discard() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    t.moved("tree/src", "tree/renamed");
    assert!(t.p("tree/renamed/alpha.txt").is_file() && t.p("tree/renamed/beta.txt").is_file());
    assert_eq!(rows(&t.wc), ["tree/renamed:Renamed"]);
    t.wc.discard(&t.shown()).unwrap();
    assert_eq!(t.files(), ALL_FILES);
    assert!(!t.p("tree/renamed").exists());
    assert!(t.wc.status().unwrap().is_empty(), "{:?}", rows(&t.wc));
}

/// `testMoveDirEditFileAndAfterRevert`: a folder moved into another, then a file in it
/// edited: the view shows the move and the edit; discard puts the folder back with the
/// file's text.
#[test]

fn a_folder_moved_with_an_edit_then_discard() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    t.moved("tree/src", "tree/dest/src");
    std::fs::write(t.p("tree/dest/src/alpha.txt"), "edited after the move\n").unwrap();
    assert_eq!(
        rows(&t.wc),
        ["tree/dest/src/alpha.txt:Modified", "tree/dest/src:Renamed"],
        "{}",
        svn_status(&repo, &t.wc)
    );
    t.wc.discard(&t.shown()).unwrap();
    assert_eq!(t.files(), ALL_FILES);
    assert_eq!(std::fs::read_to_string(t.p("tree/src/alpha.txt")).unwrap(), ALPHA);
    assert!(t.wc.status().unwrap().is_empty(), "{:?}", rows(&t.wc));
}

/// `testAddDirEditFileAndAfterRevert`: a new tree added to svn shows every file as added
/// (IntelliJ lists the folders too; ours shows a new folder through its files). IntelliJ's rollback there keeps the files (`deleteLocallyAddedFiles` false):
/// that is our unstage; the files stay, unversioned. (Discard would delete them.)
#[test]
fn a_new_tree_added_then_unstaged() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, false);
    // The new folders stand for nothing of their own: their files are the rows.
    let added: Vec<String> = ALL_FILES.iter().map(|f| format!("{f}:Added")).collect();
    assert_eq!(rows(&t.wc), added);
    t.wc.unstage(&t.shown()).unwrap();
    assert_eq!(t.files(), ALL_FILES);
    let unversioned: Vec<String> = ALL_FILES.iter().map(|f| format!("{f}:Untracked")).collect();
    assert_eq!(rows(&t.wc), unversioned, "the new tree is unversioned again, listed by its files");
    assert!(svn_status(&repo, &t.wc).starts_with("?       tree"), "{}", svn_status(&repo, &t.wc));
}

/// `testDeleteDirEditFileAndAfterRevert`: a tree deleted by the IDE is one row (IntelliJ lists
/// every file of it; ours shows the folder, by design); discard brings all of it back.
#[test]
fn a_tree_deleted_then_discard() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    std::fs::remove_dir_all(t.p("tree")).unwrap();
    t.wc.files_deleted(&[t.p("tree")]).unwrap();
    assert_eq!(rows(&t.wc), ["tree:Deleted"]);
    t.wc.discard(&t.shown()).unwrap();
    assert_eq!(t.files(), ALL_FILES);
    assert!(t.wc.status().unwrap().is_empty(), "{:?}", rows(&t.wc));
}

// ---- SvnConcurrentChangeListManagerTest ----

/// `testSwitchedFileAndFolder`: a switched file and a switched folder are no change in the
/// Changes view, and svn reports them switched; an edit of the switched file is a change.
#[test]
fn a_switched_file_and_folder() {
    let Some(repo) = repo() else { return };
    let t = Tree::new(&repo, true);
    let cancel = CancellationToken::new();
    t.wc.create_line("branches/side", "branch", &cancel).unwrap();
    t.wc.update(&[], None, &cancel).unwrap();
    let side = format!("{}/branches/side", repo.url);
    repo.svn(t.wc.root(), &["switch", "-q", &format!("{side}/tree/src/alpha.txt"), "tree/src/alpha.txt"]);
    repo.svn(t.wc.root(), &["switch", "-q", &format!("{side}/tree/dest"), "tree/dest"]);

    let switched = |t: &Tree| -> Vec<String> {
        let mut s: Vec<String> =
            t.wc.entries(&[])
                .unwrap()
                .into_iter()
                .filter(|e| e.switched)
                .map(|e| t.wc.rel(Path::new(&e.path)))
                .collect();
        s.sort();
        s
    };
    assert!(t.wc.status().unwrap().is_empty(), "switched is no change: {:?}", rows(&t.wc));
    assert_eq!(switched(&t), ["tree/dest", "tree/src/alpha.txt"]);

    std::fs::write(t.p("tree/src/alpha.txt"), "edited on the side line\n").unwrap();
    assert_eq!(rows(&t.wc), ["tree/src/alpha.txt:Modified"]);
    assert_eq!(switched(&t), ["tree/dest", "tree/src/alpha.txt"], "still switched");
}

//! Files, folders, externals and commits, following IntelliJ's svn4idea tests
//! SvnExternalTest, SvnExternalCommitNoticedTest, SvnCommitTest, SvnAddTest,
//! SvnDeleteTest and SvnIgnoreTest (scenarios only). An external or an inner
//! checkout is a working copy of its own here; whether the host finds it as a
//! root is checked in crates/ide-host/tests/ij_svn_roots.rs. Skipped without
//! `svn` locally; required in CI.

mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::{Backend, LogQuery};
use std::path::{Path, PathBuf};
use std::process::Command;

/// A second repository next to `repo`, holding `lib/inside.txt`; its URL.
fn another_repository(repo: &Repo) -> String {
    let path = repo.base.join("another");
    assert!(Command::new("svnadmin").arg("create").arg(&path).status().unwrap().success());
    let url = file_url(&path);
    let import = repo.base.join("another-import");
    std::fs::create_dir_all(&import).unwrap();
    std::fs::write(import.join("inside.txt"), "from another repository\n").unwrap();
    repo.svn(&repo.base, &["import", "-q", "-m", "lib", import.to_str().unwrap(), &format!("{url}/lib")]);
    url
}

/// `branches/shared/part.txt` in `repo`, the target of an external from the same repository.
fn shared_folder(repo: &Repo) {
    let import = repo.base.join("shared-import");
    std::fs::create_dir_all(&import).unwrap();
    std::fs::write(import.join("part.txt"), "shared part\n").unwrap();
    repo.svn(
        &repo.base,
        &["import", "-q", "-m", "shared", import.to_str().unwrap(), &format!("{}/branches/shared", repo.url)],
    );
}

fn discover(path: &Path) -> WorkingCopy {
    WorkingCopy::discover(path, ctx()).unwrap().expect("a working copy")
}

/// Externals from this repository and from another one: a definition set in the IDE and not
/// committed yet is fetched by the IDE's update; each external is a working copy of its own,
/// with its own changes against its own base, none of them the outer working copy's.
/// IntelliJ SvnExternalTest: testUpdatedCreatedExternalFromIDEA(+Another),
/// testUncommittedExternalStatus(+Another), testSimpleExternalsStatus(+AnotherStatus).
#[test]
fn externals_from_this_and_another_repository_keep_their_own_changes() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    shared_folder(&repo);
    let another = another_repository(&repo);
    let wc = repo.checkout("wc");
    let main = write(&wc, "main.txt", "main\n");
    wc.files_added(std::slice::from_ref(&main)).unwrap();
    commit(&wc, &[], "main");
    wc.update(&[], None, &cancel).unwrap();

    let definition = format!("^/branches/shared ext-same\n{another}/lib ext-other\n");
    wc.set_property(wc.root(), "svn:externals", Some(&definition)).unwrap();
    let (same, other) = (wc.root().join("ext-same"), wc.root().join("ext-other"));
    assert!(!same.exists() && !other.exists(), "nothing fetched before the update");
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(same.join("part.txt")).unwrap(), "shared part\n");
    assert_eq!(std::fs::read_to_string(other.join("inside.txt")).unwrap(), "from another repository\n");
    let root_row = rows(&wc);
    assert_eq!(root_row.len(), 1, "only the uncommitted definition: {root_row:?}\n{}", svn_status(&repo, &wc));
    assert!(root_row[0].ends_with(":Modified"), "{root_row:?}");

    let (same_wc, other_wc) = (discover(&same), discover(&other));
    assert_eq!((same_wc.root(), other_wc.root()), (same.as_path(), other.as_path()));
    assert_eq!(same_wc.repository().path, "/branches/shared");
    assert_eq!(same_wc.repository().root_url, repo.url);
    assert_eq!(other_wc.repository().root_url, another);
    assert_eq!(other_wc.repository().path, "/lib");

    std::fs::write(&main, "main edited\n").unwrap();
    std::fs::write(same.join("part.txt"), "edited in the same repository's external\n").unwrap();
    std::fs::write(other.join("inside.txt"), "edited in the other repository's external\n").unwrap();
    let outer = rows(&wc);
    assert!(outer.contains(&"main.txt:Modified".to_owned()), "{outer:?}");
    assert!(!outer.iter().any(|r| r.starts_with("ext-")), "externals are not the outer working copy's: {outer:?}");
    assert_eq!(rows(&same_wc), ["part.txt:Modified"]);
    assert_eq!(rows(&other_wc), ["inside.txt:Modified"]);
    // Each change has a before revision: the external's own base.
    assert_eq!(same_wc.file_at(&same.join("part.txt"), None, utf8()).unwrap().as_deref(), Some("shared part\n"));
    assert_eq!(
        other_wc.file_at(&other.join("inside.txt"), None, utf8()).unwrap().as_deref(),
        Some("from another repository\n")
    );

    // The outer commit takes the definition and its own file, never the externals' changes.
    commit(&wc, &[], "definition and main");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    assert_eq!(rows(&same_wc), ["part.txt:Modified"]);
    assert_eq!(rows(&other_wc), ["inside.txt:Modified"]);
}

/// Renames in a working copy and in its external, each committed in its own working copy,
/// leave no change behind. IntelliJ SvnExternalCommitNoticedTest.testExternalCommitInExternals.
#[test]
fn renames_in_a_working_copy_and_its_external_commit_separately() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    shared_folder(&repo);
    let wc = repo.checkout("wc");
    let main = write(&wc, "main.txt", "main\n");
    wc.files_added(std::slice::from_ref(&main)).unwrap();
    wc.set_property(wc.root(), "svn:externals", Some("^/branches/shared ext\n")).unwrap();
    commit(&wc, &[], "main and external");
    wc.update(&[], None, &cancel).unwrap();
    let ext = discover(&wc.root().join("ext"));

    let main_to = wc.root().join("main-renamed.txt");
    std::fs::rename(&main, &main_to).unwrap();
    wc.file_moved(&main, &main_to).unwrap();
    let (part, part_to) = (ext.root().join("part.txt"), ext.root().join("part-renamed.txt"));
    std::fs::rename(&part, &part_to).unwrap();
    ext.file_moved(&part, &part_to).unwrap();
    assert_eq!(rows(&wc), ["main-renamed.txt:Renamed"]);
    assert_eq!(rows(&ext), ["part-renamed.txt:Renamed"]);

    // Committed outside the IDE, the way IntelliJ's test does, one working copy at a time.
    repo.svn(wc.root(), &["commit", "-q", "-m", "outer rename"]);
    repo.svn(ext.root(), &["commit", "-q", "-m", "external rename"]);
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    assert!(ext.status().unwrap().is_empty(), "{:?}", rows(&ext));
    let shared = repo.svn(&repo.base, &["list", &format!("{}/branches/shared", repo.url)]);
    assert_eq!(shared, "part-renamed.txt\n");
}

/// A file and a folder switched to a branch from a terminal are switched, not changed; their
/// neighbours are neither. IntelliJ SvnExternalCommitNoticedTest.testExternalSwitch.
#[test]
fn a_switched_file_and_folder_are_no_changes() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    for name in ["src/one.txt", "src/two.txt", "docs/a.txt", "docs/b.txt"] {
        write(&wc, name, "base\n");
    }
    wc.files_added(&[wc.root().join("src"), wc.root().join("docs")]).unwrap();
    commit(&wc, &[], "base");
    wc.create_line("branches/b", "branch", &cancel).unwrap();
    wc.update(&[], None, &cancel).unwrap();

    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b/src/one.txt", repo.url), "src/one.txt"]);
    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b/docs", repo.url), "docs"]);
    assert!(wc.status().unwrap().is_empty(), "a switch is no change: {:?}", rows(&wc));
    let entries = wc.entries(&[]).unwrap();
    let switched = |name: &str| entries.iter().find(|e| Path::new(&e.path).ends_with(name)).is_some_and(|e| e.switched);
    assert!(switched("src/one.txt") && switched("docs"), "{entries:?}");
    assert!(!switched("src/two.txt") && !switched("src"), "{entries:?}");
    // What is inside the switched folder comes from the branch.
    let docs = repo.svn(wc.root(), &["info", "--show-item", "url", "docs/a.txt"]);
    assert!(docs.trim().ends_with("/branches/b/docs/a.txt"), "{docs}");
}

/// The working copy root switched from a terminal: the branch widget shows the new line.
/// IntelliJ SvnExternalCommitNoticedTest.testExternalRootSwitch.
#[ignore = "bug: head_label reads the repository location cached at discover; a switch made outside the IDE is not seen until the IDE's own update, commit or switch"]
#[test]
fn a_root_switched_in_a_terminal_shows_its_new_line() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    write(&wc, "a.txt", "a\n");
    wc.files_added(&[wc.root().join("a.txt")]).unwrap();
    commit(&wc, &[], "base");
    wc.create_line("branches/b", "branch", &cancel).unwrap();
    assert_eq!(Backend::head_label(&wc).as_deref(), Some("trunk"));

    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b", repo.url)]);
    // A working copy found afresh knows the new line.
    assert_eq!(Backend::head_label(&discover(wc.root())).as_deref(), Some("branches/b"));
    // The one the IDE already holds should too.
    assert_eq!(Backend::head_label(&wc).as_deref(), Some("branches/b"));
}

/// Edits in files of several folders commit as one revision, leaving no change.
/// IntelliJ SvnExternalCommitNoticedTest.testSimpleCommit.
#[test]
fn edits_in_several_folders_commit_together() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let names = ["tree/src/one.txt", "tree/src/two.txt", "tree/out/x.txt", "tree/out/y.txt", "tree/out/z.txt"];
    let files: Vec<PathBuf> = names.iter().map(|n| write(&wc, n, "base\n")).collect();
    wc.files_added(&[wc.root().join("tree")]).unwrap();
    commit(&wc, &[], "tree");

    std::fs::write(&files[0], "one\n").unwrap();
    std::fs::write(&files[1], "two\n").unwrap();
    std::fs::write(&files[3], "y\n").unwrap();
    assert_eq!(rows(&wc), ["tree/out/y.txt:Modified", "tree/src/one.txt:Modified", "tree/src/two.txt:Modified"]);
    let rev = commit(&wc, &[], "three edits");
    assert_eq!(wc.commit_files(&rev).unwrap().len(), 3);
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// A new folder with files committed, then renamed in the IDE and committed: one Renamed row
/// for the folder (its unchanged files move with it), history follows, nothing left.
/// IntelliJ SvnCommitTest.testRenameFolder, SvnExternalCommitNoticedTest.testRenameDirCommit.
#[test]
fn a_renamed_folder_commits_with_its_files() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "pkg/first.txt", "first\n");
    write(&wc, "pkg/second.txt", "second\n");
    wc.files_added(&[p("pkg")]).unwrap();
    assert_eq!(rows(&wc), ["pkg/first.txt:Added", "pkg/second.txt:Added"]);
    commit(&wc, &[], "pkg");

    std::fs::rename(p("pkg"), p("pkg-renamed")).unwrap();
    wc.file_moved(&p("pkg"), &p("pkg-renamed")).unwrap();
    assert_eq!(rows(&wc), ["pkg-renamed:Renamed"]);
    let rev = commit(&wc, &[], "rename pkg");
    let changed = wc.commit_files(&rev).unwrap();
    assert!(changed.iter().any(|f| f.path == "pkg-renamed" && f.old_path.as_deref() == Some("pkg")), "{changed:?}");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let history = log(&wc, LogQuery { path: Some(p("pkg-renamed/second.txt").into()), ..Default::default() });
    assert_eq!(history.len(), 2, "history follows the folder: {history:?}");
    let fresh = repo.checkout("fresh");
    assert!(fresh.root().join("pkg-renamed/first.txt").exists() && !fresh.root().join("pkg").exists());
}

/// Two files trade names in the IDE: `first` becomes `first-old`, `second` becomes `first`.
/// The commit records both moves; the contents follow their files.
/// IntelliJ SvnCommitTest.testRenameReplace.
#[test]
fn two_files_trading_names_commit() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "first.txt", "first content\n");
    write(&wc, "second.txt", "second content\n");
    wc.files_added(&[p("first.txt"), p("second.txt")]).unwrap();
    commit(&wc, &[], "two files");
    assert!(wc.status().unwrap().is_empty());

    std::fs::rename(p("first.txt"), p("first-old.txt")).unwrap();
    wc.file_moved(&p("first.txt"), &p("first-old.txt")).unwrap();
    std::fs::rename(p("second.txt"), p("first.txt")).unwrap();
    wc.file_moved(&p("second.txt"), &p("first.txt")).unwrap();
    let status = wc.status().unwrap();
    let moves: Vec<(&str, Option<&str>)> =
        status.iter().map(|f| (f.rel_path.as_str(), f.renamed_from.as_deref())).collect();
    assert_eq!(moves, [("first-old.txt", Some("first.txt")), ("first.txt", Some("second.txt"))], "{status:?}");

    commit(&wc, &[], "trade names");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let fresh = repo.checkout("fresh");
    let read = |n: &str| std::fs::read_to_string(fresh.root().join(n)).unwrap();
    assert_eq!((read("first-old.txt"), read("first.txt")), ("first content\n".into(), "second content\n".into()));
    assert!(!fresh.root().join("second.txt").exists());
}

/// Add to VCS of a file and then its unversioned folder (in that order) adds both.
/// IntelliJ SvnAddTest.testDirAfterFile.
#[test]
fn adding_a_file_before_its_new_folder() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let file = write(&wc, "newdir/inside.txt", "inside\n");
    let dir = wc.root().join("newdir");
    assert_eq!(rows(&wc), ["newdir:Untracked"]);
    wc.stage(&[file, dir]).unwrap();
    let svn = svn_status(&repo, &wc);
    assert!(svn.lines().any(|l| l.starts_with('A') && l.ends_with(" newdir")), "{svn}");
    assert!(svn.lines().any(|l| l.starts_with('A') && l.ends_with("inside.txt")), "{svn}");
    assert_eq!(rows(&wc), ["newdir/inside.txt:Added"]);
}

/// A committed file the IDE deletes again (Undo of its creation) is scheduled for deletion
/// and gone from disk. IntelliJ SvnAddTest.testUndoAdd.
#[test]
fn a_committed_file_deleted_by_the_ide_is_scheduled_for_deletion() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let file = write(&wc, "created.txt", "created\n");
    wc.files_added(std::slice::from_ref(&file)).unwrap();
    commit(&wc, &[], "created");

    std::fs::remove_file(&file).unwrap();
    wc.files_deleted(std::slice::from_ref(&file)).unwrap();
    let svn = svn_status(&repo, &wc);
    assert!(svn.lines().any(|l| l.starts_with('D') && l.ends_with("created.txt")), "{svn}");
    assert!(!file.exists());
    assert_eq!(rows(&wc), ["created.txt:Deleted"]);
}

/// A committed folder deleted by the IDE: svn deletes it and its file (one Changes-view row,
/// the folder's). Deleted where svn was not told (the IDE set not to remove from VCS, or
/// another program), it is missing (`!`) with its file and gone from disk.
/// IntelliJ SvnDeleteTest.testDeletePackage, testDeletePackageWhenVcsRemoveDisabled.
#[test]
fn a_deleted_folder_told_and_not_told() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "told/inside.txt", "t\n");
    write(&wc, "untold/inside.txt", "u\n");
    wc.files_added(&[p("told"), p("untold")]).unwrap();
    let svn = svn_status(&repo, &wc);
    for line in ["A       told", "A       told/inside.txt", "A       untold", "A       untold/inside.txt"] {
        assert!(svn.lines().any(|l| l == line), "{line:?} in\n{svn}");
    }
    commit(&wc, &[], "folders");

    std::fs::remove_dir_all(p("told")).unwrap();
    wc.files_deleted(&[p("told")]).unwrap();
    std::fs::remove_dir_all(p("untold")).unwrap();
    let svn = svn_status(&repo, &wc);
    for line in ["D       told", "!       untold", "!       untold/inside.txt"] {
        assert!(svn.lines().any(|l| l == line), "{line:?} in\n{svn}");
    }
    // svn lists the files of a deleted folder that is gone from disk with -v only.
    let verbose = repo.svn(wc.root(), &["status", "-v", "told/inside.txt"]);
    assert!(verbose.starts_with('D'), "{verbose}");
    assert!(!p("told").exists() && !p("untold").exists());
    assert!(rows(&wc).contains(&"told:Deleted".to_owned()), "{:?}", rows(&wc));
    commit(&wc, &[p("told")], "the folder the IDE deleted");
    let listed = repo.svn(&repo.base, &["list", &format!("{}/trunk", repo.url)]);
    assert!(!listed.lines().any(|l| l == "told/"), "{listed}");
}

/// A folder deleted outside the IDE (svn reports it and its files missing) is one deleted
/// folder, as one the IDE deleted is: one row, and the commit removes the folder.
/// IntelliJ SvnDeleteTest.testDeletePackageWhenVcsRemoveDisabled (the Changes view after it).
#[ignore = "bug: a missing folder shows as its files' Deleted rows; Commit deletes only the files, the folder stays in the repository and its own commit then fails E155011"]
#[test]
fn a_folder_deleted_outside_the_ide_is_one_change() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let gone = wc.root().join("gone");
    write(&wc, "gone/inside.txt", "g\n");
    wc.files_added(std::slice::from_ref(&gone)).unwrap();
    commit(&wc, &[], "folder");
    std::fs::remove_dir_all(&gone).unwrap();
    assert_eq!(rows(&wc), ["gone:Deleted"], "{}", svn_status(&repo, &wc));
    commit(&wc, &[], "everything");
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));
    assert_eq!(repo.svn(&repo.base, &["list", &format!("{}/trunk", repo.url)]), "");
}

/// Folders and files created deep inside folders `svn:ignore` covers never become changes,
/// and the IDE's add leaves them unversioned. IntelliJ SvnIgnoreTest.testOneFileCreatedDeep,
/// testManyDeep.
#[test]
fn files_deep_inside_ignored_folders_never_show() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let parent = wc.root().join("parent");
    std::fs::create_dir(&parent).unwrap();
    wc.files_added(std::slice::from_ref(&parent)).unwrap();
    wc.set_property(&parent, "svn:ignore", Some("gen-a\ngen-b\n")).unwrap();
    commit(&wc, &[], "ignores");
    wc.update(&[], None, &cancel).unwrap();
    assert!(wc.status().unwrap().is_empty());

    // Each folder level, as the IDE creates it.
    let mut ignored = Vec::new();
    for top in ["gen-a", "gen-b"] {
        let mut dir = parent.join(top);
        for level in 0..8 {
            std::fs::create_dir(&dir).unwrap();
            wc.files_added(std::slice::from_ref(&dir)).unwrap();
            assert!(wc.status().unwrap().is_empty(), "{top} level {level}: {:?}", rows(&wc));
            ignored.push(dir.clone());
            dir = dir.join(format!("level{level}"));
        }
    }
    // Files at every depth, spread over both trees.
    let mut created = Vec::new();
    for i in 0..ignored.len() * 2 {
        let file = ignored[(i * 7) % ignored.len()].join(format!("file{i}.txt"));
        std::fs::write(&file, "generated\n").unwrap();
        created.push(file);
    }
    wc.files_added(&created).unwrap();
    for file in created.iter().step_by(5) {
        wc.files_added(std::slice::from_ref(file)).unwrap();
        assert!(wc.status_paths(std::slice::from_ref(file)).unwrap().is_empty(), "{}", file.display());
    }
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let svn = svn_status(&repo, &wc);
    assert!(svn.is_empty(), "nothing added or unversioned in sight:\n{svn}");
    let all = repo.svn(wc.root(), &["status", "--no-ignore"]);
    assert!(all.lines().any(|l| l.starts_with('I') && l.ends_with("gen-a")), "{all}");
    assert!(!all.lines().any(|l| l.starts_with('A')), "{all}");
}

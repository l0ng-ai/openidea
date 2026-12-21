//! The Subversion tabs of the version control tool window (review of #8212): Incoming of a
//! mixed-revision working copy, the newest revisions under a limit, Format › Change, Depth › Fix,
//! and an update's report of an external.
mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::{Depth, IncomingRevision, UpdateOptions, WorkingCopy};
use ide_vcs::Backend;
use std::process::Command;

fn revisions(found: &[IncomingRevision]) -> Vec<u64> {
    found.iter().map(|r| r.revision).collect()
}

fn add_and_commit(wc: &WorkingCopy, rel: &str, text: &str, message: &str) -> String {
    let path = write(wc, rel, text);
    wc.files_added(std::slice::from_ref(&path)).unwrap();
    commit(wc, &[path], message)
}

/// H10: a commit moves only the committed files to the new revision; their folder stays at the
/// older one. The commit is not incoming; another client's commit is.
#[test]
fn a_commit_of_ones_own_is_not_incoming() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "a.txt", "one\n", "add a");
    let a = write(&wc, "a.txt", "two\n");
    assert_eq!(commit(&wc, &[a], "change a"), "3");
    assert_eq!(wc.current_repository().revision, Some(1), "the root stays at its revision");
    assert!(wc.incoming_revisions(&cancel).unwrap().is_empty());

    let other = repo.checkout("other");
    assert_eq!(add_and_commit(&other, "b.txt", "b\n", "add b"), "4");
    assert_eq!(revisions(&wc.incoming_revisions(&cancel).unwrap()), [4]);
}

/// H10: a file updated back to an older revision than its folder still has its newer ones coming.
#[test]
fn a_file_behind_its_folder_is_incoming() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "a.txt", "one\n", "add a");
    let a = write(&wc, "a.txt", "two\n");
    commit(&wc, &[a], "change a");
    repo.svn(wc.root(), &["update", "-q"]);
    repo.svn(wc.root(), &["update", "-q", "-r", "2", "a.txt"]);
    let found = wc.incoming_revisions(&cancel).unwrap();
    assert_eq!(revisions(&found), [3]);
    assert_eq!(found[0].paths[0].local.as_deref(), Some(wc.root().join("a.txt").as_path()));
}

/// H7: a range read keeps the newest revisions when it has more than the limit.
#[test]
fn the_newest_revisions_under_a_limit() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "a.txt", "1\n", "r2");
    for n in 3..=5 {
        let a = write(&wc, "a.txt", &format!("{n}\n"));
        commit(&wc, &[a], &format!("r{n}"));
    }
    assert_eq!(revisions(&wc.newest_revisions(2, 5, 2, &cancel).unwrap()), [5, 4]);
    assert_eq!(revisions(&wc.revisions_between(2, 5, &cancel).unwrap()), [5, 4, 3, 2]);
}

/// The working copy's format: `.svn/wc.db`'s SQLite user version (svn before 1.10 has no
/// `svn info --show-item wc-format`).
fn wc_format(path: &std::path::Path) -> String {
    let db = std::fs::read(path.join(".svn/wc.db")).unwrap();
    u32::from_be_bytes([db[60], db[61], db[62], db[63]]).to_string()
}

/// H1: svn upgrades a whole checkout and a format cannot go back. A project inside a checkout,
/// or a folder that is not a working copy root, does not change the checkout's format.
#[test]
fn only_a_working_copy_root_changes_its_format() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "sub/x.txt", "x\n", "add sub");
    let before = wc_format(wc.root());
    let newest = wc.supported_formats().last().cloned().unwrap();

    let sub = WorkingCopy::discover(&wc.root().join("sub"), ctx()).unwrap().unwrap();
    assert_eq!((sub.root(), sub.wc_root()), (wc.root().join("sub").as_path(), wc.root()));
    assert!(sub.upgrade(sub.root(), &newest, &cancel).is_err(), "a project inside the checkout");
    assert!(wc.upgrade(&wc.root().join("sub"), &newest, &cancel).is_err(), "a folder of it");
    assert!(wc.upgrade(wc.root(), "1.99", &cancel).is_err(), "a format this svn cannot write");
    assert_eq!(wc_format(wc.root()), before);

    wc.upgrade(wc.root(), &newest, &cancel).unwrap();
    if newest == "1.15" {
        assert_eq!(wc_format(wc.root()), "32");
    }
}

/// Depth › Fix: `svn update --set-depth infinity` brings the files a shallow checkout left out.
#[test]
fn depth_fix_brings_the_whole_tree() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let seed = repo.checkout("seed");
    add_and_commit(&seed, "dir/deep.txt", "deep\n", "add deep");
    let shallow = repo.base.join("shallow");
    repo.svn(
        &repo.base,
        &["checkout", "-q", "--depth", "empty", &format!("{}/trunk", repo.url), shallow.to_str().unwrap()],
    );
    let wc = WorkingCopy::discover(&shallow, ctx()).unwrap().unwrap();
    let lines = parking_lot::Mutex::new(Vec::new());
    let options = UpdateOptions {
        revision: Some("HEAD".into()),
        depth: Some(Depth::Infinity),
        set_depth: true,
        ignore_externals: false,
    };
    let result = wc.update_with_options(&[], &options, &cancel, &|line| lines.lock().push(line)).unwrap();
    assert!(shallow.join("dir/deep.txt").is_file());
    assert_eq!(result.added, 2, "{:?}", lines.lock());
    assert!(lines.lock().iter().any(|l| l.ends_with("deep.txt")), "streamed: {:?}", lines.lock());
    assert_eq!(wc.working_copy_info().unwrap().depth, "infinity");
}

/// H8: an external at a newer revision of its own repository does not move the working copy's
/// reached revision, and its files are reported apart, at the external's revision; each file of
/// the working copy has its repository path.
#[test]
fn an_update_reports_an_external_apart() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let ext_repo = repo.base.join("ext-repo");
    assert!(Command::new("svnadmin").arg("create").arg(&ext_repo).status().unwrap().success());
    let ext_url = file_url(&ext_repo);
    let ext_seed = repo.base.join("ext-seed");
    repo.svn(&repo.base, &["checkout", "-q", &ext_url, ext_seed.to_str().unwrap()]);
    std::fs::write(ext_seed.join("ext_file.txt"), "0\n").unwrap();
    repo.svn(&ext_seed, &["add", "-q", "ext_file.txt"]);
    for n in 0..8 {
        std::fs::write(ext_seed.join("ext_file.txt"), format!("{n}\n")).unwrap();
        repo.svn(&ext_seed, &["commit", "-q", "-m", "ext"]);
    }

    let seed = repo.checkout("seed");
    add_and_commit(&seed, "it's here.txt", "one\n", "add");
    repo.svn(seed.root(), &["update", "-q"]);
    repo.svn(seed.root(), &["propset", "-q", "svn:externals", &format!("{ext_url} ext"), "."]);
    repo.svn(seed.root(), &["commit", "-q", "-m", "externals"]);
    let wc = repo.checkout("wc");
    assert!(wc.root().join("ext/ext_file.txt").is_file());

    std::fs::write(ext_seed.join("ext_file.txt"), "new\n").unwrap();
    repo.svn(&ext_seed, &["commit", "-q", "-m", "ext again"]);
    repo.svn(seed.root(), &["update", "-q"]);
    std::fs::write(seed.root().join("it's here.txt"), "two\n").unwrap();
    repo.svn(seed.root(), &["commit", "-q", "-m", "change"]);

    let (reached, summary) = wc.update_reporting(&[], None, &cancel, &|_| {}).unwrap();
    assert_eq!(reached, 4);
    assert_eq!(summary.to_revision.as_deref(), Some("4"));
    let items: Vec<_> = summary.items.iter().map(|i| (i.path.clone(), i.repo_path.clone())).collect();
    assert_eq!(items, [(wc.root().join("it's here.txt"), Some("/trunk/it's here.txt".to_owned()))]);
    let [external] = summary.externals.as_slice() else { panic!("{:?}", summary.externals) };
    assert_eq!(external.root, wc.root().join("ext"));
    assert_eq!(external.to_revision.as_deref(), Some("9"));
    assert_eq!(
        external.items.iter().map(|i| (i.path.clone(), i.repo_path.clone())).collect::<Vec<_>>(),
        [(wc.root().join("ext/ext_file.txt"), Some("/ext_file.txt".to_owned()))]
    );
    assert_eq!(summary.changed, 2);
}

/// #8220 (3): a move keeps where it came from, so Incoming compares the file with its old path.
#[test]
fn incoming_keeps_where_a_moved_file_came_from() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "a.txt", "one\n", "add a");
    let other = repo.checkout("other");
    repo.svn(other.root(), &["mv", "-q", "a.txt", "b.txt"]);
    repo.svn(other.root(), &["commit", "-q", "-m", "rename"]);
    let found = wc.incoming_revisions(&cancel).unwrap();
    assert_eq!(revisions(&found), [3]);
    let mut paths: Vec<_> =
        found[0].paths.iter().map(|p| (p.action.as_str(), p.path.as_str(), p.copy_from.clone())).collect();
    paths.sort();
    assert_eq!(paths, [("A", "/trunk/b.txt", Some(("/trunk/a.txt".to_owned(), 2))), ("D", "/trunk/a.txt", None)]);
}

/// #8220 (4): a folder switched to a branch has the branch's new revisions incoming, read from
/// the branch's log; a trunk commit to the folder's trunk path is not the folder's.
#[test]
fn a_switched_folder_has_its_branchs_revisions_incoming() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "sub/x.txt", "x\n", "add sub");
    let branch = format!("{}/branches/b", repo.url);
    repo.svn(&repo.base, &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &branch]);
    repo.svn(wc.root(), &["update", "-q"]);
    repo.svn(wc.root(), &["switch", "-q", &format!("{branch}/sub"), "sub"]);

    let on_branch = repo.base.join("on-branch");
    repo.svn(&repo.base, &["checkout", "-q", &branch, on_branch.to_str().unwrap()]);
    std::fs::write(on_branch.join("sub/x.txt"), "branch\n").unwrap();
    repo.svn(&on_branch, &["commit", "-q", "-m", "on the branch"]);
    let trunk = repo.checkout("trunk");
    std::fs::write(trunk.root().join("sub/x.txt"), "trunk\n").unwrap();
    repo.svn(trunk.root(), &["commit", "-q", "-m", "on the trunk"]);

    let found = wc.incoming_revisions(&cancel).unwrap();
    assert_eq!(found.iter().map(|r| (r.revision, r.message.as_str())).collect::<Vec<_>>(), [(4, "on the branch")]);
    assert_eq!(found[0].paths[0].local.as_deref(), Some(wc.root().join("sub/x.txt").as_path()));
}

/// #8220 (5): the switched folders come from the Changes view's last status while the working
/// copy is unchanged (no scan, so a cancelled request still lists them); else the scan runs, and
/// a cancelled one stops.
#[test]
fn switched_folders_from_the_last_status_else_a_scan_that_stops() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "sub/x.txt", "x\n", "add sub");
    let branch = format!("{}/branches/b", repo.url);
    repo.svn(&repo.base, &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &branch]);
    repo.svn(wc.root(), &["update", "-q"]);
    repo.svn(wc.root(), &["switch", "-q", &format!("{branch}/sub"), "sub"]);
    let cancelled = CancellationToken::new();
    cancelled.cancel();

    let cold = WorkingCopy::discover(wc.root(), ctx()).unwrap().unwrap();
    let err = cold.working_copy_infos(&cancelled).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled, "{err:?}");

    cold.status().unwrap();
    let infos = cold.working_copy_infos(&cancelled).unwrap();
    assert_eq!(
        infos.iter().map(|i| (i.root.clone(), i.is_switched)).collect::<Vec<_>>(),
        [(wc.root().display().to_string(), false), (wc.root().join("sub").display().to_string(), true)]
    );
}

/// #8220 (6): Update File of a file at another revision than its folder (after a commit) reports
/// the file's own revision as the one it was at.
#[test]
fn update_file_reports_the_files_own_base() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    add_and_commit(&wc, "a.txt", "one\n", "add a");
    assert_eq!(wc.current_repository().revision, Some(1), "the folder stays at r1, a.txt is at r2");
    let other = repo.checkout("other");
    std::fs::write(other.root().join("a.txt"), "two\n").unwrap();
    repo.svn(other.root(), &["commit", "-q", "-m", "change a"]);

    let (_, summary) = wc.update_reporting(&[wc.root().join("a.txt")], None, &cancel, &|_| {}).unwrap();
    assert_eq!(summary.from_revision.as_deref(), Some("1"));
    let [item] = summary.items.as_slice() else { panic!("{:?}", summary.items) };
    assert_eq!((item.action.as_str(), item.from_revision.as_deref()), ("U   ", Some("2")));
}

//! Merges between trunk and branches, following IntelliJ's svn4idea `SvnQuickMergeTest`: a
//! whole branch, chosen revisions, trunk into a branch, and branches copied from each other.
//! OpenIDEA's merge is `WorkingCopy::merge` (svn's own merge, which finds where the branches
//! met and records `svn:mergeinfo`); there is no merge dialog yet. After each merge the
//! Changes view shows the merged file and the working copy's root (its new mergeinfo).
//! Skipped without `svn` locally.

mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::Backend;

/// The standard layout with `trunk/{s1,s2}.txt` and `branches/b1` copied from it, a trunk
/// working copy and a working copy of `b1`.
struct Branches {
    repo: Repo,
    trunk: WorkingCopy,
    b1: WorkingCopy,
}

impl Branches {
    fn new() -> Option<Self> {
        let repo = repo()?;
        let trunk = repo.checkout("trunk");
        write(&trunk, "s1.txt", "s1\n");
        write(&trunk, "s2.txt", "s2\n");
        trunk.files_added(&[trunk.root().join("s1.txt"), trunk.root().join("s2.txt")]).unwrap();
        commit(&trunk, &[], "files");
        repo.svn(
            &repo.base,
            &["copy", "-q", "-m", "b1", &format!("{}/trunk", repo.url), &format!("{}/branches/b1", repo.url)],
        );
        let dest = repo.base.join("b1");
        repo.svn(&repo.base, &["checkout", "-q", &format!("{}/branches/b1", repo.url), dest.to_str().unwrap()]);
        let b1 = WorkingCopy::discover(&dest, ctx()).unwrap().unwrap();
        trunk.update(&[], None, &CancellationToken::new()).unwrap();
        Some(Branches { repo, trunk, b1 })
    }

    /// Edits `file` in `wc` and commits it; returns the revision.
    fn edit(&self, wc: &WorkingCopy, file: &str, text: &str) -> u64 {
        let path = wc.root().join(file);
        std::fs::write(&path, text).unwrap();
        commit(wc, &[path], "edit").parse().unwrap()
    }

    fn copy(&self, from: &str, to: &str) {
        let url = |p: &str| format!("{}/{p}", self.repo.url);
        self.repo.svn(&self.repo.base, &["copy", "-q", "-m", "copy", &url(from), &url(to)]);
    }
}

fn merge(wc: &WorkingCopy, source: &str, revisions: Option<&str>) {
    wc.merge(source, revisions, &CancellationToken::new()).unwrap();
}

fn mergeinfo(wc: &WorkingCopy) -> String {
    let props = wc.properties(wc.root()).unwrap();
    props.into_iter().find(|(n, _)| n == "svn:mergeinfo").map(|(_, v)| v.trim().to_owned()).unwrap_or_default()
}

fn text(wc: &WorkingCopy, file: &str) -> String {
    std::fs::read_to_string(wc.root().join(file)).unwrap()
}

/// `testSimpleMergeAllFromB1ToTrunk`.
#[test]
fn merging_a_whole_branch_into_trunk() {
    let Some(b) = Branches::new() else { return };
    let rev = b.edit(&b.b1, "s1.txt", "edited in branch\n");
    merge(&b.trunk, "^/branches/b1", None);
    assert_eq!(rows(&b.trunk), [":Modified", "s1.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "edited in branch\n");
    assert_eq!(mergeinfo(&b.trunk), format!("/branches/b1:{}-{rev}", rev - 1));
}

/// `testMergeBetweenDifferentTimeCreatedBranches`: more branches copied from b1 and from each
/// other (b1 -> b2 -> b3, b1 -> b4) do not stop a merge of b1.
#[test]
fn merging_a_branch_that_others_were_copied_from() {
    let Some(b) = Branches::new() else { return };
    b.copy("branches/b1", "branches/b2");
    b.copy("branches/b2", "branches/b3");
    b.copy("branches/b1", "branches/b4");
    b.edit(&b.b1, "s1.txt", "edited in branch\n");
    merge(&b.trunk, "^/branches/b1", None);
    assert_eq!(rows(&b.trunk), [":Modified", "s1.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "edited in branch\n");
    // b3 and b2 (both from b1) merge into each other too.
    let dest = b.repo.base.join("b3");
    b.repo.svn(&b.repo.base, &["checkout", "-q", &format!("{}/branches/b3", b.repo.url), dest.to_str().unwrap()]);
    let b3 = WorkingCopy::discover(&dest, ctx()).unwrap().unwrap();
    merge(&b3, "^/branches/b4", None);
    // Only the merge information changes on the root: no file of b4 is new to b3.
    assert_eq!(rows(&b3), [":Modified"]);
}

/// `testSelectRevisionsWithQuickSelectCheckForLocalChanges`: one of three branch revisions
/// merged into a trunk working copy that has a change of its own, which stays.
#[test]
fn merging_one_revision_into_a_working_copy_with_local_changes() {
    let Some(b) = Branches::new() else { return };
    let first = b.edit(&b.b1, "s1.txt", "s1\nedit 0\n");
    b.edit(&b.b1, "s1.txt", "s1\nedit 0\nedit 1\n");
    b.edit(&b.b1, "s1.txt", "s1\nedit 0\nedit 1\nedit 2\n");
    std::fs::write(b.trunk.root().join("s2.txt"), "local\n").unwrap();
    merge(&b.trunk, "^/branches/b1", Some(&first.to_string()));
    assert_eq!(rows(&b.trunk), [":Modified", "s1.txt:Modified", "s2.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "s1\nedit 0\n");
    assert_eq!(text(&b.trunk, "s2.txt"), "local\n");
    assert_eq!(mergeinfo(&b.trunk), format!("/branches/b1:{first}"));
}

/// `testSelectRevisionsWithQuickSelect`: b2 copied from b1 after three b1 revisions; the one
/// revision made on b2 merged into trunk.
#[test]
fn merging_the_revision_of_a_branch_of_a_branch() {
    let Some(b) = Branches::new() else { return };
    for i in 0..3 {
        b.edit(&b.b1, "s1.txt", &format!("s1\nedit {i}\n"));
    }
    b.copy("branches/b1", "branches/b2");
    b.b1.switch(&format!("{}/branches/b2", b.repo.url), None, &CancellationToken::new()).unwrap();
    let on_b2 = b.edit(&b.b1, "s2.txt", "completely changed\n");
    merge(&b.trunk, "^/branches/b2", Some(&on_b2.to_string()));
    assert_eq!(rows(&b.trunk), [":Modified", "s2.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "s1\n", "b1's revisions are not merged");
    assert_eq!(mergeinfo(&b.trunk), format!("/branches/b2:{on_b2}"));
}

/// `testSelectRevisions`: two of ten branch revisions.
#[test]
fn merging_two_chosen_revisions_of_ten() {
    let Some(b) = Branches::new() else { return };
    let mut revs = Vec::new();
    let mut body = String::from("s1\n");
    for i in 0..10 {
        body.push_str(&format!("edit {i}\n"));
        revs.push(b.edit(&b.b1, "s1.txt", &body));
    }
    merge(&b.trunk, "^/branches/b1", Some(&format!("{},{}", revs[0], revs[1])));
    assert_eq!(rows(&b.trunk), [":Modified", "s1.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "s1\nedit 0\nedit 1\n");
    assert_eq!(mergeinfo(&b.trunk), format!("/branches/b1:{}-{}", revs[0], revs[1]));
}

/// `testSimpleMergeFromTrunkToB1`: a trunk revision merged into a working copy switched to b1.
#[test]
fn merging_trunk_into_a_branch() {
    let Some(b) = Branches::new() else { return };
    let rev = b.edit(&b.trunk, "s1.txt", "903403240328\n");
    b.trunk.switch(&format!("{}/branches/b1", b.repo.url), None, &CancellationToken::new()).unwrap();
    merge(&b.trunk, "^/trunk", None);
    assert_eq!(rows(&b.trunk), [":Modified", "s1.txt:Modified"]);
    assert_eq!(text(&b.trunk, "s1.txt"), "903403240328\n");
    assert!(mergeinfo(&b.trunk).starts_with("/trunk:"), "{}", mergeinfo(&b.trunk));
    assert!(mergeinfo(&b.trunk).ends_with(&rev.to_string()), "{}", mergeinfo(&b.trunk));
}

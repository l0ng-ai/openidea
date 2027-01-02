//! Integration tests for Subversion merge options, eligible revisions, and reverse merge.
use crate::common;

use ide_core::CancellationToken;
use ide_svn::{Depth, MergeOptions, WorkingCopy};
use std::process::Command;

#[test]
fn lists_eligible_revisions_merges_with_options_and_reverts_revision() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let branch_url = format!("{}/branches/feat", r.url);
    let cancel = CancellationToken::new();

    // Seed trunk r2, then copy trunk -> branches/feat at r3.
    let trunk_seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, trunk_seed.to_str().unwrap()]);
    std::fs::write(trunk_seed.join("app.txt"), "v1\n").unwrap();
    r.svn(&trunk_seed, &["add", "app.txt"]);
    r.svn(&trunk_seed, &["commit", "-q", "-m", "initial app"]);
    r.svn(&r.base, &["copy", "-q", "-m", "branch feat", &trunk_url, &branch_url]);

    // Commit two revisions on branch (r4, r5).
    let branch_wc_dir = r.base.join("branch-wc");
    r.svn(&r.base, &["checkout", "-q", &branch_url, branch_wc_dir.to_str().unwrap()]);
    std::fs::write(branch_wc_dir.join("feat1.txt"), "one\n").unwrap();
    r.svn(&branch_wc_dir, &["add", "feat1.txt"]);
    r.svn(&branch_wc_dir, &["commit", "-q", "-m", "add feat1"]);
    std::fs::write(branch_wc_dir.join("feat2.txt"), "two\n").unwrap();
    r.svn(&branch_wc_dir, &["add", "feat2.txt"]);
    r.svn(&branch_wc_dir, &["commit", "-q", "-m", "add feat2"]);

    // Open trunk working copy as WorkingCopy.
    let wc_dir = r.base.join("trunk-wc");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&wc_dir, common::ctx()).unwrap().expect("svn wc");

    // Pagination of eligible revisions (limit = 1 then before_revision).
    let page1 = wc.eligible_revisions(&branch_url, 1, None, &cancel).unwrap();
    assert!(page1.has_more);
    assert_eq!(page1.total, 2);
    assert_eq!(page1.items.len(), 1);
    assert_eq!(page1.items[0].message, "add feat2");
    let page2 = wc.eligible_revisions(&branch_url, 1, Some(page1.items[0].revision), &cancel).unwrap();
    assert!(!page2.has_more);
    assert_eq!(page2.items.len(), 1);
    assert_eq!(page2.items[0].message, "add feat1");

    let r_first = page2.items[0].revision;
    let r_second = page1.items[0].revision;

    // Dry run merge does not modify working tree.
    let dry = wc
        .merge_with_options(
            &MergeOptions {
                source_url: branch_url.clone(),
                revisions: Some(r_first.to_string()),
                dry_run: true,
                ..MergeOptions::default()
            },
            &cancel,
            &|_| {},
        )
        .unwrap();
    assert_eq!(dry.added, 1);
    assert!(!wc_dir.join("feat1.txt").exists());

    // Actual cherry-pick merge of r_first leaves r_second still eligible.
    let merged = wc
        .merge_with_options(
            &MergeOptions {
                source_url: branch_url.clone(),
                revisions: Some(r_first.to_string()),
                ignore_whitespace: Some("all".into()),
                ..MergeOptions::default()
            },
            &cancel,
            &|_| {},
        )
        .unwrap();
    assert_eq!(merged.added, 1);
    assert!(wc_dir.join("feat1.txt").exists());
    assert!(!wc_dir.join("feat2.txt").exists());

    // Commit r_first merge on trunk, then update & reverse-merge the commit.
    r.svn(&wc_dir, &["commit", "-q", "-m", "merge feat1"]);
    r.svn(&wc_dir, &["update", "-q"]);
    let rev_after = Command::new("svnversion").arg(&wc_dir).output().unwrap();
    let head_rev: u64 = String::from_utf8_lossy(&rev_after.stdout).trim().parse().unwrap();

    let reversed = wc.revert_revision(head_rev, &cancel, &|_| {}).unwrap();
    assert_eq!(reversed.deleted, 1);
    assert!(!wc_dir.join("feat1.txt").exists());
    let _ = r_second;
}

#[test]
fn preserves_subtree_line_url_native_colon_range_and_depth_option() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let branch_url = format!("{}/branches/feat", r.url);
    let cancel = CancellationToken::new();

    // Seed trunk/module/base.txt + sub/nested.txt, then copy trunk -> branches/feat.
    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::create_dir_all(seed.join("module/sub")).unwrap();
    std::fs::write(seed.join("module/base.txt"), "base\n").unwrap();
    std::fs::write(seed.join("module/sub/nested.txt"), "nested\n").unwrap();
    r.svn(&seed, &["add", "module"]);
    r.svn(&seed, &["commit", "-q", "-m", "seed module"]);
    r.svn(&r.base, &["copy", "-q", "-m", "branch feat", &trunk_url, &branch_url]);

    // Make three distinct commits on branches/feat/module: rA, rB, rC.
    let branch_module_url = format!("{branch_url}/module");
    let branch_wc = r.base.join("branch-module");
    r.svn(&r.base, &["checkout", "-q", &branch_module_url, branch_wc.to_str().unwrap()]);

    std::fs::write(branch_wc.join("ra.txt"), "ra\n").unwrap();
    r.svn(&branch_wc, &["add", "ra.txt"]);
    r.svn(&branch_wc, &["commit", "-q", "-m", "commit A"]);

    std::fs::write(branch_wc.join("rb.txt"), "rb\n").unwrap();
    r.svn(&branch_wc, &["add", "rb.txt"]);
    r.svn(&branch_wc, &["commit", "-q", "-m", "commit B"]);

    std::fs::write(branch_wc.join("rc.txt"), "rc\n").unwrap();
    std::fs::write(branch_wc.join("sub/nested.txt"), "nested-updated\n").unwrap();
    r.svn(&branch_wc, &["add", "rc.txt"]);
    r.svn(&branch_wc, &["commit", "-q", "-m", "commit C"]);

    // Checkout subtree trunk/module and resolve branch URL via WorkingCopy::line_url.
    let sub_wc_dir = r.base.join("trunk-module");
    r.svn(&r.base, &["checkout", "-q", &format!("{trunk_url}/module"), sub_wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&sub_wc_dir, common::ctx()).unwrap().expect("subtree wc");

    let resolved = wc.line_url("branches/feat").unwrap();
    assert_eq!(resolved, branch_module_url);

    let page = wc.eligible_revisions(&resolved, 10, None, &cancel).unwrap();
    let revs: Vec<u64> = page.items.iter().map(|i| i.revision).collect();
    assert_eq!(revs.len(), 3);
    let r_c = revs[0];
    let r_b = revs[1];
    let r_a = revs[2];
    assert!(r_a < r_b && r_b < r_c);

    // Native colon range r_a:r_c with Depth::Files applies r_b and r_c top-level files, NOT r_a and NOT nested sub/ edit.
    wc.merge_with_options(
        &MergeOptions {
            source_url: resolved,
            revisions: Some(format!("{r_a}:{r_c}")),
            depth: Some(Depth::Files),
            ..MergeOptions::default()
        },
        &cancel,
        &|_| {},
    )
    .unwrap();
    assert!(!sub_wc_dir.join("ra.txt").exists(), "start revision r_a in -r r_a:r_c must NOT be included");
    assert!(sub_wc_dir.join("rb.txt").exists(), "r_b must be merged");
    assert!(sub_wc_dir.join("rc.txt").exists(), "r_c top-level file must be merged");
    assert_eq!(
        std::fs::read_to_string(sub_wc_dir.join("sub/nested.txt")).unwrap(),
        "nested\n",
        "Depth::Files should leave nested directory untouched"
    );
}

#[test]
fn source_revisions_give_their_files_and_the_place_in_the_working_copy() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let branch_url = format!("{}/branches/feat", r.url);
    let cancel = CancellationToken::new();

    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::create_dir_all(seed.join("src")).unwrap();
    std::fs::write(seed.join("src/app.txt"), "v1\n").unwrap();
    std::fs::write(seed.join("top.txt"), "top\n").unwrap();
    r.svn(&seed, &["add", "src", "top.txt"]);
    r.svn(&seed, &["commit", "-q", "-m", "initial"]);
    r.svn(&r.base, &["copy", "-q", "-m", "branch feat", &trunk_url, &branch_url]);

    // r4 adds src/new.txt, r5 edits top.txt, r6 edits src/app.txt on the branch.
    let branch = r.base.join("branch-wc");
    r.svn(&r.base, &["checkout", "-q", &branch_url, branch.to_str().unwrap()]);
    std::fs::write(branch.join("src/new.txt"), "new\n").unwrap();
    r.svn(&branch, &["add", "src/new.txt"]);
    r.svn(&branch, &["commit", "-q", "-m", "add new"]);
    std::fs::write(branch.join("top.txt"), "top2\n").unwrap();
    r.svn(&branch, &["commit", "-q", "-m", "edit top"]);
    std::fs::write(branch.join("src/app.txt"), "v2\n").unwrap();
    r.svn(&branch, &["commit", "-q", "-m", "edit app"]);

    // Merging into the whole of trunk: every changed file has its place in the working copy.
    let wc_dir = r.base.join("trunk-wc");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&wc_dir, common::ctx()).unwrap().expect("svn wc");
    // Only the asked revisions, newest first: r5 lies between them and was not asked for.
    let found = wc.source_revisions(&branch_url, &[4, 6], &cancel).unwrap();
    assert_eq!(found.iter().map(|f| f.revision).collect::<Vec<_>>(), vec![6, 4]);
    assert_eq!(found[1].message, "add new");
    let added = found[1].paths.iter().find(|p| p.path.ends_with("src/new.txt")).expect("added file");
    assert_eq!((added.action.as_str(), added.local.as_deref()), ("A", Some(wc_dir.join("src/new.txt").as_path())));
    assert!(wc.source_revisions(&branch_url, &[], &cancel).unwrap().is_empty());

    // Merging into a working copy of trunk/src only, from branches/feat/src: files keep their place below it.
    let sub_dir = r.base.join("trunk-src-wc");
    r.svn(&r.base, &["checkout", "-q", &format!("{trunk_url}/src"), sub_dir.to_str().unwrap()]);
    let sub = WorkingCopy::discover(&sub_dir, common::ctx()).unwrap().expect("svn wc");
    let found = sub.source_revisions(&format!("{branch_url}/src"), &[4, 5], &cancel).unwrap();
    assert_eq!(found.iter().map(|f| f.revision).collect::<Vec<_>>(), vec![4]);
    assert_eq!(found[0].paths[0].local.as_deref(), Some(sub_dir.join("new.txt").as_path()));
    // r5 touched only top.txt, which is outside branches/feat/src: that source has no such revision.
    assert!(sub.source_revisions(&format!("{branch_url}/src"), &[5], &cancel).unwrap().is_empty());
}

#[test]
fn source_revisions_read_a_sparse_pick_and_a_pick_larger_than_one_svn_call() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let cancel = CancellationToken::new();

    // r2 adds two files; r3..r16 edit f0.txt (even) and f1.txt (odd) in turn.
    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::write(seed.join("f0.txt"), "0\n").unwrap();
    std::fs::write(seed.join("f1.txt"), "1\n").unwrap();
    r.svn(&seed, &["add", "f0.txt", "f1.txt"]);
    r.svn(&seed, &["commit", "-q", "-m", "initial"]);
    for n in 3..=16u32 {
        std::fs::write(seed.join(format!("f{}.txt", n % 2)), format!("edit {n}\n")).unwrap();
        r.svn(&seed, &["commit", "-q", "-m", &format!("edit {n}")]);
    }
    let wc_dir = r.base.join("wc");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&wc_dir, common::ctx()).unwrap().expect("svn wc");

    // r3, r9 and r16 only, far apart: each with its own file, nothing from between them.
    let found = wc.source_revisions(&trunk_url, &[16, 3, 9], &cancel).unwrap();
    assert_eq!(found.iter().map(|f| f.revision).collect::<Vec<_>>(), vec![16, 9, 3]);
    for revision in &found {
        let file = format!("f{}.txt", revision.revision % 2);
        assert_eq!(revision.message, format!("edit {}", revision.revision));
        assert_eq!(revision.paths.len(), 1);
        assert_eq!(revision.paths[0].local.as_deref(), Some(wc_dir.join(&file).as_path()));
    }

    // 14 revisions at 4 to a call take four svn calls: none is lost or doubled, newest first. A
    // revision asked for twice is read once.
    let mut all: Vec<u64> = (3..=16).collect();
    all.push(9);
    let found = wc.source_revisions_per_call(&trunk_url, &all, 4, &cancel).unwrap();
    assert_eq!(found.iter().map(|f| f.revision).collect::<Vec<_>>(), (3..=16).rev().collect::<Vec<u64>>());
}

#[test]
fn a_revision_merged_into_a_part_of_the_folder_is_still_eligible() {
    let Some(r) = common::repo() else { return };
    let trunk_url = format!("{}/trunk", r.url);
    let branch_url = format!("{}/branches/feat", r.url);
    let cancel = CancellationToken::new();

    let seed = r.base.join("seed");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, seed.to_str().unwrap()]);
    std::fs::create_dir_all(seed.join("sub")).unwrap();
    std::fs::write(seed.join("top.txt"), "top\n").unwrap();
    std::fs::write(seed.join("sub/nested.txt"), "nested\n").unwrap();
    r.svn(&seed, &["add", "-q", "top.txt", "sub"]);
    r.svn(&seed, &["commit", "-q", "-m", "seed"]);
    r.svn(&r.base, &["copy", "-q", "-m", "branch feat", &trunk_url, &branch_url]);

    // One revision of the branch changes a file of the folder itself and one below it.
    let branch = r.base.join("branch-wc");
    r.svn(&r.base, &["checkout", "-q", &branch_url, branch.to_str().unwrap()]);
    std::fs::write(branch.join("top.txt"), "top feat\n").unwrap();
    std::fs::write(branch.join("sub/nested.txt"), "nested feat\n").unwrap();
    r.svn(&branch, &["commit", "-q", "-m", "change both"]);

    let wc_dir = r.base.join("trunk-wc");
    r.svn(&r.base, &["checkout", "-q", &trunk_url, wc_dir.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&wc_dir, common::ctx()).unwrap().expect("svn wc");
    let eligible = || wc.eligible_revisions(&branch_url, 10, None, &cancel).unwrap();
    let before = eligible();
    assert_eq!(before.items.len(), 1);

    // Merged and committed from a checkout of depth "files": what is in `sub` is not merged yet.
    let sparse_dir = r.base.join("trunk-files");
    r.svn(&r.base, &["checkout", "-q", "--depth", "files", &trunk_url, sparse_dir.to_str().unwrap()]);
    let sparse = WorkingCopy::discover(&sparse_dir, common::ctx()).unwrap().expect("svn wc");
    let all = MergeOptions { source_url: branch_url.clone(), ..MergeOptions::default() };
    sparse.merge_with_options(&all, &cancel, &|_| {}).unwrap();
    r.svn(&sparse_dir, &["commit", "-q", "-m", "merge the folder's own files"]);
    r.svn(&wc_dir, &["update", "-q"]);
    assert_eq!(std::fs::read_to_string(wc_dir.join("top.txt")).unwrap(), "top feat\n");
    assert_eq!(std::fs::read_to_string(wc_dir.join("sub/nested.txt")).unwrap(), "nested\n");
    assert_eq!(eligible(), before);

    // Picking it merges the rest, and nothing is left.
    let pick = MergeOptions {
        source_url: branch_url.clone(),
        revisions: Some(before.items[0].revision.to_string()),
        ..MergeOptions::default()
    };
    wc.merge_with_options(&pick, &cancel, &|_| {}).unwrap();
    assert_eq!(std::fs::read_to_string(wc_dir.join("sub/nested.txt")).unwrap(), "nested feat\n");
    r.svn(&wc_dir, &["commit", "-q", "-m", "merge the rest"]);
    r.svn(&wc_dir, &["update", "-q"]);
    assert_eq!(eligible().total, 0);
}

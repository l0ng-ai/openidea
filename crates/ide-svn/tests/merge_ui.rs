//! Integration tests for Subversion merge options, eligible revisions, and reverse merge.
mod common;

use ide_core::CancellationToken;
use ide_svn::{MergeOptions, WorkingCopy};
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

    let eligible = wc.eligible_revisions(&branch_url, &cancel).unwrap();
    let revs: Vec<u64> = eligible.iter().map(|e| e.revision).collect();
    assert_eq!(revs, vec![5, 4]);
    assert_eq!(eligible[0].message, "add feat2");
    assert_eq!(eligible[1].message, "add feat1");

    // Dry run merge does not modify working tree.
    let dry = wc
        .merge_with_options(
            &MergeOptions {
                source_url: branch_url.clone(),
                revisions: Some("4".into()),
                dry_run: true,
                ..MergeOptions::default()
            },
            &cancel,
            &|_| {},
        )
        .unwrap();
    assert_eq!(dry.added, 1);
    assert!(!wc_dir.join("feat1.txt").exists());

    // Actual cherry-pick merge of r4 leaves r5 still eligible.
    let merged = wc
        .merge_with_options(
            &MergeOptions {
                source_url: branch_url.clone(),
                revisions: Some("4".into()),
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

    // Commit r4 merge on trunk, then update & reverse-merge the commit.
    r.svn(&wc_dir, &["commit", "-q", "-m", "merge r4"]);
    r.svn(&wc_dir, &["update", "-q"]);
    let rev_after = Command::new("svnversion").arg(&wc_dir).output().unwrap();
    let head_rev: u64 = String::from_utf8_lossy(&rev_after.stdout).trim().parse().unwrap();

    let reversed = wc.revert_revision(head_rev, &cancel, &|_| {}).unwrap();
    assert_eq!(reversed.deleted, 1);
    assert!(!wc_dir.join("feat1.txt").exists());
}

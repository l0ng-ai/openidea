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

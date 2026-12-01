//! Incoming remote status, working copy metadata, branch layout, branch comparison, and custom switch tests.
mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::Depth;
use ide_vcs::Backend;

#[test]
fn incoming_wc_info_branch_layout_compare_and_switch() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();

    let wc1 = repo.checkout("wc1");
    let a = write(&wc1, "a.txt", "one\n");
    let b = write(&wc1, "b.txt", "two\n");
    wc1.files_added(&[a, b]).unwrap();
    commit(&wc1, &[], "initial files");

    // 1. A second WC commits changes while wc1 stays behind -> wc1 sees incoming changes.
    let wc2 = repo.checkout("wc2");
    write(&wc2, "a.txt", "one-remote\n");
    let added = write(&wc2, "c.txt", "three\n");
    wc2.files_added(&[added]).unwrap();
    commit(&wc2, &[], "remote update from wc2");

    // Also modify `a.txt` locally in wc1 so has_local_change is true for a.txt.
    write(&wc1, "a.txt", "one-local\n");

    let incoming = wc1.incoming(&cancel).unwrap();
    let rels: Vec<_> = incoming.iter().map(|i| (i.rel_path.as_str(), i.item.as_str(), i.has_local_change)).collect();
    assert_eq!(rels, vec![("a.txt", "modified", true), ("c.txt", "added", false)]);

    // Revert local edit so switch works cleanly later.
    wc1.discard(&[wc1.root().join("a.txt")]).unwrap();

    // 2. Working copy info reflects root, url, repository root, uuid, revision, depth, and format.
    let info = wc1.working_copy_info().unwrap();
    assert_eq!(info.url, format!("{}/trunk", repo.url));
    assert_eq!(info.repository_root, repo.url);
    assert!(!info.uuid.is_empty());
    assert_eq!(info.depth, "infinity");
    assert!(info.format.is_some());
    assert!(!info.is_switched);

    // 3. Create branch and discover it via branch_layout (both auto-detected and explicit config).
    let rev_feat = wc1.create_line("branches/feat", "create feat branch", &cancel).unwrap();
    assert!(rev_feat > 0);
    let auto_layout = wc1.branch_layout(None, &cancel).unwrap();
    assert_eq!(auto_layout.trunk_url.as_deref(), Some(format!("{}/trunk", repo.url).as_str()));
    assert!(auto_layout.branches.iter().any(|b| b.name == "feat" && b.kind == "branch"));

    // Custom layout location (`custom-branches`).
    repo.svn(
        &repo.base,
        &["mkdir", "-q", "--parents", "-m", "custom dir", &format!("{}/custom-branches/exp", repo.url)],
    );
    let custom_locs = vec![format!("{}/custom-branches", repo.url)];
    let custom_layout = wc1.branch_layout(Some((&format!("{}/trunk", repo.url), &custom_locs)), &cancel).unwrap();
    assert_eq!(custom_layout.branches.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), vec!["exp"]);

    // 4. Switch wc1 to branches/feat with options, modify & commit, then compare back with trunk.
    let feat_url = format!("{}/branches/feat", repo.url);
    let reached = wc1.switch_with_options(&feat_url, None, Some(Depth::Infinity), true, &cancel).unwrap();
    assert!(reached.is_some());
    assert_eq!(wc1.working_copy_info().unwrap().url, feat_url);

    let d = write(&wc1, "branch-only.txt", "feat\n");
    wc1.files_added(&[d]).unwrap();
    commit(&wc1, &[], "add branch-only file");

    let diff = wc1.compare_with_url(&format!("{}/trunk", repo.url), &cancel).unwrap();
    assert!(diff.iter().any(|e| e.path == "branch-only.txt"));
}

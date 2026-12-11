//! Incoming remote status, working copy metadata, branch layout, branch comparison, and custom switch tests.

use crate::common::*;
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
    for item in &incoming {
        assert!(item.revision.is_some(), "expected revision for incoming item {item:?}");
        assert!(!item.author.is_empty(), "expected author for incoming item {item:?}");
        assert!(item.time_ms > 0.0, "expected timestamp for incoming item {item:?}");
    }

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

    // 4. Compare with equal branch reports local-only edits (both WC root and selected file).
    let feat_url = format!("{}/branches/feat", repo.url);
    // Sync wc1 to latest trunk first so trunk and branches/feat match (modulo a.txt / c.txt from step 1).
    wc1.update(&[], None, &cancel).unwrap();
    let feat_wc = repo.checkout("feat_wc");
    feat_wc.switch_with_options(&feat_url, None, Some(Depth::Infinity), true, &cancel).unwrap();
    write(&feat_wc, "notes.txt", "same\n");
    feat_wc.files_added(&[feat_wc.root().join("notes.txt")]).unwrap();
    commit(&feat_wc, &[], "add notes on feat");

    // Create a clean identical copy of branches/feat in branches/feat-copy, modify local notes.txt, and compare.
    let feat_copy_url = format!("{}/branches/feat-copy", repo.url);
    repo.svn(&repo.base, &["copy", "-q", "-m", "copy feat", &feat_url, &feat_copy_url]);
    write(&feat_wc, "notes.txt", "locally edited\n");
    let whole_local_diff = feat_wc.compare_with_url(&feat_copy_url, None, &cancel).unwrap();
    assert!(
        whole_local_diff.iter().any(|e| e.path == "notes.txt" && e.item == "modified"),
        "expected local notes.txt modification in whole WC compare: {whole_local_diff:?}"
    );
    let file_local_diff =
        feat_wc.compare_with_url(&feat_copy_url, Some(&feat_wc.root().join("notes.txt")), &cancel).unwrap();
    assert!(
        file_local_diff.iter().any(|e| e.path == "notes.txt" && e.item == "modified"),
        "expected local notes.txt modification in selected file compare: {file_local_diff:?}"
    );

    // 5. Switch wc1 to branches/feat with options, modify & commit, then compare back with trunk.
    let reached = wc1.switch_with_options(&feat_url, None, Some(Depth::Infinity), true, &cancel).unwrap();
    assert!(reached.is_some());
    assert_eq!(wc1.working_copy_info().unwrap().url, feat_url);

    let d = write(&wc1, "branch-only.txt", "feat\n");
    wc1.files_added(&[d]).unwrap();
    commit(&wc1, &[], "add branch-only file");

    let diff = wc1.compare_with_url(&format!("{}/trunk", repo.url), None, &cancel).unwrap();
    assert!(diff.iter().any(|e| e.path == "branch-only.txt"));
}

#[test]
fn per_root_branch_config_and_switched_descendants() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();

    // Two modules under the SAME repository root with distinct custom branch containers.
    repo.svn(
        &repo.base,
        &[
            "mkdir",
            "-q",
            "--parents",
            "-m",
            "monorepo modules",
            &format!("{}/mod-a/mainline", repo.url),
            &format!("{}/mod-a/feature-lines/alpha", repo.url),
            &format!("{}/mod-b/mainline", repo.url),
            &format!("{}/mod-b/release-lines/beta", repo.url),
        ],
    );
    let mod_a_trunk = format!("{}/mod-a/mainline", repo.url);
    let mod_a_locs = vec![format!("{}/mod-a/feature-lines", repo.url)];
    let mod_b_trunk = format!("{}/mod-b/mainline", repo.url);
    let mod_b_locs = vec![format!("{}/mod-b/release-lines", repo.url)];

    let mut branch_configurations = std::collections::BTreeMap::new();
    let dir_a = repo.base.join("wc-mod-a");
    let dir_b = repo.base.join("wc-mod-b");
    branch_configurations.insert(
        dir_a.to_string_lossy().into_owned(),
        ide_svn::BranchConfig { trunk_url: mod_a_trunk.clone(), branch_locations: mod_a_locs },
    );
    branch_configurations.insert(
        dir_b.to_string_lossy().into_owned(),
        ide_svn::BranchConfig { trunk_url: mod_b_trunk.clone(), branch_locations: mod_b_locs },
    );

    let shared_ctx = std::sync::Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
        config_dir: Some(repo.base.join("svn-config")),
        branch_configurations,
        ..ide_svn::Settings::default()
    }));

    let wc_a = ide_svn::WorkingCopy::checkout(&mod_a_trunk, None, &dir_a, Depth::Infinity, shared_ctx.clone(), &cancel)
        .unwrap();
    let wc_b = ide_svn::WorkingCopy::checkout(&mod_b_trunk, None, &dir_b, Depth::Infinity, shared_ctx.clone(), &cancel)
        .unwrap();

    // Branches popup (`Backend::branches`), `line_url`, and `branch_layout` resolve per-root independently.
    let branches_a: Vec<_> = wc_a.branches().unwrap().into_iter().map(|b| (b.name, b.current)).collect();
    let branches_b: Vec<_> = wc_b.branches().unwrap().into_iter().map(|b| (b.name, b.current)).collect();
    assert_eq!(branches_a, vec![("trunk".into(), true), ("feature-lines/alpha".into(), false)]);
    assert_eq!(branches_b, vec![("trunk".into(), true), ("release-lines/beta".into(), false)]);
    assert_eq!(wc_a.line_url("feature-lines/alpha").unwrap(), format!("{}/mod-a/feature-lines/alpha", repo.url));
    assert_eq!(wc_b.line_url("release-lines/beta").unwrap(), format!("{}/mod-b/release-lines/beta", repo.url));
    assert_eq!(
        wc_a.branch_layout(None, &cancel).unwrap().branches.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(),
        vec!["alpha"]
    );
    assert_eq!(
        wc_b.branch_layout(None, &cancel).unwrap().branches.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(),
        vec!["beta"]
    );

    // Switched descendant sharing parent's `.svn` appears in working_copy_infos().
    repo.svn(&repo.base, &["mkdir", "-q", "-m", "sub dir", &format!("{mod_a_trunk}/sub")]);
    wc_a.update(&[], None, &cancel).unwrap();
    let sub_dir = wc_a.root().join("sub");
    let alpha_url = format!("{}/mod-a/feature-lines/alpha", repo.url);
    wc_a.switch_path_with_options(Some(&sub_dir), &alpha_url, None, None, true, &cancel).unwrap();

    let infos = wc_a.working_copy_infos(&cancel).unwrap();
    assert_eq!(infos.len(), 2, "expected root and switched descendant: {infos:?}");
    assert_eq!(infos[0].url, mod_a_trunk);
    assert!(!infos[0].is_switched);
    assert_eq!(infos[1].root, sub_dir.display().to_string());
    assert_eq!(infos[1].url, alpha_url);
    assert!(infos[1].is_switched);
}

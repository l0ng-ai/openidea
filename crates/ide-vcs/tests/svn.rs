use ide_core::error::ErrorKind;
use ide_core::workflow_settings::SvnBranchConfig;
use ide_core::{CancellationToken, IdeResult};
use ide_vcs::{
    Backend, ChangeKind, CommitOptions, ConflictSide, DiscoverOptions, LogQuery, Repos, SvnCopySource, SvnDepth,
    SvnRepo, TextEncoding, VcsKind, detected_svn_executable, svn_cat_url, svn_checkout, svn_export, svn_list_url,
    svn_remote_copy, svn_remote_delete, svn_remote_log, svn_remote_mkdir,
};
use std::path::{Path, PathBuf};
use std::process::Command;

fn has_svn_tools() -> bool {
    detected_svn_executable().is_some()
        && Command::new("svnadmin").arg("--version").arg("--quiet").output().is_ok_and(|o| o.status.success())
}

fn file_url(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    if s.starts_with('/') { format!("file://{s}") } else { format!("file:///{s}") }
}

fn setup_repo_with_layout(base: &Path) -> (String, PathBuf) {
    let repo_dir = base.join("repo");
    let out = Command::new("svnadmin").arg("create").arg(&repo_dir).output().expect("svnadmin create");
    assert!(out.status.success(), "svnadmin create failed: {}", String::from_utf8_lossy(&out.stderr));
    let root_url = file_url(&dunce::canonicalize(&repo_dir).unwrap());
    let mk = Command::new(detected_svn_executable().unwrap())
        .args([
            "mkdir",
            "--parents",
            "-m",
            "initial layout",
            &format!("{root_url}/trunk"),
            &format!("{root_url}/branches"),
            &format!("{root_url}/tags"),
        ])
        .output()
        .expect("svn mkdir");
    assert!(mk.status.success(), "svn mkdir failed: {}", String::from_utf8_lossy(&mk.stderr));
    let wc = base.join("wc");
    svn_checkout(
        &format!("{root_url}/trunk"),
        &wc,
        None,
        Some(SvnDepth::Infinity),
        false,
        &CancellationToken::new(),
        &|_| {},
    )
    .expect("svn checkout");
    (root_url, wc)
}

fn empty_commit_options(stage: Vec<PathBuf>) -> CommitOptions {
    CommitOptions { stage: stage.into_iter().map(Into::into).collect(), run_hooks: true, ..Default::default() }
}

fn utf8_enc() -> TextEncoding {
    TextEncoding::from(encoding_rs::UTF_8)
}

#[test]
fn svn_checkout_discover_status_commit_diff_blame_and_log() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (_url, wc) = setup_repo_with_layout(&base);

    // Mixed Git + SVN discovery.
    let sub_git = base.join("mixed/git_sub");
    std::fs::create_dir_all(&sub_git).unwrap();
    let git_init = Command::new("git").current_dir(&sub_git).args(["init", "-q"]).output().unwrap();
    assert!(git_init.status.success());
    let sub_svn = base.join("mixed/svn_sub");
    svn_checkout(
        &format!("{}/trunk", file_url(&dunce::canonicalize(base.join("repo")).unwrap())),
        &sub_svn,
        None,
        None,
        false,
        &CancellationToken::new(),
        &|_| {},
    )?;
    let discovered = Repos::discover_with(&base.join("mixed"), &|_| false, DiscoverOptions { git: true, svn: true })?;
    assert!(discovered.has_git());
    assert!(discovered.has_svn());
    assert_eq!(discovered.git_repos().len(), 1);
    assert_eq!(discovered.svn_repos().len(), 1);

    let repo = SvnRepo::discover(&wc)?.expect("discover svn repo");
    assert_eq!(repo.kind(), VcsKind::Svn);
    let binfo = repo.branch_info()?;
    assert_eq!(binfo.head.as_deref(), Some("trunk"));

    // Create + stage (svn add) + commit r2.
    let file = wc.join("hello.txt");
    std::fs::write(&file, "line1\nline2\n").unwrap();
    let status = repo.status()?;
    assert_eq!(status.len(), 1);
    assert_eq!(status[0].unstaged, Some(ChangeKind::Untracked));
    repo.stage(std::slice::from_ref(&file))?;
    let rev2 = repo.commit("add hello", &empty_commit_options(vec![file.clone()]), &|_| Ok(utf8_enc()))?;
    assert_eq!(rev2, "r2");

    // Edit + diff + hunks + discard, then edit + commit r3.
    std::fs::write(&file, "line1\nline2\ntemp\n").unwrap();
    assert!(!repo.line_hunks(&file, "line1\nline2\ntemp\n", false, utf8_enc())?.is_empty());
    let patch = repo.create_patch(std::slice::from_ref(&file), false)?;
    assert!(patch.contains("+temp"));
    repo.discard(std::slice::from_ref(&file))?;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "line1\nline2\n");

    std::fs::write(&file, "line1\nline2_edited\nline3\n").unwrap();
    let rev3 = repo.commit("update hello", &empty_commit_options(vec![file.clone()]), &|_| Ok(utf8_enc()))?;
    assert_eq!(rev3, "r3");

    // Historical file content at r2 vs r3.
    let at_r2 = repo.file_at(&file, Some("2"), utf8_enc())?;
    assert_eq!(at_r2.as_deref(), Some("line1\nline2\n"));
    let diff = repo.diff_text(&file, false, utf8_enc())?;
    assert!(diff.is_empty());

    // Blame + log + log_details + commit_files + commits_changes + diff_numstat.
    let blame = repo.blame(&file, None, None, utf8_enc())?;
    assert_eq!(blame.len(), 3);
    let commits = repo.log(&LogQuery { limit: 10, ..Default::default() }, &CancellationToken::new())?;
    assert!(commits.iter().any(|c| c.id == "r3" && c.summary == "update hello"));
    let details = repo.log_details("r3")?;
    assert_eq!(details.message, "update hello");
    let cfiles = repo.commit_files("r3")?;
    assert_eq!(cfiles.len(), 1);
    let changes = repo.commits_changes(&["2".into(), "3".into()])?;
    assert!(!changes.is_empty());
    let numstat = repo.diff_numstat("2", "3", &[])?;
    assert_eq!(numstat.len(), 1);
    assert!(numstat[0].added >= 2);
    Ok(())
}

#[test]
fn svn_properties_and_ignore() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (_url, wc) = setup_repo_with_layout(&base);
    let repo = SvnRepo::discover(&wc)?.unwrap();

    let note = wc.join("note.txt");
    std::fs::write(&note, "hello\n").unwrap();
    repo.stage(std::slice::from_ref(&note))?;
    repo.propset(&note, "svn:eol-style", "LF", false)?;
    let props = repo.proplist(&note)?;
    assert!(props.iter().any(|p| p.name == "svn:eol-style" && p.value.trim() == "LF"));
    repo.propdel(&note, "svn:eol-style", false)?;
    assert!(!repo.proplist(&note)?.iter().any(|p| p.name == "svn:eol-style"));

    let ignored = wc.join("build.tmp");
    std::fs::write(&ignored, "tmp").unwrap();
    repo.add_to_ignore(&[ignored])?;
    let ignored_list = repo.ignored_files()?;
    assert!(ignored_list.iter().any(|f| f.rel_path == "build.tmp"));
    Ok(())
}

#[test]
fn svn_branch_switch_incoming_update_merge_and_conflict() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (root_url, wc1) = setup_repo_with_layout(&base);
    let repo1 = SvnRepo::discover(&wc1)?.unwrap();

    let shared = wc1.join("shared.txt");
    std::fs::write(&shared, "alpha\nbeta\ngamma\n").unwrap();
    repo1.stage(std::slice::from_ref(&shared))?;
    repo1.commit("seed shared", &empty_commit_options(vec![shared.clone()]), &|_| Ok(utf8_enc()))?;

    // Branch + list_branches + switch in a second WC.
    let feat_url = format!("{root_url}/branches/feat");
    repo1.branch_or_tag(
        SvnCopySource::Head,
        &feat_url,
        "create feat branch",
        false,
        &CancellationToken::new(),
        &|_| {},
    )?;
    let layout = repo1.list_branches(&CancellationToken::new())?;
    assert_eq!(layout.trunk_url.as_deref(), Some(format!("{root_url}/trunk").as_str()));
    assert!(layout.branches.iter().any(|b| b.name == "feat"));

    let wc2 = base.join("wc2");
    svn_checkout(&format!("{root_url}/trunk"), &wc2, None, None, false, &CancellationToken::new(), &|_| {})?;
    let repo2 = SvnRepo::discover(&wc2)?.unwrap();
    repo2.switch(&feat_url, None, None, false, false, false, None, &CancellationToken::new(), &|_| {})?;
    assert_eq!(repo2.branch_info()?.head.as_deref(), Some("branches/feat"));

    // Commit in wc2 on branch, then verify incoming & update in a trunk wc3, plus merge back to wc1.
    std::fs::write(wc2.join("shared.txt"), "alpha\nbeta from branch\ngamma\n").unwrap();
    repo2.commit("edit on branch", &empty_commit_options(vec![wc2.join("shared.txt")]), &|_| Ok(utf8_enc()))?;

    let wc3 = base.join("wc3");
    svn_checkout(&feat_url, &wc3, Some("3"), None, false, &CancellationToken::new(), &|_| {})?;
    let repo3 = SvnRepo::discover(&wc3)?.unwrap();
    let inc = repo3.incoming(&CancellationToken::new())?;
    assert!(inc.iter().any(|c| c.rel_path == "shared.txt"));
    // Compare working tree vs server REMOTE_HEAD before updating
    let remote_text = repo3.file_at(&wc3.join("shared.txt"), Some("REMOTE_HEAD"), utf8_enc())?.unwrap();
    assert_eq!(remote_text, "alpha\nbeta from branch\ngamma\n");
    let upd = repo3.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;
    assert_eq!(upd.updated, 1);

    // Local conflicting change on trunk wc1 vs feat_url merge -> merge_versions -> accept_conflict_side.
    std::fs::write(&shared, "alpha\nbeta from trunk\ngamma\n").unwrap();
    repo1.commit("edit on trunk", &empty_commit_options(vec![shared.clone()]), &|_| Ok(utf8_enc()))?;
    repo1.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;
    let merge_res = repo1.merge(
        &feat_url,
        None,
        false,
        false,
        false,
        false,
        false,
        None,
        None,
        &CancellationToken::new(),
        &|_| {},
    )?;
    assert!(merge_res.conflicted >= 1);
    let versions = repo1.merge_versions(&shared, utf8_enc())?;
    assert!(versions.base.is_some());
    assert!(versions.ours.is_some());
    assert!(versions.theirs.is_some());
    repo1.accept_conflict_side(std::slice::from_ref(&shared), ConflictSide::Theirs)?;
    assert_eq!(std::fs::read_to_string(&shared).unwrap(), "alpha\nbeta from branch\ngamma\n");
    repo1.cleanup(None, false, false, false, false)?;
    Ok(())
}

#[test]
fn svn_extended_features_and_remote_browser_operations() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (root_url, wc) = setup_repo_with_layout(&base);
    let repo = SvnRepo::discover(&wc)?.unwrap();

    // Seed file + lock check with keep_locks
    let locked_file = wc.join("locked.txt");
    std::fs::write(&locked_file, "v1\n").unwrap();
    repo.stage(std::slice::from_ref(&locked_file))?;
    repo.commit("add locked", &empty_commit_options(vec![locked_file.clone()]), &|_| Ok(utf8_enc()))?;
    repo.lock(std::slice::from_ref(&locked_file), Some("hold"), false)?;
    std::fs::write(&locked_file, "v2\n").unwrap();
    let keep_opts = CommitOptions { keep_locks: true, ..empty_commit_options(vec![locked_file.clone()]) };
    repo.commit("edit keeping lock", &keep_opts, &|_| Ok(utf8_enc()))?;
    let info_locked = repo.info(Some(&locked_file))?;
    assert!(info_locked.lock_owner.is_some());
    assert!(info_locked.depth.is_some() || info_locked.kind.as_deref() == Some("file"));
    let root_info = repo.info(None)?;
    assert!(root_info.wc_format.is_some());
    repo.unlock(std::slice::from_ref(&locked_file), false)?;

    // proplist_diff, recursive propset, add_ignore_pattern
    std::fs::create_dir_all(wc.join("sub")).unwrap();
    let f = wc.join("sub/a.txt");
    std::fs::write(&f, "hello\n").unwrap();
    repo.stage(&[wc.join("sub"), f.clone()])?;
    repo.commit("add sub/a", &empty_commit_options(vec![wc.join("sub"), f.clone()]), &|_| Ok(utf8_enc()))?;
    repo.propset(&wc.join("sub"), "custom:prop", "val", true)?;
    let pdiff = repo.proplist_diff(&f)?;
    assert!(
        pdiff.iter().any(|p| p.name == "custom:prop" && p.value.as_deref() == Some("val") && p.base_value.is_none())
    );
    repo.add_ignore_pattern(&wc, "*.log")?;
    std::fs::write(wc.join("debug.log"), "ignored").unwrap();
    assert!(!repo.status()?.iter().any(|s| s.rel_path == "debug.log"));

    // Custom branch configuration + eligible_revisions + record_only merge + revert_revision
    let feat_url = format!("{root_url}/branches/feat-e");
    repo.branch_or_tag(SvnCopySource::Head, &feat_url, "branch feat-e", false, &CancellationToken::new(), &|_| {})?;
    let wc_b = base.join("wc_b");
    svn_checkout(&feat_url, &wc_b, None, None, false, &CancellationToken::new(), &|_| {})?;
    let repo_b = SvnRepo::discover(&wc_b)?.unwrap();
    std::fs::write(wc_b.join("feat.txt"), "feature line\n").unwrap();
    repo_b.stage(std::slice::from_ref(&wc_b.join("feat.txt")))?;
    let rev_str =
        repo_b.commit("feat commit", &empty_commit_options(vec![wc_b.join("feat.txt")]), &|_| Ok(utf8_enc()))?;

    let cfg = SvnBranchConfig {
        trunk_url: format!("{root_url}/trunk"),
        branch_locations: vec![format!("{root_url}/branches")],
    };
    let layout = repo.list_branches_with_config(Some(&cfg), &CancellationToken::new())?;
    assert!(layout.branches.iter().any(|b| b.name == "feat-e"));

    repo.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;
    let eligible = repo.eligible_revisions(&feat_url, &CancellationToken::new())?;
    assert!(eligible.iter().any(|r| format!("r{}", r.revision) == rev_str));

    repo.merge(
        &feat_url,
        Some(&rev_str),
        false,
        false,
        false,
        false,
        false,
        None,
        None,
        &CancellationToken::new(),
        &|_| {},
    )?;
    assert!(wc.join("feat.txt").exists());
    let committed_merge = repo.commit("merge feat", &empty_commit_options(vec![]), &|_| Ok(utf8_enc()))?;
    repo.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;
    repo.revert_revision(&committed_merge, &CancellationToken::new(), &|_| {})?;
    assert!(!wc.join("feat.txt").exists());

    // Standalone remote operations (no WC)
    let cancel = CancellationToken::new();
    let entries = svn_list_url(&format!("{root_url}/trunk"), None, &cancel)?;
    assert!(entries.iter().any(|e| e.name == "locked.txt"));
    let cat_text = svn_cat_url(&format!("{root_url}/trunk/locked.txt"), None, &cancel)?;
    assert_eq!(cat_text, "v2\n");
    svn_remote_mkdir(&format!("{root_url}/trunk/remote_dir"), "mkdir")?;
    svn_remote_copy(&format!("{root_url}/trunk/remote_dir"), &format!("{root_url}/tags/v1.0"), None, "tag")?;
    let rlog = svn_remote_log(&root_url, None, 10, &cancel)?;
    assert!(!rlog.is_empty());
    let exp_dir = base.join("exported");
    svn_export(&format!("{root_url}/trunk"), &exp_dir, None, SvnDepth::Infinity, false, &cancel, &|_| {})?;
    assert!(exp_dir.join("locked.txt").is_file());
    assert!(!exp_dir.join(".svn").exists());
    svn_remote_delete(&format!("{root_url}/trunk/remote_dir"), "del")?;
    Ok(())
}

#[test]
fn dual_git_and_svn_root_supports_switching_via_mappings() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (_root_url, wc) = setup_repo_with_layout(&base);
    let git_init = Command::new("git").args(["init"]).current_dir(&wc).output().expect("git init");
    assert!(git_init.status.success(), "git init failed: {}", String::from_utf8_lossy(&git_init.stderr));

    let opts = DiscoverOptions::default();
    let available = Repos::available_kinds(&wc, opts);
    assert_eq!(available, vec![VcsKind::Git, VcsKind::Svn]);

    let discovered = Repos::discover_with(&wc, &|_| false, opts)?;
    assert_eq!(discovered.root_kinds(), vec![(wc.clone(), VcsKind::Git)]);

    let switched_to_svn = discovered.mapped_with_kinds(&[], &[], &[(wc.clone(), VcsKind::Svn)], &wc, opts);
    assert_eq!(switched_to_svn.root_kinds(), vec![(wc.clone(), VcsKind::Svn)]);

    let switched_back_to_git = switched_to_svn.mapped_with_kinds(&[], &[], &[(wc.clone(), VcsKind::Git)], &wc, opts);
    assert_eq!(switched_back_to_git.root_kinds(), vec![(wc, VcsKind::Git)]);
    Ok(())
}

#[test]
fn svn_noncontiguous_commits_changes_and_stage_conflict_and_outside_guards() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (root_url, wc) = setup_repo_with_layout(&base);
    let repo = SvnRepo::discover(&wc)?.unwrap();

    // r2: add f2.txt; r3: add f3.txt; r4: add f4.txt
    std::fs::write(wc.join("f2.txt"), "r2\n").unwrap();
    repo.stage(std::slice::from_ref(&wc.join("f2.txt")))?;
    let r2 = repo.commit("r2", &empty_commit_options(vec![wc.join("f2.txt")]), &|_| Ok(utf8_enc()))?;

    std::fs::write(wc.join("f3.txt"), "r3\n").unwrap();
    repo.stage(std::slice::from_ref(&wc.join("f3.txt")))?;
    repo.commit("r3", &empty_commit_options(vec![wc.join("f3.txt")]), &|_| Ok(utf8_enc()))?;

    std::fs::write(wc.join("f4.txt"), "r4\n").unwrap();
    repo.stage(std::slice::from_ref(&wc.join("f4.txt")))?;
    let r4 = repo.commit("r4", &empty_commit_options(vec![wc.join("f4.txt")]), &|_| Ok(utf8_enc()))?;

    let non_contig = repo.commits_changes(&[r2, r4])?;
    let paths: Vec<&str> = non_contig.iter().map(|c| c.path.as_str()).collect();
    assert!(paths.contains(&"f2.txt"));
    assert!(paths.contains(&"f4.txt"));
    assert!(!paths.contains(&"f3.txt"), "intervening r3 must not be included: {paths:?}");

    // Outside-root paths must fail instead of silently skipping.
    let outside = base.join("outside.txt");
    std::fs::write(&outside, "x").unwrap();
    assert!(repo.status_paths(std::slice::from_ref(&outside)).is_err());
    assert!(repo.stage(std::slice::from_ref(&outside)).is_err());
    assert!(repo.discard(std::slice::from_ref(&outside)).is_err());

    // Create a conflict on f2.txt via a branch merge and verify stage() rejects it while mark_resolved() resolves it.
    let feat = format!("{root_url}/branches/conflict-test");
    repo.branch_or_tag(SvnCopySource::Head, &feat, "branch", false, &CancellationToken::new(), &|_| {})?;
    let wc_b = base.join("wc_b");
    svn_checkout(&feat, &wc_b, None, None, false, &CancellationToken::new(), &|_| {})?;
    let repo_b = SvnRepo::discover(&wc_b)?.unwrap();
    std::fs::write(wc_b.join("f2.txt"), "branch edit\n").unwrap();
    repo_b.commit("branch edit", &empty_commit_options(vec![wc_b.join("f2.txt")]), &|_| Ok(utf8_enc()))?;

    std::fs::write(wc.join("f2.txt"), "trunk edit\n").unwrap();
    repo.commit("trunk edit", &empty_commit_options(vec![wc.join("f2.txt")]), &|_| Ok(utf8_enc()))?;
    repo.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;
    let merge =
        repo.merge(&feat, None, false, false, false, false, false, None, None, &CancellationToken::new(), &|_| {})?;
    assert_eq!(merge.conflicted, 1);

    assert!(repo.stage(std::slice::from_ref(&wc.join("f2.txt"))).is_err());
    repo.mark_resolved(std::slice::from_ref(&wc.join("f2.txt")))?;
    assert!(!repo.status()?.iter().any(|s| s.rel_path == "f2.txt" && s.unstaged == Some(ChangeKind::Conflicted)));
    Ok(())
}

#[test]
fn svn_compare_with_url_block_history_relocate_and_cancellation() -> IdeResult<()> {
    if !has_svn_tools() {
        return Ok(());
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let (root_url, wc) = setup_repo_with_layout(&base);
    let repo = SvnRepo::discover(&wc)?.unwrap();

    // Seed file and evolve across multiple commits for block_history.
    let hist_file = wc.join("hist.txt");
    std::fs::write(&hist_file, "header\nalpha\nfooter\n").unwrap();
    repo.stage(std::slice::from_ref(&hist_file))?;
    repo.commit("r2 add hist", &empty_commit_options(vec![hist_file.clone()]), &|_| Ok(utf8_enc()))?;
    std::fs::write(&hist_file, "header\nbeta\nfooter\n").unwrap();
    repo.commit("r3 edit beta", &empty_commit_options(vec![hist_file.clone()]), &|_| Ok(utf8_enc()))?;
    repo.update(None, None, None, false, false, false, &CancellationToken::new(), &|_| {})?;

    let bh = repo.block_history(&hist_file, None, (1, 2), utf8_enc(), &CancellationToken::new())?;
    assert!(!bh.revisions.is_empty());

    // Branch + modify branch so compare_with_url detects directory difference against trunk WC.
    let feat = format!("{root_url}/branches/cmp");
    repo.branch_or_tag(SvnCopySource::Head, &feat, "cmp branch", false, &CancellationToken::new(), &|_| {})?;
    let wc_b = base.join("wc_cmp");
    svn_checkout(&feat, &wc_b, None, None, false, &CancellationToken::new(), &|_| {})?;
    let repo_b = SvnRepo::discover(&wc_b)?.unwrap();
    std::fs::write(wc_b.join("branch_only.txt"), "only on branch\n").unwrap();
    repo_b.stage(std::slice::from_ref(&wc_b.join("branch_only.txt")))?;
    repo_b.commit("branch file", &empty_commit_options(vec![wc_b.join("branch_only.txt")]), &|_| Ok(utf8_enc()))?;

    let diff_dir = repo.compare_with_url(&wc, &feat, &CancellationToken::new())?;
    assert!(diff_dir.iter().any(|c| c.path == "branch_only.txt"));

    // Cancelled token returns ErrorKind::Cancelled cleanly.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(repo.log(&LogQuery::default(), &cancelled).unwrap_err().kind, ErrorKind::Cancelled);
    assert_eq!(svn_list_url(&feat, None, &cancelled).unwrap_err().kind, ErrorKind::Cancelled);

    // Relocate working copy after moving the backing repository directory.
    let moved_repo = base.join("repo_moved");
    std::fs::rename(base.join("repo"), &moved_repo).unwrap();
    let new_trunk_url = format!("{}/trunk", file_url(&moved_repo));
    repo.relocate(&new_trunk_url)?;
    assert_eq!(repo.info(None)?.url, new_trunk_url);
    Ok(())
}

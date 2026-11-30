mod common;

use ide_core::{CancellationToken, RequestId};
use ide_host::{Host, ops, ops::vcs};
use ide_vcs::{CommitOptions, LogQuery, SvnDepth, SvnUpdateOptions, VcsKind, detected_svn_executable, svn_checkout};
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

fn setup_svn_wc(base: &Path) -> PathBuf {
    let repo_dir = base.join("repo");
    let out = Command::new("svnadmin").arg("create").arg(&repo_dir).output().expect("svnadmin create");
    assert!(out.status.success());
    let root_url = file_url(&dunce::canonicalize(&repo_dir).unwrap());
    let mk = Command::new(detected_svn_executable().unwrap())
        .args(["mkdir", "--parents", "-m", "init", &format!("{root_url}/trunk")])
        .output()
        .expect("svn mkdir");
    assert!(mk.status.success());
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
    wc
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_svn_project_lifecycle_and_restricted_mode() {
    if !has_svn_tools() {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let wc = setup_svn_wc(&base);
    let file = wc.join("README.md");
    std::fs::write(&file, "hello svn\n").unwrap();
    let add =
        Command::new(detected_svn_executable().unwrap()).current_dir(&wc).args(["add", "README.md"]).output().unwrap();
    assert!(add.status.success());
    let ci = Command::new(detected_svn_executable().unwrap())
        .current_dir(&wc)
        .args(["commit", "-m", "initial commit"])
        .output()
        .unwrap();
    assert!(ci.status.success());

    let host = Host::new(common::host_config(&base));
    host.trust.decide(&wc, true, false).unwrap();
    let project = host.open_project("main", &wc).unwrap();

    let info = ops::project::info(&project);
    assert!(info.is_svn);
    assert!(!info.is_git);
    assert!(info.has_vcs);

    let roots = vcs::vcs_roots(&host, "main").await.unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].kind, VcsKind::Svn);
    assert!(roots[0].svn_url.is_some());
    assert!(roots[0].svn_revision.is_some());

    let detected = vcs::vcs_detected_root_entries(&host, "main").await.unwrap();
    assert!(detected.iter().any(|r| r.path.0 == wc && r.kind == VcsKind::Svn));

    // Modify file, check status, read BASE via vcs_file_at, commit, check log, props, and update.
    std::fs::write(&file, "hello svn\nline 2\n").unwrap();
    let status = ops::vcs::vcs_status(&host, "main").await.unwrap();
    assert_eq!(status.len(), 1);
    assert_eq!(vcs::vcs_file_at(&host, "main", file.clone(), None).await.unwrap().as_deref(), Some("hello svn\n"));

    let opts = CommitOptions { stage: vec![file.clone().into()], ..Default::default() };
    let rev = vcs::vcs_commit(&host, "main", Some(wc.clone()), "second commit".into(), opts).await.unwrap();
    assert_eq!(rev, "r3");

    let log =
        vcs::vcs_log(&host, "main", Some(wc.clone()), LogQuery { limit: 10, ..Default::default() }).await.unwrap();
    assert!(log.iter().any(|c| c.id == "r3" && c.summary == "second commit"));

    let svn_info = vcs::vcs_svn_info(&host, "main", Some(wc.clone()), None).await.unwrap().unwrap();
    assert!(svn_info.url.ends_with("/trunk"));
    assert!(svn_info.wc_format.is_some());

    vcs::vcs_svn_propset(&host, "main", file.clone(), "svn:eol-style".into(), "LF".into(), false).await.unwrap();
    let props = vcs::vcs_svn_proplist(&host, "main", file.clone()).await.unwrap();
    assert!(props.iter().any(|p| p.name == "svn:eol-style" && p.value.trim() == "LF"));
    let pdiff = vcs::vcs_svn_proplist_diff(&host, "main", file.clone()).await.unwrap();
    assert!(pdiff.iter().any(|p| p.name == "svn:eol-style" && p.value.as_deref() == Some("LF")));
    vcs::vcs_svn_propdel(&host, "main", file.clone(), "svn:eol-style".into(), false).await.unwrap();

    let remote_entries = vcs::vcs_svn_list_url(&host, RequestId(10), svn_info.url.clone(), None).await.unwrap();
    assert!(remote_entries.iter().any(|e| e.name == "README.md"));
    assert!(!vcs::vcs_svn_default_config_dir().is_empty());

    let upd = vcs::vcs_svn_update(
        &host,
        "main",
        Some(wc.clone()),
        RequestId(1),
        SvnUpdateOptions::default(),
        ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    assert_eq!(upd.revision, Some(3));

    // Restricted Mode: untrusted project refuses mutating/config-running SVN commands and never
    // executes a project-configured `vcs.svn.executable`.
    let untrusted_base = base.join("untrusted_host");
    let untrusted_wc = base.join("untrusted_wc");
    svn_checkout(
        &svn_info.url,
        &untrusted_wc,
        None,
        Some(SvnDepth::Infinity),
        false,
        &CancellationToken::new(),
        &|_| {},
    )
    .unwrap();
    let marker = base.join("svn_marker_ran");
    let fake_svn = base.join("fake_svn.sh");
    std::fs::write(&fake_svn, format!("#!/bin/sh\ntouch {}\nexit 99\n", marker.display())).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&fake_svn).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_svn, perms).unwrap();
    }
    std::fs::create_dir_all(untrusted_wc.join(".openidea")).unwrap();
    std::fs::write(
        untrusted_wc.join(".openidea/settings.json"),
        serde_json::json!({ "vcs": { "svn": { "executable": fake_svn.to_string_lossy() } } }).to_string(),
    )
    .unwrap();

    let rhost = Host::new(common::host_config(&untrusted_base));
    rhost.trust.decide(&untrusted_wc, false, false).unwrap();
    assert!(!rhost.open_project("r", &untrusted_wc).unwrap().is_trusted());

    assert!(vcs::vcs_roots(&rhost, "r").await.is_ok());
    assert!(ops::vcs::vcs_status(&rhost, "r").await.is_ok());
    assert!(vcs::vcs_svn_info(&rhost, "r", Some(untrusted_wc.clone()), None).await.is_ok());
    assert!(vcs::vcs_svn_proplist(&rhost, "r", untrusted_wc.join("README.md")).await.is_ok());
    assert!(vcs::vcs_svn_proplist_diff(&rhost, "r", untrusted_wc.join("README.md")).await.is_ok());
    assert!(!marker.exists(), "Restricted Mode must never execute project-configured svn executable");

    assert!(
        vcs::vcs_svn_update(
            &rhost,
            "r",
            Some(untrusted_wc.clone()),
            RequestId(2),
            SvnUpdateOptions::default(),
            ops::Channel::new(|_| {}),
        )
        .await
        .is_err()
    );
    assert!(
        vcs::vcs_svn_propset(&rhost, "r", untrusted_wc.join("README.md"), "svn:keywords".into(), "Id".into(), false)
            .await
            .is_err()
    );
    assert!(vcs::vcs_svn_version(&rhost, "r", String::new()).await.is_err());
    assert!(
        vcs::vcs_svn_remote_mkdir(&rhost, "r", format!("{}/restricted_dir", svn_info.url), "mkdir".into())
            .await
            .is_err()
    );
    assert!(
        vcs::vcs_svn_remote_delete(&rhost, "r", format!("{}/README.md", svn_info.url), "del".into()).await.is_err()
    );
    assert!(
        vcs::vcs_svn_remote_copy(
            &rhost,
            "r",
            svn_info.url.clone(),
            format!("{}/restricted_branch", svn_info.url),
            None,
            "copy".into(),
        )
        .await
        .is_err()
    );
}

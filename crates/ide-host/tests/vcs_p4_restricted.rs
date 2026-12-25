//! Restricted Mode never runs `p4`: a `P4CONFIG` file can name a program as the
//! server (`P4PORT=rsh:…`). The `p4` here is a script that leaves a mark when it
//! runs, so the test needs no Perforce installation. Its own binary, because the
//! `p4` executable is a process-wide setting.
#![cfg(unix)]
use ide_core::NullSink;
use ide_host::{
    Host, HostConfig,
    ops::{fs, vcs},
};
use std::{os::unix::fs::PermissionsExt, path::Path, sync::Arc, time::Duration};

fn host(base: &Path) -> Host {
    Host::new(HostConfig {
        config_dir: base.join("config"),
        data_dir: base.join("data"),
        local_data_dir: base.join("data"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(NullSink)),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: false,
    })
    .with_vcs_provider(vcs::p4::provider())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_mode_never_runs_p4_at_all() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mark = base.join("p4-ran");
    let p4 = base.join("p4");
    std::fs::write(&p4, format!("#!/bin/sh\necho \"$@\" >> '{}'\nexit 1\n", mark.display())).unwrap();
    std::fs::set_permissions(&p4, std::fs::Permissions::from_mode(0o755)).unwrap();
    ide_p4::set_executable(Some(p4));

    let root = base.join("ws");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".p4config"), "P4PORT=rsh:/bin/false\nP4CLIENT=ws\n").unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "a\n").unwrap();

    let host = host(&base);
    host.trust.decide(&root, false, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    project.refresh_repositories();
    // Every way in: the shared commands, the Perforce ones, and making a file writable.
    let _ = vcs::vcs_status(&host, "main").await;
    let _ = vcs::vcs_roots(&host, "main").await;
    let _ = vcs::vcs_backend_changelists(&host, "main", None).await;
    assert!(vcs::p4::p4_changelists(&host, "main", None).await.is_err());
    assert!(vcs::p4::p4_edit(&host, "main", vec![file.clone()], None).await.is_err());
    let _ = fs::fs_set_writable(&host, "main", file.clone(), true).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!mark.exists(), "p4 ran in Restricted Mode: {:?}", std::fs::read_to_string(&mark));

    // The same project trusted does ask `p4`, so the mark above would have shown a run.
    host.set_project_trust(&root, true, false).await.unwrap();
    for _ in 0..500 {
        if mark.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("a trusted project never asked p4 for its workspace");
}

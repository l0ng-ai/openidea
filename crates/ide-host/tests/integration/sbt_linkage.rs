use crate::common;

use ide_host::{Host, HostConfig, ops};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sbt_links_are_validated_persisted_and_unlinked_without_removing_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("workspace");
    for dir in [root.join("a"), root.join("b"), base.join("external")] {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("build.sbt"), "").unwrap();
    }
    let config = base.join("config");
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    assert!(ops::build::sbt_link_projects(&host, "main", vec!["b".into()]).await.is_err());
    host.set_project_trust(&root, true, false).await.unwrap();
    let model = ops::build::sbt_link_projects(&host, "main", vec!["b/build.sbt".into()]).await.unwrap();
    assert_eq!(model.sbt.iter().map(|b| b.dir.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    let saved = || ide_workspace::SettingsStore::load(&config, Some(&root)).effective().languages.sbt.linked_projects;
    assert_eq!(saved(), Some(vec!["a".into(), "b".into()]));
    assert!(ops::build::sbt_link_projects(&host, "main", vec!["missing".into()]).await.is_err());
    assert_eq!(saved(), Some(vec!["a".into(), "b".into()]));
    let outside = base.join("external").to_string_lossy().into_owned();
    let model = ops::build::sbt_link_projects(&host, "main", vec![outside.clone()]).await.unwrap();
    assert_eq!(model.sbt.len(), 3);
    let model = ops::build::sbt_unlink_projects(&host, "main", vec!["a".into(), "b".into(), outside]).await.unwrap();
    assert!(model.sbt.is_empty());
    assert_eq!(saved(), Some(vec![]));
    for dir in [root.join("a"), root.join("b"), base.join("external")] {
        assert!(dir.join("build.sbt").is_file());
    }
    let model = ops::build::sbt_link_projects(&host, "main", vec!["b".into()]).await.unwrap();
    assert_eq!(model.sbt.len(), 1);
    assert_eq!(model.sbt[0].dir, "b");
    host.shutdown().await;
}

/// Two windows of one root each cache the settings when they open. A link saved by one
/// window must survive the next save of the other, which starts from a stale cache: the
/// update reads the files under the per-root link lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_link_saved_by_one_window_survives_another_windows_stale_cache() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("workspace");
    for dir in [root.join("a"), base.join("external"), base.join("external2")] {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("build.sbt"), "").unwrap();
    }
    let config = base.join("config");
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("a", &root).unwrap();
    host.open_project("b", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    // Saved links use forward slashes (see `normalize_linked_projects`), also on Windows.
    let external = base.join("external").to_string_lossy().replace('\\', "/");
    ops::build::sbt_link_projects(&host, "a", vec![external.clone()]).await.unwrap();
    let saved = || ide_workspace::SettingsStore::load(&config, Some(&root)).effective().languages.sbt.linked_projects;
    // "a" is auto-discovered under the root; the link appends the outside build.
    assert_eq!(saved(), Some(vec!["a".into(), external.clone()]));
    // Window "b" still holds the settings it read when it opened, before "a" saved.
    let external2 = base.join("external2").to_string_lossy().replace('\\', "/");
    ops::build::sbt_link_projects(&host, "b", vec![external2.clone()]).await.unwrap();
    assert_eq!(saved(), Some(vec!["a".into(), external, external2]));
    host.shutdown().await;
}

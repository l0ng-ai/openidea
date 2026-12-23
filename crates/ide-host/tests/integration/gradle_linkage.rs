use crate::common;

use ide_host::{Host, HostConfig, ops};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn links_are_validated_persisted_and_unlinked_without_removing_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("workspace");
    for dir in [root.join("a"), root.join("b"), base.join("external")] {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("settings.gradle"), "rootProject.name = 'same-name'").unwrap();
    }
    let config = base.join("config");
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    assert!(ops::build::gradle_link_projects(&host, "main", vec!["b".into()]).await.is_err());
    host.set_project_trust(&root, true, false).await.unwrap();
    let model = ops::build::gradle_link_projects(&host, "main", vec!["b/settings.gradle".into()]).await.unwrap();
    assert_eq!(model.gradle.iter().map(|g| g.dir.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    let saved =
        || ide_workspace::SettingsStore::load(&config, Some(&root)).effective().languages.java.gradle.linked_projects;
    assert_eq!(saved(), Some(vec!["a".into(), "b".into()]));
    assert!(ops::build::gradle_link_projects(&host, "main", vec!["missing".into()]).await.is_err());
    assert_eq!(saved(), Some(vec!["a".into(), "b".into()]));
    let outside = base.join("external").to_string_lossy().into_owned();
    let model = ops::build::gradle_link_projects(&host, "main", vec![outside.clone()]).await.unwrap();
    assert_eq!(model.gradle.len(), 3);
    let model = ops::build::gradle_unlink_projects(&host, "main", vec!["a".into(), "b".into(), outside]).await.unwrap();
    assert!(model.gradle.is_empty());
    assert_eq!(saved(), Some(vec![]));
    for dir in [root.join("a"), root.join("b"), base.join("external")] {
        assert!(dir.join("settings.gradle").is_file());
    }
    let model = ops::build::gradle_link_projects(&host, "main", vec!["b".into()]).await.unwrap();
    assert_eq!(model.gradle.len(), 1);
    assert_eq!(model.gradle[0].dir, "b");
    host.shutdown().await;
}

/// A Gradle wrapper in `dir` that prints `output` and exits with `code`.
fn wrapper(dir: &std::path::Path, output: &str, code: u8) {
    std::fs::write(dir.join("wrapper-output.txt"), output).unwrap();
    #[cfg(windows)]
    std::fs::write(dir.join("gradlew.bat"), format!("@type \"%~dp0wrapper-output.txt\"\r\n@exit /b {code}\r\n"))
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join("gradlew");
        std::fs::write(&script, format!("#!/bin/sh\ncat \"$(dirname \"$0\")/wrapper-output.txt\"\nexit {code}\n"))
            .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sync_reports_each_linked_build_by_the_dir_the_model_gives_it() {
    use ide_build::{BuildSyncEvent, BuildSyncOutcome, BuildTool, SyncProgress};
    use std::sync::{Arc, Mutex};
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("workspace");
    for (dir, name) in [("legacy", "mod-legacy"), ("modern", "mod-modern")] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
        std::fs::write(root.join(dir).join("settings.gradle"), format!("rootProject.name = '{name}'")).unwrap();
    }
    wrapper(&root.join("legacy"), "> Configure project :\nBUILD SUCCESSFUL in 1s\n", 0);
    let failure = "FAILURE: Build failed with an exception.\n\n* What went wrong:\n\
        A problem occurred configuring root project 'mod-modern'.\n\
        > Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.\n\n\
        BUILD FAILED in 1s\n";
    wrapper(&root.join("modern"), failure, 1);
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let linked = ops::build::gradle_link_projects(&host, "main", vec!["legacy".into(), "modern".into()]).await.unwrap();
    let dirs: Vec<String> = linked.gradle.iter().map(|g| g.dir.clone()).collect();
    assert_eq!(dirs, ["legacy", "modern"]);
    let progress: Arc<Mutex<Vec<SyncProgress>>> = Arc::default();
    let sink = progress.clone();
    let channel = ops::Channel::new(move |p| sink.lock().unwrap().push(p));
    let request = ide_core::RequestId(7);
    let model =
        ops::build::build_sync(&host, "main", BuildTool::Gradle, request, false, vec![], None, channel, false, false)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(model.gradle.iter().map(|g| g.dir.clone()).collect::<Vec<_>>(), dirs);
    let progress = std::mem::take(&mut *progress.lock().unwrap());
    // Every line and step of a build's sync names that build.
    assert!(progress.iter().all(|p| p.build.is_some()), "{progress:?}");
    let events = |dir: &str| -> Vec<BuildSyncEvent> {
        progress.iter().filter(|p| p.build.as_deref() == Some(dir)).filter_map(|p| p.event.clone()).collect()
    };
    let legacy = events("legacy");
    assert!(matches!(legacy.first(), Some(BuildSyncEvent::Started { name, .. }) if name == "mod-legacy"), "{legacy:?}");
    assert!(
        matches!(legacy.last(), Some(BuildSyncEvent::Finished { outcome: BuildSyncOutcome::Succeeded, .. })),
        "{legacy:?}"
    );
    let modern = events("modern");
    assert!(matches!(modern.first(), Some(BuildSyncEvent::Started { name, .. }) if name == "mod-modern"), "{modern:?}");
    let Some(BuildSyncEvent::Finished { outcome: BuildSyncOutcome::Failed { failures }, .. }) = modern.last() else {
        panic!("{modern:?}")
    };
    assert_eq!(
        failures.iter().map(|f| f.cause.as_str()).collect::<Vec<_>>(),
        ["Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM."]
    );
    host.shutdown().await;
}

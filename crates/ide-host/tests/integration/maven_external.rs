use crate::common;

use ide_host::{Host, HostConfig, ops};
use ide_workspace::settings::SettingsScope;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_maven_link_persists_reloads_and_unlink_keeps_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("A");
    let sibling = base.join("B");
    std::fs::create_dir_all(root.join("core")).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    let a_pom = "<project><artifactId>a</artifactId><packaging>pom</packaging><modules><module>core</module></modules></project>";
    let b_pom = "<project><artifactId>b</artifactId></project>";
    std::fs::write(root.join("pom.xml"), a_pom).unwrap();
    std::fs::write(root.join("core/pom.xml"), "<project><artifactId>core</artifactId></project>").unwrap();
    std::fs::write(sibling.join("pom.xml"), b_pom).unwrap();
    let config = base.join("config");
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();

    let written =
        serde_json::to_string(&vec!["../B/pom.xml".to_owned(), sibling.join("pom.xml").to_string_lossy().into_owned()])
            .unwrap();
    ops::project::set_settings(&host, "main", SettingsScope::Project, "languages.java.maven.linkedProjects", &written)
        .unwrap();
    let saved =
        || ide_workspace::SettingsStore::load(&config, Some(&root)).effective().languages.java.maven.linked_projects;
    let canonical = ide_core::canonicalize(sibling.join("pom.xml")).unwrap().to_string_lossy().replace('\\', "/");
    assert_eq!(saved(), vec![canonical.clone()]);

    let model = ops::build::build_model(&host, "main").await.unwrap();
    let projects = &model.maven.unwrap().projects;
    assert_eq!(projects.iter().filter(|p| p.artifact_id == "a").count(), 1);
    let b = projects.iter().find(|p| p.artifact_id == "b").unwrap();
    assert!(!b.aggregated);
    assert_eq!(b.pom, canonical);
    assert_eq!(ide_core::canonicalize(root.join(&b.dir)).unwrap(), sibling);
    assert_eq!(host.project("main").unwrap().content_roots(), vec![sibling.clone()]);
    assert_eq!(import_roots(&host, |roots| !roots.is_empty()).await, vec![sibling.clone()]);

    let reloaded = ops::build::build_model(&host, "main").await.unwrap();
    assert_eq!(
        reloaded.maven.unwrap().projects.iter().map(|p| p.pom.clone()).collect::<Vec<_>>(),
        projects.iter().map(|p| p.pom.clone()).collect::<Vec<_>>()
    );
    assert_eq!(saved(), vec![canonical]);

    ops::project::set_settings(&host, "main", SettingsScope::Project, "languages.java.maven.linkedProjects", "[]")
        .unwrap();
    let gone = ops::build::build_model(&host, "main").await.unwrap();
    assert!(gone.maven.unwrap().projects.iter().all(|p| p.artifact_id != "b"));
    assert!(host.project("main").unwrap().content_roots().is_empty());
    assert!(import_roots(&host, |roots| roots.is_empty()).await.is_empty());
    assert_eq!(saved(), Vec::<String>::new());
    assert_eq!(std::fs::read_to_string(root.join("pom.xml")).unwrap(), a_pom);
    assert_eq!(std::fs::read_to_string(sibling.join("pom.xml")).unwrap(), b_pom);
    host.shutdown().await;
}

/// The language server's Maven import roots once `ready` holds: a settings change refreshes them in
/// the background. The deadline is generous because a loaded CI runner can take well over a few
/// seconds to re-import.
async fn import_roots(host: &Host, ready: impl Fn(&[std::path::PathBuf]) -> bool) -> Vec<std::path::PathBuf> {
    for _ in 0..600 {
        let roots = host.project("main").unwrap().lsp.jdtls_import_roots();
        if ready(&roots) {
            return roots;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    host.project("main").unwrap().lsp.jdtls_import_roots()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_repository_placeholder_follows_the_maven_options_of_the_project() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    std::fs::create_dir_all(root.join(".mvn")).unwrap();
    std::fs::write(root.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
    std::fs::write(root.join("own.xml"), "<settings><localRepository>/from-settings</localRepository></settings>")
        .unwrap();
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    let shown =
        || async { ops::build::maven_local_repository(&host, "main", None, Some("own.xml".into())).await.unwrap() };
    let repo = base.join("repo");
    std::fs::write(root.join(".mvn/maven.config"), format!("-Dmaven.repo.local={}\n", repo.display())).unwrap();
    assert_eq!(shown().await, Some(ide_core::ipc_path::to_ipc(&repo)));
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reactor_module_beside_a_trusted_project_is_a_content_root_until_removed() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("aggregator");
    let service = base.join("service-a");
    std::fs::create_dir_all(root.join("core")).unwrap();
    std::fs::create_dir_all(&service).unwrap();
    let reactor = |modules: &str| {
        format!(
            "<project><artifactId>aggregator</artifactId><packaging>pom</packaging><modules>{modules}</modules></project>"
        )
    };
    std::fs::write(root.join("pom.xml"), reactor("<module>core</module><module>../service-a</module>")).unwrap();
    std::fs::write(root.join("core/pom.xml"), "<project><artifactId>core</artifactId></project>").unwrap();
    std::fs::write(service.join("pom.xml"), "<project><artifactId>service-a</artifactId></project>").unwrap();
    let host =
        std::sync::Arc::new(Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) }));
    host.open_project("main", &root).unwrap();
    let project = || host.project("main").unwrap();
    assert!(project().content_roots().is_empty(), "Restricted Mode does not widen the index");
    assert!(project().lsp.jdtls_import_roots().is_empty());

    host.set_project_trust(&root, true, false).await.unwrap();
    assert_eq!(project().content_roots(), vec![service.clone()]);
    let sent = || ops::project::project_roots(&host, "main").unwrap().linked_modules;
    assert_eq!(sent(), vec![ide_core::IpcPath::from(&service)]);
    // Other content roots are no linked modules: nothing detects the excluded folders in them.
    let shared = base.join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let value = serde_json::to_string(&[&shared]).unwrap();
    let scope = SettingsScope::Project;
    ops::project::settings_set(&host, "main", scope, "projectStructure.contentRoots".into(), value).await.unwrap();
    assert!(project().content_roots().contains(&shared));
    assert_eq!(sent(), vec![ide_core::IpcPath::from(&service)]);
    ops::project::settings_set(&host, "main", scope, "projectStructure.contentRoots".into(), "[]".into())
        .await
        .unwrap();
    assert_eq!(project().lsp.jdtls_import_roots(), vec![service.clone()]);

    std::fs::write(root.join("pom.xml"), reactor("<module>core</module>")).unwrap();
    project().refresh_index_scope();
    assert!(project().content_roots().is_empty());
    assert!(sent().is_empty());
    assert!(project().lsp.jdtls_import_roots().is_empty());
    assert!(service.join("pom.xml").is_file());
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_maven_project_outside_the_root_gets_its_source_roots_detected() {
    use ide_workspace::roots::{RootKind, normalize};
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("base-lib");
    let sdk = base.join("common-sdk");
    std::fs::create_dir_all(root.join("src/main/java")).unwrap();
    for dir in ["src/main/java", "src/test/java", "src/main/resources", "target"] {
        std::fs::create_dir_all(sdk.join(dir)).unwrap();
    }
    std::fs::write(root.join("pom.xml"), "<project><artifactId>base-lib</artifactId></project>").unwrap();
    std::fs::write(sdk.join("pom.xml"), "<project><artifactId>common-sdk</artifactId></project>").unwrap();
    let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let project = || host.project("main").unwrap();
    let kind = |rel: &str| {
        let path = normalize(&sdk.join(rel).to_string_lossy());
        project().roots().roots.into_iter().find(|r| r.path == path).map(|r| (r.kind, r.detected_from))
    };
    assert_eq!(kind("src/main/java"), None);

    let linked = serde_json::to_string(&vec![sdk.join("pom.xml").to_string_lossy().into_owned()]).unwrap();
    ops::project::set_settings(&host, "main", SettingsScope::Project, "languages.java.maven.linkedProjects", &linked)
        .unwrap();
    let pom = Some(format!("{}/pom.xml", sdk.to_string_lossy().replace('\\', "/")));
    // The settings change refreshes the roots in the background.
    let settled = |want: bool| async move {
        for _ in 0..600 {
            if kind("src/main/java").is_some() == want {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    };
    settled(true).await;
    assert_eq!(kind("src/main/java"), Some((RootKind::Source, pom.clone())));
    assert_eq!(kind("src/test/java"), Some((RootKind::Test, pom.clone())));
    assert_eq!(kind("src/main/resources"), Some((RootKind::Resources, pom.clone())));
    assert_eq!(kind("target"), Some((RootKind::Excluded, pom)));
    let own = project().roots().roots.into_iter().find(|r| r.path == "src/main/java").map(|r| r.kind);
    assert_eq!(own, Some(RootKind::Source));

    ops::project::set_settings(&host, "main", SettingsScope::Project, "languages.java.maven.linkedProjects", "[]")
        .unwrap();
    settled(false).await;
    assert_eq!(kind("src/main/java"), None);
    host.shutdown().await;
}

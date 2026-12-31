//! Local deployment uses the service entry points used by SFTP and save hooks.
use ide_core::CancellationToken;
use ide_core::remote_settings::{AutoUpload, DeploymentGroup, DeploymentMapping, DeploymentServer, DeploymentType};
use ide_core::settings::Settings;
use ide_remote::{RemoteService, SyncAction, SyncStatus, SyncStep};
use ide_ssh::{FsConnection, SshFiles, SshManager};
use std::path::Path;
use std::sync::Arc;

fn service(root: &Path) -> RemoteService {
    RemoteService::new(
        Arc::new(SshManager::with_files(
            root.join("secrets"),
            SshFiles { known_hosts: root.join("known_hosts"), config: None },
        )),
        root.join("cache"),
    )
}

fn settings(target: &Path) -> Settings {
    let mut s = Settings::default();
    s.deployment.servers.push(DeploymentServer {
        id: "local".into(),
        kind: DeploymentType::Local,
        root_path: target.to_string_lossy().into_owned(),
        mappings: vec![DeploymentMapping { deployment: "app".into(), ..Default::default() }],
        excluded_paths: vec!["app/private".into()],
        ..Default::default()
    });
    s.deployment.default_server = "local".into();
    s.deployment.auto_upload = AutoUpload::Always;
    s.deployment.delete_remote = true;
    s
}

#[tokio::test]
async fn changed_remote_needs_explicit_approval_of_that_version_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&target).unwrap();
    let local = root.join("a.txt");
    let remote = target.join("app/a.txt");
    let mut settings = settings(&target);
    assert!(!settings.deployment.warn_on_overwrite);
    settings.deployment.warn_on_overwrite = true;
    let paths = std::slice::from_ref(&local);
    let cancel = CancellationToken::new();
    let mut progress = |_: &str, _: usize, _: usize| {};
    std::fs::write(&local, "v1").unwrap();
    let first = service(tmp.path()).on_saved(&settings, &root, &local).await.unwrap().unwrap();
    assert_eq!(first.files, 1, "{first:?}");
    let svc = service(tmp.path());
    // Same size and timestamp, as with a deployment server that preserves timestamps.
    let stamp = std::fs::metadata(&remote).unwrap().modified().unwrap();
    std::fs::write(&remote, "v2").unwrap();
    std::fs::File::options().write(true).open(&remote).unwrap().set_modified(stamp).unwrap();
    std::fs::write(&local, "local").unwrap();
    let auto = svc.on_saved(&settings, &root, &local).await.unwrap().unwrap();
    assert_eq!(auto.files, 0);
    assert_eq!(auto.conflicts.len(), 1);
    let manual = svc.upload(&settings, &root, None, paths, cancel.clone(), &mut progress).await.unwrap();
    assert_eq!(manual.conflicts, auto.conflicts);
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "v2");
    std::fs::write(&remote, "v3").unwrap();
    let stale = svc.overwrite(&settings, &root, &auto.conflicts[0], &local, cancel.clone()).await.unwrap();
    assert_eq!(stale.conflicts.len(), 1);
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "v3");
    std::fs::write(&local, "new save").unwrap();
    let changed = svc.overwrite(&settings, &root, &stale.conflicts[0], &local, cancel.clone()).await.unwrap();
    assert_eq!(changed.conflicts.len(), 1);
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "v3");
    let confirmed = svc.overwrite(&settings, &root, &changed.conflicts[0], &local, cancel.clone()).await.unwrap();
    assert_eq!(confirmed.files, 1, "{confirmed:?}");
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "new save");
    std::fs::write(&local, "next").unwrap();
    assert_eq!(svc.on_saved(&settings, &root, &local).await.unwrap().unwrap().files, 1);
    std::fs::write(&remote, "download").unwrap();
    assert_eq!(svc.download(&settings, &root, None, paths, cancel.clone(), &mut progress).await.unwrap().files, 1);
    std::fs::write(&local, "after download").unwrap();
    assert_eq!(svc.on_saved(&settings, &root, &local).await.unwrap().unwrap().files, 1);
    std::fs::write(&remote, "external").unwrap();
    settings.deployment.warn_on_overwrite = false;
    assert_eq!(svc.on_saved(&settings, &root, &local).await.unwrap().unwrap().files, 1);
}

#[tokio::test]
async fn local_deployment_and_browser_share_all_paths() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    std::fs::create_dir_all(root.join("src/nested")).unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("private")).unwrap();
    std::fs::create_dir(&target).unwrap();
    std::fs::write(root.join("src/nested/a.txt"), "initial").unwrap();
    std::fs::write(root.join(".git/config"), "excluded").unwrap();
    std::fs::write(root.join("private/key"), "excluded remote path").unwrap();
    let service = service(tmp.path());
    let settings = settings(&target);
    let cancel = CancellationToken::new();
    service.test_connection(&FsConnection::Local, target.to_str().unwrap()).await.unwrap();
    let report = service
        .upload(&settings, &root, None, std::slice::from_ref(&root), cancel.clone(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!(report.files, 1, "{report:?}");
    assert!(report.errors.is_empty(), "{report:?}");
    assert!(!target.join("app/.git").exists());
    assert!(!target.join("app/private").exists());
    assert_eq!(
        ide_ssh::sftp::mtime_of(&root.join("src/nested/a.txt")),
        ide_ssh::sftp::mtime_of(&target.join("app/src/nested/a.txt"))
    );
    let compared = service.compare(&settings, &root, None, &root, cancel.clone()).await.unwrap();
    assert_eq!(compared.iter().find(|e| e.path == "src/nested/a.txt").unwrap().status, SyncStatus::Same);
    std::fs::write(root.join("src/nested/a.txt"), "saved").unwrap();
    let saved = service.on_saved(&settings, &root, &root.join("src/nested/a.txt")).await.unwrap().unwrap();
    assert!(saved.errors.is_empty());
    let remote_file = target.join("app/src/nested/a.txt");
    assert_eq!(std::fs::read_to_string(&remote_file).unwrap(), "saved");
    std::fs::write(&remote_file, "downloaded").unwrap();
    let report =
        service.download(&settings, &root, None, &[root.join("src")], cancel.clone(), &mut |_, _, _| {}).await.unwrap();
    assert!(report.errors.is_empty());
    assert_eq!(std::fs::read_to_string(root.join("src/nested/a.txt")).unwrap(), "downloaded");
    let connection = FsConnection::Local;
    let entries = service.list(&connection, target.join("app/src/nested").to_str().unwrap()).await.unwrap();
    assert_eq!(entries[0].name, "a.txt");
    let cached = service.open_remote(&connection, remote_file.to_str().unwrap()).await.unwrap();
    // Bounded read enforces size/folder checks without touching or overwriting the edit cache.
    std::fs::write(&cached, "unsaved edit").unwrap();
    let read_ok = service.read_remote(&connection, remote_file.to_str().unwrap(), 64).await.unwrap();
    assert_eq!(read_ok, b"downloaded");
    assert_eq!(std::fs::read_to_string(&cached).unwrap(), "unsaved edit");
    let err = service.read_remote(&connection, remote_file.to_str().unwrap(), 2).await.unwrap_err();
    assert!(err.message.contains("exceeds maximum size"), "{err:?}");
    let dir_err = service.read_remote(&connection, target.join("app").to_str().unwrap(), 1024).await.unwrap_err();
    assert!(dir_err.message.contains("folder"), "{dir_err:?}");
    std::fs::write(&cached, "remote edit").unwrap();
    assert!(service.on_saved(&settings, &root, &cached).await.unwrap().unwrap().errors.is_empty());
    assert_eq!(std::fs::read_to_string(&remote_file).unwrap(), "remote edit");
    service.remote_mkdir(&connection, target.join("browser/new/nested").to_str().unwrap()).await.unwrap();
    service
        .remote_rename(&connection, target.join("browser").to_str().unwrap(), target.join("renamed").to_str().unwrap())
        .await
        .unwrap();
    service.remote_delete(&connection, target.join("renamed").to_str().unwrap()).await.unwrap();
    assert!(!target.join("renamed").exists());
    let report = service
        .sync(
            &settings,
            &root,
            None,
            &[SyncStep { path: "src/nested/a.txt".into(), action: SyncAction::Download }],
            cancel,
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
    assert_eq!(report.files, 1);
    std::fs::remove_file(root.join("src/nested/a.txt")).unwrap();
    assert!(
        service
            .on_deleted(&settings, &root, &[root.join("src/nested/a.txt")])
            .await
            .unwrap()
            .unwrap()
            .errors
            .is_empty()
    );
    assert!(!remote_file.exists());
}

/// #877: the mapping as IntelliJ shows it, an absolute local path and `/` on the server.
#[tokio::test]
async fn absolute_local_mapping_uploads_like_intellij() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("target");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir(&target).unwrap();
    std::fs::write(root.join("src/a.txt"), "content").unwrap();
    let mut settings = settings(&target);
    let mapping = &mut settings.deployment.servers[0].mappings[0];
    mapping.local = root.to_string_lossy().into_owned();
    mapping.deployment = "/".into();
    settings.deployment.servers[0].excluded_paths.clear();
    let file = root.join("src/a.txt");
    assert_eq!(ide_remote::coverage(&settings, &root, std::slice::from_ref(&file))[0].paths.len(), 1);
    let report = service(tmp.path())
        .upload(&settings, &root, Some("local"), &[file], CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!((report.files, report.skipped), (1, 0), "{report:?}");
    assert_eq!(std::fs::read_to_string(target.join("src/a.txt")).unwrap(), "content");
}

#[tokio::test]
async fn self_upload_download_and_aliases_never_destroy_content() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let service = service(root);
    let mut settings = settings(root);
    settings.deployment.servers[0].mappings[0].deployment.clear();
    let file = root.join("file");
    std::fs::write(&file, "keep me").unwrap();
    for (warn, download) in [(false, false), (true, false), (false, true), (true, true)] {
        settings.deployment.warn_on_overwrite = warn;
        let report = if download {
            service
                .download(
                    &settings,
                    root,
                    None,
                    std::slice::from_ref(&file),
                    CancellationToken::new(),
                    &mut |_, _, _| {},
                )
                .await
        } else {
            service
                .upload(&settings, root, None, std::slice::from_ref(&file), CancellationToken::new(), &mut |_, _, _| {})
                .await
        }
        .unwrap();
        assert!(report.errors[0].message.contains("same file"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep me");
    }
    #[cfg(unix)]
    {
        let alias = root.join("alias");
        std::fs::hard_link(&file, &alias).unwrap();
        assert!(
            ide_ssh::RemoteFs::Local
                .upload(&file, alias.to_str().unwrap(), true)
                .await
                .unwrap_err()
                .message
                .contains("same file")
        );
        std::fs::remove_file(&alias).unwrap();
        std::os::unix::fs::symlink(&file, &alias).unwrap();
        assert!(
            ide_ssh::RemoteFs::Local
                .upload(&file, alias.to_str().unwrap(), true)
                .await
                .unwrap_err()
                .message
                .contains("same file")
        );
        ide_ssh::RemoteFs::Local.remove(alias.to_str().unwrap()).await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep me");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn missing_non_directory_and_unwritable_targets_are_clear() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let target = tmp.path().join("target");
    assert!(
        service
            .test_connection(&FsConnection::Local, target.to_str().unwrap())
            .await
            .unwrap_err()
            .message
            .contains("does not exist")
    );
    std::fs::write(&target, "file").unwrap();
    assert!(
        service
            .test_connection(&FsConnection::Local, target.to_str().unwrap())
            .await
            .unwrap_err()
            .message
            .contains("Not a folder")
    );
    std::fs::remove_file(&target).unwrap();
    std::fs::create_dir(&target).unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o555)).unwrap();
    let result = service.test_connection(&FsConnection::Local, target.to_str().unwrap()).await;
    let file = tmp.path().join("source");
    std::fs::write(&file, "data").unwrap();
    let mut settings = settings(&target);
    settings.deployment.servers[0].mappings[0].deployment.clear();
    let report = service
        .upload(&settings, tmp.path(), None, &[file], CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(result.unwrap_err().message.contains("not writable"));
    assert_eq!(report.errors.len(), 1, "{report:?}");
}

#[tokio::test]
async fn coverage_matches_transfers_without_connecting() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("target");
    for dir in ["src", "src-other", "assets", "src/private", "src/node_modules"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let names = ["src/a.txt", "assets/b.txt", "src-other/c.txt", "src/private/key", "src/node_modules/pkg"];
    let paths: Vec<_> = names.iter().map(|name| root.join(name)).collect();
    for path in &paths {
        std::fs::write(path, "content").unwrap();
    }
    let mut settings = settings(&target);
    settings.deployment.exclude = vec!["node_modules".into()];
    settings.deployment.servers[0].mappings[0].local = "src".into();
    settings.deployment.servers[0].excluded_paths = vec!["app/private".into()];
    let mut assets = settings.deployment.servers[0].clone();
    assets.id = "assets".into();
    assets.mappings[0].local = "assets".into();
    let mut offline = assets.clone();
    offline.id = "offline".into();
    offline.kind = DeploymentType::Sftp;
    offline.ssh_config = "does-not-exist".into();
    settings.deployment.servers.extend([assets, offline]);
    let coverage = ide_remote::coverage(&settings, &root, &paths);
    assert_eq!(coverage[0].paths, vec![ide_core::ipc_path::to_ipc(&paths[0])]);
    assert_eq!(coverage[1].paths, vec![ide_core::ipc_path::to_ipc(&paths[1])]);
    assert_eq!(coverage[2].paths, coverage[1].paths);
    assert_eq!(coverage[0].skipped.len(), 4);
    assert!(coverage[0].skipped[0].message.contains("mappings"));
    assert!(coverage[0].skipped[2].message.contains("Excluded"));
    let service = service(tmp.path());
    let report = service
        .upload(&settings, &root, Some("local"), &paths, CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!((report.files, report.skipped), (1, 4));
    let entries =
        service.compare(&settings, &root, Some("local"), &root.join("src"), CancellationToken::new()).await.unwrap();
    assert_eq!(entries.len(), 1);
    let report = service
        .download(&settings, &root, Some("local"), &paths, CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!((report.files, report.skipped), (1, 4));
    let report = service.delete_remote(&settings, &root, Some("local"), &paths).await.unwrap();
    assert_eq!((report.files, report.skipped), (1, 4));
    settings.deployment.servers[0].mappings.clear();
    assert_eq!(ide_remote::coverage(&settings, &root, &[root.join("assets/b.txt")])[0].paths.len(), 1);
    assert!(ide_remote::coverage(&settings, &root, &[root.join("../outside")])[0].paths.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn browser_mappings_resolve_symlinks_and_download_to_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    let alias = tmp.path().join("project-link");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&target).unwrap();
    std::os::unix::fs::symlink(&root, &alias).unwrap();
    std::fs::write(target.join("a.txt"), "from the server").unwrap();
    let mut settings = settings(&target);
    settings.deployment.servers[0].mappings = vec![DeploymentMapping {
        local: alias.to_string_lossy().into_owned(),
        deployment: ".".into(),
        ..Default::default()
    }];
    let service = service(tmp.path());
    let resolved = service.server_info(&settings, Some(&root), "local").await.unwrap();
    assert_eq!(resolved.root, target.to_string_lossy());
    assert_eq!(resolved.mappings.len(), 1);
    assert_eq!(resolved.mappings[0].local.to_path_buf(), root);
    assert_eq!(resolved.mappings[0].deployment, resolved.root);
    let local = resolved.mappings[0].local.to_path_buf().join("a.txt");
    let report = service
        .download(&settings, &root, None, std::slice::from_ref(&local), CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!(report.files, 1);
    assert!(report.errors.is_empty());
    assert_eq!(std::fs::read_to_string(local).unwrap(), "from the server");
}

#[cfg(unix)]
#[tokio::test]
async fn deployment_downloads_never_write_through_links_out_of_the_mapping() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(target.join("app/config")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(target.join("app/config/keys"), "from the server").unwrap();
    std::fs::write(target.join("app/note.txt"), "from the server").unwrap();
    std::fs::write(outside.join("keys"), "kept").unwrap();
    std::fs::write(outside.join("other"), "kept").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("config")).unwrap();
    std::os::unix::fs::symlink(outside.join("other"), root.join("note.txt")).unwrap();
    let service = service(tmp.path());
    let settings = settings(&target);
    let cancel = CancellationToken::new();

    let report = service
        .download(&settings, &root, None, std::slice::from_ref(&root), cancel.clone(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!(report.files, 0, "{report:?}");
    assert_eq!(report.errors.len(), 2, "{report:?}");
    let steps = [
        SyncStep { path: "config/keys".into(), action: SyncAction::Download },
        SyncStep { path: "note.txt".into(), action: SyncAction::Download },
        SyncStep { path: "config/keys".into(), action: SyncAction::DeleteLocal },
    ];
    let report = service.sync(&settings, &root, None, &steps, cancel, &mut |_, _, _| {}).await.unwrap();
    assert_eq!(report.files, 0, "{report:?}");
    assert_eq!(report.errors.len(), 3, "{report:?}");
    assert_eq!(std::fs::read_to_string(outside.join("keys")).unwrap(), "kept");
    assert_eq!(std::fs::read_to_string(outside.join("other")).unwrap(), "kept");
}

#[tokio::test]
async fn download_into_copies_only_the_selected_items() {
    let tmp = tempfile::tempdir().unwrap();
    let server = tmp.path().join("srv/www/site/current");
    let project = tmp.path().join("project");
    std::fs::create_dir_all(server.join("drush/sub")).unwrap();
    std::fs::create_dir_all(server.join("drush/empty")).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(server.join("drush/a.txt"), "a").unwrap();
    std::fs::write(server.join("drush/sub/b.txt"), "b").unwrap();
    std::fs::write(server.join("index.php"), "php").unwrap();
    std::fs::write(project.join("index.php"), "old").unwrap();
    let service = service(tmp.path());
    // Remote paths use `/`, as the local file system lists them on Windows too.
    let remotes = [server.join("drush"), server.join("index.php")].map(|p| p.to_str().unwrap().replace('\\', "/"));
    let report = service
        .download_into(&FsConnection::Local, &remotes, &project, &CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!(report.files, 3, "{report:?}");
    assert!(report.errors.is_empty(), "{report:?}");
    assert_eq!(std::fs::read_to_string(project.join("drush/a.txt")).unwrap(), "a");
    assert_eq!(std::fs::read_to_string(project.join("drush/sub/b.txt")).unwrap(), "b");
    assert!(project.join("drush/empty").is_dir());
    assert_eq!(std::fs::read_to_string(project.join("index.php")).unwrap(), "php");
    assert!(!project.join("srv").exists() && !project.join("www").exists());

    // A link already in the folder doesn't take the download elsewhere.
    #[cfg(unix)]
    {
        let elsewhere = tmp.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::remove_dir_all(project.join("drush/sub")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, project.join("drush/sub")).unwrap();
        std::fs::remove_file(project.join("drush/a.txt")).unwrap();
        std::os::unix::fs::symlink(elsewhere.join("a.txt"), project.join("drush/a.txt")).unwrap();
        let report = service
            .download_into(&FsConnection::Local, &remotes[..1], &project, &CancellationToken::new(), &mut |_, _, _| {})
            .await
            .unwrap();
        // The linked folder, the file below it, and the linked file.
        assert_eq!((report.files, report.errors.len()), (0, 3), "{report:?}");
        assert!(std::fs::read_dir(&elsewhere).unwrap().next().is_none(), "nothing written through the links");
    }

    let missing = [server.join("gone").to_str().unwrap().replace('\\', "/")];
    let report = service
        .download_into(&FsConnection::Local, &missing, &project, &CancellationToken::new(), &mut |_, _, _| {})
        .await
        .unwrap();
    assert_eq!((report.files, report.errors.len()), (0, 1), "{report:?}");
}

#[tokio::test]
async fn automatic_upload_to_a_default_group_reaches_each_of_its_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let (staging, live) = (tmp.path().join("staging"), tmp.path().join("live"));
    for dir in [root.join("src"), staging.clone(), live.clone()] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(root.join("src/a.txt"), "v1").unwrap();
    let mut settings = settings(&staging);
    settings.deployment.servers.push(DeploymentServer {
        id: "live".into(),
        kind: DeploymentType::Local,
        root_path: live.to_string_lossy().into_owned(),
        mappings: vec![DeploymentMapping { deployment: "app".into(), ..Default::default() }],
        ..Default::default()
    });
    settings.deployment.groups.push(DeploymentGroup {
        id: "all".into(),
        name: "All".into(),
        servers: vec!["local".into(), "live".into(), "gone".into()],
    });
    settings.deployment.default_server = "all".into();
    settings.deployment.warn_on_overwrite = true;
    assert_eq!(ide_remote::default_targets(&settings), ["local", "live"]);

    let service = service(tmp.path());
    let saved = service.on_saved(&settings, &root, &root.join("src/a.txt")).await.unwrap().unwrap();
    assert_eq!((saved.files, saved.errors.len()), (2, 0), "{saved:?}");
    for target in [&staging, &live] {
        assert_eq!(std::fs::read_to_string(target.join("app/src/a.txt")).unwrap(), "v1");
    }
    std::fs::write(live.join("app/src/a.txt"), "changed live").unwrap();
    std::fs::write(root.join("src/a.txt"), "v2").unwrap();
    let saved = service.on_saved(&settings, &root, &root.join("src/a.txt")).await.unwrap().unwrap();
    assert_eq!((saved.files, saved.skipped, saved.conflicts.len()), (1, 1, 1), "{saved:?}");
    assert_eq!(saved.conflicts[0].server, "live");
    assert_eq!(std::fs::read_to_string(staging.join("app/src/a.txt")).unwrap(), "v2");
    assert_eq!(std::fs::read_to_string(live.join("app/src/a.txt")).unwrap(), "changed live");
    std::fs::remove_file(root.join("src/a.txt")).unwrap();
    let deleted = service.on_deleted(&settings, &root, &[root.join("src/a.txt")]).await.unwrap().unwrap();
    assert!(deleted.errors.is_empty(), "{deleted:?}");
    assert!(!staging.join("app/src/a.txt").exists() && !live.join("app/src/a.txt").exists());
}

/// No default, one that was deleted and an empty group: a save or a delete transfers nothing and reports nothing.
#[tokio::test]
async fn automatic_upload_does_nothing_without_a_default_server() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir(&target).unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "v1").unwrap();
    let mut settings = settings(&target);
    settings.deployment.groups.push(DeploymentGroup { id: "empty".into(), name: "Empty".into(), servers: vec![] });
    let service = service(tmp.path());
    for default in ["", "gone", "empty"] {
        settings.deployment.default_server = default.into();
        assert!(service.on_saved(&settings, &root, &file).await.is_none(), "{default:?}");
        assert!(service.on_deleted(&settings, &root, std::slice::from_ref(&file)).await.is_none(), "{default:?}");
    }
    assert_eq!(std::fs::read_dir(&target).unwrap().count(), 0);
}

/// Always uploads what other programs change, but neither the IDE's own saves nor what it downloaded.
#[tokio::test]
async fn external_changes_are_uploaded_only_with_always() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join("private")).unwrap();
    std::fs::create_dir(&target).unwrap();
    let mut settings = settings(&target);
    let service = service(tmp.path());
    let file = root.join("src/a.txt");
    let secret = root.join("private/key");
    let remote = target.join("app/src/a.txt");
    std::fs::write(&file, "v1").unwrap();
    std::fs::write(&secret, "s").unwrap();
    let batch = [file.clone(), secret, root.join("src"), root.join("gone.txt"), tmp.path().join("outside.txt")];

    for mode in [AutoUpload::Never, AutoUpload::OnExplicitSave] {
        settings.deployment.auto_upload = mode;
        assert!(service.on_external(&settings, &root, &batch).await.is_none(), "{mode:?}");
    }
    settings.deployment.auto_upload = AutoUpload::Always;
    let report = service.on_external(&settings, &root, &batch).await.unwrap().unwrap();
    assert_eq!((report.files, report.errors.len()), (1, 0), "{report:?}");
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "v1");
    assert!(!target.join("app/private").exists());

    // The watcher reports the IDE's own save, possibly more than once.
    std::fs::write(&file, "saved").unwrap();
    service.note_saved(&file);
    for _ in 0..2 {
        assert!(service.on_external(&settings, &root, std::slice::from_ref(&file)).await.is_none());
    }
    std::fs::write(&file, "changed by a tool").unwrap();
    assert!(service.on_external(&settings, &root, std::slice::from_ref(&file)).await.is_some());
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "changed by a tool");

    std::fs::write(&remote, "from the server").unwrap();
    let paths = [file.clone()];
    service.download(&settings, &root, None, &paths, CancellationToken::new(), &mut |_, _, _| {}).await.unwrap();
    assert!(service.on_external(&settings, &root, &paths).await.is_none(), "a download is not sent back");
    let partial = root.join("src/.openidea-download-x1");
    std::fs::write(&partial, "half").unwrap();
    assert!(service.on_external(&settings, &root, &[partial]).await.is_none());
}

/// A deployment folder inside the project would otherwise receive its own uploads again and again.
#[tokio::test]
async fn external_changes_in_a_deployment_folder_inside_the_project_are_left_out() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = root.join("out");
    std::fs::create_dir_all(&target).unwrap();
    let settings = settings(&target);
    let service = service(tmp.path());
    std::fs::write(root.join("a.txt"), "v1").unwrap();
    assert!(service.on_external(&settings, &root, &[root.join("a.txt")]).await.is_some());
    let uploaded = target.join("app/a.txt");
    assert!(uploaded.is_file());
    assert!(service.on_external(&settings, &root, &[uploaded]).await.is_none());
}

#[tokio::test]
async fn deployment_ignore_protects_remote_only_directories_and_their_parents() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    let cached = target.join("app/src/cache/data");
    std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
    std::fs::write(&cached, "keep").unwrap();
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    std::fs::write(root.join(".openidea/deployignore"), "cache/\n").unwrap();
    let settings = settings(&target);
    let service = service(tmp.path());
    let paths = [root.join("src/cache"), root.join("src")];
    let report = service.delete_remote(&settings, &root, Some("local"), &paths).await.unwrap();
    assert_eq!(report.skipped, 2);
    assert_eq!(std::fs::read_to_string(cached).unwrap(), "keep");
}

#[tokio::test]
async fn deployment_ignore_paths_start_at_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let target = tmp.path().join("mounted");
    let mut settings = settings(&target);
    settings.deployment.servers[0].mappings[0].local = "src".into();
    let service = service(tmp.path());
    for file in ["src/app.txt", "src/logs/today.txt", "src/deep/logs/kept.txt", ".openidea/deployignore"] {
        std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
        std::fs::write(root.join(file), "x").unwrap();
    }
    // The mapping starts at `src`, the rules don't.
    std::fs::write(root.join(".openidea/deployignore"), "\u{feff}/src/logs/\n/deep/\n").unwrap();
    let mut progress = |_: &str, _: usize, _: usize| {};
    let paths = [root.join("src")];
    service.upload(&settings, &root, Some("local"), &paths, CancellationToken::new(), &mut progress).await.unwrap();
    assert!(target.join("app/app.txt").exists() && target.join("app/deep/logs/kept.txt").exists());
    assert!(!target.join("app/logs").exists());
}

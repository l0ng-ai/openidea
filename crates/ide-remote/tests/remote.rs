//! Deployment and run targets against the in-process SSH / SFTP server.

use ide_core::remote_settings::{DeploymentMapping, DeploymentServer, DeploymentSettings, RunTarget, SshAuth};
use ide_core::{CancellationToken, IdeEvent, SharedSink};
use ide_remote::{Deployment, Excludes, Mappings, RemoteRuns, RemoteStart, SyncAction, SyncStatus, SyncStep};
use ide_run::{OutputChunk, RunConfig};
use ide_ssh::{RemoteFs, Session, SshFiles, SshTarget};
use parking_lot::Mutex;
use std::sync::Arc;

struct Env {
    _tmp: tempfile::TempDir,
    project: std::path::PathBuf,
    server_root: std::path::PathBuf,
    session: Arc<Session>,
}

async fn env() -> Env {
    env_with(|_| Arc::new(|cmd| (format!("ran: {cmd}"), 0))).await
}

/// `exec`: the server's command handler, given the folder that backs `/`.
async fn env_with(exec: impl FnOnce(std::path::PathBuf) -> ide_ssh::testing::ExecFn) -> Env {
    env_throttled(exec, ide_ssh::testing::SftpThrottle::default()).await
}

async fn env_throttled(
    exec: impl FnOnce(std::path::PathBuf) -> ide_ssh::testing::ExecFn,
    throttle: ide_ssh::testing::SftpThrottle,
) -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("project");
    let server_root = tmp.path().join("server");
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::create_dir_all(project.join(".git")).unwrap();
    std::fs::create_dir_all(&server_root).unwrap();
    std::fs::write(project.join("src/main.py"), "print('hi')\n").unwrap();
    std::fs::write(project.join("README.md"), "# demo\n").unwrap();
    std::fs::write(project.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let port = ide_ssh::testing::sshd_with_throttle(server_root.clone(), exec(server_root.clone()), throttle).await;
    let files = SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None };
    let target = SshTarget {
        host: "127.0.0.1".into(),
        port: Some(port),
        user: "dev".into(),
        auth: SshAuth::Password,
        ..Default::default()
    };
    let session = match Session::connect(&target, Some("secret"), &files).await {
        Err(ide_ssh::ConnectError::UnknownHostKey(k)) => {
            k.trust(&files.known_hosts).unwrap();
            Session::connect(&target, Some("secret"), &files).await.ok().unwrap()
        }
        other => other.ok().unwrap(),
    };
    Env { _tmp: tmp, project, server_root, session: Arc::new(session) }
}

fn server() -> DeploymentServer {
    DeploymentServer {
        id: "s".into(),
        name: "staging".into(),
        root_path: "/srv".into(),
        mappings: vec![DeploymentMapping { local: String::new(), deployment: "app".into(), web: String::new() }],
        ..Default::default()
    }
}

fn no_progress() -> impl FnMut(&str, usize, usize) + Send {
    |_, _, _| {}
}

#[tokio::test]
async fn direct_uploads_merge_only_with_confirmation_and_preserve_cancelled_replacements() {
    let env = env().await;
    let outside = env._tmp.path().join("outside");
    std::fs::create_dir_all(outside.join("assets/empty")).unwrap();
    std::fs::write(outside.join("assets/banner.svg"), "new banner").unwrap();
    std::fs::write(outside.join("notes.txt"), "outside project").unwrap();
    for sftp in [false, true] {
        let fs = if sftp { RemoteFs::new(env.session.sftp().await.unwrap()) } else { RemoteFs::Local };
        let base = if sftp {
            "/direct".to_owned()
        } else {
            env.server_root.join("direct-local").to_string_lossy().into_owned()
        };
        fs.mkdir_all(&base).await.unwrap();
        let cancel = CancellationToken::new();
        let paths = vec![
            outside.join("assets"),
            outside.join("assets/banner.svg"),
            outside.join("notes.txt"),
            outside.join("notes.txt"),
        ];
        let report =
            ide_remote::upload::upload_into(&fs, &paths, &base, false, &cancel, &mut no_progress()).await.unwrap();
        assert!(report.errors.is_empty(), "{report:?}");
        assert_eq!(report.files, 2);
        assert!(fs.stat(&format!("{base}/assets/empty")).await.unwrap().unwrap().is_dir);
        assert_eq!(fs.read(&format!("{base}/notes.txt")).await.unwrap(), b"outside project");

        std::fs::write(outside.join("assets/banner.svg"), "replacement").unwrap();
        std::fs::write(outside.join("assets/added.txt"), "added").unwrap();
        let paths = vec![outside.join("assets")];
        let report =
            ide_remote::upload::upload_into(&fs, &paths, &base, false, &cancel, &mut no_progress()).await.unwrap();
        assert_eq!(report.errors.len(), 1, "{report:?}");
        assert_eq!(fs.read(&format!("{base}/assets/banner.svg")).await.unwrap(), b"new banner");
        assert!(fs.stat(&format!("{base}/assets/added.txt")).await.unwrap().is_none());
        let report =
            ide_remote::upload::upload_into(&fs, &paths, &base, true, &cancel, &mut no_progress()).await.unwrap();
        assert!(report.errors.is_empty(), "{report:?}");
        assert_eq!(report.files, 2);
        assert_eq!(fs.read(&format!("{base}/assets/banner.svg")).await.unwrap(), b"replacement");
        assert_eq!(fs.read(&format!("{base}/notes.txt")).await.unwrap(), b"outside project");

        let cancelled = CancellationToken::new();
        std::fs::write(outside.join("notes.txt"), "cancelled replacement").unwrap();
        let error = ide_remote::upload::upload_into(
            &fs,
            &[outside.join("notes.txt")],
            &base,
            true,
            &cancelled,
            &mut |_, _, _| cancelled.cancel(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        assert_eq!(fs.read(&format!("{base}/notes.txt")).await.unwrap(), b"outside project");
        assert!(!fs.list(&base).await.unwrap().iter().any(|e| e.name.starts_with(".openidea-upload-")));
        fs.close().await;
        std::fs::write(outside.join("assets/banner.svg"), "new banner").unwrap();
        std::fs::remove_file(outside.join("assets/added.txt")).unwrap();
        std::fs::write(outside.join("notes.txt"), "outside project").unwrap();
    }
}

#[tokio::test]
async fn direct_uploads_validate_sources_before_writing_and_reject_self_copies() {
    let env = env().await;
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    fs.mkdir_all("/target").await.unwrap();
    let second = env._tmp.path().join("second");
    std::fs::create_dir(&second).unwrap();
    std::fs::write(second.join("README.md"), "duplicate").unwrap();
    let cancel = CancellationToken::new();
    let error = ide_remote::upload::upload_into(
        &fs,
        &[env.project.join("src/main.py"), env.project.join("README.md"), second.join("README.md")],
        "/target",
        false,
        &cancel,
        &mut no_progress(),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("same name"));
    assert!(fs.list("/target").await.unwrap().is_empty());
    let error =
        ide_remote::upload::upload_into(&fs, &["relative.txt".into()], "/target", false, &cancel, &mut no_progress())
            .await
            .unwrap_err();
    assert!(error.message.contains("absolute"));
    fs.close().await;
    let error = ide_remote::upload::upload_into(
        &RemoteFs::Local,
        std::slice::from_ref(&env.project),
        env.project.join("src").to_str().unwrap(),
        true,
        &cancel,
        &mut no_progress(),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("itself"));
}

#[tokio::test]
async fn direct_uploads_report_type_conflicts_and_missing_sources_without_stopping_other_files() {
    let env = env().await;
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    fs.mkdir_all("/target/README.md").await.unwrap();
    let paths = vec![env.project.join("README.md"), env.project.join("missing.txt"), env.project.join("src/main.py")];
    let report =
        ide_remote::upload::upload_into(&fs, &paths, "/target", true, &CancellationToken::new(), &mut no_progress())
            .await
            .unwrap();
    assert_eq!(report.files, 1, "{report:?}");
    assert_eq!(report.errors.len(), 2, "{report:?}");
    assert!(fs.stat("/target/README.md").await.unwrap().unwrap().is_dir);
    assert_eq!(fs.read("/target/main.py").await.unwrap(), b"print('hi')\n");
    fs.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn direct_uploads_skip_source_links_and_refuse_destination_links() {
    let env = env().await;
    std::os::unix::fs::symlink(".", env.project.join("cycle")).unwrap();
    std::os::unix::fs::symlink("README.md", env.project.join("readme-link")).unwrap();
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    fs.mkdir_all("/target/project").await.unwrap();
    fs.mkdir_all("/outside").await.unwrap();
    fs.symlink("../../outside", "/target/project/src").await.unwrap();
    let report = ide_remote::upload::upload_into(
        &fs,
        &[env.project],
        "/target",
        true,
        &CancellationToken::new(),
        &mut no_progress(),
    )
    .await
    .unwrap();
    assert_eq!(report.files, 2, "{report:?}");
    assert_eq!(report.errors.len(), 1, "{report:?}");
    assert_eq!(report.skipped, 3, "{report:?}");
    assert!(fs.list("/outside").await.unwrap().is_empty());
    assert_eq!(fs.read("/target/project/README.md").await.unwrap(), b"# demo\n");
    fs.close().await;
}

#[tokio::test]
async fn download_entry_to_writes_files_and_folders_to_exact_renamed_destinations() {
    let env = env().await;
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    fs.mkdir_all("/srv/bundle/nested/empty").await.unwrap();
    fs.write("/srv/bundle/root.txt", b"root body", None).await.unwrap();
    fs.write("/srv/bundle/nested/child.txt", b"child body", None).await.unwrap();
    fs.write("/srv/single.bin", b"binary payload", None).await.unwrap();

    let drop_dir = env._tmp.path().join("desktop");
    std::fs::create_dir_all(&drop_dir).unwrap();

    let renamed_file = drop_dir.join("single 2.bin");
    let report = ide_remote::service::download_entry_to(
        &fs,
        "/srv/single.bin",
        &renamed_file,
        &CancellationToken::new(),
        &mut no_progress(),
    )
    .await
    .unwrap();
    assert_eq!((report.files, report.errors.len()), (1, 0), "{report:?}");
    assert_eq!(std::fs::read(&renamed_file).unwrap(), b"binary payload");

    let renamed_dir = drop_dir.join("bundle 2");
    let report = ide_remote::service::download_entry_to(
        &fs,
        "/srv/bundle",
        &renamed_dir,
        &CancellationToken::new(),
        &mut no_progress(),
    )
    .await
    .unwrap();
    assert_eq!((report.files, report.errors.len()), (2, 0), "{report:?}");
    assert_eq!(std::fs::read(renamed_dir.join("root.txt")).unwrap(), b"root body");
    assert_eq!(std::fs::read(renamed_dir.join("nested/child.txt")).unwrap(), b"child body");
    assert!(renamed_dir.join("nested/empty").is_dir());

    #[cfg(unix)]
    {
        let escape_target = env._tmp.path().join("outside-file");
        std::fs::write(&escape_target, "keep").unwrap();
        let symlink_dest = drop_dir.join("evil-link");
        std::os::unix::fs::symlink(&escape_target, &symlink_dest).unwrap();
        let err = ide_remote::service::download_entry_to(
            &fs,
            "/srv/single.bin",
            &symlink_dest,
            &CancellationToken::new(),
            &mut no_progress(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(std::fs::read_to_string(&escape_target).unwrap(), "keep");
    }

    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = ide_remote::service::download_entry_to(
        &fs,
        "/srv/single.bin",
        &drop_dir.join("cancelled.bin"),
        &cancel,
        &mut no_progress(),
    )
    .await
    .unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(!drop_dir.join("cancelled.bin").exists());
    fs.close().await;
}

#[tokio::test]
async fn client_imports_preserve_conflicts_and_report_failure_over_sftp_and_local() {
    let env = env().await;
    for sftp in [false, true] {
        let fs = if sftp { RemoteFs::new(env.session.sftp().await.unwrap()) } else { RemoteFs::Local };
        let base =
            if sftp { "/imports".to_owned() } else { env.server_root.join("local").to_string_lossy().into_owned() };
        fs.mkdir_all(&base).await.unwrap();
        let to = ide_ssh::sftp::join(&base, "copy");
        let cancel = CancellationToken::new();
        std::fs::create_dir_all(env.project.join("empty")).unwrap();
        ide_remote::import::import_local(&fs, &env.project, &to, &cancel).await.unwrap();
        assert_eq!(fs.read(&format!("{to}/src/main.py")).await.unwrap(), b"print('hi')\n");
        assert!(fs.stat(&format!("{to}/empty")).await.unwrap().unwrap().is_dir);
        let err = ide_remote::import::import_local(&fs, &env.project, &to, &cancel).await.unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::AlreadyExists);
        let file = format!("{to}/README.md");
        assert!(fs.upload_new(&env.project.join("src/main.py"), &file, &cancel).await.is_err());
        assert_eq!(fs.read(&file).await.unwrap(), b"# demo\n");
        let missing =
            ide_remote::import::import_local(&fs, &env.project.join("missing"), &format!("{base}/missing"), &cancel)
                .await
                .unwrap_err();
        assert_eq!(missing.kind, ide_core::error::ErrorKind::NotFound);
        cancel.cancel();
        let err = ide_remote::import::import_local(&fs, &env.project, &format!("{base}/cancelled"), &cancel)
            .await
            .unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
        assert!(fs.stat(&format!("{base}/cancelled")).await.unwrap().is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let source = env.project.join("links-tree");
            std::fs::create_dir_all(&source).unwrap();
            std::fs::write(source.join("run.sh"), "#!/bin/sh\necho imported\n").unwrap();
            std::fs::set_permissions(source.join("run.sh"), std::fs::Permissions::from_mode(0o751)).unwrap();
            std::os::unix::fs::symlink("run.sh", source.join("link")).unwrap();
            std::os::unix::fs::symlink("missing", source.join("dangling")).unwrap();
            std::os::unix::fs::symlink(".", source.join("cycle")).unwrap();
            let socket = std::os::unix::net::UnixListener::bind(source.join("socket")).unwrap();
            let dest = format!("{base}/links");
            let skipped =
                ide_remote::import::import_local(&fs, &source, &dest, &CancellationToken::new()).await.unwrap();
            assert_eq!(skipped, vec![format!("{}: skipped special file", source.join("socket").display())]);
            let on_disk = if sftp { env.server_root.join("imports/links") } else { std::path::PathBuf::from(&dest) };
            for (name, target) in [("link", "run.sh"), ("dangling", "missing"), ("cycle", ".")] {
                assert_eq!(std::fs::read_link(on_disk.join(name)).unwrap(), std::path::PathBuf::from(target));
            }
            assert_eq!(std::fs::metadata(on_disk.join("run.sh")).unwrap().permissions().mode() & 0o777, 0o751);
            assert_eq!(fs.read(&format!("{dest}/run.sh")).await.unwrap(), b"#!/bin/sh\necho imported\n");
            assert!(!on_disk.join("socket").exists());
            let skipped = ide_remote::import::import_local(
                &fs,
                &source.join("socket"),
                &format!("{base}/socket"),
                &CancellationToken::new(),
            )
            .await
            .unwrap();
            assert_eq!(skipped.len(), 1);
            assert!(fs.stat(&format!("{base}/socket")).await.unwrap().is_none());
            drop(socket);
            std::fs::remove_dir_all(source).unwrap();
        }
        fs.close().await;
    }
}

#[tokio::test]
async fn uploads_compares_syncs_and_downloads() {
    let env = env().await;
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let server = server();
    let settings = DeploymentSettings::default();
    let map = Mappings::new(&server, &env.project, "/srv");
    let exclude = Excludes::new(&settings, &server, "/srv");
    let d = Deployment {
        fs: &fs,
        map: &map,
        exclude: &exclude,
        preserve_time: true,
        skip_unchanged: false,
        writes: None,
        versions: None,
        cancel: CancellationToken::new(),
    };

    let report = d.upload(std::slice::from_ref(&env.project), &mut no_progress()).await;
    assert_eq!((report.files, report.errors.len()), (2, 0), "{report:?}");
    assert_eq!(std::fs::read_to_string(env.server_root.join("srv/app/src/main.py")).unwrap(), "print('hi')\n");
    assert!(!env.server_root.join("srv/app/.git").exists(), ".git is excluded by name");

    let same = d.compare(&env.project).await.unwrap();
    assert!(same.iter().all(|e| e.status == SyncStatus::Same), "{same:?}");

    // A new local file, a file only on the server, a remote change.
    std::fs::write(env.project.join("src/new.py"), "x = 1\n").unwrap();
    std::fs::write(env.server_root.join("srv/app/remote.txt"), "server side\n").unwrap();
    std::fs::write(env.server_root.join("srv/app/README.md"), "# changed on the server, longer\n").unwrap();
    let file = std::fs::File::options().write(true).open(env.server_root.join("srv/app/README.md")).unwrap();
    file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(60)).unwrap();
    let entries = d.compare(&env.project).await.unwrap();
    let status = |p: &str| entries.iter().find(|e| e.path == p).map(|e| e.status);
    assert_eq!(status("src/new.py"), Some(SyncStatus::LocalOnly));
    assert_eq!(status("remote.txt"), Some(SyncStatus::RemoteOnly));
    assert_eq!(status("README.md"), Some(SyncStatus::RemoteNewer));
    assert_eq!(status("src/main.py"), Some(SyncStatus::Same));

    let steps = vec![
        SyncStep { path: "src/new.py".into(), action: SyncAction::Upload },
        SyncStep { path: "README.md".into(), action: SyncAction::Download },
        SyncStep { path: "remote.txt".into(), action: SyncAction::DeleteRemote },
    ];
    let report = d.apply(&steps, &mut no_progress()).await;
    assert_eq!((report.files, report.errors.len()), (3, 0), "{report:?}");
    assert!(env.server_root.join("srv/app/src/new.py").is_file());
    assert!(!env.server_root.join("srv/app/remote.txt").exists());
    assert_eq!(std::fs::read_to_string(env.project.join("README.md")).unwrap(), "# changed on the server, longer\n");
    let time = |file: std::path::PathBuf| ide_ssh::sftp::mtime_of(&file).unwrap();
    assert_eq!(time(env.project.join("README.md")), time(env.server_root.join("srv/app/README.md")));

    // Download a folder, then delete it remotely.
    std::fs::remove_dir_all(env.project.join("src")).unwrap();
    let file = std::fs::File::options().write(true).open(env.server_root.join("srv/app/src/main.py")).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000)).unwrap();
    let report = d.download(&[env.project.join("src")], &mut no_progress()).await;
    assert_eq!((report.files, report.errors.len()), (2, 0), "{report:?}");
    assert_eq!(time(env.project.join("src/main.py")), 1_600_000_000);
    let again =
        Deployment { preserve_time: false, writes: None, versions: None, cancel: CancellationToken::new(), ..d };
    assert_eq!(again.download(&[env.project.join("src/main.py")], &mut no_progress()).await.files, 1);
    assert!(time(env.project.join("src/main.py")) > 1_600_000_000, "the option is off");
    let d = Deployment { preserve_time: true, ..again };
    let report = d.delete_remote(&[env.project.join("src")]).await;
    assert_eq!(report.files, 1);
    assert!(!env.server_root.join("srv/app/src").exists());

    // Sync before a run uploads only what changed.
    let report = d.push_changes(&env.project, &mut no_progress()).await.unwrap();
    assert_eq!(report.files, 2, "{report:?}");
    assert_eq!(d.push_changes(&env.project, &mut no_progress()).await.unwrap().files, 0);
}

/// GNU `find -printf '%y\t%s\t%T@\t%p\0'` over the test server's files (no pruning: the
/// deployment filters what it excludes itself).
fn find_printf(root: std::path::PathBuf, calls: Arc<std::sync::atomic::AtomicUsize>) -> ide_ssh::testing::ExecFn {
    Arc::new(move |cmd| {
        let Some(dir) = cmd.strip_prefix("LC_ALL=C find ").and_then(|c| c.split(" -mindepth").next()) else {
            return (String::new(), 127);
        };
        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        fn walk(local: &std::path::Path, remote: &str, out: &mut String) {
            for e in std::fs::read_dir(local).unwrap().flatten() {
                let (path, meta) = (format!("{remote}/{}", e.file_name().to_string_lossy()), e.metadata().unwrap());
                if meta.is_dir() {
                    walk(&e.path(), &path, out);
                } else {
                    let mtime = meta.modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap();
                    out.push_str(&format!(
                        "f\t{}\t{}.{:09}0\t{path}\0",
                        meta.len(),
                        mtime.as_secs(),
                        mtime.subsec_nanos()
                    ));
                }
            }
        }
        let mut out = String::new();
        let local = root.join(dir.trim_start_matches('/'));
        if local.is_dir() {
            walk(&local, dir, &mut out);
        }
        (out, 0)
    })
}

#[tokio::test]
async fn compares_with_one_find_over_ssh_and_falls_back_to_listing_folders() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = calls.clone();
    let env = env_with(move |root| find_printf(root, counted)).await;
    let server = server();
    let settings = DeploymentSettings::default();
    let map = Mappings::new(&server, &env.project, "/srv");
    let exclude = Excludes::new(&settings, &server, "/srv");
    // An excluded folder on the server is not listed, whatever `find` returns.
    std::fs::create_dir_all(env.server_root.join("srv/app/.git")).unwrap();
    std::fs::write(env.server_root.join("srv/app/.git/HEAD"), "x\n").unwrap();
    std::fs::write(env.server_root.join("srv/app/remote.txt"), "server side\n").unwrap();
    for shell in [true, false] {
        let fs = RemoteFs::new(env.session.sftp().await.unwrap());
        let fs = if shell { fs.with_shell(env.session.clone()) } else { fs };
        let d = Deployment {
            fs: &fs,
            map: &map,
            exclude: &exclude,
            preserve_time: true,
            skip_unchanged: false,
            writes: None,
            versions: None,
            cancel: CancellationToken::new(),
        };
        let before = calls.load(std::sync::atomic::Ordering::SeqCst);
        if shell {
            assert_eq!(d.push_changes(&env.project, &mut no_progress()).await.unwrap().files, 2);
        }
        let entries = d.compare(&env.project).await.unwrap();
        let status = |p: &str| entries.iter().find(|e| e.path == p).map(|e| e.status);
        assert_eq!(status("src/main.py"), Some(SyncStatus::Same), "{entries:?}");
        assert_eq!(status("README.md"), Some(SyncStatus::Same));
        assert_eq!(status("remote.txt"), Some(SyncStatus::RemoteOnly));
        assert!(entries.iter().all(|e| !e.path.starts_with(".git")), "{entries:?}");
        let used = calls.load(std::sync::atomic::Ordering::SeqCst) - before;
        assert_eq!(used > 0, shell, "find is used only with a shell");
    }
}

struct Sink(Mutex<Vec<IdeEvent>>);

impl ide_core::EventSink for Sink {
    fn emit(&self, event: IdeEvent) {
        self.0.lock().push(event);
    }
}

#[tokio::test]
async fn runs_a_configuration_on_a_target() {
    let env = env().await;
    let runs = RemoteRuns::new();
    let target =
        RunTarget { id: "t".into(), name: "box".into(), python: "/usr/bin/python3".into(), ..Default::default() };
    let config = RunConfig {
        id: "main".into(),
        name: "main".into(),
        kind: "python".into(),
        command: "python3".into(),
        args: vec![env.project.join("src/main.py").to_string_lossy().into_owned()],
        cwd: None,
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let output: Arc<Mutex<String>> = Arc::default();
    let out = output.clone();
    let sink = Arc::new(Sink(Mutex::default()));
    let start = RemoteStart {
        session: env.session.clone(),
        target,
        root: env.project.clone(),
        remote_root: "/home/dev/demo".into(),
        sync: None,
        debug: None,
    };
    let info = runs.start(
        start,
        &config,
        sink.clone() as SharedSink,
        Box::new(move |chunk| match chunk {
            OutputChunk::Stdout { text } | OutputChunk::Stderr { text } | OutputChunk::System { text } => {
                out.lock().push_str(&text)
            }
        }),
    );
    assert!(runs.contains(info.id));
    for _ in 0..200 {
        if !sink.0.lock().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let events = sink.0.lock().clone();
    assert!(matches!(events.as_slice(), [IdeEvent::RunExited { code: Some(0), .. }]), "{events:?}");
    let text = output.lock().clone();
    assert!(text.contains("ran: cd /home/dev/demo && exec /usr/bin/python3 /home/dev/demo/src/main.py"), "{text}");
    assert!(text.contains("Process finished with exit code 0"), "{text}");
    assert!(!runs.list()[0].running);
}

/// 8 MiB is enough that a 100 ms pause on every SFTP packet cannot finish in 2 s.
/// `copy_stream` writes 64 KiB at a time and keeps at most 8 writes in flight, so a
/// cancel only waits out that window. The old upload sends ~256 KiB packets for the
/// whole buffer and never looks at the token.
const SLOW_BYTES: usize = 8 * 1024 * 1024;
const IO_DELAY: std::time::Duration = std::time::Duration::from_millis(100);
const CANCEL_LIMIT: std::time::Duration = std::time::Duration::from_secs(2);

struct Mapped {
    map: Mappings,
    exclude: Excludes,
}

impl Mapped {
    fn new(project: &std::path::Path) -> Self {
        let server = server();
        let settings = DeploymentSettings::default();
        Self { map: Mappings::new(&server, project, "/srv"), exclude: Excludes::new(&settings, &server, "/srv") }
    }

    fn deployment<'a>(&'a self, fs: &'a RemoteFs, cancel: CancellationToken) -> Deployment<'a> {
        Deployment {
            fs,
            map: &self.map,
            exclude: &self.exclude,
            preserve_time: true,
            skip_unchanged: false,
            writes: None,
            versions: None,
            cancel,
        }
    }
}

fn staged_under(dir: &std::path::Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".openidea-upload-") || name.starts_with(".openidea-download-") {
            out.push(entry.path().display().to_string());
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            out.extend(staged_under(&entry.path()));
        }
    }
    out
}

fn touch_mtime(path: &std::path::Path, secs: u64) {
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
}

fn mtime_secs(path: &std::path::Path) -> u64 {
    std::fs::metadata(path).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
}

async fn cancel_once_started(
    transfer: impl std::future::Future<Output = ide_remote::TransferReport>,
    started: impl Fn() -> bool,
    cancel: &CancellationToken,
) -> Result<ide_remote::TransferReport, tokio::time::error::Elapsed> {
    tokio::pin!(transfer);
    let watcher = async {
        let begin = std::time::Instant::now();
        loop {
            if started() {
                cancel.cancel();
                return;
            }
            if begin.elapsed() > std::time::Duration::from_secs(10) {
                panic!("transfer never reached the server");
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::pin!(watcher);
    tokio::select! {
        _ = &mut watcher => {}
        _ = &mut transfer => panic!("transfer finished before the server saw any bytes"),
    }
    tokio::time::timeout(CANCEL_LIMIT, transfer).await
}

#[tokio::test]
async fn sftp_stream_cancel_upload_keeps_the_remote_file() {
    let throttle = ide_ssh::testing::SftpThrottle::new(IO_DELAY, false);
    let env = env_throttled(|_| Arc::new(|_| (String::new(), 0)), throttle.clone()).await;
    let remote = env.server_root.join("srv/app/blob.bin");
    std::fs::create_dir_all(remote.parent().unwrap()).unwrap();
    std::fs::write(&remote, b"original-remote").unwrap();
    touch_mtime(&remote, 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&remote, std::fs::Permissions::from_mode(0o640)).unwrap();
    }
    let local = env.project.join("blob.bin");
    std::fs::write(&local, vec![b'u'; SLOW_BYTES]).unwrap();
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let cancel = CancellationToken::new();
    let mapped = Mapped::new(&env.project);
    let d = mapped.deployment(&fs, cancel.clone());
    let timed = cancel_once_started(
        d.upload(std::slice::from_ref(&local), &mut no_progress()),
        || throttle.writes() >= 1,
        &cancel,
    )
    .await;
    let body = std::fs::read(&remote).unwrap_or_default();
    let temps = staged_under(&env.server_root);
    assert!(
        timed.is_ok(),
        "cancelled upload still running after {} ms; remote bytes {}, temps {temps:?}",
        CANCEL_LIMIT.as_millis(),
        body.len()
    );
    let report = timed.unwrap();
    assert_eq!(body, b"original-remote");
    assert_eq!(mtime_secs(&remote), 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&remote).unwrap().permissions().mode() & 0o777, 0o640);
    }
    assert!(temps.is_empty(), "{temps:?}");
    assert_eq!((report.files, report.errors.len()), (0, 0), "{report:?}");
}

#[tokio::test]
async fn sftp_stream_failed_upload_leaves_no_truncated_target() {
    let throttle = ide_ssh::testing::SftpThrottle::new(std::time::Duration::ZERO, true);
    let env = env_throttled(|_| Arc::new(|_| (String::new(), 0)), throttle).await;
    let remote = env.server_root.join("srv/app/blob.bin");
    std::fs::create_dir_all(remote.parent().unwrap()).unwrap();
    std::fs::write(&remote, b"original-remote").unwrap();
    touch_mtime(&remote, 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&remote, std::fs::Permissions::from_mode(0o640)).unwrap();
    }
    let local = env.project.join("blob.bin");
    std::fs::write(&local, b"replacement-that-must-not-land").unwrap();
    let fresh = env.project.join("fresh.bin");
    std::fs::write(&fresh, b"brand-new").unwrap();
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let mapped = Mapped::new(&env.project);
    let d = mapped.deployment(&fs, CancellationToken::new());

    let report = d.upload(std::slice::from_ref(&local), &mut no_progress()).await;
    assert_eq!(report.files, 0, "{report:?}");
    assert_eq!(report.errors.len(), 1, "{report:?}");
    assert_eq!(std::fs::read(&remote).unwrap(), b"original-remote");
    assert_eq!(mtime_secs(&remote), 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&remote).unwrap().permissions().mode() & 0o777, 0o640);
    }

    let report = d.upload(std::slice::from_ref(&fresh), &mut no_progress()).await;
    assert_eq!(report.files, 0, "{report:?}");
    assert_eq!(report.errors.len(), 1, "{report:?}");
    assert!(!env.server_root.join("srv/app/fresh.bin").exists());
    assert!(staged_under(&env.server_root).is_empty(), "{:?}", staged_under(&env.server_root));
}

#[tokio::test]
async fn sftp_stream_cancel_download_keeps_the_local_file() {
    let throttle = ide_ssh::testing::SftpThrottle::new(IO_DELAY, false);
    let env = env_throttled(|_| Arc::new(|_| (String::new(), 0)), throttle.clone()).await;
    let remote = env.server_root.join("srv/app/down.bin");
    std::fs::create_dir_all(remote.parent().unwrap()).unwrap();
    std::fs::write(&remote, vec![b'd'; SLOW_BYTES]).unwrap();
    let local = env.project.join("down.bin");
    std::fs::write(&local, b"previous-local").unwrap();
    touch_mtime(&local, 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&local, std::fs::Permissions::from_mode(0o640)).unwrap();
    }
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let cancel = CancellationToken::new();
    let mapped = Mapped::new(&env.project);
    let d = mapped.deployment(&fs, cancel.clone());
    let timed = cancel_once_started(
        d.download(std::slice::from_ref(&local), &mut no_progress()),
        || throttle.reads() >= 1,
        &cancel,
    )
    .await;
    let body = std::fs::read(&local).unwrap_or_default();
    let temps = staged_under(&env.project);
    assert!(
        timed.is_ok(),
        "cancelled download still running after {} ms; local bytes {}, temps {temps:?}",
        CANCEL_LIMIT.as_millis(),
        body.len()
    );
    let report = timed.unwrap();
    assert_eq!(body, b"previous-local");
    assert_eq!(mtime_secs(&local), 1_600_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&local).unwrap().permissions().mode() & 0o777, 0o640);
    }
    assert!(temps.is_empty(), "{temps:?}");
    assert_eq!((report.files, report.errors.len()), (0, 0), "{report:?}");
}

#[tokio::test]
async fn sftp_stream_replace_keeps_mode_and_mtime() {
    let env = env().await;
    let remote = env.server_root.join("srv/app/blob.bin");
    std::fs::create_dir_all(remote.parent().unwrap()).unwrap();
    std::fs::write(&remote, b"old").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&remote, std::fs::Permissions::from_mode(0o640)).unwrap();
    }
    let local = env.project.join("blob.bin");
    std::fs::write(&local, b"new-content").unwrap();
    touch_mtime(&local, 1_700_000_000);
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let mapped = Mapped::new(&env.project);
    let d = mapped.deployment(&fs, CancellationToken::new());
    let report = d.upload(std::slice::from_ref(&local), &mut no_progress()).await;
    assert_eq!((report.files, report.errors.len()), (1, 0), "{report:?}");
    assert_eq!(std::fs::read(&remote).unwrap(), b"new-content");
    assert_eq!(mtime_secs(&remote), 1_700_000_000);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&remote).unwrap().permissions().mode() & 0o777, 0o640);
    }
    assert!(staged_under(&env.server_root).is_empty(), "{:?}", staged_under(&env.server_root));
}

#[cfg(unix)]
#[tokio::test]
async fn sftp_stream_upload_follows_a_remote_symlink() {
    let env = env().await;
    let dir = env.server_root.join("srv/app");
    std::fs::create_dir_all(&dir).unwrap();
    let real = dir.join("real.bin");
    std::fs::write(&real, b"through-link").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o604)).unwrap();
    }
    std::os::unix::fs::symlink("real.bin", dir.join("link.bin")).unwrap();
    let local = env.project.join("link.bin");
    std::fs::write(&local, b"replaced").unwrap();
    touch_mtime(&local, 1_700_000_000);
    let fs = RemoteFs::new(env.session.sftp().await.unwrap());
    let mapped = Mapped::new(&env.project);
    let d = mapped.deployment(&fs, CancellationToken::new());
    let report = d.upload(std::slice::from_ref(&local), &mut no_progress()).await;
    assert_eq!((report.files, report.errors.len()), (1, 0), "{report:?}");
    assert_eq!(std::fs::read_link(dir.join("link.bin")).unwrap(), std::path::PathBuf::from("real.bin"));
    assert_eq!(std::fs::read(&real).unwrap(), b"replaced");
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o604);
    }
    assert!(staged_under(&env.server_root).is_empty(), "{:?}", staged_under(&env.server_root));
}

fn relayed_container() -> ide_remote::devcontainer::Up {
    ide_remote::devcontainer::Up { container: "0123456789ab".into(), user: "dev".into(), folder: "/w".into() }
}

async fn ask_forwarded(port: u16) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    client.write_all(b"hello").await.unwrap();
    client.shutdown().await.unwrap();
    let mut answer = String::new();
    let answered = tokio::time::timeout(std::time::Duration::from_secs(20), client.read_to_string(&mut answer)).await;
    answered.unwrap().unwrap();
    answer
}

#[cfg(unix)]
#[tokio::test]
async fn container_forwards_share_the_hosts_socket_and_end_with_it() {
    use ide_remote::container_tunnel::{Exec, Tunnel};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let (env, dir) = (env().await, tempfile::tempdir().unwrap());
    let path = dir.path().join("forward.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    // Answers with everything it was sent.
    let host = tokio::spawn(async move {
        let mut open = tokio::task::JoinSet::new();
        while let Ok((mut socket, _)) = listener.accept().await {
            open.spawn(async move {
                let mut text = Vec::new();
                let _ = socket.read_to_end(&mut text).await;
                let _ = socket.write_all(&text).await;
            });
        }
    });
    let socket = path.to_str().unwrap().to_owned();
    let exec = Arc::new(Exec::over_ssh(env.session.clone(), "/opt/server", relayed_container(), socket).await);
    let tunnel = Tunnel::listen(exec, 0, "db", 5432).await.unwrap();
    let mut idle = Vec::new();
    for _ in 0..12 {
        idle.push(tokio::net::TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap());
    }
    let answers = (0..30).map(|_| ask_forwarded(tunnel.port())).collect::<tokio::task::JoinSet<_>>().join_all().await;
    assert_eq!(answers, vec!["db 5432\nhello"; 30]);
    host.abort();
    let _ = host.await;
    // The host's side is gone: nothing hangs, neither what was open nor what comes.
    let late = tokio::net::TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
    for mut client in [idle.remove(0), late] {
        let end = tokio::time::timeout(std::time::Duration::from_secs(20), client.read(&mut [0; 8])).await;
        assert_eq!(end.unwrap().unwrap_or(0), 0);
    }
    tunnel.close().await;
}

#[tokio::test]
async fn container_forwards_take_turns_where_the_ssh_server_opens_no_socket() {
    use ide_remote::container_tunnel::{Exec, Tunnel};
    use ide_remote::server_install::marked;

    // The login shell greets first, without a line end.
    let env = env_with(|_| Arc::new(|cmd| (format!("Welcome{}ran: {cmd}", marked("")), 0))).await;
    let socket = "/run/my user/forward.sock".to_owned();
    let exec = Arc::new(Exec::over_ssh(env.session.clone(), "/opt/server", relayed_container(), socket).await);
    let tunnel = Tunnel::listen(exec, 0, "db", 5432).await.unwrap();
    // More than run at once: the others wait for their turn.
    let answers = (0..12).map(|_| ask_forwarded(tunnel.port())).collect::<tokio::task::JoinSet<_>>();
    let ran = "ran: exec /opt/server --connect '/run/my user/forward.sock'";
    assert_eq!(answers.join_all().await, vec![ran; 12]);
    // Another window on this connection has all of them.
    let held = env.session.relays.acquire_many(ide_ssh::session::RELAYS as u32).await.unwrap();
    let mut waiting = std::pin::pin!(ask_forwarded(tunnel.port()));
    assert!(tokio::time::timeout(std::time::Duration::from_millis(300), &mut waiting).await.is_err());
    drop(held);
    assert_eq!(waiting.await, ran);
    tunnel.close().await;
}

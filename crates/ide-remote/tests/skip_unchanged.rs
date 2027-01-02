//! Uploads leave out the files the server already has with the same size and time, and send every
//! other one.

use ide_core::CancellationToken;
use ide_core::remote_settings::{DeploymentMapping, DeploymentServer, DeploymentType, SshAuth, SshConfiguration};
use ide_core::settings::Settings;
use ide_remote::{RemoteService, SyncAction, SyncStep, TransferReport};
use ide_ssh::testing::{SftpThrottle, StatusCode, sshd_with_throttle};
use ide_ssh::{SshFiles, SshManager};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, UNIX_EPOCH};

const KINDS: [DeploymentType; 2] = [DeploymentType::Local, DeploymentType::Sftp];

/// A project whose folder `output` is the server: as a local folder, or over SFTP under two names.
struct Site {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    service: RemoteService,
    settings: Settings,
    throttle: SftpThrottle,
    clock: AtomicU64,
}

impl Site {
    async fn new(kind: DeploymentType, files: &[(&str, &str)]) -> Self {
        Self::throttled(kind, files, SftpThrottle::default()).await
    }

    async fn throttled(kind: DeploymentType, files: &[(&str, &str)], throttle: SftpThrottle) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        let output = project.join("output");
        std::fs::create_dir_all(output.join("app")).unwrap();
        let known_hosts = tmp.path().join("known_hosts");
        let ssh = Arc::new(SshManager::with_files(tmp.path().join("secrets"), SshFiles { known_hosts, config: None }));
        let mut settings = Settings::default();
        let sftp = kind == DeploymentType::Sftp;
        if sftp {
            let port = sshd_with_throttle(output.clone(), Arc::new(|_| (String::new(), 1)), throttle.clone()).await;
            let named = |host: &str| SshConfiguration {
                id: host.into(),
                host: host.into(),
                port: Some(port),
                user: "dev".into(),
                auth: SshAuth::Password,
                ..Default::default()
            };
            ssh.set_configs(vec![named("127.0.0.1"), named("localhost")]);
            for id in ["127.0.0.1", "localhost"] {
                ssh.set_secret(id, Some("secret".into()), false).unwrap();
                if ssh.session(id).await.is_err() {
                    ssh.trust_host(id).await.unwrap();
                }
            }
        }
        for host in ["127.0.0.1", "localhost"] {
            settings.deployment.servers.push(DeploymentServer {
                id: host.into(),
                kind,
                ssh_config: host.into(),
                root_path: if sftp { "/".into() } else { output.to_string_lossy().into_owned() },
                mappings: vec![DeploymentMapping {
                    local: "src".into(),
                    deployment: "app".into(),
                    ..Default::default()
                }],
                ..Default::default()
            });
        }
        settings.deployment.default_server = "127.0.0.1".into();
        let service = RemoteService::new(ssh, tmp.path().join("cache"));
        let site = Self { _tmp: tmp, project, service, settings, throttle, clock: AtomicU64::new(1_700_000_000) };
        for (name, text) in files {
            site.write(name, text);
        }
        site
    }

    /// Saves a project file, some seconds after the save before.
    fn write(&self, name: &str, text: &str) {
        let path = self.local(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        let time = UNIX_EPOCH + Duration::from_secs(self.clock.fetch_add(10, Ordering::SeqCst));
        std::fs::File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
    }

    fn local(&self, name: &str) -> PathBuf {
        self.project.join("src").join(name)
    }

    fn remote(&self, name: &str) -> PathBuf {
        self.project.join("output/app").join(name)
    }

    fn deployed(&self, name: &str) -> String {
        std::fs::read_to_string(self.remote(name)).unwrap_or_default()
    }

    async fn upload_to(&self, settings: &Settings, server: Option<&str>, name: &str) -> TransferReport {
        let paths = [self.local(name)];
        let cancel = CancellationToken::new();
        self.service.upload(settings, &self.project, server, &paths, cancel, &mut |_, _, _| {}).await.unwrap()
    }

    /// Uploads the folder and returns what was sent.
    async fn upload_with(&self, settings: &Settings) -> Vec<String> {
        let mut report = self.upload_to(settings, None, "").await;
        assert!(report.errors.is_empty(), "{report:?}");
        assert_eq!(report.files as usize, report.uploaded.len());
        report.uploaded.sort();
        report.uploaded
    }

    async fn upload(&self) -> Vec<String> {
        self.upload_with(&self.settings).await
    }

    async fn sync(&self, path: &str, action: SyncAction) -> TransferReport {
        let mut settings = self.settings.clone();
        settings.deployment.servers[0].mappings = vec![DeploymentMapping::default()];
        let steps = [SyncStep { path: path.into(), action }];
        let cancel = CancellationToken::new();
        self.service.sync(&settings, &self.project, None, &steps, cancel, &mut |_, _, _| {}).await.unwrap()
    }
}

#[tokio::test]
async fn sends_only_what_differs() {
    for kind in KINDS {
        let site = Site::new(kind, &[("a", "a"), ("b", "b"), ("sub/c", "c"), ("empty", "")]).await;
        assert_eq!(site.upload().await.len(), 4);
        let report = site.upload_to(&site.settings, None, "").await;
        assert_eq!((report.files, report.skipped, report.unchanged.len()), (0, 0, 4), "{report:?}");
        site.write("a", "A");
        site.write("new", "new");
        assert_eq!(site.upload().await, ["src/a", "src/new"]);
        assert_eq!((site.deployed("a"), site.deployed("new")), ("A".into(), "new".into()));
        assert_eq!(site.upload().await.len(), 0);

        let mut all = site.settings.clone();
        all.deployment.overwrite_up_to_date = true;
        assert_eq!(site.upload_with(&all).await.len(), 5);
        let mut no_times = site.settings.clone();
        no_times.deployment.preserve_timestamps = false;
        let asked = site.throttle.stats();
        assert_eq!(site.upload_with(&no_times).await.len(), 5);
        assert_eq!(site.throttle.stats(), asked, "nothing to compare, nothing to ask");
    }
}

#[tokio::test]
async fn a_copy_that_is_gone_or_changed_is_sent_whoever_did_it() {
    for kind in KINDS {
        let site = Site::new(kind, &[("a", "AAA"), ("b", "b")]).await;
        site.upload().await;
        let remote = site.remote("a");
        let repaired = async |what: &str| {
            assert_eq!(site.upload().await, ["src/a"], "{what}");
            assert_eq!(site.deployed("a"), "AAA", "{what}");
        };

        std::fs::remove_file(&remote).unwrap();
        repaired("deleted in the project tree").await;
        std::fs::rename(&remote, site.remote("a.bak")).unwrap();
        repaired("renamed in the project tree").await;
        assert_eq!(site.sync("output/app/a", SyncAction::DeleteLocal).await.files, 1);
        repaired("Delete Local in Sync").await;
        std::fs::write(&remote, "BBB").unwrap();
        repaired("changed by somebody else, the same size").await;
        std::fs::write(&remote, "AAA and more").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&remote)
            .unwrap()
            .set_modified(std::fs::metadata(site.local("a")).unwrap().modified().unwrap())
            .unwrap();
        repaired("changed by somebody else, the same time").await;
    }
}

#[tokio::test]
async fn other_names_of_the_same_file_are_no_trap() {
    let site = Site::new(DeploymentType::Sftp, &[("a", "AAA")]).await;
    site.upload().await;
    site.write("a", "BBB");
    assert_eq!(site.upload_to(&site.settings, Some("localhost"), "a").await.files, 1);
    site.write("a", "AAA");
    assert_eq!(site.upload().await, ["src/a"]);
    let connection = ide_remote::service::connection(&site.settings.deployment.servers[1]);
    site.service.remote_delete(&connection, "/app/a").await.unwrap();
    assert_eq!(site.upload().await, ["src/a"]);
    assert_eq!(site.deployed("a"), "AAA");

    // Two project files that are one file there, as on a server that ignores case.
    #[cfg(target_os = "linux")]
    {
        std::os::unix::fs::symlink("a", site.remote("A")).unwrap();
        std::fs::remove_file(site.local("a")).unwrap();
        site.write("A", "BBB");
        assert_eq!(site.upload_to(&site.settings, None, "A").await.files, 1);
        site.write("a", "AAA");
        assert_eq!(site.upload_to(&site.settings, None, "a").await.files, 1);
        assert_eq!(site.upload_to(&site.settings, None, "A").await.files, 1);
        assert_eq!(site.deployed("a"), "BBB");
    }
}

#[tokio::test]
async fn no_answer_means_send() {
    for refusal in [StatusCode::PermissionDenied, StatusCode::Failure] {
        let site = Site::new(DeploymentType::Sftp, &[("a", "a"), ("b", "b")]).await;
        site.upload().await;
        *site.throttle.stat_refusal().await = Some(refusal);
        let asked = site.throttle.stats();
        assert_eq!(site.upload().await.len(), 2, "{refusal:?}");
        assert_eq!(site.throttle.stats() - asked, 2, "one question for each file");
        *site.throttle.stat_refusal().await = None;
        assert_eq!(site.upload().await.len(), 0);
    }
}

#[tokio::test]
async fn a_save_while_the_server_is_asked_is_sent() {
    let site = Site::new(DeploymentType::Sftp, &[("a", "AAA")]).await;
    site.upload().await;
    let (held, asked) = (site.throttle.stat_refusal().await, site.throttle.stats());
    let save = async {
        while site.throttle.stats() == asked {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        site.write("a", "much longer");
        drop(held);
    };
    let (sent, ()) = tokio::join!(site.upload(), save);
    assert_eq!((sent.len(), site.deployed("a").as_str()), (1, "much longer"));
}

/// The old content must not get the time of the new one.
#[tokio::test]
async fn a_save_during_the_upload_is_sent_by_the_next_one() {
    let throttle = SftpThrottle::new(Duration::from_millis(300), false);
    let site = Site::throttled(DeploymentType::Sftp, &[("a", "AAA")], throttle).await;
    let save = async {
        while site.throttle.writes() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        site.write("a", "BBB");
    };
    let (sent, ()) = tokio::join!(site.upload(), save);
    assert_eq!((sent.len(), site.deployed("a").as_str()), (1, "AAA"));
    assert_eq!(site.upload().await, ["src/a"]);
    assert_eq!(site.deployed("a"), "BBB");
}

/// Two saves within a second can have the same size and time.
#[tokio::test]
async fn a_file_saved_just_now_is_sent() {
    for kind in KINDS {
        let site = Site::new(kind, &[("a", "1")]).await;
        let save = |text: &str, time| {
            std::fs::write(site.local("a"), text).unwrap();
            std::fs::File::options().write(true).open(site.local("a")).unwrap().set_modified(time).unwrap();
        };
        let now = std::time::SystemTime::now();
        save("1", now);
        site.upload().await;
        save("2", now);
        assert_eq!(site.upload().await, ["src/a"]);
        assert_eq!(site.deployed("a"), "2");
    }
}

/// Only an upload to a local folder carries the permissions over to an existing file.
#[cfg(unix)]
#[tokio::test]
async fn changed_permissions_count_where_an_upload_carries_them() {
    use std::os::unix::fs::PermissionsExt;
    for (kind, sent) in [(DeploymentType::Local, 1), (DeploymentType::Sftp, 0)] {
        let site = Site::new(kind, &[("run.sh", "#!/bin/sh")]).await;
        site.upload().await;
        std::fs::set_permissions(site.local("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(site.upload().await.len(), sent);
        assert_eq!(site.upload().await.len(), 0);
        let mode = std::fs::metadata(site.remote("run.sh")).unwrap().permissions().mode();
        assert_eq!(mode & 0o111 != 0, sent == 1);
    }
}

#[tokio::test]
async fn sync_sends_what_was_chosen_and_a_file_is_never_its_own_copy() {
    let site = Site::new(DeploymentType::Local, &[("a", "a")]).await;
    let report = site.sync("src/a", SyncAction::Upload).await;
    assert_eq!((report.files, site.sync("src/a", SyncAction::Upload).await.files), (1, 1));

    let mut itself = site.settings.clone();
    itself.deployment.servers[0].root_path = site.project.to_string_lossy().into_owned();
    itself.deployment.servers[0].mappings[0].deployment = "src".into();
    let report = site.upload_to(&itself, None, "a").await;
    assert_eq!((report.errors.len(), report.unchanged.len()), (1, 0), "{report:?}");
}

/// It compares contents, so it also finds a change that kept the size and the time.
#[tokio::test]
async fn the_overwrite_warning_still_sees_every_file() {
    for kind in KINDS {
        let mut site = Site::new(kind, &[("a", "AAA")]).await;
        site.settings.deployment.warn_on_overwrite = true;
        assert_eq!(site.upload().await, ["src/a"]);
        assert_eq!(site.upload().await, ["src/a"]);
        let remote = std::fs::File::options().write(true).open(site.remote("a")).unwrap();
        let time = remote.metadata().unwrap().modified().unwrap();
        std::io::Write::write_all(&mut &remote, b"CCC").unwrap();
        remote.set_modified(time).unwrap();
        let report = site.upload_to(&site.settings, None, "a").await;
        assert_eq!((report.files, report.conflicts.len(), report.unchanged.len()), (0, 1, 0), "{report:?}");
        assert_eq!(site.deployed("a"), "CCC");
    }
}

/// Their temporary copies can be equally old and long.
#[tokio::test]
async fn a_chosen_revision_is_always_sent() {
    for kind in KINDS {
        let site = Site::new(kind, &[("a", "now"), ("old", "OLD"), ("new", "NEW")]).await;
        let time = std::fs::metadata(site.local("old")).unwrap().modified().unwrap();
        std::fs::File::options().write(true).open(site.local("new")).unwrap().set_modified(time).unwrap();
        for (content, text) in [("old", "OLD"), ("new", "NEW")] {
            let files = [(site.local("a"), site.local(content))];
            let (report, cancel) = (TransferReport::default(), CancellationToken::new());
            let sent = site
                .service
                .upload_contents(&site.settings, &site.project, None, &files, report, cancel, &mut |_, _, _| {})
                .await
                .unwrap();
            assert_eq!((sent.uploaded.len(), site.deployed("a").as_str()), (1, text));
        }
    }
}

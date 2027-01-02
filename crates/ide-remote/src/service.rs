//! Deployment over SFTP, FTP or local folders, and SSH run targets.
//! Shared by IPC commands and project save/delete hooks.

use crate::deploy::{Deployment, FileStamp, SyncEntry, SyncStatus, SyncStep, TransferError, TransferReport, status};
use crate::local_writes::LocalWrites;
use crate::mapping::{Excludes, Mappings, ResolvedMapping, posix};
use crate::target::{
    DEBUG_PARAM, PROBE_NO_FOLDER, RemoteDebug, RemoteRuns, RemoteStart, SyncFn, debug_interpreter, debugpy_probe,
    remote_command, rewrite_external_classpath, ssh_debug_command, ssh_node_debug_command,
};
use crate::versions::Versions;
use ide_core::event::DeploymentConflict;
use ide_core::remote_settings::{AutoUpload, DeploymentServer, DeploymentType, RunTarget};
use ide_core::settings::Settings;
use ide_core::{CancellationToken, IdeError, IdeResult, SharedSink};
use ide_run::{OutputChunk, RunConfig, RunInfo};
use ide_ssh::sftp::{join, mtime_of};
use ide_ssh::{FsConnection, RemoteEntry, RemoteFs, SshManager};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

/// Desktop-installed opener turning a paired iroh P2P host id into a [`RemoteFs`].
pub type IrohFsOpener = Arc<dyn Fn(&str) -> Pin<Box<dyn Future<Output = IdeResult<RemoteFs>> + Send>> + Send + Sync>;

/// Progress of a transfer: (project-relative path, index, total).
pub type Progress<'a> = &'a mut (dyn FnMut(&str, usize, usize) + Send);

/// A remote file opened for editing (a local copy uploaded back on save).
#[derive(Debug, Clone)]
struct RemoteEdit {
    connection: FsConnection,
    remote: String,
}

/// Where a local file is deployed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeployedPath {
    pub server: String,
    pub remote_path: String,
    pub web_url: Option<String>,
}

/// Resolved root and project mappings of the Remote Host browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DeploymentRoot {
    pub root: String,
    pub mappings: Vec<ResolvedMapping>,
}

pub struct RemoteService {
    ssh: Arc<SshManager>,
    iroh_fs: OnceLock<IrohFsOpener>,
    /// Local copies of remote files, separated by filesystem connection.
    cache: PathBuf,
    edits: Mutex<HashMap<PathBuf, RemoteEdit>>,
    writes: LocalWrites,
    version_locks: [tokio::sync::Mutex<()>; 64],
    pub runs: RemoteRuns,
}

/// The deployment server `id`, or the default one.
pub fn server(settings: &Settings, id: Option<&str>) -> IdeResult<DeploymentServer> {
    let d = &settings.deployment;
    let id = id.filter(|s| !s.is_empty()).unwrap_or(&d.default_server);
    if id.is_empty() {
        return Err(IdeError::invalid("no default deployment server (Settings › Deployment)"));
    }
    d.servers
        .iter()
        .find(|s| s.id == id)
        .cloned()
        .ok_or_else(|| IdeError::not_found(format!("no deployment server {id}")))
}

/// The servers automatic upload goes to: the default server, or each server of the default group.
/// Servers that no longer exist are left out, so a stale default uploads nothing.
pub fn default_targets(settings: &Settings) -> Vec<String> {
    let d = &settings.deployment;
    let ids = match d.groups.iter().find(|g| g.id == d.default_server) {
        Some(group) => group.servers.as_slice(),
        None => std::slice::from_ref(&d.default_server),
    };
    ids.iter().filter(|id| d.servers.iter().any(|s| &s.id == *id)).cloned().collect()
}

/// One report for transfers to several servers, failures named after their server.
fn merge_reports(reports: Vec<(String, IdeResult<TransferReport>)>) -> IdeResult<TransferReport> {
    if let [(_, _)] = reports.as_slice() {
        return reports.into_iter().next().map(|(_, r)| r).unwrap_or_else(|| Ok(TransferReport::default()));
    }
    let mut out = TransferReport::default();
    for (server, report) in reports {
        match report {
            Ok(r) => {
                out.files += r.files;
                out.skipped += r.skipped;
                out.conflicts.extend(r.conflicts);
                out.errors.extend(
                    r.errors.into_iter().map(|e| TransferError { message: format!("{server}: {}", e.message), ..e }),
                );
            }
            Err(e) => {
                out.errors.push(TransferError { path: String::new(), message: format!("{server}: {}", e.message) })
            }
        }
    }
    Ok(out)
}

pub fn run_target(settings: &Settings, id: &str) -> IdeResult<RunTarget> {
    settings
        .run_targets
        .iter()
        .find(|t| t.id == id)
        .cloned()
        .ok_or_else(|| IdeError::not_found(format!("no run target {id} (Settings › Run Targets)")))
}

impl RemoteService {
    pub fn new(ssh: Arc<SshManager>, cache: PathBuf) -> Self {
        Self {
            ssh,
            iroh_fs: OnceLock::new(),
            cache,
            edits: Mutex::default(),
            writes: LocalWrites::default(),
            version_locks: std::array::from_fn(|_| tokio::sync::Mutex::new(())),
            runs: RemoteRuns::new(),
        }
    }

    /// Registers the desktop iroh P2P filesystem opener for [`FsConnection::Iroh`].
    pub fn set_iroh_fs(&self, opener: IrohFsOpener) {
        let _ = self.iroh_fs.set(opener);
    }

    async fn fs(&self, connection: &FsConnection) -> IdeResult<RemoteFs> {
        self.fs_with(connection, None).await
    }

    /// Like [`Self::fs`], with an FTP password typed but not saved yet (`None`: the saved one).
    async fn fs_with(&self, connection: &FsConnection, password: Option<String>) -> IdeResult<RemoteFs> {
        match connection {
            FsConnection::Local => Ok(RemoteFs::Local),
            FsConnection::Sftp { ssh } => {
                if ssh.is_empty() {
                    return Err(IdeError::invalid("the deployment server has no SSH configuration"));
                }
                let session = self.ssh.session(ssh).await?;
                Ok(RemoteFs::new(session.sftp().await?).with_shell(session))
            }
            FsConnection::Ftp { server, secure, ftp } => {
                let password = password.or_else(|| self.ssh.password(&ide_ssh::ftp::secret_key(server)));
                Ok(RemoteFs::Ftp(ide_ssh::ftp::FtpFs::connect(ftp, *secure, password).await?))
            }
            FsConnection::Iroh { host } => {
                if host.is_empty() {
                    return Err(IdeError::invalid("the connection has no P2P host"));
                }
                let opener = self.iroh_fs.get().ok_or_else(|| {
                    IdeError::unavailable("P2P filesystem access is only available from OpenIDEA Desktop")
                })?;
                opener(host).await
            }
        }
    }

    pub async fn test_connection(&self, connection: &FsConnection, path: &str) -> IdeResult<()> {
        self.test_connection_with(connection, path, None).await
    }

    /// Tests `connection` with an FTP password the settings have not saved yet.
    pub async fn test_connection_with(
        &self,
        connection: &FsConnection,
        path: &str,
        password: Option<String>,
    ) -> IdeResult<()> {
        let fs = self.fs_with(connection, password).await?;
        let result = fs.test(path).await;
        fs.close().await;
        result
    }

    /// Runs `f` with a [`Deployment`] on `server`.
    async fn with_deployment<T>(
        &self,
        settings: &Settings,
        root: &Path,
        server: &DeploymentServer,
        cancel: CancellationToken,
        f: impl AsyncFnOnce(&Deployment<'_>) -> T,
    ) -> IdeResult<T> {
        let fs = self.fs(&connection(server)).await?;
        let remote_root = match fs.resolve(&server.root_path).await {
            Ok(r) => r,
            Err(e) => {
                fs.close().await;
                return Err(e);
            }
        };
        let map = Mappings::new(server, root, &remote_root);
        let exclude = Excludes::new(&settings.deployment, server, &remote_root).with_project(root);
        let d = Deployment {
            fs: &fs,
            map: &map,
            exclude: &exclude,
            preserve_time: settings.deployment.preserve_timestamps,
            // The overwrite warning compares contents, so it has to see every file.
            skip_unchanged: settings.deployment.preserve_timestamps
                && !settings.deployment.overwrite_up_to_date
                && !settings.deployment.warn_on_overwrite,
            versions: settings.deployment.warn_on_overwrite.then(|| Versions {
                cache: &self.cache,
                server: &server.id,
                locks: &self.version_locks,
            }),
            writes: Some(&self.writes),
            cancel,
        };
        let out = f(&d).await;
        fs.close().await;
        Ok(out)
    }

    pub async fn upload(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        paths: &[PathBuf],
        cancel: CancellationToken,
        progress: Progress<'_>,
    ) -> IdeResult<TransferReport> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, cancel, async |d| d.upload(paths, progress).await).await
    }

    /// Retry only the conflicting file, checking that the reviewed version is still current.
    pub async fn overwrite(
        &self,
        settings: &Settings,
        root: &Path,
        conflict: &DeploymentConflict,
        content: &Path,
        cancel: CancellationToken,
    ) -> IdeResult<TransferReport> {
        let server = server(settings, Some(&conflict.server))?;
        self.with_deployment(settings, root, &server, cancel, async |d| d.overwrite(conflict, content).await).await?
    }

    /// [`Self::upload`] of files whose content is read from another place: `(project file, content)`.
    /// `report` holds what the caller already left out.
    #[allow(clippy::too_many_arguments)]
    pub async fn upload_contents(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        files: &[(PathBuf, PathBuf)],
        report: TransferReport,
        cancel: CancellationToken,
        progress: Progress<'_>,
    ) -> IdeResult<TransferReport> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, cancel, async |d| {
            d.upload_contents(files, report, progress).await
        })
        .await
    }

    pub async fn download(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        paths: &[PathBuf],
        cancel: CancellationToken,
        progress: Progress<'_>,
    ) -> IdeResult<TransferReport> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, cancel, async |d| d.download(paths, progress).await).await
    }

    pub async fn delete_remote(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        paths: &[PathBuf],
    ) -> IdeResult<TransferReport> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, CancellationToken::new(), async |d| d.delete_remote(paths).await)
            .await
    }

    pub async fn compare(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        path: &Path,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<SyncEntry>> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, cancel, async |d| d.compare(path).await).await?
    }

    pub async fn sync(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        steps: &[SyncStep],
        cancel: CancellationToken,
        progress: Progress<'_>,
    ) -> IdeResult<TransferReport> {
        let server = server(settings, server_id)?;
        self.with_deployment(settings, root, &server, cancel, async |d| d.apply(steps, progress).await).await
    }

    /// Where `path` is deployed on `server_id` (or the default server).
    pub async fn deployed(
        &self,
        settings: &Settings,
        root: &Path,
        server_id: Option<&str>,
        path: &Path,
    ) -> IdeResult<Option<DeployedPath>> {
        let server = server(settings, server_id)?;
        let name = server.name.clone();
        self.with_deployment(settings, root, &server, CancellationToken::new(), async |d| {
            d.map.remote(path).map(|remote_path| DeployedPath {
                server: name,
                remote_path,
                web_url: d.map.web_url(path),
            })
        })
        .await
    }

    // --- Remote Host browser -------------------------------------------------------

    /// The server root of `server_id`, resolved on the host.
    pub async fn server_root(&self, settings: &Settings, server_id: &str) -> IdeResult<String> {
        let server = server(settings, Some(server_id))?;
        let fs = self.fs(&connection(&server)).await?;
        let r = fs.resolve(&server.root_path).await;
        fs.close().await;
        r
    }

    pub async fn server_info(
        &self,
        settings: &Settings,
        project_root: Option<&Path>,
        server_id: &str,
    ) -> IdeResult<DeploymentRoot> {
        let root = self.server_root(settings, server_id).await?;
        let server = server(settings, Some(server_id))?;
        let mappings = project_root.map(|p| Mappings::new(&server, p, &root).resolved()).unwrap_or_default();
        Ok(DeploymentRoot { root, mappings })
    }

    pub async fn list(&self, connection: &FsConnection, path: &str) -> IdeResult<Vec<RemoteEntry>> {
        let fs = self.fs(connection).await?;
        let r = async { fs.list(&fs.resolve(path).await?).await }.await;
        fs.close().await;
        r
    }

    /// Downloads a remote file for editing; saving the copy uploads it back.
    pub async fn open_remote(&self, connection: &FsConnection, remote: &str) -> IdeResult<PathBuf> {
        let rel = remote
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".." && *s != ".")
            .fold(PathBuf::new(), |p, s| p.join(s.replace('%', "%25").replace(':', "%3A").replace('\\', "%5C")));
        let local = self.cache.join(sanitize(&cache_key(connection))).join(rel);
        let fs = self.fs(connection).await?;
        let r = fs.download(remote, &local).await;
        fs.close().await;
        r?;
        self.edits
            .lock()
            .insert(local.clone(), RemoteEdit { connection: connection.clone(), remote: remote.to_owned() });
        Ok(local)
    }

    /// Reads a remote file into memory up to `max_bytes` without touching the edit cache or
    /// any pending save upload.
    pub async fn read_remote(&self, connection: &FsConnection, remote: &str, max_bytes: u64) -> IdeResult<Vec<u8>> {
        let fs = self.fs(connection).await?;
        let r = fs.read_bounded(remote, max_bytes).await;
        fs.close().await;
        r
    }

    /// The remote file a local copy stands for.
    pub fn remote_of(&self, local: &Path) -> Option<(FsConnection, String)> {
        self.edits.lock().get(local).map(|e| (e.connection.clone(), e.remote.clone()))
    }

    pub async fn remote_delete(&self, connection: &FsConnection, remote: &str) -> IdeResult<()> {
        let fs = self.fs(connection).await?;
        let r = fs.remove(remote).await;
        fs.close().await;
        r
    }

    pub async fn remote_mkdir(&self, connection: &FsConnection, remote: &str) -> IdeResult<()> {
        let fs = self.fs(connection).await?;
        let r = fs.mkdir_all(remote).await;
        fs.close().await;
        r
    }

    pub async fn remote_rename(&self, connection: &FsConnection, from: &str, to: &str) -> IdeResult<()> {
        let fs = self.fs(connection).await?;
        let r = fs.rename(from, to).await;
        fs.close().await;
        r
    }

    /// Resolves `path` (`~`, `~/…`, or absolute) on `connection` to an absolute remote path.
    pub async fn resolve_path(&self, connection: &FsConnection, path: &str) -> IdeResult<String> {
        let fs = self.fs(connection).await?;
        let r = fs.resolve(path).await;
        fs.close().await;
        r
    }

    /// Remote Host › Download to…: `remotes` (folders recursively) into the local folder `dir`,
    /// each under its own name, without the server path above it. Existing files are replaced.
    pub async fn download_into(
        &self,
        connection: &FsConnection,
        remotes: &[String],
        dir: &Path,
        cancel: &CancellationToken,
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> IdeResult<TransferReport> {
        let fs = self.fs(connection).await?;
        let r = download_into(&fs, remotes, dir, cancel, progress).await;
        fs.close().await;
        r
    }

    /// Downloads one remote file or folder directly to the exact local destination `dest`
    /// (for OS file-promise drags where Finder picks the final path, including collision renames).
    pub async fn download_entry_to(
        &self,
        connection: &FsConnection,
        remote: &str,
        dest: &Path,
        cancel: &CancellationToken,
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> IdeResult<TransferReport> {
        let fs = self.fs(connection).await?;
        let r = download_entry_to(&fs, remote, dest, cancel, progress).await;
        fs.close().await;
        r
    }

    /// Remote Host uploads into a chosen folder, without deployment mappings.
    pub async fn upload_into(
        &self,
        connection: &FsConnection,
        paths: &[PathBuf],
        directory: &str,
        replace: bool,
        cancel: &CancellationToken,
        progress: Progress<'_>,
    ) -> IdeResult<TransferReport> {
        let fs = self.fs(connection).await?;
        let result = crate::upload::upload_into(&fs, paths, directory, replace, cancel, progress).await;
        fs.close().await;
        result
    }

    // --- save hook -----------------------------------------------------------------

    /// After a document save: uploads a remote file's copy, or (automatic upload)
    /// the file to the default server. `None` when nothing applies.
    pub async fn on_saved(&self, settings: &Settings, root: &Path, path: &Path) -> Option<IdeResult<TransferReport>> {
        if let Some((config, remote)) = self.remote_of(path) {
            let r = async {
                let fs = self.fs(&config).await?;
                let r = fs.upload(path, &remote, false).await;
                fs.close().await;
                r.map(|()| TransferReport { files: 1, ..Default::default() })
            }
            .await;
            return Some(r);
        }
        let targets = default_targets(settings);
        if settings.deployment.auto_upload == AutoUpload::Never || targets.is_empty() || !path.starts_with(root) {
            return None;
        }
        Some(self.upload_to_defaults(settings, root, targets, &[path.to_path_buf()]).await)
    }

    async fn upload_to_defaults(
        &self,
        settings: &Settings,
        root: &Path,
        targets: Vec<String>,
        paths: &[PathBuf],
    ) -> IdeResult<TransferReport> {
        let mut reports = Vec::new();
        for id in targets {
            let r = self.upload(settings, root, Some(&id), paths, CancellationToken::new(), &mut |_, _, _| {}).await;
            reports.push((id, r));
        }
        merge_reports(reports)
    }

    /// The IDE just saved `path`: the watcher's report of that write is not an external change.
    pub fn note_saved(&self, path: &Path) {
        self.writes.finish(path);
    }

    /// Whether changes made outside the IDE are uploaded (automatic upload set to Always).
    pub fn uploads_external(settings: &Settings) -> bool {
        settings.deployment.auto_upload == AutoUpload::Always && !default_targets(settings).is_empty()
    }

    /// After the files `paths` changed on disk: uploads those the IDE did not write itself. Files
    /// that change during an upload go together in the next one. `None` when nothing applies.
    pub async fn on_external(
        &self,
        settings: &Settings,
        root: &Path,
        paths: &[PathBuf],
    ) -> Option<IdeResult<TransferReport>> {
        if !Self::uploads_external(settings) {
            return None;
        }
        // A local deployment folder inside the project: its files are uploads themselves.
        let deployed: Vec<PathBuf> = default_targets(settings)
            .iter()
            .filter_map(|id| server(settings, Some(id)).ok())
            .filter(|server| server.kind == DeploymentType::Local && !server.root_path.is_empty())
            .map(|server| PathBuf::from(&server.root_path))
            .filter(|folder| folder != root && folder.starts_with(root))
            .collect();
        let changed: Vec<PathBuf> =
            paths.iter().filter(|path| !deployed.iter().any(|folder| path.starts_with(folder))).cloned().collect();
        self.writes.add_pending(root, &changed);
        let _uploading = self.writes.uploading.lock().await;
        let paths = self.writes.take_pending(root);
        if paths.is_empty() {
            return None;
        }
        Some(self.upload_to_defaults(settings, root, default_targets(settings), &paths).await)
    }

    /// After files were deleted locally: their remote copies too (automatic upload + Delete remote files).
    pub async fn on_deleted(
        &self,
        settings: &Settings,
        root: &Path,
        paths: &[PathBuf],
    ) -> Option<IdeResult<TransferReport>> {
        let d = &settings.deployment;
        let targets = default_targets(settings);
        if d.auto_upload == AutoUpload::Never || !d.delete_remote || targets.is_empty() {
            return None;
        }
        let mut reports = Vec::new();
        for id in targets {
            let r = self.delete_remote(settings, root, Some(&id), paths).await;
            reports.push((id, r));
        }
        Some(merge_reports(reports))
    }

    // --- run targets ---------------------------------------------------------------

    /// Starts `config` on its run target.
    /// `debugpy_lib`: the IDE's debugpy (the folder holding the `debugpy` package), uploaded for
    /// a debug run when the target's interpreter has none.
    pub async fn run(
        &self,
        settings: &Settings,
        root: &Path,
        config: &RunConfig,
        debugpy_lib: Option<&Path>,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> IdeResult<RunInfo> {
        let target_id = config.extras.target.as_deref().unwrap_or_default();
        let target = run_target(settings, target_id)?;
        if target.kind != ide_core::remote_settings::RunTargetKind::Ssh {
            return Err(IdeError::internal("container and WSL run targets start as local runs"));
        }
        let session = self.ssh.session(&target.ssh_config).await?;
        let fs = RemoteFs::new(session.sftp().await?).with_shell(session.clone());
        let folder = if target.project_root.trim().is_empty() {
            format!(
                "~/{}",
                root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into())
            )
        } else {
            target.project_root.clone()
        };
        let remote_root = fs.resolve(&folder).await;
        let remote_root = match remote_root {
            Ok(r) => r,
            Err(e) => {
                fs.close().await;
                return Err(e);
            }
        };
        // #2641: the resolved `-cp` may reference jars outside the project root
        // (`~/.m2`), which deployment sync never uploads. Mirror them under the
        // deployment and rewrite the command onto the remote copies. Entries inside
        // the project root are untouched: `target_command` maps those already.
        let (args, libraries) = rewrite_external_classpath(&config.args, root, &remote_root);
        let mut config = config.clone();
        config.args = args;
        for (local, _) in &libraries {
            if !local.exists() {
                fs.close().await;
                return Err(IdeError::invalid(format!(
                    "cannot run on '{}': classpath entry {} does not exist on this machine; \
                     package the application (for example `mvn package`) or fix the launch classpath",
                    target.name,
                    local.display()
                )));
            }
        }
        let (debug, upload) = if config.extras.params.get(DEBUG_PARAM).is_some_and(|v| v == "true") {
            match prepare_debug(&session, &fs, &target, &config, root, &remote_root, debugpy_lib).await {
                Ok((debug, upload)) => (Some(debug), upload),
                Err(e) => {
                    fs.close().await;
                    return Err(e);
                }
            }
        } else {
            (None, None)
        };
        let sync: Option<SyncFn> = if target.sync_before_run {
            let deployment = settings.deployment.clone();
            let root = root.to_path_buf();
            let remote_root = remote_root.clone();
            let preserve_time = settings.deployment.preserve_timestamps;
            Some(Box::new(move |out| {
                Box::pin(async move {
                    let server = DeploymentServer { root_path: remote_root.clone(), ..Default::default() };
                    let map = Mappings::new(&server, &root, &remote_root);
                    let exclude = Excludes::new(&deployment, &server, &remote_root).with_project(&root);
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
                    let started = std::time::Instant::now();
                    out(OutputChunk::System { text: format!("Comparing project files with {remote_root}...\n") });
                    let mut progress = |_: &str, _: usize, _: usize| {};
                    let report = d.push_changes(&root, &mut progress).await;
                    if report.is_ok() && !libraries.is_empty() {
                        out(OutputChunk::System {
                            text: format!("Checking {} external classpath entries...\n", libraries.len()),
                        });
                    }
                    let synced = match &report {
                        Ok(_) => sync_external_libraries(&fs, &libraries, preserve_time).await,
                        Err(_) => Ok(0),
                    };
                    fs.close().await;
                    let report = report?;
                    out(OutputChunk::System {
                        text: format!(
                            "Uploaded {} changed file(s) to {remote_root} in {:.1}s\n",
                            report.files,
                            started.elapsed().as_secs_f64()
                        ),
                    });
                    match report.errors.first() {
                        Some(e) => Err(IdeError::new(
                            ide_core::error::ErrorKind::Io,
                            format!("upload of {} failed: {}", e.path, e.message),
                        )),
                        None => {
                            let synced = synced?;
                            if synced > 0 {
                                out(OutputChunk::System {
                                    text: format!(
                                        "Synced {synced} external classpath file(s) to {remote_root}/.remote-libs\n"
                                    ),
                                });
                            }
                            Ok(())
                        }
                    }
                })
            }))
        } else {
            fs.close().await;
            None
        };
        // The project first, then the IDE's debugpy.
        let sync = match (sync, upload) {
            (sync, None) => sync,
            (None, upload) => upload,
            (Some(sync), Some(upload)) => {
                let both: SyncFn = Box::new(move |out| {
                    Box::pin(async move {
                        sync(out.clone()).await?;
                        upload(out).await
                    })
                });
                Some(both)
            }
        };
        let start = RemoteStart { session, target, root: root.to_path_buf(), remote_root, sync, debug };
        Ok(self.runs.start(start, &config, sink, on_output))
    }
}

/// Where the debug bootstrap and the IDE's debugpy go on an SSH host, under its home folder.
const DEBUG_FOLDER: &str = ".openidea/debug";
/// How long the check for debugpy on an SSH host may take.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// `openidea_debug-<hash of script>.py`: each version of the bootstrap gets its own file.
fn bootstrap_name(script: &str) -> String {
    let hash = script.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
    format!("openidea_debug-{hash:016x}.py")
}

/// Renames the finished `partial` to `path`. SFTP refuses to rename onto an existing entry, so
/// when a concurrent run has put its copy there first, that one stays and `partial` goes.
async fn settle(fs: &RemoteFs, partial: &str, path: &str) -> IdeResult<()> {
    match fs.rename(partial, path).await {
        Ok(()) => Ok(()),
        Err(_) if fs.stat(path).await?.is_some() => {
            let _ = fs.remove(partial).await;
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// A debug run of `config` on an SSH target: writes the bootstrap to the host, picks the IDE's
/// debugpy for an interpreter without one (the upload, when the host doesn't have this version
/// yet, runs before the program) and forwards a free local port to the same port on the host's
/// loopback interface, where debugpy listens.
async fn prepare_debug(
    session: &Arc<ide_ssh::Session>,
    fs: &RemoteFs,
    target: &RunTarget,
    config: &RunConfig,
    root: &Path,
    remote_root: &str,
    debugpy_lib: Option<&Path>,
) -> IdeResult<(RemoteDebug, Option<SyncFn>)> {
    let node = crate::docker::node_debug(config);
    let go = crate::delve::go_debug(config);
    if config.debug_adapter.as_deref() != Some("debugpy") && !node && !go {
        return Err(IdeError::invalid(format!(
            "'{}' can't be debugged on an SSH run target: only Python, Node.js and Go run configurations can",
            config.name
        )));
    }
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
    if node || go {
        let plain = remote_command(config, target, root, remote_root);
        let (command, folder) = if go {
            (crate::target::ssh_go_debug_command(&plain, port)?, crate::delve::GO_DEBUG_FOLDER)
        } else {
            (ssh_node_debug_command(&plain, port)?, crate::docker::NODE_DEBUG_FOLDER)
        };
        let tunnel = forward(session, port).await?;
        let note = Some(format!("{folder}{remote_root}"));
        return Ok((RemoteDebug { command, tunnel, note }, None));
    }
    let dir = join(&fs.home().await?, DEBUG_FOLDER);
    // Unique among this machine's debug runs; other machines' runs use other temporary names too.
    let temp = |path: &str| format!("{path}.{}-{port}.tmp", std::process::id());
    // Named after its content and never rewritten: a concurrent run may be reading it.
    let bootstrap = join(&dir, &bootstrap_name(crate::docker::DEBUG_BOOTSTRAP));
    if fs.stat(&bootstrap).await?.is_none() {
        let partial = temp(&bootstrap);
        fs.write(&partial, crate::docker::DEBUG_BOOTSTRAP.as_bytes(), None).await?;
        settle(fs, &partial, &bootstrap).await?;
    }
    let plain = remote_command(config, target, root, remote_root);
    let mut command = ssh_debug_command(&plain, target, remote_root, port, &bootstrap, None)?;
    let mut upload: Option<SyncFn> = None;
    let probe = tokio::time::timeout(PROBE_TIMEOUT, session.exec(&debugpy_probe(&command, &bootstrap), None))
        .await
        .map_err(|_| {
            IdeError::unavailable(format!(
                "{} did not answer within {} seconds while checking for debugpy",
                session.label(),
                PROBE_TIMEOUT.as_secs()
            ))
        })??
        .code;
    // Before the first sync the project's interpreter can't be asked: the IDE's copy is the fallback
    // when there is one, else the bootstrap reports a missing debugpy itself.
    let unknown = probe == Some(PROBE_NO_FOLDER);
    if probe != Some(0) && !(unknown && debugpy_lib.is_none()) {
        let Some(lib) = debugpy_lib else {
            return Err(IdeError::unavailable(format!(
                "debugpy is not installed for {} on {}. Install OpenIDEA's copy, which is uploaded to the host for debugging, or install debugpy there",
                debug_interpreter(&command, &bootstrap).display(),
                session.label()
            )));
        };
        // One folder per debugpy version (its `.dist-info` name), renamed into place once complete.
        let version = std::fs::read_dir(lib)?
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.strip_suffix(".dist-info").map(str::to_owned))
            .next()
            .unwrap_or_else(|| "debugpy".into());
        let remote_lib = join(&dir, &version);
        command = ssh_debug_command(&plain, target, remote_root, port, &bootstrap, Some(&remote_lib))?;
        if fs.stat(&remote_lib).await?.is_none() {
            let copy = RemoteFs::new(session.sftp().await?);
            let lib = lib.to_path_buf();
            let partial = temp(&remote_lib);
            upload = Some(Box::new(move |out| {
                Box::pin(async move {
                    out(OutputChunk::System { text: format!("Uploading OpenIDEA's debugpy to {remote_lib}...\n") });
                    let result = match sync_external_libraries(&copy, &[(lib, partial.clone())], true).await {
                        Ok(_) => settle(&copy, &partial, &remote_lib).await,
                        Err(e) => Err(e),
                    };
                    copy.close().await;
                    result
                })
            }));
        }
    }
    let tunnel = forward(session, port).await?;
    Ok((RemoteDebug { command, tunnel, note: None }, upload))
}

/// Forwards local `port` to the same port on the host's loopback interface.
async fn forward(session: &Arc<ide_ssh::Session>, port: u16) -> IdeResult<ide_ssh::Tunnel> {
    let tunnel = ide_ssh::Tunnel::listen_on(session.clone(), Some(port), "127.0.0.1", port).await?;
    if tunnel.port() != port {
        return Err(IdeError::unavailable(format!(
            "local port {port} for the debugger was taken meanwhile; try again"
        )));
    }
    Ok(tunnel)
}

/// Uploads outside-root classpath entries to their mirrored remote copies,
/// skipping files the remote already has (same size and time). Returns the
/// uploaded count. Missing locals are rejected in `run` before the sync starts.
async fn sync_external_libraries(
    fs: &RemoteFs,
    libraries: &[(PathBuf, String)],
    preserve_time: bool,
) -> IdeResult<usize> {
    fn fail(path: &str, e: IdeError) -> IdeError {
        IdeError::new(ide_core::error::ErrorKind::Io, format!("sync of {path} failed: {}", e.message))
    }
    let mut files = Vec::new();
    for (local, remote_base) in libraries {
        if local.is_dir() {
            let walk = ignore::WalkBuilder::new(local).standard_filters(false).follow_links(false).build();
            for entry in walk.flatten() {
                let path = entry.path();
                // `is_file` (not the entry type): symlinked jars count.
                if !path.is_file() {
                    continue;
                }
                let Ok(rel) = path.strip_prefix(local) else { continue };
                files.push((path.to_path_buf(), join(remote_base, &posix(rel))));
            }
        } else {
            files.push((local.clone(), remote_base.clone()));
        }
    }
    // The remote copies are checked several at a time (one round trip each); uploads follow.
    use futures::stream::{self, StreamExt, TryStreamExt};
    let stale: Vec<(PathBuf, String)> = stream::iter(files)
        .map(|(file, remote)| async move {
            let size = std::fs::metadata(&file).map_err(|e| fail(&remote, e.into()))?.len();
            let local_stamp = FileStamp { size, mtime: mtime_of(&file) };
            let remote_stamp = match fs.stat(&remote).await.map_err(|e| fail(&remote, e))? {
                Some(e) if e.is_dir => {
                    return Err(IdeError::invalid(format!("cannot sync onto the folder {remote}")));
                }
                Some(e) => Some(FileStamp { size: e.size, mtime: e.mtime }),
                None => None,
            };
            let same = matches!(status(Some(local_stamp), remote_stamp), SyncStatus::Same);
            Ok((!same).then_some((file, remote)))
        })
        .buffered(crate::deploy::LIST_CONCURRENCY)
        .try_filter_map(|x| async move { Ok(x) })
        .try_collect()
        .await?;
    for (file, remote) in &stale {
        fs.upload(file, remote, preserve_time).await.map_err(|e| fail(remote, e))?;
    }
    Ok(stale.len())
}

fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

/// A server's transport, also used by the browser and remote editor save hook.
pub fn connection(server: &DeploymentServer) -> FsConnection {
    match server.kind {
        DeploymentType::Local => FsConnection::Local,
        DeploymentType::Sftp => FsConnection::Sftp { ssh: server.ssh_config.clone() },
        DeploymentType::Ftp | DeploymentType::Ftps => FsConnection::Ftp {
            server: server.id.clone(),
            secure: server.kind == DeploymentType::Ftps,
            ftp: server.ftp.clone(),
        },
    }
}

fn cache_key(connection: &FsConnection) -> String {
    match connection {
        FsConnection::Local => "local".to_owned(),
        FsConnection::Sftp { ssh } => format!("sftp-{ssh}"),
        FsConnection::Ftp { server, .. } => format!("ftp-{server}"),
        FsConnection::Iroh { host } => format!("iroh-{host}"),
    }
}

/// Files and folders under remote folder `dir` (symlinked folders are not followed).
/// `remotes` (folders recursively) into the local folder `dir`, each under its own name, without
/// the remote path above it; existing files are replaced. Remote Host › Download to…, and the
/// project view's Download to… in a remote project.
pub async fn download_into(
    fs: &RemoteFs,
    remotes: &[String],
    dir: &Path,
    cancel: &CancellationToken,
    progress: &mut (dyn FnMut(&str, usize, usize) + Send),
) -> IdeResult<TransferReport> {
    let mut report = TransferReport::default();
    let mut folders = Vec::new();
    let mut jobs = Vec::new();
    for remote in remotes {
        let Some(top) = download_target(dir, remote, remote) else {
            report.skipped += 1;
            continue;
        };
        match fs.stat(remote).await {
            Ok(Some(e)) if e.is_dir => {
                folders.push(top);
                let mut entries = Vec::new();
                if let Err(e) = remote_tree(fs, remote, cancel, &mut entries).await {
                    report.fail(remote.clone(), e);
                }
                for entry in entries {
                    match download_target(dir, remote, &entry.path) {
                        Some(local) if entry.is_dir => folders.push(local),
                        Some(local) => jobs.push((entry.path, local)),
                        None => report.skipped += 1,
                    }
                }
            }
            Ok(Some(_)) => jobs.push((remote.clone(), top)),
            Ok(None) => report.fail(remote.clone(), IdeError::not_found(format!("{remote} does not exist"))),
            Err(e) => report.fail(remote.clone(), e),
        }
    }
    let root = tokio::fs::canonicalize(dir).await?;
    for folder in &folders {
        if !stays_inside(&root, folder).await {
            report.fail(folder.display().to_string(), outside(folder));
        } else if let Err(e) = tokio::fs::create_dir_all(folder).await {
            report.fail(folder.display().to_string(), e.into());
        }
    }
    for (i, (remote, local)) in jobs.iter().enumerate() {
        if cancel.is_cancelled() {
            break;
        }
        progress(remote, i, jobs.len());
        if !stays_inside(&root, local).await {
            report.fail(remote.clone(), outside(local));
            continue;
        }
        if let Some(parent) = local.parent()
            && let Err(e) = tokio::fs::create_dir_all(parent).await
        {
            report.fail(remote.clone(), e.into());
            continue;
        }
        match fs.download(remote, local).await {
            Ok(()) => report.files += 1,
            Err(e) => report.fail(remote.clone(), e),
        }
    }
    Ok(report)
}

/// Downloads a single remote file or directory directly to the exact local path `dest`.
/// Unlike [`download_into`], `dest` is the item's own path (including any collision rename chosen
/// by Finder for an `NSFilePromiseProvider` drop), not the parent folder.
pub async fn download_entry_to(
    fs: &RemoteFs,
    remote: &str,
    dest: &Path,
    cancel: &CancellationToken,
    progress: &mut (dyn FnMut(&str, usize, usize) + Send),
) -> IdeResult<TransferReport> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let parent = dest.parent().ok_or_else(|| IdeError::invalid(format!("invalid destination: {}", dest.display())))?;
    let parent_root = tokio::fs::canonicalize(parent).await?;
    if !stays_inside(&parent_root, dest).await {
        return Err(outside(dest));
    }
    let entry = fs.stat(remote).await?.ok_or_else(|| IdeError::not_found(format!("{remote} does not exist")))?;
    let mut report = TransferReport::default();
    if !entry.is_dir {
        progress(remote, 0, 1);
        fs.download_cancellable(remote, dest, cancel).await?;
        report.files = 1;
        return Ok(report);
    }
    tokio::fs::create_dir_all(dest).await?;
    let root = tokio::fs::canonicalize(dest).await?;
    let mut entries = Vec::new();
    remote_tree(fs, remote, cancel, &mut entries).await?;
    let mut folders = Vec::new();
    let mut jobs = Vec::new();
    for child in entries {
        match relative_download_target(dest, remote, &child.path) {
            Some(local) if child.is_dir => folders.push(local),
            Some(local) => jobs.push((child.path, local)),
            None => report.skipped += 1,
        }
    }
    for folder in &folders {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !stays_inside(&root, folder).await {
            report.fail(folder.display().to_string(), outside(folder));
        } else if let Err(e) = tokio::fs::create_dir_all(folder).await {
            report.fail(folder.display().to_string(), e.into());
        }
    }
    for (i, (remote_file, local)) in jobs.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        progress(remote_file, i, jobs.len());
        if !stays_inside(&root, local).await {
            report.fail(remote_file.clone(), outside(local));
            continue;
        }
        if let Some(dir) = local.parent()
            && let Err(e) = tokio::fs::create_dir_all(dir).await
        {
            report.fail(remote_file.clone(), e.into());
            continue;
        }
        match fs.download_cancellable(remote_file, local, cancel).await {
            Ok(()) => report.files += 1,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
            Err(e) => report.fail(remote_file.clone(), e),
        }
    }
    Ok(report)
}

async fn remote_tree(
    fs: &RemoteFs,
    dir: &str,
    cancel: &CancellationToken,
    out: &mut Vec<RemoteEntry>,
) -> IdeResult<()> {
    for e in fs.list(dir).await? {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let descend = e.is_dir && !e.is_symlink;
        let path = e.path.clone();
        out.push(e);
        if descend {
            Box::pin(remote_tree(fs, &path, cancel, out)).await?;
        }
    }
    Ok(())
}

/// Where remote `path`, inside the downloaded `selected` file or folder, lands under local `dir`:
/// `dir/<name of selected>/<rest>`. `None` for a name that would leave `dir`.
/// Whether writing `path` stays in the download folder `root` (canonical): its closest
/// existing ancestor resolves inside it, and `path` itself is not a symbolic link, so a link
/// already in the folder can't send a download elsewhere.
pub(crate) async fn stays_inside(root: &Path, path: &Path) -> bool {
    if tokio::fs::symlink_metadata(path).await.is_ok_and(|m| m.file_type().is_symlink()) {
        return false;
    }
    let mut existing = path;
    loop {
        match tokio::fs::canonicalize(existing).await {
            Ok(real) => return real.starts_with(root),
            Err(_) => match existing.parent() {
                Some(parent) => existing = parent,
                None => return false,
            },
        }
    }
}

fn outside(path: &Path) -> IdeError {
    IdeError::invalid(format!("{} leads outside the download folder through a symbolic link", path.display()))
}

fn download_target(dir: &Path, selected: &str, path: &str) -> Option<PathBuf> {
    let selected = selected.trim_end_matches('/');
    let name = selected.rsplit('/').next()?;
    let rest = path.trim_end_matches('/').strip_prefix(selected)?;
    if !rest.is_empty() && !rest.starts_with('/') {
        return None;
    }
    let mut local = dir.to_path_buf();
    for part in std::iter::once(name).chain(rest.split('/').filter(|p| !p.is_empty())) {
        if matches!(part, "" | "." | "..") || part.contains('\\') || (cfg!(windows) && part.contains(':')) {
            return None;
        }
        local.push(part);
    }
    Some(local)
}

/// Where remote `path` below `selected` lands directly inside `dest` (`dest/<rest>`).
fn relative_download_target(dest: &Path, selected: &str, path: &str) -> Option<PathBuf> {
    let selected = selected.trim_end_matches('/');
    let trimmed = path.trim_end_matches('/');
    let rest = if selected.is_empty() {
        trimmed.strip_prefix('/')?
    } else {
        let rest = trimmed.strip_prefix(selected)?;
        if !rest.is_empty() && !rest.starts_with('/') {
            return None;
        }
        rest
    };
    let mut local = dest.to_path_buf();
    for part in rest.split('/').filter(|p| !p.is_empty()) {
        if matches!(part, "" | "." | "..") || part.contains('\\') || (cfg!(windows) && part.contains(':')) {
            return None;
        }
        local.push(part);
    }
    Some(local)
}

#[cfg(test)]
mod download_into_tests {
    use super::*;

    #[test]
    fn downloads_keep_only_the_selected_name() {
        let dir = Path::new("/p/project");
        let selected = "/home/u/www/site/current/drush";
        assert_eq!(download_target(dir, selected, selected), Some(dir.join("drush")));
        assert_eq!(download_target(dir, "/home/u/www/site/current/drush/", selected), Some(dir.join("drush")));
        assert_eq!(
            download_target(dir, selected, "/home/u/www/site/current/drush/src/a.php"),
            Some(dir.join("drush").join("src").join("a.php"))
        );
        assert_eq!(download_target(dir, "/srv/app.log", "/srv/app.log"), Some(dir.join("app.log")));
    }

    #[test]
    fn names_that_would_leave_the_folder_are_refused() {
        let dir = Path::new("/p/project");
        assert_eq!(download_target(dir, "/srv/a", "/srv/a/../../etc/passwd"), None);
        assert_eq!(download_target(dir, "/srv/a", "/srv/ab/x"), None, "a sibling with the same prefix");
        assert_eq!(download_target(dir, "/", "/etc"), None, "the root has no name");
        assert_eq!(download_target(dir, "/srv/..", "/srv/.."), None);
    }

    #[test]
    fn relative_targets_map_directly_under_renamed_destinations() {
        let dest = Path::new("/Users/dev/Desktop/logs 2");
        assert_eq!(
            relative_download_target(dest, "/srv/app/logs", "/srv/app/logs/sub/out.txt"),
            Some(dest.join("sub").join("out.txt"))
        );
        assert_eq!(relative_download_target(dest, "/srv/app/logs/", "/srv/app/logs/a.txt"), Some(dest.join("a.txt")));
        assert_eq!(relative_download_target(dest, "/srv/app/logs", "/srv/app/logs/../escape"), None);
        assert_eq!(relative_download_target(dest, "/srv/app/logs", "/srv/app/logs2/x"), None);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn each_bootstrap_version_gets_its_own_file() {
        let name = super::bootstrap_name("print(1)\n");
        assert_eq!(name, super::bootstrap_name("print(1)\n"));
        assert_ne!(name, super::bootstrap_name("print(2)\n"));
        assert!(name.starts_with("openidea_debug-") && name.ends_with(".py"), "{name}");
    }
}

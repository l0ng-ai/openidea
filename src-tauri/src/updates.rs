//! Desktop updater coordination shared by all webviews.

mod download;

use crate::commands::window::{
    ProgressThrottle, UpdateChannel, UpdateProgress, UpdateSource, download_settings, find_update, install_verified,
    update_endpoint_env, updater_for, updates_configured,
};
use crate::state::AppState;
use ide_core::updates::{UpdateCheck, UpdateInfo, UpdatePolicy, is_newer};
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, RequestId};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::Update;
use tokio::sync::{Notify, watch};

/// App-wide Tauri event carrying [`UpdateInstallSnapshot`] to every open window.
pub const UPDATE_INSTALL_EVENT: &str = "ide://update-install";

/// Beside the packages: the manifest of the release downloaded ahead and verified. Every window
/// offers and installs that one, without asking a server, until a newer one is verified.
const READY: &str = "ready.json";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UpdateInstallPhase {
    Downloading { downloaded: f64, total: Option<f64> },
    Installing,
    Installed,
    Cancelled,
    Failed { message: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallSnapshot {
    pub id: u64,
    pub version: Option<String>,
    pub source: UpdateSource,
    pub request_id: RequestId,
    #[serde(flatten)]
    pub phase: UpdateInstallPhase,
}

impl UpdateInstallSnapshot {
    pub fn is_active(&self) -> bool {
        matches!(self.phase, UpdateInstallPhase::Downloading { .. } | UpdateInstallPhase::Installing)
    }

    pub fn should_replay_to_new_window(&self) -> bool {
        self.is_active() || matches!(self.phase, UpdateInstallPhase::Installed)
    }
}

/// One verified download, kept on disk until its installer has finished.
pub(crate) struct DownloadedUpdate {
    pub update: Update,
    pub bytes: Vec<u8>,
    pub path: PathBuf,
}

/// Whether this build installs its updates as an `.rpm`, through [`install_rpm`] rather than the plugin.
///
/// The plugin's own `rpm -U` fails on RPM 6 (Fedora 43+), which refuses packages without an OpenPGP
/// signature, and the release RPMs carry none.
pub fn installs_rpm(os: &str, bundle: Option<tauri::utils::config::BundleType>) -> bool {
    os == "linux" && bundle == Some(tauri::utils::config::BundleType::Rpm)
}

/// The `pkexec` arguments that install `package`. The package has passed the updater's minisign
/// check (`verify_file`) and rpm still checks the payload digests; drop `--nosignature` once CI
/// signs the RPMs with `rpmsign --addsign`.
pub fn rpm_install_args(package: &Path) -> Vec<std::ffi::OsString> {
    ["rpm", "-U", "--nosignature"].map(Into::into).into_iter().chain([package.into()]).collect()
}

/// Installs the verified `bytes` with `pkexec rpm`, keeping rpm's own message in the error and the
/// log. They go to a new file in a private temporary folder rather than being read again from the
/// download cache, so what rpm installs as root is what the signature check saw.
pub fn install_rpm(bytes: &[u8]) -> IdeResult<()> {
    let dir = tempfile::Builder::new().prefix("openidea-update-").tempdir()?;
    let package = dir.path().join("update.rpm");
    std::fs::write(&package, bytes)?;
    let output = std::process::Command::new("pkexec")
        .args(rpm_install_args(&package))
        .output()
        .map_err(|error| IdeError::unavailable(format!("cannot run pkexec: {error}")))?;
    if output.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&output.stderr);
    let message = format!("rpm update failed ({}): {}", output.status, text.trim());
    tracing::error!("{message}");
    Err(IdeError::internal(message))
}

/// Tauri patches the installer copies; the raw exe shipped in the portable zip keeps no bundle type.
pub fn portable_target(os: &str, arch: &str, bundle: Option<tauri::utils::config::BundleType>) -> Option<String> {
    (os == "windows" && bundle.is_none()).then(|| format!("windows-{arch}-portable"))
}

/// The update source the settings pick (`auto` follows the app's locale, then the system's).
pub fn configured_source(state: &AppState) -> UpdateSource {
    let settings = state.global_settings.effective();
    UpdateSource::resolve(
        &settings.general.update_source,
        &settings.appearance.locale,
        &state.updates.system_locale.lock(),
    )
}

/// The update channel the settings pick (Stable or Nightly; the build's own by default).
pub fn configured_channel(state: &AppState) -> UpdateChannel {
    UpdateChannel::resolve(&state.global_settings.effective().general.update_channel)
}

#[derive(Default)]
pub struct Updates {
    started: AtomicBool,
    ready: Mutex<HashSet<String>>,
    system_locale: Mutex<String>,
    pub wake: Notify,
    gate: tokio::sync::Mutex<()>,
    /// Held while a package downloads.
    downloading: tokio::sync::Mutex<()>,
    pub state: Mutex<CheckState>,
    pub install: Mutex<InstallCoordinator>,
}

#[derive(Default)]
pub struct CheckState {
    pub policy: UpdatePolicy,
    revision: u64,
    result: Option<IdeResult<UpdateCheck>>,
    /// Manifest of the release to download ahead, until that ends or somebody clicks.
    pending: Option<serde_json::Value>,
    announced_owner: HashMap<String, String>,
}

impl CheckState {
    /// What to announce: the release that is `ready`, else the one found unless it is downloaded first.
    fn offer(&self, ready: Option<UpdateInfo>, ahead: bool) -> Option<UpdateInfo> {
        let found = || self.result.as_ref()?.as_ref().ok()?.update.clone();
        let update = if ready.is_some() || (ahead && self.pending.is_some()) { ready } else { found() };
        update.filter(|update| !self.policy.announced(&update.version))
    }
}

struct ActiveInstall {
    id: u64,
    progress_tx: watch::Sender<Option<UpdateProgress>>,
    done_tx: watch::Sender<Option<IdeResult<()>>>,
    next_waiter_id: u64,
    waiters: Vec<(u64, String)>,
}

pub enum InstallHandle {
    Started {
        id: u64,
        waiter_id: u64,
        snapshot: UpdateInstallSnapshot,
        progress_rx: watch::Receiver<Option<UpdateProgress>>,
        done_rx: watch::Receiver<Option<IdeResult<()>>>,
    },
    Joined {
        id: u64,
        waiter_id: u64,
        snapshot: Option<UpdateInstallSnapshot>,
        progress_rx: watch::Receiver<Option<UpdateProgress>>,
        done_rx: watch::Receiver<Option<IdeResult<()>>>,
    },
    AlreadyInstalled {
        snapshot: UpdateInstallSnapshot,
    },
}

#[derive(Default)]
pub struct InstallCoordinator {
    next_id: u64,
    active: Option<ActiveInstall>,
    snapshot: Option<UpdateInstallSnapshot>,
}

impl InstallCoordinator {
    pub fn is_installing(&self) -> bool {
        self.active.is_some()
    }

    pub fn is_installed(&self) -> bool {
        self.snapshot.as_ref().is_some_and(|s| matches!(s.phase, UpdateInstallPhase::Installed))
    }

    pub fn replay_snapshot(&self) -> Option<UpdateInstallSnapshot> {
        self.snapshot.as_ref().filter(|s| s.should_replay_to_new_window()).cloned()
    }

    pub fn begin_or_join(
        &mut self,
        window_label: &str,
        version_hint: Option<String>,
        source: UpdateSource,
        request_id: RequestId,
    ) -> InstallHandle {
        if let Some(active) = self.active.as_mut() {
            active.next_waiter_id += 1;
            let waiter_id = active.next_waiter_id;
            active.waiters.push((waiter_id, window_label.to_owned()));
            return InstallHandle::Joined {
                id: active.id,
                waiter_id,
                snapshot: self.snapshot.clone(),
                progress_rx: active.progress_tx.subscribe(),
                done_rx: active.done_tx.subscribe(),
            };
        }
        if let Some(snapshot) = &self.snapshot
            && matches!(snapshot.phase, UpdateInstallPhase::Installed)
        {
            return InstallHandle::AlreadyInstalled { snapshot: snapshot.clone() };
        }
        self.next_id += 1;
        let id = self.next_id;
        let (progress_tx, progress_rx) = watch::channel(None);
        let (done_tx, done_rx) = watch::channel(None);
        let waiter_id = 1;
        let snapshot = UpdateInstallSnapshot {
            id,
            version: version_hint,
            source,
            request_id,
            phase: UpdateInstallPhase::Downloading { downloaded: 0.0, total: None },
        };
        self.active = Some(ActiveInstall {
            id,
            progress_tx,
            done_tx,
            next_waiter_id: waiter_id,
            waiters: vec![(waiter_id, window_label.to_owned())],
        });
        self.snapshot = Some(snapshot.clone());
        InstallHandle::Started { id, waiter_id, snapshot, progress_rx, done_rx }
    }

    pub fn remove_waiter(&mut self, id: u64, waiter_id: u64) {
        if let Some(active) = self.active.as_mut()
            && active.id == id
        {
            active.waiters.retain(|(wid, _)| *wid != waiter_id);
        }
    }

    pub fn update_version(&mut self, id: u64, version: String) -> Option<UpdateInstallSnapshot> {
        let snapshot = self.snapshot.as_mut()?;
        if snapshot.id != id || snapshot.version.as_deref() == Some(version.as_str()) {
            return None;
        }
        snapshot.version = Some(version);
        Some(snapshot.clone())
    }

    pub fn update_progress(&mut self, id: u64, progress: UpdateProgress) -> Option<UpdateInstallSnapshot> {
        if let Some(active) = self.active.as_ref()
            && active.id == id
        {
            let _ = active.progress_tx.send(Some(progress.clone()));
        }
        let snapshot = self.snapshot.as_mut()?;
        if snapshot.id != id {
            return None;
        }
        snapshot.phase = match progress {
            UpdateProgress::Downloading { downloaded, total } => UpdateInstallPhase::Downloading { downloaded, total },
            UpdateProgress::Installing => UpdateInstallPhase::Installing,
        };
        Some(snapshot.clone())
    }

    pub fn finish(&mut self, id: u64, result: IdeResult<()>) -> (Option<UpdateInstallSnapshot>, Vec<String>) {
        let waiter_windows = match self.active.take() {
            Some(active) if active.id == id => {
                let _ = active.done_tx.send(Some(result.clone()));
                active.waiters.into_iter().map(|(_, label)| label).collect()
            }
            other => {
                self.active = other;
                Vec::new()
            }
        };
        let Some(snapshot) = self.snapshot.as_mut() else {
            return (None, waiter_windows);
        };
        if snapshot.id != id {
            return (None, waiter_windows);
        }
        snapshot.phase = match result {
            Ok(()) => UpdateInstallPhase::Installed,
            Err(error) if error.kind == ide_core::error::ErrorKind::Cancelled => UpdateInstallPhase::Cancelled,
            Err(error) => UpdateInstallPhase::Failed { message: error.message },
        };
        (Some(snapshot.clone()), waiter_windows)
    }
}

impl Updates {
    pub fn is_installing(&self) -> bool {
        self.install.lock().is_installing()
    }

    pub fn is_installed(&self) -> bool {
        self.install.lock().is_installed()
    }

    pub fn replay_install_snapshot(&self) -> Option<UpdateInstallSnapshot> {
        self.install.lock().replay_snapshot()
    }

    /// Only a newer release than the one `ready` is downloaded ahead, and none during an install.
    fn wants(&self, version: &str, ready: Option<&str>) -> bool {
        self.replay_install_snapshot().is_none() && ready.is_none_or(|ready| is_newer(version, ready))
    }

    /// Runs the `download` of the pending `manifest`, at most until the next check is `due`. It stops
    /// when a click or another check changes what is pending, or when no longer `allowed`.
    async fn download_ahead(
        &self,
        manifest: &serde_json::Value,
        due: Duration,
        allowed: impl Fn() -> bool,
        download: impl Future<Output = IdeResult<String>>,
    ) {
        let stopped = async {
            while allowed() && self.state.lock().pending.as_ref() == Some(manifest) {
                self.wake.notified().await;
            }
        };
        let result = tokio::select! {
            result = tokio::time::timeout(due, download) => result,
            () = stopped => return,
        };
        let mut current = self.state.lock();
        current.pending.take_if(|pending| pending == manifest);
        match result {
            Ok(Ok(version)) => _ = current.policy.unannounce(&version),
            Ok(Err(error)) => tracing::warn!(%error, "cannot download the update ahead"),
            Err(_) => tracing::warn!("the update is still downloading when the next check is due"),
        }
    }

    pub fn claim_announcement(&self, window: &str, version: &str, automatic: bool) -> bool {
        let mut current = self.state.lock();
        let claimed = current.policy.announce(version);
        if claimed || !automatic {
            current.announced_owner.insert(version.to_owned(), window.to_owned());
        }
        !automatic || claimed
    }

    pub fn forget_window(&self, window: &str) -> bool {
        self.ready.lock().remove(window);
        let active_or_installed = {
            let install = self.install.lock();
            install.is_installing() || install.is_installed()
        };
        let mut current = self.state.lock();
        let owned_versions: Vec<String> = current
            .announced_owner
            .iter()
            .filter(|(_, owner)| owner.as_str() == window)
            .map(|(version, _)| version.clone())
            .collect();
        if owned_versions.is_empty() {
            return false;
        }
        let mut released = false;
        for version in owned_versions {
            current.announced_owner.remove(&version);
            if !active_or_installed && current.policy.unannounce(&version) {
                released = true;
            }
        }
        released
    }
}

pub fn forget_window(app: &AppHandle, window: &str) {
    let released = app.state::<AppState>().updates.forget_window(window);
    if released {
        announce_available(app);
    }
}

fn automatic_enabled(app: &AppHandle) -> bool {
    let settings = &app.state::<AppState>().global_settings;
    updates_configured(app)
        && settings.read_effective(|s| s.general.auto_check_updates && !s.general.block_background_requests)
}

/// The channel whose releases are downloaded ahead, when that is on.
fn ahead(app: &AppHandle) -> Option<UpdateChannel> {
    let state = app.state::<AppState>();
    state.global_settings.read_effective(|s| s.general.auto_download_updates).then(|| configured_channel(&state))
}

/// The update a manifest describes, unless this version has it already.
fn restore(app: &AppHandle, manifest: serde_json::Value) -> Option<Update> {
    updater_for(app, "https://localhost").ok()?.restore_update(manifest).ok()?
}

fn ready(app: &AppHandle) -> Option<Update> {
    let channel = ahead(app)?;
    let manifest = std::fs::read(cache_directory(app).ok()?.join(READY)).ok()?;
    let update = restore(app, serde_json::from_slice(&manifest).ok()?)?;
    (UpdateChannel::of_version(&update.version) == channel && package_path(app, &update).ok()?.exists())
        .then_some(update)
}

pub(crate) fn ready_info(app: &AppHandle) -> Option<UpdateInfo> {
    ready(app).map(|update| UpdateInfo { downloaded: true, ..update_info(&update) })
}

fn update_info(update: &Update) -> UpdateInfo {
    UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|d| d.to_string()),
        downloaded: false,
    }
}

/// Whether `window` shows `version`. Once one shows the release that is ready, the others hear of
/// it too, to replace what they still offer.
pub(crate) fn announced(app: &AppHandle, window: &str, version: &str, automatic: bool) -> bool {
    let state = app.state::<AppState>();
    let claimed = state.updates.claim_announcement(window, version, automatic);
    if claimed && let Some(update) = ready_info(app).filter(|update| update.version == version) {
        for other in crate::windows::project_window_labels(app).iter().filter(|label| *label != window) {
            state.window_sink(other).emit(IdeEvent::UpdateAvailable { update: update.clone() });
        }
    }
    claimed
}

/// Downloads the release of `manifest` and makes it the one that is ready; returns its version.
async fn fetch_ahead(app: &AppHandle, manifest: &serde_json::Value) -> IdeResult<String> {
    let state = app.state::<AppState>();
    let _downloading = state.updates.downloading.lock().await;
    let update = restore(app, manifest.clone()).ok_or_else(|| IdeError::not_found("no update available"))?;
    let client = ahead_client(Duration::from_secs(60))?;
    let package = download(app, update, &client, &CancellationToken::new(), |_, _| {}).await?;
    tokio::fs::write(package.path.with_file_name(READY), manifest.to_string()).await?;
    let _ = cleanup_stale_cache_files(&package.path, None).await;
    Ok(package.update.version)
}

/// Nobody watches a download ahead: an address that sends nothing for `silence` gives way to the next.
fn ahead_client(silence: Duration) -> IdeResult<reqwest::Client> {
    use ide_http::client::{base_builder, with_proxy};
    let builder = base_builder(reqwest::redirect::Policy::default())?.read_timeout(silence);
    let client = with_proxy(builder, &ide_core::proxy_settings::proxy()).build();
    client.map_err(|error| IdeError::internal(error.to_string()))
}

/// Called after an ordinary window has installed its event handlers. The task survives window closes and HMR.
pub fn window_ready(app: &AppHandle, window: &str, ready: bool, system_locale: String) {
    if !ready {
        forget_window(app, window);
        return;
    }
    let state = app.state::<AppState>();
    state.updates.ready.lock().insert(window.to_owned());
    *state.updates.system_locale.lock() = system_locale;
    if let Some(snapshot) = state.updates.replay_install_snapshot() {
        let _ = app.emit_to(window, UPDATE_INSTALL_EVENT, &snapshot);
    }
    if !updates_configured(app) || (cfg!(debug_assertions) && update_endpoint_env().is_none()) {
        return;
    }
    if state.updates.started.swap(true, Ordering::SeqCst) {
        announce_available(app);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<AppState>();
            let wake = state.updates.wake.notified();
            let delay = automatic_enabled(&app).then(|| state.updates.state.lock().policy.due_in(Instant::now()));
            if delay.is_some_and(|d| d.is_zero()) {
                if let Err(error) = check(&app, None).await {
                    tracing::warn!(%error, "automatic update check failed");
                }
                continue;
            }
            let pending = state.updates.state.lock().pending.clone();
            if let (Some(due), Some(manifest), Some(_)) = (delay, pending, ahead(&app)) {
                let allowed = || automatic_enabled(&app) && ahead(&app).is_some();
                state.updates.download_ahead(&manifest, due, allowed, fetch_ahead(&app, &manifest)).await;
                announce_available(&app);
                continue;
            }
            match delay {
                Some(delay) => tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = wake => {},
                },
                None => wake.await,
            }
        }
    });
}

/// `None` is an automatic check; explicit sources are manual checks and always return their result.
pub async fn check(app: &AppHandle, source: Option<UpdateSource>) -> IdeResult<UpdateCheck> {
    let state = app.state::<AppState>();
    let revision = state.updates.state.lock().revision;
    let _gate = state.updates.gate.lock().await;
    let automatic = source.is_none();
    {
        let current = state.updates.state.lock();
        if !automatic
            && current.revision != revision
            && let Some(result) = &current.result
        {
            return result.clone();
        }
        if automatic && (!automatic_enabled(app) || !current.policy.due_in(Instant::now()).is_zero()) {
            return Ok(UpdateCheck { enabled: updates_configured(app), update: None });
        }
    }
    let source = source.unwrap_or_else(|| configured_source(&state));
    state.updates.state.lock().policy.begin(Instant::now());
    emit_status(&state);
    let enabled = updates_configured(app);
    let found = if enabled { find_update(app, source).await } else { Ok(None) };
    let checked = |found: &Option<Update>| UpdateCheck { enabled, update: found.as_ref().map(update_info) };
    let result = found.as_ref().map(checked).map_err(Clone::clone);
    let ready = ready(app).map(|ready| ready.version);
    let checked_at = result
        .as_ref()
        .ok()
        .filter(|check| check.enabled)
        .map(|_| SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0);
    {
        let mut current = state.updates.state.lock();
        current.policy.finish(checked_at);
        current.revision += 1;
        // After a failed check, the release being downloaded ahead can still be offered.
        if result.is_ok() || ahead(app).is_none() || current.pending.is_none() {
            current.result = Some(result.clone());
        }
        if let Ok(found) = found {
            let newer = found.filter(|found| state.updates.wants(&found.version, ready.as_deref()));
            current.pending = newer.map(|found| found.raw_json);
        }
    }
    emit_status(&state);
    state.updates.wake.notify_one();
    if automatic {
        announce_available(app);
    }
    result
}

/// Downloads an update to a signature-keyed `.part` file, resuming from bytes
/// kept by a previous attempt or process, and verifies the completed package.
pub(crate) async fn download_update(
    app: &AppHandle,
    source: UpdateSource,
    token: &CancellationToken,
    mut on_version: impl FnMut(&str),
    progress: impl FnMut(u64, Option<u64>),
) -> IdeResult<DownloadedUpdate> {
    if !updates_configured(app) {
        return Err(IdeError::unavailable("updates are not configured"));
    }
    // A click ends the download ahead, also when it is cancelled later, and goes on from its part.
    let updates = &app.state::<AppState>().updates;
    updates.state.lock().pending = None;
    updates.wake.notify_one();
    let _downloading = updates.downloading.lock().await;
    if let Some(update) = ready(app) {
        let path = package_path(app, &update)?;
        if let Ok(bytes) = cancellable(token, verify_file(update.clone(), path.clone())).await {
            on_version(&update.version);
            return Ok(DownloadedUpdate { update, bytes, path });
        }
    }
    let update = cancellable(token, find_update(app, source))
        .await?
        .ok_or_else(|| IdeError::not_found("no update available"))?;
    on_version(&update.version);
    download(app, update, &ide_http::client::shared()?, token, progress).await
}

fn cache_directory(app: &AppHandle) -> IdeResult<PathBuf> {
    let directory = app.path().app_cache_dir();
    Ok(directory.map_err(|error| IdeError::internal(format!("update cache directory: {error}")))?.join("updates"))
}

fn package_path(app: &AppHandle, update: &Update) -> IdeResult<PathBuf> {
    let key = cache_key(&update.version, &update.target, &update.signature);
    Ok(cache_directory(app)?.join(format!("{key}.part")))
}

/// Downloads and verifies `update`. A package that is ready stays meanwhile.
async fn download(
    app: &AppHandle,
    update: Update,
    client: &reqwest::Client,
    token: &CancellationToken,
    mut progress: impl FnMut(u64, Option<u64>),
) -> IdeResult<DownloadedUpdate> {
    tokio::fs::create_dir_all(cache_directory(app)?).await?;
    let path = package_path(app, &update)?;
    let previous = ready(app).and_then(|ready| package_path(app, &ready).ok());
    if previous.is_none() {
        let _ = std::fs::remove_file(path.with_file_name(READY));
    }
    if let Err(error) = cleanup_stale_cache_files(&path, previous.as_deref()).await {
        tracing::warn!(%error, "cannot clean obsolete update downloads");
    }
    // The package goes through the same GitHub mirrors as the manifest. Its signature covers
    // the bytes, not the address, and `verify_file` checks it whichever host served them.
    let candidates = ide_tools::mirror::candidates(update.download_url.as_str(), &download_settings(app));
    let bytes = cancellable(
        token,
        download::fetch_verified(client, candidates, &path, &mut progress, |path| verify_file(update.clone(), path)),
    )
    .await?;
    Ok(DownloadedUpdate { update, bytes, path })
}

/// Runs one fallible stage until it finishes or the command is cancelled. The
/// check and signature-verification stages previously escaped cancellation
/// while the download itself was cancellable.
async fn cancellable<T>(token: &CancellationToken, future: impl Future<Output = IdeResult<T>>) -> IdeResult<T> {
    tokio::select! {
        result = future => result,
        _ = token.cancelled() => Err(IdeError::cancelled()),
    }
}

/// Stable cache identity shared by GitHub and CNB for the same signed artifact.
fn cache_key(version: &str, target: &str, signature: &str) -> String {
    let hash = blake3::hash(format!("{version}\0{target}\0{signature}").as_bytes()).to_hex();
    format!("{version}-{target}-{hash}")
}

/// Reads and verifies a completed checkpoint on the blocking pool.
async fn verify_file(update: Update, path: PathBuf) -> IdeResult<Vec<u8>> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(path)?;
        update.verify(&bytes).map_err(|error| IdeError::internal(error.to_string()))?;
        Ok(bytes)
    })
    .await
    .map_err(|error| IdeError::internal(error.to_string()))?
}

/// Keeps the current signed artifact's checkpoint and backup, and a `previous` package, while
/// removing obsolete releases and abandoned fallback temporaries.
async fn cleanup_stale_cache_files(path: &Path, previous: Option<&Path>) -> IdeResult<()> {
    let Some(directory) = path.parent() else { return Ok(()) };
    let keep_part = path.file_name();
    let mut keep_backup = path.file_name().unwrap_or_default().to_os_string();
    keep_backup.push(".backup");
    let mut entries = tokio::fs::read_dir(directory).await?;
    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_file() {
            continue;
        }
        let name = entry.file_name();
        if Some(name.as_os_str()) == keep_part || name == keep_backup || Some(&*entry.path()) == previous {
            continue;
        }
        let text = name.to_string_lossy();
        if text.ends_with(".part") || text.ends_with(".ready") || text.ends_with(".full") || text.ends_with(".backup") {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
    Ok(())
}

struct WaiterDropGuard {
    app: AppHandle,
    id: u64,
    waiter_id: u64,
}

impl Drop for WaiterDropGuard {
    fn drop(&mut self) {
        self.app.state::<AppState>().updates.install.lock().remove_waiter(self.id, self.waiter_id);
    }
}

/// Starts or joins the app-wide update install, streaming progress both to `on_progress`
/// and to every open window via [`UPDATE_INSTALL_EVENT`]. Closing the initiating window
/// does not cancel or hide the install.
pub async fn install_update(
    app: &AppHandle,
    window_label: &str,
    source: UpdateSource,
    request: RequestId,
    on_progress: Channel<UpdateProgress>,
) -> IdeResult<()> {
    let state = app.state::<AppState>();
    let version_hint = state
        .updates
        .state
        .lock()
        .result
        .as_ref()
        .and_then(|r| r.as_ref().ok())
        .and_then(|r| r.update.as_ref())
        .map(|u| u.version.clone());
    let handle = state.updates.install.lock().begin_or_join(window_label, version_hint, source, request);
    match handle {
        InstallHandle::AlreadyInstalled { snapshot } => {
            let _ = app.emit_to(window_label, UPDATE_INSTALL_EVENT, &snapshot);
            Ok(())
        }
        InstallHandle::Joined { id, waiter_id, snapshot, progress_rx, done_rx } => {
            let _guard = WaiterDropGuard { app: app.clone(), id, waiter_id };
            if let Some(snapshot) = snapshot {
                let _ = app.emit_to(window_label, UPDATE_INSTALL_EVENT, &snapshot);
            }
            wait_for_install(progress_rx, done_rx, on_progress).await
        }
        InstallHandle::Started { id, waiter_id, snapshot, progress_rx, done_rx } => {
            let _guard = WaiterDropGuard { app: app.clone(), id, waiter_id };
            let _ = app.emit(UPDATE_INSTALL_EVENT, &snapshot);
            tauri::async_runtime::spawn(run_detached_install(app.clone(), id, source, request));
            wait_for_install(progress_rx, done_rx, on_progress).await
        }
    }
}

async fn wait_for_install(
    mut progress_rx: watch::Receiver<Option<UpdateProgress>>,
    mut done_rx: watch::Receiver<Option<IdeResult<()>>>,
    on_progress: Channel<UpdateProgress>,
) -> IdeResult<()> {
    if let Some(progress) = progress_rx.borrow_and_update().clone() {
        let _ = on_progress.send(progress);
    }
    loop {
        if let Some(result) = done_rx.borrow_and_update().clone() {
            if progress_rx.has_changed().unwrap_or(false)
                && let Some(progress) = progress_rx.borrow_and_update().clone()
            {
                let _ = on_progress.send(progress);
            }
            return result;
        }
        tokio::select! {
            changed = progress_rx.changed() => {
                if changed.is_ok()
                    && let Some(progress) = progress_rx.borrow_and_update().clone()
                {
                    let _ = on_progress.send(progress);
                }
            }
            changed = done_rx.changed() => {
                if changed.is_err() {
                    return Err(IdeError::internal("update installer stopped unexpectedly"));
                }
            }
        }
    }
}

async fn run_detached_install(app: AppHandle, id: u64, source: UpdateSource, request: RequestId) {
    let state = app.state::<AppState>();
    let token = state.host.begin_request(request);
    let result = async {
        let mut throttle = ProgressThrottle::default();
        let app_for_version = app.clone();
        let app_for_progress = app.clone();
        let downloaded = tokio::select! {
            result = download_update(
                &app,
                source,
                &token,
                move |version| {
                    if let Some(snapshot) =
                        app_for_version.state::<AppState>().updates.install.lock().update_version(id, version.to_owned())
                    {
                        let _ = app_for_version.emit(UPDATE_INSTALL_EVENT, &snapshot);
                    }
                },
                move |done, total| {
                    if let Some(progress) = throttle.report(done, total)
                        && let Some(snapshot) =
                            app_for_progress.state::<AppState>().updates.install.lock().update_progress(id, progress)
                    {
                        let _ = app_for_progress.emit(UPDATE_INSTALL_EVENT, &snapshot);
                    }
                },
            ) => result?,
            _ = token.cancelled() => return Err(IdeError::cancelled()),
        };
        let DownloadedUpdate { update, bytes, path } = downloaded;
        if token.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let _ = std::fs::remove_file(path.with_file_name(READY));
        if let Some(snapshot) = state.updates.install.lock().update_progress(id, UpdateProgress::Installing) {
            let _ = app.emit(UPDATE_INSTALL_EVENT, &snapshot);
        }
        tauri::async_runtime::spawn_blocking(move || {
            install_verified(&path, bytes, |bytes| {
                #[cfg(windows)]
                if update.target.ends_with("-portable") {
                    let exe = tauri::utils::platform::current_exe()?;
                    return ide_tools::portable_update::install(&exe, &bytes);
                }
                if installs_rpm(std::env::consts::OS, tauri::utils::platform::bundle_type()) {
                    return install_rpm(&bytes);
                }
                update.install(bytes).map_err(|e| {
                    tracing::error!(target = %update.target, error = %e, "update install failed");
                    IdeError::internal(e.to_string())
                })
            })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    }
    .await;
    state.host.end_request(request);

    let (snapshot, waiter_windows) = state.updates.install.lock().finish(id, result.clone());
    if let Some(snapshot) = snapshot {
        let _ = app.emit(UPDATE_INSTALL_EVENT, &snapshot);
    }

    // A window still waiting on the install restarts into the new version itself. Without one,
    // the other open windows show the finished install with its Restart action instead of being
    // restarted under the user; with no window left, the app was only kept alive for the install.
    let has_live_waiter = waiter_windows.iter().any(|label| app.get_webview_window(label).is_some());
    if (result.is_err() || !has_live_waiter) && crate::windows::project_window_labels(&app).is_empty() {
        let settings = state.global_settings.effective();
        let keep_for_automations = state.host.automations.keeps_local_host_alive(&state.host);
        let keep_for_web = state.web_server.is_running();
        let keep_for_dock = cfg!(target_os = "macos") && settings.general.close_without_welcome;
        let keep_alive = keep_for_dock || keep_for_automations || keep_for_web;
        if let Some(w) = app.try_state::<crate::windows::WindowsState>() {
            w.keep_alive.store(keep_alive, Ordering::SeqCst);
        }
        if !keep_alive {
            app.exit(0);
        }
    }
}

fn emit_status(state: &AppState) {
    let status = state.updates.state.lock().policy.status.clone();
    state.sink.emit(IdeEvent::UpdateStatusChanged { status });
}

fn announce_available(app: &AppHandle) {
    if !automatic_enabled(app) {
        return;
    }
    let state = app.state::<AppState>();
    if state.updates.is_installing() || state.updates.is_installed() {
        return;
    }
    // Asking a window whether it is focused waits for the main thread, where
    // `app_update_window_ready` takes `ready`: never hold the lock across it.
    let focused = crate::windows::target_window(app);
    let live = crate::windows::project_window_labels(app);
    let owner = {
        let mut ready = state.updates.ready.lock();
        ready.retain(|label| app.get_webview_window(label).is_some());
        ready_owner(focused.as_ref().map(|window| window.label()), &live, &ready)
    };
    let Some(owner) = owner else { return };
    let ready = ready_info(app);
    let update = state.updates.state.lock().offer(ready, ahead(app).is_some());
    if let Some(update) = update {
        state.window_sink(&owner).emit(IdeEvent::UpdateAvailable { update });
    }
}

fn ready_owner(preferred: Option<&str>, live: &[String], ready: &HashSet<String>) -> Option<String> {
    preferred
        .map(AppState::owner_window)
        .filter(|label| ready.contains(*label) && live.iter().any(|live| live.as_str() == *label))
        .map(str::to_owned)
        .or_else(|| live.iter().find(|label| ready.contains(*label)).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpm_installs_on_linux_skip_the_signature_check_only() {
        use tauri::utils::config::BundleType;
        let args = rpm_install_args(Path::new("/tmp/openidea-update-x/update.rpm"));
        assert_eq!(args, ["rpm", "-U", "--nosignature", "/tmp/openidea-update-x/update.rpm"]);
        assert!(installs_rpm("linux", Some(BundleType::Rpm)));
        assert!(!installs_rpm("linux", Some(BundleType::Deb)));
        assert!(!installs_rpm("linux", Some(BundleType::AppImage)));
        assert!(!installs_rpm("linux", None));
        assert!(!installs_rpm("macos", Some(BundleType::Rpm)));
    }

    #[test]
    fn only_unbundled_windows_builds_select_portable_updates() {
        use tauri::utils::config::BundleType;
        for arch in ["x86_64", "aarch64"] {
            assert_eq!(portable_target("windows", arch, None), Some(format!("windows-{arch}-portable")));
            for bundle in [BundleType::Msi, BundleType::Nsis] {
                assert_eq!(portable_target("windows", arch, Some(bundle)), None);
            }
            for os in ["linux", "macos"] {
                assert_eq!(portable_target(os, arch, None), None);
            }
        }
    }

    #[test]
    fn notifications_only_target_live_owners_that_have_subscribed() {
        let live = vec!["main".into(), "project-2".into()];
        let ready = HashSet::from(["main".into(), "closed-window".into()]);
        for focused in [Some("project-2"), Some("settings-main"), Some("closed-window"), None] {
            assert_eq!(ready_owner(focused, &live, &ready), Some("main".into()));
        }
        assert_eq!(ready_owner(Some("main"), &live, &HashSet::new()), None);
        assert_eq!(ready_owner(Some("closed-window"), &[], &ready), None);
    }

    /// The cache identity stays stable across mirrors only while the signed bytes do.
    #[test]
    fn cache_identity_follows_the_signature_not_the_download_url() {
        let first = cache_key("0.1.50", "darwin-aarch64", "signature-a");
        assert_eq!(first, cache_key("0.1.50", "darwin-aarch64", "signature-a"));
        assert_ne!(first, cache_key("0.1.50", "darwin-aarch64", "signature-b"));
        assert_ne!(first, cache_key("0.1.51", "darwin-aarch64", "signature-a"));
    }

    /// Starting a download keeps its signed artifact's checkpoint and restores
    /// its backup, while obsolete releases and fallback temporaries go away.
    #[tokio::test]
    async fn stale_update_cache_files_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("current.part");
        for name in
            ["current.part", "current.part.backup", "current.part.full", "old.part", "old.ready", "old.part.backup"]
        {
            tokio::fs::write(dir.path().join(name), b"x").await.unwrap();
        }
        tokio::fs::write(dir.path().join("unrelated.json"), b"{}").await.unwrap();

        let previous = dir.path().join("previous.part");
        tokio::fs::write(&previous, b"x").await.unwrap();
        cleanup_stale_cache_files(&current, Some(&previous)).await.unwrap();
        assert!(previous.exists(), "a package that is ready stays until the newer one is");
        cleanup_stale_cache_files(&current, None).await.unwrap();
        assert!(!previous.exists());

        assert!(current.exists());
        assert!(dir.path().join("current.part.backup").exists());
        assert!(dir.path().join("unrelated.json").exists());
        for name in ["current.part.full", "old.part", "old.ready", "old.part.backup"] {
            assert!(!dir.path().join(name).exists(), "{name} was kept");
        }
    }

    /// Signature verification is wrapped in the same cancellation boundary as
    /// network work, so a late Cancel cannot fall through into installation.
    #[tokio::test]
    async fn cancelled_stage_stops_before_installation() {
        let token = CancellationToken::new();
        token.cancel();
        let error = cancellable(&token, async {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            Ok(())
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[test]
    fn second_window_joins_running_install_and_receives_progress_and_result() {
        let mut coord = InstallCoordinator::default();
        let (id, progress_a, done_a) =
            match coord.begin_or_join("main", Some("0.1.56".into()), UpdateSource::Cnb, RequestId(10)) {
                InstallHandle::Started { id, snapshot, progress_rx, done_rx, .. } => {
                    assert_eq!(snapshot.version.as_deref(), Some("0.1.56"));
                    assert_eq!(snapshot.request_id, RequestId(10));
                    assert!(snapshot.is_active());
                    (id, progress_rx, done_rx)
                }
                _ => panic!("expected first window to start install"),
            };

        let (progress_b, done_b) =
            match coord.begin_or_join("project-2", Some("0.1.56".into()), UpdateSource::Github, RequestId(11)) {
                InstallHandle::Joined { id: joined_id, snapshot, progress_rx, done_rx, .. } => {
                    assert_eq!(joined_id, id);
                    assert_eq!(snapshot.as_ref().and_then(|s| s.version.as_deref()), Some("0.1.56"));
                    (progress_rx, done_rx)
                }
                _ => panic!("expected second window to join active install"),
            };

        let downloading = UpdateProgress::Downloading { downloaded: 1024.0, total: Some(4096.0) };
        let snap = coord.update_progress(id, downloading.clone()).expect("snapshot updated");
        assert_eq!(snap.phase, UpdateInstallPhase::Downloading { downloaded: 1024.0, total: Some(4096.0) });
        assert_eq!(*progress_a.borrow(), Some(downloading.clone()));
        assert_eq!(*progress_b.borrow(), Some(downloading));

        let snap = coord.update_progress(id, UpdateProgress::Installing).expect("installing snapshot");
        assert_eq!(snap.phase, UpdateInstallPhase::Installing);
        assert_eq!(coord.replay_snapshot(), Some(snap));

        let (final_snap, waiters) = coord.finish(id, Ok(()));
        assert_eq!(final_snap.as_ref().map(|s| &s.phase), Some(&UpdateInstallPhase::Installed));
        assert_eq!(waiters, vec!["main".to_owned(), "project-2".to_owned()]);
        assert!(done_a.borrow().as_ref().is_some_and(Result::is_ok));
        assert!(done_b.borrow().as_ref().is_some_and(Result::is_ok));
        assert!(!coord.is_installing());
        assert!(coord.is_installed());
        assert!(coord.replay_snapshot().is_some());

        assert!(matches!(
            coord.begin_or_join("project-3", None, UpdateSource::Cnb, RequestId(12)),
            InstallHandle::AlreadyInstalled { snapshot } if snapshot.phase == UpdateInstallPhase::Installed
        ));
    }

    #[test]
    fn closing_initiating_window_keeps_install_running_and_replays_to_surviving_windows() {
        let mut coord = InstallCoordinator::default();
        let (id, waiter_id) = match coord.begin_or_join("main", None, UpdateSource::Cnb, RequestId(20)) {
            InstallHandle::Started { id, waiter_id, .. } => (id, waiter_id),
            _ => panic!("expected install to start"),
        };
        assert!(coord.update_version(id, "0.1.56".into()).is_some());
        coord.remove_waiter(id, waiter_id);
        assert!(coord.is_installing());

        let snap = coord
            .update_progress(id, UpdateProgress::Downloading { downloaded: 50.0, total: Some(100.0) })
            .expect("progress still tracked after initiating window closes");
        assert_eq!(coord.replay_snapshot(), Some(snap));

        let (final_snap, waiters) = coord.finish(id, Ok(()));
        assert_eq!(final_snap.as_ref().map(|s| &s.phase), Some(&UpdateInstallPhase::Installed));
        assert!(waiters.is_empty(), "no window waits on the install any more");
    }

    #[test]
    fn failed_or_cancelled_install_does_not_replay_and_allows_retry() {
        let mut coord = InstallCoordinator::default();
        let id = match coord.begin_or_join("main", Some("0.1.56".into()), UpdateSource::Cnb, RequestId(30)) {
            InstallHandle::Started { id, .. } => id,
            _ => panic!("expected install to start"),
        };
        let (snap, _) = coord.finish(id, Err(IdeError::cancelled()));
        assert_eq!(snap.as_ref().map(|s| &s.phase), Some(&UpdateInstallPhase::Cancelled));
        assert_eq!(coord.replay_snapshot(), None);

        let id2 = match coord.begin_or_join("project-2", Some("0.1.56".into()), UpdateSource::Github, RequestId(31)) {
            InstallHandle::Started { id, .. } => id,
            _ => panic!("expected retry to start a new install"),
        };
        assert_ne!(id, id2);
        let (snap2, _) = coord.finish(id2, Err(IdeError::unavailable("network down")));
        assert_eq!(
            snap2.as_ref().map(|s| &s.phase),
            Some(&UpdateInstallPhase::Failed { message: "network down".into() })
        );
        assert_eq!(coord.replay_snapshot(), None);
    }

    const DUE: Duration = Duration::from_secs(3600);

    fn update(version: &str, downloaded: bool) -> UpdateInfo {
        UpdateInfo { version: version.into(), current_version: "1.0.0".into(), notes: None, date: None, downloaded }
    }

    /// A check found 3.0.0, which is still to be downloaded ahead.
    fn found() -> (Updates, serde_json::Value) {
        let manifest = serde_json::json!({ "version": "3.0.0" });
        let updates = Updates::default();
        let mut state = updates.state.lock();
        state.result = Some(Ok(UpdateCheck { enabled: true, update: Some(update("3.0.0", false)) }));
        state.pending = Some(manifest.clone());
        drop(state);
        (updates, manifest)
    }

    /// The version announced, and whether its package is here.
    fn offer(updates: &Updates, ready: Option<&str>, ahead: bool) -> Option<(String, bool)> {
        let ready = ready.map(|version| update(version, true));
        updates.state.lock().offer(ready, ahead).map(|update| (update.version, update.downloaded))
    }

    #[tokio::test]
    async fn the_ready_release_is_offered_until_a_newer_one_is_ready() {
        let (updates, manifest) = found();
        assert_eq!(offer(&updates, None, false), Some(("3.0.0".into(), false)));
        assert_eq!(offer(&updates, None, true), None, "it is downloaded first");
        assert_eq!(offer(&updates, Some("2.0.0"), true), Some(("2.0.0".into(), true)));

        // Also when a check failed meanwhile and this window had it announced before.
        updates.state.lock().result = Some(Err(IdeError::unavailable("offline")));
        updates.claim_announcement("main", "3.0.0", false);
        updates.download_ahead(&manifest, DUE, || true, async { Ok("3.0.0".into()) }).await;
        assert_eq!(offer(&updates, Some("3.0.0"), true), Some(("3.0.0".into(), true)));
    }

    #[tokio::test]
    async fn a_download_ahead_without_a_package_offers_the_update_as_usual() {
        let (updates, manifest) = found();
        updates.download_ahead(&manifest, DUE, || true, async { Err(IdeError::unavailable("HTTP 503")) }).await;
        assert_eq!(offer(&updates, None, true), Some(("3.0.0".into(), false)));

        // Still arriving when the next check is due.
        let (updates, manifest) = found();
        updates.download_ahead(&manifest, Duration::from_millis(10), || true, std::future::pending()).await;
        assert_eq!(offer(&updates, None, true), Some(("3.0.0".into(), false)));

        // Switched off, and on again: it goes on.
        let (updates, manifest) = found();
        updates.download_ahead(&manifest, DUE, || false, std::future::pending()).await;
        assert_eq!(offer(&updates, None, false), Some(("3.0.0".into(), false)));
        assert_eq!(updates.state.lock().pending, Some(manifest));
    }

    #[tokio::test]
    async fn a_click_ends_the_download_ahead() {
        let (updates, manifest) = found();
        let download = async {
            let _downloading = updates.downloading.lock().await;
            std::future::pending().await
        };
        let click = async {
            assert!(updates.downloading.try_lock().is_err());
            updates.state.lock().pending = None;
            updates.wake.notify_one();
            let _downloading = updates.downloading.lock().await;
        };
        let both = async { tokio::join!(biased; updates.download_ahead(&manifest, DUE, || true, download), click) };
        tokio::time::timeout(Duration::from_secs(5), both).await.expect("the click waits for the download ahead");
        assert_eq!(updates.state.lock().pending, None, "cancelling the install does not bring it back");
    }

    #[test]
    fn only_a_newer_release_replaces_the_one_that_is_ready() {
        let updates = Updates::default();
        assert!(updates.wants("2.0.0", None));
        assert!(updates.wants("3.0.0", Some("2.0.0")));
        assert!(!updates.wants("3.0.0", Some("3.0.0")));
        assert!(!updates.wants("2.0.0", Some("3.0.0")), "the other source may lag behind");
    }

    #[test]
    fn a_check_during_an_install_leaves_nothing_to_download_after_cancel() {
        let updates = Updates::default();
        updates.install.lock().begin_or_join("main", None, UpdateSource::Cnb, RequestId(1));
        assert!(!updates.wants("2.0.0", None));
        updates.install.lock().finish(1, Err(IdeError::cancelled()));
        assert!(updates.wants("2.0.0", None), "the next check downloads it again");
    }

    #[tokio::test]
    async fn a_silent_address_gives_way_to_the_next() {
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let refused = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let candidates = [silent.local_addr().unwrap(), refused]
            .map(|address| ide_tools::mirror::Candidate { url: format!("http://{address}/update"), mirror: None });
        let path = tempfile::tempdir().unwrap().path().join("update.part");
        let client = ahead_client(Duration::from_millis(100)).unwrap();
        let verify = |_| async { Ok(()) };
        let download = download::fetch_verified(&client, candidates.into(), &path, |_, _| {}, verify);
        let result = tokio::time::timeout(Duration::from_secs(10), download).await.expect("waits for the silent one");
        assert!(result.unwrap_err().message.contains(&refused.to_string()));
    }

    #[test]
    fn closing_announcement_owner_releases_version_for_surviving_windows() {
        let updates = Updates::default();
        assert!(updates.claim_announcement("main", "0.1.56", true));
        assert!(!updates.claim_announcement("project-2", "0.1.56", true));

        // Closing an unrelated window keeps the announcement owned by "main".
        assert!(!updates.forget_window("project-2"));
        assert!(!updates.claim_announcement("project-3", "0.1.56", true));

        // Closing the owner releases the version so a surviving window can show it.
        assert!(updates.forget_window("main"));
        assert!(updates.claim_announcement("project-3", "0.1.56", true));

        // While an install is active, closing the owner does not re-announce the version.
        let _ =
            updates.install.lock().begin_or_join("project-3", Some("0.1.56".into()), UpdateSource::Cnb, RequestId(1));
        assert!(!updates.forget_window("project-3"));
        assert!(!updates.claim_announcement("project-4", "0.1.56", true));
    }
}

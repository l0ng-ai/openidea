//! Code plugins of remote projects:
//! Wasm runs where the project is, so `openidea-server` hosts the desktop's
//! code plugins and they read, search, run processes and publish diagnostics
//! on the remote machine.
//!
//! The desktop stays the authority over what is installed and granted. It
//! pushes its live code plugins with [`SYNC_PACKAGES`]: first their digests
//! and grants, then the files of those the server doesn't have (one package
//! per request); a package missing from every desktop's list is uninstalled. The server
//! installs them under `<data>/remote-plugins` and records the desktop's
//! grants (a `process:` grant is pinned to the program on this machine's
//! `PATH`).
//!
//! The commands a window needs at run time (`plugin_run_command`, `plugin_post_events`, …) are
//! `#[command]`s served by every project host, so a remote window's UI routes them here
//! unchanged. Plugin results come back as `plugin`
//! notifications ([`PluginEventMessage`]); secrets stay in the desktop's
//! keychain and are asked for with a `plugin_secret` request
//! ([`SecretRequest`]) when a request header needs one (rule 4).

use super::{Consent, HostWorkspace, PluginEvent, PluginHost, PluginSource, SecretStore};
use crate::catalogue::TrustClass;
use crate::clients::ClientKind;
use crate::ops::blocking;
use crate::rpc::{Dispatcher, PeerHandle};
use base64::Engine as _;
use ide_core::{IdeError, IdeResult};
use ide_extension::{MANIFEST_FILE, ledger};
use ide_plugin::Limits;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The server command the desktop calls with its packages.
pub const SYNC_PACKAGES: &str = "plugin_sync_packages";
/// Server → client notification carrying a [`PluginEventMessage`].
pub const EVENT_NOTIFICATION: &str = "plugin";
/// Server → client request ([`SecretRequest`] → `Option<String>`).
pub const SECRET_REQUEST: &str = "plugin_secret";
/// Mutations of declared secrets, kept on the desktop.
pub const SECRET_WRITE: &str = "plugin_secret_write";
/// OAuth listeners bound on the desktop, never the project server.
pub const AUTH_REQUEST: &str = "plugin_auth";

#[derive(Clone, Serialize, Deserialize)]
pub struct SecretWrite {
    pub plugin: String,
    pub name: String,
    pub value: Option<String>,
}

/// A remote plugin's operation on a desktop OAuth listener.
#[derive(Clone, Serialize, Deserialize)]
pub struct AuthRequest {
    pub plugin: String,
    pub operation: AuthOperation,
}
#[derive(Clone, Serialize, Deserialize)]
pub enum AuthOperation {
    Begin {
        path: String,
        #[serde(default)]
        port: u16,
    },
    Wait {
        id: u64,
        timeout_ms: u32,
    },
    Close {
        id: u64,
    },
    Clear,
}

/// Under the server's data directory.
pub const PLUGINS_DIR: &str = "remote-plugins";
const INCOMING_DIR: &str = "remote-plugins.incoming";
const SECRET_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest a server may hold a desktop OAuth listener open in one request; a disconnect
/// abandons it earlier ([`PluginHost::forget_remote_loopbacks`]).
const REMOTE_AUTH_WAIT_MAX: Duration = Duration::from_secs(10 * 60);
const EVENT_FLUSH: Duration = Duration::from_millis(250);
const TICKS_PER_SUPERVISION: u32 = 20;

/// One live code plugin of the desktop.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePackage {
    pub id: String,
    /// [`package_digest`] of the package.
    pub digest: String,
    /// Capabilities the user granted on the desktop.
    pub granted: Vec<String>,
    /// Disabled packages remain installed so their persistent project data survives.
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
}

fn enabled_by_default() -> bool {
    true
}

/// One file of a package (`path` relative to the package, `data` base64).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PackageFile {
    pub path: String,
    pub data: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSyncReport {
    /// Packages the server needs the files of (send them in another sync).
    pub missing: Vec<String>,
    pub installed: Vec<String>,
    pub removed: Vec<String>,
    /// `id: reason`.
    pub failed: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PluginEventMessage {
    /// The window that invoked the plugin (`None`: every window of the connection).
    pub window: Option<String>,
    pub event: PluginEvent,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SecretRequest {
    pub plugin: String,
    pub name: String,
}

/// Identifies a package's content: the manifest, the files its declarations
/// reference and the component.
pub fn package_digest(dir: &Path, files: &[PathBuf]) -> IdeResult<String> {
    let mut all = files.to_vec();
    all.push(PathBuf::from(MANIFEST_FILE));
    Ok(ledger::package_hash(dir, &all)?)
}

fn sanitize_web_tab_svg(icon: Option<&str>, icon_svg: &mut Option<String>) -> bool {
    let Some(raw) = icon_svg.as_deref() else {
        return true;
    };
    if !icon.is_some_and(ide_plugin::is_web_tab_svg_path) || raw.len() > super::icons::MAX_SVG {
        return false;
    }
    let Ok(clean) = super::icons::sanitize_svg(raw) else {
        return false;
    };
    if clean.len() > super::icons::MAX_SVG {
        return false;
    }
    *icon_svg = Some(clean);
    true
}

/// Validates a remote [`PluginEvent`] and re-sanitizes any embedded SVG markup before delivery.
/// Returns `None` for events a remote server must not trigger on the desktop.
pub fn sanitize_forwarded(mut event: PluginEvent) -> Option<PluginEvent> {
    match &mut event {
        PluginEvent::ExecuteCommand { id, .. } => return plugin_command(id).then_some(event),
        PluginEvent::OpenReviewDiff { plugin_id, session, diff, path, review, .. } => {
            return (valid_id(plugin_id) && super::diff_review::valid_forwarded_review(session, diff, path, review))
                .then_some(event);
        }
        PluginEvent::OpenWebTab { tab, icon_svg, .. } => {
            return (ide_plugin::validate_web_tab(tab).is_ok() && sanitize_web_tab_svg(tab.icon.as_deref(), icon_svg))
                .then_some(event);
        }
        PluginEvent::UpdateWebTab { tab_id, key, patch, icon_svg, .. } => {
            let valid_id = !tab_id.trim().is_empty() && tab_id.len() <= 64 && !tab_id.chars().any(char::is_control);
            return (valid_id
                && ide_plugin::validate_web_tab_key(key).is_ok()
                && ide_plugin::validate_web_tab_patch(patch).is_ok()
                && sanitize_web_tab_svg(patch.icon.as_deref(), icon_svg))
            .then_some(event);
        }
        PluginEvent::RunConfigurationsChanged { plugin_id, root } => {
            let valid_plugin =
                !plugin_id.trim().is_empty() && plugin_id.len() <= 128 && !plugin_id.chars().any(char::is_control);
            let root_str = root.0.to_string_lossy();
            let valid_root =
                !root_str.trim().is_empty() && root_str.len() <= 4096 && !root_str.chars().any(char::is_control);
            return (valid_plugin && valid_root).then_some(event);
        }
        PluginEvent::FailureNotice { plugin_id, plugin_name, restored_version, failure, .. } => {
            let valid_line = |s: &str, max: usize| s.len() <= max && !s.chars().any(char::is_control);
            let valid_detail = failure.detail.len() <= 4096
                && !failure.detail.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\t'));
            let ok = valid_id(plugin_id)
                && !plugin_name.trim().is_empty()
                && valid_line(plugin_name, 256)
                && valid_line(&failure.version, 128)
                && valid_line(&failure.summary, 512)
                && restored_version.as_deref().is_none_or(|v| valid_line(v, 128))
                && valid_detail;
            return ok.then_some(event);
        }
        _ => {}
    }
    let ok = matches!(
        event,
        PluginEvent::RunTargetsChanged
            | PluginEvent::WindowRequest { .. }
            | PluginEvent::ContentTabReply { .. }
            | PluginEvent::OpenDiff { .. }
            | PluginEvent::DecorationsChanged { .. }
            | PluginEvent::ConsoleRulesChanged { .. }
            | PluginEvent::EditorOpen { .. }
            | PluginEvent::EditorRanges { .. }
            | PluginEvent::Notification { .. }
            | PluginEvent::StatusItemChanged { .. }
            | PluginEvent::WindowStatusItemChanged { .. }
            | PluginEvent::OutputChanged { .. }
            | PluginEvent::RevealOutput { .. }
            | PluginEvent::ContextChanged { .. }
            | PluginEvent::HttpEnvironmentChanged { .. }
            | PluginEvent::TaskStarted { .. }
            | PluginEvent::TaskProgress { .. }
            | PluginEvent::TaskEnded { .. }
            | PluginEvent::SubscriptionsChanged
            | PluginEvent::WebsocketReady { .. }
            | PluginEvent::ViewChanged { .. }
            | PluginEvent::ProjectViewRefresh { .. }
            | PluginEvent::ProjectViewSelect { .. }
            | PluginEvent::ViewMessage { .. }
            | PluginEvent::OpenTerminal { .. }
            | PluginEvent::OpenLocation { .. }
            | PluginEvent::OpenLogTab { .. }
            | PluginEvent::CloseWebTab { .. }
            | PluginEvent::WebTabMessage { .. }
            | PluginEvent::CopyToClipboard { .. }
            | PluginEvent::OpenUrl { .. }
            | PluginEvent::PromptRequested { .. }
            | PluginEvent::PromptClosed { .. }
            | PluginEvent::PromptWaiting { .. }
            | PluginEvent::RevealView { .. }
            | PluginEvent::ViewBadgeChanged { .. }
            | PluginEvent::OpenSettings { .. }
            | PluginEvent::CommitRequested { .. }
            | PluginEvent::ClipboardRequested { .. }
            | PluginEvent::LineMarkersChanged { .. }
            | PluginEvent::TabTitleProvidersChanged
            | PluginEvent::InlayHintsChanged { .. }
            | PluginEvent::TabTitlesChanged { .. }
            | PluginEvent::RenderedDocsChanged { .. }
            | PluginEvent::EndpointsChanged { .. }
    );
    ok.then_some(event)
}

/// Whether a plugin event means something to a remote window (the desktop
/// owns the plugin list, themes and consent). The desktop checks it again on
/// arrival via [`sanitize_forwarded`]: a server may send anything, and only
/// what acts on the remote project passes. A command may only be another plugin
/// command, which runs on the server.
pub fn forwarded(event: &PluginEvent) -> bool {
    sanitize_forwarded(event.clone()).is_some()
}

/// `plugin.<plugin id>.<command id>`, as the workbench names plugin commands.
fn plugin_command(id: &str) -> bool {
    id.strip_prefix("plugin.")
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(plugin, command)| !plugin.is_empty() && !command.is_empty() && !command.ends_with('.'))
}

// ---- desktop side -----------------------------------------------------------

/// Whether a plugin is one the desktop sends to remote servers.
fn synced(plugin: &super::LoadedPlugin) -> bool {
    plugin.dev_root.is_none() && !plugin.invalid && plugin.manifest().wasm.is_some()
}

impl PluginHost {
    fn package_files(&self, plugin: &super::LoadedPlugin) -> IdeResult<Vec<PathBuf>> {
        let set = self.prepare(&plugin.pkg).map_err(IdeError::invalid)?;
        Ok(set.files.into_iter().chain(plugin.manifest().wasm.clone()).collect())
    }

    /// The live code plugins (installed or linked) for a remote project's server.
    pub fn remote_packages(&self) -> Vec<RemotePackage> {
        self.remote_packages_for(None)
    }

    /// The live code plugins (installed or linked) for a specific remote project (`project_key`),
    /// respecting per-project enable/disable overrides.
    pub fn remote_packages_for(&self, project_key: Option<&str>) -> Vec<RemotePackage> {
        let plugins: Vec<_> = self.plugins.read().values().cloned().collect();
        let plan = self.project_dependency_plan(project_key);
        plugins
            .iter()
            .filter(|p| synced(p))
            .filter_map(|p| {
                let files = self.package_files(p).ok()?;
                let digest = package_digest(p.dir(), &files).ok()?;
                let granted = p.meta.lock().granted.iter().map(ToString::to_string).collect();
                let enabled = self.runs_remotely(p, project_key, &plan);
                Some(RemotePackage { id: p.id().to_owned(), digest, granted, enabled })
            })
            .collect()
    }

    /// Whether `plugin` is on in remote project `project_key`, whose dependencies are `plan`.
    fn runs_remotely(
        &self,
        plugin: &super::LoadedPlugin,
        project_key: Option<&str>,
        plan: &ide_extension::Plan,
    ) -> bool {
        self.is_enabled_for_key(plugin.id(), project_key)
            && !plan.blocked.contains_key(plugin.id())
            && matches!(plugin.status(), super::PluginStatus::Active | super::PluginStatus::Inactive)
    }

    /// The files of a package for [`SYNC_PACKAGES`], the manifest first.
    pub fn remote_package_files(&self, id: &str) -> IdeResult<Vec<PackageFile>> {
        let plugin = self.get(id)?;
        let files = self.package_files(&plugin)?;
        std::iter::once(PathBuf::from(MANIFEST_FILE))
            .chain(files)
            .map(|rel| {
                let bytes = std::fs::read(plugin.dir().join(&rel))?;
                let path = rel.to_str().ok_or_else(|| IdeError::invalid("non UTF-8 file name"))?.replace('\\', "/");
                Ok(PackageFile { path, data: base64::engine::general_purpose::STANDARD.encode(bytes) })
            })
            .collect()
    }

    /// A plugin the server of remote project `project_key` may act for: one
    /// [`remote_packages_for`](Self::remote_packages_for) sends as enabled. A server may name any
    /// plugin, so this is checked on every request it makes.
    fn remote_plugin(&self, id: &str, project_key: Option<&str>) -> Result<Arc<super::LoadedPlugin>, String> {
        let plugin = self.get(id).map_err(|e| e.message)?;
        if !synced(&plugin) || !self.runs_remotely(&plugin, project_key, &self.project_dependency_plan(project_key)) {
            return Err("plugin not available remotely".into());
        }
        Ok(plugin)
    }

    /// A secret a plugin declares, for its remote instance (`plugin_secret`): only with a current
    /// `secrets` grant, as a request header on this machine needs.
    pub fn declared_secret(&self, project_key: Option<&str>, id: &str, name: &str) -> Option<String> {
        let plugin = self.remote_plugin(id, project_key).ok()?;
        if !plugin.meta.lock().granted.iter().any(|g| g.covers(&ide_extension::Capability::Secrets)) {
            return None;
        }
        if !super::providers::secret_name_ok(
            &super::providers::ui_keys(&self.ui, super::providers::SECRETS_POINT, plugin.id()),
            &super::providers::ui_keys(&self.ui, super::providers::SECRET_GROUPS_POINT, plugin.id()),
            name,
        ) {
            return None;
        }
        let store = self.shared.secrets.read().clone();
        store.get(plugin.id(), name)
    }
}

// ---- server side ------------------------------------------------------------

/// The plugin host of `openidea-server`.
pub struct RemotePlugins {
    host: Arc<PluginHost>,
    incoming: PathBuf,
    manifests: PathBuf,
    sync: Mutex<()>,
}

/// Secrets from the desktop's keychain, asked for when used.
struct ClientSecrets {
    peer: Arc<dyn PeerHandle>,
    runtime: tokio::runtime::Handle,
}

impl SecretStore for ClientSecrets {
    fn get(&self, plugin: &str, name: &str) -> Option<String> {
        let peer = self.peer.current()?;
        let request = SecretRequest { plugin: plugin.to_owned(), name: name.to_owned() };
        let ask = async move {
            tokio::time::timeout(SECRET_TIMEOUT, peer.request::<_, Option<String>>(SECRET_REQUEST, request, None)).await
        };
        // Plugin threads block on the runtime; a runtime worker (a host
        // command asking) must leave its thread to the other tasks first.
        let answer = if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| self.runtime.block_on(ask))
        } else {
            self.runtime.block_on(ask)
        };
        match answer {
            Ok(Ok(value)) => value,
            Ok(Err(e)) => {
                tracing::warn!("plugin secret {plugin}/{name}: {e}");
                None
            }
            Err(_) => None,
        }
    }

    fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
        let peer = self.peer.current().ok_or("desktop disconnected")?;
        let request = SecretWrite { plugin: plugin.into(), name: name.into(), value: value.map(str::to_owned) };
        let ask = async {
            tokio::time::timeout(SECRET_TIMEOUT, peer.request::<_, Result<(), String>>(SECRET_WRITE, request, None))
                .await
        };
        let answer = if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| self.runtime.block_on(ask))
        } else {
            self.runtime.block_on(ask)
        };
        answer.map_err(|_| "desktop timed out".to_owned())?.map_err(|e| e.to_string())?
    }

    /// The desktop's keychain has no enumeration request; writes are capped
    /// there (`remote_secret_write`), so an empty list only skips the local
    /// pre-check.
    fn names(&self, _plugin: &str) -> Vec<String> {
        Vec::new()
    }
}

impl RemotePlugins {
    /// Creates the host over `<data_dir>/remote-plugins`, loads what earlier
    /// sessions installed and starts event delivery and supervision.
    pub fn start<P: PeerHandle>(data_dir: &Path, projects: &Arc<crate::Host>, peer: Arc<P>) -> IdeResult<Arc<Self>> {
        let peer: Arc<dyn PeerHandle> = peer;
        let sink_peer = peer.clone();
        let sink = move |client: Option<&str>, event: PluginEvent| {
            if let Some(event) = sanitize_forwarded(event)
                && let Some(p) = sink_peer.current()
            {
                let _ = p.notify(EVENT_NOTIFICATION, PluginEventMessage { window: client.map(str::to_owned), event });
            }
        };
        let mut host = PluginHost::new(data_dir.join(PLUGINS_DIR), Arc::new(sink), Limits::default())?;
        host.owns_secrets = false;
        let host = Arc::new(host);
        host.connect_plugins();
        host.set_net_hosts_session_only();
        projects.set_plugin_host(&host);
        host.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(projects)))));
        host.set_secret_store(Arc::new(ClientSecrets { peer: peer.clone(), runtime: projects.runtime.clone() }));
        *host.shared.loopbacks.write() = Arc::new(ClientLoopbacks { peer, runtime: projects.runtime.clone() });
        let trust = Arc::downgrade(projects);
        host.set_project_policy(Arc::new(move |root| {
            trust.upgrade().is_some_and(|h| h.trust.trusted(root).unwrap_or(false))
        }));
        super::set_editor_providers(Some(&host));
        ide_language::set_external_syntax(Some(host.syntax_provider()));
        ide_run::set_external_detection(Some(host.run_detection()));
        host.load_all();
        spawn_supervision(&host)?;
        super::run_metrics::spawn_run_metrics_worker(&host)?;
        Ok(Arc::new(Self {
            host,
            incoming: data_dir.join(INCOMING_DIR),
            manifests: data_dir.join("remote-plugin-manifests.json"),
            sync: Mutex::new(()),
        }))
    }

    pub fn host(&self) -> &Arc<PluginHost> {
        &self.host
    }

    /// Sync for a standalone host without a named desktop.
    pub fn sync(&self, packages: Vec<RemotePackage>, files: BTreeMap<String, Vec<PackageFile>>) -> PackageSyncReport {
        self.sync_for(None, packages, files)
    }

    // The daemon and its packages outlive individual connections. Keep only IDs here:
    // another desktop's list protects data from uninstall, never grants capabilities.
    fn wanted(&self, desktop: Option<&str>, packages: &[RemotePackage]) -> IdeResult<BTreeSet<String>> {
        let mut manifests: BTreeMap<String, BTreeSet<String>> = match std::fs::read(&self.manifests) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::from)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        let mut wanted: BTreeSet<_> = packages.iter().filter(|p| valid_id(&p.id)).map(|p| p.id.clone()).collect();
        if let Some(desktop) = desktop {
            let previous = manifests.remove(desktop).unwrap_or_default();
            if previous != wanted {
                if !wanted.is_empty() {
                    manifests.insert(desktop.to_owned(), wanted.clone());
                }
                let bytes = serde_json::to_vec(&manifests).map_err(std::io::Error::from)?;
                ide_vfs::write_atomic_strict(&self.manifests, &bytes)?;
            }
        }
        wanted.extend(manifests.into_values().flatten());
        Ok(wanted)
    }

    fn sync_for(
        &self,
        desktop: Option<&str>,
        packages: Vec<RemotePackage>,
        mut files: BTreeMap<String, Vec<PackageFile>>,
    ) -> PackageSyncReport {
        let _guard = self.sync.lock();
        let mut report = PackageSyncReport::default();
        let mut callers: Vec<(RemotePackage, Consent)> = Vec::new();
        let wanted = match self.wanted(desktop, &packages) {
            Ok(ids) => ids,
            Err(e) => {
                report.failed.push(format!("remote plugin manifests: {e}"));
                return report;
            }
        };
        let installed: Vec<String> = self
            .host
            .plugins
            .read()
            .values()
            .filter(|p| p.source == PluginSource::Installed)
            .map(|p| p.id().to_owned())
            .collect();
        for id in installed.iter().filter(|id| !wanted.contains(id.as_str())) {
            match self.host.uninstall(id) {
                Ok(()) => report.removed.push(id.clone()),
                Err(e) => report.failed.push(format!("{id}: {e}")),
            }
        }
        for pkg in packages {
            if !valid_id(&pkg.id) {
                report.failed.push(format!("{}: invalid plugin id", pkg.id));
                continue;
            }
            // A previous cleanup may have failed (including on an older server).
            // Finish it before comparing digests or applying grants to a placeholder.
            let pending = self.host.plugins.read().get(&pkg.id).is_some_and(|p| p.meta.lock().uninstalling);
            if pending && let Err(e) = self.host.uninstall(&pkg.id) {
                report.failed.push(format!("{}: {e}", pkg.id));
                continue;
            }
            if !pkg.enabled {
                if self.host.info_of(&pkg.id).is_ok()
                    && let Err(e) = self.host.set_enabled(&pkg.id, false)
                {
                    report.failed.push(format!("{}: {e}", pkg.id));
                }
                continue;
            }
            // The desktop asked the user, change of signer included.
            let consent = Consent { optional: pkg.granted.clone(), signer_change: true };
            if pkg.granted.iter().any(|cap| cap.starts_with("plugin:")) {
                callers.push((pkg.clone(), consent.clone()));
            }
            if self.current_digest(&pkg.id).as_deref() == Some(pkg.digest.as_str()) {
                if let Err(e) = self.follow_grants(&pkg, &consent) {
                    report.failed.push(format!("{}: {e}", pkg.id));
                }
                continue;
            }
            match files.remove(&pkg.id) {
                None => report.missing.push(pkg.id),
                Some(list) => match self.install(&pkg, list, &consent) {
                    Ok(()) => report.installed.push(pkg.id),
                    Err(e) => report.failed.push(format!("{}: {}", pkg.id, e.message)),
                },
            }
        }
        // The grant of an API holds once the plugin exposing it is there, which may have come after.
        for (pkg, consent) in callers {
            if self.current_digest(&pkg.id).as_deref() == Some(pkg.digest.as_str())
                && let Err(e) = self.follow_grants(&pkg, &consent)
            {
                report.failed.push(format!("{}: {e}", pkg.id));
            }
        }
        report
    }

    fn current_digest(&self, id: &str) -> Option<String> {
        let plugin = self.host.plugins.read().get(id).cloned()?;
        if plugin.source != PluginSource::Installed || plugin.invalid {
            return None;
        }
        let files = self.host.package_files(&plugin).ok()?;
        package_digest(plugin.dir(), &files).ok()
    }

    fn follow_grants(&self, pkg: &RemotePackage, consent: &Consent) -> IdeResult<()> {
        let info = self.host.info_of(&pkg.id)?;
        let have: BTreeSet<&str> = info.capabilities.iter().filter(|c| c.granted).map(|c| c.id.as_str()).collect();
        let want: BTreeSet<&str> = pkg.granted.iter().map(String::as_str).collect();
        if have != want || info.status == super::PluginStatus::NeedsConsent {
            self.host.grant(&pkg.id, consent)?;
        }
        if info.status == super::PluginStatus::Disabled {
            self.host.set_enabled(&pkg.id, true)?;
        }
        Ok(())
    }

    fn install(&self, pkg: &RemotePackage, files: Vec<PackageFile>, consent: &Consent) -> IdeResult<()> {
        let dir = self.incoming.join(&pkg.id);
        let _ = std::fs::remove_dir_all(&dir);
        let result = (|| {
            let mut rels = Vec::new();
            for f in files {
                let rel = safe_relative(&f.path)?;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(f.data.as_bytes())
                    .map_err(|e| IdeError::invalid(format!("{}: {e}", f.path)))?;
                let to = dir.join(&rel);
                if let Some(parent) = to.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&to, bytes)?;
                if rel != Path::new(MANIFEST_FILE) {
                    rels.push(rel);
                }
            }
            if package_digest(&dir, &rels)? != pkg.digest {
                return Err(IdeError::invalid("the package arrived incomplete or changed"));
            }
            let info = self.host.install_from_dir(&dir, consent)?;
            if info.id != pkg.id {
                let _ = self.host.uninstall(&info.id);
                return Err(IdeError::invalid(format!("the package is plugin {:?}", info.id)));
            }
            Ok(())
        })();
        let _ = std::fs::remove_dir_all(&dir);
        result
    }

    /// [`SYNC_PACKAGES`]; the plugin commands of remote windows are `#[command]`s.
    pub fn register(self: &Arc<Self>, d: &mut Dispatcher) {
        let this = self.clone();
        d.add(SYNC_PACKAGES, TrustClass::Trusted, move |c| {
            let this = this.clone();
            async move {
                let packages: Vec<RemotePackage> = c.arg("packages")?;
                let files: Option<BTreeMap<String, Vec<PackageFile>>> = c.arg("files")?;
                blocking(move || {
                    // All windows and the upload stream use <desktop id>.<window>.
                    let desktop = match &c.client {
                        Some(ClientKind::Desktop(Some(name))) => name.split_once('.').map(|(id, _)| id),
                        _ => None,
                    };
                    Ok(this.sync_for(desktop, packages, files.unwrap_or_default()))
                })
                .await
            }
        });
    }
}

/// Starts the plugins that activate at startup, then delivers events and supervises. On its own
/// thread: a plugin's host calls block on the runtime, which a runtime thread must not do, and a
/// slow one must not keep the server from getting ready.
fn spawn_supervision(host: &Arc<PluginHost>) -> IdeResult<()> {
    let wake = host.event_wake();
    let host = Arc::downgrade(host);
    std::thread::Builder::new().name("remote-plugins".into()).spawn(move || {
        if let Some(host) = host.upgrade() {
            host.startup_finished();
        }
        let mut tick_due = Instant::now() + EVENT_FLUSH * TICKS_PER_SUPERVISION;
        loop {
            wake.wait(EVENT_FLUSH);
            let Some(host) = host.upgrade() else { return };
            host.flush_events();
            if Instant::now() >= tick_due {
                tick_due = Instant::now() + EVENT_FLUSH * TICKS_PER_SUPERVISION;
                host.tick();
            }
        }
    })?;
    Ok(())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

/// `path` as a relative path inside a package (no `..`, no root).
fn safe_relative(path: &str) -> IdeResult<PathBuf> {
    let p = Path::new(path);
    if path.is_empty() || !p.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(IdeError::invalid(format!("invalid file path {path:?} in package")));
    }
    Ok(p.to_path_buf())
}

struct ClientLoopbacks {
    peer: Arc<dyn PeerHandle>,
    runtime: tokio::runtime::Handle,
}
impl ClientLoopbacks {
    fn request(
        &self,
        plugin: &str,
        operation: AuthOperation,
        cancel: Option<ide_core::CancellationToken>,
    ) -> Result<serde_json::Value, ide_plugin::HostError> {
        let peer = self.peer.current().ok_or(ide_plugin::HostError::Cancelled)?;
        let timeout = match &operation {
            AuthOperation::Wait { timeout_ms, .. } => Duration::from_millis(u64::from(*timeout_ms)) + SECRET_TIMEOUT,
            _ => SECRET_TIMEOUT,
        };
        let request = AuthRequest { plugin: plugin.into(), operation };
        let ask = async {
            tokio::time::timeout(
                timeout,
                peer.request::<_, Result<serde_json::Value, ide_plugin::HostError>>(AUTH_REQUEST, request, cancel),
            )
            .await
            .map_err(|_| ide_plugin::HostError::Failed("desktop OAuth request timed out".into()))?
            .map_err(|e| ide_plugin::HostError::Failed(e.to_string()))?
        };
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| self.runtime.block_on(ask))
        } else {
            self.runtime.block_on(ask)
        }
    }
}
impl super::auth::Service for ClientLoopbacks {
    fn begin_on(
        &self,
        plugin: &str,
        _window: &str,
        path: &str,
        port: u16,
    ) -> Result<(u64, String), ide_plugin::HostError> {
        let (id, uri): (u64, String) =
            serde_json::from_value(self.request(plugin, AuthOperation::Begin { path: path.into(), port }, None)?)
                .map_err(|e| ide_plugin::HostError::Failed(e.to_string()))?;
        if port != 0 && !uri.contains(&format!(":{port}/")) {
            self.close(plugin, id);
            return Err(ide_plugin::HostError::Failed(format!(
                "desktop OpenIDEA does not support fixed OAuth loopback port {port}; update desktop OpenIDEA"
            )));
        }
        Ok((id, uri))
    }
    fn wait(
        &self,
        plugin: &str,
        id: u64,
        timeout: Duration,
        cancel: &ide_core::CancellationToken,
    ) -> Result<Option<String>, ide_plugin::HostError> {
        let result = self.request(
            plugin,
            AuthOperation::Wait { id, timeout_ms: timeout.as_millis().min(u128::from(u32::MAX)) as u32 },
            Some(cancel.clone()),
        );
        if cancel.is_cancelled() {
            self.close(plugin, id);
            return Err(ide_plugin::HostError::Cancelled);
        }
        serde_json::from_value(result?).map_err(|e| ide_plugin::HostError::Failed(e.to_string()))
    }
    fn close(&self, plugin: &str, id: u64) {
        let _ = self.request(plugin, AuthOperation::Close { id }, None);
    }
    fn clear(&self, plugin: &str) {
        let _ = self.request(plugin, AuthOperation::Clear, None);
    }
    fn forget_window(&self, _: &str) {}
}

impl PluginHost {
    /// A remote instance may mutate only declared secrets with a current grant.
    pub fn remote_secret_write(&self, project_key: Option<&str>, request: SecretWrite) -> Result<(), String> {
        let plugin = self.remote_plugin(&request.plugin, project_key)?;
        if !plugin.meta.lock().granted.iter().any(|g| g.covers(&ide_extension::Capability::Secrets)) {
            return Err("secrets capability not granted".into());
        }
        if !super::providers::secret_name_ok(
            &super::providers::ui_keys(&self.ui, super::providers::SECRETS_POINT, plugin.id()),
            &super::providers::ui_keys(&self.ui, super::providers::SECRET_GROUPS_POINT, plugin.id()),
            &request.name,
        ) {
            return Err("undeclared secret".into());
        }
        let value = request.value.as_deref();
        if value.is_some_and(|v| v.len() > 64 << 10) {
            return Err("secret value too long".into());
        }
        let store = self.shared.secrets.read().clone();
        if value.is_some() && store.get(plugin.id(), &request.name).is_none() {
            let count = store.names(plugin.id()).len();
            if count >= super::MAX_SECRETS_PER_PLUGIN {
                return Err(format!("plugin stores at most {} secrets", super::MAX_SECRETS_PER_PLUGIN));
            }
        }
        store.set(plugin.id(), &request.name, value)
    }
    /// Serves a connected remote instance using this connection's actual window.
    pub fn remote_auth(
        &self,
        project_key: Option<&str>,
        window: &str,
        request: AuthRequest,
    ) -> Result<serde_json::Value, ide_plugin::HostError> {
        if matches!(&request.operation, AuthOperation::Begin { .. } | AuthOperation::Wait { .. }) {
            self.remote_plugin(&request.plugin, project_key).map_err(ide_plugin::HostError::NotFound)?;
        }
        let owner = format!("remote:{window}:{}", request.plugin);
        let service = self.shared.loopbacks.read().clone();
        let result = match request.operation {
            AuthOperation::Begin { path, port } => {
                if self.shared.client_closed(window) {
                    return Err(ide_plugin::HostError::Cancelled);
                }
                serde_json::to_value(service.begin_on(&owner, window, &path, port)?)
            }
            AuthOperation::Wait { id, timeout_ms } => serde_json::to_value(service.wait(
                &owner,
                id,
                Duration::from_millis(u64::from(timeout_ms)).min(REMOTE_AUTH_WAIT_MAX),
                &ide_core::CancellationToken::new(),
            )?),
            AuthOperation::Close { id } => {
                service.close(&owner, id);
                Ok(serde_json::Value::Null)
            }
            AuthOperation::Clear => {
                service.clear(&owner);
                Ok(serde_json::Value::Null)
            }
        };
        result.map_err(|e| ide_plugin::HostError::Failed(e.to_string()))
    }
    /// A remote transport closed; abandon its browser listeners.
    pub fn forget_remote_loopbacks(&self, window: &str) {
        self.shared.loopbacks.read().forget_window(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_paths_stay_inside_the_package() {
        assert!(safe_relative("dist/plugin.wasm").is_ok());
        for bad in ["", "../x", "/etc/passwd", "a/../../b", "./x"] {
            assert!(safe_relative(bad).is_err(), "{bad}");
        }
        assert!(valid_id("ai-completion"));
        assert!(!valid_id("../x") && !valid_id(".data") && !valid_id(""));
    }

    fn execute(id: &str) -> PluginEvent {
        PluginEvent::ExecuteCommand {
            request_id: "1".into(),
            id: id.into(),
            arg: Some(r"\\host.example\share\pkg".into()),
            chain: vec!["tools".into()],
        }
    }

    #[test]
    fn a_server_runs_only_plugin_commands_in_the_desktop_window() {
        assert!(forwarded(&execute("plugin.tools.build")));
        assert!(forwarded(&execute("plugin.acme.tools.build.all")));
        for id in [
            "plugins.installFromDisk",
            "project.revokeTrust",
            "project.removeTrustedLocation",
            "ssh.startSession",
            "file.openProjectPath",
            "terminal.runCommand",
            "plugin.",
            "plugin.tools",
            "plugin..build",
            "plugin.tools.",
        ] {
            assert!(!forwarded(&execute(id)), "{id}");
        }
    }

    #[test]
    fn forwarded_reviews_require_a_valid_session_and_snapshot() {
        let mut event = PluginEvent::OpenReviewDiff {
            plugin_id: "tools".into(),
            session: uuid::Uuid::new_v4().to_string(),
            diff: ide_plugin::FileDiff { right: Some("line".into()), ..Default::default() },
            path: "src/main.rs".into(),
            review: ide_plugin::DiffReview::default(),
            at: Some(ide_plugin::DiffPosition { line: 42, side: ide_plugin::ReviewSide::Right }),
        };
        assert!(matches!(
            sanitize_forwarded(event.clone()),
            Some(PluginEvent::OpenReviewDiff {
                at: Some(ide_plugin::DiffPosition { line: 42, side: ide_plugin::ReviewSide::Right }),
                ..
            })
        ));
        if let PluginEvent::OpenReviewDiff { session, .. } = &mut event {
            *session = "../bad".into();
        }
        assert!(!forwarded(&event));
        if let PluginEvent::OpenReviewDiff { session, review, .. } = &mut event {
            *session = uuid::Uuid::new_v4().to_string();
            review.threads.push(ide_plugin::ReviewThread {
                id: "one".into(),
                side: ide_plugin::ReviewSide::Left,
                start: 0,
                end: 0,
                resolved: false,
                can_reply: false,
                can_resolve: false,
                comments: vec![ide_plugin::ReviewComment {
                    author: "Reviewer".into(),
                    body: "text".into(),
                    date: "Today".into(),
                }],
            });
        }
        assert!(!forwarded(&event), "the file has no left side");
    }

    #[test]
    fn a_server_does_not_open_desktop_folders() {
        let open = PluginEvent::OpenProject {
            plugin_id: "tools".into(),
            path: r"\\host.example\share\project".into(),
            new_window: true,
        };
        assert!(!forwarded(&open));
    }

    #[test]
    fn run_configurations_changed_requires_valid_plugin_and_root() {
        let valid = PluginEvent::RunConfigurationsChanged {
            plugin_id: "bazel".into(),
            root: ide_core::ipc_path::IpcPath("/repo".into()),
        };
        assert!(forwarded(&valid));
        for bad in [
            PluginEvent::RunConfigurationsChanged {
                plugin_id: "".into(),
                root: ide_core::ipc_path::IpcPath("/repo".into()),
            },
            PluginEvent::RunConfigurationsChanged {
                plugin_id: "bad\nid".into(),
                root: ide_core::ipc_path::IpcPath("/repo".into()),
            },
            PluginEvent::RunConfigurationsChanged {
                plugin_id: "bazel".into(),
                root: ide_core::ipc_path::IpcPath("".into()),
            },
            PluginEvent::RunConfigurationsChanged {
                plugin_id: "bazel".into(),
                root: ide_core::ipc_path::IpcPath("/repo\0".into()),
            },
        ] {
            assert!(!forwarded(&bad), "{bad:?}");
        }
    }

    #[test]
    fn failure_notice_requires_valid_bounded_fields() {
        let valid = PluginEvent::FailureNotice {
            plugin_id: "acme.weread".into(),
            plugin_name: "WeRead".into(),
            disabled: true,
            restored_version: None,
            failure: super::super::PluginFailure {
                kind: super::super::PluginFailureKind::Crash,
                version: "0.2.1".into(),
                summary: "crashed (panic / unreachable)".into(),
                detail: "crashed (panic / unreachable)\npanicked at src/lib.rs:10:5".into(),
                reportable: true,
            },
        };
        assert!(forwarded(&valid));
        let mut bad_id = valid.clone();
        if let PluginEvent::FailureNotice { plugin_id, .. } = &mut bad_id {
            *plugin_id = "../escape".into();
        }
        assert!(!forwarded(&bad_id));
        let mut oversized = valid.clone();
        if let PluginEvent::FailureNotice { failure, .. } = &mut oversized {
            failure.detail = "x".repeat(4097);
        }
        assert!(!forwarded(&oversized));
        let mut control = valid;
        if let PluginEvent::FailureNotice { failure, .. } = &mut control {
            failure.detail = "line\x1b[31mred".into();
        }
        assert!(!forwarded(&control));
    }
}

//! The plugin host: assembles the extension
//! registry (`ide-extension`), the grant ledger and the Wasm runtime
//! (`ide-plugin`). It runs where the project is — in the desktop app for local
//! projects, in `openidea-server` for remote ones; the desktop shell only adapts
//! it to Tauri commands.
//!
//! Lifecycle of a package: its manifest is parsed and every declaration
//! validated by its extension point (no side effects); the grant ledger decides
//! whether it may load (project and new plugins wait for the user's consent);
//! then its contributions are committed all or nothing. Code is instantiated
//! only when one of its activation events fires (a command runs, or start-up
//! finished for `on-startup-finished`).
//!
//! Sources: `<plugins_dir>/<id>/` (installed), `<project>/.openidea/plugins/*/`
//! (project plugins, loaded by [`PluginHost::sync_project`] for trusted
//! projects) and folders linked with `openidea-plugin link` (`links.json`).

mod api;
pub(crate) use api::net_runtime;
mod auth;
mod build_graph;
pub mod commands;
pub mod commit;
mod console_rules;
mod construct;
mod database;
mod dependencies;
pub mod devices;
pub(crate) mod diagnostics;
mod diff_review;
pub mod docs;
mod editor_context;
mod endpoints;
mod event_paths;
mod event_wake;
mod execution;
mod external_watch;
mod files_changed;
mod git_actions;
mod hover;
mod http_secrets;
mod http_stream;
mod icon_extensions;
mod icon_patterns;
mod icon_settings;
mod icons;
pub mod index_ops;
pub(crate) mod injections;
mod inlay_hints;
mod install;
mod install_set;
pub mod intellij;
mod ipc;
mod java_agents;
pub mod language_features;
mod linked_watch;
mod market;
mod mcp;
pub mod navigation;
mod net_requests;
mod network_inbox;
mod pending_updates;
mod plugin_apis;
mod points;
mod problems_changed;
mod programs;
mod project_generators;
mod project_structure;
mod project_view;
mod providers;
pub mod remote;
pub mod remote_host;
mod report;
mod run_detectors;
pub mod run_targets;
mod screenshots;
pub mod search;
mod semantic_tokens;
mod skills;
mod snippets;
mod ssh;
mod theme;
mod types;
pub mod ui_points;
pub mod views;
pub mod web;
mod websocket;

pub use api::{CredentialSecretStore, FileSecretStore, HostWorkspace, PluginWorkspace, SecretStore};
pub use build_graph::{BuildGraph, GradleModule};
pub use construct::{PluginHostConfig, PluginHostTiming, construct};
pub use docs::{MAX_PLUGIN_DOC, PluginDocs, explain_capabilities, plugin_docs};
pub use event_wake::EventWake;
pub(crate) use execution::plugin_run_config_owner;
pub(crate) use hover::{merge as merge_hover, shown_image as hover_image};
pub use icons::{
    MAX_PLUGIN_ICON, map_asset as icon_theme_map_asset, plugin_icon, sanitize_svg, svg_prefix as icon_theme_svg_prefix,
};
pub(crate) use inlay_hints::merge as merge_inlay_hints;
pub use install_set::ConsentedPackage;
pub use market::{
    DownloadWatch, INDEX_FILE as MARKET_INDEX_FILE, MarketPlugin, OFFICIAL_INDEX as OFFICIAL_MARKET_INDEX,
    OFFICIAL_PUBLISHER, reachable_from as market_href_reachable_from, read_url as read_market_url,
    resolve as resolve_market_href,
};
pub use points::{COMMANDS, CommandDecl, register_builtin_points};
pub use providers::{ProviderKind, RenamePolicyCheck, set_editor_providers};
pub(crate) use providers::{RenameEdits, editor_plugin_host, editor_providers as editor_providers_for};
pub(crate) use run_detectors::{DEBUG_BUILD, DEBUG_BUILD_SUFFIX};
pub use screenshots::{PluginScreenshot, plugin_screenshots, write_bundle as write_screenshot_bundle};
pub(crate) use semantic_tokens::merge as merge_semantic_tokens;
pub use theme::{ThemeDef, ThemeKind};
pub use types::*;

use ide_core::{IdeError, IdeResult, LanguageId};
use ide_extension::ledger::{self, BinaryGrant, Decision, Ledger, Request, Subject};
use ide_extension::{
    ActivationEvent, Capability, CapabilityInfo, ContributionIndex, ExtensionRegistry, MANIFEST_FILE, Manifest,
    Package, UiContribution, UiStore,
};
use ide_language::plugin_point::PluginLanguages;
use ide_language::{LanguageConfig, LanguageRegistry, ProgramPin};
use ide_plugin::{
    Actor, ActorError, CANCELLED, CallError, HostApi, HostError, Invocation, Limits, PluginEngine, Runtime,
    RuntimeSetup, SoftBudgetLogThrottle,
};
use parking_lot::{Condvar, Mutex, ReentrantMutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const STATE_FILE: &str = "state.json";

/// Ceiling on one plugin's stored secrets, declared or group entries.
pub const MAX_SECRETS_PER_PLUGIN: usize = 256;
const LINKS_FILE: &str = "links.json";
/// Project plugins live here, relative to a project root.
pub const DEV_PLUGINS_DIR: &str = ".openidea/plugins";

/// Canonical persistence key for a local project's per-project plugin overrides.
pub fn local_project_key(root: &Path) -> String {
    let canonical = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    ide_core::ipc_path::to_ipc(&canonical)
}

#[derive(Default, Serialize, Deserialize)]
struct PersistedState {
    #[serde(default)]
    disabled: BTreeSet<String>,
    /// Per-project plugin enable/disable overrides keyed by canonical local path or remote key.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    project_overrides: BTreeMap<String, BTreeMap<String, bool>>,
    #[serde(default)]
    theme: Option<ThemeRef>,
    /// Marketplace index URL (or folder path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    market_url: Option<String>,
}

impl PersistedState {
    fn enabled_for_key(&self, id: &str, project_key: Option<&str>) -> bool {
        if let Some(key) = project_key
            && let Some(&override_val) = self.project_overrides.get(key).and_then(|m| m.get(id))
        {
            return override_val;
        }
        !self.disabled.contains(id)
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct ThemeRef {
    plugin: String,
    theme: String,
    /// The theme's window frame colour as the UI resolved it (`#rrggbb[aa]`), so
    /// new windows open in it before the plugin is loaded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    frame: Option<String>,
}

#[derive(Default, Deserialize)]
struct Links {
    #[serde(default)]
    paths: Vec<PathBuf>,
}

struct Meta {
    uninstalling: bool,
    status: PluginStatus,
    error: Option<String>,
    last_failure: Option<PluginFailure>,
    warnings: Vec<String>,
    /// Capabilities the ledger granted (valid while live).
    granted: Vec<Capability>,
    /// Required capabilities still awaiting consent (`NeedsConsent`).
    pending: Vec<Capability>,
    /// Capabilities the declarations need beyond the manifest (`process:` of a language server).
    declared_extra: Vec<Capability>,
    stats: PluginStats,
    /// Durations of the recent calls (ms), for the p95.
    latencies: VecDeque<f32>,
    /// Consecutive crashes; reset by a call that returns.
    failures: u32,
    /// No restart before this (backoff after a crash).
    retry_at: Option<Instant>,
    /// The component exports `syntax-provider` (known once activated).
    has_syntax: bool,
    /// Known before activation can publish target registrations.
    has_run_target_validation: bool,
    /// Next `on-schedule` activation.
    next_schedule: Option<Instant>,
    /// The trusted publisher of a signed installed package.
    publisher: Option<String>,
}

impl Meta {
    fn new() -> Self {
        Self {
            uninstalling: false,
            status: PluginStatus::Disabled,
            error: None,
            last_failure: None,
            warnings: Vec::new(),
            granted: Vec::new(),
            pending: Vec::new(),
            declared_extra: Vec::new(),
            stats: PluginStats::default(),
            latencies: VecDeque::new(),
            failures: 0,
            retry_at: None,
            has_syntax: false,
            has_run_target_validation: false,
            publisher: None,
            next_schedule: None,
        }
    }

    fn record_call(&mut self, elapsed: Duration, ok: bool) {
        let ms = elapsed.as_secs_f64() * 1000.0;
        self.stats.calls += 1;
        self.stats.max_call_ms = self.stats.max_call_ms.max(ms);
        if !ok {
            self.stats.errors += 1;
        }
        if self.latencies.len() == LATENCY_WINDOW {
            self.latencies.pop_front();
        }
        self.latencies.push_back(ms as f32);
    }

    fn p95(&self) -> f64 {
        if self.latencies.is_empty() {
            return 0.0;
        }
        let mut sorted: Vec<f32> = self.latencies.iter().copied().collect();
        sorted.sort_by(f32::total_cmp);
        f64::from(sorted[(sorted.len() * 95).div_ceil(100).saturating_sub(1)])
    }
}

/// Calls kept for the latency percentile.
const LATENCY_WINDOW: usize = 128;

/// Events waiting for one plugin (from one window).
struct EventQueue {
    since: Instant,
    last_event: Instant,
    events: Vec<WorkbenchEvent>,
    files_source: Option<files_changed::Source>,
}

/// Most events queued per plugin and window; older ones are dropped.
const MAX_QUEUED_EVENTS: usize = 500;
/// How long events for a plugin that is not running are collected before it
/// is activated to receive them.
const IDLE_BATCH: Duration = Duration::from_secs(2);
/// Maximum delay for debounced events before forcing delivery.
const MAX_DEBOUNCE_WAIT: Duration = Duration::from_secs(5);

struct LoadedPlugin {
    pkg: Package,
    /// Cache-busting revision segment for `<plugin_id>/<revision>/<entry>` web URLs.
    web_revision: String,
    /// Read at load so disabled and failed plugins show it too.
    icon: Option<ide_extension::package::PluginIcon>,
    /// Resolved Overview / What's New docs and their locale variants.
    docs: PluginDocs,
    /// The manifest failed to parse: `pkg` is a placeholder.
    invalid: bool,
    source: PluginSource,
    /// Project that owns a project plugin.
    dev_root: Option<PathBuf>,
    meta: Mutex<Meta>,
    /// Serializes starting and stopping this plugin's instance so `runtime`
    /// stays a leaf lock and never spans Wasm activation or host callbacks.
    activating: Mutex<()>,
    /// The running instance, on its own thread.
    runtime: Mutex<Option<Arc<Actor>>>,
    /// Event batches handed to the actor and not finished yet.
    batches: Arc<Mutex<Batches>>,
    /// Check for the optional export once per loaded package, before starting any guest code.
    mcp_visibility: std::sync::OnceLock<bool>,
    /// Per-call-kind soft-budget warning throttle, kept across runtime restarts.
    soft_budget_log: SoftBudgetLogThrottle,
}

#[derive(Default)]
struct Batches {
    /// Posted, not finished.
    pending: u32,
    /// Kinds of the batch being handled right now.
    running: Option<BTreeSet<EventKind>>,
    files_pending: HashMap<FilesQueueKey, PendingFiles>,
    running_token: Option<Arc<()>>,
    /// The instance and window (with its project) that last got `window-focused`.
    focused: Option<(std::sync::Weak<Actor>, FilesQueueKey)>,
}

type FilesQueueKey = (Option<String>, Option<PathBuf>);

struct PendingFiles {
    queue: EventQueue,
    actor: std::sync::Weak<Actor>,
    token: Arc<()>,
}

/// Dropping a posted job must release its mailbox even when the actor never runs it.
struct BatchTicket {
    batches: Arc<Mutex<Batches>>,
    files_key: Option<FilesQueueKey>,
    token: Arc<()>,
}

impl Drop for BatchTicket {
    fn drop(&mut self) {
        let mut batches = self.batches.lock();
        if let Some(key) = &self.files_key
            && batches.files_pending.get(key).is_some_and(|p| Arc::ptr_eq(&p.token, &self.token))
        {
            batches.files_pending.remove(key);
        }
        batches.pending = batches.pending.saturating_sub(1);
        if batches.running_token.as_ref().is_some_and(|token| Arc::ptr_eq(token, &self.token)) {
            batches.running = None;
            batches.running_token = None;
        }
    }
}

impl LoadedPlugin {
    /// Statistics of one call; a call that returned (`healthy`) ends a crash streak.
    fn record_call(&self, elapsed: Duration, ok: bool, healthy: bool) {
        let mut meta = self.meta.lock();
        meta.record_call(elapsed, ok);
        if healthy && meta.failures > 0 {
            meta.failures = 0;
            meta.retry_at = None;
            meta.error = None;
            meta.last_failure = None;
        }
    }

    fn id(&self) -> &str {
        self.pkg.id()
    }

    fn manifest(&self) -> &Manifest {
        &self.pkg.manifest
    }

    fn dir(&self) -> &Path {
        &self.pkg.dir
    }

    fn status(&self) -> PluginStatus {
        self.meta.lock().status
    }

    fn subject(&self) -> Subject {
        match self.source {
            PluginSource::Installed => Subject::Installed(self.id().to_owned()),
            PluginSource::Dev | PluginSource::Linked => Subject::Path(self.dir().to_path_buf()),
        }
    }
}

/// The user's answer on an install or consent page.
#[derive(Clone, Debug, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Consent {
    /// Optional capabilities the user accepted (`net:crates.io`, …). Required
    /// ones are implied by consenting at all.
    pub optional: Vec<String>,
    /// The user accepted a package signed by another key than the installed
    /// copy ([`InstallPreview::signer_changed`]).
    #[serde(default)]
    pub signer_change: bool,
}

impl Consent {
    /// Accept everything the plugin asks for (tests, trusted official plugins).
    pub fn all() -> Self {
        Self { optional: vec!["*".into()], signer_change: true }
    }

    fn accepts(&self, cap: &Capability) -> bool {
        self.optional.iter().any(|s| s == "*" || s.parse::<Capability>().is_ok_and(|c| c == *cap))
    }
}

/// What the install page shows before anything is copied.
#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallPreview {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub authors: Vec<String>,
    pub has_code: bool,
    pub capabilities: Vec<CapabilityInfo>,
    /// Ids of the `capabilities` the installed version was neither granted nor
    /// refused (all of them on a first install).
    pub gained: Vec<String>,
    pub contributions: Vec<ContributionCount>,
    pub warnings: Vec<String>,
    /// Version currently installed under the same id.
    pub replaces: Option<String>,
    /// Not signed by a publisher the marketplace index trusts: warn the user.
    pub unsigned: bool,
    /// The verified publisher.
    pub publisher: Option<String>,
    /// Replaces an installed copy signed with another key, which didn't
    /// endorse this package's (or this one is unsigned): the user confirms it
    /// ([`Consent::signer_change`]).
    pub signer_changed: bool,
    /// Something to confirm: a first install, an unsigned package, another
    /// signer, or capabilities the installed version wasn't granted or
    /// refused. Without, an update installs with the grants it has.
    pub needs_consent: bool,
}

/// Snapshot reader installed by the local desktop. The caller supplies only its own window id.
pub type InputMethodReader =
    Arc<dyn Fn(&str) -> Result<Option<ide_plugin::InputMethodSnapshot>, ide_plugin::HostError> + Send + Sync>;

type ProjectPolicy = Arc<dyn Fn(&Path) -> bool + Send + Sync>;
/// (plugin, window) of a batch of workbench events.
type QueueKey = (String, Option<String>);

/// One posted mode batch per plugin/window. The flag records whether a flush found
/// more transitions while the actor was busy. Dropping a job also releases its slot.
type ModeSlots = Arc<Mutex<HashMap<QueueKey, bool>>>;

struct ModeDelivery {
    slots: ModeSlots,
    key: QueueKey,
    wake: Arc<EventWake>,
}

impl Drop for ModeDelivery {
    fn drop(&mut self) {
        if self.slots.lock().remove(&self.key) == Some(true) {
            self.wake.notify();
        }
    }
}

type PathVar = Arc<dyn Fn() -> Option<OsString> + Send + Sync>;

pub struct PluginHost {
    project_policy: RwLock<ProjectPolicy>,
    engine: PluginEngine,
    plugins_dir: PathBuf,
    // A remote mirror borrows the desktop secret store only for explicit plugin operations.
    owns_secrets: bool,
    unpacked_packages: Mutex<HashMap<PathBuf, Arc<tempfile::TempDir>>>,
    sink: Arc<dyn PluginEventSink>,
    limits: Limits,
    registry: Arc<ExtensionRegistry>,
    /// Extension points (declared by plugins) whose contributions changed, until their owners are told.
    extension_changes: dependencies::PendingChanges,
    ui: Arc<UiStore>,
    languages: Arc<PluginLanguages>,
    run_detectors: Arc<run_detectors::RunDetectors>,
    /// `[[contributes.javaAgents]]` of enabled plugins.
    java_agents: Arc<java_agents::JavaAgents>,
    /// `[[contributes.skills]]` of enabled plugins.
    skills: Arc<skills::PluginSkills>,
    /// `[[contributes.devices]]` of enabled plugins.
    devices: Arc<devices::Devices>,
    /// `[[contributes.providers]]` of enabled plugins.
    providers: Arc<providers::Providers>,
    navigation: Mutex<navigation::NavigationIndex>,
    endpoints: Mutex<endpoints::Endpoints>,
    review_windows: Mutex<BTreeMap<String, ide_core::CancellationToken>>,
    web_ptys: Mutex<BTreeMap<String, Vec<web::WebPtySession>>>,
    diagnostic_projects: Mutex<Vec<diagnostics::ProjectState>>,
    /// Validated UI declarations of installed packages (start-up reuses them).
    index: Arc<ContributionIndex>,
    ledger: Arc<Mutex<Ledger>>,
    plugins: Arc<RwLock<BTreeMap<String, Arc<LoadedPlugin>>>>,
    state: Arc<Mutex<PersistedState>>,
    /// What every plugin's [`api::PluginApi`] shares: sink, registry,
    /// workspace, status items, tasks, subscriptions.
    shared: Arc<api::Shared>,
    /// Workbench events waiting for delivery: (plugin, window) → batch.
    queues: Mutex<BTreeMap<QueueKey, EventQueue>>,
    /// Batches taken from `queues` whose delivery hasn't counted them as pending yet.
    delivering: std::sync::atomic::AtomicUsize,
    mode_slots: ModeSlots,
    /// Serializes loading / unloading so concurrent windows can't race.
    lifecycle: ReentrantMutex<()>,
    /// Watches of the linked plugins' folders: their changes reload them.
    linked_watches: linked_watch::LinkedWatches,
    /// Set once the first [`load_all`](Self::load_all) has finished.
    initial_load: (Mutex<bool>, Condvar),
    /// `on-startup-finished` has fired.
    startup_finished: AtomicBool,
    /// Language, file and view activation events fired so far (with their project), so a plugin
    /// installed or synced afterwards (a remote server gets its packages after the window opened
    /// files) still activates for a Twig file that is already open.
    fired_activations: Mutex<Vec<(ActivationEvent, Option<PathBuf>)>>,
    /// The theme last announced with `ThemeChanged`.
    announced_theme: Mutex<Option<ActiveTheme>>,
    /// [`PluginLanguages::revision`] last announced with `LanguagesChanged`.
    announced_languages: AtomicU64,
    announced_tab_titles: AtomicU64,
    /// [`skills::PluginSkills::revision`] last announced to open projects.
    announced_skills: AtomicU64,
    /// (plugin id, `process:` capability) → the approved program; read by the
    /// language store's policy (plugin language servers and debug adapters).
    pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>>,
    /// The last marketplace index read: trust root for signatures, revocations.
    market: RwLock<Option<Arc<market::CachedMarketIndex>>>,
    /// The official publisher's keys the index is pinned to (none: as listed).
    official_keys: RwLock<Vec<String>>,
    /// `id@version` of the updates last announced.
    announced_updates: Mutex<Vec<String>>,
    /// The marketplace used while the user has set none (the app's official one).
    default_market_url: RwLock<Option<String>>,
    /// Tools › Download sources: where plugin packages are fetched from first.
    downloads: RwLock<ide_core::settings::ToolDownloadSettings>,
    /// Permissions to ask for since plugins that expose APIs came or changed.
    api_questions: Mutex<plugin_apis::Questions>,
    /// Updates not confirmed yet (the new version hasn't started once): what
    /// to roll back to.
    updates: Mutex<HashMap<String, PendingUpdate>>,
    /// Remote project keys currently connected to this desktop (so remote-only overrides keep
    /// their UI declarations committed on desktop without activating local WASM).
    remote_projects: Mutex<BTreeSet<String>>,
    /// Local project roots synced when no [`PluginWorkspace`] is attached (lightweight tests).
    tracked_projects: Mutex<BTreeSet<PathBuf>>,
}

#[derive(Clone)]
struct PendingUpdate {
    previous: install::PreviousPackage,
    grant: Option<ledger::Grant>,
}

impl PluginHost {
    /// Current decoration snapshots for windows opening after a plugin published them.
    pub fn decoration_sets(&self) -> std::collections::BTreeMap<String, Vec<DecorationSet>> {
        self.shared.decoration_sets()
    }

    /// Every plugin's console highlight rules, for windows opening after they were set.
    pub fn console_rules(&self) -> std::collections::BTreeMap<String, Vec<ide_plugin::ConsoleRule>> {
        self.shared.console_rules()
    }

    /// Every plugin's clickable console link rules, for windows opening after they were set (API 1.21).
    pub fn console_links(&self) -> std::collections::BTreeMap<String, Vec<ide_plugin::ConsoleLinkRule>> {
        self.shared.console_links()
    }

    /// Creates the host; call [`load_all`](Self::load_all) to load installed plugins.
    pub fn new(plugins_dir: PathBuf, sink: Arc<dyn PluginEventSink>, limits: Limits) -> IdeResult<Self> {
        std::fs::create_dir_all(&plugins_dir)?;
        install::recover(&plugins_dir);
        let state = std::fs::read_to_string(plugins_dir.join(STATE_FILE))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let registry = Arc::new(ExtensionRegistry::new());
        let extension_changes: dependencies::PendingChanges = Arc::default();
        let changes = extension_changes.clone();
        registry.set_change_listener(Arc::new(move |point, _owner| {
            changes.lock().insert(point.to_owned());
        }));
        let ui = UiStore::new();
        let index = Arc::new(ContributionIndex::new(
            plugins_dir.join(".cache").join("contributions"),
            // Revalidate SVGs accepted before URL-valued CSS functions were rejected.
            concat!(env!("CARGO_PKG_VERSION"), ":svg-2"),
        ));
        ui.set_index(Some(index.clone()));
        let pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>> = Arc::default();
        let ledger = Arc::new(Mutex::new(Ledger::load(&plugins_dir)));
        let providers: Arc<providers::Providers> = Arc::default();
        let shared = api::Shared::new(
            sink.clone(),
            plugins_dir.join(".data"),
            pins.clone(),
            ui.clone(),
            ledger.clone(),
            providers.clone(),
            registry.clone(),
        );
        let languages = shared.languages.clone();
        let run_detectors: Arc<run_detectors::RunDetectors> = Arc::default();
        let java_agents: Arc<java_agents::JavaAgents> = Arc::default();
        let skills: Arc<skills::PluginSkills> = Arc::default();
        let devices: Arc<devices::Devices> = Arc::default();
        register_builtin_points(
            &registry,
            &ui,
            &languages,
            &run_detectors,
            &java_agents,
            &providers,
            &skills,
            &devices,
        )
        .map_err(IdeError::internal)?;
        let policy_pins = pins.clone();
        languages.set_process_policy(Arc::new(move |plugin, cap| {
            policy_pins.read().get(&(plugin.to_owned(), cap.to_string())).cloned()
        }));
        let plugins: Arc<RwLock<BTreeMap<String, Arc<LoadedPlugin>>>> = Arc::default();
        struct ScaffoldPolicy {
            pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>>,
            plugins: Arc<RwLock<BTreeMap<String, Arc<LoadedPlugin>>>>,
            ledger: Arc<Mutex<Ledger>>,
        }
        impl ide_scaffold::PluginPolicy for ScaffoldPolicy {
            fn resolve_program(&self, plugin_id: &str, program: &str) -> Result<PathBuf, String> {
                let cap = Capability::Process(program.to_owned()).to_string();
                let pin = self.pins.read().get(&(plugin_id.to_owned(), cap.clone())).cloned().ok_or_else(|| {
                    format!("`{cap}` is not granted for plugin `{plugin_id}`; approve it in Settings › Plugins")
                })?;
                pin.verify().map(Path::to_path_buf)
            }
            fn allow_net(&self, plugin_id: &str, host: &str) -> bool {
                let Some(plugin) = self.plugins.read().get(plugin_id).cloned() else {
                    return false;
                };
                let subject = plugin.subject();
                let Ok(cap) = format!("net:{host}").parse::<Capability>() else {
                    return false;
                };
                self.ledger.lock().get(&subject).is_some_and(|grant| grant.has(&cap))
            }
        }
        ide_scaffold::set_plugin_policy(Arc::new(ScaffoldPolicy {
            pins: pins.clone(),
            plugins: plugins.clone(),
            ledger: ledger.clone(),
        }));
        let official_keys = market::built_in_official_keys();
        let market = RwLock::new(Self::load_market_index(&plugins_dir, &official_keys).map(Arc::new));
        let host = Self {
            market,
            official_keys: RwLock::new(official_keys),
            announced_updates: Mutex::default(),
            default_market_url: RwLock::new(None),
            downloads: RwLock::new(Default::default()),
            updates: Mutex::default(),
            api_questions: Mutex::default(),
            remote_projects: Mutex::default(),
            tracked_projects: Mutex::default(),
            project_policy: RwLock::new(Arc::new(|_| false)),
            engine: PluginEngine::new().map_err(IdeError::internal)?,
            ledger,
            plugins_dir,
            owns_secrets: true,
            unpacked_packages: Mutex::default(),
            sink,
            limits,
            registry,
            extension_changes,
            ui,
            languages,
            run_detectors,
            java_agents,
            skills,
            devices,
            providers,
            navigation: Mutex::default(),
            endpoints: Mutex::default(),
            review_windows: Mutex::default(),
            web_ptys: Mutex::default(),
            diagnostic_projects: Mutex::default(),
            index,
            plugins,
            state: Arc::new(Mutex::new(state)),
            shared,
            queues: Mutex::default(),
            delivering: Default::default(),
            mode_slots: Default::default(),
            lifecycle: ReentrantMutex::new(()),
            linked_watches: Default::default(),
            initial_load: (Mutex::new(false), Condvar::new()),
            startup_finished: AtomicBool::new(false),
            fired_activations: Mutex::new(Vec::new()),
            announced_theme: Mutex::new(None),
            announced_languages: AtomicU64::new(0),
            announced_tab_titles: AtomicU64::new(0),
            announced_skills: AtomicU64::new(0),
            pins,
        };
        host.refresh_pins(&host.ledger.lock());
        host.shared.net_requests.set_wake(host.event_wake());
        Ok(host)
    }

    pub fn plugins_dir(&self) -> &Path {
        &self.plugins_dir
    }

    /// The extension registry: feature crates register their points here.
    pub fn registry(&self) -> &Arc<ExtensionRegistry> {
        &self.registry
    }

    /// `PATH` for resolving `process:` programs when they are granted.
    pub fn set_program_path(&self, path: PathVar) {
        *self.shared.path_var.write() = path;
    }

    /// Loads every installed and linked package (already loaded ones are kept).
    /// Instantiates no Wasm: code runs on its activation events.
    pub fn load_all(&self) {
        let _guard = self.lifecycle.lock();
        for pending in install::pending_uninstalls(&self.plugins_dir) {
            if self.plugins.read().contains_key(&pending.id) {
                continue;
            }
            let dir = pending.package_dir(&self.plugins_dir);
            let mut manifest = placeholder_manifest(&dir);
            manifest.id = pending.id.clone();
            manifest.name = pending.name;
            manifest.version = pending.version;
            manifest.contributes.insert(
                providers::SECRETS_POINT.into(),
                toml::Value::Array(
                    pending
                        .secrets
                        .into_iter()
                        .map(|name| {
                            toml::Value::Table(toml::Table::from_iter([("name".into(), toml::Value::String(name))]))
                        })
                        .collect(),
                ),
            );
            let mut meta = Meta::new();
            meta.status = PluginStatus::Failed;
            meta.uninstalling = true;
            meta.error = Some(
                pending.error.unwrap_or_else(|| "Uninstall incomplete; retry Uninstall to finish cleanup.".into()),
            );
            let docs = PluginDocs::from_manifest(&manifest);
            let pkg = Package::new(manifest, dir);
            let web_revision = web::make_web_revision(&pkg, false);
            self.plugins.write().insert(
                pending.id,
                Arc::new(LoadedPlugin {
                    docs,
                    pkg,
                    web_revision,
                    icon: None,
                    invalid: false,
                    source: PluginSource::Installed,
                    dev_root: None,
                    meta: Mutex::new(meta),
                    activating: Mutex::new(()),
                    batches: Arc::default(),
                    mcp_visibility: Default::default(),
                    soft_budget_log: SoftBudgetLogThrottle::default(),
                    runtime: Mutex::new(None),
                }),
            );
        }
        let dirs = package_dirs(&self.plugins_dir);
        self.migrate_grants(&dirs);
        // Every package is listed before any starts: a plugin's requirements are
        // decided against all of them, and each starts after the plugins it needs.
        let mut to_start = Vec::new();
        for dir in dirs {
            if !self.is_loaded_from(&dir) {
                to_start.extend(self.register_dir(&dir, PluginSource::Installed, None).1);
            }
        }
        for dir in self.links().paths {
            if !self.is_loaded_from(&dir) && dir.join(MANIFEST_FILE).is_file() {
                to_start.extend(self.register_dir(&dir, PluginSource::Linked, None).1);
            }
        }
        let mut ledger_dirty = false;
        let to_start = self.in_start_order(to_start);
        let started_any = !to_start.is_empty();
        for plugin in to_start {
            ledger_dirty |= self.start_inner(&plugin, true).1;
        }
        if ledger_dirty {
            let ledger = self.ledger.lock();
            self.save_ledger(&ledger);
        } else if started_any {
            let ledger = self.ledger.lock();
            self.refresh_pins(&ledger);
        }
        self.watch_linked();
        let (done, cv) = &self.initial_load;
        *done.lock() = true;
        cv.notify_all();
        self.changed();
    }

    /// Fires `on-startup-finished`: activates the plugins waiting for it.
    /// Plugins loaded afterwards with that event activate right away.
    pub fn startup_finished(&self) {
        if self.startup_finished.swap(true, Ordering::AcqRel) {
            return;
        }
        let waiting: Vec<_> = self
            .plugins
            .read()
            .values()
            .filter(|p| {
                p.status() == PluginStatus::Inactive
                    && self.should_run_locally(p)
                    && p.manifest().activation.contains(&ActivationEvent::StartupFinished)
            })
            .cloned()
            .collect();
        for p in waiting {
            let _ = self.ensure_active(&p, None);
        }
        self.changed();
    }

    /// Where compiled components are kept between runs.
    fn component_cache(&self) -> PathBuf {
        self.plugins_dir.join(".cache").join("components")
    }

    /// Precompiles every loaded plugin's component that is not cached yet and
    /// drops cache entries no loaded plugin uses (after an engine upgrade or an
    /// uninstall), compiled components and indexed contributions alike. Slow;
    /// call it on a background thread after start-up.
    pub fn warm_component_cache(&self) {
        let digests: Vec<Arc<str>> = self.plugins.read().values().filter_map(|p| p.pkg.digest.clone()).collect();
        self.index.prune(digests.iter().map(|d| &**d));
        let cache = self.component_cache();
        let wasm: Vec<PathBuf> = self
            .plugins
            .read()
            .values()
            .filter(|p| p.status() != PluginStatus::Disabled)
            .filter_map(|p| p.manifest().wasm.as_ref().map(|w| p.dir().join(w)))
            .collect();
        let mut keep = BTreeSet::new();
        for file in wasm {
            match self.engine.precompile(&file, &cache) {
                Ok(name) => {
                    keep.insert(name);
                }
                Err(e) => tracing::debug!("precompiling {}: {e}", file.display()),
            }
        }
        if let Ok(entries) = std::fs::read_dir(&cache) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !keep.contains(&name) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }

    /// Fires an activation event from the UI (`on-language:rust`, `on-file:…`, `on-view:…`).
    pub fn activation_event(&self, event: &ActivationEvent, project: Option<&Path>) {
        {
            let mut fired = self.fired_activations.lock();
            let entry = (event.clone(), project.map(Path::to_path_buf));
            if !fired.contains(&entry) {
                if fired.len() >= MAX_FIRED_ACTIVATIONS {
                    fired.remove(0);
                }
                fired.push(entry);
            }
        }
        let targets: Vec<_> = self
            .plugins
            .read()
            .values()
            .filter(|p| p.status() == PluginStatus::Inactive)
            .filter(|p| self.enabled_for_project(p, project))
            .filter(|p| p.manifest().activation.iter().any(|a| activation_matches(a, event)))
            .cloned()
            .collect();
        if targets.is_empty() {
            return;
        }
        for p in targets {
            let _ = self.ensure_active(&p, None);
        }
        self.changed();
    }

    /// Waits (at most `timeout`) for the first [`load_all`](Self::load_all), so a
    /// listing made at startup already holds the installed plugins and the
    /// selected theme. Returns whether loading has finished.
    pub fn wait_initial_load(&self, timeout: Duration) -> bool {
        let (done, cv) = &self.initial_load;
        let mut done = done.lock();
        if !*done {
            cv.wait_while_for(&mut done, |d| !*d, timeout);
        }
        *done
    }

    /// Whether project plugins of a root may load (project trust).
    pub fn set_project_policy(&self, policy: ProjectPolicy) {
        *self.project_policy.write() = policy;
    }

    /// Unloads the project plugins of `root` (the project became untrusted or closed).
    pub fn restrict_project(&self, root: &Path) {
        self.shared.withdraw_run_targets(None, Some(root));
        let _guard = self.lifecycle.lock();
        let ids: Vec<_> = self
            .plugins
            .read()
            .iter()
            .filter(|(_, p)| p.dev_root.as_deref() == Some(root))
            .map(|(id, _)| id.clone())
            .collect();
        // Nothing to unload, nothing to announce: `CommandsChanged` makes every window list the
        // plugins again, and listing restricts an untrusted project again, which looped while idle.
        if ids.is_empty() {
            return;
        }
        for id in ids {
            self.unload(&id);
        }
        self.changed();
    }

    /// Loads new project plugins from `<root>/.openidea/plugins/` (trusted
    /// projects only) and unloads vanished ones. Each still needs the user's
    /// consent before it runs.
    pub fn sync_project(&self, root: &Path) {
        if !(self.project_policy.read())(root) {
            self.restrict_project(root);
            return;
        }
        let _guard = self.lifecycle.lock();
        let dirs = package_dirs(&ide_core::project_dir::path(root, "plugins"));
        let stale: Vec<String> = self
            .plugins
            .read()
            .iter()
            .filter(|(_, p)| p.dev_root.as_deref() == Some(root) && !dirs.iter().any(|d| d == p.dir()))
            .map(|(id, _)| id.clone())
            .collect();
        let mut changed = !stale.is_empty();
        for id in stale {
            self.unload(&id);
        }
        for dir in dirs {
            if !self.is_loaded_from(&dir) {
                self.load_dir(&dir, PluginSource::Dev, Some(root.to_path_buf()));
                changed = true;
            }
        }
        self.tracked_projects.lock().insert(root.to_path_buf());
        if self.reconcile_project_scopes() {
            changed = true;
        }
        if changed {
            self.changed();
        }
    }

    /// Re-reads `links.json` (written by `openidea-plugin link`): loads new
    /// linked plugins and unloads unlinked ones.
    pub fn sync_links(&self) {
        let links = self.links().paths;
        let _guard = self.lifecycle.lock();
        let stale: Vec<String> = self
            .plugins
            .read()
            .iter()
            .filter(|(_, p)| p.source == PluginSource::Linked && !links.iter().any(|l| l == p.dir()))
            .map(|(id, _)| id.clone())
            .collect();
        let mut changed = !stale.is_empty();
        for id in stale {
            self.unload(&id);
        }
        for dir in links {
            if !self.is_loaded_from(&dir) && dir.join(MANIFEST_FILE).is_file() {
                self.load_dir(&dir, PluginSource::Linked, None);
                changed = true;
            }
        }
        if changed {
            self.reconcile();
            self.changed();
        }
        self.watch_linked();
    }

    /// Watches the folders of the loaded linked plugins and no others.
    fn watch_linked(&self) {
        let dirs = self
            .plugins
            .read()
            .values()
            .filter(|p| p.source == PluginSource::Linked)
            .map(|p| p.dir().to_path_buf())
            .collect();
        self.linked_watches.sync(&dirs);
    }

    /// Wakes the event pump when a linked plugin changes or an input mode event
    /// needs prompt delivery through [`flush_events`](Self::flush_events).
    /// Hold it rather than the host, which the pump must be able to let go of.
    pub fn event_wake(&self) -> Arc<EventWake> {
        self.linked_watches.wake()
    }

    /// Reloads the linked plugins whose files changed. A plugin that no longer loads
    /// shows its error like after Reload; the next valid write loads it again.
    fn reload_changed_links(&self) {
        for dir in self.linked_watches.take_changed() {
            let id = {
                let plugins = self.plugins.read();
                plugins.values().find(|p| p.source == PluginSource::Linked && p.dir() == dir).map(|p| p.id().to_owned())
            };
            let Some(id) = id else { continue };
            match self.reload(&id) {
                Ok(info) => tracing::info!(plugin = %id, status = ?info.status, "reloaded after a file change"),
                Err(e) => tracing::info!(plugin = %id, "reload after a file change: {}", e.message),
            }
        }
    }

    /// Installed and linked plugins plus the project plugins of `project`.
    pub fn list(&self, project: Option<&Path>) -> PluginsSnapshot {
        let project_key = project.map(local_project_key);
        self.list_for_scope(project, project_key.as_deref())
    }

    /// Installed and linked plugins plus the project plugins of `dev_project`,
    /// with enablement, dependency status, UI contributions and active theme
    /// resolved for `project_key` (`None` = global / no open project).
    pub fn list_for_scope(&self, dev_project: Option<&Path>, project_key: Option<&str>) -> PluginsSnapshot {
        let visible: Vec<Arc<LoadedPlugin>> = self
            .plugins
            .read()
            .values()
            .filter(|p| p.dev_root.is_none() || p.dev_root.as_deref() == dev_project)
            .cloned()
            .collect();
        let project_plan = self.project_dependency_plan(project_key);
        let mut plugins: Vec<PluginInfo> =
            visible.iter().map(|p| self.info_for_scope(p, project_key, Some(&project_plan))).collect();
        let live_ids: BTreeSet<&str> = plugins.iter().filter(|p| p.status.is_live()).map(|p| p.id.as_str()).collect();
        let activations: BTreeMap<_, _> = plugins.iter().map(|p| (p.id.as_str(), p.stats.activations)).collect();
        let ui: Vec<UiContribution> = self
            .ui
            .snapshot_with_ids()
            .into_iter()
            .filter(|(_, c)| live_ids.contains(c.plugin_id.as_str()))
            .filter_map(|(seq, mut c)| {
                let generation = activations.get(c.plugin_id.as_str())?;
                // The first Open may activate the plugin itself. Keep that mount,
                // but replace it on either re-registration or a runtime restart.
                if matches!(c.point.as_str(), ui_points::VIEWS | ui_points::WEB_TABS) && c.decl["review"] == true {
                    c.decl["reviewGeneration"] = format!("{seq}:{}", (*generation).max(1)).into();
                }
                Some(c)
            })
            .collect();
        let active_theme = self.active_theme().filter(|t| live_ids.contains(t.plugin_id.as_str()));
        plugins.sort_by_key(|p| p.name.to_lowercase());
        PluginsSnapshot { plugins, active_theme, ui }
    }

    /// Whether `id` is enabled globally (ignoring any per-project overrides).
    pub fn is_globally_enabled(&self, id: &str) -> bool {
        !self.state.lock().disabled.contains(id)
    }

    /// Explicit per-project override for `id` in `project_key`, if any.
    pub fn project_override(&self, id: &str, project_key: &str) -> Option<bool> {
        self.state.lock().project_overrides.get(project_key).and_then(|m| m.get(id)).copied()
    }

    /// Effective enablement of `id` for `project_key` (`None` = global).
    pub fn is_enabled_for_key(&self, id: &str, project_key: Option<&str>) -> bool {
        self.state.lock().enabled_for_key(id, project_key)
    }

    /// Effective enablement of `id` for a local project path (`None` = global).
    pub fn is_enabled_for_path(&self, id: &str, project: Option<&Path>) -> bool {
        let key = project.map(local_project_key);
        self.is_enabled_for_key(id, key.as_deref())
    }

    /// Effective enablement of `plugin` in `project_key` (project plugins always use global state).
    fn is_plugin_enabled_for_key(&self, plugin: &LoadedPlugin, project_key: Option<&str>) -> bool {
        if plugin.source == PluginSource::Dev {
            return self.is_globally_enabled(plugin.id());
        }
        self.is_enabled_for_key(plugin.id(), project_key)
    }

    /// Whether `plugin` is visible and enabled for `project` (respecting `dev_root` and per-project overrides).
    fn enabled_for_project(&self, plugin: &LoadedPlugin, project: Option<&Path>) -> bool {
        if plugin.dev_root.is_some() && plugin.dev_root.as_deref() != project {
            return false;
        }
        if plugin.source == PluginSource::Dev {
            return self.is_globally_enabled(plugin.id());
        }
        self.is_enabled_for_path(plugin.id(), project)
    }

    /// Whether `plugin` is visible and enabled for the project owning `path`.
    fn enabled_for_path(&self, plugin: &LoadedPlugin, path: &Path) -> bool {
        if let Some(dev_root) = plugin.dev_root.as_deref() {
            return path.starts_with(dev_root) && self.is_globally_enabled(plugin.id());
        }
        let project = self.project_for_path(path);
        self.is_enabled_for_path(plugin.id(), project.as_deref())
    }

    fn open_local_projects(&self) -> Vec<PathBuf> {
        if let Some(ws) = self.shared.workspace.read().clone() {
            return ws.projects();
        }
        self.tracked_projects.lock().iter().cloned().collect()
    }

    fn project_for_path(&self, path: &Path) -> Option<PathBuf> {
        self.open_local_projects()
            .into_iter()
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.as_os_str().len())
    }

    /// Whether `plugin`'s local Wasm runtime should be allowed to activate on this host.
    fn should_run_locally(&self, plugin: &LoadedPlugin) -> bool {
        if plugin.source == PluginSource::Dev {
            return self.is_globally_enabled(plugin.id());
        }
        let open = self.open_local_projects();
        if open.is_empty() {
            return self.is_globally_enabled(plugin.id());
        }
        open.iter().any(|root| self.is_enabled_for_path(plugin.id(), Some(root)))
    }

    /// Whether `plugin` should be started in the desktop host (either for a local project or to
    /// supply UI declarations to a connected remote project where it is enabled).
    fn should_start_in_host(&self, plugin: &LoadedPlugin) -> bool {
        if self.should_run_locally(plugin) {
            return true;
        }
        if plugin.source == PluginSource::Dev {
            return false;
        }
        let remotes = self.remote_projects.lock().clone();
        remotes.iter().any(|key| self.is_enabled_for_key(plugin.id(), Some(key)))
    }

    /// Updates the set of connected remote project keys and reconciles desktop-side UI declarations.
    pub fn set_remote_projects(&self, keys: BTreeSet<String>) {
        {
            let mut cur = self.remote_projects.lock();
            if *cur == keys {
                return;
            }
            *cur = keys;
        }
        let _guard = self.lifecycle.lock();
        if self.reconcile_project_scopes() {
            self.changed();
        }
    }

    /// Starts or stops loaded plugins so host runtime state matches the currently open local and
    /// remote projects' effective enablement. Caller must hold `self.lifecycle`.
    fn reconcile_project_scopes(&self) -> bool {
        let plugins: Vec<Arc<LoadedPlugin>> = self.plugins.read().values().cloned().collect();
        let mut to_start = Vec::new();
        let mut changed = false;
        for plugin in &plugins {
            if plugin.invalid || plugin.meta.lock().uninstalling {
                continue;
            }
            let want = self.should_start_in_host(plugin);
            let status = plugin.status();
            if want && status == PluginStatus::Disabled {
                to_start.push(plugin.clone());
            } else if !want
                && matches!(
                    status,
                    PluginStatus::Active | PluginStatus::Inactive | PluginStatus::Static | PluginStatus::Blocked
                )
            {
                self.stop(plugin);
                plugin.meta.lock().status = PluginStatus::Disabled;
                changed = true;
            } else if want && status == PluginStatus::Inactive && self.should_run_locally(plugin) {
                let eager = (plugin.manifest().activation.contains(&ActivationEvent::StartupFinished)
                    && self.startup_finished.load(Ordering::Acquire))
                    || self.fired_activations.lock().iter().any(|(event, project)| {
                        self.enabled_for_project(plugin, project.as_deref())
                            && plugin.manifest().activation.iter().any(|a| activation_matches(a, event))
                    });
                if eager && plugin.manifest().wasm.is_some() {
                    let _ = self.ensure_active(plugin, None);
                    changed = true;
                }
            } else if want && status == PluginStatus::Active && !self.should_run_locally(plugin) {
                // Only needed for remote UI declarations now: stop the local Wasm actor cleanly.
                self.stop(plugin);
                let _ = self.start(plugin);
                changed = true;
            }
        }
        if !to_start.is_empty() {
            for plugin in self.in_start_order(to_start) {
                let _ = self.start(&plugin);
            }
            changed = true;
        }
        if changed {
            self.reconcile();
        }
        changed
    }

    pub fn info_of(&self, id: &str) -> IdeResult<PluginInfo> {
        let plugin = self.get(id)?;
        Ok(self.info(&plugin))
    }

    /// UI contributions of one point (all live plugins).
    pub fn ui_items(&self, point: &str) -> Vec<UiContribution> {
        self.ui.items(point, None)
    }

    /// Validated assets of a plugin whose id starts with `prefix` (icon theme SVGs).
    pub fn assets(&self, id: &str, prefix: &str) -> IdeResult<Vec<(String, String)>> {
        let plugin = self.get(id)?;
        if !plugin.status().is_live() {
            return Err(IdeError::unavailable(format!("plugin {id:?} is not enabled")));
        }
        Ok(self.ui.assets_with_prefix(id, prefix).into_iter().map(|(k, v)| (k, v.to_string())).collect())
    }

    /// Keeps hosts allowed through `net:ask` in memory for this host's lifetime.
    pub fn set_net_hosts_session_only(&self) {
        self.shared.net_hosts_session_only.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// The UI language windows run in, as `locale()` reports it to plugin code.
    pub fn set_ui_locale(&self, tag: &str) {
        *self.shared.locale.write() = tag.to_owned();
    }

    pub fn ui_locale(&self) -> String {
        self.shared.locale.read().clone()
    }

    /// The light/dark appearance of the windows' theme, as `appearance()` reports it to plugin code.
    pub fn set_ui_appearance(&self, appearance: ide_plugin::Appearance) {
        *self.shared.appearance.write() = appearance;
    }

    /// Register a local desktop reader; remote and headless hosts leave it unset.
    pub fn set_input_method_reader(&self, reader: InputMethodReader) {
        *self.shared.input_method_reader.write() = Some(reader);
    }

    pub fn ui_appearance(&self) -> ide_plugin::Appearance {
        *self.shared.appearance.read()
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> IdeResult<()> {
        self.set_enabled_in_scope(id, enabled, None)
    }

    /// Sets global enablement for `id`, optionally clearing any project override for
    /// `clear_project_key` so that project inherits the newly chosen global state.
    pub fn set_enabled_in_scope(&self, id: &str, enabled: bool, clear_project_key: Option<&str>) -> IdeResult<()> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        {
            let mut state = self.state.lock();
            if enabled {
                state.disabled.remove(id);
            } else {
                state.disabled.insert(id.to_owned());
            }
            if let Some(key) = clear_project_key
                && let Some(overrides) = state.project_overrides.get_mut(key)
            {
                overrides.remove(id);
                if overrides.is_empty() {
                    state.project_overrides.remove(key);
                }
            }
        }
        self.save_state();
        self.apply_enablement_change(&plugin, enabled);
        Ok(())
    }

    /// Sets or clears a per-project enablement override for `id` in `project_key`.
    /// When `only_this_project` is `true`, disables `id` globally, clears any other projects'
    /// overrides for `id`, and enables `id` exclusively in `project_key`.
    pub fn set_enabled_for_project(
        &self,
        id: &str,
        project_key: &str,
        enabled: Option<bool>,
        only_this_project: bool,
    ) -> IdeResult<()> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        if plugin.source == PluginSource::Dev {
            return Err(IdeError::invalid("project plugins are already scoped to their project"));
        }
        let target_enabled = {
            let mut state = self.state.lock();
            if only_this_project {
                state.disabled.insert(id.to_owned());
                state.project_overrides.retain(|_, overrides| {
                    overrides.remove(id);
                    !overrides.is_empty()
                });
                state.project_overrides.entry(project_key.to_owned()).or_default().insert(id.to_owned(), true);
                true
            } else {
                let global_enabled = !state.disabled.contains(id);
                match enabled {
                    None => {
                        if let Some(overrides) = state.project_overrides.get_mut(project_key) {
                            overrides.remove(id);
                            if overrides.is_empty() {
                                state.project_overrides.remove(project_key);
                            }
                        }
                        global_enabled
                    }
                    Some(val) => {
                        if val == global_enabled {
                            if let Some(overrides) = state.project_overrides.get_mut(project_key) {
                                overrides.remove(id);
                                if overrides.is_empty() {
                                    state.project_overrides.remove(project_key);
                                }
                            }
                        } else {
                            state
                                .project_overrides
                                .entry(project_key.to_owned())
                                .or_default()
                                .insert(id.to_owned(), val);
                        }
                        val
                    }
                }
            }
        };
        self.save_state();
        self.apply_enablement_change(&plugin, target_enabled);
        Ok(())
    }

    fn apply_enablement_change(&self, plugin: &Arc<LoadedPlugin>, restart_if_wanted: bool) {
        // A project can lose its language server while the plugin stays live in another window.
        if self.languages.with_owners().iter().any(|(owner, _)| owner == plugin.id()) {
            self.languages.invalidate();
        }
        let want = self.should_start_in_host(plugin);
        let id = plugin.id();
        if want {
            // Restart on explicit enable/restart (also recovers from Failed), start if currently
            // stopped, or stop local Wasm when only needed for remote UI declarations.
            if restart_if_wanted
                || plugin.status() == PluginStatus::Disabled
                || (plugin.status() == PluginStatus::Active && !self.should_run_locally(plugin))
            {
                self.stop(plugin);
                let _ = self.start(plugin);
            }
        } else {
            self.stop(plugin);
            plugin.meta.lock().status = PluginStatus::Disabled;
            self.clear_project_structure(id);
        }
        // It may stay enabled for other projects only.
        self.retain_script_libraries(id, |root| want && self.enabled_for_project(plugin, Some(root)));
        // Plugins that need this one stop or start with it.
        self.reconcile();
        if want {
            self.restart_optional_dependents(id);
        }
        self.changed();
    }

    /// Re-reads a plugin from disk (e.g. after rebuilding a dev plugin).
    pub fn reload(&self, id: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let (dir, source, root) = (plugin.dir().to_path_buf(), plugin.source, plugin.dev_root.clone());
        self.unload(id);
        let new_id = self.load_dir_with_reload(&dir, source, root, true);
        self.settle_dependents(&new_id);
        self.changed();
        self.endpoints_loaded(&new_id);
        self.info_of(&new_id)
    }

    /// Validates a package for the install page: nothing is copied or run.
    pub fn preview_install(&self, src: &Path) -> IdeResult<InstallPreview> {
        self.preview_install_with(src, &[])
    }

    /// [`Self::preview_install`] for a package installed together with those in `with`: the
    /// APIs it calls may be theirs.
    pub fn preview_install_with(&self, src: &Path, with: &[&Path]) -> IdeResult<InstallPreview> {
        let with: Vec<Package> = with
            .iter()
            .filter(|dir| **dir != src)
            .map(|dir| Ok(Package::new(Manifest::load(dir).map_err(IdeError::invalid)?, dir.to_path_buf())))
            .collect::<IdeResult<_>>()?;
        let _preview = self.unpacked_packages.lock().get(src).cloned();
        let (pkg, set) = self.validate_package(src)?;
        if let Some(problem) = self.signature_problem(src) {
            return Err(IdeError::invalid(format!("refusing {}: {problem}", pkg.id())));
        }
        let publisher = self.verified_publisher(src);
        let m = &pkg.manifest;
        let replaces = self.plugins.read().get(&m.id).map(|p| p.manifest().version.clone());
        // An update shows what the installed version was granted.
        let grant = replaces
            .as_ref()
            .and_then(|_| self.ledger.lock().get(&Subject::Installed(m.id.clone())).cloned())
            .filter(|g| g.confirmed);
        let links = self.api_links(m, &with);
        let mut capabilities = self.capabilities_of(&pkg, &set.capabilities, &links, grant.as_ref());
        capabilities.sort_by(|a, b| b.risk.cmp(&a.risk).then(a.id.cmp(&b.id)));
        let signer_changed = self.signer_changed(&m.id, src);
        let answered = |c: &CapabilityInfo| {
            c.granted || (c.optional && grant.as_ref().is_some_and(|g| g.declined.contains(&c.id)))
        };
        let needs_consent =
            grant.is_none() || publisher.is_none() || signer_changed || !capabilities.iter().all(answered);
        let gained = capabilities.iter().filter(|c| !answered(c)).map(|c| c.id.clone()).collect();
        let docs = plugin_docs(&pkg).unwrap_or_else(|_| PluginDocs::from_manifest(m));
        Ok(InstallPreview {
            id: m.id.clone(),
            name: m.name.clone(),
            version: m.version.clone(),
            description: docs.description,
            authors: m.authors.clone(),
            has_code: m.wasm.is_some(),
            capabilities,
            gained,
            contributions: counts(m),
            warnings: set.warnings.clone(),
            replaces,
            unsigned: publisher.is_none(),
            publisher,
            signer_changed,
            needs_consent,
        })
    }

    /// Installs the package in `src` (manifest + the files its declarations
    /// reference) with the user's `consent`, replacing an installed version
    /// with the same id atomically.
    pub fn install_from_dir(&self, src: &Path, consent: &Consent) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let info = self.install_keeping_versions(src, consent)?;
        install::prune(&self.plugins_dir.join(&info.id));
        Ok(info)
    }

    /// [`Self::install_from_dir`], leaving every earlier version on disk.
    fn install_keeping_versions(&self, src: &Path, consent: &Consent) -> IdeResult<PluginInfo> {
        let _preview = self.unpacked_packages.lock().get(src).cloned();
        let _guard = self.lifecycle.lock();
        let (pkg, set) = self.validate_package(src)?;
        let id = pkg.id().to_owned();
        if let Some(plugin) = self.plugins.read().get(&id) {
            self.check_not_uninstalling(plugin)?;
        } else {
            self.check_uninstall_pending(&id)?;
        }
        if let Some(existing) = self.plugins.read().get(&id)
            && existing.source != PluginSource::Installed
        {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::AlreadyExists,
                format!("a development plugin with id {id:?} is loaded from {}", existing.dir().display()),
            ));
        }
        // A signature that doesn't hold is worse than none.
        if let Some(problem) = self.signature_problem(src) {
            return Err(IdeError::invalid(format!("refusing {id}: {problem}")));
        }
        if !consent.signer_change && self.signer_changed(&id, src) {
            return Err(IdeError::invalid(format!(
                "refusing {id}: it is signed by another key than the installed version; confirm the change of signer"
            )));
        }
        let version = pkg.manifest.version.clone();
        if let Some(r) = self.market.read().as_ref().and_then(|cache| cache.index.revocation(&id, &version)) {
            return Err(IdeError::invalid(format!("{id} {version} was revoked: {}", r.reason)));
        }
        let mut files = set.files.clone();
        files.extend(pkg.manifest.wasm.clone());
        let hash = ledger::package_hash(src, &files)?;
        let root = self.plugins_dir.join(&id);
        let current = install::active_dir(&root);
        let same_dir = ide_core::canonicalize(src)
            .ok()
            .zip(current.as_ref().and_then(|c| ide_core::canonicalize(c).ok()))
            .is_some_and(|(a, b)| a == b);
        let subject = Subject::Installed(id.clone());
        let old_grant = self.ledger.lock().get(&subject).cloned();
        self.unload(&id);
        let installed = if same_dir {
            std::fs::write(current.as_ref().expect("same dir").join(install::HASH_FILE), &hash).map(|()| None)
        } else {
            let version_of = |d: &Path| Manifest::load(d).ok().map(|m| m.version);
            install::install_version(src, &root, &version, &files, &hash, version_of)
        };
        let previous = match installed {
            Ok(previous) => previous,
            Err(error) => {
                tracing::warn!(plugin = %id, %version, path = %root.display(), %error, "plugin installation failed");
                if let Some(dir) = install::active_dir(&root) {
                    self.load_dir(&dir, PluginSource::Installed, None);
                    self.settle_dependents(&id);
                }
                self.changed();
                return Err(error.into());
            }
        };
        // Consent covers what the install page showed.
        let links = self.api_links(&pkg.manifest, &[]);
        let request = request_for(&subject, &pkg.manifest, &hash, &set.capabilities, &links);
        let dir = install::active_dir(&root).ok_or_else(|| IdeError::internal("the installed version is missing"))?;
        if !same_dir {
            let mut updates = self.updates.lock();
            let pending = updates.remove(&id);
            if let Some(previous) = previous {
                let grant = pending.filter(|pending| pending.previous == previous).map_or(old_grant, |p| p.grant);
                updates.insert(id.clone(), PendingUpdate { previous, grant });
            }
        }
        let has_fallback = self.updates.lock().contains_key(&id);
        self.record_consent(&request, consent, agent_jar_grant(&pkg.manifest, &dir));
        let (_, to_start) = self.register_dir(&dir, PluginSource::Installed, None);
        let startup_error = to_start.and_then(|plugin| self.start(&plugin));
        if has_fallback {
            let error = startup_error.or_else(|| {
                let plugin = self.get(&id).ok()?;
                if plugin.status() != PluginStatus::Failed {
                    return None;
                }
                let reason = plugin.meta.lock().error.clone().unwrap_or_else(|| "it failed to load".into());
                self.roll_back_failed_update(&plugin, &reason, None)
            });
            if let Some(error) = error {
                self.settle_dependents(&id);
                self.changed();
                return Err(error);
            }
        }
        self.settle_dependents(&id);
        self.changed();
        self.info_of(&id)
    }

    /// Makes `previous` the active version of `id` again and drops `failed`
    /// (its directory, its consent). Called with the plugin unloaded or not.
    fn roll_back(&self, id: &str, previous: &install::PreviousPackage, grant: Option<ledger::Grant>) -> IdeResult<()> {
        match self.get(id) {
            Ok(plugin) => self.check_not_uninstalling(&plugin),
            Err(_) => self.check_uninstall_pending(id),
        }?;
        let root = self.plugins_dir.join(id);
        let dir = install::activate_previous(&root, previous).map_err(|e| {
            let mut error = IdeError::from(e);
            error.message = format!("could not roll back {id} to version {}: {}", previous.version, error.message);
            error
        })?;
        self.unload(id);
        install::prune(&root);
        {
            let mut ledger = self.ledger.lock();
            ledger.restore(&Subject::Installed(id.to_owned()), grant);
            self.save_ledger(&ledger);
        }
        self.updates.lock().remove(id);
        self.load_dir(&dir, PluginSource::Installed, None);
        Ok(())
    }

    /// An update whose code failed to start: back to the previous version.
    /// Returns the activation error, including the result of attempting rollback.
    fn roll_back_failed_update(
        &self,
        plugin: &Arc<LoadedPlugin>,
        reason: &str,
        client: Option<&str>,
    ) -> Option<IdeError> {
        let id = plugin.id().to_owned();
        if !self.updates.lock().contains_key(&id) {
            return None;
        }
        let version = plugin.manifest().version.clone();
        let name = plugin.manifest().name.clone();
        // An eager activation may already hold the lifecycle lock on this thread.
        let _guard = self.lifecycle.lock();
        if !self.plugins.read().get(&id).is_some_and(|current| Arc::ptr_eq(current, plugin)) {
            return Some(IdeError::not_found(format!("no plugin {id:?}")));
        }
        let pending = self.updates.lock().get(&id).cloned()?;
        let failure_report =
            self.make_failure(plugin, PluginFailureKind::UpdateRollback, &version, reason, true, client);
        let failure = format!("{name} {version} failed to start ({reason})");
        if let Err(mut error) = self.roll_back(&id, &pending.previous, pending.grant) {
            error.message = format!("{failure}; {}", error.message);
            self.fail_with_kind(plugin, PluginFailureKind::UpdateRollback, &error.message, client);
            return Some(error);
        }
        let message = format!("{failure}; version {} was restored", pending.previous.version);
        self.emit(
            client,
            PluginEvent::FailureNotice {
                plugin_id: id,
                plugin_name: name,
                disabled: false,
                restored_version: Some(pending.previous.version),
                failure: failure_report,
            },
        );
        self.changed();
        Some(IdeError::unavailable(message))
    }

    /// Settings › Plugins › Roll Back: the last confirmed package available for rollback.
    pub fn roll_back_update(&self, id: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        if plugin.source != PluginSource::Installed {
            return Err(IdeError::invalid("only installed plugins have versions to roll back to"));
        }
        let root = self.plugins_dir.join(id);
        let previous = install::previous_package(&root)
            .ok_or_else(|| IdeError::not_found(format!("{id} has no earlier version to roll back to")))?;
        // A pending update retains the exact earlier grant. Otherwise use the current overlaps.
        let pending = self.updates.lock().get(id).filter(|p| p.previous == previous).cloned();
        let grant =
            pending.map_or_else(|| self.ledger.lock().get(&Subject::Installed(id.to_owned())).cloned(), |p| p.grant);
        self.roll_back(id, &previous, grant)?;
        self.changed();
        self.info_of(id)
    }

    /// Confirms a plugin waiting for consent (project plugins, new capabilities).
    pub fn grant(&self, id: &str, consent: &Consent) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        if plugin.invalid {
            return Err(IdeError::invalid("the plugin's manifest is invalid"));
        }
        let hash = self.package_hash_of(&plugin);
        let extra = plugin.meta.lock().declared_extra.clone();
        let links = self.api_links(plugin.manifest(), &[]);
        let request = request_for(&plugin.subject(), plugin.manifest(), &hash, &extra, &links);
        self.record_consent(&request, consent, agent_jar_grant(plugin.manifest(), plugin.dir()));
        self.stop(&plugin);
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// Revokes one exact host remembered through `net:ask`.
    pub fn revoke_net_host(&self, id: &str, host: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        {
            let mut ledger = self.ledger.lock();
            if !ledger.forget_net_host(&plugin.subject(), host) {
                return Err(IdeError::invalid("host is not remembered for this plugin"));
            }
            self.save_ledger(&ledger);
        }
        self.stop(&plugin);
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// Revokes one saved SSH host allowed for this plugin (`ssh.sftp` / `ssh.exec`).
    pub fn revoke_ssh_host(&self, id: &str, host_id: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let mut removed = {
            let mut ledger = self.ledger.lock();
            let forgot = ledger.forget_ssh_host(&plugin.subject(), host_id);
            if forgot {
                self.save_ledger(&ledger);
            }
            forgot
        };
        let mut remaining_session = None;
        {
            let mut session = self.shared.session_ssh_hosts.lock();
            if let Some(hosts) = session.get_mut(id) {
                removed |= hosts.remove(host_id).is_some();
                if hosts.is_empty() {
                    session.remove(id);
                } else {
                    remaining_session = Some(hosts.clone());
                }
            }
        }
        if !removed {
            return Err(IdeError::invalid("SSH host is not remembered for this plugin"));
        }
        self.stop(&plugin);
        if let Some(hosts) = remaining_session {
            self.shared.session_ssh_hosts.lock().insert(id.to_owned(), hosts);
        }
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// Approves the host the plugin's `net:setting:<key>` grant derives from
    /// the setting's value right now: the dialog when the user applies the
    /// value in Settings, or the pending row's Approve action. `expected` is
    /// the host the user was shown: when the setting changed since (the plugin
    /// can write its own settings), nothing is approved. On a remote host the
    /// approval is kept for the session only, like `net:ask` (#3809).
    pub fn approve_net_setting(&self, id: &str, setting: &str, http: bool, expected: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap = Capability::NetSetting { http, key: setting.to_owned() };
        if !plugin.manifest().declares(&cap) {
            return Err(IdeError::invalid(format!("plugin {id:?} does not declare {cap}")));
        }
        let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
        let current = api.current_setting_hosts(setting).map_err(IdeError::invalid)?;
        if !current.contains(expected) {
            let hosts = current.iter().cloned().collect::<Vec<_>>().join(" ");
            return Err(IdeError::invalid(format!(
                "setting {setting:?} now holds {hosts}, not {expected}: approve the new value instead"
            )));
        }
        let session_only = self.shared.net_hosts_session_only.load(std::sync::atomic::Ordering::Relaxed);
        if !session_only {
            let mut ledger = self.ledger.lock();
            if !ledger.remember_setting_host(&plugin.subject(), &cap, expected) {
                return Err(IdeError::invalid(format!("plugin {id:?} does not have {cap} granted")));
            }
            ledger.retain_setting_hosts(&plugin.subject(), &cap, &current);
            self.save_ledger(&ledger);
        }
        // A grant refresh stops the actor, but is not a new remote session.
        let mut session = self.shared.session_setting_hosts.lock().remove(id).unwrap_or_default();
        if session_only {
            let hosts = session.entry(cap.to_string()).or_default();
            hosts.retain(|host| current.contains(host));
            hosts.insert(expected.to_owned());
        }
        self.stop(&plugin);
        if !session.is_empty() {
            self.shared.session_setting_hosts.lock().insert(id.to_owned(), session);
        }
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// The hosts a `net:setting:<key>` grant derives from `value` (a string
    /// setting's text, or a JSON array), for the approval dialog; an error
    /// refuses the value.
    pub fn net_setting_host(&self, id: &str, setting: &str, value: &str) -> IdeResult<String> {
        let plugin = self.get(id)?;
        let cap = Capability::NetSetting { http: false, key: setting.to_owned() };
        if !plugin.manifest().declares(&cap)
            && !plugin.manifest().declares(&Capability::NetSetting { http: true, key: setting.to_owned() })
        {
            return Err(IdeError::invalid(format!("plugin {id:?} does not declare a setting grant for {setting:?}")));
        }
        let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
        let hosts = match api.setting_schema(setting) {
            Some(schema) if schema.kind == "array" => {
                let parsed: serde_json::Value =
                    serde_json::from_str(value).map_err(|_| IdeError::invalid("setting is not an array"))?;
                api::hosts_from_setting(&schema, &parsed).map_err(IdeError::invalid)?
            }
            Some(schema) => api::hosts_from_setting(&schema, &serde_json::Value::String(value.to_owned()))
                .map_err(IdeError::invalid)?,
            None => api::setting_hosts(value).map_err(IdeError::invalid)?,
        };
        if hosts.is_empty() {
            return Err(IdeError::invalid("setting holds no host"));
        }
        Ok(hosts.into_iter().collect::<Vec<_>>().join(" "))
    }

    /// The original key clears the grant. A `key:host` selector drops only
    /// that host; neither setting keys nor manifest hosts can contain `:`.
    pub fn forget_net_setting(&self, id: &str, setting: &str, http: bool) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let (setting, target) = setting.split_once(':').map_or((setting, None), |(key, host)| (key, Some(host)));
        let cap = Capability::NetSetting { http, key: setting.to_owned() };
        let mut keep = std::collections::BTreeSet::new();
        if let Some(host) = target {
            let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
            keep = api.current_setting_hosts(setting).unwrap_or_default();
            keep.remove(host);
        }
        {
            let mut ledger = self.ledger.lock();
            ledger.retain_setting_hosts(&plugin.subject(), &cap, &keep);
            self.save_ledger(&ledger);
        }
        let mut session = self.shared.session_setting_hosts.lock().remove(id).unwrap_or_default();
        if let Some(hosts) = session.get_mut(&cap.to_string()) {
            hosts.retain(|h| keep.contains(h));
        }
        self.stop(&plugin);
        if !session.is_empty() {
            self.shared.session_setting_hosts.lock().insert(id.to_owned(), session);
        }
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// Approves the folder path the plugin's `fs.read:setting:<key>` grant derives from
    /// the setting's value right now: the dialog when the user applies the value in Settings,
    /// or the pending row's Approve action. `expected` is the folder path the user was shown:
    /// when the setting changed since (the plugin can write its own settings), nothing is approved.
    pub fn approve_fs_read_setting(&self, id: &str, setting: &str, expected: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap = Capability::FsReadSetting(setting.to_owned());
        if !plugin.manifest().declares(&cap) {
            return Err(IdeError::invalid(format!("plugin {id:?} does not declare {cap}")));
        }
        let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
        let value = api
            .setting_value(setting)
            .ok_or_else(|| IdeError::invalid(format!("setting {setting:?} holds no value")))?;
        let path = api::setting_fs_path(&value)
            .map_err(IdeError::invalid)?
            .ok_or_else(|| IdeError::invalid(format!("setting {setting:?} holds no folder path")))?;
        if path != expected {
            return Err(IdeError::invalid(format!(
                "setting {setting:?} now holds {path}, not {expected}: approve the new value instead"
            )));
        }
        let session_only = self.shared.net_hosts_session_only.load(std::sync::atomic::Ordering::Relaxed);
        if !session_only {
            let mut ledger = self.ledger.lock();
            if !ledger.remember_setting_fs_path(&plugin.subject(), &cap, &path) {
                return Err(IdeError::invalid(format!("plugin {id:?} does not have {cap} granted")));
            }
            self.save_ledger(&ledger);
        }
        self.stop(&plugin);
        if session_only {
            self.shared.session_setting_fs_paths.lock().entry(id.to_owned()).or_default().insert(cap.to_string(), path);
        }
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// The folder path a `fs.read:setting:<key>` grant derives from `value`,
    /// validated with the manifest path rules; an error refuses the value.
    pub fn fs_read_setting_path(&self, id: &str, setting: &str, value: &str) -> IdeResult<String> {
        let plugin = self.get(id)?;
        let cap = Capability::FsReadSetting(setting.to_owned());
        if !plugin.manifest().declares(&cap) {
            return Err(IdeError::invalid(format!("plugin {id:?} does not declare a setting grant for {setting:?}")));
        }
        api::setting_fs_path(value)
            .map_err(IdeError::invalid)?
            .ok_or_else(|| IdeError::invalid(format!("{value:?} holds no folder path")))
    }

    /// Drops the approved folder path of a `fs.read:setting:<key>` grant (its revoke
    /// action, or the setting's value being cleared).
    pub fn forget_fs_read_setting(&self, id: &str, setting: &str) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap = Capability::FsReadSetting(setting.to_owned());
        {
            let mut ledger = self.ledger.lock();
            ledger.forget_setting_fs_path(&plugin.subject(), &cap);
            self.save_ledger(&ledger);
        }
        self.shared.session_setting_fs_paths.lock().get_mut(id).map(|paths| paths.remove(&cap.to_string()));
        self.stop(&plugin);
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// Grants or revokes one declared capability (Settings › Plugins › Permissions).
    /// Revoking a required one stops the plugin until consent is given again.
    pub fn set_capability(&self, id: &str, capability: &str, granted: bool) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap: Capability = capability.parse().map_err(IdeError::invalid)?;
        let link = self.api_links(plugin.manifest(), &[]).into_iter().find(|link| link.capability() == cap);
        {
            let mut ledger = self.ledger.lock();
            let subject = plugin.subject();
            if link.is_none() && !plugin.manifest().declares(&cap) && !plugin.meta.lock().declared_extra.contains(&cap)
            {
                return Err(IdeError::invalid(format!("plugin {id:?} does not declare {cap}")));
            }
            if ledger.get(&subject).is_none() {
                return Err(IdeError::invalid(format!("plugin {id:?} has not been confirmed yet")));
            }
            ledger.set(&subject, &cap, granted);
            if granted && let Some(link) = link {
                ledger.set_api_terms(&subject, &link.id, link.terms);
            }
            if !granted {
                // A session-only approval of a setting-derived host or folder goes with its grant.
                self.shared.session_setting_hosts.lock().get_mut(id).map(|hosts| hosts.remove(&cap.to_string()));
                self.shared.session_setting_fs_paths.lock().get_mut(id).map(|paths| paths.remove(&cap.to_string()));
            }
            if granted
                && cap == Capability::JavaAgent
                && let Some(jar) = agent_jar_grant(plugin.manifest(), plugin.dir())
            {
                ledger.set_binary(&subject, &cap, jar);
            }
            if granted
                && let Capability::Process(program) = &cap
                && let Some(bin) = ledger
                    .program_choice(&subject, &cap)
                    .map_or_else(|| self.resolve_binary(program), |path| ledger::approve_program(path).ok())
            {
                ledger.set_binary(&subject, &cap, bin);
            }
            self.save_ledger(&ledger);
        }
        self.stop(&plugin);
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    /// The program a `process:` grant allows, checked against the file
    /// approved for it. Errors ask the user to confirm again.
    pub fn program_for(&self, id: &str, program: &str) -> IdeResult<PathBuf> {
        self.program_for_project(id, program, None)
    }

    /// Resolves the approved executable for the invoking project, verifying its pinned content.
    pub fn program_for_project(&self, id: &str, program: &str, root: Option<&Path>) -> IdeResult<PathBuf> {
        let plugin = self.get(id)?;
        self.ledger
            .lock()
            .check_binary_in_project(&plugin.subject(), &Capability::Process(program.into()), root)
            .map_err(|e| IdeError::new(ide_core::error::ErrorKind::PermissionDenied, e))
    }

    /// Records a user-approved executable choice; removing it revalidates the fallback or revokes the grant.
    pub fn choose_program(
        &self,
        id: &str,
        capability: &str,
        root: Option<&Path>,
        path: Option<&Path>,
    ) -> IdeResult<PluginInfo> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap: Capability = capability.parse().map_err(IdeError::invalid)?;
        let Capability::Process(program) = &cap else {
            return Err(IdeError::invalid("expected a process capability"));
        };
        plugin.check_program_declared(&cap)?;
        let binary = if let Some(path) = path {
            Some(ledger::approve_program(path).map_err(IdeError::invalid)?)
        } else if root.is_none() {
            self.resolve_binary(program)
        } else {
            None
        };
        {
            let mut ledger = self.ledger.lock();
            let subject = plugin.subject();
            if ledger.get(&subject).is_none() {
                return Err(IdeError::invalid("confirm this plugin's permissions first"));
            }
            if let Some(root) = root {
                ledger.set_project_binary(&subject, &cap, root, binary);
                if path.is_some() {
                    ledger.set(&subject, &cap, true);
                } else if ledger.check_binary(&subject, &cap).is_err() {
                    ledger.set(&subject, &cap, false);
                }
            } else if let Some(binary) = binary {
                ledger.set_program_choice(&subject, &cap, path);
                ledger.set(&subject, &cap, true);
                ledger.set_binary(&subject, &cap, binary);
            } else {
                ledger.set_program_choice(&subject, &cap, None);
                ledger.set(&subject, &cap, false);
            }
            self.save_ledger(&ledger);
        }
        self.stop(&plugin);
        if self.should_start_in_host(&plugin) {
            let _ = self.start(&plugin);
        }
        // Plugins that need this one follow it: running again, or blocked while it can't run.
        self.settle_dependents(id);
        self.changed();
        self.info_of(id)
    }

    fn check_uninstall_pending(&self, id: &str) -> IdeResult<()> {
        if install::uninstall_pending(&self.plugins_dir, id)? {
            return Err(IdeError::unavailable(std::io::Error::from(std::io::ErrorKind::ResourceBusy).to_string()));
        }
        Ok(())
    }

    pub fn uninstall(&self, id: &str) -> IdeResult<()> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        if plugin.source != PluginSource::Installed {
            return Err(IdeError::invalid(
                "development plugins are removed by deleting them from .openidea/plugins or unlinking them",
            ));
        }
        let secrets: Vec<String> = if self.owns_secrets {
            let mut names: Vec<String> = plugin
                .manifest()
                .contributes
                .get(providers::SECRETS_POINT)
                .and_then(toml::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|s| s.get("name")?.as_str().map(str::to_owned))
                .collect();
            for name in self.shared.secrets.read().names(id) {
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            names
        } else {
            Vec::new()
        };
        let mut pending = install::PendingUninstall {
            id: id.to_owned(),
            name: plugin.manifest().name.clone(),
            version: plugin.manifest().version.clone(),
            flat: plugin.dir() == self.plugins_dir.join(id),
            directory: plugin
                .dir()
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| name.contains('~'))
                .map(str::to_owned),
            secrets: secrets.clone(),
            error: None,
        };
        // A broken manifest has no trusted identity to journal; keep its existing removal path.
        if !plugin.invalid {
            install::remember_uninstall(&self.plugins_dir, &pending, plugin.dir())?;
        }
        // Retain registration for retry, but prevent concurrent on-demand activation.
        self.shared.block_prompts(id);
        {
            let _activating = plugin.activating.lock();
            let mut meta = plugin.meta.lock();
            meta.uninstalling = true;
            meta.status = PluginStatus::Disabled;
        }
        self.stop(&plugin);
        let cleanup = || -> std::io::Result<()> {
            self.remove_database_sources(id).map_err(|e| std::io::Error::other(e.message))?;
            install::check_cleanup_parent(&self.plugins_dir, &self.shared.data_dir.join(id))?;
            install::check_cleanup_parent(&self.plugins_dir, plugin.dir())?;
            install::check_not_symlink(&self.shared.data_dir.join(id))?;
            for file in ["secrets.json", "secrets.tmp"] {
                install::check_not_symlink(&self.shared.data_dir.join(id).join(file))?;
            }
            let store = self.shared.secrets.read().clone();
            for name in &secrets {
                if let Err(e) = store.set(id, name, None) {
                    return Err(std::io::Error::other(format!("cannot delete secret {name:?}: {e}")));
                }
            }
            // Keep the installed package and registration available until cleanup succeeds.
            self.shared.invalidate_plugin_caches(id);
            let data = self.shared.data_dir.join(id);
            match std::fs::remove_dir_all(&data) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !data.exists() => {}
                Err(e) => return Err(e),
            }
            // Every version (`<id>/<version>`), or the flat directory of an older install.
            let target = self.plugins_dir.join(id);
            match std::fs::remove_dir_all(&target) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !target.exists() => Ok(()),
                result => result,
            }
        };
        if let Err(e) = cleanup() {
            pending.error = Some(e.to_string());
            if !plugin.invalid
                && let Err(record_error) = install::remember_uninstall(&self.plugins_dir, &pending, plugin.dir())
            {
                tracing::warn!(plugin = %id, "cannot save uninstall error: {record_error}");
            }
            self.set_failed(&plugin, e.to_string());
            self.changed();
            return Err(e.into());
        }
        self.updates.lock().remove(id);
        {
            let mut ledger = self.ledger.lock();
            ledger.remove(&plugin.subject());
            self.save_ledger(&ledger);
        }
        {
            let mut state = self.state.lock();
            state.disabled.remove(id);
            state.project_overrides.retain(|_, overrides| {
                overrides.remove(id);
                !overrides.is_empty()
            });
            if state.theme.as_ref().is_some_and(|t| t.plugin == id) {
                state.theme = None;
            }
        }
        self.save_state();
        if let Err(e) = install::forget_uninstall(&self.plugins_dir, id) {
            self.set_failed(&plugin, e.to_string());
            self.changed();
            return Err(e.into());
        }
        self.unload(id);
        self.reconcile();
        self.changed();
        Ok(())
    }

    /// Runs a plugin command, activating the plugin first when needed
    /// (`on-command`). Blocks for up to the configured time limit.
    pub fn run_command(
        &self,
        id: &str,
        command: &str,
        arg: Option<&str>,
        invocation: Invocation,
    ) -> IdeResult<Option<String>> {
        self.run_command_with_cancel(id, command, arg, invocation, None)
    }

    /// Runs a command with request-scoped cancellation, without cancelling other queued calls.
    pub fn run_command_with_cancel(
        &self,
        id: &str,
        command: &str,
        arg: Option<&str>,
        invocation: Invocation,
        cancel: Option<&ide_core::CancellationToken>,
    ) -> IdeResult<Option<String>> {
        // Queued behind a prompt open in another window, the command would sit there with no
        // sign of life until that prompt is answered: point the user at it instead.
        if let Some(client) = invocation.client.as_deref()
            && let Some(waiting) = self.shared.waiting_elsewhere(id, client)
        {
            self.sink.emit(Some(&waiting), PluginEvent::PromptWaiting { plugin_id: id.to_owned() });
            let name = self.get(id).map(|p| p.manifest().name.clone()).unwrap_or_else(|_| id.to_owned());
            return Err(IdeError::invalid(format!(
                "{name} is waiting for your answer in another window. Answer or close it there, then try again."
            )));
        }
        let (cmd, arg) = (command.to_owned(), arg.map(str::to_owned));
        self.code_call_cancellable(id, invocation, "running the command", cancel, move |rt, inv| {
            rt.run_command(&cmd, arg.as_deref(), inv)
        })
    }

    /// Run Anything entries (API 1.18) of the plugin that declares `prefix`, for the
    /// field's `text` in `window`'s project: from what it already knows, within 300 ms.
    pub fn run_anything_suggest(
        &self,
        id: &str,
        window: &str,
        root: Option<PathBuf>,
        prefix: &str,
        text: &str,
    ) -> IdeResult<Vec<ide_plugin::RunAnythingItem>> {
        self.declared_run_anything(id, prefix)?;
        if text.len() > 4096 || !(prefix.starts_with(text) || text.starts_with(prefix)) {
            return Err(IdeError::invalid("the text doesn't start with the plugin's prefix"));
        }
        let invocation = Invocation { client: Some(window.to_owned()), workspace_root: root, ..Default::default() };
        let (prefix, text) = (prefix.to_owned(), text.to_owned());
        let budget = Duration::from_millis(300);
        self.code_call_with_budget(
            id,
            invocation,
            "suggesting Run Anything entries",
            None,
            Some(budget),
            move |rt, inv| rt.run_anything_suggest(&prefix, &text, inv, budget),
        )
    }

    /// Runs a Run Anything line whose first word is `prefix` (API 1.18): whether the
    /// plugin claimed it. A failed call is an error, which the caller treats as claimed.
    pub fn run_anything_run(
        &self,
        id: &str,
        window: &str,
        root: Option<PathBuf>,
        prefix: &str,
        line: &str,
    ) -> IdeResult<bool> {
        self.declared_run_anything(id, prefix)?;
        if line.len() > 4096 || line.split_whitespace().next() != Some(prefix) {
            return Err(IdeError::invalid("the line doesn't start with the plugin's prefix"));
        }
        let invocation = Invocation { client: Some(window.to_owned()), workspace_root: root, ..Default::default() };
        let (prefix, line) = (prefix.to_owned(), line.to_owned());
        let timeout = self.limits.timeout;
        self.code_call(id, invocation, "running a Run Anything line", move |rt, inv| {
            rt.run_anything_run(&prefix, &line, inv, timeout)
        })
    }

    /// Completions (API 1.18) for `field` of the plugin run configuration `config_id`
    /// (`plugin:<plugin>:<id>`, also a user's override of one), as `window`'s project
    /// currently has it, for the field's `text` and UTF-16 `caret`: from what the owning
    /// plugin already knows, within 300 ms.
    pub fn run_configuration_complete(
        &self,
        window: &str,
        root: &Path,
        config_id: &str,
        field: &str,
        text: &str,
        caret: u32,
    ) -> IdeResult<Vec<ide_plugin::RunConfigCompletion>> {
        if text.len() > 16 * 1024 || caret as usize > text.encode_utf16().count() || field.len() > 64 {
            return Err(IdeError::invalid("the field text or caret is out of range"));
        }
        if !self.run_detection().detect(root).iter().any(|c| c.id == config_id && c.kind == "plugin") {
            return Err(IdeError::not_found("this plugin configuration is no longer provided"));
        }
        let owner = self
            .plugins
            .read()
            .keys()
            .filter(|id| {
                config_id.strip_prefix(ide_run::EXTERNAL_PREFIX).is_some_and(|rest| rest.starts_with(&format!("{id}:")))
            })
            .max_by_key(|id| id.len())
            .cloned()
            .ok_or_else(|| IdeError::not_found("the plugin owning this configuration is not loaded"))?;
        let own = config_id[ide_run::EXTERNAL_PREFIX.len() + owner.len() + 1..].to_owned();
        let invocation = Invocation {
            client: Some(window.to_owned()),
            workspace_root: Some(root.to_path_buf()),
            ..Default::default()
        };
        let (field, text) = (field.to_owned(), text.to_owned());
        let budget = Duration::from_millis(300);
        self.code_call_with_budget(
            &owner,
            invocation,
            "completing a run configuration field",
            None,
            Some(budget),
            move |rt, inv| rt.run_configuration_complete(&own, &field, &text, caret, inv, budget),
        )
    }

    fn declared_run_anything(&self, id: &str, prefix: &str) -> IdeResult<()> {
        if self.ui.items(ui_points::RUN_ANYTHING, Some(id)).iter().any(|d| d.key == prefix) {
            Ok(())
        } else {
            Err(IdeError::invalid(format!("plugin {id:?} declares no Run Anything prefix {prefix:?}")))
        }
    }

    /// Content of a declared view, or of a custom editor (`invocation.editor`
    /// is its document). Activates the plugin (`on-view`).
    pub fn render_view(
        &self,
        id: &str,
        view: &str,
        viewport: Option<ide_plugin::Viewport>,
        invocation: Invocation,
    ) -> IdeResult<ide_plugin::View> {
        self.declared_view(id, view)?;
        let view = view.to_owned();
        self.code_call(id, invocation, "rendering the view", move |rt, inv| rt.render_view(&view, viewport, inv))
    }

    /// A user action in a view or custom editor.
    pub fn view_event(
        &self,
        id: &str,
        view: &str,
        event: ide_plugin::ViewEvent,
        invocation: Invocation,
    ) -> IdeResult<()> {
        self.declared_view(id, view)?;
        let view = view.to_owned();
        self.code_call(id, invocation, "handling the view's event", move |rt, inv| {
            rt.view_event(&view, event.clone(), inv)
        })
    }

    /// The detail tabs of item `key` of a Services or `detail = true` view.
    pub fn service_detail(
        &self,
        id: &str,
        view: &str,
        key: &str,
        invocation: Invocation,
    ) -> IdeResult<Vec<ide_plugin::ServiceTab>> {
        self.detail_view(id, view)?;
        let (view, key) = (view.to_owned(), key.to_owned());
        self.code_call(id, invocation, "rendering the item's detail pane", move |rt, inv| {
            rt.service_detail(&view, &key, inv)
        })
    }

    /// Runs the program of the log tab `tab` of node `key`'s pane, with the
    /// arguments of the toggles in `on`, streaming its output until it exits
    /// or `cancel` fires; returns its exit code. The pane is asked of the
    /// plugin again, so the UI never names what runs. Needs the plugin's
    /// `process:<program>` grant.
    #[allow(clippy::too_many_arguments)]
    pub fn stream_service_log(
        &self,
        id: &str,
        view: &str,
        key: &str,
        tab: &str,
        on: &[String],
        invocation: Invocation,
        cancel: &ide_core::CancellationToken,
        on_line: &dyn Fn(PluginOutputLine),
    ) -> IdeResult<Option<i32>> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let cwd = invocation.workspace_root.clone();
        let tabs = self.service_detail(id, view, key, invocation)?;
        let Some(ide_plugin::ServicePane::Log(log)) = tabs.into_iter().find(|t| t.id == tab).map(|t| t.body) else {
            return Err(IdeError::not_found(format!("the pane of {key:?} has no log tab {tab:?}")));
        };
        let toggled = log.toggles.into_iter().filter(|t| on.contains(&t.id)).flat_map(|t| t.args);
        let args: Vec<String> = log.args.into_iter().chain(toggled).collect();
        let plugin =
            self.plugins.read().get(id).cloned().ok_or_else(|| IdeError::not_found(format!("plugin {id:?}")))?;
        let cap = Capability::Process(log.program.clone());
        if !plugin.meta.lock().granted.iter().any(|g| g.covers(&cap)) {
            let denied = HostError::Denied(cap.to_string()).to_string();
            return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, denied));
        }
        let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
        api.stream_process(&log.program, args, cwd.as_deref(), cancel, on_line).map_err(|e| match e {
            HostError::Cancelled => IdeError::cancelled(),
            e @ HostError::Denied(_) => IdeError::new(ide_core::error::ErrorKind::PermissionDenied, e.to_string()),
            HostError::NotFound(m) => IdeError::not_found(m),
            HostError::Invalid(m) => IdeError::invalid(m),
            e => IdeError::unavailable(e.to_string()),
        })
    }

    fn declared_view(&self, id: &str, view: &str) -> IdeResult<()> {
        let declared =
            ui_points::WEB_POINTS.iter().any(|point| self.ui.items(point, Some(id)).iter().any(|i| i.key == view));
        if declared { Ok(()) } else { Err(IdeError::not_found(format!("plugin {id:?} declares no view {view:?}"))) }
    }

    fn detail_view(&self, id: &str, view: &str) -> IdeResult<()> {
        let detail = self.ui.items(ui_points::VIEWS, Some(id)).iter().any(|i| {
            i.key == view
                && (i.decl["location"].as_str() == Some(ui_points::SERVICES_LOCATION)
                    || i.decl["detail"].as_bool() == Some(true))
        });
        if detail {
            Ok(())
        } else {
            Err(IdeError::not_found(format!("plugin {id:?} declares no detail view {view:?}")))
        }
    }

    /// One call into a plugin's code for the UI: checks it may run (asking
    /// for missing consent), activates it, retries once when the instance was
    /// reclaimed meanwhile, and reports crashes.
    fn code_call<R: Send + 'static>(
        &self,
        id: &str,
        invocation: Invocation,
        what: &str,
        f: impl Fn(&mut Runtime, Invocation) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> IdeResult<R> {
        self.code_call_cancellable(id, invocation, what, None, f)
    }

    fn code_call_cancellable<R: Send + 'static>(
        &self,
        id: &str,
        invocation: Invocation,
        what: &str,
        cancel: Option<&ide_core::CancellationToken>,
        f: impl Fn(&mut Runtime, Invocation) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> IdeResult<R> {
        self.code_call_with_budget(id, invocation, what, cancel, None, f)
    }

    fn code_call_with_budget<R: Send + 'static>(
        &self,
        id: &str,
        invocation: Invocation,
        what: &str,
        cancel: Option<&ide_core::CancellationToken>,
        budget: Option<Duration>,
        f: impl Fn(&mut Runtime, Invocation) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> IdeResult<R> {
        if cancel.is_some_and(|token| token.is_cancelled()) {
            return Err(IdeError::cancelled());
        }
        let deadline = budget.map(|budget| Instant::now() + budget);
        let fallback = ide_core::CancellationToken::new();
        let plugin = self.get(id)?;
        let client = invocation.client.clone();
        let scope_project =
            invocation.workspace_root.clone().or_else(|| client.as_deref().and_then(|c| self.shared.project_of(c)));
        if !self.enabled_for_project(&plugin, scope_project.as_deref()) {
            return Err(IdeError::unavailable(format!("plugin {id:?} is disabled for this project")));
        }
        {
            let meta = plugin.meta.lock();
            let reason = match meta.status {
                PluginStatus::Disabled => Some(format!("plugin {id:?} is disabled")),
                PluginStatus::Static => Some(format!("plugin {id:?} has no code")),
                PluginStatus::NeedsConsent => Some(format!("plugin {id:?} is waiting for your permission")),
                PluginStatus::Failed | PluginStatus::Blocked => {
                    Some(format!("plugin {id:?} is not running: {}", meta.error.as_deref().unwrap_or("failed")))
                }
                PluginStatus::Active | PluginStatus::Inactive => None,
            };
            if let Some(reason) = reason {
                return Err(IdeError::unavailable(reason));
            }
        }
        let pending = plugin.meta.lock().pending.clone();
        if !pending.is_empty() {
            // Migrated from 0.1: ask for what was not granted automatically, on first use.
            // Include declared optional capabilities with their current grant status so
            // confirming required capabilities preserves the user's optional choices.
            let subject = plugin.subject();
            let optional_caps: Vec<CapabilityInfo> = {
                let ledger = self.ledger.lock();
                plugin
                    .manifest()
                    .capabilities
                    .optional
                    .iter()
                    .map(|c| {
                        let granted = ledger.get(&subject).is_some_and(|g| g.has(c));
                        CapabilityInfo::new(c, true, granted)
                    })
                    .collect()
            };
            self.emit(
                client.as_deref(),
                PluginEvent::ConsentRequested {
                    plugin_id: id.to_owned(),
                    capabilities: {
                        let mut caps: Vec<CapabilityInfo> =
                            pending.iter().map(|c| CapabilityInfo::new(c, false, false)).collect();
                        caps.extend(optional_caps);
                        explain_capabilities(&mut caps, &plugin.pkg);
                        caps
                    },
                },
            );
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("plugin {id:?} needs your permission first"),
            ));
        }
        if what != "run-configurations"
            && budget.is_none()
            && let Some(root) = scope_project.as_deref()
        {
            self.ensure_run_configurations_cached(id, root);
        }
        // Twice at most: the instance may be reclaimed between picking it and queueing the call.
        for attempt in 0..2 {
            if cancel.is_some_and(|token| token.is_cancelled()) {
                return Err(IdeError::cancelled());
            }
            let (actor, activated) = self.ensure_active(&plugin, client.as_deref())?;
            if activated {
                self.changed();
            }
            let started = Instant::now();
            let (call, inv) = (f.clone(), invocation.clone());
            let result = match (deadline, cancel) {
                (Some(deadline), cancel) => actor.call_bounded(
                    cancel.unwrap_or(&fallback),
                    Duration::from_millis(50),
                    deadline.saturating_duration_since(Instant::now()),
                    move |rt| call(rt, inv),
                ),
                (None, Some(cancel)) => {
                    actor.call_cancellable(cancel, Duration::from_millis(50), move |rt| call(rt, inv))
                }
                (None, None) => actor.call(None, move |rt| call(rt, inv)),
            };
            if cancel.is_some_and(|token| token.is_cancelled()) {
                self.reap(&plugin, &actor, client.as_deref());
                return Err(IdeError::cancelled());
            }
            if deadline.is_some() && matches!(result, Err(ActorError::SoftTimeout)) {
                self.reap(&plugin, &actor, client.as_deref());
                return Err(IdeError::new(
                    ide_core::error::ErrorKind::TimedOut,
                    format!("plugin {id:?} timed out while {what}"),
                ));
            }
            if matches!(result, Err(ActorError::Cancelled)) {
                self.reap(&plugin, &actor, client.as_deref());
                return Err(IdeError::cancelled());
            }
            if !matches!(result, Err(ActorError::Stopped | ActorError::SoftTimeout | ActorError::Cancelled)) {
                let crashed = matches!(result, Err(ActorError::Call(CallError::Trap(_))));
                // Cancelling or a missing grant is not the plugin failing.
                let ok = match &result {
                    Ok(_) => true,
                    Err(ActorError::Call(CallError::Guest(e))) => !e.is_failure(),
                    Err(_) => false,
                };
                self.record_call(&plugin, started.elapsed(), ok, !crashed);
            }
            match result {
                Ok(value) => return Ok(value),
                Err(ActorError::Call(CallError::Guest(e))) => return Err(e.into()),
                Err(ActorError::Call(CallError::Trap(e))) => {
                    self.reap(&plugin, &actor, client.as_deref());
                    return Err(IdeError::internal(format!("plugin {id:?} {e}")));
                }
                Err(ActorError::Stopped | ActorError::SoftTimeout | ActorError::Cancelled) => {
                    self.reap(&plugin, &actor, client.as_deref());
                    if attempt == 1 {
                        break;
                    }
                }
            }
        }
        Err(IdeError::unavailable(format!("plugin {id:?} stopped before {what}; try again")))
    }

    /// Interrupts the plugin's running call, if any. Its instance is dropped
    /// and started again on next use; this does not count as a crash.
    pub fn cancel(&self, id: &str) {
        if let Some(actor) = self.plugins.read().get(id).and_then(|p| p.runtime.lock().clone()) {
            actor.cancel();
        }
    }

    /// Runs a `syntax-provider` call of the plugin contributing `language`,
    /// activating it on first use. `None` when no running plugin provides it
    /// (or the call failed: the editor then shows plain text).
    fn syntax_call<R: Send + 'static>(
        &self,
        call: &'static str,
        language: &LanguageId,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Send + 'static,
    ) -> Option<R> {
        let owner = self.languages.owner_of(language)?;
        let plugin = self.get(&owner).ok()?;
        {
            let meta = plugin.meta.lock();
            let usable =
                matches!(meta.status, PluginStatus::Active | PluginStatus::Inactive) && meta.pending.is_empty();
            // Known not to provide syntax (activated before without it).
            if !usable || (meta.stats.activations > 0 && !meta.has_syntax) {
                return None;
            }
        }
        plugin.manifest().wasm.as_ref()?;
        let (actor, activated) = self.ensure_active(&plugin, None).ok()?;
        if activated {
            self.changed();
        }
        if !plugin.meta.lock().has_syntax {
            return None;
        }
        // Edit path: stop waiting at the soft deadline (the result is dropped
        // but the instance kept); interrupt at the hard one.
        let started = Instant::now();
        let hard = self.limits.edit_hard;
        let result = actor.call_soft(call, self.limits.edit_soft, move |rt| f(rt, hard));
        self.finish_provider_call(&plugin, &actor, started, result)
    }

    /// Plugins' `runDetectors`, for [`ide_run::set_external_detection`].
    pub fn run_detection(&self) -> Arc<dyn ide_run::ExternalDetection> {
        Arc::new(run_detectors::PluginRunDetection {
            store: self.run_detectors.clone(),
            dynamic: self.shared.run_configurations.clone(),
            pins: self.pins.clone(),
            project_pins: self.shared.project_pins.clone(),
        })
    }

    /// Plugins' `javaAgents`, for [`ide_run::java_agent::set_java_agent_source`].
    pub fn java_agents(&self) -> Arc<dyn ide_run::java_agent::JavaAgentSource> {
        Arc::new(java_agents::PluginJavaAgents { store: self.java_agents.clone(), pins: self.pins.clone() })
    }

    /// Device providers (`[[contributes.devices]]`) whose programs are granted.
    pub fn device_providers(&self) -> Vec<devices::DeviceProvider> {
        devices::DeviceRunner { store: &self.devices, pins: &self.pins }.providers()
    }

    /// Runs a device provider's list command in `cwd` (blocking, up to [`devices::LIST_TIMEOUT`]).
    pub fn list_devices(&self, plugin: &str, provider: &str, cwd: Option<&Path>) -> IdeResult<Vec<devices::Device>> {
        devices::DeviceRunner { store: &self.devices, pins: &self.pins }.list(plugin, provider, cwd)
    }

    /// Gets a device ready (boots an emulator) and returns the id to run with
    /// (blocking, up to [`devices::PREPARE_TIMEOUT`]).
    pub fn prepare_device(&self, plugin: &str, provider: &str, device: &str, cwd: Option<&Path>) -> IdeResult<String> {
        devices::DeviceRunner { store: &self.devices, pins: &self.pins }.prepare(plugin, provider, device, cwd)
    }

    /// The syntax of plugin languages, for [`ide_language::set_external_syntax`].
    pub fn syntax_provider(self: &Arc<Self>) -> Arc<dyn ide_language::ExternalSyntax> {
        Arc::new(PluginSyntax(Arc::downgrade(self)))
    }

    /// The UI reports which file its focused editor shows (`editor-focused`).
    /// The editor snapshot carries the caret so line-scoped features stay current.
    pub fn set_active_file(&self, client: &str, path: Option<String>, editor: Option<PluginEditor>) {
        self.shared.focused_contexts.lock().focus(client, path.as_deref());
        self.post_window_events(client, vec![WorkbenchEvent::EditorFocused(path)], editor);
    }

    /// Where plugin secrets are kept (default: files under the plugins
    /// directory; the desktop app uses the OS keychain).
    pub fn set_secret_store(&self, store: Arc<dyn SecretStore>) {
        *self.shared.secrets.write() = store;
    }

    /// Keeps plugin secrets in the OS credential store, with the owner-only
    /// files under the plugins directory as the fallback.
    pub fn use_credential_store(&self) {
        self.set_secret_store(Arc::new(CredentialSecretStore::new(self.shared.data_dir.clone())));
    }

    /// Stores (or, with `None`, deletes) a secret the plugin declares under
    /// `[[contributes.secrets]]`, or an entry of a declared
    /// `[[contributes.secretGroups]]` (`"<group>/<id>"`).
    pub fn set_secret(&self, id: &str, name: &str, value: Option<&str>) -> IdeResult<()> {
        let plugin = self.get(id)?;
        if !providers::secret_name_ok(
            &providers::ui_keys(&self.ui, providers::SECRETS_POINT, plugin.id()),
            &providers::ui_keys(&self.ui, providers::SECRET_GROUPS_POINT, plugin.id()),
            name,
        ) {
            return Err(IdeError::not_found(format!("plugin {id:?} declares no secret {name:?}")));
        }
        let value = value.map(str::trim).filter(|v| !v.is_empty());
        let store = self.shared.secrets.read().clone();
        if value.is_some() && store.get(plugin.id(), name).is_none() {
            let count = store.names(plugin.id()).len();
            if count >= MAX_SECRETS_PER_PLUGIN {
                return Err(IdeError::invalid(format!(
                    "plugin {id:?} stores at most {MAX_SECRETS_PER_PLUGIN} secrets"
                )));
            }
        }
        store.set(plugin.id(), name, value).map_err(IdeError::internal)
    }

    /// The declared secrets of a plugin and whether each is set, plus the
    /// entries of its secret groups it has stored (always set).
    pub fn secrets(&self, id: &str) -> IdeResult<Vec<(String, bool)>> {
        let plugin = self.get(id)?;
        let store = self.shared.secrets.read().clone();
        let declared: Vec<String> = providers::ui_keys(&self.ui, providers::SECRETS_POINT, plugin.id());
        let mut out: Vec<(String, bool)> = declared
            .iter()
            .map(|key| {
                let set = store.get(plugin.id(), key).is_some();
                (key.clone(), set)
            })
            .collect();
        for name in store.names(plugin.id()) {
            if !declared.contains(&name) {
                out.push((name, true));
            }
        }
        Ok(out)
    }

    /// What plugins see of the open projects (documents, edits, trust).
    pub fn set_workspace(&self, workspace: Option<Arc<dyn PluginWorkspace>>) {
        *self.shared.workspace.write() = workspace;
    }

    /// Every plugin status bar item: (plugin, item id, item).
    pub fn status_items(&self) -> Vec<(String, String, ide_plugin::StatusItem)> {
        self.shared.status_items()
    }

    /// Plugin context keys in effect for window `client`: global keys overlaid with its own.
    pub fn status_snapshot(&self, client: &str) -> Vec<PluginStatusItem> {
        let project = self.shared.project_of(client);
        self.shared
            .status_snapshot(client)
            .into_iter()
            .filter(|item| self.is_enabled_for_path(&item.plugin_id, project.as_deref()))
            .collect()
    }

    /// Active plugin view stripe badges for window `client` (API 1.21).
    pub fn view_badges_snapshot(&self, client: &str) -> Vec<PluginViewBadge> {
        let project = self.shared.project_of(client);
        self.shared
            .view_badges_snapshot(client)
            .into_iter()
            .filter(|item| self.is_enabled_for_path(&item.plugin_id, project.as_deref()))
            .collect()
    }

    pub fn context_keys(&self, client: Option<&str>) -> Vec<PluginContextKey> {
        let project = client.and_then(|c| self.shared.project_of(c));
        self.shared
            .context_keys(client)
            .into_iter()
            .filter(|item| self.is_enabled_for_path(&item.plugin_id, project.as_deref()))
            .collect()
    }

    /// A window labelled `label` is about to exist again (labels are reused).
    pub fn reopen_client(&self, label: &str) {
        self.shared.reopen_client(label);
    }

    /// Window `label` closed: cancels its prompts, drops its context keys and queued
    /// events, and ignores context writes of commands still running for it.
    pub fn forget_client(&self, label: &str) {
        self.queues.lock().retain(|(_, client), _| client.as_deref() != Some(label));
        // A new window under this label is focused anew.
        for plugin in self.plugins.read().values() {
            plugin.batches.lock().focused.take_if(|(_, (client, _))| client.as_deref() == Some(label));
        }
        self.shared.external_watches.remove_client(label);
        self.shared.forget_client(label);
        self.close_reviews(label);
        self.forget_web_ptys(label);
    }

    /// A project closed (or the last window for it detached). Closes the project
    /// generation, drops queued events for that window and project, withdraws run
    /// targets and run configurations, and delivers
    /// `project-closed` to subscribed plugins.
    pub fn project_closed(&self, root: &Path, window: &str) {
        self.shared.mcp_visibility.forget_window(window);
        self.shared.focused_contexts.lock().clear(window);
        self.close_reviews(window);
        self.shared.diff_reviews.lock().retain(|_, r| r.client != window);
        self.shared.close_project_generation(root);
        self.shared.external_watches.remove_project(root);
        // Timers set for the window's project don't outlive it.
        for timers in self.shared.timers.lock().values_mut() {
            timers.retain(|t| t.client.as_deref() != Some(window));
        }
        self.withdraw_project_run_targets(root);
        self.shared.run_configurations.write().retain(|(_, r), _| r != root);

        let root_ipc = ide_core::ipc_path::to_ipc(root);
        {
            let mut queues = self.queues.lock();
            queues.retain(|(_, client), q| {
                if client.as_deref() == Some(window) {
                    return false;
                }
                q.events.retain(|e| {
                    if let WorkbenchEvent::FilesChanged(f) | WorkbenchEvent::WatchedFilesChanged(f) = e
                        && f.project.as_deref() == Some(&root_ipc)
                    {
                        return false;
                    }
                    true
                });
                !q.events.is_empty()
            });
        }

        let plugins = self.plugins.read();
        for p in plugins.values() {
            {
                let mut batches = p.batches.lock();
                batches.files_pending.retain(|(client, ws_root), _| {
                    client.as_deref() != Some(window) && ws_root.as_deref() != Some(root)
                });
            }
        }
        drop(plugins);
        // In-flight work is not cancelled: an instance serves every project, and its
        // results for this one are refused now that the project's generation moved on.

        self.post_events(None, vec![WorkbenchEvent::ProjectClosed(root_ipc)]);
        self.flush_events();
        self.tracked_projects.lock().remove(root);
        let _guard = self.lifecycle.lock();
        if self.reconcile_project_scopes() {
            self.changed();
        }
    }

    /// The user cancelled a plugin task (`task_id` from `TaskStarted`).
    pub fn cancel_task(&self, window: &str, task_id: &str) -> bool {
        let Ok(id) = task_id.parse::<u64>() else { return false };
        let (plugin_id, key) = {
            let mut tasks = self.shared.tasks.lock();
            let Some(task) = tasks.get_mut(&id) else { return false };
            match &task.owner {
                api::TaskOwner::Call(cancel) => {
                    task.cancelled = true;
                    cancel.cancel();
                    return true;
                }
                api::TaskOwner::Detached { client, key } if client == window => (task.plugin.clone(), key.clone()),
                _ => return false,
            }
        };
        // Keep the actor pinned until the notification is queued. Never activate
        // a replacement instance to deliver an old task's cancellation.
        let Ok(plugin) = self.get(&plugin_id) else { return false };
        let runtime = plugin.runtime.lock();
        let Some(actor) = runtime.as_ref() else { return false };
        {
            let mut tasks = self.shared.tasks.lock();
            let Some(task) = tasks.get_mut(&id) else { return false };
            if task.cancelled {
                return true;
            }
            task.cancelled = true;
        }
        let shared = self.shared.clone();
        let client = window.to_owned();
        let started = Instant::now();
        let done = plugin.clone();
        actor.post(
            move |rt| {
                // A prior queued command may have dropped or replaced the handle.
                if !shared.tasks.lock().contains_key(&id) {
                    return Ok(());
                }
                let invocation = Invocation {
                    workspace_root: shared.project_of(&client),
                    client: Some(client),
                    ..Default::default()
                };
                rt.task_cancelled(&key, invocation)
            },
            move |result| {
                let crashed = matches!(result, Err(ActorError::Call(CallError::Trap(_))));
                done.record_call(started.elapsed(), result.is_ok(), !crashed);
            },
        );
        true
    }

    /// The user answered (`Some`) or dismissed (`None`) a prompt
    /// (`PromptRequested`); false when it is no longer waiting.
    pub fn answer_prompt(&self, prompt_id: &str, answer: Option<Vec<String>>) -> bool {
        prompt_id.parse().is_ok_and(|id| self.shared.answer_prompt(id, answer))
    }

    /// A window answered a plugin's `CommitRequested`; false when the call no
    /// longer waits.
    pub fn answer_command(&self, client: &str, request: &str, answer: CommandAnswer) -> bool {
        request.parse().is_ok_and(|id| self.shared.answer_command(client, id, answer))
    }

    /// A window answered a plugin's `ClipboardRequested`; false when the call no longer
    /// waits or asked another window.
    pub fn answer_clipboard(&self, client: &str, request_id: &str, answer: ClipboardAnswer) -> bool {
        request_id.parse().is_ok_and(|id| self.shared.answer_clipboard(client, id, answer))
    }

    pub fn answer_commit(&self, request_id: &str, answer: CommitAnswer) -> bool {
        request_id.parse().is_ok_and(|id| self.shared.answer_commit(id, answer))
    }

    /// Runs the plugins' before-commit checks `checks` (`(plugin, check)`) on
    /// what `selection` commits. A check that fails or isn't available is
    /// reported with `error`, so the commit still stops for it.
    pub fn commit_checks(
        &self,
        invocation: Invocation,
        selection: CommitSelection,
        checks: Vec<PluginCommitCheckRef>,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<Vec<PluginCommitCheckResult>> {
        let declared = self.ui.items(ui_points::COMMIT_CHECKS, None);
        let wanted: Vec<_> = checks
            .into_iter()
            .filter_map(|c| {
                let item = declared.iter().find(|i| i.plugin_id == c.plugin_id && i.key == c.check)?;
                Some((c, item.decl["title"].as_str().unwrap_or_default().to_owned()))
            })
            .collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let workspace = self.shared.workspace().ok_or_else(|| IdeError::unavailable("no workspace"))?;
        let client = invocation.client.as_deref();
        let draft = api::commit_draft(&*workspace, client, selection, cancel).map_err(|e| match e {
            HostError::Cancelled => IdeError::cancelled(),
            HostError::Invalid(m) => IdeError::invalid(m),
            e => IdeError::unavailable(e.to_string()),
        })?;
        let mut out = Vec::new();
        for (c, title) in wanted {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let granted = self
                .plugins
                .read()
                .get(&c.plugin_id)
                .is_some_and(|p| p.meta.lock().granted.contains(&Capability::VcsRead));
            let result = if granted {
                let (check, draft) = (c.check.clone(), draft.clone());
                self.code_call(&c.plugin_id, invocation.clone(), "checking the commit", move |rt, inv| {
                    rt.commit_check(&check, draft.clone(), inv)
                })
                .map_err(|e| e.message)
            } else {
                Err(HostError::Denied(Capability::VcsRead.to_string()).to_string())
            };
            let (problems, error) = match result {
                Ok(problems) => (problems, None),
                Err(e) => (Vec::new(), Some(e)),
            };
            out.push(PluginCommitCheckResult { plugin_id: c.plugin_id, check: c.check, title, problems, error });
        }
        Ok(out)
    }

    /// Kinds of workbench events some running or activatable plugin wants;
    /// the UI reports only these.
    pub fn event_kinds(&self) -> BTreeSet<EventKind> {
        let subs = self.shared.subscriptions.lock().clone();
        let mut out = BTreeSet::new();
        for p in self.plugins.read().values() {
            for kind in EventKind::ALL {
                if Self::wants(p, kind, subs.kinds.get(p.id())) {
                    out.insert(kind);
                }
            }
        }
        // Older frontends only know the payload-less event. Keep advertising it
        // when a plugin opted into paths: the host turns their legacy event into
        // a `full` refresh for path subscribers.
        if out.contains(&EventKind::ProblemsChangedPaths) {
            out.insert(EventKind::ProblemsChanged);
        }
        out
    }

    /// Whether `plugin` gets `kind` events: subscribed at run time or with
    /// `on-event:<kind>`, the capability granted, and able to run.
    fn wants(plugin: &LoadedPlugin, kind: EventKind, runtime: Option<&BTreeSet<EventKind>>) -> bool {
        let declared =
            plugin.manifest().activation.iter().any(|a| matches!(a, ActivationEvent::Event(k) if k == kind.name()));
        if !declared && !runtime.is_some_and(|s| s.contains(&kind)) {
            return false;
        }
        let meta = plugin.meta.lock();
        matches!(meta.status, PluginStatus::Active | PluginStatus::Inactive)
            && kind.capability().is_none_or(|cap| meta.granted.iter().any(|g| g.covers(&cap)))
    }

    /// Queues workbench events from window `client` for the plugins that want
    /// them; [`flush_events`](Self::flush_events) delivers them in batches.
    pub fn post_window_events(&self, client: &str, mut events: Vec<WorkbenchEvent>, editor: Option<PluginEditor>) {
        let has_semantic = events.iter().any(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_)));
        let semantic_only = has_semantic && events.iter().all(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_)));
        if has_semantic {
            if !self.shared.client_closed(client) {
                let project = self.shared.project_of(client);
                self.shared.focused_contexts.lock().observe(client, project.as_deref(), editor.as_ref(), &mut events);
            } else {
                events.retain(|e| !matches!(e, WorkbenchEvent::EditorContextChanged(_)));
            }
        }
        // A private observer update does not mutate the existing caret/command invocation state.
        if !semantic_only {
            let mut editors = self.shared.event_editors.write();
            if let Some(editor) = editor {
                editors.insert(client.into(), editor.context());
            } else {
                editors.remove(client);
            }
        }
        // Record native HTTP Client environment updates reported by this window.
        for ev in &events {
            if let WorkbenchEvent::HttpEnvironmentChanged(change) = ev {
                let mut map = self.shared.http_environments.write();
                let entry = map.entry(client.to_owned()).or_default();
                if let Some(env) = change.environment.as_deref().filter(|s| !s.is_empty()) {
                    entry.insert(change.path.clone(), env.to_owned());
                    entry.insert(String::new(), env.to_owned());
                } else {
                    entry.remove(&change.path);
                    entry.remove("");
                }
            }
        }
        self.post_events(
            Some(client),
            events
                .into_iter()
                .filter(|e| {
                    !matches!(
                        e,
                        WorkbenchEvent::RunStarted(_)
                            | WorkbenchEvent::RunOutput(_)
                            | WorkbenchEvent::RunExited(_)
                            | WorkbenchEvent::TerminalExited(_)
                            | WorkbenchEvent::ContentTabAction(_)
                            | WorkbenchEvent::DiffReviewAction(_)
                            | WorkbenchEvent::AgentLimitsChanged(_)
                    )
                })
                .collect(),
        );
    }

    /// Queues what `events.watch-paths` watchers saw for their plugin and window,
    /// while that window still shows the project the watch belongs to.
    fn queue_watched_changes(&self, now: Instant) {
        let changes = self.shared.external_watches.take();
        if changes.is_empty() {
            return;
        }
        let subs = self.shared.subscriptions.lock().clone();
        let plugins: HashMap<String, Arc<LoadedPlugin>> =
            self.plugins.read().iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut accepted = Vec::new();
        for change in changes {
            let Some(p) = plugins.get(&change.plugin) else { continue };
            if self.shared.project_of(&change.client).as_deref() != Some(change.project.as_path())
                || !self.enabled_for_project(p, Some(&change.project))
                || !Self::wants(p, EventKind::WatchedFilesChanged, subs.kinds.get(p.id()))
            {
                continue;
            }
            let batch =
                ide_plugin::FilesChanged { project: Some(ide_core::ipc_path::to_ipc(&change.project)), ..change.batch };
            accepted.push(((change.plugin, Some(change.client)), WorkbenchEvent::WatchedFilesChanged(batch)));
        }
        if accepted.is_empty() {
            return;
        }
        let mut queues = self.queues.lock();
        for (key, event) in accepted {
            let queue = queues.entry(key).or_insert_with(|| EventQueue {
                since: now,
                last_event: now,
                events: Vec::new(),
                files_source: None,
            });
            queue.last_event = now;
            files_changed::append(&mut queue.events, vec![event]);
        }
    }

    /// Queues the `events.schedule` timers due at `now` for their plugin and window.
    fn queue_due_timers(&self, now: Instant) {
        let due = self.shared.take_due_timers(now);
        if due.is_empty() {
            return;
        }
        let mut queues = self.queues.lock();
        for (plugin, client, id) in due {
            if client.as_deref().is_some_and(|c| self.shared.client_closed(c)) {
                continue;
            }
            let queue = queues.entry((plugin, client)).or_insert_with(|| EventQueue {
                since: now,
                last_event: now,
                events: Vec::new(),
                files_source: None,
            });
            queue.last_event = now;
            queue.events.push(WorkbenchEvent::Timer(id));
        }
    }

    pub fn post_events(&self, client: Option<&str>, events: Vec<WorkbenchEvent>) {
        self.post_events_from(client, events, None);
    }

    fn post_events_from(
        &self,
        client: Option<&str>,
        events: Vec<WorkbenchEvent>,
        source: Option<files_changed::Source>,
    ) {
        let mut events = events;
        files_changed::retain_live(&mut events, source.as_ref());
        if events.is_empty() {
            return;
        }
        let subs = self.shared.subscriptions.lock().clone();
        let plugins: Vec<_> = self.plugins.read().values().cloned().collect();
        let mut per_plugin = Vec::new();
        let client_project = client.and_then(|c| self.shared.project_of(c));
        let has_legacy_problems = events.iter().any(|e| matches!(e, WorkbenchEvent::ProblemsChanged));
        let has_problem_paths = events.iter().any(|e| matches!(e, WorkbenchEvent::ProblemsChangedPaths(_)));
        for p in plugins {
            if client_project.is_some() && !self.enabled_for_project(&p, client_project.as_deref()) {
                continue;
            }
            let runtime = subs.kinds.get(p.id());
            let wants_legacy_problems = Self::wants(&p, EventKind::ProblemsChanged, runtime);
            let wants_problem_paths = Self::wants(&p, EventKind::ProblemsChangedPaths, runtime);
            let mut wanted: Vec<WorkbenchEvent> = events
                .iter()
                .filter(|event| !matches!(event, WorkbenchEvent::WebsocketReady(ready) if ready.plugin_id != p.id()))
                .filter(|e| match e.kind() {
                    // A path subscriber also accepts the old payload-less event: older
                    // frontends (and remote desktops) only send that one, and the host
                    // turns it into a `full` refresh below.
                    EventKind::ProblemsChanged => wants_legacy_problems || (wants_problem_paths && !has_problem_paths),
                    EventKind::ProblemsChangedPaths => wants_problem_paths,
                    kind => Self::wants(&p, kind, runtime),
                })
                .filter(|e| {
                    if let WorkbenchEvent::FilesChanged(f) = e {
                        let root = f.project.as_deref().map(Path::new).or(client_project.as_deref());
                        self.enabled_for_project(&p, root)
                    } else {
                        true
                    }
                })
                .filter_map(|e| match e {
                    WorkbenchEvent::ProblemsChanged => wants_legacy_problems.then_some(WorkbenchEvent::ProblemsChanged),
                    WorkbenchEvent::ProblemsChangedPaths(payload) => Some(WorkbenchEvent::ProblemsChangedPaths(
                        problems_changed::sanitize(payload, client_project.as_deref()),
                    )),
                    WorkbenchEvent::SettingsChanged(_) => {
                        let keys = self.shared.changed_settings(&p.pkg, client);
                        (!keys.is_empty()).then_some(WorkbenchEvent::SettingsChanged(keys))
                    }
                    // Only the plugin that declares a point hears about its contributions.
                    WorkbenchEvent::ExtensionsChanged(points) => {
                        let own: Vec<String> = points
                            .iter()
                            .filter(|point| self.registry.point_owner(point).as_deref() == Some(p.id()))
                            .cloned()
                            .collect();
                        (!own.is_empty()).then_some(WorkbenchEvent::ExtensionsChanged(own))
                    }
                    _ => Some(e.clone()),
                })
                .collect();
            // Version skew both ways: a new subscriber fed only the legacy event gets a
            // full refresh, and a legacy subscriber fed only paths gets the legacy event.
            if wants_problem_paths && has_legacy_problems && !has_problem_paths {
                wanted.push(problems_changed::full_event());
            }
            if wants_legacy_problems && has_problem_paths && !has_legacy_problems {
                wanted.push(WorkbenchEvent::ProblemsChanged);
            }
            let wanted = Self::filter_path_events(&self.shared, &p, client, &wanted, &subs);
            if !wanted.is_empty() {
                per_plugin.push((p.id().to_owned(), wanted));
            }
        }
        if per_plugin.is_empty() {
            return;
        }
        let now = Instant::now();
        let mut queues = self.queues.lock();
        let mut wake = false;
        for (plugin_id, mut wanted) in per_plugin {
            files_changed::retain_live(&mut wanted, source.as_ref());
            if wanted.is_empty() {
                continue;
            }
            let queue = queues.entry((plugin_id, client.map(str::to_owned))).or_insert_with(|| EventQueue {
                since: now,
                last_event: now,
                events: Vec::new(),
                files_source: None,
            });
            let modes = wanted
                .iter()
                .filter(|e| matches!(e, WorkbenchEvent::InputModeChanged(_) | WorkbenchEvent::InputMethodChanged(_)))
                .count();
            // One semantic transition wakes only subscribers; coalesce bursts per plugin/window.
            let semantic = wanted.iter().any(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_)));
            if semantic {
                queue.events.retain(|e| !matches!(e, WorkbenchEvent::EditorContextChanged(_)));
                let mut latest = false;
                wanted.reverse();
                wanted.retain(|e| {
                    !matches!(e, WorkbenchEvent::EditorContextChanged(_)) || !std::mem::replace(&mut latest, true)
                });
                wanted.reverse();
            }
            wake |= modes > 0 || semantic;
            if wanted.iter().any(|event| {
                !matches!(
                    event,
                    WorkbenchEvent::InputModeChanged(_)
                        | WorkbenchEvent::InputMethodChanged(_)
                        | WorkbenchEvent::EditorContextChanged(_)
                )
            }) {
                queue.last_event = now;
            }
            if let Some(source) = &source {
                if !queue.files_source.as_ref().is_some_and(|old| old.same(source)) {
                    queue.events.retain(|e| !matches!(e, WorkbenchEvent::FilesChanged(_)));
                }
                queue.files_source = Some(source.clone());
            }
            files_changed::append(&mut queue.events, wanted);
            let mut remaining = queue.events.len().saturating_sub(MAX_QUEUED_EVENTS);
            if remaining == 0 {
                continue;
            }
            // Even when ordinary events fill the queue, the plugin must learn the final mode and input method.
            let mut modes = queue.events.iter().filter(|e| matches!(e, WorkbenchEvent::InputModeChanged(_))).count();
            let mut methods =
                queue.events.iter().filter(|e| matches!(e, WorkbenchEvent::InputMethodChanged(_))).count();
            queue.events.retain(|event| {
                match event {
                    WorkbenchEvent::InputModeChanged(_) => {
                        modes -= 1;
                        if modes == 0 {
                            return true;
                        }
                    }
                    WorkbenchEvent::InputMethodChanged(_) => {
                        methods -= 1;
                        if methods == 0 {
                            return true;
                        }
                    }
                    _ => {}
                }
                if remaining > 0
                    && !matches!(
                        event,
                        WorkbenchEvent::EditorContextChanged(_)
                            | WorkbenchEvent::FilesChanged(_)
                            | WorkbenchEvent::WatchedFilesChanged(_)
                            | WorkbenchEvent::ProblemsChanged
                            | WorkbenchEvent::ProblemsChangedPaths(_)
                            | WorkbenchEvent::RunStarted(_)
                            | WorkbenchEvent::RunExited(_)
                            | WorkbenchEvent::TerminalExited(_)
                            | WorkbenchEvent::ContentTabAction(_)
                            | WorkbenchEvent::DiffReviewAction(_)
                            | WorkbenchEvent::AgentLimitsChanged(_)
                            | WorkbenchEvent::Timer(_)
                    )
                {
                    remaining -= 1;
                    false
                } else {
                    true
                }
            });
        }
        drop(queues);
        if wake {
            self.event_wake().notify();
        }
    }

    fn start_mode_delivery(&self, key: &QueueKey) -> Option<ModeDelivery> {
        let mut slots = self.mode_slots.lock();
        if let Some(waiting) = slots.get_mut(key) {
            *waiting = true;
            return None;
        }
        slots.insert(key.clone(), false);
        Some(ModeDelivery { slots: self.mode_slots.clone(), key: key.clone(), wake: self.event_wake() })
    }

    /// Delivers queued events: to running plugins right away, to idle ones
    /// (which must be activated) after [`IDLE_BATCH`], so frequent events
    /// don't keep waking them. Mode changes, timers and already debounced
    /// filesystem events bypass that delay. Call it a few times a second, and
    /// whenever [`event_wake`](Self::event_wake) is signalled.
    pub fn flush_events(&self) {
        self.flush_events_at(Instant::now());
    }

    #[doc(hidden)]
    pub fn flush_events_at(&self, now: Instant) {
        self.ask_about_apis();
        self.reload_changed_links();
        self.queue_watched_changes(now);
        self.queue_due_timers(now);
        let running: BTreeSet<String> = self
            .plugins
            .read()
            .values()
            .filter(|p| p.runtime.lock().as_ref().is_some_and(|a| a.is_alive()))
            .map(|p| p.id().to_owned())
            .collect();
        let debounces: HashMap<String, Duration> = self
            .shared
            .subscriptions
            .lock()
            .paths
            .iter()
            .filter_map(|(id, p)| Some((id.clone(), p.get("files-changed")?.debounce?)))
            .collect();
        let due = {
            let mut queues = self.queues.lock();
            let mut due = Vec::new();
            queues.retain(|key, q| {
                let (id, _client) = key;
                let has_files = q.events.iter().any(|e| matches!(e, WorkbenchEvent::FilesChanged(_)));
                let files_due = has_files
                    && debounces.get(id).is_none_or(|debounce| {
                        now.saturating_duration_since(q.last_event) >= *debounce
                            || now.saturating_duration_since(q.since) >= MAX_DEBOUNCE_WAIT
                    });
                let has_mode = q
                    .events
                    .iter()
                    .any(|e| matches!(e, WorkbenchEvent::InputModeChanged(_) | WorkbenchEvent::InputMethodChanged(_)));
                let prompt = has_mode || q.events.iter().any(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_)));
                let mode = if prompt { self.start_mode_delivery(key) } else { None };
                // Keep subsequent transitions ordered in the capped host queue, not in the
                // actor's unbounded job channel. File deltas have their own deadline.
                let other_due = if prompt {
                    mode.is_some()
                } else {
                    files_due
                        || running.contains(id)
                        || now.saturating_duration_since(q.since) >= IDLE_BATCH
                        || q.events.len() >= MAX_QUEUED_EVENTS / 2
                        || q.events.iter().any(|e| {
                            matches!(
                                e,
                                WorkbenchEvent::Scheduled
                                    | WorkbenchEvent::Timer(_)
                                    | WorkbenchEvent::WindowFocused
                                    | WorkbenchEvent::WatchedFilesChanged(_)
                            )
                        })
                };
                if !files_due && !other_due {
                    return true;
                }
                let events = if !has_files || (files_due && other_due) {
                    std::mem::take(&mut q.events)
                } else {
                    q.events.extract_if(.., |e| matches!(e, WorkbenchEvent::FilesChanged(_)) == files_due).collect()
                };
                if !events.is_empty() {
                    let batch = EventQueue {
                        since: q.since,
                        last_event: q.last_event,
                        events,
                        files_source: if files_due { q.files_source.take() } else { None },
                    };
                    due.push((key.clone(), batch, mode));
                }
                !q.events.is_empty()
            });
            // Counted before the queue lock is released, so a batch is always either queued or in flight.
            self.delivering.fetch_add(due.len(), Ordering::SeqCst);
            due
        };
        let mut changed = false;
        for ((id, client), queue, mode) in due {
            changed |= self.deliver(&id, client, queue, mode);
            self.delivering.fetch_sub(1, Ordering::SeqCst);
        }
        // Batches that crashed since.
        let plugins: Vec<_> = self.plugins.read().values().cloned().collect();
        for p in plugins {
            let dead = p.runtime.lock().clone().filter(|a| !a.is_alive());
            if let Some(actor) = dead {
                self.reap(&p, &actor, None);
            }
        }
        if changed {
            self.changed();
        }
    }

    /// Waits (at most `timeout`) until every posted event batch was handled.
    /// Returns whether they all were.
    #[doc(hidden)]
    pub fn wait_events(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            self.flush_events_at(Instant::now());
            // Queued and in-flight batches first: a delivery counts its batch as pending before it
            // stops counting it as in flight, so checking pending last can't miss one.
            let busy = !self.queues.lock().is_empty()
                || self.delivering.load(Ordering::SeqCst) > 0
                || self.plugins.read().values().any(|p| p.batches.lock().pending > 0);
            if !busy {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn filter_delivery_events(
        shared: &api::Shared,
        plugin: &LoadedPlugin,
        client: Option<&str>,
        events: &[WorkbenchEvent],
        subs: &event_paths::Subscriptions,
    ) -> Vec<WorkbenchEvent> {
        Self::filter_path_events(shared, plugin, client, events, subs)
            .into_iter()
            .filter(|event| {
                if let WorkbenchEvent::DiffReviewAction(action) = event {
                    return shared.review_request_live(plugin.id(), client, &action.request_id);
                }
                match event {
                    WorkbenchEvent::EditorContextChanged(_)
                    | WorkbenchEvent::FileOpened(_)
                    | WorkbenchEvent::FileSaved(_)
                    | WorkbenchEvent::FilesChanged(_)
                    | WorkbenchEvent::ProblemsChanged
                    | WorkbenchEvent::ProblemsChangedPaths(_) => {
                        Self::wants(plugin, event.kind(), subs.kinds.get(plugin.id()))
                    }
                    _ => true,
                }
            })
            .collect()
    }

    /// Whether a running event batch with `running` kinds should be soft-cancelled
    /// when a new batch with `kinds` is queued.
    fn should_soft_cancel(running: Option<&BTreeSet<EventKind>>, kinds: &BTreeSet<EventKind>) -> bool {
        running == Some(kinds)
            // A mode or input-method handler can be saving the prior state for the next transition.
            && !kinds.contains(&EventKind::InputModeChanged)
            && !kinds.contains(&EventKind::InputMethodChanged)
            // The running actor batch may belong to another window; only the per-window slot supersedes snapshots.
            && !kinds.contains(&EventKind::EditorContextChanged)
            && !kinds.contains(&EventKind::Scheduled)
            && !kinds.contains(&EventKind::FilesChanged)
            && !kinds.contains(&EventKind::ProblemsChanged)
            && !kinds.contains(&EventKind::ProblemsChangedPaths)
            && !kinds.iter().any(|k| {
                matches!(
                    k,
                    EventKind::RunStarted
                        | EventKind::RunOutput
                        | EventKind::RunExited
                        | EventKind::TerminalExited
                        | EventKind::ContentTabAction
                        | EventKind::DiffReviewAction
                        | EventKind::AgentLimitsChanged
                        | EventKind::Timer
                        // Each window gets its own.
                        | EventKind::WindowFocused
                )
            })
    }

    /// Hands one batch to the plugin's `event-handler.handle` without waiting
    /// for it. A newer batch of the same kinds cooperatively cancels the one
    /// being handled (a save while the previous save is still being checked).
    /// Filesystem deltas must all run: a newer delta cannot replace an older one.
    /// Returns whether the plugin was activated.
    fn deliver(&self, id: &str, client: Option<String>, mut queue: EventQueue, mode: Option<ModeDelivery>) -> bool {
        files_changed::retain_live(&mut queue.events, queue.files_source.as_ref());
        if queue.events.is_empty() {
            return false;
        }
        if queue.events.iter().any(|e| matches!(e, WorkbenchEvent::FilesChanged(_)))
            && queue.events.iter().any(|e| !matches!(e, WorkbenchEvent::FilesChanged(_)))
        {
            let (files, other) = queue.events.into_iter().partition(|e| matches!(e, WorkbenchEvent::FilesChanged(_)));
            let changed = self.deliver(
                id,
                client.clone(),
                EventQueue { since: queue.since, last_event: queue.last_event, events: other, files_source: None },
                mode,
            );
            return self.deliver(
                id,
                client,
                EventQueue {
                    since: queue.since,
                    last_event: queue.last_event,
                    events: files,
                    files_source: queue.files_source,
                },
                None,
            ) | changed;
        }
        let Ok(plugin) = self.get(id) else { return false };
        let subs = self.shared.subscriptions.lock().clone();
        let eligible = Self::filter_delivery_events(&self.shared, &plugin, client.as_deref(), &queue.events, &subs);
        if eligible.is_empty() {
            return false;
        }
        if !plugin.meta.lock().pending.is_empty() {
            return false;
        }
        let Ok((actor, activated)) = self.ensure_active(&plugin, client.as_deref()) else { return false };
        let invocation = Invocation {
            workspace_root: client.as_deref().and_then(|c| self.shared.project_of(c)),
            client: client.clone(),
            editor: client.as_deref().and_then(|c| self.shared.event_editors.read().get(c).cloned()),
            selected_paths: Vec::new(),
            global_settings: false,
            command_chain: Vec::new(),
            git_action: None,
            confirmed_tool_call: false,
        };
        let mailbox_key = (client.clone(), invocation.workspace_root.clone());
        {
            // Windows report every focus: an instance hears about one again only after another.
            let mut batches = plugin.batches.lock();
            let focus = (Arc::downgrade(&actor), mailbox_key.clone());
            queue.events.retain(|e| {
                !matches!(e, WorkbenchEvent::WindowFocused)
                    || batches
                        .focused
                        .replace(focus.clone())
                        .is_none_or(|(owner, key)| !owner.ptr_eq(&focus.0) || key != focus.1)
            });
        }
        if queue.events.is_empty() {
            return activated;
        }
        let kinds: BTreeSet<EventKind> = queue.events.iter().map(WorkbenchEvent::kind).collect();
        let filesystem = kinds.contains(&EventKind::FilesChanged);
        let mut ordinary = None;
        let token = Arc::new(());
        {
            let mut batches = plugin.batches.lock();
            if Self::should_soft_cancel(batches.running.as_ref(), &kinds) {
                actor.cancel_soft();
            }
            if filesystem {
                files_changed::retain_live(&mut queue.events, queue.files_source.as_ref());
                if queue.events.is_empty() {
                    return activated;
                }
                if let Some(pending) = batches.files_pending.get_mut(&mailbox_key)
                    && pending.actor.upgrade().is_some_and(|owner| Arc::ptr_eq(&owner, &actor))
                {
                    let pending = &mut pending.queue;
                    if queue
                        .files_source
                        .as_ref()
                        .is_some_and(|source| !pending.files_source.as_ref().is_some_and(|old| old.same(source)))
                    {
                        pending.events.clear();
                        pending.files_source = queue.files_source.clone();
                    }
                    files_changed::append(&mut pending.events, queue.events);
                    return activated;
                }
                batches.files_pending.insert(
                    mailbox_key.clone(),
                    PendingFiles { queue, actor: Arc::downgrade(&actor), token: token.clone() },
                );
            } else {
                ordinary = Some(queue);
            }
            batches.pending += 1;
        }
        let started = Instant::now();
        let start = plugin.batches.clone();
        let ticket = BatchTicket {
            batches: plugin.batches.clone(),
            files_key: filesystem.then(|| mailbox_key.clone()),
            token: token.clone(),
        };
        let done_plugin = plugin.clone();
        let delivery_plugin = plugin.clone();
        let shared = self.shared.clone();
        let state = self.state.clone();
        actor.post(
            move |rt| {
                let _mode = mode;
                let _ticket = ticket;
                let mut queue = {
                    let mut batches = start.lock();
                    let queue = if filesystem {
                        if !batches.files_pending.get(&mailbox_key).is_some_and(|p| Arc::ptr_eq(&p.token, &token)) {
                            return Ok(());
                        }
                        batches.files_pending.remove(&mailbox_key).expect("owned filesystem batch").queue
                    } else {
                        ordinary.expect("ordinary event batch")
                    };
                    batches.running = Some(kinds);
                    batches.running_token = Some(token);
                    queue
                };
                files_changed::retain_live(&mut queue.events, queue.files_source.as_ref());
                if filesystem
                    && invocation.workspace_root != invocation.client.as_deref().and_then(|c| shared.project_of(c))
                {
                    return Ok(());
                }
                if queue.events.iter().any(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_))) {
                    let root = invocation.client.as_deref().and_then(|c| shared.project_of(c));
                    let key = if delivery_plugin.source == PluginSource::Dev {
                        None
                    } else {
                        root.as_deref().map(local_project_key)
                    };
                    if root.is_none()
                        || root != invocation.workspace_root
                        || !state.lock().enabled_for_key(delivery_plugin.id(), key.as_deref())
                    {
                        queue.events.retain(|e| !matches!(e, WorkbenchEvent::EditorContextChanged(_)));
                    }
                }
                let subs = shared.subscriptions.lock().clone();
                let events = Self::filter_delivery_events(
                    &shared,
                    &delivery_plugin,
                    invocation.client.as_deref(),
                    &queue.events,
                    &subs,
                );
                if events.is_empty() {
                    return Ok(());
                }
                let events = Self::relativize_documents(&shared, invocation.client.as_deref(), events);
                if events.is_empty() {
                    return Ok(());
                }
                let mut invocation = invocation;
                if events.iter().all(|e| matches!(e, WorkbenchEvent::EditorContextChanged(_))) {
                    invocation.editor = None;
                }
                rt.handle_events(events, invocation)
            },
            move |result| {
                let crashed = matches!(result, Err(ActorError::Call(CallError::Trap(_))));
                if !matches!(result, Err(ActorError::Stopped)) {
                    done_plugin.record_call(started.elapsed(), result.is_ok(), !crashed);
                }
                match &result {
                    Err(ActorError::Call(CallError::Guest(e))) => {
                        tracing::debug!(plugin = %done_plugin.id(), "events: {e}")
                    }
                    Err(ActorError::Call(CallError::Trap(e))) => {
                        tracing::warn!(plugin = %done_plugin.id(), "events: {e}")
                    }
                    _ => {}
                }
            },
        );
        activated
    }

    /// Selects a plugin theme (`None` restores the built-in theme).
    pub fn set_theme(&self, selection: Option<(&str, &str)>) -> IdeResult<Option<ActiveTheme>> {
        if let Some((plugin, theme)) = selection {
            self.get(plugin)?;
            if !self.ui.items(theme::POINT_ID, Some(plugin)).iter().any(|t| t.key == theme) {
                return Err(IdeError::not_found(format!("plugin {plugin:?} has no theme {theme:?}")));
            }
        }
        self.state.lock().theme =
            selection.map(|(plugin, theme)| ThemeRef { plugin: plugin.into(), theme: theme.into(), frame: None });
        self.save_state();
        let active = self.active_theme();
        *self.announced_theme.lock() = active.clone();
        self.emit(None, PluginEvent::ThemeChanged { theme: active.clone() });
        Ok(active)
    }

    /// Records the selected theme's resolved window frame colour (`#rgb`,
    /// `#rrggbb` or `#rrggbbaa`); ignored without a selected theme.
    pub fn set_theme_frame(&self, frame: Option<&str>) -> IdeResult<()> {
        if let Some(f) = frame
            && !is_hex_color(f)
        {
            return Err(IdeError::invalid(format!("not a hex colour: {f:?}")));
        }
        let changed = match self.state.lock().theme.as_mut() {
            Some(t) if t.frame.as_deref() != frame => {
                t.frame = frame.map(str::to_owned);
                true
            }
            _ => false,
        };
        if changed {
            self.save_state();
        }
        Ok(())
    }

    /// Frame colour for a new window: the recorded one of the selected theme,
    /// unless its plugin is disabled. Available before plugins are loaded.
    pub fn startup_frame(&self) -> Option<String> {
        let state = self.state.lock();
        let t = state.theme.as_ref()?;
        if state.disabled.contains(&t.plugin) {
            return None;
        }
        t.frame.clone()
    }

    /// The selected plugin theme, when its plugin is enabled and live.
    pub fn active_theme(&self) -> Option<ActiveTheme> {
        let sel = self.state.lock().theme.clone()?;
        let item = self.ui.items(theme::POINT_ID, Some(&sel.plugin)).into_iter().find(|t| t.key == sel.theme)?;
        let theme: ThemeDef = serde_json::from_value(item.decl).ok()?;
        Some(ActiveTheme { plugin_id: sel.plugin, theme })
    }

    pub fn project_languages(self: &Arc<Self>, base: &LanguageRegistry, root: &Path) -> LanguageRegistry {
        let key = local_project_key(root);
        let host = Arc::downgrade(self);
        base.fork_for_plugins(move |id| host.upgrade().is_some_and(|h| h.is_enabled_for_key(id, Some(&key))))
    }

    /// Languages contributed by live plugins.
    pub fn languages(&self) -> Vec<LanguageConfig> {
        self.languages.all()
    }

    /// Plugin languages for a remote project's server, with the programs each
    /// plugin was granted ([`remote::RemotePluginLanguages::sync`]).
    pub fn remote_languages(&self) -> Vec<remote::RemoteLanguage> {
        self.remote_languages_for(None)
    }

    /// Plugin languages enabled for a specific remote project (`project_key`).
    pub fn remote_languages_for(&self, project_key: Option<&str>) -> Vec<remote::RemoteLanguage> {
        let subjects: HashMap<String, Subject> =
            self.plugins.read().iter().map(|(id, p)| (id.clone(), p.subject())).collect();
        let ledger = self.ledger.lock();
        self.languages
            .with_owners()
            .into_iter()
            .filter(|(plugin, _)| self.is_enabled_for_key(plugin, project_key))
            .map(|(plugin, language)| {
                let grant = subjects.get(&plugin).and_then(|subject| ledger.get(subject).cloned());
                let granted = ide_language::plugin_point::required_capabilities(&language)
                    .into_iter()
                    .filter(|cap| grant.as_ref().is_some_and(|g| g.confirmed && g.has(cap)))
                    .filter_map(|cap| match cap {
                        Capability::Process(program) => Some(program),
                        _ => None,
                    })
                    .collect();
                remote::RemoteLanguage { plugin, language, granted }
            })
            .collect()
    }

    /// `languageServers` entries for a remote project's server (API 1.24), with
    /// the programs granted to each, as [`remote::RemoteServer`]s.
    pub fn remote_servers_for(&self, project_key: Option<&str>) -> Vec<remote::RemoteServer> {
        let subjects: HashMap<String, Subject> =
            self.plugins.read().iter().map(|(id, p)| (id.clone(), p.subject())).collect();
        let ledger = self.ledger.lock();
        self.languages
            .servers_with_owners()
            .into_iter()
            .filter(|(plugin, _, _)| self.is_enabled_for_key(plugin, project_key))
            .filter_map(|(plugin, server, languages)| {
                let cap = Capability::Process(server.command.clone());
                let grant = subjects.get(&plugin).and_then(|subject| ledger.get(subject).cloned());
                let granted = (grant.is_some_and(|g| g.confirmed && g.has(&cap)))
                    .then(|| server.command.clone())
                    .into_iter()
                    .collect();
                (!languages.is_empty()).then_some(remote::RemoteServer { plugin, server, languages, granted })
            })
            .collect()
    }

    /// The overlay of plugin languages (for the language registry).
    pub fn language_store(&self) -> &Arc<PluginLanguages> {
        &self.languages
    }

    /// Plugin packages found in `dirs` (first occurrence of an id wins). Invalid
    /// manifests are skipped; packages that fail validation carry a `problem`.
    pub fn catalog(&self, dirs: &[PathBuf]) -> Vec<CatalogPlugin> {
        let mut out: Vec<CatalogPlugin> = Vec::new();
        for dir in dirs.iter().flat_map(|d| package_dirs(d)) {
            let Ok(m) = Manifest::load(&dir) else { continue };
            if out.iter().any(|c| c.id == m.id) {
                continue;
            }
            let pkg = Package::new(m.clone(), dir.clone());
            let problem = match self.prepare(&pkg) {
                Err(e) => Some(e),
                Ok(_) => m
                    .wasm
                    .as_ref()
                    .filter(|w| !dir.join(w).is_file())
                    .map(|w| format!("{} is missing; build the plugin first", w.display())),
            };
            let docs = plugin_docs(&pkg).unwrap_or_else(|_| PluginDocs::from_manifest(&m));
            let mut capabilities: Vec<CapabilityInfo> =
                m.capabilities.all().map(|c| CapabilityInfo::new(c, m.capabilities.is_optional(c), false)).collect();
            explain_capabilities(&mut capabilities, &pkg);
            out.push(CatalogPlugin {
                has_code: m.wasm.is_some(),
                capabilities,
                contributions: counts(&m),
                id: m.id,
                name: m.name,
                version: m.version,
                description: docs.description,
                description_locales: docs.description_locales,
                authors: m.authors,
                homepage: m.homepage,
                change_notes: docs.change_notes,
                change_notes_locales: docs.change_notes_locales,
                icon: plugin_icon(&pkg).ok().flatten(),
                path: dir.into(),
                problem,
            });
        }
        out.sort_by_key(|a| a.name.to_lowercase());
        out
    }

    /// Deactivates every plugin (also done on drop).
    pub fn shutdown(&self) {
        self.linked_watches.clear();
        let (ids, actors): (Vec<String>, Vec<_>) = {
            let plugins = self.plugins.read();
            let ids = plugins.keys().cloned().collect();
            let actors = plugins.values().filter_map(|p| p.runtime.lock().take()).collect();
            (ids, actors)
        };
        for id in &ids {
            self.shared.block_prompts(id);
            self.stop_web_ptys(id);
        }
        for a in &actors {
            a.stop(false);
        }
        for a in actors {
            a.stop(true);
        }
        self.shared.finish_process_shutdowns();
    }

    /// Periodic upkeep (every few seconds): reports crashes nobody waited
    /// for, reclaims idle instances and fires due `on-schedule` activations
    /// (which don't keep a plugin alive: it is reclaimed again when idle).
    pub fn tick(&self) {
        self.tick_at(Instant::now());
    }

    /// [`tick`](Self::tick) as if it were `now` (schedules only; tests).
    #[doc(hidden)]
    pub fn tick_at(&self, now: Instant) {
        let plugins: Vec<_> = self.plugins.read().values().cloned().collect();
        let mut changed = false;
        for p in plugins {
            let actor = p.runtime.lock().clone();
            if let Some(a) = &actor {
                if !a.is_alive() {
                    self.reap(&p, a, None);
                    continue;
                }
                if self.limits.idle_timeout.is_some_and(|idle| !a.is_busy() && a.idle_for() >= idle) {
                    changed |= self.reclaim(&p, a);
                }
            }
            let every = p.manifest().activation.iter().filter_map(|e| match e {
                ActivationEvent::Schedule(secs) => Some(Duration::from_secs(u64::from(*secs).max(1))),
                _ => None,
            });
            let Some(every) = every.min() else { continue };
            let due = {
                let mut meta = p.meta.lock();
                let next = *meta.next_schedule.get_or_insert(now + every);
                if next > now {
                    false
                } else {
                    meta.next_schedule = Some(now + every);
                    meta.status == PluginStatus::Inactive && meta.pending.is_empty()
                }
            };
            let restricted = p.dev_root.as_deref().is_some_and(|root| !(self.project_policy.read())(root));
            if due && !restricted && self.should_run_locally(&p) && self.startup_finished.load(Ordering::Acquire) {
                // Activates it if needed and calls `handle([scheduled])`.
                let mut q = self.queues.lock();
                let queue = q.entry((p.id().to_owned(), None)).or_insert_with(|| EventQueue {
                    since: now,
                    last_event: now,
                    events: Vec::new(),
                    files_source: None,
                });
                queue.last_event = now;
                queue.events.push(WorkbenchEvent::Scheduled);
            }
        }
        if changed {
            self.changed();
        }
        self.flush_events_at(now);
    }

    /// Number of plugins with a live Wasm instance.
    pub fn instances(&self) -> usize {
        self.plugins.read().values().filter(|p| p.runtime.lock().as_ref().is_some_and(|a| a.is_alive())).count()
    }

    // ---- internals ----

    fn get(&self, id: &str) -> IdeResult<Arc<LoadedPlugin>> {
        let plugin =
            self.plugins.read().get(id).cloned().ok_or_else(|| IdeError::not_found(format!("no plugin {id:?}")))?;
        if plugin.dev_root.as_deref().is_some_and(|root| !(self.project_policy.read())(root)) {
            return Err(IdeError::unavailable("Project is in Restricted Mode"));
        }
        Ok(plugin)
    }

    fn is_loaded_from(&self, dir: &Path) -> bool {
        self.plugins.read().values().any(|p| p.dir() == dir)
    }

    /// Validates the manifest's icon, docs, screenshots and every declaration of `pkg`;
    /// their files join the package files the declarations reference.
    fn prepare(&self, pkg: &Package) -> Result<ide_extension::PreparedSet, String> {
        plugin_icon(pkg)?;
        let docs = plugin_docs(pkg)?;
        plugin_screenshots(pkg)?;
        let screenshots = pkg.manifest.screenshots.iter().map(|s| &s.path);
        let mut set = self.registry.prepare(pkg)?;
        check_setting_grants(pkg)?;
        for file in
            [&pkg.manifest.icon, &pkg.manifest.icon_dark].into_iter().flatten().chain(&docs.files).chain(screenshots)
        {
            if !set.files.contains(file) {
                set.files.push(file.clone());
            }
        }
        Ok(set)
    }

    /// Parses and validates a package directory; nothing takes effect.
    fn validate_package(&self, src: &Path) -> IdeResult<(Package, ide_extension::PreparedSet)> {
        let manifest = Manifest::load(src).map_err(IdeError::invalid)?;
        let pkg = Package::new(manifest, src.to_path_buf());
        let set = self.prepare(&pkg).map_err(IdeError::invalid)?;
        if let Some(wasm) = &pkg.manifest.wasm {
            if !src.join(wasm).is_file() {
                return Err(IdeError::invalid(format!(
                    "{} is missing (referenced by plugin.toml); build the plugin first",
                    wasm.display()
                )));
            }
            // Precompiled on the way: the installed copy has the same bytes.
            let component =
                self.engine.compile_cached(&src.join(wasm), &self.component_cache()).map_err(IdeError::invalid)?;
            self.engine.check_component(&component).map_err(IdeError::invalid)?;
        }
        Ok((pkg, set))
    }

    /// Loads one package and starts it unless disabled. Returns the plugin id.
    fn load_dir(&self, dir: &Path, source: PluginSource, dev_root: Option<PathBuf>) -> String {
        self.load_dir_with_reload(dir, source, dev_root, false)
    }

    fn load_dir_with_reload(
        &self,
        dir: &Path,
        source: PluginSource,
        dev_root: Option<PathBuf>,
        reloaded: bool,
    ) -> String {
        let (id, to_start) = self.register_dir_with_reload(dir, source, dev_root, reloaded);
        if let Some(plugin) = to_start {
            let _ = self.start(&plugin);
        }
        id
    }

    /// Reads one package and lists it as a plugin. Returns its id and the plugin
    /// when it is to be started (valid, enabled, not already loaded).
    fn register_dir(
        &self,
        dir: &Path,
        source: PluginSource,
        dev_root: Option<PathBuf>,
    ) -> (String, Option<Arc<LoadedPlugin>>) {
        self.register_dir_with_reload(dir, source, dev_root, false)
    }

    fn register_dir_with_reload(
        &self,
        dir: &Path,
        source: PluginSource,
        dev_root: Option<PathBuf>,
        reloaded: bool,
    ) -> (String, Option<Arc<LoadedPlugin>>) {
        let (manifest, error) = match Manifest::load(dir) {
            Ok(m) => (m, None),
            Err(e) => {
                let mut manifest = placeholder_manifest(dir);
                // Installed directory names retain identity when discovery metadata is damaged.
                if source == PluginSource::Installed
                    && let Ok(relative) = dir.strip_prefix(&self.plugins_dir)
                    && let Some(name) = relative.components().next().and_then(|p| p.as_os_str().to_str())
                {
                    manifest.id = name.to_owned();
                }
                (manifest, Some(e))
            }
        };
        let invalid = error.is_some();
        let id = manifest.id.clone();
        let mut pkg = Package::new(manifest, dir.to_path_buf());
        if source == PluginSource::Installed
            && let Ok(digest) = std::fs::read_to_string(dir.join(install::HASH_FILE))
            && !digest.trim().is_empty()
        {
            // Installed copies don't change: their validated UI declarations are indexed.
            pkg = pkg.with_digest(digest.trim());
        }
        let web_revision = web::make_web_revision(&pkg, reloaded);
        let docs = plugin_docs(&pkg).unwrap_or_else(|_| PluginDocs::from_manifest(&pkg.manifest));
        let plugin = Arc::new(LoadedPlugin {
            icon: plugin_icon(&pkg).ok().flatten(),
            docs,
            pkg,
            web_revision,
            invalid,
            source,
            dev_root,
            meta: Mutex::new(Meta::new()),
            activating: Mutex::new(()),
            batches: Arc::default(),
            mcp_visibility: Default::default(),
            soft_budget_log: SoftBudgetLogThrottle::default(),
            runtime: Mutex::new(None),
        });
        {
            let mut plugins = self.plugins.write();
            if let Some(existing) = plugins.get(&id) {
                // Every rescan meets the same duplicate again: say it once per directory, not on each scan.
                static WARNED: std::sync::LazyLock<Mutex<std::collections::HashSet<(String, PathBuf)>>> =
                    std::sync::LazyLock::new(Default::default);
                if WARNED.lock().insert((id.clone(), dir.to_path_buf())) {
                    tracing::warn!(
                        "plugin {id:?} at {} ignored: already loaded from {}",
                        dir.display(),
                        existing.dir().display()
                    );
                }
                return (id, None);
            }
            plugins.insert(id.clone(), plugin.clone());
            if let Some(ref dev_root) = plugin.dev_root {
                self.shared.dev_roots.write().insert(id.clone(), dev_root.clone());
            } else {
                self.shared.dev_roots.write().remove(&id);
            }
        }
        if source == PluginSource::Installed
            && install::awaiting_start(dir).unwrap_or(false)
            && let Some(previous) = install::previous_package(&self.plugins_dir.join(&id))
        {
            let grant = self.ledger.lock().get(&plugin.subject()).cloned();
            self.updates.lock().entry(id.clone()).or_insert(PendingUpdate { previous, grant });
        }
        if let Some(e) = error {
            tracing::warn!("plugin {}: {e}", dir.display());
            let failure =
                self.make_failure(&plugin, PluginFailureKind::Load, &plugin.manifest().version, &e, true, None);
            let mut meta = plugin.meta.lock();
            meta.status = PluginStatus::Failed;
            meta.error = Some(e);
            meta.last_failure = Some(failure);
            return (id, None);
        }
        let enabled = self.should_start_in_host(&plugin);
        (id, enabled.then_some(plugin))
    }

    fn unload(&self, id: &str) {
        let Some(plugin) = self.plugins.write().remove(id) else { return };
        self.shared.dev_roots.write().remove(id);
        self.stop(&plugin);
        self.clear_project_structure(id);
        self.retain_script_libraries(id, |_| false);
    }

    /// The Project Structure a plugin contributed (`project-structure.set`) leaves the open
    /// projects with it.
    fn clear_project_structure(&self, id: &str) {
        if let Some(workspace) = self.shared.workspace() {
            workspace.clear_project_structure(id);
        }
    }

    /// Script libraries (`project-structure.set-script-libraries`) stay only in the open projects
    /// `keep` accepts. Reclaiming an idle plugin leaves them all.
    fn retain_script_libraries(&self, id: &str, keep: impl Fn(&Path) -> bool) {
        if let Some(workspace) = self.shared.workspace() {
            workspace.retain_script_libraries(id, &keep);
        }
    }

    fn check_not_uninstalling(&self, plugin: &LoadedPlugin) -> IdeResult<()> {
        if plugin.meta.lock().uninstalling {
            return Err(IdeError::unavailable("Uninstall incomplete; retry Uninstall to finish cleanup."));
        }
        if plugin.source == PluginSource::Installed {
            self.check_uninstall_pending(plugin.id())?;
        }
        Ok(())
    }

    /// Validates, checks grants and commits the contributions; activates code
    /// whose activation event already fired.
    fn start(&self, plugin: &Arc<LoadedPlugin>) -> Option<IdeError> {
        self.start_inner(plugin, false).0
    }

    fn start_inner(&self, plugin: &Arc<LoadedPlugin>, batch: bool) -> (Option<IdeError>, bool) {
        if let Err(e) = self.check_not_uninstalling(plugin) {
            if !plugin.meta.lock().uninstalling {
                self.set_failed(plugin, e.message);
            }
            return (None, false);
        }
        if let Some(reason) = self.blocked_reason(plugin) {
            self.set_blocked(plugin, &reason);
            return (None, false);
        }
        self.registry.dispose_plugin(plugin.id());
        self.clear_provider_diagnostics(plugin.id());
        if plugin.source == PluginSource::Installed
            && let Some(reason) = self.revoked_reason(plugin.id(), &plugin.manifest().version, plugin.dir())
        {
            self.set_failed(plugin, format!("revoked: {reason}"));
            return (None, false);
        }
        if plugin.source == PluginSource::Installed {
            let publisher = self.verified_publisher(plugin.dir());
            plugin.meta.lock().publisher = publisher;
        }
        let set = match self.prepare(&plugin.pkg) {
            Ok(set) => set,
            Err(e) => {
                self.set_failed_with_failure(plugin, e, PluginFailureKind::Load, true, None);
                return (None, false);
            }
        };
        let hash = self.package_hash_of(plugin);
        let links = self.api_links(plugin.manifest(), &[]);
        let request = request_for(&plugin.subject(), plugin.manifest(), &hash, &set.capabilities, &links);
        let (decision, ledger_changed) = {
            let mut ledger = self.ledger.lock();
            let (d, changed) = ledger.decide_with_change(&request);
            if !batch {
                if changed {
                    self.save_ledger(&ledger);
                } else {
                    self.refresh_pins(&ledger);
                }
            }
            (d, changed)
        };
        if !batch {
            self.note_unanswered_apis(plugin, &links);
        }
        {
            let mut meta = plugin.meta.lock();
            meta.warnings = set.warnings.clone();
            meta.declared_extra = set.capabilities.clone();
            meta.error = None;
            meta.last_failure = None;
        }
        let (mut granted, pending) = match decision {
            Decision::Allowed { granted, pending } => (granted, pending),
            Decision::NeedsConfirmation { new, .. } => {
                let mut meta = plugin.meta.lock();
                meta.status = PluginStatus::NeedsConsent;
                meta.pending = new;
                meta.granted.clear();
                return (None, ledger_changed);
            }
        };
        if let Err(e) = self.registry.commit(set) {
            self.set_failed_with_failure(plugin, e, PluginFailureKind::Load, true, None);
            return (None, ledger_changed);
        }
        // Folder grants feed the sandbox at startup. Resolve network settings at
        // request time instead: the plugin can outlive a change to its settings.
        let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
        granted.extend(api.approved_setting_fs_paths(&plugin.subject()).into_iter().map(|(_, path)| path));
        if plugin.manifest().wasm.is_none() {
            self.confirm_install(plugin);
        }
        {
            let mut meta = plugin.meta.lock();
            meta.granted = granted;
            meta.pending = pending;
            meta.status = if plugin.manifest().wasm.is_some() { PluginStatus::Inactive } else { PluginStatus::Static };
        }
        let eager = self.should_run_locally(plugin)
            && ((plugin.manifest().activation.contains(&ActivationEvent::StartupFinished)
                && self.startup_finished.load(Ordering::Acquire))
                || self.fired_activations.lock().iter().any(|(event, project)| {
                    self.enabled_for_project(plugin, project.as_deref())
                        && plugin.manifest().activation.iter().any(|a| activation_matches(a, event))
                }));
        if eager && plugin.manifest().wasm.is_some() {
            if batch {
                // An event fired while the batch loads: the plugin may start a program as it activates.
                self.refresh_pins(&self.ledger.lock());
            }
            return (self.ensure_active(plugin, None).err(), ledger_changed);
        }
        (None, ledger_changed)
    }

    fn confirm_install(&self, plugin: &LoadedPlugin) {
        if plugin.source == PluginSource::Installed {
            match install::confirm_start(plugin.dir()) {
                Ok(()) => {
                    self.updates.lock().remove(plugin.id());
                }
                Err(error) => tracing::warn!(plugin = %plugin.id(), %error, "cannot confirm plugin startup"),
            }
        }
    }

    /// The plugin's running instance, instantiating and activating its code
    /// first if needed. Returns whether it was activated now.
    fn ensure_active(&self, plugin: &Arc<LoadedPlugin>, client: Option<&str>) -> IdeResult<(Arc<Actor>, bool)> {
        for _ in 0..2 {
            self.check_not_uninstalling(plugin)?;
            let current = plugin.runtime.lock().clone();
            if let Some(actor) = current {
                if actor.is_alive() {
                    return Ok((actor, false));
                }
                // Crashed while nobody was waiting for it.
                self.reap(plugin, &actor, client);
            }
            let activating = plugin.activating.lock();
            self.check_not_uninstalling(plugin)?;
            if !self.plugins.read().get(plugin.id()).is_some_and(|p| Arc::ptr_eq(p, plugin)) {
                return Err(IdeError::not_found(format!("no plugin {:?}", plugin.id())));
            }
            let current = plugin.runtime.lock().clone();
            if let Some(actor) = current {
                if actor.is_alive() {
                    return Ok((actor, false));
                }
                drop(activating);
                self.reap(plugin, &actor, client);
                continue;
            }
            if plugin.status() != PluginStatus::Inactive {
                return Err(IdeError::unavailable(format!("plugin {:?} cannot be activated", plugin.id())));
            }
            if let Some(wait) = plugin.meta.lock().retry_at.map(|at| at.saturating_duration_since(Instant::now()))
                && !wait.is_zero()
            {
                return Err(IdeError::unavailable(format!(
                    "plugin {:?} crashed and restarts in {:.1}s",
                    plugin.id(),
                    wait.as_secs_f64()
                )));
            }
            let Some(wasm) = plugin.manifest().wasm.clone() else {
                return Err(IdeError::unavailable(format!("plugin {:?} has no code", plugin.id())));
            };
            let started = Instant::now();
            let granted = plugin.meta.lock().granted.clone();
            let api: Arc<dyn HostApi> =
                Arc::new(api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() });
            let setup = RuntimeSetup {
                plugin_id: plugin.id().to_owned(),
                version: plugin.manifest().version.clone(),
                granted,
                subject: plugin.subject(),
                host: api,
                limits: self.limits,
                soft_budget_log: plugin.soft_budget_log.clone(),
            };
            let instance = self
                .engine
                .compile_cached(&plugin.dir().join(wasm), &self.component_cache())
                .and_then(|component| Runtime::instantiate(&self.engine, &component, setup));
            let mut rt = match instance {
                Ok(rt) => rt,
                Err(e) => {
                    drop(activating);
                    if let Some(error) = self.roll_back_failed_update(plugin, &e, client) {
                        return Err(error);
                    }
                    self.fail_with_kind(plugin, PluginFailureKind::Activation, &e, client);
                    return Err(IdeError::internal(format!("plugin {:?} {e}", plugin.id())));
                }
            };
            plugin.meta.lock().has_run_target_validation = rt.has_run_target_validation();
            let crash = match rt.activate() {
                Ok(_) => None,
                Err(CallError::Trap(e)) => Some(format!("activation {e}")),
                Err(CallError::Guest(e)) => {
                    drop(activating);
                    let e = format!("activation failed: {e}");
                    if let Some(error) = self.roll_back_failed_update(plugin, &e, client) {
                        return Err(error);
                    }
                    self.fail_with_kind(plugin, PluginFailureKind::Activation, &e, client);
                    return Err(IdeError::internal(format!("plugin {:?} {e}", plugin.id())));
                }
            };
            if let Some(e) = crash {
                drop(activating);
                if let Some(error) = self.roll_back_failed_update(plugin, &e, client) {
                    return Err(error);
                }
                self.crashed_with_kind(plugin, PluginFailureKind::Activation, &e, client);
                return Err(IdeError::internal(format!("plugin {:?} {e}", plugin.id())));
            }
            let has_syntax = rt.has_syntax();
            let actor = match Actor::spawn(plugin.id(), rt) {
                Ok(a) => Arc::new(a),
                Err(e) => {
                    drop(activating);
                    let e = e.to_string();
                    if let Some(error) = self.roll_back_failed_update(plugin, &e, client) {
                        return Err(error);
                    }
                    self.fail_with_kind(plugin, PluginFailureKind::Activation, &e, client);
                    return Err(IdeError::internal(format!("plugin {:?}: {e}", plugin.id())));
                }
            };
            self.confirm_install(plugin);
            *plugin.runtime.lock() = Some(actor.clone());
            self.shared.allow_prompts(plugin.id());
            let mut meta = plugin.meta.lock();
            meta.status = PluginStatus::Active;
            meta.has_syntax = has_syntax;
            meta.stats.activations += 1;
            meta.stats.activation_ms = started.elapsed().as_secs_f64() * 1000.0;
            return Ok((actor, true));
        }
        Err(IdeError::unavailable(format!("plugin {:?} stopped while activating; try again", plugin.id())))
    }

    fn record_call(&self, plugin: &LoadedPlugin, elapsed: Duration, ok: bool, healthy: bool) {
        plugin.record_call(elapsed, ok, healthy);
    }

    /// Clears `actor` from the plugin if it ended, reporting its crash once.
    fn reap(&self, plugin: &LoadedPlugin, actor: &Arc<Actor>, client: Option<&str>) {
        if actor.is_alive() {
            return;
        }
        {
            let mut runtime = plugin.runtime.lock();
            if runtime.as_ref().is_some_and(|r| Arc::ptr_eq(r, actor)) {
                *runtime = None;
            }
        }
        let Some(error) = actor.take_crash() else { return };
        self.clear_plugin_navigation(plugin.id());
        self.clear_plugin_endpoints(plugin.id());
        if error.starts_with(CANCELLED) {
            // Cancelled on request: restart on next use, no backoff.
            let mut meta = plugin.meta.lock();
            if meta.status == PluginStatus::Active {
                meta.status = PluginStatus::Inactive;
            }
            drop(meta);
            self.changed();
            return;
        }
        self.crashed_with_kind(plugin, PluginFailureKind::Crash, &error, client);
    }

    fn make_failure(
        &self,
        plugin: &LoadedPlugin,
        kind: PluginFailureKind,
        version: &str,
        error: &str,
        reportable: bool,
        client: Option<&str>,
    ) -> PluginFailure {
        let mut roots = Vec::new();
        if let Some(root) = client.and_then(|c| self.shared.project_of(c)) {
            roots.push(root);
        }
        if let Some(dev_root) = &plugin.dev_root {
            roots.push(dev_root.clone());
        }
        report::build_failure(kind, version, error, reportable, &self.plugins_dir, &roots)
    }

    /// A trap dropped the plugin's instance: restart it on next use after a
    /// backoff, or stop it for the session after too many crashes in a row.
    fn crashed_with_kind(&self, plugin: &LoadedPlugin, kind: PluginFailureKind, error: &str, client: Option<&str>) {
        self.clear_provider_diagnostics(plugin.id());
        let failures = {
            let mut meta = plugin.meta.lock();
            meta.failures += 1;
            meta.stats.crashes += 1;
            meta.failures
        };
        if failures >= self.limits.max_failures.max(1) {
            let error =
                if failures > 1 { format!("{error} (crashed {failures} times in a row)") } else { error.to_owned() };
            return self.fail_with_kind(plugin, kind, &error, client);
        }
        let delay = self.limits.backoff(failures);
        tracing::warn!(plugin = %plugin.id(), "crashed ({failures}), restarting in {delay:?}: {error}");
        let failure = self.make_failure(plugin, kind, &plugin.manifest().version, error, true, client);
        {
            let mut meta = plugin.meta.lock();
            if meta.status == PluginStatus::Active {
                meta.status = PluginStatus::Inactive;
            }
            meta.error = Some(error.to_owned());
            meta.last_failure = Some(failure.clone());
            meta.retry_at = Some(Instant::now() + delay);
        }
        if failures == 1 {
            self.emit(
                client,
                PluginEvent::FailureNotice {
                    plugin_id: plugin.id().to_owned(),
                    plugin_name: plugin.manifest().name.clone(),
                    disabled: false,
                    restored_version: None,
                    failure,
                },
            );
        }
        self.changed();
    }

    /// Ends an idle instance; the plugin activates again on its next event.
    fn reclaim(&self, plugin: &LoadedPlugin, actor: &Arc<Actor>) -> bool {
        let Some(_activating) = plugin.activating.try_lock() else {
            return false;
        };
        {
            let mut runtime = plugin.runtime.lock();
            // A standalone review can still need its guest's revision state without a tree mount.
            // Hold the registry through idle admission so an opening session cannot slip between checks.
            let reviews = self.shared.diff_reviews.lock();
            let tasks = self.shared.tasks.lock();
            if !runtime.as_ref().is_some_and(|r| Arc::ptr_eq(r, actor))
                || reviews.values().any(|session| session.plugin == plugin.id())
                || tasks.values().any(|task| {
                    task.plugin == plugin.id()
                        && !task.cancelled
                        && matches!(task.owner, api::TaskOwner::Detached { .. })
                })
                || !actor.try_stop_idle()
            {
                return false;
            }
            *runtime = None;
        }
        // Its handles go with its instance; an idle reclaim is one.
        self.shared.kill_processes(plugin.id());
        let mut meta = plugin.meta.lock();
        if meta.status == PluginStatus::Active {
            meta.status = PluginStatus::Inactive;
        }
        meta.stats.reclaims += 1;
        tracing::debug!(plugin = %plugin.id(), "reclaimed after {:?} idle", actor.idle_for());
        true
    }

    fn stop(&self, plugin: &LoadedPlugin) {
        self.shared.mcp_visibility.invalidate_plugin(plugin.id());
        self.stop_web_ptys(plugin.id());
        self.clear_plugin_navigation(plugin.id());
        self.clear_plugin_endpoints(plugin.id());
        // A call waiting on the user would keep the join below waiting.
        self.shared.block_prompts(plugin.id());
        let actor = {
            let _activating = plugin.activating.lock();
            self.shared.block_prompts(plugin.id());
            let mut meta = plugin.meta.lock();
            if matches!(meta.status, PluginStatus::Active | PluginStatus::Inactive) {
                meta.status = PluginStatus::Disabled;
            }
            drop(meta);
            plugin.runtime.lock().take()
        };
        if let Some(actor) = actor {
            actor.stop(true);
        }
        self.registry.dispose_plugin(plugin.id());
        self.clear_provider_diagnostics(plugin.id());
        self.shared.clear_plugin(plugin.id(), true);
        self.queues.lock().retain(|(id, _), _| id != plugin.id());
    }

    fn set_failed(&self, plugin: &LoadedPlugin, error: String) {
        self.set_failed_inner(plugin, error, None);
    }

    fn set_failed_with_failure(
        &self,
        plugin: &LoadedPlugin,
        error: String,
        kind: PluginFailureKind,
        reportable: bool,
        client: Option<&str>,
    ) -> PluginFailure {
        let failure = self.make_failure(plugin, kind, &plugin.manifest().version, &error, reportable, client);
        self.set_failed_inner(plugin, error, Some(failure.clone()));
        failure
    }

    fn set_failed_inner(&self, plugin: &LoadedPlugin, error: String, failure: Option<PluginFailure>) {
        self.clear_plugin_navigation(plugin.id());
        self.clear_plugin_endpoints(plugin.id());
        tracing::warn!(plugin = %plugin.id(), "{error}");
        self.registry.dispose_plugin(plugin.id());
        self.clear_provider_diagnostics(plugin.id());
        let mut meta = plugin.meta.lock();
        meta.status = PluginStatus::Failed;
        meta.error = Some(error);
        meta.last_failure = failure;
        drop(meta);
        self.stop_web_ptys(plugin.id());
    }

    fn fail_with_kind(&self, plugin: &LoadedPlugin, kind: PluginFailureKind, error: &str, client: Option<&str>) {
        self.clear_plugin_navigation(plugin.id());
        self.clear_plugin_endpoints(plugin.id());
        tracing::warn!(plugin = %plugin.id(), "disabled after failure: {error}");
        if let Some(actor) = plugin.runtime.lock().take() {
            actor.stop(false);
        }
        self.shared.clear_plugin(plugin.id(), true);
        let failure = self.set_failed_with_failure(plugin, error.to_owned(), kind, true, client);
        self.emit(
            client,
            PluginEvent::FailureNotice {
                plugin_id: plugin.id().to_owned(),
                plugin_name: plugin.manifest().name.clone(),
                disabled: true,
                restored_version: None,
                failure,
            },
        );
        self.changed();
    }

    /// Contributions or statuses changed: tell the UI and re-announce the theme if it changed.
    fn changed(&self) {
        // Held by this thread when called from a grant change, which refreshed them already.
        if let Some(ledger) = self.ledger.try_lock() {
            self.refresh_pins(&ledger);
        }
        self.emit(None, PluginEvent::CommandsChanged);
        self.flush_extension_changes();
        let tab_titles = self.providers.tab_title_revision();
        if self.announced_tab_titles.swap(tab_titles, Ordering::AcqRel) != tab_titles {
            self.emit(None, PluginEvent::TabTitleProvidersChanged);
        }
        let languages = self.languages.revision();
        if self.announced_languages.swap(languages, Ordering::AcqRel) != languages {
            self.emit(None, PluginEvent::LanguagesChanged);
        }
        let skills = self.skills.revision();
        if self.announced_skills.swap(skills, Ordering::AcqRel) != skills
            && let Some(workspace) = self.shared.workspace.read().clone()
            && let Some(host) = workspace.database_host()
        {
            for p in host.projects() {
                p.agents.notify_mcp_servers_changed();
                p.sink.emit(ide_core::IdeEvent::SettingsChanged { key: "agents.skills".into() });
            }
        }
        let active = self.active_theme();
        let mut announced = self.announced_theme.lock();
        if *announced != active {
            *announced = active.clone();
            drop(announced);
            self.emit(None, PluginEvent::ThemeChanged { theme: active });
        }
    }

    fn emit(&self, client: Option<&str>, event: PluginEvent) {
        self.sink.emit(client, event);
    }

    fn save_state(&self) {
        let json = serde_json::to_string_pretty(&*self.state.lock()).unwrap_or_default();
        if let Err(e) = std::fs::write(self.plugins_dir.join(STATE_FILE), json) {
            tracing::warn!("saving plugin state: {e}");
        }
    }

    fn save_ledger(&self, ledger: &Ledger) {
        if let Err(e) = ledger.save() {
            tracing::warn!("saving plugin grants: {e}");
        }
        self.refresh_pins(ledger);
        // Grants of programs that exist only on a remote host change no local pin,
        // but what a remote server may start (`LanguagesChanged` re-syncs it).
        if !self.languages.with_owners().is_empty() {
            self.languages.invalidate();
        }
    }

    /// Recomputes the approved programs of every plugin; plugin languages
    /// pick up a change on their next lookup.
    fn refresh_pins(&self, ledger: &Ledger) {
        let mut pins = HashMap::new();
        let mut project_pins = HashMap::new();
        for plugin in self.plugins.read().values() {
            let subject = plugin.subject();
            if let Some(grant) = ledger.get(&subject) {
                for (root, binaries) in &grant.project_binaries {
                    for (cap, bin) in binaries {
                        if grant.granted.contains(cap) {
                            project_pins.insert(
                                (plugin.id().to_owned(), cap.clone(), root.clone()),
                                ProgramPin { path: bin.path.clone(), hash: bin.hash.clone() },
                            );
                        }
                    }
                }
            }
            let declared =
                plugin.manifest().capabilities.all().cloned().chain(plugin.meta.lock().declared_extra.clone());
            for cap in declared.filter(|c| matches!(c, Capability::Process(_) | Capability::JavaAgent)) {
                if let Some(bin) = ledger.pinned_binary(&subject, &cap) {
                    pins.insert(
                        (plugin.id().to_owned(), cap.to_string()),
                        ProgramPin { path: bin.path, hash: bin.hash },
                    );
                }
            }
        }
        *self.shared.project_pins.write() = project_pins;
        let mut current = self.pins.write();
        if *current != pins {
            *current = pins;
            drop(current);
            self.languages.invalidate();
        }
    }

    fn links(&self) -> Links {
        std::fs::read_to_string(self.plugins_dir.join(LINKS_FILE))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    /// The installed package's recorded hash; development plugins are granted by path.
    fn package_hash_of(&self, plugin: &LoadedPlugin) -> String {
        if plugin.source != PluginSource::Installed {
            return String::new();
        }
        if let Some(digest) = plugin.pkg.digest.as_deref() {
            return digest.to_owned();
        }
        let file = plugin.dir().join(install::HASH_FILE);
        if let Ok(h) = std::fs::read_to_string(&file) {
            return h.trim().to_owned();
        }
        // Installed before hashes were recorded: hash once and remember.
        let files = self.prepare(&plugin.pkg).map(|s| s.files).unwrap_or_default();
        let files: Vec<PathBuf> = files.into_iter().chain(plugin.manifest().wasm.clone()).collect();
        let hash = ledger::package_hash(plugin.dir(), &files).unwrap_or_default();
        let _ = std::fs::write(&file, &hash);
        hash
    }

    /// One-time migration from 0.1, where declaring a permission granted it.
    fn migrate_grants(&self, installed: &[PathBuf]) {
        let mut ledger = self.ledger.lock();
        if !ledger.needs_migration() {
            return;
        }
        let manifests: Vec<Manifest> = installed.iter().filter_map(|d| Manifest::load(d).ok()).collect();
        let requests: Vec<Request<'_>> =
            manifests.iter().map(|m| request_for(&Subject::Installed(m.id.clone()), m, "", &[], &[])).collect();
        ledger.migrate(&requests);
        self.save_ledger(&ledger);
    }

    /// `agent_jar`: the jar of the plugin's `javaAgents` declaration, recorded when
    /// `java.agent` is accepted.
    fn record_consent(&self, request: &Request<'_>, consent: &Consent, agent_jar: Option<BinaryGrant>) {
        let accepted: Vec<Capability> = request.optional.iter().filter(|c| consent.accepts(c)).cloned().collect();
        let choices: BTreeMap<_, _> = {
            let ledger = self.ledger.lock();
            request
                .required
                .iter()
                .chain(&accepted)
                .filter_map(|cap| {
                    ledger.program_choice(&request.subject, cap).map(|p| (cap.to_string(), p.to_path_buf()))
                })
                .collect()
        };
        let binaries: BTreeMap<String, BinaryGrant> = request
            .required
            .iter()
            .chain(&accepted)
            .filter_map(|c| match c {
                Capability::Process(program) => choices
                    .get(&c.to_string())
                    .map_or_else(|| self.resolve_binary(program), |path| ledger::approve_program(path).ok())
                    .map(|b| (c.to_string(), b)),
                Capability::JavaAgent => agent_jar.clone().map(|jar| (c.to_string(), jar)),
                _ => None,
            })
            .collect();
        let mut ledger = self.ledger.lock();
        ledger.confirm(request, &accepted, binaries);
        self.save_ledger(&ledger);
    }

    fn resolve_binary(&self, program: &str) -> Option<BinaryGrant> {
        let path_var = (self.shared.path_var.read())();
        let path = ledger::resolve_program(program, path_var.as_deref())
            .map_err(|e| tracing::info!("process:{program}: {e}"))
            .ok()?;
        ledger::approve_program(&path).ok()
    }

    fn info(&self, p: &LoadedPlugin) -> PluginInfo {
        self.info_for_scope(p, None, None)
    }

    fn info_for_scope(
        &self,
        p: &LoadedPlugin,
        project_key: Option<&str>,
        project_plan: Option<&ide_extension::Plan>,
    ) -> PluginInfo {
        // Before `meta` below: this reads the other plugins' statuses.
        let (depends, dependents, extension_points) = self.relations_for(p, project_key);
        let m = p.manifest();
        let global_enabled = self.is_globally_enabled(&m.id);
        let project_override = if p.source == PluginSource::Dev {
            None
        } else {
            project_key.and_then(|k| self.project_override(&m.id, k))
        };
        let effective_enabled = project_override.unwrap_or(global_enabled);
        // The ledger before a plugin's `meta`, as everywhere (`refresh_pins` holds the
        // ledger and locks each plugin's): the other order deadlocks.
        // `meta` is copied out and released at once: the net settings and the Java
        // agent below lock the ledger again.
        let grant = self.ledger.lock().get(&p.subject()).cloned();
        let (declared_extra, raw_status, raw_error, raw_failure, warnings, stats, publisher) = {
            let meta = p.meta.lock();
            (
                meta.declared_extra.clone(),
                meta.status,
                meta.error.clone(),
                meta.last_failure.clone(),
                meta.warnings.clone(),
                PluginStats { p95_call_ms: meta.p95(), ..meta.stats },
                meta.publisher.clone(),
            )
        };
        let (status, error, last_failure) = if !effective_enabled {
            (PluginStatus::Disabled, None, None)
        } else if let Some(reason) = project_plan.and_then(|plan| plan.blocked.get(&m.id)) {
            (PluginStatus::Blocked, Some(reason.to_string()), None)
        } else if raw_status == PluginStatus::Disabled {
            if p.invalid {
                (PluginStatus::Failed, raw_error, raw_failure)
            } else {
                (if m.wasm.is_some() { PluginStatus::Inactive } else { PluginStatus::Static }, raw_error, raw_failure)
            }
        } else {
            (raw_status, raw_error, raw_failure)
        };
        let capabilities = self.capabilities_of(&p.pkg, &declared_extra, &self.api_links(m, &[]), grant.as_ref());
        // Hosts remembered through `net:ask` are grants of their own: listed
        // separately so the user can revoke them one by one.
        let net_hosts = grant
            .as_ref()
            .filter(|g| g.confirmed && g.has(&Capability::NetAsk) && m.declares(&Capability::NetAsk))
            .map(|g| g.net_hosts.iter().cloned().collect())
            .unwrap_or_default();
        // Setting-derived hosts, listed next to the `net:ask` ones: the
        // approved host, and a pending one the setting now holds.
        let net_settings = if m.capabilities.all().any(|c| matches!(c, Capability::NetSetting { .. })) {
            let api = api::PluginApi { pkg: p.pkg.clone(), shared: self.shared.clone() };
            api.net_setting_hosts(&p.subject())
                .into_iter()
                .filter(|(cap, ..)| grant.as_ref().is_some_and(|g| g.confirmed && g.has(cap)))
                .map(|(cap, approved, pending)| {
                    let Capability::NetSetting { http, key } = cap else { unreachable!() };
                    types::PluginNetSetting { setting: key, http, host: approved, pending }
                })
                .collect()
        } else {
            Vec::new()
        };
        let fs_read_settings = if m.capabilities.all().any(|c| matches!(c, Capability::FsReadSetting(_))) {
            let api = api::PluginApi { pkg: p.pkg.clone(), shared: self.shared.clone() };
            api.fs_read_setting_paths(&p.subject())
                .into_iter()
                .filter(|(cap, ..)| grant.as_ref().is_some_and(|g| g.confirmed && g.has(cap)))
                .map(|(cap, approved, pending)| {
                    let Capability::FsReadSetting(key) = cap else { unreachable!() };
                    types::PluginFsReadSetting { setting: key, path: approved, pending }
                })
                .collect()
        } else {
            Vec::new()
        };
        let ssh_hosts = {
            let has_ssh_cap = grant.as_ref().is_some_and(|g| {
                g.confirmed
                    && ((g.has(&Capability::SshSftp) && m.declares(&Capability::SshSftp))
                        || (g.has(&Capability::SshExec) && m.declares(&Capability::SshExec)))
            });
            let mut granted: std::collections::BTreeMap<String, ide_extension::ledger::SshHostGrant> = if has_ssh_cap {
                grant.as_ref().map(|g| g.ssh_hosts.clone()).unwrap_or_default()
            } else {
                std::collections::BTreeMap::new()
            };
            if has_ssh_cap && let Some(session_hosts) = self.shared.session_ssh_hosts.lock().get(&m.id) {
                for (host_id, target) in session_hosts {
                    granted.insert(host_id.clone(), target.clone());
                }
            }
            let ssh_mgr = self.shared.workspace().and_then(|w| w.database_host()).map(|h| h.ssh.clone());
            granted
                .into_iter()
                .map(|(host_id, target)| match ssh_mgr.as_ref().and_then(|mgr| mgr.config(&host_id).ok()) {
                    Some(cfg) if target.matches(&cfg.host, cfg.port, &cfg.user) => types::PluginSshHostGrant {
                        id: host_id,
                        name: if cfg.name.trim().is_empty() { cfg.label() } else { cfg.name.clone() },
                        label: cfg.label(),
                        missing: false,
                    },
                    _ => {
                        let label = target.label();
                        types::PluginSshHostGrant {
                            id: host_id.clone(),
                            name: if label.is_empty() { host_id } else { label.clone() },
                            label,
                            missing: true,
                        }
                    }
                })
                .collect()
        };
        PluginInfo {
            id: m.id.clone(),
            name: m.name.clone(),
            version: m.version.clone(),
            description: p.docs.description.clone(),
            description_locales: p.docs.description_locales.clone(),
            authors: m.authors.clone(),
            homepage: m.homepage.clone(),
            change_notes: p.docs.change_notes.clone(),
            change_notes_locales: p.docs.change_notes_locales.clone(),
            screenshots: m.screenshots.len(),
            icon: p.icon.clone(),
            java_agent: self.java_agents.for_plugin(&m.id).map(|agent| {
                let pin = self
                    .ledger
                    .lock()
                    .get(&p.subject())
                    .filter(|grant| grant.has(&Capability::JavaAgent))
                    .and_then(|grant| grant.binaries.get(&Capability::JavaAgent.to_string()).cloned());
                let approved = pin.as_ref().is_some_and(|pin| {
                    pin.path == agent.jar && ledger::file_hash(&pin.path).is_ok_and(|hash| hash == pin.hash)
                });
                PluginJavaAgent {
                    file_name: agent
                        .jar
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| agent.jar.display().to_string()),
                    args: agent.args,
                    vm_options: agent.vm_options,
                    jdk: agent.jdk,
                    approved,
                    executor: agent.executor,
                }
            }),
            source: p.source,
            path: p.dir().to_path_buf().into(),
            enabled: effective_enabled,
            global_enabled,
            project_override,
            status,
            error,
            last_failure,
            has_code: m.wasm.is_some(),
            capabilities,
            net_hosts,
            net_settings,
            fs_read_settings,
            ssh_hosts,
            contributions: if status.is_live() { self.registry.contributions(&m.id) } else { Vec::new() },
            activation: m.activation.iter().map(ToString::to_string).collect(),
            warnings,
            stats,
            publisher,
            previous_version: (p.source == PluginSource::Installed)
                .then(|| install::previous_version(&self.plugins_dir.join(&m.id)))
                .flatten(),
            depends,
            dependents,
            extension_points,
        }
    }
}

impl Drop for PluginHost {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// The jar of a package's `javaAgents` declaration with its hash now, for a `java.agent` grant.
fn agent_jar_grant(manifest: &Manifest, dir: &Path) -> Option<BinaryGrant> {
    let path = java_agents::declared_jar(manifest, dir)?;
    let hash = ledger::file_hash(&path).map_err(|e| tracing::info!("java.agent: {}: {e}", path.display())).ok()?;
    Some(BinaryGrant { path, hash, info: None })
}

/// `net:setting:<key>` grants name a `string` or `array` setting of the
/// plugin's own settings schema; `fs.read:setting:<key>` still names a
/// `string`. Checked like the other manifest checks, at install and start
/// (#3809, #13621, #15245).
fn check_setting_grants(pkg: &Package) -> Result<(), String> {
    let derived: Vec<&Capability> = pkg
        .manifest
        .capabilities
        .all()
        .filter(|c| matches!(c, Capability::NetSetting { .. } | Capability::FsReadSetting(_)))
        .collect();
    if derived.is_empty() {
        return Ok(());
    }
    let mut schemas = std::collections::BTreeMap::new();
    for decl in pkg.manifest.declarations(ui_points::SETTINGS) {
        let decl = ui_points::settings(pkg, decl)?;
        let properties: Vec<ui_points::SettingSchema> =
            serde_json::from_value(decl.json.get("properties").cloned().unwrap_or_else(|| serde_json::json!([])))
                .map_err(|e| e.to_string())?;
        for property in properties {
            schemas.insert(property.key.clone(), property);
        }
    }
    for cap in derived {
        match cap {
            Capability::FsReadSetting(key) => {
                if schemas.get(key).is_none_or(|schema| schema.kind != "string") {
                    return Err(format!(
                        "capability `{cap}` needs a `string` setting {key:?} in the plugin's own settings schema"
                    ));
                }
            }
            Capability::NetSetting { key, .. } => {
                let Some(schema) = schemas.get(key) else {
                    return Err(format!(
                        "capability `{cap}` needs a `string` or `array` setting {key:?} in the plugin's own settings schema"
                    ));
                };
                if schema.kind == "array" {
                    pkg.manifest.needs_api(&format!("`{cap}` of an array setting"), ui_points::SETTING_FORMAT_API)?;
                }
                api::net_setting_source(schema).map_err(|e| format!("capability `{cap}` {e}"))?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// Consent / Settings: surface exact contributed JVM flags on the `java.agent` permission.
fn annotate_java_agent_vm_options(capabilities: &mut [CapabilityInfo], manifest: &Manifest) {
    let opts = java_agents::declared_vm_options(manifest);
    if opts.is_empty() {
        return;
    }
    let flags = opts.join(" ");
    for cap in capabilities.iter_mut() {
        if cap.id == "java.agent" {
            cap.description = format!("{}; JVM options: {flags}", cap.description);
        }
    }
}

fn request_for<'a>(
    subject: &Subject,
    m: &'a Manifest,
    hash: &'a str,
    declared: &[Capability],
    links: &[plugin_apis::ApiLink],
) -> Request<'a> {
    let mut required = m.capabilities.required.clone();
    let mut optional = m.capabilities.optional.clone();
    // What declarations need (a language server's `process:`) is optional:
    // refusing it keeps the rest of the plugin working.
    for cap in declared {
        if !m.declares(cap) && !optional.contains(cap) {
            optional.push(cap.clone());
        }
    }
    for link in links {
        if link.optional { &mut optional } else { &mut required }.push(link.capability());
    }
    Request {
        subject: subject.clone(),
        plugin_id: &m.id,
        version: &m.version,
        package_hash: hash,
        required,
        optional,
        apis: plugin_apis::terms(links),
    }
}

fn counts(m: &Manifest) -> Vec<ContributionCount> {
    m.declaration_counts().into_iter().map(|(point, count)| ContributionCount { point, count }).collect()
}

/// How many fired activation events [`PluginHost::activation_event`] remembers (oldest dropped first).
const MAX_FIRED_ACTIVATIONS: usize = 512;

fn activation_matches(declared: &ActivationEvent, fired: &ActivationEvent) -> bool {
    match (declared, fired) {
        (ActivationEvent::Language(a), ActivationEvent::Language(b)) => a == b || a == "*",
        (ActivationEvent::View(a), ActivationEvent::View(b)) => a == b,
        (ActivationEvent::File(glob), ActivationEvent::File(path)) => glob_match(glob, path),
        _ => false,
    }
}

/// `**` matches across `/`, `*` and `?` within one segment.
fn glob_match(glob: &str, path: &str) -> bool {
    fn go(p: &[u8], s: &[u8]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some(b'*') if p.get(1) == Some(&b'*') => {
                let rest = p[2..].strip_prefix(b"/").unwrap_or(&p[2..]);
                if rest.is_empty() {
                    return true;
                }
                (0..=s.len()).any(|i| (i == 0 || s[i - 1] == b'/') && go(rest, &s[i..])) || go(rest, s)
            }
            Some(b'*') => (0..=s.len()).take_while(|&i| i == 0 || s[i - 1] != b'/').any(|i| go(&p[1..], &s[i..])),
            Some(b'?') => s.first().is_some_and(|c| *c != b'/') && go(&p[1..], &s[1..]),
            Some(c) => s.first() == Some(c) && go(&p[1..], &s[1..]),
        }
    }
    go(glob.as_bytes(), path.as_bytes())
}

fn is_hex_color(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|h| matches!(h.len(), 3 | 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Subdirectories of `dir` that contain a `plugin.toml`, sorted.
/// The active version of every installed plugin (`<id>/<version>`, or `<id>`
/// for installs from before versioning).
fn package_dirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| !p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.')))
        .filter_map(|p| install::active_dir(&p))
        .collect();
    dirs.sort();
    dirs
}

/// Stand-in for a package whose manifest failed to parse, so it still shows up (as failed).
fn placeholder_manifest(dir: &Path) -> Manifest {
    let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Manifest {
        id: format!("invalid-{}", name.to_lowercase().replace(|c: char| !c.is_ascii_alphanumeric(), "-")),
        name,
        version: "0.0.0".into(),
        description: String::new(),
        description_file: None,
        authors: Vec::new(),
        homepage: None,
        license: None,
        change_notes: None,
        change_notes_file: None,
        declared_categories: Vec::new(),
        icon: None,
        icon_dark: None,
        screenshots: Vec::new(),
        engine: ide_extension::ENGINE_VERSION.into(),
        legacy: false,
        wasm: None,
        activation: Vec::new(),
        capabilities: Default::default(),
        depends: Vec::new(),
        extension_points: Vec::new(),
        exports: Vec::new(),
        contributes: Default::default(),
    }
}

/// [`PluginHost::syntax_provider`]: plugin languages' `syntax-provider` exports.
struct PluginSyntax(std::sync::Weak<PluginHost>);

type SyntaxFn<R> = fn(&mut Runtime, &str, &str, Duration) -> Result<R, CallError>;

/// A syntax call with its own copies of the arguments, to run on the plugin's thread.
fn owned<R: 'static>(
    lang: &LanguageId,
    text: &str,
    f: SyntaxFn<R>,
) -> impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Send + 'static {
    let (lang, text) = (lang.as_str().to_owned(), text.to_owned());
    move |rt, timeout| f(rt, &lang, &text, timeout)
}

impl ide_language::ExternalSyntax for PluginSyntax {
    fn highlights(&self, lang: &LanguageId, text: &str) -> Option<Vec<ide_language::ExternalToken>> {
        let tokens =
            self.0.upgrade()?.syntax_call("syntax.highlights", lang, owned(lang, text, Runtime::syntax_highlights))?;
        Some(
            tokens
                .into_iter()
                .map(|t| ide_language::ExternalToken { start: t.start, end: t.end, kind: t.kind })
                .collect(),
        )
    }

    fn outline(&self, lang: &LanguageId, text: &str) -> Option<Vec<ide_language::ExternalSymbol>> {
        let symbols =
            self.0.upgrade()?.syntax_call("syntax.outline", lang, owned(lang, text, Runtime::syntax_outline))?;
        Some(
            symbols
                .into_iter()
                .map(|s| ide_language::ExternalSymbol {
                    name: s.name,
                    detail: s.detail,
                    kind: s.kind,
                    start: s.start,
                    end: s.end,
                    name_start: s.name_start,
                    name_end: s.name_end,
                    parent: s.parent,
                })
                .collect(),
        )
    }

    fn folding(&self, lang: &LanguageId, text: &str) -> Option<Vec<ide_language::ExternalFold>> {
        let folds =
            self.0.upgrade()?.syntax_call("syntax.folding", lang, owned(lang, text, Runtime::syntax_folding))?;
        Some(
            folds
                .into_iter()
                .map(|f| ide_language::ExternalFold { start_line: f.start_line, end_line: f.end_line, kind: f.kind })
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize, Debug)]
    struct Budget {
        answer_ms: Option<u32>,
        interrupt_ms: u32,
    }

    #[derive(Deserialize)]
    struct TaskBudget {
        initial: Budget,
        repeated: Budget,
        begun: Budget,
        before_report: Budget,
        reported: Budget,
    }

    fn timers_host(root: &Path) -> PluginHost {
        let host = PluginHost::new(root.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/timers");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        host
    }

    #[tokio::test]
    async fn search_call_budget_caps_task_renewals() {
        let tmp = tempfile::tempdir().unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(tmp.path()));
        let plugins = Arc::new(timers_host(tmp.path()));
        plugins.ensure_active(&plugins.get("timers").unwrap(), None).unwrap();
        let page = search::plugin_search(
            &host,
            &plugins,
            "main",
            "timers".into(),
            "budget".into(),
            "query".into(),
            1,
            ide_core::RequestId(1),
        )
        .await
        .unwrap();
        let task: TaskBudget = serde_json::from_str(page.items[0].description.as_deref().unwrap()).unwrap();
        let mut remaining = 2000;
        for snapshot in [task.initial, task.repeated, task.begun, task.before_report, task.reported] {
            assert_eq!(snapshot.answer_ms, Some(snapshot.interrupt_ms));
            assert!((1..=remaining).contains(&snapshot.interrupt_ms), "{snapshot:?}");
            remaining = snapshot.interrupt_ms;
        }
    }

    #[test]
    fn call_budget_counts_queue_time_and_renews_only_the_running_task() {
        let tmp = tempfile::tempdir().unwrap();
        let host = timers_host(tmp.path());
        let (actor, _) = host.ensure_active(&host.get("timers").unwrap(), None).unwrap();
        let marker = |rt: &mut Runtime| {
            let doc = ide_plugin::ProviderDocument {
                path: "budget.txt".into(),
                language: "plaintext".into(),
                version: 1,
                text: String::new(),
            };
            let markers = rt.provide_line_markers(&doc, Duration::from_millis(500))?;
            Ok(serde_json::from_str::<Budget>(&markers[0].tooltip).unwrap())
        };
        // Leave room for scheduling here. The exact 50 ms boundary is tested with a fixed clock.
        let cancel = ide_core::CancellationToken::new();
        let edit = actor
            .call_edit_cancellable("line-markers", &cancel, Duration::ZERO, Duration::from_secs(1), marker)
            .unwrap();
        assert!(edit.answer_ms.unwrap() <= 1000 && (1..=500).contains(&edit.interrupt_ms));

        // Queue the marker before the command starts work, so its wait includes the entire task.
        let (release, wait) = std::sync::mpsc::channel();
        let command = actor
            .submit(None, move |rt| {
                wait.recv().unwrap();
                let started = Instant::now();
                let result = rt.run_command("budget", None, Invocation::default())?.unwrap();
                Ok((serde_json::from_str::<TaskBudget>(&result).unwrap(), started.elapsed()))
            })
            .unwrap();
        let soft = Duration::from_secs(3);
        let pending = actor.submit(Some(soft), marker).unwrap();
        release.send(()).unwrap();
        let (task, elapsed) = command.wait().unwrap();
        let queued = pending.wait().unwrap();
        assert!(u128::from(queued.answer_ms.unwrap()) <= soft.saturating_sub(elapsed).as_millis());
        assert!((1..=500).contains(&queued.interrupt_ms));

        assert_eq!(task.initial.answer_ms, None);
        assert!((1..=5000).contains(&task.initial.interrupt_ms));
        assert!(task.repeated.interrupt_ms <= task.initial.interrupt_ms);
        assert!((5001..=60000).contains(&task.begun.interrupt_ms));
        assert!(task.before_report.interrupt_ms < task.begun.interrupt_ms);
        assert!(task.reported.interrupt_ms > task.before_report.interrupt_ms);
        assert!(task.reported.interrupt_ms <= 60000);
        assert_eq!(task.reported.answer_ms, None);
    }

    #[test]
    fn review_mount_survives_idle_sweeps_and_changes_generation_on_restart() {
        use ide_plugin::review::{ReviewReply, ReviewRequest};
        let tmp = tempfile::tempdir().unwrap();
        let host =
            PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/change-review");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let plugin = host.get("change-review").unwrap();
        let generation = || {
            host.list(None).ui.into_iter().find(|c| c.plugin_id == "change-review" && c.key == "changes").unwrap().decl
                ["reviewGeneration"]
                .clone()
        };
        let before = generation();
        let (actor, _) = host.ensure_active(&plugin, None).unwrap();
        let open = actor
            .submit(None, |rt| {
                rt.review(
                    "changes",
                    "",
                    ReviewRequest::Open,
                    Invocation { client: Some("main".into()), ..Default::default() },
                )
            })
            .unwrap();
        // Open can be queued, running, or already finished at the time of the sweep.
        assert!(!host.reclaim(&plugin, &actor));
        assert!(matches!(open.wait().unwrap(), ReviewReply::Mounted(_)));
        assert!(!host.reclaim(&plugin, &actor));
        assert_eq!(generation(), before);
        let crash = actor.call(None, |_| Err::<(), _>(CallError::Trap(format!("{CANCELLED} interrupted"))));
        assert!(matches!(crash, Err(ActorError::Call(CallError::Trap(_)))));
        host.reap(&plugin, &actor, None);
        let (fresh, _) = host.ensure_active(&plugin, None).unwrap();
        let after = generation();
        assert_ne!(after, before);
        assert_eq!(generation(), after);
        assert!(host.reclaim(&plugin, &fresh));
        assert!(matches!(fresh.submit(None, |_| Ok(())), Err(ActorError::Stopped)));
    }

    #[test]
    fn host_panics_stop_actor_and_reply_on_every_call_path() {
        let tmp = tempfile::tempdir().unwrap();
        let host =
            PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/diagnostics");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let plugin = host.get("test.diagnostics").unwrap();
        for mode in 0..5 {
            let (actor, _) = host.ensure_active(&plugin, None).unwrap();
            let cancel = ide_core::CancellationToken::new();
            let next_actor = actor.clone();
            let (queued_tx, queued_rx) = std::sync::mpsc::channel();
            let panic = move |_: &mut Runtime| -> Result<(), CallError> {
                let pending = next_actor.submit(None, |_| Ok("must not run")).unwrap();
                queued_tx.send(pending).unwrap();
                panic!("host call panic")
            };
            let result = match mode {
                0 => actor.call(None, panic),
                1 => actor.call_cancellable(&cancel, Duration::ZERO, panic),
                2 => actor.call_edit_cancellable("test", &cancel, Duration::ZERO, Duration::from_secs(5), panic),
                _ => {
                    let (tx, rx) = std::sync::mpsc::channel();
                    if mode == 3 {
                        actor.post(panic, move |result| {
                            let _ = tx.send(result);
                        });
                    } else {
                        actor.post(
                            |_| Ok(()),
                            move |result| {
                                let _ = tx.send(result);
                                panic!("completion callback panic");
                            },
                        );
                    }
                    rx.recv_timeout(Duration::from_secs(5)).expect("actor must reply")
                }
            };
            if mode < 4 {
                let queued = queued_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                assert!(matches!(queued.wait(), Err(ActorError::Stopped)), "poisoned runtime must not run queued work");
            }
            actor.stop(true);
            if mode < 4 {
                assert!(
                    matches!(result, Err(ActorError::Call(CallError::Trap(ref message))) if message.contains("host call panic")),
                    "{result:?}"
                );
            }
            assert!(!actor.is_alive());
            assert!(!actor.is_busy());
            assert!(matches!(actor.call(None, |_| Ok(())), Err(ActorError::Stopped)));
            let crash = actor.take_crash().expect("supervisor must see the panic");
            assert!(crash.contains(if mode == 4 { "completion callback panic" } else { "host call panic" }));
            assert!(actor.take_crash().is_none());
            cancel.cancel();
            // Re-enable to reset the supervisor before testing the next call path.
            host.set_enabled("test.diagnostics", false).unwrap();
            host.set_enabled("test.diagnostics", true).unwrap();
        }
    }

    struct TestWorkspace(PathBuf);
    impl PluginWorkspace for TestWorkspace {
        fn projects(&self) -> Vec<PathBuf> {
            vec![self.0.clone()]
        }
        fn buffer_text(&self, _: &Path) -> Option<String> {
            None
        }
        fn document(&self, _: &Path) -> Option<(u64, String)> {
            None
        }
        fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, HostError> {
            Err(HostError::Failed("unused".into()))
        }
        fn trusted(&self, _: &Path) -> bool {
            true
        }
        fn project_of(&self, _: &str) -> Option<PathBuf> {
            Some(self.0.clone())
        }
        fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
            Ok(())
        }
    }

    fn input_host(root: &Path) -> PluginHost {
        let host = PluginHost::new(root.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
        host.set_workspace(Some(Arc::new(TestWorkspace(root.to_owned()))));
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/api14");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        host
    }

    fn input_mode(mode: &str) -> WorkbenchEvent {
        WorkbenchEvent::InputModeChanged(ide_plugin::InputMode {
            path: "/work/sample.txt".into(),
            mode: mode.into(),
            sub: None,
        })
    }

    #[test]
    fn semantic_editor_context_reaches_consumer_without_position_or_text() {
        use ide_plugin::EditorSyntaxContext::{Code, Comment, String as InString, Unknown};
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("sample.rs");
        std::fs::write(&file, "fn main(){}").unwrap();
        let host = input_host(tmp.path());
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/editor-context");
        let id = "test.editor-context";
        let invoke = |cmd| host.run_command(id, cmd, None, Default::default());
        host.install_from_dir(&fixture, &Consent::default()).unwrap();
        assert_eq!(invoke("subscribe").unwrap_err().kind, ide_core::error::ErrorKind::PermissionDenied);
        host.uninstall(id).unwrap();
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let path = ide_core::ipc_path::to_ipc(&file);
        let send = |context, version| {
            let pos = ide_core::Pos::new(0, 2);
            let sample = ide_plugin::EditorSyntaxSnapshot {
                path: path.clone(),
                context,
                language: "rust".into(),
                document_version: version,
                admission: 0,
            };
            host.post_window_events(
                "main",
                vec![WorkbenchEvent::EditorContextChanged(Some(sample))],
                Some(PluginEditor {
                    path: path.clone(),
                    language: "rust".into(),
                    selections: vec![ide_core::Range::new(pos, pos)],
                    visible_lines: None,
                }),
            );
        };
        let wake = host.event_wake();
        invoke("subscribe").unwrap();
        wake.wait(Duration::ZERO);
        send(Code, 3);
        assert!(
            wake.wait(Duration::ZERO),
            "a semantic change wakes its subscriber without waiting for the regular caret timer"
        );
        let timeout = Duration::from_secs(10);
        assert!(host.wait_events(timeout));
        let drain = || invoke("drain").unwrap().unwrap_or_default();
        let expected = |context: &str, version| serde_json::json!({"path":"sample.rs","context":context,"language":"rust","documentVersion":version});
        let read = || serde_json::from_str::<serde_json::Value>(&drain()).unwrap();
        assert_eq!(read(), expected("code", 3));
        send(Code, 4);
        host.flush_events();
        assert!(drain().is_empty(), "a version change within the same context is not an event");
        send(Unknown, 4);
        assert!(host.wait_events(timeout));
        assert_eq!(read(), expected("unknown", 4));

        let plugin = host.get(id).unwrap();
        let block = || {
            let (actor, _) = host.ensure_active(&plugin, Some("main")).unwrap();
            let (entered, waiting) = std::sync::mpsc::channel();
            let (release, released) = std::sync::mpsc::channel();
            actor.post(
                move |_| {
                    entered.send(()).unwrap();
                    released.recv_timeout(timeout).unwrap();
                    Ok(())
                },
                |_| {},
            );
            waiting.recv_timeout(timeout).unwrap();
            release
        };
        let unlock = block();
        for v in 0..200 {
            send(if v % 2 == 0 { Comment } else { InString }, v);
            host.flush_events();
        }
        let pending = plugin.batches.lock().pending;
        let queued = host.queues.lock().get(&(id.to_owned(), Some("main".into()))).map(|q| q.events.len());
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert_eq!((pending, queued), (1, Some(1)));
        assert_eq!(read(), expected("string", 199), "the obsolete sample already waiting on the actor cannot run");
        let unlock = block();
        send(Comment, 200);
        host.flush_events();
        host.post_window_events("main", vec![WorkbenchEvent::EditorContextChanged(None)], None);
        send(Comment, 200); // Same path, class and version, but on the newly focused editor.
        // A legacy file-closed notification from the previous instance can arrive in a later
        // debounced batch after this file has reopened. Only the ordered view barrier invalidates it.
        host.post_window_events("main", vec![WorkbenchEvent::FileClosed(path.clone())], None);
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert_eq!(
            read(),
            expected("comment", 200),
            "a private barrier invalidates the old lifetime, not the reopened one"
        );
        let unlock = block();
        send(Code, 201);
        host.flush_events();
        host.post_window_events("main", vec![WorkbenchEvent::EditorContextChanged(None)], None);
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert!(drain().is_empty(), "a pending sample cannot escape after focus moved to another control");

        let unlock = block();
        send(Comment, 201);
        host.flush_events();
        host.forget_client("main");
        host.reopen_client("main");
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert!(drain().is_empty(), "a reopened window label cannot revive a queued observation");

        let unlock = block();
        send(Comment, 201);
        host.flush_events();
        host.project_closed(tmp.path(), "main");
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert!(drain().is_empty(), "detaching the observing project invalidates an actor-side snapshot");

        // A project override can change between admission and the guest actor. Change the
        // effective state directly here to exercise the delivery gate without restarting the fixture.
        let unlock = block();
        send(Code, 201);
        host.flush_events();
        let key = local_project_key(tmp.path());
        host.state.lock().project_overrides.entry(key.clone()).or_default().insert(id.into(), false);
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        host.state.lock().project_overrides.remove(&key);
        assert!(drain().is_empty(), "an in-flight observation must honor current project enablement");

        let unlock = block();
        send(Comment, 202);
        host.flush_events();
        plugin.meta.lock().granted.retain(|g| *g != ide_extension::Capability::Events);
        unlock.send(()).unwrap();
        assert!(host.wait_events(timeout));
        assert!(drain().is_empty(), "an in-flight observation must honor permission revocation");
    }

    #[test]
    fn input_mode_changed_bounds_actor_jobs_and_resumes_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let host = input_host(tmp.path());
        let plugin = host.get("api14").unwrap();
        let (actor, _) = host.ensure_active(&plugin, Some("main")).unwrap();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let timeout = Duration::from_secs(10);
        actor.post(
            move |_| {
                entered.send(()).unwrap();
                released.recv_timeout(timeout).unwrap();
                Ok(())
            },
            |_| {},
        );
        waiting.recv_timeout(timeout).unwrap();
        let modes = ["normal", "insert", "visual", "normal", "insert"];
        for mode in modes {
            host.post_events(Some("main"), vec![input_mode(mode)]);
            host.flush_events();
        }
        let pending = plugin.batches.lock().pending;
        let wake = host.event_wake();
        wake.wait(Duration::ZERO);
        release.send(()).unwrap();
        actor.call(Some(timeout), |_| Ok(())).unwrap();
        assert_eq!(pending, 1, "a busy actor must not accumulate one job per transition");
        assert!(wake.wait(Duration::ZERO), "completion must wake the pump for queued transitions");
        host.flush_events();
        assert!(host.wait_events(timeout));
        assert_eq!(delivered_modes(&host), modes);
    }

    fn delivered_modes(host: &PluginHost) -> Vec<String> {
        let data = host.run_command("api14", "events", None, Default::default()).unwrap().unwrap();
        let events: Vec<serde_json::Value> = serde_json::from_str(&data).unwrap();
        events
            .iter()
            .filter(|event| event["kind"] == "input-mode-changed")
            .map(|event| serde_json::from_str::<ide_plugin::InputMode>(event["data"].as_str().unwrap()).unwrap().mode)
            .collect()
    }

    #[test]
    fn input_mode_changed_retains_the_final_mode_at_the_queue_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let host = input_host(tmp.path());
        let caret = WorkbenchEvent::CaretMoved(ide_plugin::CaretMoved {
            path: "/work/sample.txt".into(),
            line: 1,
            col: 0,
            settled: true,
        });
        let mut batch = vec![input_mode("insert"), input_mode("normal")];
        batch.extend(std::iter::repeat_n(caret, MAX_QUEUED_EVENTS));
        host.post_events(Some("main"), batch);
        let queues = host.queues.lock();
        let queue = queues.values().next().unwrap();
        assert_eq!(queue.events.len(), MAX_QUEUED_EVENTS);
        assert_eq!(queue.events.first(), Some(&input_mode("normal")));
        drop(queues);
        host.flush_events();
        assert!(host.wait_events(Duration::from_secs(5)));
        assert_eq!(delivered_modes(&host), ["normal"]);
    }

    #[test]
    fn semantic_editor_context_does_not_restart_filesystem_debounce() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let host = input_host(&root);
        let delay = Duration::from_secs(1);
        let path = ide_core::ipc_path::to_ipc(&root.join("sample.rs"));
        std::fs::write(&path, "").unwrap();
        let mut subs = host.shared.subscriptions.lock();
        subs.set("api14", EventKind::EditorContextChanged);
        subs.set_paths(
            "api14",
            "files-changed",
            event_paths::PathFilter::with_debounce("files-changed", vec!["**/*".into()], Some(delay)).unwrap(),
        );
        drop(subs);
        let files = WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            created: vec![path.clone()],
            ..Default::default()
        });
        host.post_events(Some("main"), vec![files.clone()]);
        let key = ("api14".to_owned(), Some("main".to_owned()));
        let posted = Instant::now() - delay / 4;
        host.queues.lock().get_mut(&key).unwrap().last_event = posted;
        for n in 0..20 {
            let context = if n % 2 == 0 {
                ide_plugin::EditorSyntaxContext::Code
            } else {
                ide_plugin::EditorSyntaxContext::Comment
            };
            host.post_window_events(
                "main",
                vec![WorkbenchEvent::EditorContextChanged(Some(ide_plugin::EditorSyntaxSnapshot {
                    path: path.clone(),
                    context,
                    language: "rust".into(),
                    document_version: 1,
                    admission: 0,
                }))],
                Some(PluginEditor {
                    path: path.clone(),
                    language: "rust".into(),
                    selections: vec![],
                    visible_lines: None,
                }),
            );
        }
        assert_eq!(host.queues.lock()[&key].last_event, posted);
        host.flush_events_at(posted + delay / 2);
        assert_eq!(host.queues.lock()[&key].events, [files]);
        host.flush_events_at(posted + delay);
        assert!(host.queues.lock().is_empty());
        assert!(host.wait_events(Duration::from_secs(5)));
    }

    #[test]
    fn input_mode_changed_does_not_restart_filesystem_debounce() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let host = input_host(&root);
        let delay = Duration::from_secs(1);
        let filter = event_paths::PathFilter::with_debounce("files-changed", vec!["**/*".into()], Some(delay)).unwrap();
        host.shared.subscriptions.lock().set_paths("api14", "files-changed", filter);
        let files = WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            created: vec![ide_core::ipc_path::to_ipc(&root.join("sample.txt"))],
            ..Default::default()
        });
        host.post_events(Some("main"), vec![files.clone()]);
        let key = ("api14".to_owned(), Some("main".to_owned()));
        let posted = Instant::now() - delay / 4;
        host.queues.lock().get_mut(&key).unwrap().last_event = posted;
        host.post_events(Some("main"), vec![input_mode("insert")]);
        host.flush_events_at(posted + delay / 2);
        assert_eq!(host.instances(), 1);
        assert_eq!(host.queues.lock()[&key].events, [files]);
        host.flush_events_at(posted + delay);
        assert!(host.queues.lock().is_empty(), "the original file deadline must still apply");
        assert!(host.wait_events(Duration::from_secs(5)));
    }

    #[test]
    fn semantic_editor_context_never_cancels_another_windows_handler() {
        for kinds in [
            BTreeSet::from([EventKind::EditorContextChanged]),
            BTreeSet::from([EventKind::FileSaved, EventKind::EditorContextChanged]),
        ] {
            assert!(!PluginHost::should_soft_cancel(Some(&kinds), &kinds));
        }
    }

    #[test]
    fn input_mode_changed_is_exempt_from_soft_cancellation() {
        let mode = BTreeSet::from([EventKind::InputModeChanged]);
        let mixed = BTreeSet::from([EventKind::FileSaved, EventKind::InputModeChanged]);
        let caret = BTreeSet::from([EventKind::CaretMoved]);
        assert!(!PluginHost::should_soft_cancel(Some(&mode), &mode));
        assert!(!PluginHost::should_soft_cancel(Some(&mixed), &mixed));
        assert!(PluginHost::should_soft_cancel(Some(&caret), &caret));
        assert!(!PluginHost::should_soft_cancel(Some(&caret), &mode));
    }

    #[test]
    fn globs() {
        assert!(glob_match("**/*Mapper.xml", "src/main/UserMapper.xml"));
        assert!(glob_match("**/*Mapper.xml", "UserMapper.xml"));
        assert!(!glob_match("*.xml", "a/b.xml"));
        assert!(glob_match("pom.xml", "pom.xml"));
        assert!(glob_match("src/**", "src/a/b"));
        assert!(glob_match("a?c", "abc") && !glob_match("a?c", "a/c"));
    }

    #[test]
    fn event_dispatch_does_not_deadlock_with_concurrent_activation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("config")).unwrap();
        let yaml = root.join("config/app.yaml");
        std::fs::write(&yaml, "a: 1\n").unwrap();

        let host = Arc::new(
            PluginHost::new(root.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap(),
        );
        host.set_workspace(Some(Arc::new(TestWorkspace(root.clone()))));
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/path-events");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();

        let plugin = host.get("test.path-events").unwrap();
        let (actor, _) = host.ensure_active(&plugin, Some("main")).unwrap();
        assert!(host.reclaim(&plugin, &actor));

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let runner_host = host.clone();
        std::thread::spawn(move || {
            let file = ide_core::ipc_path::to_ipc(&yaml);
            for _ in 0..20 {
                runner_host.post_window_events("main", vec![WorkbenchEvent::FileOpened(file.clone())], None);
                let barrier = std::sync::Barrier::new(3);
                std::thread::scope(|s| {
                    s.spawn(|| {
                        barrier.wait();
                        let (actor, _) = runner_host.ensure_active(&plugin, Some("main")).unwrap();
                        let _ = actor;
                    });
                    s.spawn(|| {
                        barrier.wait();
                        for _ in 0..50 {
                            runner_host.flush_events();
                            std::thread::yield_now();
                        }
                    });
                    s.spawn(|| {
                        barrier.wait();
                        for _ in 0..20 {
                            runner_host.post_window_events(
                                "main",
                                vec![WorkbenchEvent::FileOpened(file.clone())],
                                None,
                            );
                            std::thread::yield_now();
                        }
                    });
                });
                assert!(runner_host.wait_events(Duration::from_secs(5)));
                let actor = plugin.runtime.lock().clone();
                if let Some(actor) = actor {
                    let _ = runner_host.reclaim(&plugin, &actor);
                }
            }
            let _ = done_tx.send(());
        });

        done_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("concurrent ensure_active, flush_events, and post_window_events deadlocked");
    }

    #[derive(Clone, Default)]
    struct LogCapture(Arc<parking_lot::Mutex<Vec<u8>>>);

    impl std::io::Write for LogCapture {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCapture {
        type Writer = LogCapture;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    fn misbehave_runtime(root: &Path, limits: Limits, granted: Vec<Capability>) -> (PluginHost, Runtime) {
        let host = PluginHost::new(root.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/misbehave");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let plugin = host.get("misbehave").unwrap();
        let wasm = plugin.manifest().wasm.as_deref().unwrap();
        let api: Arc<dyn HostApi> = Arc::new(api::PluginApi { pkg: plugin.pkg.clone(), shared: host.shared.clone() });
        let component = host.engine.compile_cached(&plugin.dir().join(wasm), &host.component_cache()).unwrap();
        let mut rt = Runtime::instantiate(
            &host.engine,
            &component,
            RuntimeSetup {
                plugin_id: plugin.id().to_owned(),
                version: plugin.manifest().version.clone(),
                granted,
                subject: plugin.subject(),
                host: api,
                limits,
                soft_budget_log: SoftBudgetLogThrottle::default(),
            },
        )
        .unwrap();
        rt.activate().unwrap();
        (host, rt)
    }

    #[test]
    fn wall_clock_timeout_records_wasm_cpu_and_stalled_host_call_diagnostics() {
        // 1. Pure Wasm CPU spin: timeout diagnostics show 0 host calls and consumed fuel.
        let tmp_cpu = tempfile::tempdir().unwrap();
        let (_host_cpu, mut rt_cpu) = misbehave_runtime(
            tmp_cpu.path(),
            Limits { fuel: u64::MAX, timeout: Duration::from_millis(80), ..Limits::default() },
            Vec::new(),
        );
        let cpu_buf = LogCapture::default();
        let cpu_sub = tracing_subscriber::fmt().with_ansi(false).with_writer(cpu_buf.clone()).finish();
        let cpu_err =
            tracing::subscriber::with_default(cpu_sub, || rt_cpu.run_command("spin", None, Invocation::default()))
                .unwrap_err();
        assert!(format!("{cpu_err:?}").contains("timed out after 80ms"), "{cpu_err:?}");
        let cpu_diag = rt_cpu.last_timeout().expect("CPU spin timeout must record diagnostics");
        assert_eq!(cpu_diag.call, "command");
        assert_eq!(cpu_diag.timeout, Duration::from_millis(80));
        assert!(cpu_diag.elapsed >= Duration::from_millis(80));
        assert_eq!(cpu_diag.host_calls, 0);
        assert_eq!(cpu_diag.slowest_host, None);
        assert!(cpu_diag.fuel_consumed > 0);
        let cpu_logs = String::from_utf8_lossy(&cpu_buf.0.lock()).into_owned();
        assert!(cpu_logs.contains("plugin call timed out"), "{cpu_logs}");
        assert!(cpu_logs.contains("call=\"command\""), "{cpu_logs}");
        assert!(cpu_logs.contains("slowest_host=\"none\""), "{cpu_logs}");

        // 2. Host-blocked timeout (`process.wait` in `misbehave`'s `patient` command): diagnostics
        //    pinpoint `process.wait` as the slowest host call with non-trivial host time.
        let tmp_io = tempfile::tempdir().unwrap();
        let (_host_io, mut rt_io) = misbehave_runtime(
            tmp_io.path(),
            Limits {
                fuel: u64::MAX,
                timeout: Duration::from_millis(80),
                background: Duration::from_millis(160),
                ..Limits::default()
            },
            vec![Capability::Process("git".into())],
        );
        let io_buf = LogCapture::default();
        let io_sub = tracing_subscriber::fmt().with_ansi(false).with_writer(io_buf.clone()).finish();
        let io_err = tracing::subscriber::with_default(io_sub, || {
            rt_io.run_command("patient", Some("quiet:0"), Invocation::default())
        })
        .unwrap_err();
        assert!(format!("{io_err:?}").contains("timed out after 160ms"), "{io_err:?}");
        let io_diag = rt_io.last_timeout().expect("host-blocked timeout must record diagnostics");
        assert_eq!(io_diag.call, "command");
        assert_eq!(io_diag.timeout, Duration::from_millis(160));
        assert!(io_diag.host_calls >= 2, "expected process.start + process.wait: {io_diag:?}");
        assert!(io_diag.host_total >= Duration::from_millis(80), "{io_diag:?}");
        let (slowest_op, slowest_dur) = io_diag.slowest_host.expect("slowest host call recorded");
        assert_eq!(slowest_op, "process.wait", "{io_diag:?}");
        assert!(slowest_dur >= Duration::from_millis(50), "{io_diag:?}");
        let io_logs = String::from_utf8_lossy(&io_buf.0.lock()).into_owned();
        assert!(io_logs.contains("plugin call timed out"), "{io_logs}");
        assert!(io_logs.contains("slowest_host=\"process.wait\""), "{io_logs}");
    }

    #[test]
    fn soft_budget_discard_logs_plugin_provider_and_elapsed_time() {
        use ide_core::{CancellationToken, Pos, Range};
        use ide_plugin::{ProviderDocument, SyntaxNodeSnapshot};

        let tmp = tempfile::tempdir().unwrap();
        let pkg = tmp.path().join("misbehave-pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        let wasm_src =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/misbehave/dist/plugin.wasm");
        std::fs::copy(wasm_src, pkg.join("dist/plugin.wasm")).unwrap();
        std::fs::write(
            pkg.join("plugin.toml"),
            "id = \"misbehave\"\nname = \"Misbehave\"\nversion = \"0.0.2\"\nengines.openidea = \"^1.20\"\n\
             wasm = \"dist/plugin.wasm\"\n[capabilities]\nrequired = [\"editor.read\", \"project.read\"]\n\
             [[contributes.commands]]\nid = \"echo\"\ntitle = \"echo\"\n\
             [[contributes.providers]]\nkinds = [\"completion\", \"code-actions\", \"syntax-decorations\"]\nlanguages = [\"*\"]\n",
        )
        .unwrap();

        let limits = Limits {
            edit_soft: Duration::from_millis(30),
            edit_hard: Duration::from_secs(5),
            fuel: u64::MAX,
            ..Limits::default()
        };
        let host = PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap();
        host.install_from_dir(&pkg, &Consent::all()).unwrap();
        let (actor, _) = host.ensure_active(&host.get("misbehave").unwrap(), None).unwrap();
        // The activation is still in the queue; a call behind it would be skipped, not run too long.
        actor.call(None, |_| Ok(())).unwrap();

        let doc = |text: &str| ProviderDocument {
            path: tmp.path().join("a.yaml"),
            language: "yaml".into(),
            version: 1,
            text: text.into(),
        };

        let buf = LogCapture::default();
        let sub = tracing_subscriber::fmt().with_ansi(false).with_writer(buf.clone()).finish();
        tracing::subscriber::with_default(sub, || {
            // 1. Submitted edit-path provider (`Pending::wait`): answer computed past soft budget is logged once,
            //    and a repeat within the cooldown window still bumps `slow_calls` without repeating the log line.
            assert!(host.provide_completion(&doc("sleep:90"), Pos::new(0, 0), None).is_empty());
            actor.call(None, |_| Ok(())).unwrap();
            assert_eq!(host.provide_completion(&doc("fast"), Pos::new(0, 0), None).len(), 1);
            assert_eq!(host.info_of("misbehave").unwrap().stats.slow_calls, 1);

            assert!(host.provide_completion(&doc("sleep:90"), Pos::new(0, 0), None).is_empty());
            actor.call(None, |_| Ok(())).unwrap();
            assert_eq!(host.info_of("misbehave").unwrap().stats.slow_calls, 2);

            let logs = String::from_utf8_lossy(&buf.0.lock()).into_owned();
            assert!(logs.contains("plugin provider answer discarded after exceeding soft budget"), "{logs}");
            assert!(logs.contains("plugin=misbehave"), "{logs}");
            assert!(logs.contains("call=\"completion\""), "{logs}");
            assert!(logs.contains("budget_ms=30"), "{logs}");
            let elapsed_ms: u64 = logs
                .split_whitespace()
                .find_map(|field| field.strip_prefix("elapsed_ms=")?.parse().ok())
                .expect("elapsed_ms field in log");
            assert!(elapsed_ms >= 80, "expected full guest execution time (>=80ms), got {elapsed_ms}ms in:\n{logs}");
            assert_eq!(logs.matches("plugin provider answer discarded").count(), 1, "{logs}");

            // 2. Cancellable edit-path provider (`call_edit_cancellable`): cancelled calls stay quiet, another
            //    call kind on the same plugin logs once, and a repeat within the cooldown window is suppressed.
            let full = Range::new(Pos::new(0, 0), Pos::new(0, 4));
            let nodes = vec![SyntaxNodeSnapshot { name: "sleep:90".into(), range: full, parent: None }];
            let cancelled = CancellationToken::new();
            let cancel_trigger = cancelled.clone();
            let canceller = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(10));
                cancel_trigger.cancel();
            });
            assert!(host.provide_syntax_decorations(&doc("abcd"), &[full], &nodes, &cancelled).is_empty());
            canceller.join().unwrap();
            assert_eq!(host.info_of("misbehave").unwrap().stats.slow_calls, 2);
            assert!(!String::from_utf8_lossy(&buf.0.lock()).contains("syntax-decorations"));

            let cancel = CancellationToken::new();
            assert!(host.provide_syntax_decorations(&doc("abcd"), &[full], &nodes, &cancel).is_empty());
            assert!(host.provide_syntax_decorations(&doc("abcd"), &[full], &nodes, &cancel).is_empty());
            assert_eq!(host.info_of("misbehave").unwrap().stats.slow_calls, 4);

            let logs = String::from_utf8_lossy(&buf.0.lock()).into_owned();
            assert!(logs.contains("call=\"syntax-decorations\""), "{logs}");
            assert_eq!(logs.matches("plugin provider answer discarded").count(), 2, "{logs}");

            // 3. Queued behind a running command past soft budget: skipped job logs its call kind once.
            let (entered_tx, entered_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let blocker = actor
                .submit(None, move |rt| {
                    let out = rt.run_command("echo", Some("ok"), Invocation::default())?;
                    entered_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(out)
                })
                .unwrap();
            entered_rx.recv().unwrap();
            assert!(host.provide_code_actions(&doc("lazy"), Range::point(Pos::new(0, 0))).is_empty());
            assert!(host.provide_code_actions(&doc("lazy"), Range::point(Pos::new(0, 0))).is_empty());
            assert_eq!(host.info_of("misbehave").unwrap().stats.slow_calls, 6);
            release_tx.send(()).unwrap();
            blocker.wait().unwrap();
            actor.call(None, |_| Ok(())).unwrap();
            assert_eq!(host.provide_code_actions(&doc("lazy"), Range::point(Pos::new(0, 0))).len(), 1);

            let logs = String::from_utf8_lossy(&buf.0.lock()).into_owned();
            assert!(logs.contains("plugin provider call skipped after waiting in queue past soft budget"), "{logs}");
            assert!(logs.contains("call=\"code-actions\""), "{logs}");
            assert!(logs.contains("behind=\"command\""), "{logs}");
            assert_eq!(logs.matches("plugin provider call skipped").count(), 1, "{logs}");
        });
    }
}

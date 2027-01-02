//! UI-facing plugin types and the event stream.

use super::theme::ThemeDef;
use ide_extension::package::PluginIcon;
use ide_extension::{CapabilityInfo, ContributionInfo, UiContribution};
pub use ide_plugin::{
    ActionPerformed, ActionSource, CaretMoved, EventKind, NotificationLevel, PickItem, Prompt, RevealAnchor,
    StatusItem, WorkbenchEvent,
};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Only the window owning a search picker may drive its session.
#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PickerAction {
    Search { request: u32, text: String, cursor: Option<String> },
    Cancel { request: u32 },
    Finish { keys: Option<Vec<String>> },
}

/// Settings can only approve the replacement it displayed, in the scope that owns it.
#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PluginProgram {
    Ready { path: ide_core::IpcPath },
    Unavailable { path: ide_core::IpcPath },
    Changed { path: ide_core::IpcPath, revision: String, change: ide_plugin::ProgramChange },
}

/// A line a view's `process` body printed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginOutputLine {
    pub stderr: bool,
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PluginSource {
    /// Installed under `<app-data>/plugins/<id>/`.
    Installed,
    /// Loaded from `<project>/.openidea/plugins/<dir>/` while that project is open.
    Dev,
    /// A development plugin linked from any folder (`openidea-plugin link`).
    Linked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PluginStatus {
    /// Code instantiated and activated.
    Active,
    /// Has code that has not been needed yet: contributions are live, no Wasm instance.
    Inactive,
    /// No code; contributions only.
    Static,
    Disabled,
    /// Waiting for the user to confirm its permissions (project and new plugins).
    NeedsConsent,
    /// Failed to load, or failed repeatedly and was stopped for this session (see `error`).
    Failed,
    /// A plugin it requires is missing, disabled, the wrong version or cannot run
    /// (`error` says which); it starts when that is resolved.
    Blocked,
}

impl PluginStatus {
    /// Contributions are in effect.
    pub fn is_live(self) -> bool {
        matches!(self, Self::Active | Self::Inactive | Self::Static)
    }
}

/// The Java agent a plugin contributes, for Settings › Plugins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginJavaAgent {
    /// The jar's file name.
    pub file_name: String,
    /// The optional argument passed after `=`.
    pub args: Option<String>,
    /// Extra JVM flags from `vmOptions` (API 1.14).
    pub vm_options: Vec<String>,
    /// When `Some("jetbrains")`, those VM options apply only on JetBrains Runtime.
    pub jdk: Option<String>,
    /// The jar still has the hash recorded when `java.agent` was granted.
    pub approved: bool,
    /// The title of the executor the agent is bound to (API 1.18): "Run with <title>" and
    /// "Debug with <title>" launch with it; other launches leave it out.
    #[serde(default)]
    pub executor: Option<String>,
}

/// A `net:setting:` grant's host for Settings › Plugins: the approved one while the setting holds it, else the pending one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginNetSetting {
    /// The setting key the host comes from (`server` of `net:setting:server`).
    pub setting: String,
    /// Plain HTTP (`net.http:setting:`) instead of HTTPS (and loopback HTTP).
    pub http: bool,
    /// The approved host, while the setting still holds it.
    pub host: Option<String>,
    /// The host the setting holds now when it is not the approved one.
    pub pending: Option<String>,
}

/// A `fs.read:setting:` grant's folder for Settings › Plugins: the approved one while the setting holds it, else the pending one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginFsReadSetting {
    /// The setting key the folder path comes from (`uploadDir` of `fs.read:setting:uploadDir`).
    pub setting: String,
    /// The approved folder path, while the setting still holds it.
    pub path: Option<String>,
    /// The folder path the setting holds now when it is not the approved one.
    pub pending: Option<String>,
}

fn default_true() -> bool {
    true
}

/// What stage a plugin failure happened in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PluginFailureKind {
    /// Manifest parsing, package validation or contribution registration failed.
    Load,
    /// Wasm compilation, instantiation or `activate()` failed.
    Activation,
    /// Runtime Wasm trap (panic, fuel/memory/table limit or timeout).
    Crash,
    /// An updated version failed to start and was rolled back to the previous version.
    UpdateRollback,
}

/// Sanitized, bounded failure diagnostic attached to a plugin or crash notice for
/// the opt-in "Report to Author…" flow.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginFailure {
    pub kind: PluginFailureKind,
    /// Version of the plugin that failed (for `UpdateRollback`, the broken update's version).
    pub version: String,
    /// Single-line sanitized reason for notifications and the pre-filled issue title.
    pub summary: String,
    /// Sanitized and truncated error message plus stderr tail.
    pub detail: String,
    /// Whether this failure represents a plugin error suitable for reporting to its author
    /// (`false` for security revocations or incomplete local uninstalls).
    pub reportable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(default)]
    pub description_locales: BTreeMap<String, String>,
    pub authors: Vec<String>,
    pub homepage: Option<String>,
    pub change_notes: Option<String>,
    #[serde(default)]
    pub change_notes_locales: BTreeMap<String, String>,
    pub icon: Option<PluginIcon>,
    /// How many screenshots its package has.
    #[serde(default)]
    pub screenshots: usize,
    /// The Java agent this plugin declares, and whether it is still approved.
    pub java_agent: Option<PluginJavaAgent>,
    pub source: PluginSource,
    /// Package directory.
    pub path: ide_core::IpcPath,
    /// Effective enablement in the requesting window's project (or globally when no project is open).
    pub enabled: bool,
    /// Global enablement, before any per-project override.
    #[serde(default = "default_true")]
    pub global_enabled: bool,
    /// Explicit per-project override for the requesting window's project (`None` inherits `global_enabled`).
    #[serde(default)]
    pub project_override: Option<bool>,
    pub status: PluginStatus,
    pub error: Option<String>,
    /// Last sanitized failure in this session, for the opt-in "Report to Author…" dialog.
    #[serde(default)]
    pub last_failure: Option<PluginFailure>,
    pub has_code: bool,
    /// Declared capabilities with risk and grant state.
    pub capabilities: Vec<CapabilityInfo>,
    /// HTTPS hosts the user allowed through `net:ask` ("always allow"),
    /// none of them declared by the manifest; each can be revoked.
    pub net_hosts: Vec<String>,
    /// Setting-derived hosts (`net:setting:`), approved in Settings, listed next to the `net:ask` ones.
    pub net_settings: Vec<PluginNetSetting>,
    /// Setting-derived readable folders (`fs.read:setting:`), approved in Settings.
    #[serde(default)]
    pub fs_read_settings: Vec<PluginFsReadSetting>,
    /// Saved SSH hosts the user allowed per host for `ssh.sftp` / `ssh.exec`.
    #[serde(default)]
    pub ssh_hosts: Vec<PluginSshHostGrant>,
    /// What it contributes while live (point + label).
    pub contributions: Vec<ContributionInfo>,
    /// `activation` events of the manifest.
    pub activation: Vec<String>,
    /// Non-fatal problems (unsupported contribution points).
    pub warnings: Vec<String>,
    /// Statistics of this session.
    pub stats: PluginStats,
    /// The marketplace publisher whose signature the package carries (none: unsigned or untrusted).
    pub publisher: Option<String>,
    /// The version an update replaced, to roll back to.
    pub previous_version: Option<String>,
    /// `[[depends]]`, each with how it stands now.
    pub depends: Vec<DependencyInfo>,
    /// Plugins that need this one, directly or through others.
    pub dependents: Vec<DependentInfo>,
    /// `[[extension-points]]` this plugin declares while it is live.
    pub extension_points: Vec<ExtensionPointInfo>,
}

/// A saved SSH configuration allowed per host for this plugin (`ssh.sftp` / `ssh.exec`, API 1.28).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginSshHostGrant {
    pub id: String,
    pub name: String,
    pub label: String,
    /// True if the SSH configuration has since been deleted from Settings.
    pub missing: bool,
}

/// A plugin another one requires.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DependencyInfo {
    pub id: String,
    /// The installed plugin's name, when it is installed.
    pub name: Option<String>,
    /// The requirement as written (`^0.2`).
    pub version: Option<String>,
    pub optional: bool,
    pub state: ide_extension::DependencyState,
}

/// A plugin that needs another one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DependentInfo {
    pub id: String,
    pub name: String,
    /// Switched off by the user: disabling the plugin it needs changes nothing for it.
    pub enabled: bool,
}

/// An extension point a plugin declared.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPointInfo {
    pub id: String,
    pub description: String,
    /// Plugin ids contributing to it now.
    pub contributors: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginStats {
    pub activations: u32,
    /// Last activation (instantiate + `activate`), ms.
    pub activation_ms: f64,
    pub calls: u32,
    pub errors: u32,
    /// Slowest call, ms.
    pub max_call_ms: f64,
    /// 95th percentile of the recent calls, ms.
    pub p95_call_ms: f64,
    /// Edit-path calls whose result came too late and was dropped.
    pub slow_calls: u32,
    /// Traps (panics, budgets, permission violations); each drops the instance.
    pub crashes: u32,
    /// Instances reclaimed after being idle.
    pub reclaims: u32,
}

/// Number of declarations of one extension point.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContributionCount {
    pub point: String,
    pub count: u32,
}

/// A plugin package available for installation from a local catalog
/// directory (the samples shipped with the IDE). Not installed by listing it.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPlugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(default)]
    pub description_locales: BTreeMap<String, String>,
    pub authors: Vec<String>,
    pub homepage: Option<String>,
    pub change_notes: Option<String>,
    #[serde(default)]
    pub change_notes_locales: BTreeMap<String, String>,
    pub icon: Option<PluginIcon>,
    /// Package directory; install with `install_from_dir(path)`.
    pub path: ide_core::IpcPath,
    pub has_code: bool,
    pub capabilities: Vec<CapabilityInfo>,
    pub contributions: Vec<ContributionCount>,
    /// Why the package cannot be installed as is (e.g. its WASM is not built).
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTheme {
    pub plugin_id: String,
    pub theme: ThemeDef,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginsSnapshot {
    pub plugins: Vec<PluginInfo>,
    pub active_theme: Option<ActiveTheme>,
    /// UI contributions of live plugins, projected by the client.
    pub ui: Vec<UiContribution>,
}

/// A newer version of an installed plugin in the marketplace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdate {
    pub id: String,
    pub name: String,
    pub version: String,
}

/// A plugin update downloaded ahead, installed from `dir` (its checked package).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedPluginUpdate {
    pub id: String,
    pub name: String,
    pub version: String,
    pub dir: std::path::PathBuf,
}

/// Backend → UI notifications (Tauri event `ide://plugin`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PluginEvent {
    /// Project target registrations or remembered prompt answers changed.
    RunTargetsChanged,
    /// A window-owned operation; an empty request id queues an asynchronous run.
    #[serde(rename_all = "camelCase")]
    WindowRequest { plugin_id: String, request_id: String, request: WindowRequest },
    /// Reply to a content action in this window.
    #[serde(rename_all = "camelCase")]
    ContentTabReply { plugin_id: String, request_id: String, reply: ide_plugin::ContentTabReply },
    /// Open two texts in this window's diff viewer.
    #[serde(rename_all = "camelCase")]
    OpenDiff {
        plugin_id: String,
        diff: ide_plugin::FileDiff,
        file_name: Option<String>,
        /// The line the viewer scrolls to (`open-file-diff-at`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<ide_plugin::DiffPosition>,
    },
    #[serde(rename_all = "camelCase")]
    OpenReviewDiff {
        plugin_id: String,
        session: String,
        diff: ide_plugin::FileDiff,
        path: String,
        review: ide_plugin::DiffReview,
        /// The line the viewer scrolls to (`open-review-diff-at`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<ide_plugin::DiffPosition>,
    },

    /// Plugins, their status or their contributions changed: re-fetch `plugin_list`.
    CommandsChanged,
    /// Complete replacement of one plugin's project-scoped decorations.
    #[serde(rename_all = "camelCase")]
    DecorationsChanged { plugin_id: String, sets: Vec<DecorationSet> },
    /// Complete replacement of one plugin's console highlight rules (empty: none).
    #[serde(rename_all = "camelCase")]
    ConsoleRulesChanged { plugin_id: String, rules: Vec<ide_plugin::ConsoleRule> },
    /// Open or focus the IDE's native database Query Console in the invoking window (API 1.21).
    #[serde(rename_all = "camelCase")]
    OpenDatabaseConsole { plugin_id: String, source_id: String, sql: Option<String>, schema: Option<String> },
    /// Open the IDE's native table data grid in the invoking window (API 1.21).
    #[serde(rename_all = "camelCase")]
    OpenDatabaseTable { plugin_id: String, source_id: String, catalog: Option<String>, schema: String, table: String },
    /// Open the IDE's native SSH terminal tab in the invoking window (API 1.28).
    #[serde(rename_all = "camelCase")]
    OpenSshTerminal { plugin_id: String, host_id: String, directory: Option<String> },
    /// Open a plugin-started task in the invoking window's Agents window (API 1.21):
    /// created unsent, with `prompt` in its message field for the user to review and send.
    #[serde(rename_all = "camelCase")]
    OpenAgentTask { task_id: String, prompt: String },
    /// Complete replacement of one plugin's clickable console link rules (API 1.21).
    #[serde(rename_all = "camelCase")]
    ConsoleLinksChanged { plugin_id: String, rules: Vec<ide_plugin::ConsoleLinkRule> },
    /// Open a file in the invoking window; `as_text` in the text editor even when a custom editor claims it.
    #[serde(rename_all = "camelCase")]
    EditorOpen { path: ide_core::IpcPath, selection: Option<ide_core::Range>, as_text: bool },
    /// Change selection or scrolling only in this window's already open editor.
    EditorRanges { path: ide_core::IpcPath, ranges: Vec<ide_core::Range>, reveal: bool },
    /// A plugin's merge editor marked `path` resolved (`vcs.mark-resolved`, API 1.26): refresh
    /// and go back to the Conflicts dialog, as after the built-in merge editor's Apply.
    #[serde(rename_all = "camelCase")]
    ConflictResolved { plugin_id: String, path: ide_core::IpcPath },
    /// A bounded output channel snapshot, or withdrawal when the plugin stops.
    #[serde(rename_all = "camelCase")]
    OutputChanged { plugin_id: String, channel: String, text: Option<String> },
    /// Reveal a read-only Output tab in the receiving window.
    #[serde(rename_all = "camelCase")]
    RevealOutput { plugin_id: String, channel: String, text: String },
    /// Execute an action through the receiving window and answer over IPC.
    #[serde(rename_all = "camelCase")]
    ExecuteCommand { request_id: String, id: String, arg: Option<String>, chain: Vec<String> },
    /// Cached document associations were disposed (reload, disable or failure).
    DocumentIndexesChanged,
    /// The plugin's line markers may have changed in one file or throughout the project.
    #[serde(rename_all = "camelCase")]
    LineMarkersChanged {
        plugin_id: String,
        root: ide_core::IpcPath,
        path: Option<ide_core::IpcPath>,
        languages: Vec<String>,
    },
    /// The plugin's inlay hints may have changed in one file or throughout the project (API 1.27).
    #[serde(rename_all = "camelCase")]
    InlayHintsChanged {
        plugin_id: String,
        root: ide_core::IpcPath,
        path: Option<ide_core::IpcPath>,
        languages: Vec<String>,
    },
    /// A tab title provider registered or unregistered.
    TabTitleProvidersChanged,
    /// Invalidate cached tab titles for one file or the project.
    #[serde(rename_all = "camelCase")]
    TabTitlesChanged { plugin_id: String, root: ide_core::IpcPath, path: Option<ide_core::IpcPath> },
    /// The plugin's rendered documentation may have changed in one file or
    /// throughout the project (API 1.25): ask its `rendered-doc` provider again.
    #[serde(rename_all = "camelCase")]
    RenderedDocsChanged {
        plugin_id: String,
        root: ide_core::IpcPath,
        path: Option<ide_core::IpcPath>,
        languages: Vec<String>,
    },
    /// The routes `plugin_id` reports for the project `root` may have changed:
    /// ask `plugin_endpoints` again.
    #[serde(rename_all = "camelCase")]
    EndpointsChanged { plugin_id: String, root: ide_core::IpcPath },
    /// The dynamic run configurations `plugin_id` exports for `root` changed:
    /// reload `run_configs`.
    #[serde(rename_all = "camelCase")]
    RunConfigurationsChanged { plugin_id: String, root: ide_core::IpcPath },
    /// The marketplace offers newer versions of installed plugins (announced
    /// once per set of versions).
    UpdatesAvailable { updates: Vec<PluginUpdate> },
    #[serde(rename_all = "camelCase")]
    Notification {
        plugin_id: String,
        level: NotificationLevel,
        title: String,
        body: String,
        /// Buttons running the plugin's own commands (`ui.notify`).
        actions: Vec<ide_plugin::NotificationAction>,
    },
    /// Host-originated crash / failure / update-rollback notice (distinct from plugin
    /// `Notification` so plugins cannot spoof host crash-reporting actions and the UI
    /// can localize the copy).
    #[serde(rename_all = "camelCase")]
    FailureNotice {
        plugin_id: String,
        plugin_name: String,
        /// True when the plugin was disabled for this session (`PluginStatus::Failed`).
        disabled: bool,
        /// Set for `PluginFailureKind::UpdateRollback` with the restored version.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        restored_version: Option<String>,
        failure: PluginFailure,
    },
    /// A plugin's status bar item was set (`item`) or removed.
    #[serde(rename_all = "camelCase")]
    StatusItemChanged { plugin_id: String, id: String, item: Option<StatusItem> },
    /// An override in the receiving window; removal exposes the global item.
    #[serde(rename_all = "camelCase")]
    WindowStatusItemChanged { plugin_id: String, id: String, item: Option<StatusItem> },
    /// A plugin's context key was set (`value`: JSON text) or removed, in the
    /// emitted window (every window when the client is `None`).
    #[serde(rename_all = "camelCase")]
    ContextChanged { plugin_id: String, key: String, value: Option<String> },
    /// A plugin changed the active HTTP Client environment for a file (or active `.http` editor).
    #[serde(rename_all = "camelCase")]
    HttpEnvironmentChanged { plugin_id: String, path: Option<String>, environment: Option<String> },
    /// A plugin began a task: show it with the background tasks.
    #[serde(rename_all = "camelCase")]
    TaskStarted { plugin_id: String, task_id: String, title: String, cancellable: bool },
    #[serde(rename_all = "camelCase")]
    TaskProgress { plugin_id: String, task_id: String, done: u32, total: Option<u32>, message: Option<String> },
    #[serde(rename_all = "camelCase")]
    TaskEnded { plugin_id: String, task_id: String },
    /// The kinds of workbench events plugins want changed: re-fetch
    /// `plugin_event_kinds` (the UI reports only those).
    SubscriptionsChanged,
    /// A background WebSocket has messages ready for its owning plugin.
    #[serde(rename_all = "camelCase")]
    WebsocketReady { plugin_id: String, connection: u64 },
    #[serde(rename_all = "camelCase")]
    ThemeChanged { theme: Option<ActiveTheme> },
    /// A plugin needs capabilities the user has not granted yet (first use
    /// after migrating from 0.1): show its consent dialog.
    #[serde(rename_all = "camelCase")]
    ConsentRequested { plugin_id: String, capabilities: Vec<CapabilityInfo> },
    /// A view (or the custom editors) of a plugin must be rendered again.
    #[serde(rename_all = "camelCase")]
    ViewChanged { plugin_id: String, view: String },
    #[serde(rename_all = "camelCase")]
    ProjectViewRefresh { plugin_id: String, view_id: String, directory: Option<ide_core::IpcPath> },
    #[serde(rename_all = "camelCase")]
    ProjectViewSelect { plugin_id: String, view_id: String, path: ide_core::IpcPath, focus: bool },
    /// For the script of a view's `html` body.
    #[serde(rename_all = "camelCase")]
    ViewMessage { plugin_id: String, view: String, message: String },
    /// Open a terminal running `program` (already approved and verified).
    #[serde(rename_all = "camelCase")]
    OpenTerminal {
        plugin_id: String,
        title: String,
        program: ide_core::IpcPath,
        args: Vec<String>,
        cwd: ide_core::IpcPath,
    },
    #[serde(rename_all = "camelCase")]
    OpenLocation { plugin_id: String, path: ide_core::IpcPath, line: u32, column: u32 },
    /// Open (or focus) the log tab `key` following `log` (`views.open-log-tab`);
    /// it starts the program with `plugin_log_tab_spawn`.
    #[serde(rename_all = "camelCase")]
    OpenLogTab { plugin_id: String, key: String, title: String, log: ide_plugin::ServiceLog },
    /// Open or focus a plugin web editor tab (`views.open-web-tab`, API 1.23).
    #[serde(rename_all = "camelCase")]
    OpenWebTab {
        plugin_id: String,
        tab: ide_plugin::WebTab,
        /// Sanitized package SVG markup when `tab.icon` names a package `.svg` path.
        #[serde(default)]
        icon_svg: Option<String>,
    },
    /// Update an open plugin web editor tab (`views.update-web-tab`, API 1.23).
    #[serde(rename_all = "camelCase")]
    UpdateWebTab {
        plugin_id: String,
        tab_id: String,
        key: String,
        patch: ide_plugin::WebTabPatch,
        /// Sanitized package SVG markup when `patch.icon` names a package `.svg` path.
        #[serde(default)]
        icon_svg: Option<String>,
    },
    /// Close an open plugin web editor tab (`views.close-web-tab`, API 1.23).
    #[serde(rename_all = "camelCase")]
    CloseWebTab { plugin_id: String, tab_id: String, key: String },
    /// Deliver a message to a specific plugin web editor tab (`views.post-tab-message`, API 1.23).
    #[serde(rename_all = "camelCase")]
    WebTabMessage { plugin_id: String, tab_id: String, key: String, message: String },
    /// Plugin languages, or the servers they may start, changed: re-fetch
    /// `languages` (the host re-detects open documents: [`crate::Host::plugin_languages_changed`]).
    LanguagesChanged,
    /// Copy `text` to the system clipboard.
    #[serde(rename_all = "camelCase")]
    CopyToClipboard { plugin_id: String, text: String },
    /// Open `url` (`http(s)://`) in the system browser.
    #[serde(rename_all = "camelCase")]
    OpenUrl { plugin_id: String, url: String },
    /// A window command/event requests the normal File > Open flow.
    #[serde(rename_all = "camelCase")]
    OpenProject { plugin_id: String, path: String, new_window: bool },
    /// A command waits for the user's answer: show `prompt`, then report it with
    /// `plugin_answer_prompt(prompt_id, …)`.
    #[serde(rename_all = "camelCase")]
    PromptRequested { plugin_id: String, prompt_id: String, prompt: Prompt },
    /// The call that asked gave up (cancelled, or its plugin stopped): close the prompt.
    #[serde(rename_all = "camelCase")]
    PromptClosed { prompt_id: String },
    /// Bring the invoking window to the front (either because another window's command hit a
    /// waiting prompt here, or because an OAuth browser loopback callback arrived for this window).
    #[serde(rename_all = "camelCase")]
    PromptWaiting { plugin_id: String },
    /// Bring the tool window of the plugin's view `view` to the front, or open a plugin dialog
    /// (optionally anchored to an editor range via `views.reveal-at`, API 1.28).
    #[serde(rename_all = "camelCase")]
    RevealView {
        plugin_id: String,
        view: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<RevealAnchor>,
    },
    /// A plugin view's stripe badge was set (`badge`) or cleared in the receiving window (API 1.21).
    #[serde(rename_all = "camelCase")]
    ViewBadgeChanged { plugin_id: String, view: String, badge: Option<String> },
    /// Open Settings at the plugin's own page: its settings node (`page` none), the declared
    /// sub-page `page`, or (`permissions`) Settings › Plugins with its permissions in view.
    #[serde(rename_all = "camelCase")]
    OpenSettings { plugin_id: String, page: Option<String>, permissions: bool },
    /// A command needs the window's Commit view: answer with
    /// `plugin_answer_commit(request_id, …)`. Closed like a prompt (`PromptClosed`).
    #[serde(rename_all = "camelCase")]
    CommitRequested { plugin_id: String, request_id: String, request: CommitRequest },
    /// A command the user ran reads the clipboard (`ui.read-clipboard`): answer with
    /// `plugin_answer_clipboard(request_id, …)`. Closed like a prompt (`PromptClosed`).
    #[serde(rename_all = "camelCase")]
    ClipboardRequested { plugin_id: String, request_id: String },
}

impl PluginEvent {
    /// The originating plugin for runtime events that should only reach windows where that
    /// plugin is enabled. Returns `None` for host-wide or unscoped lifecycle events.
    pub fn plugin_id(&self) -> Option<&str> {
        match self {
            Self::WindowRequest { plugin_id, .. }
            | Self::ContentTabReply { plugin_id, .. }
            | Self::OpenDiff { plugin_id, .. }
            | Self::OpenReviewDiff { plugin_id, .. }
            | Self::LineMarkersChanged { plugin_id, .. }
            | Self::InlayHintsChanged { plugin_id, .. }
            | Self::TabTitlesChanged { plugin_id, .. }
            | Self::RenderedDocsChanged { plugin_id, .. }
            | Self::DecorationsChanged { plugin_id, .. }
            | Self::ConsoleRulesChanged { plugin_id, .. }
            | Self::OpenDatabaseConsole { plugin_id, .. }
            | Self::OpenDatabaseTable { plugin_id, .. }
            | Self::OpenSshTerminal { plugin_id, .. }
            | Self::ConsoleLinksChanged { plugin_id, .. }
            | Self::OutputChanged { plugin_id, .. }
            | Self::RevealOutput { plugin_id, .. }
            | Self::EndpointsChanged { plugin_id, .. }
            | Self::RunConfigurationsChanged { plugin_id, .. }
            | Self::Notification { plugin_id, .. }
            | Self::FailureNotice { plugin_id, .. }
            | Self::StatusItemChanged { plugin_id, .. }
            | Self::WindowStatusItemChanged { plugin_id, .. }
            | Self::ContextChanged { plugin_id, .. }
            | Self::HttpEnvironmentChanged { plugin_id, .. }
            | Self::TaskStarted { plugin_id, .. }
            | Self::TaskProgress { plugin_id, .. }
            | Self::TaskEnded { plugin_id, .. }
            | Self::WebsocketReady { plugin_id, .. }
            | Self::ConsentRequested { plugin_id, .. }
            | Self::ViewChanged { plugin_id, .. }
            | Self::ProjectViewRefresh { plugin_id, .. }
            | Self::ProjectViewSelect { plugin_id, .. }
            | Self::ViewMessage { plugin_id, .. }
            | Self::OpenTerminal { plugin_id, .. }
            | Self::OpenLocation { plugin_id, .. }
            | Self::OpenLogTab { plugin_id, .. }
            | Self::OpenWebTab { plugin_id, .. }
            | Self::UpdateWebTab { plugin_id, .. }
            | Self::CloseWebTab { plugin_id, .. }
            | Self::WebTabMessage { plugin_id, .. }
            | Self::CopyToClipboard { plugin_id, .. }
            | Self::OpenUrl { plugin_id, .. }
            | Self::OpenProject { plugin_id, .. }
            | Self::PromptRequested { plugin_id, .. }
            | Self::PromptWaiting { plugin_id, .. }
            | Self::RevealView { plugin_id, .. }
            | Self::ViewBadgeChanged { plugin_id, .. }
            | Self::OpenSettings { plugin_id, .. }
            | Self::CommitRequested { plugin_id, .. }
            | Self::ConflictResolved { plugin_id, .. }
            | Self::ClipboardRequested { plugin_id, .. } => Some(plugin_id),
            Self::RunTargetsChanged
            | Self::CommandsChanged
            | Self::TabTitleProvidersChanged
            | Self::OpenAgentTask { .. }
            | Self::EditorOpen { .. }
            | Self::EditorRanges { .. }
            | Self::ExecuteCommand { .. }
            | Self::DocumentIndexesChanged
            | Self::UpdatesAvailable { .. }
            | Self::SubscriptionsChanged
            | Self::ThemeChanged { .. }
            | Self::LanguagesChanged
            | Self::PromptClosed { .. } => None,
        }
    }
}

/// What a plugin asks of a window's Commit view.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CommitRequest {
    /// What Commit would commit now ([`CommitAnswer::Selection`]); unsaved
    /// editors of the included files are saved first.
    Selection,
    /// Replace the message if the draft is still at `revision`.
    SetMessage { revision: u64, message: String },
}

/// A window's answer to a [`CommitRequest`].
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CommitAnswer {
    /// The window's project has no repository.
    NoRepository,
    Selection {
        selection: CommitSelection,
    },
    /// The message was replaced.
    Done,
    /// The draft is no longer at the revision.
    Stale,
}

/// What a window's Commit view would commit: per repository, the options
/// `vcs_commit` would get.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitSelection {
    /// Changes whenever the message, the included changes or Amend do.
    pub revision: u64,
    pub message: String,
    pub amend: bool,
    pub repositories: Vec<CommitSelectionRepo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitSelectionRepo {
    pub root: ide_core::IpcPath,
    pub options: ide_vcs::CommitOptions,
}

/// Delivers events to the UI. `client` is the window that invoked the plugin
/// (`None` = broadcast, e.g. during activation).
pub trait PluginEventSink: Send + Sync {
    fn emit(&self, client: Option<&str>, event: PluginEvent);
}

impl<F: Fn(Option<&str>, PluginEvent) + Send + Sync> PluginEventSink for F {
    fn emit(&self, client: Option<&str>, event: PluginEvent) {
        self(client, event)
    }
}

/// The focused editor when a plugin command is invoked.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginEditor {
    pub path: String,
    pub language: String,
    pub selections: Vec<ide_core::Range>,
    /// First and last document line on screen (0-based, inclusive); absent from older clients.
    #[serde(default)]
    pub visible_lines: Option<(u32, u32)>,
}

impl PluginEditor {
    pub fn context(self) -> ide_plugin::EditorContext {
        ide_plugin::EditorContext {
            path: self.path.into(),
            language: self.language,
            selections: self.selections,
            visible_lines: self.visible_lines,
        }
    }
}

/// A text file of a package the UI generated, at its `/`-separated path in the package.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PackageFile {
    pub path: String,
    pub text: String,
}

/// A plugin's status bar item.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatusItem {
    /// Whether this item overrides the global item in the requesting window.
    pub window: bool,
    pub plugin_id: String,
    pub id: String,
    pub item: StatusItem,
}

/// An active stripe badge of a plugin view in the requesting window (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginViewBadge {
    pub plugin_id: String,
    pub view: String,
    pub badge: String,
}

/// A plugin's context key for `when` clauses (`value` is JSON text).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginContextKey {
    pub plugin_id: String,
    pub key: String,
    pub value: String,
}

/// A gutter marker from a plugin's `line-markers` provider.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LineMarkerInfo {
    pub plugin_id: String,
    /// 0-based.
    pub line: u32,
    /// `navigate` (default), `implemented`, `implementing`, `run`.
    pub icon: Option<String>,
    pub tooltip: String,
    /// Opened on click.
    pub target: Option<ide_core::Location>,
}

/// The answer of the `line-markers` providers for a document.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LineMarkers {
    pub markers: Vec<LineMarkerInfo>,
    /// Plugins whose call ran past the edit-path budget and was dropped: they gave no answer,
    /// so the editor keeps the markers it shows from them.
    pub late: Vec<String>,
}

/// A plugin's before-commit check to run (`[[contributes.commitChecks]]`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginCommitCheckRef {
    pub plugin_id: String,
    pub check: String,
}

/// What a plugin's before-commit check found.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginCommitCheckResult {
    pub plugin_id: String,
    pub check: String,
    /// The check's declared title.
    pub title: String,
    pub problems: Vec<ide_plugin::CommitProblem>,
    /// The check could not run (the plugin failed, timed out or lacks `vcs.read`).
    pub error: Option<String>,
}

/// A window's answer to `ClipboardRequested`: its machine's clipboard.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClipboardAnswer {
    /// `None` for a kind the clipboard doesn't hold; `png` is base64.
    Content { text: Option<String>, png: Option<String> },
    /// The user refused (a remote window asks first).
    Refused,
    /// The window could not read the clipboard.
    Failed { message: String },
}

/// The invoking window's response to a command request.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum CommandAnswer {
    Value(Option<String>),
    NotFound,
    Failed(String),
}

/// A plugin-owned editor or project-tree decoration set for one file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DecorationSet {
    pub root: ide_core::IpcPath,
    pub path: ide_core::IpcPath,
    pub set_id: String,
    pub tree: bool,
    pub items: Vec<ide_plugin::Decoration>,
    pub file: Option<ide_plugin::FileDecoration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<PublishedNotice>,
}

/// The token identifies one publication, even when a plugin repeats identical text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct PublishedNotice {
    pub token: String,
    pub source: String,
    pub content: ide_plugin::EditorNotice,
}

/// A request that the invoking window acknowledges through plugin_answer_command.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WindowRequest {
    /// Connect and introspect using the normal Database action in this window.
    DatabaseConnect { id: String },
    /// Open and acknowledge validation by the shared content editor.
    ContentTab { tab: ide_plugin::ContentTab },
    /// Open the native comparison of two commits in this window's Compare tool window.
    RevisionComparison { comparison: ide_plugin::RevisionComparison, project: String },
    #[serde(rename_all = "camelCase")]
    Run { operation: String, config: Box<ide_run::RunConfig>, debug: bool },
    #[serde(rename_all = "camelCase")]
    Terminal {
        operation: String,
        key: String,
        title: String,
        program: ide_core::IpcPath,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        cwd: ide_core::IpcPath,
    },
    /// Stop an active run/debug session belonging to this plugin (API 1.21).
    StopRun { id: String },
    /// Create or update a saved run configuration for one of this plugin's own types (API 1.21).
    UpsertRunConfiguration { draft: ide_plugin::RunConfigDraft },
    /// Open Run/Debug Configurations dialog, optionally selecting `config_id` (API 1.21).
    #[serde(rename_all = "camelCase")]
    OpenEditConfigurations { config_id: Option<String> },
    /// Trigger native Maven reload in the invoking window (API 1.23).
    MavenReload,
    /// Run, debug, or save a Maven goal configuration in the invoking window (API 1.23).
    #[serde(rename_all = "camelCase")]
    MavenRun { pom: String, goals: Vec<String>, debug: bool, name: Option<String>, save_configuration: bool },
}

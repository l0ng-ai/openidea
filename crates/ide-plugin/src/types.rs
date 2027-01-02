//! Types shared by the runtime and the host.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NotificationLevel {
    Info,
    Warning,
    Error,
}

/// Whether the IDE window is light or dark, as `ui.appearance()` reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Appearance {
    #[default]
    Light,
    Dark,
}

/// The focused editor of the window a command came from.
#[derive(Clone, Debug, Default)]
pub struct EditorContext {
    pub path: PathBuf,
    pub language: String,
    /// Selections when the command was invoked (cursors are empty ranges).
    pub selections: Vec<ide_core::Range>,
    /// First and last document line on screen when the command was invoked.
    pub visible_lines: Option<(u32, u32)>,
}

/// Where a command or event batch comes from: the window and its project.
#[derive(Clone, Debug, Default)]
pub struct Invocation {
    /// Plugin instances waiting on this command chain; never re-enter one.
    pub command_chain: Vec<String>,
    pub client: Option<String>,
    pub workspace_root: Option<PathBuf>,
    /// Settings actions can read the global layer while retaining their project context.
    pub global_settings: bool,
    pub editor: Option<EditorContext>,
    /// Files and folders the command was run on.
    pub selected_paths: Vec<PathBuf>,
    /// Git menu selection captured by the invoking workbench.
    pub git_action: Option<GitActionContext>,
    /// A destructive MCP tool call the user confirmed (or lets run without confirmation).
    pub confirmed_tool_call: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GitActionBranch {
    pub name: String,
    pub full_ref: String,
    pub remote: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GitActionCommit {
    pub repository: String,
    pub hash: String,
    pub subject: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct GitActionContext {
    pub repositories: Vec<String>,
    pub branch: Option<GitActionBranch>,
    #[serde(default)]
    pub commits: Vec<GitActionCommit>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RevisionComparison {
    pub repository: String,
    pub left: String,
    pub right: String,
    pub left_label: Option<String>,
    pub right_label: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ProjectViewNodeKind {
    File,
    Directory,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct ProjectViewNativeNode {
    pub id: String,
    pub path: String,
    pub label: String,
    pub kind: ProjectViewNodeKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ProjectViewProjectionNode {
    ExistingNode {
        id: String,
        parent: Option<String>,
    },
    VirtualFolder {
        id: String,
        parent: Option<String>,
        label: String,
        icon: Option<String>,
    },
    /// A folder whose children take its place.
    InlineFolder {
        path: String,
    },
}

/// A failed host call, as the plugin sees it (WIT `types.error`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum HostError {
    /// Not granted; names the capability.
    Denied(String),
    /// The document or file changed since the version an edit was made for.
    Stale,
    NotFound(String),
    Invalid(String),
    Cancelled,
    Failed(String),
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Denied(c) => write!(f, "permission denied: {c} is not granted"),
            Self::Stale => f.write_str("the document changed"),
            Self::NotFound(m) => write!(f, "not found: {m}"),
            Self::Invalid(m) => write!(f, "invalid: {m}"),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Failed(m) => f.write_str(m),
        }
    }
}

/// A plugin's status bar item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StatusItem {
    pub text: String,
    pub tooltip: Option<String>,
    /// One of the plugin's commands, run on click.
    pub command: Option<String>,
    /// Opened on click instead of running `command` when not empty (API 1.14).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub menu: Vec<StatusMenuEntry>,
}

/// An entry of a plugin status bar item's menu (API 1.14, `ui.set-status-item-menu`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StatusMenuEntry {
    /// Runs one of the plugin's commands with `argument`.
    #[serde(rename_all = "camelCase")]
    Action {
        label: String,
        description: Option<String>,
        command: String,
        argument: Option<String>,
    },
    Separator,
    Header {
        label: String,
    },
}

/// A plugin's highlight rule for Run and Debug console output (API 1.12, `ui.set-console-rules`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleRule {
    pub pattern: String,
    pub ignore_case: bool,
    /// A console palette colour (`red`, `bright-blue`); `None` keeps the text's own.
    pub foreground: Option<String>,
    pub background: Option<String>,
    /// `bold`, `italic`, `underline`, `strikethrough`, `dim`.
    pub styles: Vec<String>,
    /// The whole line, or only the matched text.
    pub whole_line: bool,
    pub enabled: bool,
}

/// A clickable link rule for Run and Debug console output (API 1.21, `ui.set-console-links`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleLinkRule {
    pub pattern: String,
    pub ignore_case: bool,
    pub command: String,
    pub argument: Option<String>,
    pub tooltip: Option<String>,
    pub foreground: Option<String>,
    pub styles: Vec<String>,
    pub enabled: bool,
}

/// Maximum number of distinct items retained by one picker.
pub const MAX_PICK_ITEMS: usize = 5000;

/// An entry of a plugin's `pick`, `pick-many` or `pick-at`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PickItem {
    pub key: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub struct PickerPage {
    pub items: Vec<PickItem>,
    pub next: Option<String>,
}

/// Interactive lookups run on the plugin's existing actor. Only the user
/// wait is excluded from the call budget, not the lookup itself.
pub trait PickerSession: Send + Sync {
    fn next(&mut self, reply: Option<Result<PickerPage, String>>) -> Result<PickerStep, HostError>;
}

pub enum PickerStep {
    Search { text: String, cursor: Option<String>, cancel: ide_core::CancellationToken },
    Finished(Option<Vec<String>>),
}

/// Where `ui.pick-at` shows its list: 0-based `line` of `path` in the call's window.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PickAnchor {
    pub path: String,
    pub line: u32,
}

/// Where `views.reveal-at` anchors a popup dialog: `range` in `path` in the call's window (API 1.28).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RevealAnchor {
    pub path: String,
    pub range: ide_core::Range,
}

/// A group of file extensions in a plugin's native chooser.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct PluginFileFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

/// A host-inspected replacement. Times are milliseconds since the Unix epoch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProgramChange {
    pub capability: String,
    pub path: String,
    pub project: bool,
    pub approved_ms: Option<u64>,
    pub previous_size: Option<u64>,
    pub previous_modified_ms: Option<u64>,
    pub size: u64,
    pub modified_ms: Option<u64>,
}

/// What a plugin asks the user (`ui.pick`, `ui.pick-many`, `ui.input`,
/// `ui.input-multiline`, `ui.confirm`, `ui.message`, `ui.read-key`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Prompt {
    #[serde(rename_all = "camelCase")]
    QuickPick {
        title: String,
        items: Vec<PickItem>,
        multiple: bool,
        anchor: Option<PickAnchor>,
    },
    #[serde(rename_all = "camelCase")]
    SearchPick {
        title: String,
        items: Vec<PickItem>,
        multiple: bool,
    },
    #[serde(rename_all = "camelCase")]
    Input {
        prompt: String,
        value: Option<String>,
        multiline: bool,
    },
    #[serde(rename_all = "camelCase")]
    Confirm {
        title: String,
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    Message {
        level: NotificationLevel,
        title: String,
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    PickDirectory {
        title: String,
        initial: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PickFile {
        title: String,
        save: bool,
        name: Option<String>,
        filters: Vec<PluginFileFilter>,
    },
    /// A host-resolved executable for a previously granted process capability.
    ProgramPermission {
        path: String,
    },
    ProgramChanged {
        change: ProgramChange,
    },
    /// The host's own question under `net:ask` (never plugin-initiated): the
    /// plugin reached an HTTPS host its manifest does not list.
    #[serde(rename_all = "camelCase")]
    NetPermission {
        host: String,
        session_only: bool,
    },
    /// The host's own per-host question for `ssh.sftp` / `ssh.exec` (never
    /// plugin-initiated): the plugin asked to use a saved SSH configuration
    /// that the user has not yet allowed for this plugin (API 1.28).
    #[serde(rename_all = "camelCase")]
    SshPermission {
        host_id: String,
        name: String,
        label: String,
        allow_sftp: bool,
        allow_exec: bool,
        session_only: bool,
    },
    ReadKey,
}

/// Kinds of workbench events a plugin can subscribe to (`on-event:<kind>`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum EventKind {
    DocumentChanged,
    WebsocketReady,
    FileClosed,
    SettingsChanged,
    InputModeChanged,
    /// The OS keyboard layout or IME open state changed (API 1.25):
    /// JSON `{language, hkl, imeOpen}` (`Event::Other`, requires `events.input`).
    InputMethodChanged,
    RunStarted,
    RunOutput,
    RunExited,
    TerminalExited,
    ContentTabAction,
    DiffReviewAction,
    ExtensionsChanged,
    FileOpened,
    FileSaved,
    FilesChanged,
    EditorFocused,
    CaretMoved,
    /// The focused editor entered a different syntax context or language (requires `events`).
    EditorContextChanged,
    ActionPerformed,
    VcsChanged,
    /// Problems of the window's files changed (a language server or a report).
    ProblemsChanged,
    /// Problems of specific files changed (API 1.26): JSON `{paths, full}`.
    /// `paths` are bounded, deduplicated workspace paths; `full` asks for a full
    /// `problems` refresh when the change cannot be described by paths.
    ProblemsChangedPaths,
    /// A window of the IDE took the focus (API 1.26).
    WindowFocused,
    /// A project was closed (or its window closed): the project root path.
    ProjectClosed,
    /// Paths outside the project watched with `events.watch-paths` changed (API 1.18).
    WatchedFilesChanged,
    /// Project tree folders newly expanded, or already expanded when a plugin subscribes (API 1.21):
    /// a JSON array of absolute paths (`Event::Other`).
    ProjectTreeExpanded,
    /// A Maven or Gradle build sync finished (API 1.23): JSON `{tool, ok}` (`Event::Other`).
    BuildSynced,
    /// A Java debug session redefined classes through HotSwap (API 1.23):
    /// JSON `{session, config, classes, error}` (`Event::Other`).
    JavaClassesRedefined,
    /// An agent provider's cached usage limits changed or were cleared (API 1.24):
    /// JSON `{provider}` (`Event::Other`, requires `agents.limits`).
    AgentLimitsChanged,
    /// The native HTTP Client active environment changed in a window:
    /// JSON `{path, environment}` (`Event::Other`, requires `events`).
    HttpEnvironmentChanged,
    Scheduled,
    /// A timer the plugin set with `events.schedule` fired (API 1.21); delivered without subscribing.
    Timer,
}

impl EventKind {
    pub const ALL: [Self; 33] = [
        Self::DocumentChanged,
        Self::WebsocketReady,
        Self::FileClosed,
        Self::SettingsChanged,
        Self::InputModeChanged,
        Self::InputMethodChanged,
        Self::RunStarted,
        Self::RunOutput,
        Self::RunExited,
        Self::TerminalExited,
        Self::ContentTabAction,
        Self::DiffReviewAction,
        Self::ExtensionsChanged,
        Self::FileOpened,
        Self::FileSaved,
        Self::FilesChanged,
        Self::EditorFocused,
        Self::CaretMoved,
        Self::EditorContextChanged,
        Self::ActionPerformed,
        Self::VcsChanged,
        Self::ProblemsChanged,
        Self::ProblemsChangedPaths,
        Self::WindowFocused,
        Self::ProjectClosed,
        Self::WatchedFilesChanged,
        Self::ProjectTreeExpanded,
        Self::BuildSynced,
        Self::JavaClassesRedefined,
        Self::AgentLimitsChanged,
        Self::HttpEnvironmentChanged,
        Self::Scheduled,
        Self::Timer,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::DocumentChanged => "document-changed",
            Self::WebsocketReady => "websocket-ready",
            Self::FileClosed => "file-closed",
            Self::SettingsChanged => "settings-changed",
            Self::InputModeChanged => "input-mode-changed",
            Self::InputMethodChanged => "input-method-changed",
            Self::RunStarted => "run-started",
            Self::RunOutput => "run-output",
            Self::RunExited => "run-exited",
            Self::TerminalExited => "terminal-exited",
            Self::ContentTabAction => "content-tab-action",
            Self::DiffReviewAction => "diff-review-action",
            Self::ExtensionsChanged => "extensions-changed",
            Self::FileOpened => "file-opened",
            Self::FileSaved => "file-saved",
            Self::FilesChanged => "files-changed",
            Self::EditorFocused => "editor-focused",
            Self::CaretMoved => "caret-moved",
            Self::EditorContextChanged => "editor-context-changed",
            Self::ActionPerformed => "action-performed",
            Self::VcsChanged => "vcs-changed",
            Self::ProblemsChanged => "problems-changed",
            Self::ProblemsChangedPaths => "problems-changed-paths",
            Self::WindowFocused => "window-focused",
            Self::ProjectClosed => "project-closed",
            Self::WatchedFilesChanged => "watched-files-changed",
            Self::ProjectTreeExpanded => "project-tree-expanded",
            Self::BuildSynced => "build-synced",
            Self::JavaClassesRedefined => "java-classes-redefined",
            Self::AgentLimitsChanged => "agent-limits-changed",
            Self::HttpEnvironmentChanged => "http-environment-changed",
            Self::Scheduled => "scheduled",
            Self::Timer => "timer",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.name() == s)
    }

    /// The capability a subscription needs (`None`: `scheduled`, which the
    /// manifest declares).
    pub fn capability(self) -> Option<ide_extension::Capability> {
        match self {
            Self::ActionPerformed | Self::InputModeChanged | Self::InputMethodChanged => {
                Some(ide_extension::Capability::InputEvents)
            }
            Self::RunOutput => Some(ide_extension::Capability::RunOutput),
            Self::AgentLimitsChanged => Some(ide_extension::Capability::AgentsLimits),
            Self::Scheduled
            | Self::Timer
            | Self::RunStarted
            | Self::RunExited
            | Self::TerminalExited
            | Self::ContentTabAction
            | Self::DiffReviewAction
            | Self::ExtensionsChanged => None,
            _ => Some(ide_extension::Capability::Events),
        }
    }
}

/// How the user started an action.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ActionSource {
    Keyboard,
    Menu,
    Toolbar,
    ContextMenu,
    Search,
    Other,
}

impl ActionSource {
    /// As plugins see it.
    pub fn name(self) -> &'static str {
        match self {
            Self::Keyboard => "keyboard",
            Self::Menu => "menu",
            Self::Toolbar => "toolbar",
            Self::ContextMenu => "context-menu",
            Self::Search => "search",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActionPerformed {
    pub action: String,
    pub title: String,
    pub source: ActionSource,
    pub shortcut: Option<String>,
}

/// Debounced worktree changes. Paths use the same absolute form as `file-saved`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct FilesChanged {
    /// Canonical absolute root of the project where changes occurred (API 1.18).
    #[serde(default)]
    pub project: Option<String>,
    /// Project state generation at the time this batch was emitted (API 1.18).
    #[serde(default)]
    pub generation: Option<u64>,
    pub created: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
}

/// One Java debug session's HotSwap reload (API 1.23): which session (its debug session id and
/// run configuration, as the Debug tool window shows them), the fully qualified names of the
/// classes it redefined, and the failure message when the reload failed (or the "JVM contains
/// obsolete methods" note). A plugin's agent refreshes its framework registrations in that JVM
/// without redefining the classes again, which would drop their breakpoints.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JavaClassesRedefined {
    pub session: String,
    pub config: Option<String>,
    pub classes: Vec<String>,
    pub error: Option<String>,
}

/// The focused editor's input mode and optional visual sub-mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct InputMode {
    pub path: String,
    pub mode: String,
    pub sub: Option<String>,
}

/// The caret moved in the focused editor. Positions are 0-based; `col` counts
/// UTF-16 code units, as everywhere in the plugin API.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CaretMoved {
    pub path: String,
    pub line: u32,
    pub col: u32,
    /// The caret came to rest at this position; plugins may load what a hover needs.
    #[serde(default)]
    pub settled: bool,
}

/// Coarse syntax class at the focused editor’s primary insertion point.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum EditorSyntaxContext {
    Code,
    Comment,
    String,
    /// No reliable syntax information for the insertion point yet.
    Unknown,
}

/// A semantic transition, not a keystroke or document delta.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EditorSyntaxSnapshot {
    /// Absolute in desktop IPC; canonical project-relative path at the guest boundary.
    pub path: String,
    pub context: EditorSyntaxContext,
    pub language: String,
    /// Revision of the visible editor model, meaningful only within this document lifetime.
    pub document_version: u64,
    /// Host admission identity. Never accepted from IPC or serialized to the guest.
    #[serde(skip)]
    #[specta(skip)]
    pub admission: u64,
}

/// One UTF-16 replacement in a locally edited editor document.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DocumentTextChange {
    pub from: u32,
    pub to: u32,
    pub insert: String,
}

/// Local changes accepted by the editor's shared document model.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentChanged {
    pub path: String,
    /// The open project `path` is relative to, set when the event is handed to a plugin
    /// (the editor posts the absolute path and `null`).
    pub project: Option<String>,
    pub base_version: u64,
    pub version: u64,
    pub changes: Vec<DocumentTextChange>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebsocketReady {
    pub plugin_id: String,
    pub connection: u64,
}

/// A host-owned background WebSocket request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSocketRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub subprotocol: String,
}

/// Frames received from a host-owned WebSocket and its transport state.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebSocketBatch {
    pub messages: Vec<Vec<u8>>,
    pub closed: bool,
}

/// A completion item paired with its optional opaque `resolve` token (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginCompletionItemRef {
    pub item: CompletionItem,
    pub data: Option<String>,
}

/// Completion list returned by `completion-resolve-provider` (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginResolvableCompletionList {
    pub items: Vec<PluginCompletionItemRef>,
    pub incomplete: bool,
}

/// One usage-limit window reported by an agent (API 1.24).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageLimit {
    pub window: String,
    pub used_percent: f64,
    pub resets_ms: Option<f64>,
}

/// Payload delivered to `agent-limits-changed` event subscribers (API 1.24).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimitsChangedEvent {
    pub provider: String,
}

/// Payload delivered to `http-environment-changed` event subscribers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpEnvironmentChangedEvent {
    pub path: String,
    pub environment: Option<String>,
}

/// A fresh, read-only observation of the invoking window's system input source (API 1.26).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputMethodSnapshot {
    /// Opaque, platform-specific identifier; never interpret this as a language code.
    pub source_id: String,
    /// A language tag, when supplied by the operating system.
    pub language: Option<String>,
    /// OS-reported IME open/closed state. Unknown on platforms without a corresponding flag.
    pub ime_open: Option<bool>,
}

/// OS input-method state delivered to `input-method-changed` subscribers (API 1.25).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InputMethodChangedEvent {
    /// `CN` while a Chinese layout's IME is open, `EN` otherwise.
    pub language: String,
    /// Active keyboard layout, as 8 hex digits of its Win32 HKL value.
    pub hkl: String,
    /// Whether the IME is open.
    pub ime_open: bool,
}

/// Stdout/stderr output chunk delivered to `run-output` event subscribers (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunOutputEvent {
    pub run_id: String,
    pub config_id: Option<String>,
    pub stream: String,
    pub text: String,
}

/// Paths whose problems changed, delivered to `problems-changed-paths`
/// subscribers (API 1.26).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProblemsChangedPathsEvent {
    /// Deduplicated workspace paths whose problems changed.
    #[serde(default)]
    pub paths: Vec<String>,
    /// The host could not name the changed files (for example a local
    /// diagnostics update or a burst above the path bound): re-read all
    /// problems with `problems(None)`.
    #[serde(default)]
    pub full: bool,
}

/// A workbench event delivered to plugins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum WorkbenchEvent {
    DocumentChanged(DocumentChanged),
    WebsocketReady(WebsocketReady),
    RunStarted(crate::RunStarted),
    RunOutput(RunOutputEvent),
    RunExited(crate::RunExited),
    TerminalExited(crate::TerminalExited),
    ContentTabAction(crate::ContentTabAction),
    DiffReviewAction(crate::DiffReviewEvent),
    FileClosed(String),
    SettingsChanged(Vec<String>),
    /// Ids of extension points the receiving plugin declares whose contributions changed.
    ExtensionsChanged(Vec<String>),
    InputModeChanged(InputMode),
    /// The OS keyboard layout or IME open state changed (API 1.25).
    InputMethodChanged(InputMethodChangedEvent),
    FileOpened(String),
    FileSaved(String),
    FilesChanged(FilesChanged),
    EditorFocused(Option<String>),
    CaretMoved(CaretMoved),
    /// None invalidates the current view; it is internal and is never sent to guests.
    EditorContextChanged(Option<EditorSyntaxSnapshot>),
    ActionPerformed(ActionPerformed),
    VcsChanged(String),
    /// Problems of the window's files changed; plugins re-read `problems`.
    ProblemsChanged,
    /// Problems of specific files changed (API 1.26); plugins re-read those
    /// paths with `problems(Some(path))` or everything on `full`.
    ProblemsChangedPaths(ProblemsChangedPathsEvent),
    /// The window reporting it took the focus (API 1.26).
    WindowFocused,
    /// A project closed (API 1.18); payload is the canonical absolute root path.
    ProjectClosed(String),
    /// Changes to paths outside the project watched with `events.watch-paths` (API 1.18);
    /// `project` is the project the watch belongs to, `generation` is unset.
    WatchedFilesChanged(FilesChanged),
    /// Project tree folders newly expanded, or already expanded when a plugin subscribes (API 1.21).
    ProjectTreeExpanded(Vec<String>),
    /// A Maven or Gradle build sync finished (API 1.23).
    BuildSynced {
        tool: String,
        ok: bool,
    },
    /// A Java debug session redefined classes through HotSwap (API 1.23).
    JavaClassesRedefined(JavaClassesRedefined),
    /// An agent provider's cached usage limits changed or were cleared (API 1.24).
    AgentLimitsChanged(AgentLimitsChangedEvent),
    /// The native HTTP Client active environment changed for a file.
    HttpEnvironmentChanged(HttpEnvironmentChangedEvent),
    Scheduled,
    /// A timer this plugin set with `events.schedule` fired (API 1.21): its id.
    Timer(String),
}

impl WorkbenchEvent {
    pub fn kind(&self) -> EventKind {
        match self {
            Self::DocumentChanged(_) => EventKind::DocumentChanged,
            Self::WebsocketReady(_) => EventKind::WebsocketReady,
            Self::RunStarted(_) => EventKind::RunStarted,
            Self::RunOutput(_) => EventKind::RunOutput,
            Self::RunExited(_) => EventKind::RunExited,
            Self::TerminalExited(_) => EventKind::TerminalExited,
            Self::ContentTabAction(_) => EventKind::ContentTabAction,
            Self::DiffReviewAction(_) => EventKind::DiffReviewAction,
            Self::FileClosed(_) => EventKind::FileClosed,
            Self::SettingsChanged(_) => EventKind::SettingsChanged,
            Self::ExtensionsChanged(_) => EventKind::ExtensionsChanged,
            Self::InputModeChanged(_) => EventKind::InputModeChanged,
            Self::InputMethodChanged(_) => EventKind::InputMethodChanged,
            Self::FileOpened(_) => EventKind::FileOpened,
            Self::FileSaved(_) => EventKind::FileSaved,
            Self::FilesChanged(_) => EventKind::FilesChanged,
            Self::EditorFocused(_) => EventKind::EditorFocused,
            Self::CaretMoved(_) => EventKind::CaretMoved,
            Self::EditorContextChanged(_) => EventKind::EditorContextChanged,
            Self::ActionPerformed(_) => EventKind::ActionPerformed,
            Self::VcsChanged(_) => EventKind::VcsChanged,
            Self::ProblemsChanged => EventKind::ProblemsChanged,
            Self::ProblemsChangedPaths(_) => EventKind::ProblemsChangedPaths,
            Self::WindowFocused => EventKind::WindowFocused,
            Self::ProjectClosed(_) => EventKind::ProjectClosed,
            Self::WatchedFilesChanged(_) => EventKind::WatchedFilesChanged,
            Self::ProjectTreeExpanded(_) => EventKind::ProjectTreeExpanded,
            Self::BuildSynced { .. } => EventKind::BuildSynced,
            Self::JavaClassesRedefined(_) => EventKind::JavaClassesRedefined,
            Self::AgentLimitsChanged(_) => EventKind::AgentLimitsChanged,
            Self::HttpEnvironmentChanged(_) => EventKind::HttpEnvironmentChanged,
            Self::Scheduled => EventKind::Scheduled,
            Self::Timer(_) => EventKind::Timer,
        }
    }
}

/// State of the repository containing a project (WIT `vcs.repository-status`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositoryStatus {
    pub root: String,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub operation: Option<String>,
    pub changed_files: u32,
}

/// Reference and remotes of a path's mapped worktree (WIT `vcs.repository-info`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositoryInfo {
    pub root: String,
    pub relative_path: String,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub remotes: Vec<(String, String)>,
}

/// A file a pending commit changes (WIT `commit.commit-change`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitChange {
    pub repository: String,
    pub path: String,
    pub old_path: Option<String>,
    /// `added`, `modified`, `deleted`, `renamed`, `copied` or `type-changed`.
    pub status: String,
    /// `git diff` of the included changes; `None` for binary content.
    pub diff: Option<String>,
    pub truncated: bool,
}

/// What Commit would commit (WIT `commit.commit-draft`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitDraft {
    pub revision: u64,
    pub message: String,
    pub amend: bool,
    pub changes: Vec<CommitChange>,
}

/// A problem a plugin's before-commit check reported (WIT `commit-checker.commit-problem`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitProblem {
    pub message: String,
    /// Absolute path of the file it is in, if any (IPC form).
    pub path: Option<String>,
    pub range: Option<ide_core::Range>,
}

/// Resource limits and supervision policy for plugin code.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Wasm fuel (≈ instructions) per host → plugin call.
    pub fuel: u64,
    /// Wall-clock limit of commands, events, activation and deactivation.
    pub timeout: Duration,
    /// Wall-clock limit of a call that began a task (`tasks.begin`).
    pub background: Duration,
    /// Edit-path calls (syntax): the caller stops waiting after this and the
    /// result is dropped; the plugin keeps its instance.
    pub edit_soft: Duration,
    /// Edit-path calls still running after this are interrupted (the instance
    /// is rebuilt on next use).
    pub edit_hard: Duration,
    /// Navigation the user asked for (Go to Definition, Implementation, Type Definition), in place
    /// of `edit_soft`: nobody types meanwhile, and a dropped answer looks like a dead shortcut.
    pub navigation_soft: Duration,
    /// In place of `edit_hard` for the same calls.
    pub navigation_hard: Duration,
    /// Total bytes across all linear memories of the plugin.
    pub memory_bytes: usize,
    /// Total elements across all tables of the plugin.
    pub table_elements: usize,
    /// Wait before restarting after a crash; doubles with each consecutive crash.
    pub restart_backoff: Duration,
    /// Consecutive crashes after which the plugin is stopped for the session.
    pub max_failures: u32,
    /// Instances unused for this long are reclaimed (`None`: kept).
    pub idle_timeout: Option<Duration>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            fuel: 5_000_000_000,
            timeout: Duration::from_secs(5),
            background: Duration::from_secs(60),
            edit_soft: Duration::from_millis(50),
            edit_hard: Duration::from_millis(500),
            navigation_soft: Duration::from_millis(500),
            navigation_hard: Duration::from_secs(2),
            memory_bytes: 256 << 20,
            table_elements: 1 << 20,
            restart_backoff: Duration::from_secs(1),
            max_failures: 3,
            idle_timeout: Some(Duration::from_secs(300)),
        }
    }
}

impl Limits {
    /// Delay before the restart that follows the `failures`-th consecutive crash.
    pub fn backoff(&self, failures: u32) -> Duration {
        let factor = 1u32 << failures.saturating_sub(1).min(6);
        (self.restart_backoff * factor).min(Duration::from_secs(60).max(self.restart_backoff))
    }
}

/// A highlighted range from a plugin's `syntax-provider` (UTF-8 byte offsets).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxToken {
    pub start: u32,
    pub end: u32,
    pub kind: String,
}

/// A structure-view symbol from a plugin's `syntax-provider` (UTF-8 byte offsets).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxSymbol {
    pub name: String,
    pub detail: Option<String>,
    pub kind: String,
    pub start: u32,
    pub end: u32,
    pub name_start: u32,
    pub name_end: u32,
    /// Index of the enclosing symbol in the same list.
    pub parent: Option<u32>,
}

/// A foldable line range from a plugin's `syntax-provider`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxFold {
    pub start_line: u32,
    pub end_line: u32,
    pub kind: String,
}

/// An HTTP request from a plugin (WIT `net.request`); headers and UTF-8 bodies
/// may hold `{{secret:<name>}}` placeholders for the host to fill in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
    /// Grants checked again before following a redirect.
    pub grants: Vec<ide_extension::Capability>,
    /// When false, the first response is the outcome, also when it is a redirect.
    pub follow_redirects: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// A response whose body is still arriving (WIT `net.response-stream`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpStreamHead {
    /// Owned by this plugin instance; read with [`crate::HostApi::http_stream_read`].
    pub id: u64,
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

/// State of a plugin's process grant on this host.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProgramState {
    Ready,
    NotGranted,
    NotApproved,
    Changed,
}

/// What a one-off process printed (WIT `process.output`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Only the runtime can supply this, during an interactive user action.
/// The guest cannot manufacture a client or opt a background call in.
pub struct ProcessReview<'a> {
    pub subject: &'a ide_extension::ledger::Subject,
    pub client: &'a str,
    pub cancel: &'a ide_core::CancellationToken,
    pub waited: std::cell::Cell<Duration>,
}

/// What to run: the approved file of `process:<program>`, its arguments and
/// the environment to add to the inherited one (WIT `process.command`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessCommand {
    /// The invoking project whose executable override applies, independent of cwd.
    pub approval_root: Option<PathBuf>,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// What a kept-running program printed since the last read, and its exit
/// status once it ended (WIT `process.chunk`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessChunk {
    pub stdout: String,
    pub stderr: String,
    pub status: Option<i32>,
}

/// Options for process execution and streaming (API 1.15; WIT `process.process-options`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcessOptions {
    /// Maximum bytes captured per stream before returning an error (up to 128 MiB; default 16 MiB).
    pub max_output_bytes: Option<u32>,
    /// In-flight buffer size per stream for streaming backpressure (default 256 KiB, max 4 MiB).
    pub buffer_bytes: Option<u32>,
}

/// Where `net:` requests may go: the URL's host when it is `https`, or
/// `http` to the loopback interface.
pub fn net_host(url: &str) -> Result<String, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("unsupported scheme {:?}", parsed.scheme()));
    }
    match parsed.host() {
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty() || host.contains('*') {
                return Err("URL must name one exact host".into());
            }
            Ok(host)
        }
        Some(url::Host::Ipv4(host)) => Ok(host.to_string()),
        Some(url::Host::Ipv6(host)) => Ok(host.to_string()),
        None => Err("URL has no host".into()),
    }
}

/// The grant required by a URL; loopback HTTP retains the original `net:` rule.
pub fn net_capability(url: &str) -> Result<ide_extension::Capability, String> {
    let host = net_host(url)?;
    if url::Url::parse(url).is_ok_and(|u| u.scheme() == "http")
        && !matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1")
    {
        Ok(ide_extension::Capability::NetHttp(host))
    } else {
        Ok(ide_extension::Capability::Net(host))
    }
}

/// The grant a WebSocket URL requires: the same as its `https`/`http` counterpart.
pub fn websocket_capability(url: &str) -> Result<ide_extension::Capability, String> {
    let mut parsed = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    let scheme = match parsed.scheme() {
        "wss" => "https",
        "ws" => "http",
        other => return Err(format!("unsupported WebSocket scheme {other:?}")),
    };
    parsed.set_scheme(scheme).map_err(|()| "invalid WebSocket URL".to_owned())?;
    net_capability(parsed.as_str())
}

/// The document a provider request is about.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProviderDocument {
    pub path: PathBuf,
    pub language: String,
    pub version: u64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename = "PluginLocation")]
pub struct Location {
    pub path: PathBuf,
    pub range: ide_core::Range,
}

/// A symbol in the current project index. Ranges use UTF-16 columns.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolInfo {
    pub name: String,
    pub kind: String,
    pub container: Option<String>,
    pub location: Location,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompletionItem {
    pub label: String,
    pub detail: Option<String>,
    /// WIT `completion-kind` name (`method`, `keyword`, …).
    pub kind: Option<String>,
    pub insert_text: String,
    /// `insert_text` has tab stops and placeholders.
    pub snippet: bool,
    pub replace: Option<ide_core::Range>,
    pub sort_text: Option<String>,
    pub filter_text: Option<String>,
    pub documentation: Option<String>,
    /// Applied with the item elsewhere in the document (an import).
    pub additional_edits: Vec<ide_core::TextEdit>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlineSuggestion {
    pub insert_text: String,
    pub replace: Option<ide_core::Range>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeAction {
    pub title: String,
    pub kind: Option<String>,
    pub preferred: bool,
    pub edits: Vec<(PathBuf, Vec<ide_core::TextEdit>)>,
    /// Applied before `edits`, in one workspace edit with them.
    pub operations: Vec<FileOperation>,
    /// Opened once the action is applied.
    pub open: Option<PathBuf>,
    /// The plugin's reference: the edits come from `resolve_code_action`.
    pub data: Option<String>,
    /// Listed by the `file-actions` export, which also resolves it.
    pub file_action: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileOperation {
    Create { path: PathBuf, text: String, overwrite: bool },
    Rename { from: PathBuf, to: PathBuf },
    Delete { path: PathBuf },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineMarker {
    pub line: u32,
    pub icon: Option<String>,
    pub tooltip: String,
    pub target: Option<Location>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SemanticToken {
    pub range: ide_core::Range,
    pub kind: String,
    pub modifiers: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginHover {
    pub markdown: String,
    pub range: Option<ide_core::Range>,
    /// The project picture the plugin named, as it wrote it: not checked yet.
    pub image: Option<String>,
}

/// The optional rename policy's decision for one anchor and proposed name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RenamePolicyDecision {
    NotApplicable,
    Allowed,
    Rejected(String),
}

/// Target range and optional placeholder returned by `rename-provider.prepare-rename` (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRenameResult {
    pub range: ide_core::Range,
    pub placeholder: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginInlayHint {
    pub position: ide_core::Pos,
    pub label: String,
    pub kind: String,
    pub tooltip: Option<String>,
    pub padding_left: bool,
    pub padding_right: bool,
}

/// One node of an editor syntax snapshot (`syntax-decorations-provider`).
/// `parent` indexes this same list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxNodeSnapshot {
    pub name: String,
    pub range: ide_core::Range,
    pub parent: Option<u32>,
}

/// A theme-token mark returned by one plugin. `plugin` is assigned by the host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxDecoration {
    pub plugin: String,
    pub range: ide_core::Range,
    pub token: String,
    /// Checked colours, `#rrggbb` / `#rrggbbaa` in lower case; painted instead of `token`.
    pub foreground: Option<SyntaxForeground>,
}

/// A mark's own foreground for dark and for light themes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxForeground {
    pub dark: String,
    pub light: String,
}

/// A mark before the host has attached the plugin that produced it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginSyntaxMark {
    pub range: ide_core::Range,
    pub token: String,
    pub foreground: Option<SyntaxForeground>,
}

/// Answer of `plugin_syntax_decorations`. `stale` means the document changed
/// while the plugins were running; `marks` is then empty.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxDecorationBatch {
    pub version: u64,
    pub epoch: u64,
    pub stale: bool,
    pub marks: Vec<SyntaxDecoration>,
}

// ---- declarative views (wit/views.wit) ---------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ViewButton {
    pub id: String,
    pub label: String,
    pub icon: Option<String>,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ViewTreeItem {
    pub key: String,
    pub parent: Option<String>,
    pub label: String,
    pub icon: Option<String>,
    pub detail: Option<String>,
    pub expandable: bool,
    pub expanded: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ViewListItem {
    pub key: String,
    pub label: String,
    pub icon: Option<String>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum FieldValue {
    Label(String),
    ReadonlyText { text: String, multiline: bool },
    Text(String),
    Multiline(String),
    Checkbox(bool),
    Choice { options: Vec<String>, selected: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ViewField {
    pub key: String,
    pub label: String,
    pub value: FieldValue,
}

/// A sortable table's order: the column and the direction.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableSort {
    pub column: u32,
    pub descending: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ViewTable {
    pub columns: Vec<String>,
    pub total_rows: u32,
    pub first_row: u32,
    pub rows: Vec<Vec<String>>,
    pub editable: bool,
    /// The plugin opted its headers in to click-to-sort (a `table` body through `other`).
    pub sortable: bool,
    /// The sort the plugin orders by (none: no arrow yet).
    pub sort: Option<TableSort>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum ViewBody {
    Message(String),
    Tree(Vec<ViewTreeItem>),
    List(Vec<ViewListItem>),
    Form(Vec<ViewField>),
    Table(ViewTable),
    Html(String),
}

/// What a view or custom editor shows.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub toolbar: Vec<ViewButton>,
    pub body: ViewBody,
    pub status: Option<String>,
}

/// A tab of the Services pane of a plugin's node (`detail-provider.detail`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServiceTab {
    pub id: String,
    pub label: String,
    pub body: ServicePane,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum ServicePane {
    Message(String),
    /// Read-only text that can be selected and copied.
    Text(String),
    /// A program the IDE runs (with the plugin's `process:` grant), followed in a log.
    Log(ServiceLog),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLog {
    pub program: String,
    pub args: Vec<String>,
    pub toggles: Vec<ServiceLogToggle>,
}

/// A switch above the log; when on, `args` are appended and the program restarts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLogToggle {
    pub id: String,
    pub label: String,
    pub args: Vec<String>,
}

/// The table rows the UI shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    pub first_row: u32,
    pub rows: u32,
}

/// A user action in a view.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ViewEvent {
    Button { id: String },
    Activate { key: String },
    Select { key: String },
    Expand { key: String },
    Collapse { key: String },
    Field { key: String, value: String },
    Cell { row: u32, column: u32, value: String },
    InsertRow { before: u32 },
    DeleteRows { rows: Vec<u32> },
    Message { text: String },
    // A sortable table's header click: the column and the direction (leaves
    // as an `other` view-event, kind `sort`). See `TableSort`.
    Sort { column: u32, descending: bool },
    TableSelect { row: u32 },
    TableActivate { row: u32 },
    // A plugin dialog closed (API 1.18): its close button, Escape or its page.
    // Leaves as an `other` view-event, kind `closed`.
    Closed,
    // A message posted by a specific plugin web tab instance (API 1.23).
    // Leaves as an `other` view-event, kind `tab-message`.
    TabMessage { key: String, text: String },
    // A plugin web tab became visible or hidden in its editor group (API 1.23).
    // Leaves as an `other` view-event, kind `tab-visibility`.
    TabVisibility { key: String, visible: bool },
    // A plugin web tab was closed by the user or plugin (API 1.23).
    // Leaves as an `other` view-event, kind `tab-closed`.
    TabClosed { key: String },
}

/// Trailing status dot tone shown on a plugin web tab (API 1.23).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TabBadge {
    None,
    Neutral,
    Accent,
    Warning,
    Danger,
    Success,
}

/// Where to open a plugin web tab relative to the active editor group (API 1.23).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TabPlacement {
    #[default]
    Active,
    SplitLeft,
    SplitRight,
    SplitBottom,
    BesideLeft,
    BesideRight,
    BesideBottom,
}

/// A plugin-owned web editor tab (`views.open-web-tab`, API 1.23).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebTab {
    pub tab_id: String,
    pub key: String,
    pub title: String,
    pub icon: Option<String>,
    pub icon_data: Option<String>,
    pub params: Option<String>,
    pub badge: Option<TabBadge>,
    pub badge_tooltip: Option<String>,
    pub focus: bool,
    pub placement: TabPlacement,
}

/// Partial update to an open plugin web tab (`views.update-web-tab`, API 1.23).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebTabPatch {
    pub title: Option<String>,
    pub icon: Option<String>,
    pub icon_data: Option<String>,
    pub params: Option<String>,
    pub badge: Option<TabBadge>,
    #[serde(default)]
    pub badge_text: Option<String>,
    pub badge_tooltip: Option<String>,
}

/// A plugin's HTTP route declaration in a project.
#[derive(Clone, Debug)]
pub struct Endpoint {
    pub method: Option<String>,
    pub path: String,
    pub framework: String,
    pub handler: Option<String>,
    pub location: Location,
}

/// The clipboard as `ui.read-clipboard` returns it (API 1.11): `None` for a kind it doesn't
/// hold; `image` is PNG bytes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClipboardContent {
    pub text: Option<String>,
    pub image: Option<Vec<u8>>,
}

/// A notification button that runs one of the publishing plugin's commands.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationAction {
    pub label: String,
    pub command: String,
    pub argument: Option<String>,
}

/// An open editor reported by its window.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenEditor {
    pub path: String,
    pub language: String,
    pub dirty: bool,
    pub active: bool,
}
/// Find in Files options.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TextQuery {
    pub pattern: String,
    pub regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}
/// A search hit, using UTF-16 coordinates.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct TextMatch {
    pub location: Location,
    pub line: String,
}
/// Bounded search results.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TextSearch {
    pub matches: Vec<TextMatch>,
    pub limit_hit: bool,
}
/// A file's problems from one producer.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct FileProblems {
    pub path: String,
    pub source: String,
    pub diagnostics: Vec<ide_core::Diagnostic>,
}
/// An editor decoration.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Decoration {
    pub range: ide_core::Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
    /// Markdown rendered in the editor's hover card (API 1.16); `hover` is the
    /// plain-text fallback shown when this is absent.
    pub markdown_hover: Option<String>,
    /// The item's own colors (API 1.17 `set-styled`), validated `#rrggbb` / `#rrggbbaa`.
    #[serde(default)]
    pub colors: Option<DecorationColors>,
    /// Hover-card actions (API 1.21 `set-actionable`); each runs one of the plugin's
    /// declared commands as if from Find Action, then closes the card.
    #[serde(default)]
    pub actions: Vec<CardAction>,
    /// An inline label (API 1.25 `set-labels`): drawn over the text at `range.start`
    /// (an empty range) instead of marking it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub label: Option<String>,
    /// Typography override for the decoration (API 1.26 `set-fonts` / `set-label-fonts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub font: Option<DecorationFont>,
}
/// Colors of a styled editor decoration (API 1.17).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct DecorationColors {
    pub foreground: Option<String>,
    pub background: Option<String>,
}
/// Font family of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DecorationFontFamily {
    /// The editor's configured font family.
    Editor,
    /// The monospace font family.
    Monospace,
    /// The UI font family.
    Ui,
}
/// Font weight of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DecorationFontWeight {
    Normal,
    Medium,
    Semibold,
    Bold,
}
/// Font style of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DecorationFontStyle {
    Normal,
    Italic,
}
/// Typography override of an editor decoration (API 1.26). Unset dimensions
/// keep the decoration's normal styling.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DecorationFont {
    /// Font family; `None` keeps the editor font.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub family: Option<DecorationFontFamily>,
    /// Font size as a percentage of the editor font size, 50-200.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub size_percent: Option<u16>,
    /// Font weight.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub weight: Option<DecorationFontWeight>,
    /// Font style.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub style: Option<DecorationFontStyle>,
}

impl DecorationFont {
    /// Whether no typography dimension is set.
    pub fn is_empty(&self) -> bool {
        self.family.is_none() && self.size_percent.is_none() && self.weight.is_none() && self.style.is_none()
    }
}
/// A hover-card action button (API 1.21): runs one of the plugin's declared commands
/// as if the user ran it from Find Action, then closes the card. No new capability.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CardAction {
    pub icon: Option<String>,
    pub label: String,
    pub tooltip: Option<String>,
    pub command: String,
    pub argument: Option<String>,
}
/// A plugin banner above a file's text editors (API 1.27).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct EditorNotice {
    pub level: String,
    pub text: String,
    pub icon: Option<String>,
    pub actions: Vec<CardAction>,
}
/// A tree decoration.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct FileDecoration {
    pub badge: Option<String>,
    pub style: String,
    pub tooltip: Option<String>,
    /// Text shown after the name (API 1.7 `set-file-note`).
    #[serde(default)]
    pub note: Option<String>,
    /// `[[contributes.fileIcons]]` id for this file or folder (API 1.8 `set-file-icon`).
    #[serde(default)]
    pub icon: Option<String>,
}
/// Commit metadata, date in Unix seconds.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub id: String,
    pub short_id: String,
    pub author: String,
    pub author_email: String,
    pub date: i64,
    pub subject: String,
    pub body: String,
    pub parents: Vec<String>,
}
/// One zero-based line's attribution, date in Unix seconds.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct BlameLine {
    pub line: u32,
    pub commit: String,
    pub author: String,
    pub date: i64,
    pub summary: String,
}

/// How an occurrence in a build's dependency graph was resolved (API 1.10).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DependencyStatus {
    Resolved,
    OmittedForConflict,
    OmittedForDuplicate,
    VersionManaged,
}

/// One occurrence in the flat dependency graph of `build.dependencies` (API 1.10);
/// `parent` indexes the list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyNode {
    pub group: String,
    pub artifact: String,
    pub version: String,
    pub scope: String,
    pub status: DependencyStatus,
    pub requested_version: Option<String>,
    pub parent: Option<u32>,
}

/// One installed interpreter, JDK, or toolchain returned by `build.sdks` (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SdkInfo {
    pub kind: String,
    pub name: String,
    pub path: String,
    pub version: Option<String>,
    pub source: String,
    pub home: Option<String>,
    pub active: bool,
}

/// Project Structure a plugin contributes (`project-structure.set`, API 1.24).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureContribution {
    pub source_roots: Vec<String>,
    pub test_roots: Vec<String>,
    pub resource_roots: Vec<String>,
    pub test_resource_roots: Vec<String>,
    pub excluded: Vec<String>,
    pub libraries: Vec<StructureLibrary>,
    pub modules: Vec<StructureModule>,
}

/// Script libraries a plugin contributes (`project-structure.set-script-libraries`, API 1.26).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScriptLibraries {
    /// Real paths the plugin may read.
    pub files: Vec<PathBuf>,
    /// `compilerOptions.lib` names.
    pub lib: Vec<String>,
    pub shared_globals: bool,
}

/// A library of a [`StructureContribution`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureLibrary {
    pub name: String,
    pub classes: Vec<String>,
    pub sources: Vec<String>,
    pub javadocs: Vec<String>,
    pub scope: String,
}

/// A module's JDK and language level in a [`StructureContribution`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureModule {
    pub path: String,
    pub jdk: Option<String>,
    pub language_level: Option<String>,
    pub dependencies: Vec<StructureDependency>,
}

/// A module's dependency in a [`StructureContribution`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureDependency {
    /// `module` or `library`.
    pub kind: String,
    pub target: String,
    pub scope: String,
    pub exported: bool,
}

/// Origin of an artifact returned by `build.artifacts` (API 1.21).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArtifactOrigin {
    BuildModel,
    ProjectStructure,
}

/// Packaging kind of an artifact (API 1.21).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArtifactKind {
    Jar,
    War,
    WarExploded,
}

/// One deployable WAR module or Project Structure › Artifacts definition returned by `build.artifacts` (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactInfo {
    pub id: String,
    pub origin: ArtifactOrigin,
    pub tool: String,
    pub name: String,
    pub kind: ArtifactKind,
    pub module: String,
    pub output_directory: String,
    pub main_class: String,
    pub include_libraries: Vec<String>,
}

/// A Maven plugin declared or inherited by a module (API 1.23).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MavenPluginInfo {
    pub group_id: String,
    pub artifact_id: String,
    pub version: Option<String>,
    pub prefix: String,
    pub goals: Vec<String>,
}

/// A Maven module in a project's build model (API 1.23).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MavenProjectInfo {
    pub pom: String,
    pub dir: String,
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    pub packaging: String,
    pub display_name: String,
    pub parent: Option<String>,
    pub modules: Vec<String>,
    pub aggregated: bool,
    pub plugins: Vec<MavenPluginInfo>,
    pub profiles: Vec<String>,
    pub synced: bool,
    pub stale: bool,
}

/// One occurrence in a Maven module's dependency tree with coordinates and local JAR size (API 1.23).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MavenDependencyNode {
    pub group: String,
    pub artifact: String,
    pub version: String,
    pub kind: String,
    pub classifier: Option<String>,
    pub scope: String,
    pub optional: bool,
    pub status: DependencyStatus,
    pub requested_version: Option<String>,
    pub size_bytes: Option<u64>,
    pub parent: Option<u32>,
}

/// Options for running or saving a Maven goal on a module (API 1.23).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MavenRunRequest {
    pub pom: String,
    pub goals: Vec<String>,
    pub debug: bool,
    pub name: Option<String>,
    pub save_configuration: bool,
}

/// Non-secret settings of a plugin-owned project database source (API 1.4).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDataSource {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: Option<String>,
    pub user: Option<String>,
    pub url: Option<String>,
    pub options: Vec<(String, String)>,
}

/// Most Run Anything entries kept from one `run-anything-provider.suggest` answer.
pub const MAX_RUN_ANYTHING_ITEMS: usize = 100;

/// A Run Anything entry from a plugin's `run-anything-provider` export (API 1.18).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunAnythingItem {
    pub label: String,
    pub detail: Option<String>,
    /// The line Tab completes and Enter runs; `label` when absent.
    pub line: Option<String>,
}

/// Most completions kept from one `run-configuration-completion.complete` answer.
pub const MAX_RUN_CONFIG_COMPLETIONS: usize = 200;

/// A completion for a field of a plugin's own run configuration (API 1.18).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunConfigCompletion {
    pub label: String,
    pub detail: Option<String>,
    /// Replaces the UTF-16 range `[replace_start, replace_end)` of the field's text.
    pub insert: String,
    pub replace_start: u32,
    pub replace_end: u32,
}

/// Identifies a table in an already connected project data source (API 1.20).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseTableRef {
    pub source_id: String,
    pub catalog: Option<String>,
    pub schema: String,
    pub table: String,
}
/// Read-only column metadata. No row values or connection settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub primary_key: bool,
    pub comment: Option<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseIndex {
    pub name: String,
    pub unique: bool,
    pub columns: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseForeignKey {
    pub columns: Vec<String>,
    pub referenced_schema: String,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseTableSchema {
    pub comment: Option<String>,
    pub columns: Vec<PluginDatabaseColumn>,
    pub indexes: Vec<PluginDatabaseIndex>,
    pub foreign_keys: Vec<PluginDatabaseForeignKey>,
}
/// Non-secret identity of an already-connected project data source (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginConnectedDataSource {
    pub source_id: String,
    pub name: String,
    pub driver: String,
    pub database: Option<String>,
}
/// One doc comment an editor is rendering (API 1.25).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RenderedDoc {
    pub path: std::path::PathBuf,
    pub language: String,
    /// `block` or `line`.
    pub style: String,
    /// Comment offsets in the document, `start` inclusive and `end` exclusive.
    pub start: u32,
    pub end: u32,
    /// The comment verbatim, markers included.
    pub text: String,
    /// The HTML the IDE rendered from `text`.
    pub html: String,
}

/// Summary of a table or view in a connected schema (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseTableSummary {
    pub name: String,
    pub kind: String,
    pub comment: Option<String>,
}
/// Column metadata of a query result (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseQueryColumn {
    pub name: String,
    pub type_name: String,
}
/// Bounded result of executing a SQL statement on a connected source (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDatabaseQueryResult {
    pub columns: Vec<PluginDatabaseQueryColumn>,
    pub rows: Vec<Vec<Option<String>>>,
    pub affected: Option<u64>,
    pub has_more: bool,
    pub elapsed_ms: u64,
}

/// Authentication method of a saved SSH configuration exposed to plugins (API 1.28).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginSshAuthKind {
    Password,
    KeyPair,
    #[default]
    OpenSsh,
}

/// Non-secret summary of a saved SSH configuration (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSshHostInfo {
    pub id: String,
    pub name: String,
    pub label: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub auth: PluginSshAuthKind,
    pub start_directory: String,
    pub has_proxy: bool,
}

/// Metadata of a remote SFTP entry (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSshRemoteEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: Option<u32>,
    pub permissions: String,
}

/// Result of an SFTP file upload or download (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSshTransferResult {
    pub remote_path: String,
    pub bytes: u64,
    pub elapsed_ms: u64,
}

/// Request to execute a command on a saved SSH host (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginSshExecRequest {
    pub host_id: String,
    pub command: String,
    pub cwd: Option<String>,
    pub stdin: Option<Vec<u8>>,
    pub raw: bool,
}

/// Bounded result of executing a command on a saved SSH host (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSshExecResult {
    pub exit_code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// Optional text for an editor tab; neither field changes the document identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct EditorTabPresentation {
    pub title: Option<String>,
    pub tooltip: Option<String>,
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_restart_backoff_doubles_up_to_a_minute() {
        let limits = Limits { restart_backoff: Duration::from_millis(150), ..Limits::default() };
        let waits: Vec<u128> = (1..=4).map(|n| limits.backoff(n).as_millis()).collect();
        assert_eq!(waits, [150, 300, 600, 1200]);
        assert_eq!(limits.backoff(30), Duration::from_millis(150 * 64), "the factor stops growing");
        let long = Limits { restart_backoff: Duration::from_secs(10), ..Limits::default() };
        assert_eq!(long.backoff(5), Duration::from_secs(60));
    }

    use super::*;

    #[test]
    fn net_hosts() {
        assert_eq!(net_host("https://API.example.com:8443/v1?x").unwrap(), "api.example.com");
        assert_eq!(net_host("http://localhost:11434/api").unwrap(), "localhost");
        assert_eq!(net_host("https://user:pw@h.io/").unwrap(), "h.io");
        assert_eq!(
            net_capability("http://example.com/").unwrap(),
            ide_extension::Capability::NetHttp("example.com".into())
        );
        for (url, host) in [
            ("https://EXAMPLE.com.:8443/", "example.com"),
            ("https://bücher.example/", "xn--bcher-kva.example"),
            ("https://xn--bcher-kva.example/", "xn--bcher-kva.example"),
            ("https://127.1/", "127.0.0.1"),
            ("https://[0:0:0:0:0:0:0:1]:8443/", "::1"),
            ("https://sub.example.com/", "sub.example.com"),
        ] {
            assert_eq!(net_host(url).unwrap(), host);
        }
        assert_ne!(net_host("https://аpi.example/").unwrap(), net_host("https://api.example/").unwrap());
        assert_eq!(
            websocket_capability("wss://Collab.example.com/socket?room=1").unwrap(),
            ide_extension::Capability::Net("collab.example.com".into())
        );
        assert_eq!(
            websocket_capability("ws://localhost:9000/").unwrap(),
            ide_extension::Capability::Net("localhost".into())
        );
        assert!(websocket_capability("https://example.com/").is_err());
        assert!(net_host("file:///etc/passwd").is_err());
        assert!(net_host("example.com").is_err());
        assert!(net_host("https://*.example.com/").is_err());
        assert!(net_host("https://./").is_err());
    }
}

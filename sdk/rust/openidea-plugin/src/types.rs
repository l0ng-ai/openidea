//! Plain data types of the API (independent of the target).

/// Why a host call failed. A capability that is not granted is `Denied`:
/// degrade gracefully (show what you can) instead of failing the command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// Not granted; names the capability (`editor.write`).
    Denied(String),
    /// The document or file changed since the version the edit was made for.
    Stale,
    NotFound(String),
    Invalid(String),
    Cancelled,
    Failed(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Denied(c) => write!(f, "permission denied: {c} is not granted"),
            Self::Stale => f.write_str("the document or file changed in the meantime"),
            Self::NotFound(m) => write!(f, "not found: {m}"),
            Self::Invalid(m) => write!(f, "invalid: {m}"),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Failed(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for Error {}

impl From<Error> for String {
    fn from(e: Error) -> Self {
        e.to_string()
    }
}

/// A plain message is [`Error::Failed`].
impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_owned())
    }
}

/// Log level of [`crate::host::log`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

/// Whether the IDE window is light or dark, from [`crate::host::appearance`] (API 1.26).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Appearance {
    #[default]
    Light,
    Dark,
}

/// Severity of [`crate::host::notify`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotificationLevel {
    Info,
    Warning,
    Error,
}

/// 0-based line and UTF-16 code unit column (as in the editor and LSP).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize)]
pub struct Position {
    pub line: u32,
    pub character: u32,
}

impl Position {
    pub const fn new(line: u32, character: u32) -> Self {
        Self { line, character }
    }
}

/// Half-open range; a cursor is an empty range.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

impl Range {
    pub const fn new(start: Position, end: Position) -> Self {
        Self { start, end }
    }

    pub fn is_empty(&self) -> bool {
        self.start == self.end
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextEdit {
    pub range: Range,
    pub text: String,
}

/// A symbol from the host's current in-memory project index.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolInfo {
    pub name: String,
    /// Host symbol kind in camelCase (`class`, `method`, `enumMember`, …).
    pub kind: String,
    pub container: Option<String>,
    pub location: Location,
}

/// An editor's document at one version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Document {
    pub version: u64,
    pub text: String,
}

impl Document {
    /// The text of `range` (UTF-16 columns), if it lies inside the document.
    pub fn text_in(&self, range: Range) -> Option<&str> {
        let start = crate::text::offset(&self.text, range.start)?;
        let end = crate::text::offset(&self.text, range.end)?;
        self.text.get(start.min(end)..end.max(start))
    }
}

/// A snapshot of the running call's time limits in whole milliseconds (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CallBudget {
    /// Time left for the answer after queueing. `None` means the caller waits
    /// for the whole call, while `Some(0)` means less than a millisecond remains.
    pub answer_ms: Option<u32>,
    /// Time until interruption, including any task renewals so far and
    /// limited by the caller's hard deadline, if any.
    pub interrupt_ms: u32,
}

/// What `activate` receives.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Context {
    pub plugin_id: String,
    pub plugin_version: String,
    /// Plugin API version the host implements.
    pub api_version: String,
    /// Capabilities granted to the plugin (`project.read`, …).
    pub capabilities: Vec<String>,
}

impl Context {
    pub fn has(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|c| c == capability)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusItem {
    pub text: String,
    pub tooltip: Option<String>,
    /// One of the plugin's commands, run on click.
    pub command: Option<String>,
}

/// An entry of a status bar item's menu ([`crate::host::set_status_item_menu`], API 1.14).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StatusMenuEntry {
    /// Runs one of the plugin's commands, with `argument`, when chosen.
    Action { label: String, description: Option<String>, command: String, argument: Option<String> },
    /// A line between groups of actions.
    Separator,
    /// A caption above a group.
    Header(String),
}

impl StatusMenuEntry {
    /// An action labelled `label` that runs the plugin command `command`.
    pub fn action(label: impl Into<String>, command: impl Into<String>) -> Self {
        Self::Action { label: label.into(), description: None, command: command.into(), argument: None }
    }
    /// Sets an action's secondary text (a URL, a path); other entries are returned unchanged.
    pub fn with_description(mut self, text: impl Into<String>) -> Self {
        if let Self::Action { description, .. } = &mut self {
            *description = Some(text.into());
        }
        self
    }
    /// Sets the text an action passes to its command; other entries are returned unchanged.
    pub fn with_argument(mut self, text: impl Into<String>) -> Self {
        if let Self::Action { argument, .. } = &mut self {
            *argument = Some(text.into());
        }
        self
    }
}

/// What [`crate::host::read_clipboard`] found (API 1.11): `None` for a kind the clipboard
/// doesn't hold.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClipboardContent {
    pub text: Option<String>,
    /// An image (a screenshot), always as PNG bytes.
    pub image: Option<Vec<u8>>,
}

impl ClipboardContent {
    /// The clipboard holds neither text nor an image.
    pub fn is_empty(&self) -> bool {
        self.text.is_none() && self.image.is_none()
    }
}

/// A named group of extensions in a native file chooser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

/// Options for choosing an existing file or a save destination.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileDialog {
    pub save: bool,
    pub name: Option<String>,
    pub filters: Vec<FileFilter>,
}

/// An entry of [`crate::host::pick`] and [`crate::host::pick_many`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PickItem {
    /// Returned when the item is chosen.
    pub key: String,
    pub label: String,
    pub description: Option<String>,
}

/// A page from a [searchable picker](crate::host::pick_search).
pub struct PickPage {
    pub items: Vec<PickItem>,
    /// Opaque continuation for the same query. None ends pagination.
    pub next: Option<String>,
}

impl PickItem {
    pub fn new(key: &str, label: &str) -> Self {
        Self { key: key.to_owned(), label: label.to_owned(), description: None }
    }

    pub fn description(mut self, description: &str) -> Self {
        self.description = Some(description.to_owned());
        self
    }
}

/// A highlight rule for Run and Debug console output ([`crate::host::set_console_rules`], API 1.12).
///
/// `pattern` is a regular expression in the syntax Rust's `regex` and JavaScript share, without
/// inline flags, named groups, lookaround, backreferences or repeated groups; one that could
/// backtrack for long on a 2000-character line is `Invalid`. Colours are console palette names
/// (`red`, `bright-blue`, …), styles any of `bold`, `italic`, `underline`, `strikethrough`, `dim`;
/// unknown names are ignored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsoleRule {
    pub pattern: String,
    pub ignore_case: bool,
    pub foreground: Option<String>,
    pub background: Option<String>,
    pub styles: Vec<String>,
    /// Style the whole line instead of only the matched text.
    pub whole_line: bool,
    /// A disabled rule keeps its place but never matches.
    pub enabled: bool,
}

/// A clickable link rule for Run and Debug console output (API 1.21, `ui.set-console-links`).
#[derive(Clone, Debug, PartialEq, Eq)]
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

impl ConsoleLinkRule {
    /// An enabled, case-sensitive rule whose matches invoke `command`.
    pub fn new(pattern: &str, command: &str) -> Self {
        Self {
            pattern: pattern.to_owned(),
            ignore_case: false,
            command: command.to_owned(),
            argument: None,
            tooltip: None,
            foreground: None,
            styles: Vec::new(),
            enabled: true,
        }
    }
    pub fn ignore_case(mut self) -> Self {
        self.ignore_case = true;
        self
    }
    pub fn argument(mut self, arg: &str) -> Self {
        self.argument = Some(arg.to_owned());
        self
    }
    pub fn tooltip(mut self, tip: &str) -> Self {
        self.tooltip = Some(tip.to_owned());
        self
    }
    pub fn foreground(mut self, color: &str) -> Self {
        self.foreground = Some(color.to_owned());
        self
    }
    pub fn style(mut self, style: &str) -> Self {
        self.styles.push(style.to_owned());
        self
    }
    pub fn enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }
}

impl ConsoleRule {
    /// An enabled, case-sensitive rule that styles only the matched text.
    pub fn new(pattern: &str) -> Self {
        Self {
            pattern: pattern.to_owned(),
            ignore_case: false,
            foreground: None,
            background: None,
            styles: Vec::new(),
            whole_line: false,
            enabled: true,
        }
    }

    pub fn ignore_case(mut self) -> Self {
        self.ignore_case = true;
        self
    }

    pub fn foreground(mut self, color: &str) -> Self {
        self.foreground = Some(color.to_owned());
        self
    }

    pub fn background(mut self, color: &str) -> Self {
        self.background = Some(color.to_owned());
        self
    }

    pub fn style(mut self, style: &str) -> Self {
        self.styles.push(style.to_owned());
        self
    }

    pub fn whole_line(mut self) -> Self {
        self.whole_line = true;
        self
    }

    pub fn enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }
}

/// A context key's value, as `when` clauses compare it ([`crate::host::set_context`]).
#[derive(Clone, Debug, PartialEq)]
pub enum ContextValue {
    Flag(bool),
    /// A finite number.
    Number(f64),
    /// At most 1024 bytes.
    Text(String),
}

impl From<bool> for ContextValue {
    fn from(value: bool) -> Self {
        Self::Flag(value)
    }
}

impl From<f64> for ContextValue {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

impl From<&str> for ContextValue {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

impl From<String> for ContextValue {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}

/// What another plugin contributed to an extension point this plugin declares
/// (`[[extension-points]]`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Contribution {
    /// The contributing plugin's id.
    pub plugin: String,
    /// The contribution as JSON, checked by the IDE against the point's fields.
    pub data: String,
}

impl Contribution {
    /// Decodes [`data`](Self::data) into the plugin's own type.
    pub fn parse<T: serde::de::DeserializeOwned>(&self) -> Result<T, Error> {
        serde_json::from_str(&self.data).map_err(|e| Error::Invalid(format!("contribution of {}: {e}", self.plugin)))
    }
}

/// Kinds of workbench events; later SDKs add more.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[non_exhaustive]
pub enum EventKind {
    DocumentChanged,
    WebsocketReady,
    FileClosed,
    SettingsChanged,
    InputModeChanged,
    /// The OS keyboard layout or IME open state changed (`Event::Other`
    /// `"input-method-changed"`, JSON `{language, hkl, imeOpen}`, requires
    /// `events.input`; API 1.25).
    InputMethodChanged,
    RunStarted,
    /// Stdout/stderr line chunks from Run and Debug consoles (`Event::Other` `"run-output"`, requires `run.output`, API 1.21).
    RunOutput,
    RunExited,
    TerminalExited,
    ContentTabAction,
    DiffReviewAction,
    /// Contributions to a point this plugin declares changed: JSON array of point ids (`Event::Other`).
    ExtensionsChanged,
    FileOpened,
    FileSaved,
    FilesChanged,
    EditorFocused,
    /// The caret moved in the focused editor (`Event::Other`, JSON
    /// `{path, line, col, settled}` with 0-based UTF-16 positions; `settled`
    /// marks the final position once the caret rests).
    CaretMoved,
    /// The focused editor entered a different syntax context or language (API 1.27, requires `events`).
    EditorContextChanged,
    /// Needs `events.input`.
    ActionPerformed,
    VcsChanged,
    /// Problems of the window's files changed (a language server or a report): JSON object (`Event::Other`).
    ProblemsChanged,
    /// Problems of specific files changed (API 1.26): JSON `{paths, full}` (`Event::ProblemsChangedPaths`).
    ProblemsChangedPaths,
    /// A window took the focus: when the user switches to it, when it opens, and once when the
    /// plugin subscribes (`Event::Other` `"window-focused"`; API 1.26). The invocation is the
    /// focused window's.
    WindowFocused,
    Scheduled,
    /// A project was closed (or its window closed): the project root path (`Event::ProjectClosed`).
    ProjectClosed,
    /// Paths watched with [`crate::host::watch_paths`] changed (`Event::WatchedFilesChanged`, API 1.18).
    WatchedFilesChanged,
    /// Project tree folders newly expanded, or already expanded when the plugin subscribes
    /// (`Event::Other` `"project-tree-expanded"`, a JSON array of absolute paths; API 1.21).
    ProjectTreeExpanded,
    /// A Maven or Gradle build sync finished (`Event::Other` `"build-synced"`, JSON `{tool, ok}`; API 1.23).
    BuildSynced,
    /// A Java debug session redefined classes through HotSwap (`Event::Other`
    /// `"java-classes-redefined"`, JSON `{session, config, classes, error}`; API 1.23).
    JavaClassesRedefined,
    /// An agent provider's cached usage limits changed or were cleared (`Event::Other`
    /// `"agent-limits-changed"`, JSON `{provider}`, requires `agents.limits`; API 1.24).
    AgentLimitsChanged,
    /// The native HTTP Client active environment changed (`Event::Other`
    /// `"http-environment-changed"`, JSON `{path, environment}`; requires `events`).
    HttpEnvironmentChanged,
}

impl EventKind {
    /// The name the IDE knows it by.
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
        }
    }
}

/// Stdout/stderr output delivered by `run-output` events (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutputEvent {
    pub run_id: String,
    pub config_id: Option<String>,
    pub stream: String,
    pub text: String,
}

/// Paths whose problems changed, delivered by `problems-changed-paths` events (API 1.26).
/// Read `paths` with [`crate::host::problems`]`(Some(path))`, or everything with
/// `problems(None)` when `full` is true.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemsChangedPaths {
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub full: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTextChange {
    pub from: u32,
    pub to: u32,
    pub insert: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentChanged {
    /// Relative to `project`.
    pub path: String,
    /// Root of the open project `path` is relative to (absolute). Two open projects can
    /// hold the same relative path; pass this project to `document-at`. `None` from
    /// older IDEs.
    #[serde(default)]
    pub project: Option<String>,
    pub base_version: u64,
    pub version: u64,
    pub changes: Vec<DocumentTextChange>,
}

impl DocumentChanged {
    /// Converts the wire changes to editor ranges after checking their base
    /// version and absolute UTF-16 offsets.
    pub fn text_edits(&self, document: &Document) -> Result<Vec<TextEdit>, Error> {
        if document.version != self.base_version {
            return Err(Error::Stale);
        }
        self.changes
            .iter()
            .map(|change| {
                if change.from > change.to {
                    return Err(Error::Invalid("document change has a reversed range".into()));
                }
                let start = crate::text::position_utf16(&document.text, change.from)
                    .ok_or_else(|| Error::Invalid("document change starts outside the document".into()))?;
                let end = crate::text::position_utf16(&document.text, change.to)
                    .ok_or_else(|| Error::Invalid("document change ends outside the document".into()))?;
                Ok(TextEdit { range: Range::new(start, end), text: change.insert.clone() })
            })
            .collect()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSocketReady {
    pub plugin_id: String,
    pub connection: u64,
}

/// How the user started an action; later IDEs may report more.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ActionSource {
    Keyboard,
    Menu,
    Toolbar,
    ContextMenu,
    Search,
    /// Anything else, including sources this SDK doesn't know.
    Other,
}

impl ActionSource {
    pub fn parse(name: &str) -> Self {
        match name {
            "keyboard" => Self::Keyboard,
            "menu" => Self::Menu,
            "toolbar" => Self::Toolbar,
            "context-menu" => Self::ContextMenu,
            "search" => Self::Search,
            _ => Self::Other,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionPerformed {
    /// Action id (`editor.duplicate-line`).
    pub action: String,
    pub title: String,
    pub source: ActionSource,
    /// Its keyboard shortcut, if it has one.
    pub shortcut: Option<String>,
}

/// Debounced changes in an open project, delivered with the `events` capability.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FilesChanged {
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub generation: Option<u64>,
    pub created: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
}

/// Options for [`crate::host::subscribe_paths_with_options`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SubscriptionOptions {
    pub globs: Vec<String>,
    pub debounce_ms: Option<u32>,
}

impl SubscriptionOptions {
    pub fn new(globs: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self { globs: globs.into_iter().map(Into::into).collect(), debounce_ms: None }
    }

    pub fn with_debounce_ms(mut self, debounce_ms: u32) -> Self {
        self.debounce_ms = Some(debounce_ms);
        self
    }
}

/// A workbench event (see [`crate::host::subscribe`]).
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Event {
    DocumentChanged(DocumentChanged),
    WebSocketReady(WebSocketReady),
    FileOpened(String),
    FileSaved(String),
    FilesChanged(FilesChanged),
    EditorFocused(Option<String>),
    ActionPerformed(ActionPerformed),
    /// A repository (its root) changed.
    VcsChanged(String),
    /// The `on-schedule` period elapsed.
    Scheduled,
    /// A timer set with [`crate::host::schedule`] fired (API 1.21): its id.
    Timer(String),
    /// A project was closed (or its window closed): the project root path.
    ProjectClosed(String),
    /// Paths watched with [`crate::host::watch_paths`] changed (API 1.18): absolute
    /// paths, and `project` is the project the watch belongs to.
    WatchedFilesChanged(FilesChanged),
    /// Problems of specific files changed (API 1.26). Re-read `paths` with
    /// [`crate::host::problems`]`(Some(path))`, or all problems when `full` is true.
    ProblemsChangedPaths(ProblemsChangedPaths),
    /// A kind this SDK doesn't know: its name and JSON data.
    Other {
        kind: String,
        data: String,
    },
}

/// The repository containing a project.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositoryStatus {
    pub root: String,
    /// `None` when HEAD is detached.
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Merge / rebase / cherry-pick in progress.
    pub operation: Option<String>,
    pub changed_files: u32,
}

/// Reference and credential-stripped remotes of the worktree owning a path.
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

/// What a path inside a project is, as [`crate::host::Project::stat`] reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FileKind {
    File,
    Directory,
    Symlink,
    #[default]
    Other,
}

/// Metadata of a path inside a project.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FileStat {
    pub kind: FileKind,
    /// Bytes, for a file.
    pub size: u64,
    /// Seconds since the Unix epoch; `None` when the file system does not track it.
    pub modified: Option<u64>,
}

/// A file the commit being prepared changes ([`crate::host::pending_commit`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommitChange {
    /// Absolute path of the working tree root of its repository.
    pub repository: String,
    /// Absolute path (after a rename, the new one).
    pub path: String,
    /// The path before a rename or copy.
    pub old_path: Option<String>,
    /// `added`, `modified`, `deleted`, `renamed`, `copied` or `type-changed`.
    pub status: String,
    /// The included changes in `git diff` format against HEAD; `None` for binary content.
    pub diff: Option<String>,
    /// `diff` was cut at the size limit (1 MiB for all the changes).
    pub truncated: bool,
}

/// What Commit would commit right now.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommitDraft {
    /// Changes with the message, the included changes or Amend; pass it to
    /// [`crate::host::set_commit_message`].
    pub revision: u64,
    pub message: String,
    /// The commit replaces the last one; `changes` are still against HEAD.
    pub amend: bool,
    pub changes: Vec<CommitChange>,
}

/// A range in a file.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Location {
    /// Absolute path.
    pub path: String,
    pub range: Range,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
    Info,
    Hint,
}

/// A problem in a file (see [`crate::host::publish_diagnostics`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Diagnostic {
    pub range: Range,
    pub severity: Severity,
    pub message: String,
    /// Rule or check id.
    pub code: Option<String>,
    /// The tool that found it, when not the plugin itself.
    pub source: Option<String>,
    /// Code that does nothing (shown faded).
    pub unnecessary: bool,
    /// Use of something deprecated (struck through).
    pub deprecated: bool,
    /// Other places that explain it.
    pub related: Vec<RelatedInformation>,
}

impl Diagnostic {
    pub fn new(range: Range, severity: Severity, message: impl Into<String>) -> Self {
        Self {
            range,
            severity,
            message: message.into(),
            code: None,
            source: None,
            unnecessary: false,
            deprecated: false,
            related: Vec::new(),
        }
    }

    pub fn code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }
}

/// Another place that explains a diagnostic.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelatedInformation {
    pub location: Location,
    pub message: String,
}

/// An HTTP request (see [`crate::host::fetch`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    /// `{{secret:<name>}}` in a value is filled in by the IDE.
    pub headers: Vec<(String, String)>,
    /// API 1.23 fills `{{secret:<name>}}` in UTF-8 bodies before sending.
    /// For form-urlencoded requests, each substituted value is percent-encoded.
    pub body: Option<Vec<u8>>,
    pub timeout_ms: Option<u32>,
}

impl HttpRequest {
    pub fn get(url: &str) -> Self {
        Self { method: "GET".into(), url: url.into(), ..Self::default() }
    }

    pub fn post(url: &str, body: impl Into<Vec<u8>>) -> Self {
        Self { method: "POST".into(), url: url.into(), body: Some(body.into()), ..Self::default() }
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

/// How to send an [`HttpRequest`] (API 1.28), for [`crate::host::fetch_with_options`],
/// [`crate::host::fetch_stream_with_options`] and [`crate::host::start_fetch_with_options`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct HttpOptions {
    /// On by default: redirects to destinations the grants cover are followed.
    /// When off, a `3xx` is returned as it is and its `location` is not contacted,
    /// even on the same origin.
    pub follow_redirects: bool,
}

impl Default for HttpOptions {
    fn default() -> Self {
        Self { follow_redirects: true }
    }
}

impl HttpOptions {
    pub fn follow_redirects(mut self, follow: bool) -> Self {
        self.follow_redirects = follow;
        self
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Approval of a declared executable, without exposing its path (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProgramState {
    Ready,
    NotGranted,
    /// Permission granted, but the executable was missing at grant time.
    NotApproved,
    /// The approved file changed or was removed. Review it in Settings.
    Changed,
}

/// What a process printed (see [`crate::host::run_process`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessOutput {
    /// `None` when killed by a signal.
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// A notification button invoking a command declared by this plugin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotificationAction {
    pub label: String,
    pub command: String,
    pub argument: Option<String>,
}
impl NotificationAction {
    /// A button labelled `label`, invoking the plugin command `command`.
    pub fn new(label: impl Into<String>, command: impl Into<String>) -> Self {
        Self { label: label.into(), command: command.into(), argument: None }
    }
    /// Passes this text to the command when selected.
    pub fn argument(mut self, argument: impl Into<String>) -> Self {
        self.argument = Some(argument.into());
        self
    }
}

impl Event {
    /// Decodes additive events while preserving unknown or malformed payloads.
    pub fn from_other(kind: String, data: String) -> Self {
        if kind == "document-changed"
            && let Ok(change) = serde_json::from_str(&data)
        {
            return Self::DocumentChanged(change);
        }
        if kind == "websocket-ready"
            && let Ok(ready) = serde_json::from_str(&data)
        {
            return Self::WebSocketReady(ready);
        }
        if kind == "files-changed"
            && let Ok(batch) = serde_json::from_str(&data)
        {
            return Self::FilesChanged(batch);
        }
        if kind == "project-closed"
            && let Ok(root) = serde_json::from_str(&data)
        {
            return Self::ProjectClosed(root);
        }
        if kind == "watched-files-changed"
            && let Ok(batch) = serde_json::from_str(&data)
        {
            return Self::WatchedFilesChanged(batch);
        }
        if kind == "timer"
            && let Ok(id) = serde_json::from_str(&data)
        {
            return Self::Timer(id);
        }
        if kind == "problems-changed-paths"
            && let Ok(change) = serde_json::from_str(&data)
        {
            return Self::ProblemsChangedPaths(change);
        }
        Self::Other { kind, data }
    }
}

/// An editor in the invoking window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenEditor {
    pub path: String,
    pub language: String,
    pub dirty: bool,
    pub active: bool,
}
/// Find in Files options. Include and exclude are project-relative globs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TextQuery {
    pub pattern: String,
    pub regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}
/// A text search match with zero-based UTF-16 coordinates.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextMatch {
    pub location: Location,
    pub line: String,
}
/// Bounded text search result.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TextSearch {
    pub matches: Vec<TextMatch>,
    pub limit_hit: bool,
}
/// A file's Problems view diagnostics from one source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileProblems {
    pub path: String,
    pub source: String,
    pub diagnostics: Vec<Diagnostic>,
}
/// An editor annotation. Styles are fixed theme-token names; unknown names are ignored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decoration {
    pub range: Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
}
/// An editor annotation whose hover is rendered as Markdown (API 1.16).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarkdownDecoration {
    pub range: Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
    pub markdown_hover: Option<String>,
}
/// An editor decoration's own colors (API 1.17): `#rrggbb` or `#rrggbbaa`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DecorationColors {
    pub foreground: Option<String>,
    pub background: Option<String>,
}
/// An editor annotation with its own colors (API 1.17). `style` may be empty when `colors` are set;
/// otherwise it is a palette name and the colors paint over it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StyledDecoration {
    pub range: Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
    pub markdown_hover: Option<String>,
    pub colors: Option<DecorationColors>,
}
/// A short label drawn over the text at `position` (API 1.25), for jump labels such as
/// EasyMotion's: it covers the characters under it rather than pushing them aside.
/// `text` is one line of 1-8 characters; absent colors keep the label's accent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlineLabel {
    pub position: Position,
    pub text: String,
    pub colors: Option<DecorationColors>,
}
/// Font family of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecorationFontFamily {
    /// The editor's configured font family.
    Editor,
    /// The monospace font family.
    Monospace,
    /// The UI font family.
    Ui,
}
/// Font weight of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecorationFontWeight {
    Normal,
    Medium,
    Semibold,
    Bold,
}
/// Font style of a decoration (API 1.26).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecorationFontStyle {
    Normal,
    Italic,
}
/// Typography override of an editor decoration (API 1.26). Unset dimensions keep
/// the decoration's normal styling.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DecorationFont {
    pub family: Option<DecorationFontFamily>,
    /// Percentage of the editor font size, 50-200.
    pub size_percent: Option<u16>,
    pub weight: Option<DecorationFontWeight>,
    pub style: Option<DecorationFontStyle>,
}
/// An editor annotation with typography overrides (API 1.26).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FontDecoration {
    pub range: Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
    pub markdown_hover: Option<String>,
    pub colors: Option<DecorationColors>,
    pub actions: Vec<CardAction>,
    pub font: Option<DecorationFont>,
}
/// An inline label with typography overrides (API 1.26).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FontInlineLabel {
    pub position: Position,
    pub text: String,
    pub colors: Option<DecorationColors>,
    pub font: Option<DecorationFont>,
}
/// A hover-card action button (API 1.21): runs one of this plugin's declared commands
/// as if the user ran it from Find Action, then closes the card. No new capability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardAction {
    pub icon: Option<String>,
    pub label: String,
    pub tooltip: Option<String>,
    pub command: String,
    pub argument: Option<String>,
}
/// A plugin banner above a file's text editors (API 1.27).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EditorNotice {
    pub level: String,
    pub text: String,
    pub icon: Option<String>,
    pub actions: Vec<CardAction>,
}
/// An editor annotation with its own colors and hover-card actions (API 1.21).
/// Like [`StyledDecoration`], with buttons rendered on the Markdown hover card.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionableDecoration {
    pub range: Range,
    pub style: String,
    pub hover: Option<String>,
    pub after: Option<String>,
    pub markdown_hover: Option<String>,
    pub colors: Option<DecorationColors>,
    pub actions: Vec<CardAction>,
}
/// A recorded native session to continue as a fork (API 1.21). The host validates it and
/// builds the fork invocation itself, like `fork_agent_session`; a plugin never puts
/// tokens on an agent's command line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordedSession {
    pub session_id: String,
    pub cwd: String,
}
/// A new task a plugin starts (API 1.21). The host does NOT send the prompt: the task opens
/// in the Agents window with the provider selected and the prompt in its message field,
/// focused, for the user to review and send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewTask {
    pub provider: String,
    pub prompt: String,
    pub fork: Option<RecordedSession>,
}
/// One usage-limit window reported by an agent (API 1.24).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageLimit {
    pub window: String,
    pub used_percent: f64,
    pub resets_ms: Option<f64>,
}
/// Payload delivered by `agent-limits-changed` events (API 1.24).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimitsChangedEvent {
    pub provider: String,
}
/// Payload delivered by `http-environment-changed` events.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpEnvironmentChangedEvent {
    pub path: String,
    pub environment: Option<String>,
}
/// A fresh, read-only observation of the invoking window's system input source (API 1.26).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputMethodSnapshot {
    /// Opaque, platform-specific identifier; never interpret this as a language code.
    pub source_id: String,
    /// A language tag, when supplied by the operating system.
    pub language: Option<String>,
    /// OS-reported IME open/closed state. Unknown on platforms without a corresponding flag.
    pub ime_open: Option<bool>,
}

/// Payload delivered by `input-method-changed` events (API 1.25).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputMethodChangedEvent {
    /// `CN` while a Chinese layout's IME is open, `EN` otherwise.
    pub language: String,
    /// Active keyboard layout, as 8 hex digits of its Win32 HKL value.
    pub hkl: String,
    /// Whether the IME is open.
    pub ime_open: bool,
}
/// A project-tree annotation. Badge is at most two Unicode characters.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileDecoration {
    pub badge: Option<String>,
    pub style: String,
    pub tooltip: Option<String>,
}
/// Repository history metadata. Date is Unix seconds.
#[derive(Clone, Debug, PartialEq, Eq)]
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
/// Attribution for a zero-based document line. Date is Unix seconds.
#[derive(Clone, Debug, PartialEq, Eq)]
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
    /// Part of the resolved graph.
    Resolved,
    /// Another version won: `version` is the winner, `requested_version` what this occurrence asked for.
    OmittedForConflict,
    /// Listed with its dependencies elsewhere in the graph; its children are not repeated.
    OmittedForDuplicate,
    /// Dependency management (a BOM, a platform, a constraint) supplies the version.
    VersionManaged,
}

/// One occurrence in a build's flat dependency graph ([`crate::Project::build_dependencies`]).
/// Each module is a root (`parent` is `None`, `scope` is empty) with its direct
/// dependencies under it; walk `parent` up to see why an artifact is there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyNode {
    /// Empty for a Gradle project of the build.
    pub group: String,
    /// Artifact id, or a Gradle project's path (`:core`).
    pub artifact: String,
    /// The version in use; empty for a Gradle project of the build or one Gradle could not resolve.
    pub version: String,
    /// Maven scope, or the Gradle configuration (`runtimeClasspath`).
    pub scope: String,
    pub status: DependencyStatus,
    /// What this occurrence asked for, when it differs from `version`.
    pub requested_version: Option<String>,
    /// Index of the occurrence bringing this one in.
    pub parent: Option<u32>,
}

/// One installed interpreter, JDK, or toolchain returned by [`crate::Project::sdks`] (API 1.21).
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

/// Project Structure a plugin contributes with [`crate::Project::set_structure`] (API 1.24):
/// project-relative, `/`-separated folders, libraries and module JDKs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProjectStructure {
    pub source_roots: Vec<String>,
    pub test_roots: Vec<String>,
    pub resource_roots: Vec<String>,
    pub test_resource_roots: Vec<String>,
    pub excluded: Vec<String>,
    pub libraries: Vec<StructureLibrary>,
    pub modules: Vec<StructureModule>,
}

/// Script libraries a plugin contributes with [`crate::Project::set_script_libraries`]
/// (API 1.26): what JavaScript and TypeScript code without a `tsconfig.json` /
/// `jsconfig.json` knows beyond its own files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScriptLibraries {
    /// Absolute paths of `.d.ts` / `.js` files the plugin may read, at most 1,000.
    pub files: Vec<String>,
    /// TypeScript's own libraries as in `compilerOptions.lib` (`ES2020`, `DOM`). Empty keeps
    /// the default, which includes the DOM.
    pub lib: Vec<String>,
    /// Files without `import` / `export` share one global scope.
    pub shared_globals: bool,
}

/// A library of a [`ProjectStructure`]: jars or class folders with their sources.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureLibrary {
    /// Unique within the contribution.
    pub name: String,
    /// Absolute or project-relative jars or class folders.
    pub classes: Vec<String>,
    pub sources: Vec<String>,
    pub javadocs: Vec<String>,
    /// `compile` (also when empty), `test`, `runtime` or `provided`.
    pub scope: String,
}

/// A module's JDK and language level in a [`ProjectStructure`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureModule {
    /// The module folder relative to the project root; `.` for the root.
    pub path: String,
    /// A JDK path [`crate::Project::sdks`] lists for `jdk`.
    pub jdk: Option<String>,
    pub language_level: Option<String>,
    /// What the module depends on, in classpath order.
    pub dependencies: Vec<StructureDependency>,
}

/// A dependency of a [`StructureModule`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StructureDependency {
    /// `module` (`target` is another module's path) or `library` (`target` is a library name).
    pub kind: String,
    pub target: String,
    /// `compile` (also when empty), `test`, `runtime` or `provided`.
    pub scope: String,
    /// Whether modules depending on this one see it too.
    pub exported: bool,
}

/// Origin of an artifact returned by [`crate::Project::artifacts`] (API 1.21).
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

/// One deployable WAR module or Project Structure › Artifacts definition returned by
/// [`crate::Project::artifacts`] (API 1.21).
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

/// A Maven module in a project's build model ([`crate::Project::maven_projects`], API 1.23).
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

/// One occurrence in a Maven module's dependency tree ([`crate::Project::maven_dependencies`], API 1.23).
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

/// Options for running, debugging, or saving a Maven goal ([`crate::host::run_maven`], API 1.23).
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

/// Identifies a table in an already connected project data source (API 1.20).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseTableRef {
    pub source_id: String,
    pub catalog: Option<String>,
    pub schema: String,
    pub table: String,
}
/// Read-only column metadata. No row values or connection settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub primary_key: bool,
    pub comment: Option<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseIndex {
    pub name: String,
    pub unique: bool,
    pub columns: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseForeignKey {
    pub columns: Vec<String>,
    pub referenced_schema: String,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseTableSchema {
    pub comment: Option<String>,
    pub columns: Vec<DatabaseColumn>,
    pub indexes: Vec<DatabaseIndex>,
    pub foreign_keys: Vec<DatabaseForeignKey>,
}
/// A branch selected inside a Git menu. `full_ref` includes the Git namespace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitActionBranch {
    pub name: String,
    pub full_ref: String,
    pub remote: bool,
}

/// The Git menu's repository and branch selection when a command was invoked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitActionContext {
    pub repositories: Vec<String>,
    pub branch: Option<GitActionBranch>,
}

/// A Git commit selected when a `git.log.context` command was invoked (API 1.26).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitActionCommit {
    pub repository: String,
    pub hash: String,
    pub subject: String,
}

/// A native comparison of two full commit object IDs in a Git repository.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevisionComparison {
    pub repository: String,
    pub left: String,
    pub right: String,
    pub left_label: Option<String>,
    pub right_label: Option<String>,
}

/// Non-secret identity of an already-connected project data source (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedDataSource {
    pub source_id: String,
    pub name: String,
    pub driver: String,
    pub database: Option<String>,
}
/// Summary of a table or view inside a connected schema (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseTableSummary {
    pub name: String,
    pub kind: String,
    pub comment: Option<String>,
}
/// Column metadata returned by [`Project::database_execute_query`](crate::Project::database_execute_query) (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseQueryColumn {
    pub name: String,
    pub type_name: String,
}
/// Bounded result of executing SQL against an already-connected project source (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseQueryResult {
    pub columns: Vec<DatabaseQueryColumn>,
    pub rows: Vec<Vec<Option<String>>>,
    pub affected: Option<u64>,
    pub has_more: bool,
    pub elapsed_ms: u64,
}

/// Authentication method configured for a saved SSH host (API 1.28).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshAuthKind {
    Password,
    KeyPair,
    #[default]
    OpenSsh,
}

/// Non-secret summary of a saved SSH configuration (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostInfo {
    pub id: String,
    pub name: String,
    pub label: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub auth: SshAuthKind,
    pub start_directory: String,
    pub has_proxy: bool,
}

/// Metadata of a remote file or directory over SFTP (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemoteEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: Option<u32>,
    pub permissions: String,
}

/// Request to upload a local file over SFTP to a saved SSH host (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshUploadRequest {
    pub host_id: String,
    pub local_path: String,
    pub remote_path: String,
    pub preserve_mtime: bool,
    pub timeout_ms: Option<u32>,
}

/// Request to download a remote file over SFTP to a local path (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshDownloadRequest {
    pub host_id: String,
    pub remote_path: String,
    pub local_path: String,
    pub timeout_ms: Option<u32>,
}

/// Result of an SFTP upload or download (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTransferResult {
    pub remote_path: String,
    pub bytes: u64,
    pub elapsed_ms: u64,
}

/// Request to execute a command on a saved SSH host (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecRequest {
    pub host_id: String,
    pub command: String,
    pub cwd: Option<String>,
    pub stdin: Option<Vec<u8>>,
    pub timeout_ms: Option<u32>,
    pub raw: bool,
}

/// Bounded result of executing a command on a saved SSH host (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecResult {
    pub exit_code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_ide_uses() {
        assert_eq!(EventKind::ActionPerformed.name(), "action-performed");
        assert_eq!(EventKind::ProblemsChangedPaths.name(), "problems-changed-paths");
        assert_eq!(EventKind::WindowFocused.name(), "window-focused");
        assert_eq!(ActionSource::parse("context-menu"), ActionSource::ContextMenu);
        assert_eq!(ActionSource::parse("pen"), ActionSource::Other, "a source of a newer IDE");
        let d = Diagnostic::new(Range::default(), Severity::Hint, "m").code("c");
        assert_eq!((d.code.as_deref(), d.unnecessary, d.related.len()), (Some("c"), false, 0));
    }

    #[test]
    fn decodes_document_and_websocket_events() {
        let change = Event::from_other(
            "document-changed".into(),
            r#"{"path":"/p/a.rs","baseVersion":7,"version":8,"changes":[{"from":1,"to":2,"insert":"x"}]}"#.into(),
        );
        assert!(matches!(change, Event::DocumentChanged(DocumentChanged { base_version: 7, project: None, .. })));
        let change = Event::from_other(
            "document-changed".into(),
            r#"{"path":"a.rs","project":"/p","baseVersion":7,"version":8,"changes":[]}"#.into(),
        );
        assert!(matches!(change, Event::DocumentChanged(DocumentChanged { project: Some(ref p), .. }) if p == "/p"));
        let ready = Event::from_other("websocket-ready".into(), r#"{"pluginId":"collab","connection":42}"#.into());
        assert_eq!(ready, Event::WebSocketReady(WebSocketReady { plugin_id: "collab".into(), connection: 42 }));
        let problems =
            Event::from_other("problems-changed-paths".into(), r#"{"paths":["/p/a.rs"],"full":false}"#.into());
        assert_eq!(
            problems,
            Event::ProblemsChangedPaths(ProblemsChangedPaths { paths: vec!["/p/a.rs".into()], full: false })
        );
        let malformed = Event::from_other("problems-changed-paths".into(), "{".into());
        assert!(matches!(malformed, Event::Other { ref kind, .. } if kind == "problems-changed-paths"));

        let document = Document { version: 7, text: "a😀b".into() };
        let change = DocumentChanged {
            path: "/p/a.rs".into(),
            project: None,
            base_version: 7,
            version: 8,
            changes: vec![DocumentTextChange { from: 1, to: 3, insert: "x".into() }],
        };
        assert_eq!(
            change.text_edits(&document).unwrap(),
            [TextEdit { range: Range::new(Position::new(0, 1), Position::new(0, 3)), text: "x".into() }]
        );
    }
}

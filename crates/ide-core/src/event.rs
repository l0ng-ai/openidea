//! The backend → UI event bus.
//!
//! Feature crates emit through an [`EventSink`]; `src-tauri` implements it by
//! forwarding to the webview as the single `ide://event` Tauri event. High
//! volume streams (terminal bytes, search hits, process output) do *not* use
//! this bus; they use per-request `tauri::ipc::Channel`s.

use crate::{DebugSessionId, Diagnostic, DocId, RunId, ServerId, TaskId, TerminalId, TextChange};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::sync::Arc;

/// Identifies the exact version the user can choose to overwrite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentConflict {
    pub server: String,
    pub path: crate::IpcPath,
    pub remote_path: String,
    pub version: String,
}

/// The file-parsing pass that the user can pause or resume.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
pub struct IndexScan {
    pub id: TaskId,
    pub paused: bool,
}

/// A Compose animation tracked by `PreviewAnimationClock` during an active Android Preview session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewAnimationItem {
    pub id: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub states: Vec<String>,
}

/// The execution target recorded with an MCP agent run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum McpAgentRunTarget {
    Host,
    Container { id: String },
}

/// What a built-in MCP tool asks the project window for. `AgentRun` runs `command` (a shell
/// line) in the Run tool window's agent tab `name`, on pipes, answered once the process
/// started or failed to. `RunConfiguration` starts a run configuration (a serialized
/// `RunConfig`, its before launch tasks already done) in the Run tool window as the user's
/// Run would, answered the same way. `DebugConfiguration` does the same in Debug mode, so
/// the window's own Debug action builds the launch. `Breakpoints` replaces the window's
/// breakpoints, which the editor owns, persists and mirrors to the backend.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum McpUiRequest {
    Confirm {
        client: String,
        tool: String,
        subject: String,
        project: String,
        detail: Option<String>,
        /// The project is served without a window: the request shows in another project's window,
        /// which names it and keeps the keyboard focus where it is.
        #[serde(default)]
        background: bool,
    },
    OpenFile {
        path: crate::IpcPath,
        line: Option<u32>,
        column: Option<u32>,
        /// 1-based end of the range to select, exclusive; the window and the host may be of
        /// different builds in remote development, so the newer fields default.
        #[serde(default)]
        end_line: Option<u32>,
        #[serde(default)]
        end_column: Option<u32>,
        /// `None` preserves agent focus and otherwise focuses the editor.
        #[serde(default)]
        focus: Option<bool>,
        /// `None` opens a regular tab.
        #[serde(default)]
        preview: Option<bool>,
    },
    AgentRun {
        name: String,
        command: String,
        cwd: crate::IpcPath,
        env: BTreeMap<String, String>,
        target: McpAgentRunTarget,
    },
    RunConfiguration {
        #[specta(type = specta_typescript::Unknown)]
        config: serde_json::Value,
    },
    /// Start a run configuration in Debug mode as the IDE's Debug action would.
    DebugConfiguration {
        #[specta(type = specta_typescript::Unknown)]
        config: serde_json::Value,
    },
    /// The run points of a file (the gutter's Run icons), or the one at `line` (1-based), answered
    /// with a JSON array of `{ line, elementText, config }`.
    RunPoints { path: crate::IpcPath, text: String, line: Option<u32> },
    /// Sets one line breakpoint in the window's own list, by absolute editor path. The window
    /// applies the edit to its current list, so a user's pending edit is not overwritten.
    SetBreakpoint { path: String, breakpoint: McpBreakpoint },
    /// Removes breakpoints from the window's own list. With no path, removes every line
    /// breakpoint; with a path but no line, removes all of that file's breakpoints.
    RemoveBreakpoints { path: Option<String>, line: Option<u32> },
    /// Shows an edit an agent wants to make in the diff viewer, with Accept and Reject. The agent
    /// writes the file itself. `old_text` is `None` for a new file.
    ReviewEdit { path: crate::IpcPath, old_text: Option<String>, new_text: String },
    /// Flushes the editor's pending breakpoint syncs before an agent reads the backend list.
    FlushBreakpoints,
}

/// A line breakpoint in an MCP request, with a 1-based line like every other MCP tool.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpBreakpoint {
    pub line: u32,
    pub enabled: bool,
    pub condition: Option<String>,
    pub hit_condition: Option<String>,
    pub log_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum IdeEvent {
    /// Project data source settings changed; reload the Database tree.
    DbSourcesChanged,
    /// A Python run saved a matplotlib figure for the Plots tool window (a PNG file).
    PlotAdded {
        path: String,
    },
    McpRequest {
        id: u32,
        request: McpUiRequest,
    },
    McpRequestClosed {
        id: u32,
    },
    /// Agents go without an external MCP server until the user signs in to it again.
    McpSignInExpired {
        /// The id of the server in Settings.
        id: String,
        name: String,
    },
    /// Project window membership or selection changed.
    WindowGroupsChanged,
    /// A project was loaded or unloaded for the MCP server without a window of its own.
    McpBackgroundProjectsChanged,
    /// A phone paired with this desktop, connected, disconnected or was removed.
    MobileDevicesChanged,
    /// The user signed in to or out of their OpenIDEA account.
    AccountChanged,
    /// The list of remote hosts paired with this desktop over iroh P2P changed.
    IrohHostsChanged,
    /// The embedded web server started or stopped (any window may show its state).
    WebServerStatusChanged,
    /// Agent automations, run history, or session schedules changed on the host.
    AutomationsChanged,
    /// A window entered or left full screen, itself or as a member of a full-screen window group.
    WindowFullscreenChanged,
    /// This remote window's connection ended or another window took over the session.
    RemoteConnectionLost {
        host: String,
        #[serde(default)]
        taken_over: bool,
        /// Plain-language explanation when a dev container exited from the OOM killer (`OOMKilled` / exit 137).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        oom_message: Option<String>,
        /// Local configuration file (`devcontainer.json` or Compose file) that sets the container's limit.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        oom_config_path: Option<String>,
    },
    ProjectTrustChanged {
        root: crate::IpcPath,
        trusted: bool,
    },
    /// Trust decisions changed: the files open without a project may have gained or lost it.
    FileTrustChanged,
    /// What the project's Android SDK is, or what it lacks, may have changed (Settings › Android).
    AndroidSdkChanged {
        root: crate::IpcPath,
    },
    /// A Compose animation was subscribed or unsubscribed in an active Android Preview session.
    AndroidPreviewAnimation {
        root: crate::IpcPath,
        subscribed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        animation: Option<AndroidPreviewAnimationItem>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        animation_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        max_duration_ms: Option<u64>,
    },
    /// The project's direnv environment (`.envrc`) could not be loaded, or a file it is read
    /// from changed and it can be reloaded.
    Direnv {
        root: crate::IpcPath,
        status: DirenvStatus,
    },
    /// The project's `flutter daemon` changed state, or a device came or went.
    FlutterDevices {
        list: FlutterDeviceList,
    },
    /// The Unity Editor that has the project open started, stopped, or changed state.
    UnityEditor {
        state: UnityEditorState,
    },
    /// The running Unity Editor's com.unity.pipeline service changed state.
    UnityPipeline {
        state: UnityPipelineState,
    },
    /// The Unity Test Runner's current run started, progressed or finished.
    UnityTests {
        run: UnityTestRun,
    },
    /// New output captured from the running Unity Editor's Console.
    UnityConsole {
        entries: Vec<UnityConsoleEntry>,
    },
    /// Files or directories changed on disk (after debouncing, ignore rules applied).
    FsChanged {
        created: Vec<crate::IpcPath>,
        modified: Vec<crate::IpcPath>,
        removed: Vec<crate::IpcPath>,
        /// Subtrees whose ignore rules changed, after the matchers were rebuilt.
        #[serde(default)]
        #[specta(optional)]
        ignore_rules: Vec<crate::IpcPath>,
    },
    /// Excluded or ignored folders whose contents changed; they stay out of `FsChanged`.
    ExcludedDirsChanged {
        dirs: Vec<crate::IpcPath>,
    },
    /// The backend changed a document (reload from disk, formatting, refactoring).
    /// The UI applies `changes` on top of `base_version`, yielding `version`.
    DocPatched {
        doc: DocId,
        base_version: u32,
        version: u32,
        changes: Vec<TextChange>,
        /// Part of a grouped transaction; the editor must not record a file-local undo.
        #[serde(default)]
        #[specta(optional)]
        workspace_edit: bool,
    },
    /// A document's dirty flag changed (saved / modified externally).
    DocDirty {
        doc: DocId,
        dirty: bool,
        /// Text version when this transition occurred, including when it was saved.
        version: u32,
    },
    /// An open document's file changed on disk while the buffer had unsaved changes. The buffer
    /// keeps them (autosave leaves the file alone); the UI offers to load the disk version.
    DocDiskConflict {
        doc: DocId,
        path: String,
        /// The file no longer exists: saving recreates it, and there is nothing to load.
        deleted: bool,
    },
    /// A complete workspace edit can be undone as one operation.
    WorkspaceEditApplied {
        id: u32,
        paths: Vec<crate::IpcPath>,
        /// Files the edit renamed, as the edit named them: editors open on them follow.
        moves: Vec<crate::FileMove>,
        /// Made by an agent through the MCP server's tools: undoable like a refactoring, but
        /// not announced as one.
        by_agent: bool,
    },
    /// An open document's language changed (Settings › File Types, Override File
    /// Type), or its UI mode (a framework's root marker appeared or went).
    DocLanguage {
        doc: DocId,
        language: crate::LanguageId,
        /// See `DocumentInfo::ui_mode`.
        ui_mode: Option<String>,
    },
    /// A reload from disk changed an open document's encoding, BOM or line ending (the file
    /// was rewritten by another program), which the editor only learns when it opens.
    DocEncoding {
        doc: DocId,
        encoding: String,
        has_bom: bool,
        /// A `LineEnding` in its serialized form: `lf`, `crLf` or `cr`.
        line_ending: String,
    },
    /// An open file was made read-only or writable outside the IDE (`chmod`, a VCS sync), which
    /// the editor only reads when it opens the file.
    DocReadOnly {
        doc: DocId,
        read_only: bool,
    },
    /// Full replacement of diagnostics for one file from one producer.
    Diagnostics {
        path: crate::IpcPath,
        source: String,
        items: Vec<Diagnostic>,
    },
    /// Progress of a background task; `fraction` is `None` when indeterminate.
    Task {
        id: TaskId,
        title: String,
        message: Option<String>,
        fraction: Option<f32>,
        done: bool,
        /// The UI may stop it with `cancel_task(id)` (see [`crate::task`]).
        cancellable: bool,
    },
    /// A background clone/checkout finished after its dialog closed.
    CloneFinished {
        request: crate::RequestId,
        dest: crate::IpcPath,
        vcs: String,
        error: Option<String>,
        cancelled: bool,
    },
    /// Project indexing state changed (dumb mode on/off).
    IndexState {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scan: Option<IndexScan>,
        indexing: bool,
        files: u32,
        symbols: u32,
    },
    /// Git status / branch information should be refreshed.
    VcsChanged {
        root: crate::IpcPath,
    },
    /// A mailmap of the repository at `root` changed: the Log shows other authors for the same
    /// commits and its User filter matches others.
    MailmapChanged {
        root: crate::IpcPath,
    },
    /// The Git Log's Branch and Paths filters were set (by an MCP tool); the window of the
    /// project at `root` replaces each filter it is given and keeps the others.
    VcsLogFilterChanged {
        root: crate::IpcPath,
        /// Branch names; an empty list shows every branch.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        branches: Option<Vec<String>>,
        /// Repository roots or file/directory paths of the Paths filter; an empty list clears it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        paths: Option<Vec<crate::IpcPath>>,
    },
    LanguageServer {
        server: ServerId,
        name: String,
        /// What the user sees as the server when another program serves in its place.
        #[serde(default)]
        #[specta(optional)]
        label: Option<String>,
        status: ServerStatus,
        message: Option<String>,
    },
    /// The desktop can inspect the current grant and offer a review if the file changed.
    PluginServerLaunchFailed {
        plugin_id: String,
        program: String,
    },
    /// A running server lacks a capability; the UI offers the managed tool as a replacement.
    LanguageServerWarning {
        name: String,
        message: String,
        install_tool: String,
    },
    /// A stopped language server left the project's list (disabled in settings, or a
    /// fallback that a preferred server took over from again).
    LanguageServerRemoved {
        server: ServerId,
    },
    /// A language server asked clients to re-request one kind of data for its
    /// open documents (`workspace/inlayHint/refresh`, …), e.g. after indexing.
    LspRefresh {
        server: ServerId,
        kind: LspRefreshKind,
    },
    /// A language server asked the user to choose an action, e.g. Dart's
    /// "Renamed field will be invisible in …" warning during a rename. Answered
    /// with `lsp_message_request_answer`; the server cancels if we reply null.
    LspMessageRequest {
        id: u32,
        server: String,
        message: String,
        actions: Vec<String>,
    },
    /// A language server asked to show a document (`window/showDocument`), e.g. the
    /// expansion file of sourcekit-lsp's Expand Macro. `path` is set for a file to open in
    /// an editor, at `selection` when given; without it `uri` is a web link for the browser.
    LspShowDocument {
        uri: String,
        path: Option<crate::IpcPath>,
        selection: Option<crate::Range>,
        take_focus: bool,
    },
    /// The request was answered or timed out; every window drops its dialog.
    LspMessageRequestDone {
        id: u32,
    },
    /// Another window of the project opened a terminal: this one shows it too.
    TerminalOpened {
        terminal: TerminalId,
        title: String,
    },
    TerminalExited {
        terminal: TerminalId,
        code: Option<i32>,
    },
    RunExited {
        run: RunId,
        code: Option<i32>,
    },
    Debug {
        session: DebugSessionId,
        event: DebugEvent,
    },
    DeploymentConflicts {
        conflicts: Vec<DeploymentConflict>,
    },
    Notify {
        level: NotifyLevel,
        title: String,
        body: Option<String>,
    },
    /// A setting was written (any window); the windows it concerns (all for a
    /// global value, the project's for a project value) re-read their effective settings.
    SettingsChanged {
        key: String,
    },
    UpdateStatusChanged {
        status: crate::updates::UpdateStatus,
    },
    UpdateAvailable {
        update: crate::updates::UpdateInfo,
    },
    /// The project's source / test / resource / excluded roots changed (build files
    /// changed or folders were marked); the UI re-reads them with `project_roots`.
    ProjectRootsChanged {
        root: crate::IpcPath,
    },
    /// A child process (`ssh`, `git`) asks for a credential; answered with `ssh_askpass_answer`.
    Askpass {
        id: u64,
        prompt: String,
        kind: AskpassKind,
        /// The dialog offers "Remember" for the answer (git HTTPS passwords).
        remember: bool,
    },
    /// Prompt `id` was answered (in any window) or gave up.
    AskpassDone {
        id: u64,
    },
    /// Ask each project for matching handlers without running plugin code.
    UrlApiProbe {
        id: u64,
        root: crate::IpcPath,
        url: String,
    },
    /// Choose one (project root, handler) pair for this link, or cancel.
    UrlApiConfirm {
        id: u64,
        url: String,
        choices: Vec<(crate::IpcPath, String)>,
    },
    UrlApiConfirmDone {
        id: u64,
    },
    /// An external `/api/file` request asks the target project window to confirm opening a file;
    /// answered with `web_file_api_confirm`.
    FileApiConfirm {
        id: u64,
        source: String,
        path: crate::IpcPath,
        line: Option<u32>,
    },
    /// File-open confirmation prompt `id` was answered or cancelled.
    FileApiConfirmDone {
        id: u64,
    },
    /// The kernel of an open notebook changed state (`starting`, `idle`, `busy`,
    /// `dead`); `message` says why it failed to start or died.
    NotebookKernel {
        /// Backend document incarnation; stale queued events cannot target a reopen.
        id: String,
        path: crate::IpcPath,
        state: String,
        message: Option<String>,
    },
}

/// What an askpass prompt asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AskpassKind {
    /// Password or passphrase: hidden input.
    Secret,
    /// User name: visible input.
    Text,
    /// Yes / no (an unknown host key); answered with `yes` or `no`.
    Confirm,
    /// Allow / Don't Allow (a dev container's use of Git logins); answered with `yes` or `no`.
    Allow,
}

/// A target `flutter run -d <id>` can name, or an Android device adb sees but Flutter can't use yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FlutterDevice {
    pub id: String,
    pub name: String,
    /// `android`, `ios`, `macos`, `web`, …
    pub platform_type: Option<String>,
    /// `mobile`, `desktop` or `web`.
    pub category: Option<String>,
    pub emulator: bool,
    /// The adb state keeping it from being used (`unauthorized`, `offline`, …).
    pub unavailable: Option<String>,
    /// The [`FlutterEmulator`] it runs on: an AVD name, or `apple_ios_simulator`.
    #[serde(default)]
    #[specta(optional)]
    pub emulator_id: Option<String>,
}

/// An Android emulator (AVD) or the iOS Simulator that `flutter emulators --launch` can start.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FlutterEmulator {
    pub id: String,
    pub name: String,
    /// `android` or `ios`.
    pub platform_type: Option<String>,
}

/// See [`FlutterDeviceList`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FlutterDaemonStatus {
    #[default]
    Stopped,
    /// Started; the first device discovery has not finished.
    Starting,
    Ready,
    /// No `flutter` executable on the search path.
    NotInstalled,
    /// The daemon could not start or exited: what it printed last. It is not restarted on its own.
    Failed {
        message: String,
    },
}

/// The project's Flutter devices, best default first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FlutterDeviceList {
    pub status: FlutterDaemonStatus,
    pub devices: Vec<FlutterDevice>,
    /// The emulators that no listed device runs on.
    #[serde(default)]
    #[specta(optional)]
    pub emulators: Vec<FlutterEmulator>,
}

/// The connection to the Unity Editor that has the project open (its OpenIDEA package answers).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UnityEditorState {
    /// No Unity Editor has the project open.
    #[default]
    NotRunning,
    /// Unity runs without an answer: no package, an older one, or another script editor selected.
    NotConnected,
    /// Unity answered a moment ago: it reloads scripts, enters Play mode or is busy.
    Reconnecting,
    Connected {
        playing: bool,
        paused: bool,
        compiling: bool,
        /// The scripts don't compile, so Unity refuses to enter Play mode.
        compile_errors: bool,
    },
}

/// Unity Editor play mode, as the pipeline service reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityPlayMode {
    #[default]
    Stopped,
    Playing,
    Paused,
}

/// The running Unity Editor's com.unity.pipeline service for the project.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UnityPipelineState {
    /// No pipeline service answers for this project.
    #[default]
    NotConnected,
    /// The service answered before and is restarting or reloading the domain.
    Reconnecting,
    Connected {
        play_mode: UnityPlayMode,
        compiling: bool,
        /// Unity is reloading the editor domain after compiling or entering Play mode.
        domain_reload: bool,
    },
}

/// The outcome of a Recompile Scripts command sent through the pipeline service.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UnityRecompileResult {
    Completed,
    UpToDate,
    Failed {
        /// Number of compiler errors Unity reported.
        errors: u32,
    },
}

/// Which Unity Editor view to capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityScreenshotView {
    Game,
    Scene,
}

/// A Unity Editor screenshot stored in the IDE-managed temporary folder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityScreenshot {
    pub view: UnityScreenshotView,
    pub path: crate::IpcPath,
    pub width: u32,
    pub height: u32,
}

/// Which Unity test suite to run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityTestMode {
    EditMode,
    PlayMode,
}

/// A single Unity test's outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityTestOutcome {
    Passed,
    Failed,
    Skipped,
    Inconclusive,
}

/// Aggregate counts for a Unity test run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityTestSummary {
    pub total: u32,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub inconclusive: u32,
}

/// A source location reported for a Unity test failure.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityTestLocation {
    pub file: String,
    pub line: u32,
    pub column: u32,
}

/// The result of one Unity test.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityTestCase {
    pub full_name: String,
    pub status: UnityTestOutcome,
    pub duration_ms: u64,
    pub message: Option<String>,
    pub stack_trace: Option<String>,
    pub location: Option<UnityTestLocation>,
}

/// The lifecycle state of a Unity test run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityTestRunStatus {
    Running,
    Completed,
    Cancelled,
    Failed,
}

/// A snapshot of the current or last Unity test run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityTestRun {
    pub mode: UnityTestMode,
    pub filter: Option<String>,
    pub status: UnityTestRunStatus,
    pub summary: UnityTestSummary,
    pub results: Vec<UnityTestCase>,
    pub duration_ms: u64,
    pub message: Option<String>,
}

/// The severity of a captured Unity Editor Console entry.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityConsoleLevel {
    #[default]
    Log,
    Warning,
    Error,
}

/// A workspace source location parsed from a Unity Console stack trace or log message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityConsoleLocation {
    pub file: String,
    pub line: u32,
    pub column: u32,
}

/// One entry captured from the Unity Editor Console.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityConsoleEntry {
    /// Unity's console sequence number; repeated polls of the same entry share it.
    pub seq: u64,
    pub level: UnityConsoleLevel,
    pub message: String,
    pub stack_trace: Option<String>,
    /// Unity's capture time (UTC, as reported by the pipeline).
    pub timestamp: Option<String>,
    /// The first `Assets/` or `Packages/` frame of the entry, when it has one.
    pub location: Option<UnityConsoleLocation>,
}

/// See [`IdeEvent::Direnv`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DirenvStatus {
    /// `direnv` is not installed (on the search path).
    NotInstalled,
    /// direnv refuses the `.envrc` until the user approves it with `direnv allow`.
    Blocked,
    /// `direnv export` failed or took too long: what it printed last.
    Failed { message: String },
    /// `.envrc`, `flake.nix` or `flake.lock` (a file name in the project root) changed.
    Changed { file: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ServerStatus {
    Starting,
    Ready,
    Busy,
    Crashed,
    Stopped,
    Missing,
    /// Not started: its configuration can't launch it (e.g. no JDK new enough);
    /// the message says what to change, and a settings change retries.
    Misconfigured,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum LspRefreshKind {
    InlayHints,
    SemanticTokens,
    CodeLens,
    /// An import or classpath update may have changed inheritance search results.
    Inheritance,
    /// A Java import completed. The resolved libraries may have changed.
    JavaClasspath,
    /// The Dart server published a document's Flutter outline.
    FlutterOutline,
    /// Spring bean markers of open documents may have changed.
    SpringBeanMarkers,
    /// Spring AOP markers of open documents may have changed.
    SpringAopMarkers,
    /// Spring event markers of open documents may have changed.
    SpringEventMarkers,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NotifyLevel {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DebugEvent {
    /// First event of every session (only build output of a root session's
    /// `cargo` step can precede it). `parent` is set for adapter-started child sessions.
    Started {
        name: String,
        adapter: String,
        parent: Option<DebugSessionId>,
    },
    Initialized,
    Stopped {
        thread_id: i64,
        reason: String,
        description: Option<String>,
        all_threads_stopped: bool,
    },
    Continued {
        thread_id: i64,
        all_threads_continued: bool,
    },
    Output {
        category: String,
        output: String,
    },
    Thread {
        thread_id: i64,
        started: bool,
    },
    /// The program runs in a terminal the IDE gave it (`runInTerminal`): what is typed for it
    /// in the debug console reaches its input.
    ProgramInput,
    BreakpointsChanged {
        path: crate::IpcPath,
    },
    /// The debugger set (or lost) a method breakpoint, e.g. java-debug when its class loads.
    /// `index` is its place in the list last sent.
    FunctionBreakpointChanged {
        index: u32,
        name: String,
        verified: bool,
        message: Option<String>,
    },
    /// The same for a field watchpoint.
    DataBreakpointChanged {
        index: u32,
        data_id: String,
        verified: bool,
        message: Option<String>,
    },
    Terminated,
    Exited {
        code: i32,
        /// The signal the IDE stopped the program with, when its adapter did not report
        /// `exited` itself (java-debug on a launch Stop).
        signal: Option<i32>,
    },
    /// java-debug's `hotcodereplace` event: `change_type` is `BUILD_COMPLETE` (classes
    /// changed and can be reloaded), `STARTING`, `END`, `WARNING` or `ERROR`.
    HotCodeReplace {
        change_type: String,
        message: String,
    },
    /// `flutter debug_adapter`'s `flutter.appStarted` event (launch and attach): the session is
    /// a Flutter app that can take a hot reload now. The plain Dart adapter never sends it.
    FlutterAppStarted,
    /// The VM Service of a Flutter session's app, which DevTools connects to.
    FlutterVmService {
        uri: String,
        /// The Flutter device the app runs on.
        device: Option<String>,
    },
    /// Flutter's inspector selected a widget: its source, 0-based.
    FlutterNavigate {
        path: crate::IpcPath,
        line: u32,
        column: u32,
    },
    /// The session's capabilities changed after it started: fetch them again.
    Capabilities,
    /// The adapter's `invalidated` event: what it shows for `areas` (`all`, `stacks`, `threads`,
    /// `variables`; empty means all) is stale and has to be fetched again.
    Invalidated {
        areas: Vec<String>,
    },
    JvmBackend {
        state: JvmBackendState,
    },
    /// A step in the life of one request of a debugged page.
    JsNetwork {
        event: JsNetworkEvent,
    },
    /// The adapter does not report the requests of this page: there will be no `JsNetwork`.
    JsNetworkUnavailable,
}

/// Which step of a request a [`JsNetworkEvent`] reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum JsNetworkKind {
    Request,
    Response,
    Finished,
    Failed,
}

/// The script frame that made a request, where the browser ran it (0-based line and column).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JsInitiator {
    pub function: String,
    pub url: String,
    pub line: u32,
    pub column: u32,
}

/// What a debugged page's browser reports about a request, reduced to what the Network view
/// shows. Events of one request share `request_id`; each kind fills its own fields.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JsNetworkEvent {
    pub kind: JsNetworkKind,
    pub request_id: String,
    /// The browser's monotonic clock, comparable between the events of a page.
    pub timestamp_ms: u64,
    /// Request and response.
    pub url: Option<String>,
    pub method: Option<String>,
    /// `Fetch`, `XHR`, `Script`, `Document`, …
    pub resource_type: Option<String>,
    pub status: Option<u16>,
    pub mime_type: Option<String>,
    /// The request's headers, or the response's.
    pub headers: BTreeMap<String, String>,
    /// Bytes received over the network, once finished.
    pub encoded_length: Option<u64>,
    pub error_text: Option<String>,
    pub initiator: Option<JsInitiator>,
}

/// The backend that reads a debugged JVM's objects (instances, fields, referrers).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum JvmBackendState {
    Ready,
    /// Turned off for the rest of the session: the debug adapter lacks what it needs.
    Unsupported {
        detail: String,
    },
    /// The Kotlin JDWP link only forwards now; inspecting stops.
    Degraded {
        detail: String,
    },
    Closed,
}

/// Where backend crates publish [`IdeEvent`]s. Cheap to clone via `Arc`.
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: IdeEvent);
}

impl<F: Fn(IdeEvent) + Send + Sync + 'static> EventSink for F {
    fn emit(&self, event: IdeEvent) {
        self(event)
    }
}

pub type SharedSink = Arc<dyn EventSink>;

/// Discards events; for tests and headless tools.
pub struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _: IdeEvent) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn jvm_backend_events_json_shape() {
        let degraded = DebugEvent::JvmBackend { state: JvmBackendState::Degraded { detail: "x".into() } };
        assert_eq!(
            serde_json::to_value(&degraded).unwrap(),
            json!({"kind": "jvmBackend", "state": {"kind": "degraded", "detail": "x"}})
        );
        assert_eq!(serde_json::to_value(DebugEvent::Capabilities).unwrap(), json!({"kind": "capabilities"}));
    }

    #[test]
    fn exited_event_signal_is_optional() {
        let exited = |code, signal| serde_json::to_value(DebugEvent::Exited { code, signal }).unwrap();
        assert_eq!(exited(0, None), json!({"kind": "exited", "code": 0, "signal": null}));
        assert_eq!(exited(143, Some(15)), json!({"kind": "exited", "code": 143, "signal": 15}));
    }

    #[test]
    fn open_file_request_without_range_focus_and_preview_still_parses() {
        let request: McpUiRequest =
            serde_json::from_value(json!({"type": "openFile", "path": "/p/a.rs", "line": 1, "column": 1})).unwrap();
        let McpUiRequest::OpenFile { line, column, end_line, end_column, focus, preview, .. } = request else {
            panic!("not an openFile request");
        };
        assert_eq!((line, column), (Some(1), Some(1)));
        assert_eq!((end_line, end_column, focus, preview), (None, None, None, None));
    }

    #[test]
    fn invalidated_event_json_shape() {
        assert_eq!(
            serde_json::to_value(DebugEvent::Invalidated { areas: vec!["variables".into()] }).unwrap(),
            json!({"kind": "invalidated", "areas": ["variables"]})
        );
    }
}

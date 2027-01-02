//! A mock IDE for testing plugins with `cargo test` on the host target.
//!
//! [`MockHost::install`] makes the [`crate::host`] functions of the current
//! thread talk to a fresh mock: it records what the plugin did, keeps one
//! editor with a versioned document, and enforces the capabilities you give
//! it like the real host (a missing one returns [`Error::Denied`]).

use crate::host::Invocation;
use crate::types::*;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::marker::PhantomData;
use std::rc::Rc;

mod ipc;
pub use ipc::MockIpcConnection;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notification {
    pub level: NotificationLevel,
    pub title: String,
    pub body: String,
}

/// A notification with command buttons, recorded by the mock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionNotification {
    pub notification: Notification,
    pub actions: Vec<NotificationAction>,
}

/// A `message` dialog recorded by the mock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessageCall {
    pub level: NotificationLevel,
    pub title: String,
    pub body: String,
}

/// An anchored `pick-at` call recorded by the mock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PickAtCall {
    pub title: String,
    pub path: String,
    pub line: u32,
    pub keys: Vec<String>,
}

/// An anchored `reveal-at` call recorded by the mock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevealViewAtCall {
    pub view: String,
    pub path: String,
    pub range: Range,
}

/// A task the plugin began.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MockTask {
    pub detached_id: Option<String>,
    pub title: String,
    /// `(done, total, message)` reports, in order.
    pub reports: Vec<(u32, Option<u32>, Option<String>)>,
    pub cancelled: bool,
    pub ended: bool,
}

type CommandHandler = dyn Fn(Option<&str>) -> Result<Option<String>, Error>;

type SearchHandler = Box<dyn Fn(&TextQuery, u32) -> Result<TextSearch, Error>>;

type NetHandler = Box<dyn Fn(&HttpRequest) -> Result<HttpResponse, Error>>;
type ProcessHandler = Box<dyn Fn(&[String], Option<&str>) -> Result<ProcessOutput, Error>>;

#[derive(Clone, Debug, PartialEq, Eq)]
struct WebSocketState {
    project: String,
    request: crate::host::WebSocketRequest,
    sent: Vec<Vec<u8>>,
    sent_text: Vec<String>,
    incoming: VecDeque<Vec<u8>>,
    closed: bool,
}

/// A background WebSocket recorded by [`MockHost`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockWebSocket {
    pub id: u64,
    pub project: String,
    pub request: crate::host::WebSocketRequest,
    /// Binary frames, from `WebSocket::send`.
    pub sent: Vec<Vec<u8>>,
    /// Text frames, from `WebSocket::send_text`.
    pub sent_text: Vec<String>,
    pub closed: bool,
}

/// A process run the plugin made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessRun {
    pub program: String,
    pub args: Vec<String>,
    /// Variables added to the inherited environment.
    pub env: Vec<(String, String)>,
    /// The project root it ran in (`None`: the data directory).
    pub cwd: Option<String>,
}

/// A program a plugin started and keeps running behind a handle.
#[derive(Debug)]
#[allow(dead_code)] // recorded so a test can see what a handle was started with
struct ChildState {
    program: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
    cwd: Option<String>,
    /// What `write` put into its stdin.
    stdin: String,
    stdin_closed: bool,
    /// What it printed and the plugin has not read yet.
    stdout: String,
    stderr: String,
    status: Option<i32>,
}

struct Editor {
    path: String,
    language: String,
    text: String,
    version: u64,
    selections: Vec<Range>,
    visible_lines: Option<(u32, u32)>,
}

type DatabaseSchemaKey = (String, String, Option<String>, String, String);

/// A [`crate::host::start_fetch`] request in the mock.
enum StartedFetch {
    /// Answered at start; the outcome waits for [`MockHost::finish_fetches`].
    Running {
        outcome: Result<HttpResponse, Error>,
        timer: Option<String>,
    },
    Finished(Result<HttpResponse, Error>),
    /// Taken or cancelled: what later polls return.
    Gone(Error),
}

struct ExternalFile {
    bytes: Vec<u8>,
    revision: u64,
}

impl State {
    fn put_external(&mut self, path: String, bytes: Vec<u8>) {
        self.next_revision += 1;
        self.external.insert(path, Rc::new(ExternalFile { bytes, revision: self.next_revision }));
    }

    fn external_text(&self, path: &str) -> Result<String, Error> {
        let file = self.external.get(path).ok_or_else(|| Error::NotFound(path.into()))?;
        String::from_utf8(file.bytes.clone()).map_err(|_| Error::Invalid(format!("{path}: not valid UTF-8 text")))
    }
}

#[derive(Default)]
struct State {
    input_method: Option<InputMethodSnapshot>,
    capabilities: Vec<String>,
    root: Option<String>,
    other_projects: Vec<String>,
    /// File name → language id, for `host::language_for_path`.
    language_for_path: BTreeMap<String, String>,
    symbols: BTreeMap<String, Vec<SymbolInfo>>,
    files: BTreeMap<String, String>,
    /// The same, for what `read_bytes` returns (binary content included).
    file_bytes: BTreeMap<String, Vec<u8>>,

    /// Files outside every project, for `fs.read` (absolute paths).
    external: BTreeMap<String, Rc<ExternalFile>>,
    next_revision: u64,
    dirs: BTreeSet<String>,
    editor: Option<Editor>,
    selected_paths: Vec<String>,
    git_action_context: Option<GitActionContext>,
    git_action_commits: Vec<GitActionCommit>,
    notifications: Vec<Notification>,
    action_notifications: Vec<ActionNotification>,
    project_notifications: Vec<(String, ActionNotification)>,
    pick_at_calls: Vec<PickAtCall>,
    reveal_view_at_calls: Vec<RevealViewAtCall>,
    message_calls: Vec<MessageCall>,
    logs: Vec<(LogLevel, String)>,
    status: BTreeMap<String, StatusItem>,
    window_status: BTreeMap<String, StatusItem>,
    status_menus: BTreeMap<String, Vec<StatusMenuEntry>>,
    console_rules: Vec<ConsoleRule>,
    console_links: Vec<ConsoleLinkRule>,
    ipc: ipc::Ipc,
    /// Open `fetch_stream` bodies, read in pieces of at most the asked size.
    streams: BTreeMap<u64, VecDeque<u8>>,
    next_stream: u64,
    /// [`crate::host::start_fetch`] requests by id, until their handle is dropped.
    started: BTreeMap<u64, StartedFetch>,
    next_started: u64,
    loopbacks: BTreeSet<u64>,
    next_loopback: u64,
    output: BTreeMap<String, String>,
    revealed_output: Vec<String>,
    context: BTreeMap<String, ContextValue>,
    storage: BTreeMap<String, String>,
    subscriptions: BTreeSet<EventKind>,
    path_subscriptions: BTreeMap<String, Vec<String>>,
    project_generations: BTreeMap<String, u64>,
    debounce_ms: BTreeMap<String, u32>,
    watched_paths: Vec<String>,
    /// Pending [`crate::host::schedule`] timers: id → delay in milliseconds.
    timers: BTreeMap<String, u32>,
    call_budget: Option<CallBudget>,
    tasks: Vec<MockTask>,
    vcs: Option<RepositoryStatus>,
    repositories: Vec<RepositoryInfo>,
    remotes: Vec<(String, String)>,
    commit: Option<CommitDraft>,
    fetches: u32,
    fetch_error: Option<Error>,
    /// Conflicted files, by project-relative path, until `vcs_mark_resolved`.
    conflicts: BTreeSet<String>,
    /// Paths `vcs_mark_resolved` marked resolved, in call order.
    resolved: Vec<String>,
    clipboard: Option<String>,
    clipboard_image: Option<Vec<u8>>,
    unattended: bool,
    opened_urls: Vec<String>,
    opened_projects: Vec<(String, bool)>,
    answers: VecDeque<Option<Vec<String>>>,
    pick_queries: VecDeque<(String, Option<String>)>,
    revealed_views: Vec<String>,
    view_badges: BTreeMap<String, String>,
    opened_settings: Vec<Option<String>>,
    opened_permissions: usize,
    opened_as_text: Vec<String>,
    diagnostics: BTreeMap<String, Vec<Diagnostic>>,
    provider_diagnostics: BTreeMap<String, Vec<Diagnostic>>,
    secrets: BTreeMap<String, String>,
    declared_secrets: BTreeSet<String>,
    commands: BTreeMap<String, Rc<CommandHandler>>,
    command_depth: usize,
    owned_commands: BTreeSet<String>,
    /// Command ids the plugin declares in its manifest, which popup items may name.
    declared_commands: BTreeSet<String>,
    search: Option<SearchHandler>,
    commits: Vec<CommitInfo>,
    build_graph: Vec<DependencyNode>,
    maven_projects: Vec<MavenProjectInfo>,
    maven_dependencies: BTreeMap<String, Vec<MavenDependencyNode>>,
    maven_reloads: u32,
    maven_runs: Vec<MavenRunRequest>,
    project_structure: Option<ProjectStructure>,
    script_libraries: Option<ScriptLibraries>,
    sdks: Vec<SdkInfo>,
    artifacts: Vec<ArtifactInfo>,
    blame: BTreeMap<String, Vec<BlameLine>>,
    patch: Option<String>,
    restricted: bool,
    decorations: BTreeMap<(String, String), Vec<Decoration>>,
    markdown_decorations: BTreeMap<(String, String), Vec<MarkdownDecoration>>,
    styled_decorations: BTreeMap<(String, String), Vec<StyledDecoration>>,
    actionable_decorations: BTreeMap<(String, String), Vec<ActionableDecoration>>,
    inline_labels: BTreeMap<(String, String), Vec<InlineLabel>>,
    font_decorations: BTreeMap<(String, String), Vec<FontDecoration>>,
    font_labels: BTreeMap<(String, String), Vec<FontInlineLabel>>,
    file_decorations: BTreeMap<(String, String), FileDecoration>,
    editor_notices: BTreeMap<(String, String), EditorNotice>,
    file_notes: BTreeMap<(String, String), (String, Option<String>)>,
    file_icons: BTreeMap<(String, String), (String, Option<String>)>,
    revealed_ranges: Vec<Range>,
    loopback_queries: VecDeque<Option<String>>,
    net: Option<NetHandler>,
    requests: Vec<HttpRequest>,
    request_options: Vec<HttpOptions>,
    websockets: BTreeMap<u64, WebSocketState>,
    next_websocket: u64,
    program_states: BTreeMap<String, ProgramState>,
    processes: BTreeMap<String, ProcessHandler>,
    runs: Vec<ProcessRun>,
    /// The programs `start`ed, by handle id.
    children: BTreeMap<u64, ChildState>,
    next_child: u64,
    refreshed: Vec<String>,
    line_marker_refreshes: Vec<(String, Option<String>)>,
    tab_title_refreshes: Vec<(String, Option<String>)>,
    inlay_hint_refreshes: Vec<(String, Option<String>)>,
    rendered_doc_refreshes: Vec<(String, Option<String>)>,
    project_view_refreshes: Vec<(String, Option<String>)>,
    project_view_selections: Vec<(String, String, bool)>,
    view_messages: Vec<(String, String)>,
    terminals: Vec<MockTerminal>,
    terminal_sessions: BTreeMap<String, (String, crate::host::Command, String)>,
    /// Directory a keyed terminal was opened in with `open_terminal_session_in`.
    terminal_cwds: BTreeMap<String, String>,
    terminal_writes: Vec<(String, String)>,
    content_tabs: BTreeMap<String, crate::ContentTab>,
    content_replies: Vec<(String, crate::ContentTabReply)>,
    web_tabs: BTreeMap<(String, String), crate::views::WebTab>,
    web_tab_updates: Vec<(String, String, crate::views::WebTabPatch)>,
    web_tab_badge_texts: BTreeMap<(String, String), String>,
    closed_web_tabs: Vec<(String, String)>,
    tab_messages: Vec<(String, String, String)>,
    diffs: Vec<(crate::FileDiff, Option<String>)>,
    /// `open_file_diff_at`: index into `diffs`, line and side.
    diff_positions: Vec<(usize, u32, crate::ReviewSide)>,
    review_diffs: Vec<(crate::FileDiff, String, String, crate::DiffReview)>,
    /// `open_review_diff_at`: index into `review_diffs`, line and side.
    review_diff_positions: Vec<(usize, u32, crate::ReviewSide)>,
    review_replies: Vec<(String, Result<crate::DiffReview, String>)>,
    revision_comparisons: Vec<RevisionComparison>,
    database_sources: BTreeMap<(String, String), PluginDataSource>,
    database_credentials: BTreeSet<(String, String)>,
    database_connections: Vec<(String, String)>,
    database_schemas: BTreeMap<DatabaseSchemaKey, DatabaseTableSchema>,
    database_connected_sources: BTreeMap<String, Vec<ConnectedDataSource>>,
    database_schema_names: BTreeMap<(String, String), Vec<String>>,
    database_tables: BTreeMap<(String, String, String), Vec<DatabaseTableSummary>>,
    database_query_results: BTreeMap<(String, String, String), DatabaseQueryResult>,
    opened_db_consoles: Vec<(String, String, Option<String>, Option<String>)>,
    opened_db_tables: Vec<(String, DatabaseTableRef)>,
    ssh_hosts: Vec<SshHostInfo>,
    ssh_allowed_hosts: Option<BTreeSet<String>>,
    ssh_remote_files: BTreeMap<(String, String), Vec<u8>>,
    ssh_remote_dirs: BTreeSet<(String, String)>,
    ssh_exec_results: BTreeMap<(String, String), SshExecResult>,
    ssh_opened_terminals: Vec<(String, String, Option<String>)>,
    lsp_responses: BTreeMap<(String, String), String>,
    lsp_requests: Vec<MockServerMessage>,
    lsp_notifications: Vec<MockServerMessage>,
    lsp_definitions: BTreeMap<(String, String, u32, u32), Vec<Location>>,
    lsp_type_definitions: BTreeMap<(String, String, u32, u32), Vec<Location>>,
    lsp_implementations: BTreeMap<(String, String, u32, u32), Vec<Location>>,
    lsp_references: BTreeMap<(String, String, u32, u32), Vec<Location>>,
    lsp_hovers: BTreeMap<(String, String, u32, u32), String>,
    lsp_document_symbols: BTreeMap<(String, String), Vec<SymbolInfo>>,
    mcp_tools_changes: usize,
    mcp_stdio: Option<Vec<String>>,
    extension_points: BTreeMap<String, Vec<crate::Contribution>>,
    plugin_apis: BTreeMap<(String, String), Result<String, Error>>,
    plugin_api_calls: Vec<MockApiCall>,
    run_targets: BTreeMap<(String, String), crate::PluginRunTargetWithOverrides>,
    run_configurations: BTreeMap<String, crate::PluginRunConfiguration>,
    execution_configurations: BTreeMap<String, crate::PluginExecutionConfiguration>,
    user_run_output_overrides: BTreeMap<String, crate::OutputMode>,
    run_stdin_files: BTreeSet<String>,
    run_remote_targets: BTreeSet<String>,
    configuration_runs: Vec<(String, String, Vec<String>, bool)>,
    configuration_run_options: Vec<(String, String, Vec<String>, crate::RunStartOptions, crate::OutputMode)>,
    stopped_runs: Vec<String>,
    saved_run_configs: BTreeMap<String, crate::RunConfigDraft>,
    opened_edit_configs: Vec<Option<String>>,
    refreshed_run_configurations: Vec<Option<String>>,
    /// `(agent, session_id, cwd)` of each `fork_agent_session` call.
    agent_forks: Vec<(String, String, String)>,
    /// Each `start_agent_task` call's task (API 1.21).
    agent_tasks: Vec<NewTask>,
    /// Cached usage limits by provider id (API 1.24).
    agent_limits: BTreeMap<String, Vec<AgentUsageLimit>>,
    log_tabs: Vec<MockLogTab>,
    locations: Vec<(String, u32, u32)>,
    settings: BTreeMap<String, String>,
    locale: Option<String>,
    appearance: Appearance,
    http_environments: BTreeMap<String, String>,
}

/// A call the plugin made to another plugin's API.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockApiCall {
    pub api: String,
    pub method: String,
    /// JSON, as the plugin passed it.
    pub params: Option<String>,
}

/// What the plugin sent a language server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockServerMessage {
    pub server: String,
    pub method: String,
    /// JSON, as the plugin passed it.
    pub params: Option<String>,
}

/// A terminal the plugin opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockTerminal {
    pub title: String,
    pub program: String,
    pub args: Vec<String>,
}

/// A log tab the plugin opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockLogTab {
    pub key: String,
    pub title: String,
    pub log: crate::details::ProcessLog,
}

/// At most 8 programs a plugin may keep running, as the host allows.
const MAX_CHILDREN: usize = 8;
/// Most paths one `Project::read_files` call accepts (as the host enforces).
const MAX_BATCH_READ_FILES: usize = 512;
/// Most total text one `Project::read_files` call returns (as the host enforces).
const MAX_BATCH_READ_BYTES: usize = 16 << 20;

thread_local! {
    static CURRENT: RefCell<Option<Rc<RefCell<State>>>> = const { RefCell::new(None) };
}

/// Handle to the mock installed for this thread. Dropping it uninstalls it.
pub struct MockHost {
    state: Rc<RefCell<State>>,
}

/// Every capability a plugin can hold that takes no value. Those with one (`net:`, `net.http:`,
/// `process:`, `fs.read:`, `fs.write:`, `ipc:`, `lsp:`) and `net:ask` are granted with
/// [`MockHost::with_capabilities`].
const ALL: &[&str] = &[
    "ide.commands",
    "database.sources",
    "database.schema",
    "database.query",
    "project.read",
    "project.write",
    "editor.read",
    "editor.write",
    "vcs.read",
    "vcs.write",
    "build.read",
    "build.run",
    "project.structure",
    "storage",
    "secrets",
    "events",
    "events.input",
    "clipboard",
    "clipboard.read",
    "java.agent",
    "agents",
    "agents.limits",
    "run.output",
    "code.semantics",
    "ssh.read",
    "ssh.sftp",
    "ssh.exec",
];

impl MockHost {
    /// Background WebSockets opened by the plugin, including sent frames.
    pub fn websockets(&self) -> Vec<MockWebSocket> {
        self.state
            .borrow()
            .websockets
            .iter()
            .map(|(id, socket)| MockWebSocket {
                id: *id,
                project: socket.project.clone(),
                request: socket.request.clone(),
                sent: socket.sent.clone(),
                sent_text: socket.sent_text.clone(),
                closed: socket.closed,
            })
            .collect()
    }

    /// Queues one binary server frame for the next `WebSocket::drain` call.
    pub fn push_websocket_message(&self, connection: u64, bytes: &[u8]) -> Result<(), Error> {
        let mut state = self.state.borrow_mut();
        let socket =
            state.websockets.get_mut(&connection).ok_or_else(|| Error::NotFound("WebSocket connection".into()))?;
        if socket.closed {
            return Err(Error::NotFound("WebSocket connection".into()));
        }
        socket.incoming.push_back(bytes.to_vec());
        Ok(())
    }

    /// Makes the next drain report a final remote close after queued frames.
    pub fn close_websocket(&self, connection: u64) -> Result<(), Error> {
        let mut state = self.state.borrow_mut();
        let socket =
            state.websockets.get_mut(&connection).ok_or_else(|| Error::NotFound("WebSocket connection".into()))?;
        socket.closed = true;
        Ok(())
    }

    /// Registers one of this plugin's declared commands, callable without ide.commands.
    pub fn on_own_command(&self, id: &str, handler: impl Fn(Option<&str>) -> Result<Option<String>, Error> + 'static) {
        let stable = format!("plugin.mock.{id}");
        self.on_command(&stable, handler);
        let mut s = self.state.borrow_mut();
        s.owned_commands.insert(stable);
        s.declared_commands.insert(id.to_owned());
    }

    /// Sets the command ids the plugin declares in its manifest, which popup
    /// items may name. With no ids set, every popup item names an undeclared command.
    pub fn set_declared_commands(&self, ids: &[&str]) {
        self.state.borrow_mut().declared_commands = ids.iter().map(|s| (*s).to_owned()).collect();
    }

    /// Supplies metadata of an already connected table, without any credentials or row data.
    pub fn set_database_table_schema(&self, root: &str, table: &DatabaseTableRef, schema: DatabaseTableSchema) {
        self.state.borrow_mut().database_schemas.insert(
            (root.into(), table.source_id.clone(), table.catalog.clone(), table.schema.clone(), table.table.clone()),
            schema,
        );
    }
    /// Supplies already-connected project sources for [`crate::Project::connected_data_sources`].
    pub fn set_connected_data_sources(&self, root: &str, sources: Vec<ConnectedDataSource>) {
        self.state.borrow_mut().database_connected_sources.insert(root.into(), sources);
    }
    /// Supplies schemas of an already-connected project source for [`crate::Project::database_schemas`].
    pub fn set_database_schemas(&self, root: &str, source_id: &str, schemas: Vec<String>) {
        self.state.borrow_mut().database_schema_names.insert((root.into(), source_id.into()), schemas);
    }
    /// Supplies tables of an already-connected schema for [`crate::Project::database_tables`].
    pub fn set_database_tables(&self, root: &str, source_id: &str, schema: &str, tables: Vec<DatabaseTableSummary>) {
        self.state.borrow_mut().database_tables.insert((root.into(), source_id.into(), schema.into()), tables);
    }
    /// Supplies a canned SQL query result for [`crate::Project::database_execute_query`].
    pub fn set_database_query_result(&self, root: &str, source_id: &str, sql: &str, result: DatabaseQueryResult) {
        self.state.borrow_mut().database_query_results.insert((root.into(), source_id.into(), sql.into()), result);
    }
    /// Supplies saved SSH host summaries for [`crate::Project::ssh_hosts`].
    pub fn set_ssh_hosts(&self, hosts: Vec<SshHostInfo>) {
        self.state.borrow_mut().ssh_hosts = hosts;
    }
    /// Restricts which SSH host ids are approved for `ssh.sftp` and `ssh.exec`.
    pub fn set_ssh_allowed_hosts(&self, hosts: impl IntoIterator<Item = impl Into<String>>) {
        self.state.borrow_mut().ssh_allowed_hosts = Some(hosts.into_iter().map(Into::into).collect());
    }
    /// Supplies a canned command result for [`crate::Project::ssh_exec`].
    pub fn set_ssh_exec_result(&self, host_id: &str, command: &str, result: SshExecResult) {
        self.state.borrow_mut().ssh_exec_results.insert((host_id.into(), command.into()), result);
    }
    /// Supplies a remote file on `host_id` for mock SFTP calls.
    pub fn set_ssh_remote_file(&self, host_id: &str, remote_path: &str, bytes: Vec<u8>) {
        self.state.borrow_mut().ssh_remote_files.insert((host_id.into(), remote_path.into()), bytes);
    }
    /// Remote files written or uploaded via mock SFTP on `host_id`.
    pub fn ssh_remote_file(&self, host_id: &str, remote_path: &str) -> Option<Vec<u8>> {
        self.state.borrow().ssh_remote_files.get(&(host_id.into(), remote_path.into())).cloned()
    }
    /// SSH terminals opened via [`crate::Project::ssh_open_terminal`] (`(root, host_id, directory)`).
    pub fn ssh_opened_terminals(&self) -> Vec<(String, String, Option<String>)> {
        self.state.borrow().ssh_opened_terminals.clone()
    }
    /// Supplies search responses without duplicating the IDE search engine.
    pub fn on_search(&self, handler: impl Fn(&TextQuery, u32) -> Result<TextSearch, Error> + 'static) {
        self.state.borrow_mut().search = Some(Box::new(handler));
    }
    /// Supplies read-only repository data.
    pub fn set_vcs_reads(&self, commits: Vec<CommitInfo>, path: &str, blame: Vec<BlameLine>, patch: Option<String>) {
        let mut s = self.state.borrow_mut();
        s.commits = commits;
        s.blame.insert(path.into(), blame);
        s.patch = patch;
    }
    /// The project's dependency graph as the IDE would answer `build_dependencies(None)`:
    /// modules are the roots, every parent comes before its children.
    pub fn set_build_dependencies(&self, nodes: Vec<DependencyNode>) {
        self.state.borrow_mut().build_graph = nodes;
    }
    /// Installed interpreters, JDKs, or toolchains returned by [`crate::Project::sdks`].
    pub fn set_sdks(&self, sdks: Vec<SdkInfo>) {
        self.state.borrow_mut().sdks = sdks;
    }
    /// Project Structure › Artifacts definitions returned by [`crate::Project::artifacts`].
    pub fn set_artifacts(&self, artifacts: Vec<ArtifactInfo>) {
        self.state.borrow_mut().artifacts = artifacts;
    }
    /// Maven modules returned by [`crate::Project::maven_projects`].
    pub fn set_maven_projects(&self, projects: Vec<MavenProjectInfo>) {
        self.state.borrow_mut().maven_projects = projects;
    }
    /// Dependency tree returned by [`crate::Project::maven_dependencies`] for `pom`.
    pub fn set_maven_dependencies(&self, pom: &str, nodes: Vec<MavenDependencyNode>) {
        self.state.borrow_mut().maven_dependencies.insert(pom.into(), nodes);
    }
    /// Number of [`crate::host::reload_maven`] calls recorded.
    pub fn maven_reloads(&self) -> u32 {
        self.state.borrow().maven_reloads
    }
    /// [`crate::host::run_maven`] requests recorded.
    pub fn maven_runs(&self) -> Vec<MavenRunRequest> {
        self.state.borrow().maven_runs.clone()
    }
    /// The Project Structure last set with [`crate::Project::set_structure`]; `None` before the
    /// first call or after an empty one.
    pub fn project_structure(&self) -> Option<ProjectStructure> {
        self.state.borrow().project_structure.clone()
    }
    /// The script libraries last set with [`crate::Project::set_script_libraries`]; `None` before
    /// the first call or after an empty one.
    pub fn script_libraries(&self) -> Option<ScriptLibraries> {
        self.state.borrow().script_libraries.clone()
    }
    /// Simulates Restricted Mode for new VCS read APIs.
    pub fn set_restricted(&self, restricted: bool) {
        self.state.borrow_mut().restricted = restricted;
    }
    /// Editor decoration snapshots keyed by (set id, absolute path).
    pub fn decorations(&self) -> BTreeMap<(String, String), Vec<Decoration>> {
        self.state.borrow().decorations.clone()
    }
    /// Markdown decoration snapshots keyed by (set id, absolute path).
    pub fn markdown_decorations(&self) -> BTreeMap<(String, String), Vec<MarkdownDecoration>> {
        self.state.borrow().markdown_decorations.clone()
    }
    /// Styled decoration snapshots (API 1.17) keyed by (set id, absolute path), colors normalized.
    pub fn styled_decorations(&self) -> BTreeMap<(String, String), Vec<StyledDecoration>> {
        self.state.borrow().styled_decorations.clone()
    }
    pub fn inline_labels(&self) -> BTreeMap<(String, String), Vec<InlineLabel>> {
        self.state.borrow().inline_labels.clone()
    }
    pub fn actionable_decorations(&self) -> BTreeMap<(String, String), Vec<ActionableDecoration>> {
        self.state.borrow().actionable_decorations.clone()
    }
    /// Font decoration snapshots (API 1.26) keyed by (set id, absolute path).
    pub fn font_decorations(&self) -> BTreeMap<(String, String), Vec<FontDecoration>> {
        self.state.borrow().font_decorations.clone()
    }
    /// Font inline label snapshots (API 1.26) keyed by (set id, absolute path).
    pub fn font_labels(&self) -> BTreeMap<(String, String), Vec<FontInlineLabel>> {
        self.state.borrow().font_labels.clone()
    }
    /// Tree decoration snapshots keyed by (set id, absolute path).
    pub fn file_decorations(&self) -> BTreeMap<(String, String), FileDecoration> {
        self.state.borrow().file_decorations.clone()
    }
    /// Current editor notices by (notice id, absolute path).
    pub fn editor_notices(&self) -> BTreeMap<(String, String), EditorNotice> {
        self.state.borrow().editor_notices.clone()
    }
    /// `(set, path)` → `(note, tooltip)` set with `set_file_note`.
    pub fn file_notes(&self) -> BTreeMap<(String, String), (String, Option<String>)> {
        self.state.borrow().file_notes.clone()
    }
    /// `(set, path)` → `(icon, tooltip)` set with `set_file_icon` or `set_file_icons`.
    pub fn file_icons(&self) -> BTreeMap<(String, String), (String, Option<String>)> {
        self.state.borrow().file_icons.clone()
    }
    /// Ranges requested to scroll into view.
    pub fn revealed_ranges(&self) -> Vec<Range> {
        self.state.borrow().revealed_ranges.clone()
    }

    /// Installs a mock granting every capability that takes no value, with project `/project`.
    pub fn install() -> Self {
        let state = Rc::new(RefCell::new(State {
            capabilities: ALL.iter().map(|s| (*s).to_owned()).collect(),
            root: Some("/project".into()),
            ..State::default()
        }));
        CURRENT.with(|c| *c.borrow_mut() = Some(state.clone()));
        Self { state }
    }

    /// Project-open requests, in order: (UI path, new window).
    pub fn opened_projects(&self) -> Vec<(String, bool)> {
        self.state.borrow().opened_projects.clone()
    }

    /// Grants exactly these capabilities.
    pub fn with_capabilities(self, caps: &[&str]) -> Self {
        self.state.borrow_mut().capabilities = caps.iter().map(|s| (*s).to_owned()).collect();
        self
    }

    /// The invoking window's project (`None`: no project).
    pub fn set_project_root(&self, root: Option<&str>) {
        self.state.borrow_mut().root = root.map(str::to_owned);
    }

    /// More open projects (for [`crate::host::projects`]).
    pub fn add_project(&self, root: &str) {
        self.state.borrow_mut().other_projects.push(root.to_owned());
    }

    /// Bumps the generation for project `root` and returns the new generation.
    pub fn bump_project_generation(&self, root: &str) -> u64 {
        let mut s = self.state.borrow_mut();
        let entry = s.project_generations.entry(root.to_owned()).or_insert(1);
        *entry += 1;
        *entry
    }

    /// Simulates closing project `root`: removes its generation and run targets.
    pub fn project_closed(&self, root: &str) {
        let mut s = self.state.borrow_mut();
        s.project_generations.remove(root);
        s.run_targets.retain(|(r, _), _| r != root);
    }

    /// Replaces a project's indexed symbols. Filtering in the mock is a
    /// case-insensitive substring; the real index also supports fuzzy matching.
    pub fn set_symbols(&self, root: &str, symbols: Vec<SymbolInfo>) {
        self.state.borrow_mut().symbols.insert(root.into(), symbols);
    }

    /// A project file `read_file` can return (project-relative or absolute path).
    pub fn add_file(&self, path: &str, text: &str) {
        self.state.borrow_mut().files.insert(path.to_owned(), text.to_owned());
    }

    /// A project file `read_bytes` can return (project-relative or absolute
    /// path): the bytes stand even where `read_file` would refuse them.
    pub fn add_file_bytes(&self, path: &str, bytes: &[u8]) {
        self.state.borrow_mut().file_bytes.insert(path.to_owned(), bytes.to_vec());
    }

    /// A project directory `exists` and `stat` report (project-relative or
    /// absolute path); file paths count as existing too.
    pub fn add_dir(&self, path: &str) {
        self.state.borrow_mut().dirs.insert(path.to_owned());
    }

    /// Sets the paths invocations report as selected.
    pub fn select_paths(&self, paths: &[&str]) {
        self.state.borrow_mut().selected_paths = paths.iter().map(|p| (*p).to_owned()).collect();
    }

    /// A file outside every project, for [`crate::host::fs`]: it is readable
    /// once an `fs.read:<a directory above it>` capability is granted, writable
    /// with `fs.write:`. Directories are inferred from the paths it holds.
    pub fn add_external_file(&self, path: &str, text: &str) {
        self.state.borrow_mut().put_external(path.into(), text.as_bytes().to_vec());
    }

    /// Focuses an editor on `text` with selections `(line, col, line, col)`.
    pub fn open_editor(&self, path: &str, language: &str, text: &str, selections: &[(u32, u32, u32, u32)]) {
        let selections =
            selections.iter().map(|&(a, b, c, d)| Range::new(Position::new(a, b), Position::new(c, d))).collect();
        self.state.borrow_mut().editor = Some(Editor {
            path: path.into(),
            language: language.into(),
            text: text.into(),
            version: 1,
            selections,
            visible_lines: None,
        });
    }

    /// Scrolls the focused editor so lines `first..=last` are on screen.
    pub fn set_visible_lines(&self, first: u32, last: u32) {
        if let Some(e) = self.state.borrow_mut().editor.as_mut() {
            e.visible_lines = Some((first, last));
        }
    }

    pub fn editor_text(&self) -> String {
        self.state.borrow().editor.as_ref().map(|e| e.text.clone()).unwrap_or_default()
    }

    pub fn editor_version(&self) -> u64 {
        self.state.borrow().editor.as_ref().map_or(0, |e| e.version)
    }

    /// The user edits the document (its version moves on).
    pub fn type_in_editor(&self, text: &str) {
        if let Some(e) = self.state.borrow_mut().editor.as_mut() {
            e.text.push_str(text);
            e.version += 1;
        }
    }

    /// The invocation a command from the focused window gets.
    pub fn invocation(&self) -> Invocation<'static> {
        Invocation::__new(MockInvocation(PhantomData))
    }

    /// Populates the branch-menu snapshot returned by the mock invocation.
    pub fn with_git_action_context(self, context: GitActionContext) -> Self {
        self.state.borrow_mut().git_action_context = Some(context);
        self
    }

    /// Populates the `git.log.context` commit selection returned by the mock invocation.
    /// Also fills `git_action_context` with the commits' deduplicated repositories if unset.
    pub fn with_git_action_commits(self, commits: Vec<GitActionCommit>) -> Self {
        let mut state = self.state.borrow_mut();
        if state.git_action_context.is_none() && !commits.is_empty() {
            let mut repositories = Vec::new();
            for commit in &commits {
                if !repositories.contains(&commit.repository) {
                    repositories.push(commit.repository.clone());
                }
            }
            state.git_action_context = Some(GitActionContext { repositories, branch: None });
        }
        state.git_action_commits = commits;
        drop(state);
        self
    }

    /// Revision comparisons requested through the mock host, in order.
    pub fn revision_comparisons(&self) -> Vec<RevisionComparison> {
        self.state.borrow().revision_comparisons.clone()
    }

    pub fn notifications(&self) -> Vec<Notification> {
        self.state.borrow().notifications.clone()
    }

    /// Notifications that carried command buttons, in publication order.
    pub fn notifications_with_actions(&self) -> Vec<ActionNotification> {
        self.state.borrow().action_notifications.clone()
    }

    /// Notifications sent to a project (`Project::notify`), with its root, in publication order.
    pub fn project_notifications(&self) -> Vec<(String, ActionNotification)> {
        self.state.borrow().project_notifications.clone()
    }

    /// Message dialogs, in order.
    pub fn message_calls(&self) -> Vec<MessageCall> {
        self.state.borrow().message_calls.clone()
    }

    /// Anchored `pick-at` calls, in order.
    pub fn pick_at_calls(&self) -> Vec<PickAtCall> {
        self.state.borrow().pick_at_calls.clone()
    }

    pub fn logs(&self) -> Vec<(LogLevel, String)> {
        self.state.borrow().logs.clone()
    }

    /// The menu of status item `id`, as the last [`crate::host::set_status_item_menu`] set it.
    pub fn status_menu(&self, id: &str) -> Vec<StatusMenuEntry> {
        self.state.borrow().status_menus.get(id).cloned().unwrap_or_default()
    }

    pub fn status_items(&self) -> BTreeMap<String, StatusItem> {
        let s = self.state.borrow();
        s.status.iter().chain(&s.window_status).map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    /// The rules of the last successful [`crate::host::set_console_rules`].
    pub fn console_rules(&self) -> Vec<ConsoleRule> {
        self.state.borrow().console_rules.clone()
    }

    pub fn opened_db_consoles(&self) -> Vec<(String, String, Option<String>, Option<String>)> {
        self.state.borrow().opened_db_consoles.clone()
    }

    pub fn opened_db_tables(&self) -> Vec<(String, DatabaseTableRef)> {
        self.state.borrow().opened_db_tables.clone()
    }

    /// The clickable link rules of the last successful [`crate::host::set_console_links`] (API 1.21).
    pub fn console_links(&self) -> Vec<ConsoleLinkRule> {
        self.state.borrow().console_links.clone()
    }

    pub fn set_lsp_definition(&self, root: &str, path: &str, at: Position, locs: Vec<Location>) {
        self.state.borrow_mut().lsp_definitions.insert((root.into(), path.into(), at.line, at.character), locs);
    }

    pub fn set_lsp_type_definition(&self, root: &str, path: &str, at: Position, locs: Vec<Location>) {
        self.state.borrow_mut().lsp_type_definitions.insert((root.into(), path.into(), at.line, at.character), locs);
    }

    pub fn set_lsp_implementations(&self, root: &str, path: &str, at: Position, locs: Vec<Location>) {
        self.state.borrow_mut().lsp_implementations.insert((root.into(), path.into(), at.line, at.character), locs);
    }

    pub fn set_lsp_references(&self, root: &str, path: &str, at: Position, locs: Vec<Location>) {
        self.state.borrow_mut().lsp_references.insert((root.into(), path.into(), at.line, at.character), locs);
    }

    pub fn set_lsp_hover(&self, root: &str, path: &str, at: Position, markdown: &str) {
        self.state.borrow_mut().lsp_hovers.insert((root.into(), path.into(), at.line, at.character), markdown.into());
    }

    pub fn set_lsp_document_symbols(&self, root: &str, path: &str, symbols: Vec<SymbolInfo>) {
        self.state.borrow_mut().lsp_document_symbols.insert((root.into(), path.into()), symbols);
    }

    pub fn context_keys(&self) -> BTreeMap<String, ContextValue> {
        self.state.borrow().context.clone()
    }

    pub fn storage(&self) -> BTreeMap<String, String> {
        self.state.borrow().storage.clone()
    }

    pub fn path_subscriptions(&self) -> BTreeMap<String, Vec<String>> {
        self.state.borrow().path_subscriptions.clone()
    }

    /// What [`crate::host::watch_paths`] last asked to watch.
    pub fn watched_paths(&self) -> Vec<String> {
        self.state.borrow().watched_paths.clone()
    }

    /// The pending [`crate::host::schedule`] timers: id → the delay they were set with.
    pub fn timers(&self) -> BTreeMap<String, u32> {
        self.state.borrow().timers.clone()
    }

    /// Finishes every request started with [`crate::host::start_fetch`] (the `on_fetch`
    /// handler answered it when it started) and returns the completion timer events to
    /// hand to the plugin's handler, as the IDE fires them.
    pub fn finish_fetches(&self) -> Vec<crate::Event> {
        let mut s = self.state.borrow_mut();
        let mut events = Vec::new();
        for started in s.started.values_mut() {
            if let StartedFetch::Running { outcome, timer } = started {
                events.extend(timer.take().map(crate::Event::Timer));
                *started = StartedFetch::Finished(outcome.clone());
            }
        }
        events
    }

    /// Fires timer `id` as the IDE would: it is no longer pending, and the event to hand
    /// to the plugin's handler is returned (`None` when no such timer is pending).
    pub fn fire_timer(&self, id: &str) -> Option<crate::Event> {
        self.state.borrow_mut().timers.remove(id).map(|_| crate::Event::Timer(id.to_owned()))
    }

    pub fn subscriptions(&self) -> BTreeSet<EventKind> {
        self.state.borrow().subscriptions.clone()
    }

    /// Sets a fixed snapshot for `host::call_budget`. The mock does not run a clock.
    pub fn set_call_budget(&self, answer_ms: Option<u32>, interrupt_ms: u32) {
        self.state.borrow_mut().call_budget = Some(CallBudget { answer_ms, interrupt_ms });
    }

    pub fn tasks(&self) -> Vec<MockTask> {
        self.state.borrow().tasks.clone()
    }

    /// The user cancels every open task.
    pub fn cancel_tasks(&self) {
        for t in &mut self.state.borrow_mut().tasks {
            if !t.ended {
                t.cancelled = true;
            }
        }
    }

    /// What `vcs-status` returns for every project (`None`: not under git).
    pub fn set_vcs_status(&self, status: Option<RepositoryStatus>) {
        self.state.borrow_mut().vcs = status;
    }

    /// Remotes `vcs-remotes` returns for every project.
    pub fn set_vcs_remotes(&self, remotes: &[(&str, &str)]) {
        self.state.borrow_mut().remotes = remotes.iter().map(|&(n, u)| (n.to_owned(), u.to_owned())).collect();
    }

    /// Mapped worktrees for `vcs_roots` and `vcs_repository_at`.
    pub fn set_vcs_repositories(&self, repositories: Vec<RepositoryInfo>) {
        self.state.borrow_mut().repositories = repositories;
    }

    /// Last text copied with [`crate::host::copy_to_clipboard`].
    pub fn clipboard(&self) -> Option<String> {
        self.state.borrow().clipboard.clone()
    }

    /// What [`crate::host::read_clipboard`] finds: text and an image's PNG bytes.
    pub fn set_clipboard(&self, text: Option<&str>, image: Option<&[u8]>) {
        let mut state = self.state.borrow_mut();
        state.clipboard = text.map(str::to_owned);
        state.clipboard_image = image.map(<[u8]>::to_vec);
    }

    /// Calls run as an event handler or background work does (`true`), where reading the
    /// clipboard is denied, or as a command the user ran (`false`, the default).
    pub fn set_unattended(&self, unattended: bool) {
        self.state.borrow_mut().unattended = unattended;
    }

    /// URLs opened with [`crate::host::open_url`], in order.
    pub fn opened_urls(&self) -> Vec<String> {
        self.state.borrow().opened_urls.clone()
    }

    /// The answer the next [`crate::host::pick`], [`crate::host::input`],
    /// [`crate::host::confirm`], [`crate::host::message`] or
    /// [`crate::host::read_key`] gets: the chosen keys, the text (one element),
    /// the pressed key (one element), anything for OK, or `None` for dismissed.
    /// Unscripted prompts are dismissed.
    pub fn answer_next_prompt(&self, answer: Option<&[&str]>) {
        let answer = answer.map(|a| a.iter().map(|&s| s.to_owned()).collect());
        self.state.borrow_mut().answers.push_back(answer);
    }

    /// Script a lookup before the next search picker's final answer.
    pub fn queue_pick_query(&self, text: &str, cursor: Option<&str>) {
        self.state.borrow_mut().pick_queries.push_back((text.to_owned(), cursor.map(str::to_owned)));
    }

    /// Views brought forward with [`crate::host::reveal_view`], in order.
    pub fn revealed_views(&self) -> Vec<String> {
        self.state.borrow().revealed_views.clone()
    }

    /// Anchored `reveal-at` calls recorded by [`crate::host::reveal_view_at`], in order.
    pub fn reveal_view_at_calls(&self) -> Vec<RevealViewAtCall> {
        self.state.borrow().reveal_view_at_calls.clone()
    }

    /// Active stripe badges set with [`crate::host::set_view_badge`], by view id.
    pub fn view_badges(&self) -> BTreeMap<String, String> {
        self.state.borrow().view_badges.clone()
    }

    /// Project roots and optional paths passed to [`crate::Project::refresh_line_markers`], in order.
    pub fn line_marker_refreshes(&self) -> Vec<(String, Option<String>)> {
        self.state.borrow().line_marker_refreshes.clone()
    }

    /// Project roots and optional paths passed to [`crate::Project::refresh_inlay_hints`], in order.
    pub fn inlay_hint_refreshes(&self) -> Vec<(String, Option<String>)> {
        self.state.borrow().inlay_hint_refreshes.clone()
    }

    /// Refresh requests recorded for editor tab titles.
    pub fn tab_title_refreshes(&self) -> Vec<(String, Option<String>)> {
        self.state.borrow().tab_title_refreshes.clone()
    }

    /// Project roots and optional paths passed to [`crate::Project::refresh_rendered_docs`], in order.
    pub fn rendered_doc_refreshes(&self) -> Vec<(String, Option<String>)> {
        self.state.borrow().rendered_doc_refreshes.clone()
    }

    pub fn project_view_refreshes(&self) -> Vec<(String, Option<String>)> {
        self.state.borrow().project_view_refreshes.clone()
    }

    pub fn project_view_selections(&self) -> Vec<(String, String, bool)> {
        self.state.borrow().project_view_selections.clone()
    }

    /// Settings pages opened with [`crate::host::open_settings`], in order.
    pub fn opened_settings(&self) -> Vec<Option<String>> {
        self.state.borrow().opened_settings.clone()
    }

    /// How often [`crate::host::open_permissions`] was called.
    pub fn opened_permissions(&self) -> usize {
        self.state.borrow().opened_permissions
    }

    /// Paths opened with [`crate::host::open_editor_as_text`], in order.
    pub fn opened_as_text(&self) -> Vec<String> {
        self.state.borrow().opened_as_text.clone()
    }

    /// The commit being prepared that [`crate::host::pending_commit`] returns
    /// (`None`: no repository).
    pub fn set_commit_draft(&self, draft: Option<CommitDraft>) {
        self.state.borrow_mut().commit = draft;
    }

    /// The draft as the plugin left it: [`crate::host::set_commit_message`]
    /// replaces the message and moves the revision on.
    pub fn commit_draft(&self) -> Option<CommitDraft> {
        self.state.borrow().commit.clone()
    }

    /// The user edits the draft: its revision moves on, so a later
    /// [`crate::host::set_commit_message`] for the old one is stale.
    pub fn edit_commit_message(&self, message: &str) {
        if let Some(d) = self.state.borrow_mut().commit.as_mut() {
            d.message = message.to_owned();
            d.revision += 1;
        }
    }

    /// Makes `vcs-fetch` fail.
    pub fn fail_fetch(&self, error: Option<Error>) {
        self.state.borrow_mut().fetch_error = error;
    }

    pub fn fetches(&self) -> u32 {
        self.state.borrow().fetches
    }

    /// Files in conflict (project-relative paths): what `Project::vcs_mark_resolved` accepts.
    pub fn set_conflicts(&self, paths: &[&str]) {
        self.state.borrow_mut().conflicts = paths.iter().map(|p| (*p).to_owned()).collect();
    }

    /// Project-relative paths `Project::vcs_mark_resolved` marked resolved, in call order.
    pub fn resolved_conflicts(&self) -> Vec<String> {
        self.state.borrow().resolved.clone()
    }

    /// Diagnostics the plugin published, per path.
    pub fn diagnostics(&self) -> BTreeMap<String, Vec<Diagnostic>> {
        self.state.borrow().diagnostics.clone()
    }

    /// Asks a Run Anything provider (API 1.18) for its entries in the mock project.
    pub fn run_anything_suggest(
        &self,
        provider: &mut impl crate::RunAnything,
        prefix: &str,
        text: &str,
    ) -> Vec<crate::RunAnythingItem> {
        let project = self.invocation().project().expect("mock project").root().expect("mock root");
        provider.suggest(&project, prefix, text).into_iter().take(100).collect()
    }

    /// Runs a Run Anything line (API 1.18) in the mock project: whether it was claimed.
    pub fn run_anything_run(&self, provider: &mut impl crate::RunAnything, prefix: &str, line: &str) -> bool {
        let project = self.invocation().project().expect("mock project").root().expect("mock root");
        provider.run(&project, prefix, line)
    }

    /// Calls a target validator with the mock project's root and launch metadata.
    pub fn validate_run_target(
        &self,
        validator: &mut impl crate::RunTargetValidation,
        target: &str,
        launch: &crate::RunTargetLaunch,
    ) -> Result<(), String> {
        let project = self.invocation().project().expect("mock project").root().expect("mock root");
        validator.validate(&project, target, launch)
    }

    /// Snapshot supplied to optional language-feature and injection traits in native tests.
    pub fn provider_document(&self) -> Option<crate::providers::Document> {
        self.state.borrow().editor.as_ref().map(|e| crate::providers::Document {
            path: e.path.clone(),
            language: e.language.clone(),
            version: e.version,
            text: e.text.clone(),
        })
    }

    /// Asks a provider for completion at `at` in the mock editor's document, as the host
    /// does: [`Providers::completion_list`](crate::providers::Providers::completion_list),
    /// whose `incomplete` says whether typing on asks again. `None` without an editor.
    pub fn completion_list(
        &self,
        provider: &mut impl crate::providers::Providers,
        at: crate::Position,
        trigger: Option<&str>,
    ) -> Option<crate::providers::CompletionList> {
        let document = self.provider_document()?;
        Some(provider.completion_list(&document, at, trigger))
    }

    /// Asks a provider for definition at `at` in the mock editor's document, as the host
    /// does: [`Providers::definition_origin`](crate::providers::Providers::definition_origin).
    /// `None` without an editor.
    pub fn definition_origin(
        &self,
        provider: &mut impl crate::providers::Providers,
        at: crate::Position,
    ) -> Option<crate::providers::DefinitionOrigin> {
        let document = self.provider_document()?;
        Some(provider.definition_origin(&document, at))
    }

    /// Asks a provider for ghost text at `at` in the mock editor's document, as the host
    /// does: [`Providers::inline_completions`](crate::providers::Providers::inline_completions),
    /// keeping the first 8. `None` without an editor.
    pub fn inline_completions(
        &self,
        provider: &mut impl crate::providers::Providers,
        at: crate::Position,
    ) -> Option<Vec<crate::providers::InlineSuggestion>> {
        let document = self.provider_document()?;
        Some(provider.inline_completions(&document, at).into_iter().take(8).collect())
    }

    /// Runs a diagnostics provider against the current mock editor snapshot.
    /// This explicit call replaces the real host's debounce; it needs no capability.
    pub fn refresh_diagnostics(&self, provider: &mut impl crate::diagnostics::DiagnosticsProvider) {
        let document = self.state.borrow().editor.as_ref().map(|e| crate::diagnostics::Document {
            path: e.path.clone(),
            language: e.language.clone(),
            version: e.version,
            text: e.text.clone(),
        });
        if let Some(document) = document {
            let items = provider.diagnostics(&document);
            let mut state = self.state.borrow_mut();
            if items.is_empty() {
                state.provider_diagnostics.remove(&document.path);
            } else {
                state.provider_diagnostics.insert(document.path, items);
            }
        }
    }

    /// Diagnostics returned by the provider, separate from manual publishing.
    pub fn provider_diagnostics(&self) -> BTreeMap<String, Vec<Diagnostic>> {
        self.state.borrow().provider_diagnostics.clone()
    }

    /// Views the plugin asked to refresh, in order.
    pub fn refreshed_views(&self) -> Vec<String> {
        self.state.borrow().refreshed.clone()
    }

    /// `(view, message)` the plugin posted to its views' frames.
    pub fn view_messages(&self) -> Vec<(String, String)> {
        self.state.borrow().view_messages.clone()
    }

    /// Open plugin web tabs keyed by `(tab_id, key)` (`host::open_web_tab`, API 1.23).
    pub fn web_tabs(&self) -> BTreeMap<(String, String), crate::views::WebTab> {
        self.state.borrow().web_tabs.clone()
    }

    /// `(tab_id, key, patch)` calls recorded by `host::update_web_tab` (API 1.23).
    pub fn web_tab_updates(&self) -> Vec<(String, String, crate::views::WebTabPatch)> {
        self.state.borrow().web_tab_updates.clone()
    }

    /// Active pill badge text per `(tab_id, key)` set by `host::set_web_tab_badge` (API 1.24).
    pub fn web_tab_badge_texts(&self) -> BTreeMap<(String, String), String> {
        self.state.borrow().web_tab_badge_texts.clone()
    }

    /// `(tab_id, key)` calls recorded by `host::close_web_tab` (API 1.23).
    pub fn closed_web_tabs(&self) -> Vec<(String, String)> {
        self.state.borrow().closed_web_tabs.clone()
    }

    /// `(tab_id, key, message)` calls recorded by `host::post_tab_message` (API 1.23).
    pub fn tab_messages(&self) -> Vec<(String, String, String)> {
        self.state.borrow().tab_messages.clone()
    }

    pub fn opened_locations(&self) -> Vec<(String, u32, u32)> {
        self.state.borrow().locations.clone()
    }

    /// Registered targets of this mock plugin, scoped by project root.
    pub fn run_targets(&self) -> BTreeMap<(String, String), crate::PluginRunTarget> {
        self.run_targets_with_overrides()
            .into_iter()
            .map(|(key, t)| {
                (
                    key,
                    crate::PluginRunTarget {
                        id: t.id,
                        name: t.name,
                        program: t.program,
                        args: t.args,
                        workdir_args: t.workdir_args,
                        container_root: t.container_root,
                        commands: t.commands.into_iter().map(|c| (c.name, c.args)).collect(),
                    },
                )
            })
            .collect()
    }
    /// Registered targets including per-command working-directory arguments (API 1.5).
    pub fn run_targets_with_overrides(&self) -> BTreeMap<(String, String), crate::PluginRunTargetWithOverrides> {
        self.state.borrow().run_targets.clone()
    }
    /// Configurations available to start_run in native tests.
    /// Run launches recorded as (operation id, configuration id, appended args, debug).
    pub fn configuration_runs(&self) -> Vec<(String, String, Vec<String>, bool)> {
        self.state.borrow().configuration_runs.clone()
    }
    /// Run launches recorded with start options and resolved effective output mode (API 1.18).
    pub fn configuration_run_options(
        &self,
    ) -> Vec<(String, String, Vec<String>, crate::RunStartOptions, crate::OutputMode)> {
        self.state.borrow().configuration_run_options.clone()
    }
    /// Run ids stopped via `host::stop_run` (API 1.21).
    pub fn stopped_runs(&self) -> Vec<String> {
        self.state.borrow().stopped_runs.clone()
    }
    /// Saved configurations created/updated via `host::upsert_run_configuration` (API 1.21).
    pub fn saved_run_configs(&self) -> BTreeMap<String, crate::RunConfigDraft> {
        self.state.borrow().saved_run_configs.clone()
    }
    /// Calls recorded to `host::open_edit_configurations` (API 1.21).
    pub fn opened_edit_configurations(&self) -> Vec<Option<String>> {
        self.state.borrow().opened_edit_configs.clone()
    }
    /// Calls recorded to `host::refresh_run_configurations` as target project root or `None` (API 1.24).
    pub fn refreshed_run_configurations(&self) -> Vec<Option<String>> {
        self.state.borrow().refreshed_run_configurations.clone()
    }
    /// Recorded `fork_agent_session` calls as `(agent, session_id, cwd)` (API 1.18).
    pub fn agent_forks(&self) -> Vec<(String, String, String)> {
        self.state.borrow().agent_forks.clone()
    }
    /// Recorded `start_agent_task` calls (API 1.21).
    pub fn agent_tasks(&self) -> Vec<NewTask> {
        self.state.borrow().agent_tasks.clone()
    }
    /// Sets the cached usage-limit windows returned by `agent_usage_limits(provider)` (API 1.24).
    /// Passing an empty list clears the provider's cached limits.
    pub fn set_agent_usage_limits(&self, provider: &str, limits: Vec<AgentUsageLimit>) {
        let mut s = self.state.borrow_mut();
        if limits.is_empty() {
            s.agent_limits.remove(provider);
        } else {
            s.agent_limits.insert(provider.into(), limits);
        }
    }
    /// Clears cached usage-limit windows for `provider` (API 1.24).
    pub fn clear_agent_usage_limits(&self, provider: &str) {
        self.state.borrow_mut().agent_limits.remove(provider);
    }
    /// Makes the language server `server` run and answer `method` with `result` (JSON).
    /// A server with no answer set is not running: requests to it are not-found.
    pub fn set_language_server_response(&self, server: &str, method: &str, result: &str) {
        self.state.borrow_mut().lsp_responses.insert((server.into(), method.into()), result.into());
    }
    /// The requests the plugin sent to language servers, in order.
    pub fn language_server_requests(&self) -> Vec<MockServerMessage> {
        self.state.borrow().lsp_requests.clone()
    }
    /// The notifications the plugin sent to language servers, in order.
    pub fn language_server_notifications(&self) -> Vec<MockServerMessage> {
        self.state.borrow().lsp_notifications.clone()
    }
    /// Makes another plugin answer `method` of its `api` with `answer` (JSON, or its error).
    /// An API with no answer set is not installed: calls to it are not-found.
    pub fn set_plugin_api(&self, api: &str, method: &str, answer: Result<&str, Error>) {
        self.state.borrow_mut().plugin_apis.insert((api.into(), method.into()), answer.map(str::to_owned));
    }
    /// The calls the plugin made to other plugins' APIs, in order.
    pub fn plugin_api_calls(&self) -> Vec<MockApiCall> {
        self.state.borrow().plugin_api_calls.clone()
    }
    /// The open project, to call an [`ApiProvider`](crate::ApiProvider) as the IDE does.
    pub fn project(&self) -> crate::Project {
        self.invocation().project().expect("the mock has a project")
    }
    /// Number of runtime tool list changes sent to the host.
    pub fn mcp_tools_changes(&self) -> usize {
        self.state.borrow().mcp_tools_changes
    }

    /// Configures only argv discovery; the mock has no token or URL.
    pub fn set_mcp_stdio_command(&self, command: Option<Vec<String>>) {
        self.state.borrow_mut().mcp_stdio = command;
    }
    /// Declares the extension point `point` for this plugin with the contributions
    /// other plugins made to it (as (plugin id, JSON) pairs).
    pub fn set_extension_contributions(&self, point: &str, contributions: Vec<(&str, &str)>) {
        let list = contributions
            .into_iter()
            .map(|(plugin, data)| crate::Contribution { plugin: plugin.into(), data: data.into() })
            .collect();
        self.state.borrow_mut().extension_points.insert(point.into(), list);
    }
    pub fn set_run_configurations(&self, configs: Vec<crate::PluginRunConfiguration>) {
        let mut s = self.state.borrow_mut();
        s.run_configurations = configs.into_iter().map(|c| (c.id.clone(), c)).collect();
        s.execution_configurations.clear();
    }
    /// Configurations with environment, debugger, and default output mode (API 1.18).
    pub fn set_execution_configurations(&self, configs: Vec<crate::PluginExecutionConfiguration>) {
        let mut s = self.state.borrow_mut();
        s.run_configurations = configs.iter().map(|c| (c.launch.config.id.clone(), c.launch.config.clone())).collect();
        s.execution_configurations = configs.into_iter().map(|c| (c.launch.config.id.clone(), c)).collect();
    }
    /// Simulates a user-saved output-mode override in `.openidea/run.toml` (API 1.18).
    pub fn set_user_run_output_override(&self, config: &str, mode: Option<crate::OutputMode>) {
        let mut s = self.state.borrow_mut();
        match mode {
            Some(mode) => {
                s.user_run_output_overrides.insert(config.into(), mode);
            }
            None => {
                s.user_run_output_overrides.remove(config);
            }
        }
    }
    /// Marks a configuration as having stdin file redirection in native tests.
    pub fn set_run_configuration_stdin_file(&self, config: &str, redirected: bool) {
        let mut s = self.state.borrow_mut();
        if redirected {
            s.run_stdin_files.insert(config.into());
        } else {
            s.run_stdin_files.remove(config);
        }
    }
    /// Marks a configuration as targeting a remote run target in native tests.
    pub fn set_run_configuration_remote_target(&self, config: &str, remote: bool) {
        let mut s = self.state.borrow_mut();
        if remote {
            s.run_remote_targets.insert(config.into());
        } else {
            s.run_remote_targets.remove(config);
        }
    }
    /// The project-relative directory a keyed terminal was opened in (API 1.18), if any.
    pub fn terminal_cwd(&self, key: &str) -> Option<String> {
        self.state.borrow().terminal_cwds.get(key).cloned()
    }
    /// Text written through write_terminal.
    pub fn terminal_writes(&self) -> Vec<(String, String)> {
        self.state.borrow().terminal_writes.clone()
    }
    /// Simulates exit, releasing the key for another operation.
    pub fn finish_terminal(&self, key: &str) -> Option<crate::Event> {
        let (id, _, _) = self.state.borrow_mut().terminal_sessions.remove(key)?;
        self.state.borrow_mut().terminal_cwds.remove(key);
        Some(crate::Event::Other {
            kind: "terminal-exited".into(),
            data: serde_json::to_string(&crate::TerminalExited { id, key: key.into(), status: Some(0), closed: false })
                .unwrap(),
        })
    }
    pub fn opened_review_diffs(&self) -> Vec<(crate::FileDiff, String, String, crate::DiffReview)> {
        self.state.borrow().review_diffs.clone()
    }
    /// Where `open_review_diff_at` scrolled each review diff: its index in
    /// [`opened_review_diffs`](Self::opened_review_diffs), the line and side.
    pub fn opened_review_diff_positions(&self) -> Vec<(usize, u32, crate::ReviewSide)> {
        self.state.borrow().review_diff_positions.clone()
    }
    pub fn diff_review_replies(&self) -> Vec<(String, Result<crate::DiffReview, String>)> {
        self.state.borrow().review_replies.clone()
    }

    /// Diffs the plugin opened (`open_diff` sides are always `Some`), with their file names.
    pub fn opened_diffs(&self) -> Vec<(crate::FileDiff, Option<String>)> {
        self.state.borrow().diffs.clone()
    }

    /// Where `open_file_diff_at` scrolled each diff: its index in [`opened_diffs`](Self::opened_diffs), the line and side.
    pub fn opened_diff_positions(&self) -> Vec<(usize, u32, crate::ReviewSide)> {
        self.state.borrow().diff_positions.clone()
    }

    /// Terminals the plugin opened.
    pub fn terminals(&self) -> Vec<MockTerminal> {
        self.state.borrow().terminals.clone()
    }

    /// Log tabs the plugin opened, the latest of each key last.
    pub fn log_tabs(&self) -> Vec<MockLogTab> {
        self.state.borrow().log_tabs.clone()
    }

    /// The value of one of the plugin's settings, as JSON (`true`, `"text"`).
    pub fn set_setting(&self, key: &str, json: &str) {
        self.state.borrow_mut().settings.insert(key.into(), json.into());
    }

    /// The UI language [`crate::host::locale`] reports (`en` by default).
    pub fn set_locale(&self, tag: &str) {
        self.state.borrow_mut().locale = Some(tag.into());
    }

    /// The language id [`crate::host::language_for_path`] returns for files with this name;
    /// `None` by default. Folders in `path` are ignored, as on the host.
    pub fn set_language_for_path(&self, path: &str, language: Option<&str>) {
        let name = path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned();
        let languages = &mut self.state.borrow_mut().language_for_path;
        match language {
            Some(language) => languages.insert(name, language.to_owned()),
            None => languages.remove(&name),
        };
    }

    /// Input source returned by the mock desktop; `None` by default.
    pub fn set_input_method(&self, snapshot: Option<InputMethodSnapshot>) {
        self.state.borrow_mut().input_method = snapshot;
    }

    /// The appearance [`crate::host::appearance`] reports ([`Appearance::Light`] by default).
    pub fn set_appearance(&self, appearance: Appearance) {
        self.state.borrow_mut().appearance = appearance;
    }

    /// Registers the result of a stable action or plugin command.
    pub fn on_command(&self, id: &str, handler: impl Fn(Option<&str>) -> Result<Option<String>, Error> + 'static) {
        let mut state = self.state.borrow_mut();
        state.owned_commands.remove(id);
        state.commands.insert(id.into(), Rc::new(handler));
    }
    /// Queues the raw browser query returned by the next loopback wait.
    pub fn queue_loopback_query(&self, query: Option<&str>) {
        self.state.borrow_mut().loopback_queries.push_back(query.map(str::to_owned));
    }

    /// Declares a secret the plugin is allowed to store (the mock has no manifest).
    pub fn declare_secret(&self, name: &str) {
        self.state.borrow_mut().declared_secrets.insert(name.into());
    }
    /// The plugin's read-only output buffers.
    pub fn output(&self) -> BTreeMap<String, String> {
        self.state.borrow().output.clone()
    }

    /// A secret the user stored.
    pub fn set_secret(&self, name: &str, value: &str) {
        self.state.borrow_mut().declared_secrets.insert(name.into());
        self.state.borrow_mut().secrets.insert(name.into(), value.into());
    }

    /// Answers the plugin's HTTP requests (secrets already filled in).
    pub fn on_fetch(&self, handler: impl Fn(&HttpRequest) -> Result<HttpResponse, Error> + 'static) {
        self.state.borrow_mut().net = Some(Box::new(handler));
    }

    /// Requests the plugin made, as sent (secrets filled in).
    pub fn requests(&self) -> Vec<HttpRequest> {
        self.state.borrow().requests.clone()
    }

    /// The options of each of [`Self::requests`], in the same order. The mock
    /// follows no redirects itself: the [`Self::on_fetch`] answer is the outcome.
    pub fn request_options(&self) -> Vec<HttpOptions> {
        self.state.borrow().request_options.clone()
    }

    /// Sets a process grant for tests. A granted program defaults to Ready.
    /// Register it with [`Self::on_process`] to simulate installation, then
    /// queue the user's decision with [`Self::answer_next_prompt`].
    pub fn set_program_state(&self, program: &str, state: ProgramState) {
        let mut s = self.state.borrow_mut();
        let cap = format!("process:{program}");
        s.capabilities.retain(|c| c != &cap);
        if state != ProgramState::NotGranted {
            s.capabilities.push(cap);
        }
        s.program_states.insert(program.into(), state);
    }

    /// What running `process:<program>` does: `(args, stdin) → output`.
    pub fn on_process(
        &self,
        program: &str,
        handler: impl Fn(&[String], Option<&str>) -> Result<ProcessOutput, Error> + 'static,
    ) {
        self.state.borrow_mut().processes.insert(program.into(), Box::new(handler));
    }

    pub fn process_runs(&self) -> Vec<ProcessRun> {
        self.state.borrow().runs.clone()
    }

    /// A context as `activate` receives it.
    pub fn context(&self, plugin_id: &str) -> Context {
        Context {
            plugin_id: plugin_id.into(),
            plugin_version: "0.0.0".into(),
            api_version: crate::API_VERSION.into(),
            capabilities: self.state.borrow().capabilities.clone(),
        }
    }
}

impl Drop for MockHost {
    fn drop(&mut self) {
        CURRENT.with(|c| {
            let mut cur = c.borrow_mut();
            if cur.as_ref().is_some_and(|s| Rc::ptr_eq(s, &self.state)) {
                *cur = None;
            }
        });
    }
}

#[doc(hidden)]
#[derive(Clone, Copy)]
pub struct MockInvocation<'a>(PhantomData<&'a ()>);

#[doc(hidden)]
pub struct MockProject {
    root: String,
    generation: u64,
}

fn make_mock_project(s: &State, root: String) -> MockProject {
    let generation = s.project_generations.get(&root).copied().unwrap_or(1);
    MockProject { root, generation }
}

#[doc(hidden)]
pub struct MockEditor;

#[doc(hidden)]
pub struct MockTaskRes {
    index: usize,
}

impl Drop for MockTaskRes {
    fn drop(&mut self) {
        current::with(|s| {
            if let Some(t) = s.tasks.get_mut(self.index) {
                t.ended = true;
            }
        })
    }
}

#[doc(hidden)]
pub mod current {
    //! The host functions, backed by the installed mock.
    pub use super::ipc::{ConnectionRes, ipc_close, ipc_connect, ipc_read, ipc_write};
    use super::*;
    use crate::host::{WebSocketBatch, WebSocketRequest};

    pub type InvocationRef<'a> = MockInvocation<'a>;
    pub type ProjectRes = MockProject;
    pub type EditorRes = MockEditor;
    pub type TaskRes = MockTaskRes;
    pub type WebSocketRes = u64;

    pub(super) fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
        CURRENT.with(|c| {
            let cur = c.borrow();
            let state = cur.as_ref().expect("no mock host: call openidea_plugin::mock::MockHost::install() first");
            f(&mut state.borrow_mut())
        })
    }

    fn require(s: &State, cap: &str) -> Result<(), Error> {
        if s.capabilities.iter().any(|c| c == cap) { Ok(()) } else { Err(Error::Denied(cap.to_owned())) }
    }

    /// `fs.read:<base>` (or `fs.write:<base>`) covers `<base>` itself and what is
    /// under it: `/a` covers `/a/b` but not `/ab`.
    const PLUGIN_DIR: &str = "/openidea/plugin-data/mock/files";

    fn is_private_path(path: &str) -> bool {
        (path == PLUGIN_DIR || path.starts_with(&format!("{PLUGIN_DIR}/")))
            && !path.split(['/', '\\']).any(|part| part == "..")
    }

    fn require_fs(s: &State, kind: &str, path: &str) -> Result<(), Error> {
        if path.split(['/', '\\']).any(|part| part == "..") {
            return Err(Error::Denied(format!("{kind}:{path}")));
        }
        if is_private_path(path) {
            return Ok(());
        }
        let prefix = format!("{kind}:");
        let covered = s.capabilities.iter().any(|c| match c.strip_prefix(&prefix) {
            Some(base) => {
                let base = base.trim_end_matches(['/', '\\']);
                !base.is_empty()
                    && (path == base
                        || matches!(path.strip_prefix(base), Some(rest) if rest.starts_with('/') || rest.starts_with('\\')))
            }
            None => false,
        });
        if covered { Ok(()) } else { Err(Error::Denied(format!("{prefix}{path}"))) }
    }

    /// The paths `fs` takes are absolute; `~/…` is the user's home on the real
    /// host, and the mock resolves nothing, so add it to the mock as it is.
    fn check_absolute(path: &str) -> Result<(), Error> {
        let bytes = path.as_bytes();
        let drive = bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\');
        if path.starts_with('/') || drive {
            Ok(())
        } else {
            Err(Error::Invalid(format!("{path}: use an absolute path (or ~/…)")))
        }
    }

    /// `fs` checks what the real host checks, minus canonicalisation: absolute
    /// path, then a grant covering it.
    fn check_external(s: &State, kind: &str, path: &str) -> Result<(), Error> {
        check_absolute(path)?;
        require_fs(s, kind, path)
    }

    /// The directory `path` lives in: `/a/b` → `/a`, `/a` → `/`, `C:\a` → `C:\`.
    fn parent_dir(path: &str) -> Option<&str> {
        let cut = path.rfind(['/', '\\'])?;
        let root = cut == 0 || (cut == 2 && path.as_bytes()[1] == b':');
        Some(&path[..if root { cut + 1 } else { cut }])
    }

    /// Files the mock holds under `dir`.
    fn has_children(s: &State, dir: &str) -> bool {
        let under =
            |p: &String| matches!(p.strip_prefix(dir), Some(rest) if rest.starts_with('/') || rest.starts_with('\\'));
        s.external.keys().any(under)
    }

    /// The mock holds no file system, so a directory exists when a grant names
    /// it or a registered file lives under it — plus the root of a volume.
    fn dir_exists(s: &State, dir: &str) -> bool {
        let dir = dir.trim_end_matches(['/', '\\']);
        if dir.is_empty() || dir.ends_with(':') {
            return true;
        }
        let granted = ["fs.read:", "fs.write:"].iter().any(|kind| {
            s.capabilities
                .iter()
                .filter_map(|c| c.strip_prefix(kind))
                .any(|base| base.trim_end_matches(['/', '\\']) == dir)
        });
        dir == PLUGIN_DIR || granted || has_children(s, dir)
    }

    /// What a write has to get past: an `fs.write` grant, a path that is not a
    /// directory, and a parent directory that exists.
    fn check_writable(s: &State, path: &str) -> Result<(), Error> {
        check_external(s, "fs.write", path)?;
        if path == PLUGIN_DIR || has_children(s, path) {
            return Err(Error::Invalid(format!("{path}: is a directory")));
        }
        if s.editor.as_ref().is_some_and(|e| e.path == path && e.version > 1) {
            return Err(Error::Invalid(format!("{path}: unsaved changes")));
        }
        match parent_dir(path) {
            Some(dir) if dir_exists(s, dir) => Ok(()),
            Some(dir) => Err(Error::Invalid(format!("{dir}: no such directory"))),
            None => Err(Error::Invalid(format!("{path}: expected a file path"))),
        }
    }

    pub fn log(level: LogLevel, message: &str) {
        with(|s| s.logs.push((level, message.to_owned())))
    }

    pub fn notify(level: NotificationLevel, title: &str, body: &str) {
        with(|s| s.notifications.push(Notification { level, title: title.into(), body: body.into() }))
    }

    /// The host's checks, except that the commands are declared (the mock has no manifest).
    pub fn notify_with_actions(
        level: NotificationLevel,
        title: &str,
        body: &str,
        actions: &[NotificationAction],
    ) -> Result<(), Error> {
        check_actions(actions)?;
        with(|s| {
            let notification = Notification { level, title: title.into(), body: body.into() };
            s.notifications.push(notification.clone());
            s.action_notifications.push(ActionNotification { notification, actions: actions.to_vec() });
        });
        Ok(())
    }

    /// `pick` anchored at 0-based `line` of `path`: records the anchor and
    /// resolves from the queued answers, like `pick`.
    pub fn pick_at(title: &str, path: &str, line: u32, items: &[PickItem]) -> Result<Option<String>, Error> {
        let b = path.as_bytes();
        let absolute = path.starts_with('/')
            || path.starts_with("\\")
            || (b.first().is_some_and(u8::is_ascii_alphabetic)
                && b.get(1) == Some(&b':')
                && matches!(b.get(2), Some(b'/' | b'\\')));
        if !absolute || path.len() > 8192 || path.chars().any(char::is_control) {
            return Err(Error::Invalid("expected an absolute UI path of at most 8192 bytes".into()));
        }
        let keys = pick_many(title, items)?;
        let chosen = match keys {
            Some(keys) if keys.len() > 1 => return Err(Error::Invalid("more than one item chosen".into())),
            keys => keys.and_then(|keys| keys.into_iter().next()),
        };
        with(|s| {
            s.pick_at_calls.push(PickAtCall {
                title: title.into(),
                path: path.into(),
                line,
                keys: chosen.clone().into_iter().collect(),
            });
        });
        Ok(chosen)
    }

    /// The checks of `notify_with_actions`; a project no longer open is `NotFound`.
    pub fn notify_project(
        p: &ProjectRes,
        level: NotificationLevel,
        title: &str,
        body: &str,
        actions: &[NotificationAction],
    ) -> Result<(), Error> {
        let open = with(|s| s.root.iter().chain(&s.other_projects).any(|root| *root == p.root));
        if !open {
            return Err(Error::NotFound(format!("the project {} is not open", p.root)));
        }
        check_actions(actions)?;
        let notification = Notification { level, title: title.into(), body: body.into() };
        let sent = ActionNotification { notification, actions: actions.to_vec() };
        with(|s| s.project_notifications.push((p.root.clone(), sent)));
        Ok(())
    }

    fn check_actions(actions: &[NotificationAction]) -> Result<(), Error> {
        if actions.len() > 3 {
            return Err(Error::Invalid("a notification has at most 3 actions".into()));
        }
        for a in actions {
            if a.label.trim().is_empty() || a.label.len() > 256 || a.label.chars().any(char::is_control) {
                return Err(Error::Invalid(format!("invalid action label {:?}", a.label)));
            }
            if a.argument.as_ref().is_some_and(|arg| arg.len() > 64 << 10) {
                return Err(Error::Invalid("an action argument is limited to 64 KiB".into()));
            }
        }
        Ok(())
    }

    pub fn set_status_item(id: &str, item: &StatusItem) {
        with(|s| {
            s.status_menus.remove(id);
            s.status.insert(id.to_owned(), item.clone())
        });
    }

    /// The host's entry limit; it also checks the commands against the plugin's declarations.
    pub fn set_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
        if menu.len() > 64 {
            return Err(Error::Invalid("a status item menu has at most 64 entries".into()));
        }
        with(|s| {
            s.status.insert(id.to_owned(), item.clone());
            s.status_menus.insert(id.to_owned(), menu.to_vec());
        });
        Ok(())
    }

    pub fn set_window_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
        if menu.len() > 64 {
            return Err(Error::Invalid("a status item menu has at most 64 entries".into()));
        }
        with(|s| {
            s.window_status.insert(id.to_owned(), item.clone());
            s.status_menus.insert(id.to_owned(), menu.to_vec());
        });
        Ok(())
    }

    /// The host's count and length limits; it also refuses patterns that could
    /// backtrack for long, which the mock doesn't check.
    pub fn set_console_rules(rules: &[ConsoleRule]) -> Result<(), Error> {
        if rules.len() > 100 {
            return Err(Error::Invalid("at most 100 console rules".into()));
        }
        if let Some(i) = rules.iter().position(|r| r.pattern.is_empty() || r.pattern.len() > 512) {
            return Err(Error::Invalid(format!("console rule {i}: a pattern is 1-512 bytes")));
        }
        with(|s| s.console_rules = rules.to_vec());
        Ok(())
    }

    pub fn set_console_links(rules: &[ConsoleLinkRule]) -> Result<(), Error> {
        if rules.len() > 100 {
            return Err(Error::Invalid("at most 100 console link rules".into()));
        }
        if let Some(i) = rules.iter().position(|r| r.pattern.is_empty() || r.pattern.len() > 512) {
            return Err(Error::Invalid(format!("console link rule {i}: a pattern is 1-512 bytes")));
        }
        with(|s| {
            for r in rules {
                if r.command.is_empty() {
                    return Err(Error::Invalid("console link rule: command must be non-empty".into()));
                }
                let declared = s.owned_commands.contains(&r.command)
                    || s.owned_commands.contains(&format!("plugin.mock.{}", r.command));
                if !declared {
                    return Err(Error::Invalid(format!("undeclared command `{}`", r.command)));
                }
            }
            s.console_links = rules.to_vec();
            Ok(())
        })
    }

    pub fn set_window_status_item(id: &str, item: &StatusItem) -> Result<(), Error> {
        with(|s| {
            s.window_status.insert(id.into(), item.clone());
        });
        Ok(())
    }
    pub fn remove_window_status_item(id: &str) -> Result<(), Error> {
        with(|s| {
            s.window_status.remove(id);
        });
        Ok(())
    }
    pub fn execute_command(id: &str, arg: Option<&str>) -> Result<Option<String>, Error> {
        let handler = with(|s| {
            if !s.owned_commands.contains(id) {
                require(s, "ide.commands")?;
            }
            if s.command_depth >= 8 {
                return Err(Error::Invalid("command nesting limit (8)".into()));
            }
            let handler = s.commands.get(id).cloned().ok_or_else(|| Error::NotFound(id.into()))?;
            s.command_depth += 1;
            Ok(handler)
        })?;
        let result = handler(arg);
        with(|s| s.command_depth -= 1);
        result
    }
    pub fn remove_status_item(id: &str) {
        with(|s| s.status.remove(id));
    }

    pub fn set_context(key: &str, value: ContextValue) -> Result<(), Error> {
        with(|s| s.context.insert(key.to_owned(), value));
        Ok(())
    }

    pub fn remove_context(key: &str) {
        with(|s| s.context.remove(key));
    }

    pub fn copy_to_clipboard(text: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "clipboard")?;
            s.clipboard = Some(text.to_owned());
            s.clipboard_image = None;
            Ok(())
        })
    }

    pub fn read_clipboard() -> Result<ClipboardContent, Error> {
        with(|s| {
            require(s, "clipboard.read")?;
            // A command run through `execute_command` is not one the user ran.
            if s.unattended || s.command_depth > 0 {
                return Err(Error::Denied("clipboard.read (only in a command or view action the user ran)".into()));
            }
            let text = s.clipboard.clone().filter(|t| !t.is_empty());
            Ok(ClipboardContent { text, image: s.clipboard_image.clone() })
        })
    }

    pub fn locale() -> String {
        with(|s| s.locale.clone().unwrap_or_else(|| "en".into()))
    }

    pub fn appearance() -> Appearance {
        with(|s| s.appearance)
    }

    pub fn http_environment(path: Option<&str>) -> Option<String> {
        with(|s| {
            if let Some(p) = path
                && let Some(v) = s.http_environments.get(p)
            {
                return Some(v.clone());
            }
            s.http_environments.get("").cloned()
        })
    }

    pub fn set_http_environment(path: Option<&str>, environment: Option<&str>) -> Result<(), Error> {
        with(|s| {
            let key = path.unwrap_or("").to_owned();
            if let Some(env) = environment.filter(|e| !e.is_empty()) {
                s.http_environments.insert(key, env.to_owned());
                s.http_environments.insert(String::new(), env.to_owned());
            } else {
                s.http_environments.remove(&key);
                s.http_environments.remove("");
            }
            Ok(())
        })
    }

    pub fn open_url(url: &str) -> Result<(), Error> {
        let trimmed = url.trim();
        if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
            return Err(Error::Invalid(format!("{url:?}: expected an http:// or https:// URL")));
        }
        with(|s| {
            s.opened_urls.push(trimmed.to_owned());
            Ok(())
        })
    }

    pub fn pick_file(_title: &str, _dialog: &crate::FileDialog) -> Result<Option<String>, Error> {
        let path = with(|s| s.answers.pop_front().flatten()).and_then(|a| a.into_iter().next());
        if let Some(path) = &path {
            ui_path(path)?;
        }
        Ok(path)
    }

    pub fn pick_directory(_title: &str, initial: Option<&str>) -> Result<Option<String>, Error> {
        if let Some(path) = initial {
            ui_path(path)?;
        }
        Ok(with(|s| s.answers.pop_front().flatten()).and_then(|a| a.into_iter().next()))
    }

    pub fn open_project(path: &str, new_window: bool) -> Result<(), Error> {
        ui_path(path)?;
        with(|s| s.opened_projects.push((path.to_owned(), new_window)));
        Ok(())
    }

    /// The host's check: an absolute path on the UI machine, whatever its OS.
    fn ui_path(path: &str) -> Result<(), Error> {
        let b = path.as_bytes();
        let absolute = path.starts_with('/')
            || path.starts_with("\\\\")
            || (b.first().is_some_and(u8::is_ascii_alphabetic)
                && b.get(1) == Some(&b':')
                && matches!(b.get(2), Some(b'/' | b'\\')));
        if !absolute || path.len() > 8192 || path.chars().any(char::is_control) {
            return Err(Error::Invalid("expected an absolute UI directory path of at most 8192 bytes".into()));
        }
        Ok(())
    }

    pub fn pick(title: &str, items: &[PickItem]) -> Result<Option<String>, Error> {
        let keys = pick_many(title, items)?;
        match keys {
            Some(keys) if keys.len() > 1 => Err(Error::Invalid("more than one item chosen".into())),
            keys => Ok(keys.and_then(|keys| keys.into_iter().next())),
        }
    }

    pub fn pick_search(
        title: &str,
        initial: &[PickItem],
        multiple: bool,
        mut search: impl FnMut(&str, Option<&str>) -> Result<crate::PickPage, Error>,
    ) -> Result<Option<Vec<String>>, Error> {
        let mut items = initial.to_vec();
        while let Some((text, cursor)) = with(|s| s.pick_queries.pop_front()) {
            if let Ok(page) = search(&text, cursor.as_deref()) {
                items.extend(page.items);
            }
        }
        if multiple { pick_many(title, &items) } else { Ok(pick(title, &items)?.map(|key| vec![key])) }
    }

    pub fn pick_many(_title: &str, items: &[PickItem]) -> Result<Option<Vec<String>>, Error> {
        let answer = with(|s| s.answers.pop_front().flatten());
        let Some(keys) = answer else { return Ok(None) };
        if let Some(unknown) = keys.iter().find(|k| !items.iter().any(|i| &i.key == *k)) {
            return Err(Error::Invalid(format!("{unknown:?} is not one of the items")));
        }
        Ok(Some(keys))
    }

    pub fn input(_prompt: &str, _value: Option<&str>) -> Result<Option<String>, Error> {
        Ok(with(|s| s.answers.pop_front().flatten()).and_then(|a| a.into_iter().next()))
    }

    pub fn input_multiline(_prompt: &str, _value: Option<&str>) -> Result<Option<String>, Error> {
        Ok(with(|s| s.answers.pop_front().flatten()).and_then(|a| a.into_iter().next()))
    }

    pub fn read_key() -> Result<Option<String>, Error> {
        with(|s| require(s, "events.input"))?;
        Ok(with(|s| s.answers.pop_front().flatten()).and_then(|a| a.into_iter().next()))
    }

    pub fn confirm(_title: &str, _body: &str) -> Result<bool, Error> {
        Ok(with(|s| s.answers.pop_front().flatten()).is_some())
    }

    pub fn message(kind: NotificationLevel, title: &str, body: &str) -> Result<(), Error> {
        with(|s| {
            s.message_calls.push(MessageCall { level: kind, title: title.into(), body: body.into() });
            let _ = s.answers.pop_front();
        });
        Ok(())
    }

    pub fn reveal_view(view: &str) -> Result<(), Error> {
        with(|s| s.revealed_views.push(view.to_owned()));
        Ok(())
    }

    pub fn reveal_view_at(view: &str, path: &str, range: Range) -> Result<(), Error> {
        let b = path.as_bytes();
        let absolute = path.starts_with('/')
            || path.starts_with("\\\\")
            || (b.first().is_some_and(u8::is_ascii_alphabetic)
                && b.get(1) == Some(&b':')
                && matches!(b.get(2), Some(b'/' | b'\\')));
        if !absolute || path.len() > 8192 || path.chars().any(char::is_control) {
            return Err(Error::Invalid("expected an absolute UI path of at most 8192 bytes".into()));
        }
        with(|s| {
            s.reveal_view_at_calls.push(RevealViewAtCall { view: view.to_owned(), path: path.to_owned(), range });
        });
        Ok(())
    }

    pub fn set_view_badge(view: &str, badge: Option<&str>) -> Result<(), Error> {
        let normalized = match badge {
            None => None,
            Some(raw) => {
                if raw.chars().count() > 4 {
                    return Err(Error::Invalid("view badge is limited to 4 characters".into()));
                }
                if raw.chars().any(char::is_control) {
                    return Err(Error::Invalid("view badge must not contain control characters".into()));
                }
                let text = raw.trim();
                if text.is_empty() {
                    None
                } else if text.bytes().all(|b| b.is_ascii_digit()) {
                    let count: u32 = text.parse().unwrap_or(u32::MAX);
                    if count == 0 {
                        None
                    } else if count > 99 {
                        Some("99+".to_owned())
                    } else {
                        Some(count.to_string())
                    }
                } else {
                    Some(text.to_owned())
                }
            }
        };
        with(|s| match normalized {
            Some(value) => {
                s.view_badges.insert(view.to_owned(), value);
            }
            None => {
                s.view_badges.remove(view);
            }
        });
        Ok(())
    }

    pub fn storage_get(key: &str) -> Result<Option<String>, Error> {
        with(|s| {
            require(s, "storage")?;
            Ok(s.storage.get(key).cloned())
        })
    }

    pub fn storage_set(key: &str, value: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "storage")?;
            s.storage.insert(key.to_owned(), value.to_owned());
            Ok(())
        })
    }

    pub fn storage_delete(key: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "storage")?;
            s.storage.remove(key);
            Ok(())
        })
    }

    pub fn storage_keys(prefix: &str) -> Result<Vec<String>, Error> {
        with(|s| {
            require(s, "storage")?;
            Ok(s.storage.keys().filter(|k| k.starts_with(prefix)).cloned().collect())
        })
    }

    pub fn projects() -> Result<Vec<ProjectRes>, Error> {
        with(|s| {
            require(s, "project.read")?;
            Ok(s.root.iter().chain(&s.other_projects).map(|root| make_mock_project(s, root.clone())).collect())
        })
    }

    pub fn project_of(path: &str) -> Option<ProjectRes> {
        let path = path.replace('\\', "/");
        let absolute =
            path.starts_with('/') || (path.as_bytes().get(1) == Some(&b':') && path.as_bytes().get(2) == Some(&b'/'));
        if !absolute || path.split('/').any(|part| part == "..") {
            return None;
        }
        with(|s| {
            s.root
                .iter()
                .chain(&s.other_projects)
                .filter(|root| {
                    let root = root.replace('\\', "/");
                    path == root
                        || path.strip_prefix(root.trim_end_matches('/')).is_some_and(|rest| rest.starts_with('/'))
                })
                .max_by_key(|root| root.replace('\\', "/").split('/').count())
                .map(|root| make_mock_project(s, root.clone()))
        })
    }

    /// The mock's project: every mocked call serves its window.
    pub fn invoking_project() -> Option<ProjectRes> {
        with(|s| s.root.clone().map(|root| make_mock_project(s, root)))
    }

    pub fn project_root(p: &ProjectRes) -> Result<String, Error> {
        with(|s| {
            require(s, "project.read")?;
            Ok(p.root.clone())
        })
    }

    pub fn project_generation(p: &ProjectRes) -> Result<u64, Error> {
        Ok(p.generation)
    }

    /// `path` inside `p`'s root as a project-relative key, or `Invalid` for a
    /// path leaving the root (as the host does).
    fn rel_in_root<'a>(p: &ProjectRes, path: &'a str) -> Result<&'a str, Error> {
        let root = p.root.as_str();
        let rel = path.strip_prefix(root).map(|p| p.trim_start_matches('/')).unwrap_or(path);
        if rel.starts_with('/') || rel.split('/').any(|seg| seg == "..") {
            return Err(Error::Invalid(format!("{path}: access outside the project root is not allowed")));
        }
        Ok(rel)
    }

    fn path_known(s: &State, p: &ProjectRes, path: &str, rel: &str) -> bool {
        let root = p.root.as_str();
        s.files.contains_key(rel)
            || s.files.contains_key(path)
            || s.dirs.contains(rel)
            || s.dirs.contains(path)
            || s.editor.as_ref().is_some_and(|e| e.path == path || e.path == format!("{root}/{rel}"))
    }

    pub fn project_read(p: &ProjectRes, path: &str) -> Result<String, Error> {
        with(|s| {
            require(s, "project.read")?;
            let root = p.root.as_str();
            let rel = rel_in_root(p, path)?;
            let open = s.editor.as_ref().filter(|e| e.path == path || e.path == format!("{root}/{rel}"));
            if let Some(e) = open {
                return Ok(e.text.clone());
            }
            s.files.get(rel).or_else(|| s.files.get(path)).cloned().ok_or_else(|| Error::NotFound(path.into()))
        })
    }

    pub fn project_read_files(p: &ProjectRes, paths: &[&str]) -> Result<Vec<Option<String>>, Error> {
        with(|s| {
            require(s, "project.read")?;
            if paths.len() > MAX_BATCH_READ_FILES {
                return Err(Error::Invalid(format!(
                    "read-files accepts at most {MAX_BATCH_READ_FILES} paths per call; split into smaller batches"
                )));
            }
            let root = p.root.as_str();
            let mut out = Vec::with_capacity(paths.len());
            let mut total = 0usize;
            for path in paths {
                let text = match rel_in_root(p, path) {
                    Ok(rel) => {
                        let open = s.editor.as_ref().filter(|e| e.path == *path || e.path == format!("{root}/{rel}"));
                        if let Some(editor) = open {
                            Some(editor.text.clone())
                        } else {
                            s.files.get(rel).or_else(|| s.files.get(*path)).cloned()
                        }
                    }
                    Err(_) => None,
                };
                if let Some(text) = &text {
                    total = total.saturating_add(text.len());
                }
                out.push(text);
            }
            if total > MAX_BATCH_READ_BYTES {
                return Err(Error::Invalid(format!(
                    "read-files returns at most {} MiB of text per call; split into smaller batches",
                    MAX_BATCH_READ_BYTES >> 20
                )));
            }
            Ok(out)
        })
    }

    pub fn project_read_bytes(p: &ProjectRes, path: &str) -> Result<Vec<u8>, Error> {
        with(|s| {
            require(s, "project.read")?;
            let rel = rel_in_root(p, path)?;
            // The bytes on disk: an open editor's text does not apply.
            s.file_bytes
                .get(rel)
                .or_else(|| s.file_bytes.get(path))
                .cloned()
                .or_else(|| s.files.get(rel).or_else(|| s.files.get(path)).map(|t| t.as_bytes().to_vec()))
                .ok_or_else(|| Error::NotFound(path.into()))
        })
    }

    pub fn project_write(p: &ProjectRes, path: &str, text: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "project.write")?;
            let rel = rel_in_root(p, path)?;
            if s.editor.as_ref().is_some_and(|e| e.path == path || e.path == format!("{}/{rel}", p.root)) {
                return Err(Error::Invalid(format!("{path}: the editor has unsaved changes; save it first")));
            }
            s.files.insert(rel.to_string(), text.to_owned());
            Ok(())
        })
    }

    pub fn project_exists(p: &ProjectRes, path: &str) -> Result<bool, Error> {
        with(|s| {
            require(s, "project.read")?;
            let rel = rel_in_root(p, path)?;
            Ok(rel.is_empty() || path_known(s, p, path, rel))
        })
    }

    pub fn project_symbols(p: &ProjectRes, query: &str, limit: u32) -> Result<Vec<SymbolInfo>, Error> {
        with(|s| {
            require(s, "project.read")?;
            if query.len() > 256 {
                return Err(Error::Invalid("symbol query exceeds 256 UTF-8 bytes".into()));
            }
            if !s.root.iter().chain(&s.other_projects).any(|root| *root == p.root) {
                return Err(Error::NotFound("the project is no longer open".into()));
            }
            let query = query.trim().to_lowercase();
            Ok(s.symbols
                .get(&p.root)
                .into_iter()
                .flatten()
                .filter(|symbol| {
                    !query.is_empty()
                        && symbol.name.to_lowercase().contains(&query)
                        && symbol
                            .location
                            .path
                            .strip_prefix(p.root.trim_end_matches('/'))
                            .is_some_and(|rest| rest.starts_with('/'))
                })
                .take(limit.min(1000) as usize)
                .cloned()
                .collect())
        })
    }

    pub fn project_stat(p: &ProjectRes, path: &str) -> Result<FileStat, Error> {
        with(|s| {
            require(s, "project.read")?;
            let rel = rel_in_root(p, path)?;
            if !path_known(s, p, path, rel) {
                return if rel.is_empty() {
                    Ok(FileStat { kind: FileKind::Directory, size: 0, modified: None })
                } else {
                    Err(Error::NotFound(path.into()))
                };
            }
            let file = s.files.get(rel).or_else(|| s.files.get(path));
            let open = s.editor.as_ref().filter(|e| e.path == path || e.path == format!("{}/{rel}", p.root));
            let kind = if file.is_some() || open.is_some() { FileKind::File } else { FileKind::Directory };
            let size = file.or_else(|| open.map(|e| &e.text)).map_or(0, |t| t.len() as u64);
            Ok(FileStat { kind, size, modified: None })
        })
    }

    pub fn fs_plugin_dir() -> Result<String, Error> {
        Ok(PLUGIN_DIR.to_owned())
    }

    pub fn fs_read_file(path: &str) -> Result<String, Error> {
        with(|s| {
            check_external(s, "fs.read", path)?;
            // Unsaved editor contents win, as on the real host.
            if let Some(e) = s.editor.as_ref().filter(|e| e.path == path) {
                return Ok(e.text.clone());
            }
            s.external_text(path)
        })
    }

    pub fn fs_read_bytes(path: &str) -> Result<Vec<u8>, Error> {
        with(|s| {
            check_external(s, "fs.read", path)?;
            s.external.get(path).map(|file| file.bytes.clone()).ok_or_else(|| Error::NotFound(path.into()))
        })
    }

    fn source_file<'a>(s: &'a State, path: &str) -> Result<&'a Rc<ExternalFile>, Error> {
        check_external(s, "fs.read", path)?;
        s.external.get(path).ok_or_else(|| {
            if path == PLUGIN_DIR || has_children(s, path) {
                Error::Invalid(format!("{path}: not a file"))
            } else {
                Error::NotFound(path.into())
            }
        })
    }

    pub fn fs_read_range(path: &str, offset: u64, max: u32) -> Result<crate::host::fs::ByteRange, Error> {
        with(|s| {
            let bytes = &source_file(s, path)?.bytes;
            let size = bytes.len() as u64;
            let offset = offset.min(size);
            let len = u64::from(max).min(16 << 20).min(size - offset);
            let data = bytes[offset as usize..(offset + len) as usize].to_vec();
            Ok(crate::host::fs::ByteRange { offset, data, size })
        })
    }

    pub fn fs_source_version_of(path: &str) -> Result<crate::host::fs::SourceVersion, Error> {
        with(|s| {
            let file = source_file(s, path)?;
            Ok(crate::host::fs::SourceVersion { size: file.bytes.len() as u64, revision: file.revision.to_string() })
        })
    }

    pub struct WriteSessionRes {
        owner: Rc<RefCell<State>>,
        source: String,
        original: Rc<ExternalFile>,
        target: String,
        target_revision: Option<u64>,
        output: RefCell<Option<Vec<u8>>>,
    }

    pub fn fs_begin_write(source: &str, expected_revision: &str, target: &str) -> Result<WriteSessionRes, Error> {
        with(|s| {
            let original = source_file(s, source)?;
            check_writable(s, target)?;
            if original.revision.to_string() != expected_revision {
                return Err(Error::Stale);
            }
            Ok(WriteSessionRes {
                owner: CURRENT.with(|c| c.borrow().as_ref().unwrap().clone()),
                source: source.into(),
                original: original.clone(),
                target: target.into(),
                target_revision: s.external.get(target).map(|file| file.revision),
                output: RefCell::new(Some(Vec::new())),
            })
        })
    }

    impl WriteSessionRes {
        fn take_output(&self) -> Result<Vec<u8>, Error> {
            self.output.take().ok_or_else(|| Error::Invalid("write session has failed".into()))
        }
    }

    pub fn fs_copy_range(session: &WriteSessionRes, offset: u64, length: u64) -> Result<(), Error> {
        let mut output = session.take_output()?;
        let bytes = &session.original.bytes;
        let end = offset
            .checked_add(length)
            .filter(|&end| end <= bytes.len() as u64)
            .ok_or_else(|| Error::Invalid("range outside the source file".into()))?;
        output.extend_from_slice(&bytes[offset as usize..end as usize]);
        session.output.replace(Some(output));
        Ok(())
    }

    pub fn fs_append(session: &WriteSessionRes, data: &[u8]) -> Result<(), Error> {
        let mut output = session.take_output()?;
        if data.len() > 16 << 20 {
            return Err(Error::Invalid("append exceeds 16 MiB".into()));
        }
        output.extend_from_slice(data);
        session.output.replace(Some(output));
        Ok(())
    }

    pub fn fs_commit(session: WriteSessionRes) -> Result<(), Error> {
        let output = session.take_output()?;
        let mut s = session.owner.borrow_mut();
        check_external(&s, "fs.read", &session.source)?;
        check_writable(&s, &session.target)?;
        if s.external.get(&session.source).map(|file| file.revision) != Some(session.original.revision)
            || s.external.get(&session.target).map(|file| file.revision) != session.target_revision
        {
            return Err(Error::Stale);
        }
        s.put_external(session.target, output);
        Ok(())
    }

    pub fn fs_stat(path: &str) -> Result<FileStat, Error> {
        with(|s| {
            check_external(s, "fs.read", path)?;
            if let Some(file) = s.external.get(path) {
                return Ok(FileStat { kind: FileKind::File, size: file.bytes.len() as u64, modified: None });
            }
            // A directory is a prefix of the files the mock holds.
            if path == PLUGIN_DIR || has_children(s, path) {
                Ok(FileStat { kind: FileKind::Directory, size: 0, modified: None })
            } else {
                Err(Error::NotFound(path.into()))
            }
        })
    }

    pub fn fs_write_file(path: &str, text: &str) -> Result<(), Error> {
        fs_write_bytes(path, text.as_bytes())
    }

    pub fn fs_write_bytes(path: &str, bytes: &[u8]) -> Result<(), Error> {
        with(|s| {
            check_writable(s, path)?;
            s.put_external(path.into(), bytes.to_vec());
            Ok(())
        })
    }

    pub fn fs_read_dir(path: &str) -> Result<Vec<crate::host::fs::DirEntry>, Error> {
        with(|s| {
            check_external(s, "fs.read", path)?;
            if s.external.contains_key(path) {
                return Err(Error::Invalid(format!("{path}: not a directory")));
            }
            let mut entries: BTreeMap<String, FileKind> = BTreeMap::new();
            for file in s.external.keys() {
                let rest = match file.strip_prefix(path) {
                    Some(rest) if rest.starts_with('/') || rest.starts_with('\\') => &rest[1..],
                    _ => continue,
                };
                match rest.split(['/', '\\']).next() {
                    Some(name) if !name.is_empty() => {
                        let kind = if rest.contains('/') || rest.contains('\\') {
                            FileKind::Directory
                        } else {
                            FileKind::File
                        };
                        entries.insert(name.to_owned(), kind);
                    }
                    _ => {}
                }
            }
            if entries.is_empty() && path != PLUGIN_DIR {
                return Err(Error::NotFound(path.into()));
            }
            Ok(entries.into_iter().map(|(name, kind)| crate::host::fs::DirEntry { name, kind }).collect())
        })
    }

    pub fn invocation_project(_: InvocationRef<'_>) -> Option<ProjectRes> {
        with(|s| s.root.clone().map(|root| make_mock_project(s, root)))
    }

    pub fn invocation_editor(_: InvocationRef<'_>) -> Option<EditorRes> {
        with(|s| s.editor.as_ref().map(|_| MockEditor))
    }

    fn editor<R>(f: impl FnOnce(&mut State, &mut Editor) -> R) -> R {
        with(|s| {
            let mut e = s.editor.take().expect("the editor was closed");
            let r = f(s, &mut e);
            s.editor = Some(e);
            r
        })
    }

    pub fn invocation_selected_paths(_: InvocationRef<'_>) -> Vec<String> {
        with(|s| s.selected_paths.clone())
    }

    pub fn invocation_git_action_context(_: InvocationRef<'_>) -> Option<GitActionContext> {
        with(|s| require(s, "vcs.read").ok().and_then(|()| s.git_action_context.clone()))
    }

    pub fn invocation_git_action_commits(_: InvocationRef<'_>) -> Vec<GitActionCommit> {
        with(|s| require(s, "vcs.read").ok().map(|()| s.git_action_commits.clone()).unwrap_or_default())
    }

    pub fn editor_path(_: &EditorRes) -> String {
        editor(|_, e| e.path.clone())
    }

    pub fn editor_language(_: &EditorRes) -> String {
        editor(|_, e| e.language.clone())
    }

    pub fn language_for_path(path: &str) -> Option<String> {
        let name = path.rsplit(['/', '\\']).next()?;
        with(|s| s.language_for_path.get(name).cloned())
    }

    pub fn editor_document(_: &EditorRes) -> Result<Document, Error> {
        editor(|s, e| {
            require(s, "editor.read")?;
            Ok(Document { version: e.version, text: e.text.clone() })
        })
    }

    pub fn editor_selections(_: &EditorRes) -> Result<Vec<Range>, Error> {
        editor(|s, e| {
            require(s, "editor.read")?;
            Ok(e.selections.clone())
        })
    }

    pub fn editor_visible_lines(_: &EditorRes) -> Result<Option<(u32, u32)>, Error> {
        editor(|s, e| {
            require(s, "editor.read")?;
            Ok(e.visible_lines)
        })
    }

    pub fn editor_apply(_: &EditorRes, version: u64, edits: &[TextEdit]) -> Result<u64, Error> {
        editor(|s, e| {
            require(s, "editor.write")?;
            if version != e.version {
                return Err(Error::Stale);
            }
            let mut spans = Vec::with_capacity(edits.len());
            for edit in edits {
                let start = crate::text::offset(&e.text, edit.range.start);
                let end = crate::text::offset(&e.text, edit.range.end);
                match (start, end) {
                    (Some(a), Some(b)) if a <= b => spans.push((a, b, edit.text.as_str())),
                    _ => return Err(Error::Invalid("edit outside the document".into())),
                }
            }
            spans.sort_by_key(|(a, b, _)| (*a, *b));
            if spans.windows(2).any(|w| w[0].1 > w[1].0) {
                return Err(Error::Invalid("overlapping edits".into()));
            }
            for (a, b, text) in spans.into_iter().rev() {
                e.text.replace_range(a..b, text);
            }
            if !edits.is_empty() {
                e.version += 1;
            }
            Ok(e.version)
        })
    }

    fn mock_document_path(project: &ProjectRes, path: &str, editor: &Editor) -> bool {
        path == editor.path
            || format!("{}/{}", project.root.trim_end_matches('/'), path.trim_start_matches('/')) == editor.path
    }

    pub fn project_document(project: &ProjectRes, path: &str) -> Result<Document, Error> {
        editor(|s, e| {
            require(s, "project.read")?;
            require(s, "editor.read")?;
            if !mock_document_path(project, path, e) {
                return Err(Error::NotFound(format!("{path} is not open")));
            }
            Ok(Document { version: e.version, text: e.text.clone() })
        })
    }

    pub fn project_refresh_line_markers(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        with(|s| s.line_marker_refreshes.push((p.root.clone(), path.map(str::to_owned))));
        Ok(())
    }

    pub fn project_refresh_tab_titles(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        with(|s| s.tab_title_refreshes.push((p.root.clone(), path.map(str::to_owned))));
        Ok(())
    }

    pub fn project_refresh_rendered_docs(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        with(|s| s.rendered_doc_refreshes.push((p.root.clone(), path.map(str::to_owned))));
        Ok(())
    }

    pub fn project_refresh_inlay_hints(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        with(|s| s.inlay_hint_refreshes.push((p.root.clone(), path.map(str::to_owned))));
        Ok(())
    }

    pub fn project_apply_document_edits(
        project: &ProjectRes,
        path: &str,
        version: u64,
        edits: &[TextEdit],
    ) -> Result<u64, Error> {
        editor(|s, e| {
            require(s, "project.read")?;
            require(s, "editor.write")?;
            if !mock_document_path(project, path, e) {
                return Err(Error::NotFound(format!("{path} is not open")));
            }
            if version != e.version {
                return Err(Error::Stale);
            }
            let mut spans = Vec::with_capacity(edits.len());
            for edit in edits {
                let start = crate::text::offset(&e.text, edit.range.start);
                let end = crate::text::offset(&e.text, edit.range.end);
                match (start, end) {
                    (Some(start), Some(end)) if start <= end => spans.push((start, end, edit.text.clone())),
                    _ => return Err(Error::Invalid("edit range is outside the document".into())),
                }
            }
            spans.sort_by_key(|(start, _, _)| *start);
            if spans.windows(2).any(|pair| pair[0].1 > pair[1].0) {
                return Err(Error::Invalid("overlapping edits".into()));
            }
            for (start, end, text) in spans.into_iter().rev() {
                e.text.replace_range(start..end, &text);
            }
            e.version += 1;
            Ok(e.version)
        })
    }

    pub fn open_editors() -> Result<Vec<OpenEditor>, Error> {
        with(|s| {
            require(s, "editor.read")?;
            Ok(s.editor
                .iter()
                .map(|e| OpenEditor {
                    path: e.path.clone(),
                    language: e.language.clone(),
                    dirty: e.version > 1,
                    active: true,
                })
                .collect())
        })
    }
    pub fn editor_open(path: &str, selection: Option<Range>) -> Result<(), Error> {
        let text = with(|s| {
            if is_private_path(path) {
                return s.external_text(path);
            }
            require(s, "project.read")?;
            let p = make_mock_project(s, s.root.clone().ok_or_else(|| Error::Invalid("no project".into()))?);
            let rel = rel_in_root(&p, path)?;
            s.files.get(rel).or_else(|| s.files.get(path)).cloned().ok_or_else(|| Error::NotFound(path.into()))
        })?;
        with(|s| {
            let path =
                if path.starts_with('/') { path.into() } else { format!("{}/{path}", s.root.as_deref().unwrap()) };
            s.editor = Some(Editor {
                path,
                language: "text".into(),
                text,
                version: 1,
                selections: selection.into_iter().collect(),
                visible_lines: None,
            });
        });
        Ok(())
    }
    /// The mock has no custom editors: the text editor opens as with [`editor_open`].
    pub fn editor_open_as_text(path: &str, selection: Option<Range>) -> Result<(), Error> {
        editor_open(path, selection)?;
        with(|s| s.opened_as_text.push(path.to_owned()));
        Ok(())
    }
    fn valid_ranges(text: &str, ranges: &[Range]) -> bool {
        ranges.iter().all(|r| matches!((crate::text::offset(text, r.start), crate::text::offset(text, r.end)), (Some(a), Some(b)) if a <= b))
    }
    pub fn editor_set_selections(_: &EditorRes, ranges: &[Range]) -> Result<(), Error> {
        editor(|_, e| {
            if ranges.is_empty() || ranges.len() > 1000 || !valid_ranges(&e.text, ranges) {
                return Err(Error::Invalid("invalid selections".into()));
            }
            e.selections = ranges.to_vec();
            Ok(())
        })
    }
    pub fn editor_reveal(_: &EditorRes, range: Range) -> Result<(), Error> {
        editor(|s, e| {
            if !valid_ranges(&e.text, &[range]) {
                return Err(Error::Invalid("invalid range".into()));
            }
            s.revealed_ranges.push(range);
            Ok(())
        })
    }
    pub fn project_search_text(_: &ProjectRes, query: &TextQuery, limit: u32) -> Result<TextSearch, Error> {
        with(|s| {
            require(s, "project.read")?;
            if limit == 0 {
                return Ok(TextSearch::default());
            }
            let mut result = match &s.search {
                Some(f) => f(query, limit.min(10_000))?,
                None => TextSearch::default(),
            };
            result.limit_hit |= result.matches.len() > limit.min(10_000) as usize;
            result.matches.truncate(limit.min(10_000) as usize);
            Ok(result)
        })
    }
    pub fn problems(path: Option<&str>) -> Result<Vec<FileProblems>, Error> {
        with(|s| {
            require(s, "project.read")?;
            let p = make_mock_project(s, s.root.clone().ok_or_else(|| Error::Invalid("no project".into()))?);
            let wanted = path.map(|path| rel_in_root(&p, path).map(|rel| format!("{}/{rel}", p.root))).transpose()?;
            Ok(s.diagnostics
                .iter()
                .chain(s.provider_diagnostics.iter())
                .filter(|(path, _)| wanted.as_ref().is_none_or(|p| p == *path))
                .map(|(path, diagnostics)| FileProblems {
                    path: path.clone(),
                    source: "mock".into(),
                    diagnostics: diagnostics.clone(),
                })
                .collect())
        })
    }
    fn decoration_path(s: &State, path: &str) -> Result<String, Error> {
        let p = make_mock_project(s, s.root.clone().ok_or_else(|| Error::Invalid("no project".into()))?);
        Ok(format!("{}/{}", p.root, rel_in_root(&p, path)?))
    }
    fn style(s: &str) -> bool {
        matches!(
            s,
            "highlight"
                | "search"
                | "added"
                | "modified"
                | "removed"
                | "warning"
                | "error"
                | "info"
                | "underline"
                | "strikethrough"
                | "muted"
        )
    }
    /// Plain, Markdown, styled and actionable sets share the set-id namespace and the per-file
    /// limit: the last call for a (set, path) replaces whichever kind was there.
    fn replace_decorations(
        s: &mut State,
        set: &str,
        path: &str,
        insert: impl FnOnce(&mut State, (String, String)),
    ) -> Result<(), Error> {
        fn per_file<T>(map: &BTreeMap<(String, String), Vec<T>>, path: &str) -> usize {
            map.iter().filter(|((_, p), _)| p == path).map(|(_, i)| i.len()).sum()
        }
        let key = (set.to_owned(), path.to_owned());
        let saved = (
            s.decorations.clone(),
            s.markdown_decorations.clone(),
            s.styled_decorations.clone(),
            s.actionable_decorations.clone(),
            s.inline_labels.clone(),
            s.font_decorations.clone(),
            s.font_labels.clone(),
        );
        s.decorations.remove(&key);
        s.markdown_decorations.remove(&key);
        s.styled_decorations.remove(&key);
        s.actionable_decorations.remove(&key);
        s.inline_labels.remove(&key);
        s.font_decorations.remove(&key);
        s.font_labels.remove(&key);
        insert(s, key);
        let names = (s.decorations.keys())
            .chain(s.markdown_decorations.keys())
            .chain(s.styled_decorations.keys())
            .chain(s.actionable_decorations.keys())
            .chain(s.inline_labels.keys())
            .chain(s.font_decorations.keys())
            .chain(s.font_labels.keys())
            .map(|(set, _)| set)
            .collect::<BTreeSet<_>>()
            .len();
        let count = per_file(&s.decorations, path)
            + per_file(&s.markdown_decorations, path)
            + per_file(&s.styled_decorations, path)
            + per_file(&s.actionable_decorations, path)
            + per_file(&s.inline_labels, path)
            + per_file(&s.font_decorations, path)
            + per_file(&s.font_labels, path);
        if set.is_empty() || set.len() > 128 || names > 50 || count > 10_000 {
            (
                s.decorations,
                s.markdown_decorations,
                s.styled_decorations,
                s.actionable_decorations,
                s.inline_labels,
                s.font_decorations,
                s.font_labels,
            ) = saved;
            return Err(Error::Invalid("decoration limit".into()));
        }
        Ok(())
    }
    pub fn set_decorations(path: &str, set: &str, items: &[Decoration]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let items = items.iter().filter(|d| style(&d.style)).cloned().collect();
            replace_decorations(s, set, &path, |s, key| {
                s.decorations.insert(key, items);
            })
        })
    }
    pub fn set_markdown_decorations(path: &str, set: &str, items: &[MarkdownDecoration]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let items = items.iter().filter(|d| style(&d.style)).cloned().collect();
            replace_decorations(s, set, &path, |s, key| {
                s.markdown_decorations.insert(key, items);
            })
        })
    }
    /// The host's color rule: `#rrggbb` or `#rrggbbaa`, stored lower case.
    fn color(color: &str) -> Result<String, Error> {
        let hex = color.strip_prefix('#').unwrap_or("");
        if (hex.len() == 6 || hex.len() == 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            Ok(format!("#{}", hex.to_ascii_lowercase()))
        } else {
            Err(Error::Invalid(format!("decoration color '{color}' is not #rrggbb or #rrggbbaa")))
        }
    }
    pub fn set_styled_decorations(path: &str, set: &str, items: &[StyledDecoration]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut kept = Vec::new();
            for item in items {
                let mut item = item.clone();
                if let Some(c) = &mut item.colors {
                    c.foreground = c.foreground.as_deref().map(color).transpose()?;
                    c.background = c.background.as_deref().map(color).transpose()?;
                }
                item.colors = item.colors.filter(|c| c.foreground.is_some() || c.background.is_some());
                if style(&item.style) || (item.style.is_empty() && item.colors.is_some()) {
                    kept.push(item);
                }
            }
            replace_decorations(s, set, &path, |s, key| {
                s.styled_decorations.insert(key, kept);
            })
        })
    }
    /// The host's checks, except that the commands are declared (the mock has no manifest).
    pub fn set_actionable_decorations(path: &str, set: &str, items: &[ActionableDecoration]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut kept = Vec::new();
            for item in items {
                let mut item = item.clone();
                if let Some(c) = &mut item.colors {
                    c.foreground = c.foreground.as_deref().map(color).transpose()?;
                    c.background = c.background.as_deref().map(color).transpose()?;
                }
                item.colors = item.colors.filter(|c| c.foreground.is_some() || c.background.is_some());
                check_card_actions(&item.actions)?;
                if style(&item.style) || (item.style.is_empty() && item.colors.is_some()) {
                    kept.push(item);
                }
            }
            replace_decorations(s, set, &path, |s, key| {
                s.actionable_decorations.insert(key, kept);
            })
        })
    }
    /// The host's checks: labels are 1-8 characters on one line, colors as for styled items.
    pub fn set_inline_labels(path: &str, set: &str, items: &[InlineLabel]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut kept = Vec::new();
            for item in items {
                let mut item = item.clone();
                let n = item.text.chars().count();
                if !(1..=8).contains(&n)
                    || item.text.trim().is_empty()
                    || item.text.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                {
                    return Err(Error::Invalid("a label is 1-8 characters on one line".into()));
                }
                if let Some(c) = &mut item.colors {
                    c.foreground = c.foreground.as_deref().map(color).transpose()?;
                    c.background = c.background.as_deref().map(color).transpose()?;
                }
                item.colors = item.colors.filter(|c| c.foreground.is_some() || c.background.is_some());
                kept.push(item);
            }
            replace_decorations(s, set, &path, |s, key| {
                s.inline_labels.insert(key, kept);
            })
        })
    }
    fn font(font: &mut Option<DecorationFont>) -> Result<(), Error> {
        if let Some(f) = font {
            if let Some(size) = f.size_percent
                && !(50..=200).contains(&size)
            {
                return Err(Error::Invalid("decoration font size must be 50-200 percent".into()));
            }
            if f.family.is_none() && f.size_percent.is_none() && f.weight.is_none() && f.style.is_none() {
                *font = None;
            }
        }
        Ok(())
    }
    pub fn set_font_decorations(path: &str, set: &str, items: &[FontDecoration]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut kept = Vec::new();
            for item in items {
                let mut item = item.clone();
                if let Some(c) = &mut item.colors {
                    c.foreground = c.foreground.as_deref().map(color).transpose()?;
                    c.background = c.background.as_deref().map(color).transpose()?;
                }
                item.colors = item.colors.filter(|c| c.foreground.is_some() || c.background.is_some());
                check_card_actions(&item.actions)?;
                font(&mut item.font)?;
                if style(&item.style) || (item.style.is_empty() && (item.colors.is_some() || item.font.is_some())) {
                    kept.push(item);
                }
            }
            replace_decorations(s, set, &path, |s, key| {
                s.font_decorations.insert(key, kept);
            })
        })
    }
    pub fn set_font_labels(path: &str, set: &str, items: &[FontInlineLabel]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut kept = Vec::new();
            for item in items {
                let mut item = item.clone();
                let n = item.text.chars().count();
                if !(1..=8).contains(&n)
                    || item.text.trim().is_empty()
                    || item.text.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                {
                    return Err(Error::Invalid("a label is 1-8 characters on one line".into()));
                }
                if let Some(c) = &mut item.colors {
                    c.foreground = c.foreground.as_deref().map(color).transpose()?;
                    c.background = c.background.as_deref().map(color).transpose()?;
                }
                item.colors = item.colors.filter(|c| c.foreground.is_some() || c.background.is_some());
                font(&mut item.font)?;
                kept.push(item);
            }
            replace_decorations(s, set, &path, |s, key| {
                s.font_labels.insert(key, kept);
            })
        })
    }
    fn check_card_actions(actions: &[CardAction]) -> Result<(), Error> {
        if actions.len() > 8 {
            return Err(Error::Invalid("at most 8 actions per decoration".into()));
        }
        for a in actions {
            if a.label.is_empty() || a.label.len() > 64 || a.label.chars().any(char::is_control) {
                return Err(Error::Invalid("action label must be 1-64 bytes without control characters".into()));
            }
            if a.tooltip.as_ref().is_some_and(|t| t.len() > 256) {
                return Err(Error::Invalid("action tooltip is at most 256 bytes".into()));
            }
            if a.argument.as_ref().is_some_and(|s| s.len() > 4096) {
                return Err(Error::Invalid("action argument is at most 4 KiB".into()));
            }
        }
        Ok(())
    }
    pub fn clear_decorations(set: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            s.decorations.retain(|(id, _), _| id != set);
            s.markdown_decorations.retain(|(id, _), _| id != set);
            s.styled_decorations.retain(|(id, _), _| id != set);
            s.actionable_decorations.retain(|(id, _), _| id != set);
            s.inline_labels.retain(|(id, _), _| id != set);
            s.font_decorations.retain(|(id, _), _| id != set);
            s.font_labels.retain(|(id, _), _| id != set);
            Ok(())
        })
    }
    pub fn set_file_decoration(path: &str, set: &str, item: &FileDecoration) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let mut next = s.file_decorations.clone();
            next.remove(&(set.into(), path.clone()));
            if style(&item.style) {
                next.insert((set.into(), path.clone()), item.clone());
            }
            let names: BTreeSet<_> =
                next.keys().chain(s.file_notes.keys()).chain(s.file_icons.keys()).map(|(set, _)| set).collect();
            if set.is_empty()
                || set.len() > 128
                || names.len() > 50
                || item.badge.as_ref().is_some_and(|b| b.chars().count() > 2)
            {
                return Err(Error::Invalid("file decoration limit".into()));
            }
            s.file_decorations = next;
            s.file_notes.remove(&(set.into(), path.clone()));
            s.file_icons.remove(&(set.into(), path));
            Ok(())
        })
    }
    pub fn clear_file_decorations(set: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            s.file_decorations.retain(|(id, _), _| id != set);
            s.file_notes.retain(|(id, _), _| id != set);
            s.file_icons.retain(|(id, _), _| id != set);
            Ok(())
        })
    }
    fn check_notice_id(s: &State, id: &str) -> Result<(), Error> {
        require(s, "project.read")?;
        if id.is_empty() || id.len() > 128 {
            return Err(Error::Invalid("notice id must be 1-128 bytes".into()));
        }
        Ok(())
    }
    pub fn set_editor_notice(path: &str, id: &str, notice: &EditorNotice) -> Result<(), Error> {
        with(|s| {
            check_notice_id(s, id)?;
            let path = decoration_path(s, path)?;
            if notice.text.trim().is_empty()
                || notice.text.chars().count() > 256
                || notice.text.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
            {
                return Err(Error::Invalid("a notice is one non-empty line of at most 256 characters".into()));
            }
            check_card_actions(&notice.actions)?;
            if notice.actions.len() > 3 || notice.actions.iter().any(|a| !s.declared_commands.contains(&a.command)) {
                return Err(Error::Invalid("at most 3 actions with declared commands per notice".into()));
            }
            let key = (id.to_owned(), path);
            let keys = s.editor_notices.keys().filter(|k| **k != key);
            let ids: BTreeSet<_> = keys.clone().map(|(i, _)| i.as_str()).chain([id]).collect();
            if ids.len() > 16 || keys.filter(|(_, p)| *p == key.1).count() >= 3 {
                return Err(Error::Invalid("at most 16 notice ids and 3 notices per file".into()));
            }
            s.editor_notices.insert(key, notice.clone());
            Ok(())
        })
    }
    pub fn clear_editor_notice(path: Option<&str>, id: &str) -> Result<(), Error> {
        with(|s| {
            check_notice_id(s, id)?;
            let path = path.map(|p| decoration_path(s, p)).transpose()?;
            s.editor_notices.retain(|(i, p), _| i != id || path.as_ref().is_some_and(|file| p != file));
            Ok(())
        })
    }
    pub fn set_file_note(path: &str, set: &str, note: &str, tooltip: Option<&str>) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            let key = (set.to_string(), path);
            let names: BTreeSet<_> = s
                .file_decorations
                .keys()
                .chain(s.file_notes.keys())
                .chain(s.file_icons.keys())
                .chain([&key])
                .map(|(set, _)| set)
                .collect();
            if set.is_empty()
                || set.len() > 128
                || names.len() > 50
                || note.trim().is_empty()
                || note.chars().count() > 200
                || note.contains(['\n', '\r'])
            {
                return Err(Error::Invalid("a file note is one non-empty line of at most 200 characters".into()));
            }
            s.file_decorations.remove(&key);
            s.file_icons.remove(&key);
            s.file_notes.insert(key, (note.into(), tooltip.map(Into::into)));
            Ok(())
        })
    }
    fn valid_icon_id(id: &str) -> bool {
        let first = id.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
        let rest = id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.'));
        first && rest && id.len() <= 64
    }
    pub fn set_file_icon(path: &str, set: &str, icon: &str, tooltip: Option<&str>) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            let path = decoration_path(s, path)?;
            if !valid_icon_id(icon) {
                return Err(Error::Invalid(format!("invalid file icon id {icon:?}")));
            }
            let key = (set.to_string(), path);
            let names: BTreeSet<_> = s
                .file_decorations
                .keys()
                .chain(s.file_notes.keys())
                .chain(s.file_icons.keys())
                .chain([&key])
                .map(|(set, _)| set)
                .collect();
            if set.is_empty() || set.len() > 128 || names.len() > 50 {
                return Err(Error::Invalid("file decoration limit".into()));
            }
            s.file_decorations.remove(&key);
            s.file_notes.remove(&key);
            s.file_icons.insert(key, (icon.into(), tooltip.map(Into::into)));
            Ok(())
        })
    }
    pub fn set_file_icons(set: &str, items: &[(String, String)]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            if set.is_empty() || set.len() > 128 || items.len() > 10_000 {
                return Err(Error::Invalid("file icon decoration limit".into()));
            }
            let mut next = BTreeMap::new();
            for (path, icon) in items {
                if !valid_icon_id(icon) {
                    return Err(Error::Invalid(format!("invalid file icon id {icon:?}")));
                }
                next.insert((set.to_string(), decoration_path(s, path)?), (icon.clone(), None));
            }
            let mut merged = s.file_icons.clone();
            merged.retain(|(id, _), _| id != set);
            merged.extend(next);
            let names: BTreeSet<_> = s
                .file_decorations
                .keys()
                .filter(|(id, _)| id != set)
                .chain(s.file_notes.keys().filter(|(id, _)| id != set))
                .chain(merged.keys())
                .map(|(set, _)| set)
                .collect();
            if names.len() > 50 {
                return Err(Error::Invalid("file decoration limit".into()));
            }
            s.file_decorations.retain(|(id, _), _| id != set);
            s.file_notes.retain(|(id, _), _| id != set);
            s.file_icons = merged;
            Ok(())
        })
    }
    fn vcs_read(s: &State) -> Result<(), Error> {
        require(s, "vcs.read")?;
        if s.restricted {
            return Err(Error::Failed("project is in Restricted Mode".into()));
        }
        Ok(())
    }
    pub fn vcs_log(p: &ProjectRes, path: Option<&str>, limit: u32) -> Result<Vec<CommitInfo>, Error> {
        with(|s| {
            vcs_read(s)?;
            if let Some(path) = path {
                rel_in_root(p, path)?;
            }
            Ok(s.commits.iter().take(limit.min(1000) as usize).cloned().collect())
        })
    }
    pub fn vcs_blame(p: &ProjectRes, path: &str) -> Result<Vec<BlameLine>, Error> {
        with(|s| {
            vcs_read(s)?;
            rel_in_root(p, path)?;
            Ok(s.blame.get(path).cloned().unwrap_or_default())
        })
    }
    pub fn vcs_diff(p: &ProjectRes, path: Option<&str>, against: Option<&str>) -> Result<Option<String>, Error> {
        with(|s| {
            vcs_read(s)?;
            if let Some(path) = path {
                rel_in_root(p, path)?;
            }
            if against.is_some_and(|r| r.is_empty() || r.starts_with('-') || r.contains('\0')) {
                return Err(Error::Invalid("invalid revision".into()));
            }
            if s.patch.as_ref().is_some_and(|p| p.len() > 4 << 20) {
                return Err(Error::Failed("diff exceeds 4 MiB".into()));
            }
            Ok(s.patch.clone())
        })
    }
    pub fn vcs_status(_: &ProjectRes) -> Result<Option<RepositoryStatus>, Error> {
        with(|s| {
            require(s, "vcs.read")?;
            Ok(s.vcs.clone())
        })
    }

    pub fn vcs_fetch(_: &ProjectRes) -> Result<(), Error> {
        with(|s| {
            require(s, "vcs.write")?;
            if let Some(e) = s.fetch_error.clone() {
                return Err(e);
            }
            s.fetches += 1;
            Ok(())
        })
    }

    pub fn vcs_mark_resolved(p: &ProjectRes, path: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "vcs.write")?;
            if s.restricted {
                return Err(Error::Failed("project is in Restricted Mode".into()));
            }
            let rel = rel_in_root(p, path)?.to_owned();
            if !s.conflicts.remove(&rel) {
                return Err(Error::Invalid(format!("{path} is not in conflict")));
            }
            s.resolved.push(rel);
            Ok(())
        })
    }

    pub fn vcs_remotes(_: &ProjectRes) -> Result<Vec<(String, String)>, Error> {
        with(|s| {
            require(s, "vcs.read")?;
            Ok(s.remotes.clone())
        })
    }

    pub fn vcs_roots(p: &ProjectRes) -> Result<Vec<String>, Error> {
        with(|s| {
            require(s, "vcs.read")?;
            let project = std::path::Path::new(&p.root);
            let mut roots: Vec<_> = s
                .repositories
                .iter()
                .map(|r| &r.root)
                .filter(|r| project.starts_with(r) || std::path::Path::new(r).starts_with(project))
                .cloned()
                .collect();
            roots.sort();
            Ok(roots)
        })
    }

    pub fn vcs_repository_at(p: &ProjectRes, path: &str) -> Result<Option<RepositoryInfo>, Error> {
        with(|s| {
            vcs_read(s)?;
            let project = std::path::Path::new(&p.root);
            let absolute = project.join(path);
            let rel = absolute.strip_prefix(project).map_err(|_| Error::Invalid("outside the project root".into()))?;
            if rel.components().any(|c| c == std::path::Component::ParentDir) {
                return Err(Error::Invalid("outside the project root".into()));
            }
            if !rel.as_os_str().is_empty()
                && !path_known(s, p, path, &rel.to_string_lossy())
                && !s.repositories.iter().any(|r| absolute == std::path::Path::new(&r.root))
            {
                return Err(Error::Invalid(format!("{path}: no such file")));
            }
            Ok(s.repositories
                .iter()
                .filter_map(|r| Some((r, absolute.strip_prefix(&r.root).ok()?)))
                .min_by_key(|(_, rel)| rel.components().count())
                .map(|(r, rel)| RepositoryInfo {
                    relative_path: rel.to_string_lossy().replace('\\', "/"),
                    ..r.clone()
                }))
        })
    }

    pub fn pending_commit() -> Result<Option<CommitDraft>, Error> {
        with(|s| {
            require(s, "vcs.read")?;
            Ok(s.commit.clone())
        })
    }

    pub fn set_commit_message(revision: u64, message: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "vcs.write")?;
            let draft = s.commit.as_mut().ok_or_else(|| Error::Invalid("no repository".into()))?;
            if draft.revision != revision {
                return Err(Error::Stale);
            }
            draft.message = message.to_owned();
            draft.revision += 1;
            Ok(())
        })
    }

    pub fn subscribe_paths(kind: &str, globs: &[&str]) -> Result<(), Error> {
        with(|s| {
            require(s, "events")?;
            if kind == "document-changed" {
                require(s, "project.read")?;
                require(s, "editor.read")?;
            }
            if !matches!(kind, "file-opened" | "file-saved" | "files-changed" | "document-changed")
                || globs.len() > 64
                || globs.iter().any(|g| {
                    let relative = g.trim_start_matches("./");
                    relative.is_empty()
                        || g.len() > 1024
                        || relative.starts_with('/')
                        || g.contains('\\')
                        || g.contains(':')
                        || g.chars().any(char::is_control)
                        || g.split('/').any(|p| p == "..")
                })
            {
                return Err(Error::Invalid("invalid event path filter".into()));
            }
            match kind {
                "file-opened" => {
                    s.subscriptions.insert(EventKind::FileOpened);
                }
                "file-saved" => {
                    s.subscriptions.insert(EventKind::FileSaved);
                }
                "files-changed" => {
                    s.subscriptions.insert(EventKind::FilesChanged);
                }
                "document-changed" => {
                    s.subscriptions.insert(EventKind::DocumentChanged);
                }
                _ => {}
            }
            s.path_subscriptions.insert(kind.to_owned(), globs.iter().map(|g| (*g).to_owned()).collect());
            Ok(())
        })
    }

    pub fn watch_paths(paths: &[&str]) -> Result<(), Error> {
        with(|s| {
            require(s, "events")?;
            let Some(root) = s.root.clone() else {
                return Err(Error::Invalid("watch-paths needs a call that serves a window's project".into()));
            };
            if paths.len() > 32 {
                return Err(Error::Invalid("at most 32 watched paths".into()));
            }
            for path in paths {
                check_external(s, "fs.read", path)?;
                let dir = format!("{}/", path.trim_end_matches('/'));
                let exists = s.external.contains_key(*path) || s.external.keys().any(|p| p.starts_with(&dir));
                if !exists {
                    return Err(Error::Invalid(format!("{path}: no such file")));
                }
                if *path == root || path.starts_with(&format!("{}/", root.trim_end_matches('/'))) {
                    return Err(Error::Invalid(format!(
                        "{path} is inside the project: subscribe to files-changed for it"
                    )));
                }
            }
            if !paths.is_empty() {
                s.subscriptions.insert(EventKind::WatchedFilesChanged);
            }
            s.watched_paths = paths.iter().map(|p| (*p).to_owned()).collect();
            Ok(())
        })
    }

    pub fn subscribe_paths_with_options(kind: &str, options: &crate::SubscriptionOptions) -> Result<(), Error> {
        let globs_ref: Vec<&str> = options.globs.iter().map(|s| s.as_str()).collect();
        subscribe_paths(kind, &globs_ref)?;
        with(|s| {
            if let Some(ms) = options.debounce_ms {
                s.debounce_ms.insert(kind.to_owned(), ms);
            }
            Ok(())
        })
    }

    pub fn current_input_method() -> Result<Option<InputMethodSnapshot>, Error> {
        with(|s| {
            require(s, "events.input")?;
            Ok(s.input_method.clone())
        })
    }

    pub fn subscribe(kind: EventKind) -> Result<(), Error> {
        with(|s| {
            let cap = match kind {
                EventKind::ActionPerformed | EventKind::InputModeChanged | EventKind::InputMethodChanged => {
                    Some("events.input")
                }
                EventKind::RunOutput => Some("run.output"),
                EventKind::AgentLimitsChanged => Some("agents.limits"),
                EventKind::Scheduled
                | EventKind::RunStarted
                | EventKind::RunExited
                | EventKind::TerminalExited
                | EventKind::ContentTabAction
                | EventKind::DiffReviewAction => None,
                _ => Some("events"),
            };
            if let Some(cap) = cap {
                require(s, cap)?;
            }
            if kind == EventKind::DocumentChanged {
                return Err(Error::Invalid(
                    "document-changed is delivered only for paths named with subscribe-paths".into(),
                ));
            }
            s.path_subscriptions.remove(kind.name());
            s.subscriptions.insert(kind);
            Ok(())
        })
    }

    pub fn unsubscribe(kind: EventKind) {
        with(|s| {
            s.path_subscriptions.remove(kind.name());
            s.subscriptions.remove(&kind);
        });
    }

    pub fn schedule(id: &str, after_ms: u32) -> Result<(), Error> {
        with(|s| {
            if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
                return Err(Error::Invalid("timer id must be 1-128 bytes without control characters".into()));
            }
            if !(250..=86_400_000).contains(&after_ms) {
                return Err(Error::Invalid("a timer fires 250 ms to 86400000 ms from now".into()));
            }
            if !s.timers.contains_key(id) && s.timers.len() >= 16 {
                return Err(Error::Invalid("at most 16 timers may be pending: cancel one first".into()));
            }
            s.timers.insert(id.to_owned(), after_ms);
            Ok(())
        })
    }

    pub fn cancel_schedule(id: &str) {
        with(|s| {
            s.timers.remove(id);
        });
    }

    pub fn project_find(p: &ProjectRes, glob: &str, limit: u32) -> Result<Vec<String>, Error> {
        with(|s| {
            require(s, "project.read")?;
            let root = p.root.trim_end_matches('/');
            let mut out: Vec<String> = s
                .files
                .keys()
                .map(|k| if k.starts_with('/') { k.clone() } else { format!("{root}/{k}") })
                .chain(s.editor.as_ref().map(|e| e.path.clone()))
                .filter(|path| {
                    path.strip_prefix(root).map(|r| r.trim_start_matches('/')).is_some_and(|rel| glob_match(glob, rel))
                })
                .collect();
            out.sort();
            out.dedup();
            out.truncate(limit as usize);
            Ok(out)
        })
    }

    pub fn publish_diagnostics(path: &str, items: &[Diagnostic]) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            if items.is_empty() {
                s.diagnostics.remove(path);
            } else {
                s.diagnostics.insert(path.to_owned(), items.to_vec());
            }
            Ok(())
        })
    }

    fn net_host(url: &str) -> Option<String> {
        let rest = url.split_once("://")?.1;
        let host = rest.split(['/', ':', '?']).next()?;
        Some(host.to_ascii_lowercase())
    }

    fn websocket_handshake_header(name: &str) -> bool {
        name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("upgrade")
            || name.get(.."sec-websocket-".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("sec-websocket-"))
    }

    fn encode_form_secret(input: &str, standard: bool) -> String {
        use std::fmt::Write;
        let mut out = String::with_capacity(input.len());
        for byte in input.bytes() {
            match byte {
                b' ' if standard => out.push('+'),
                b'*' if standard => out.push('*'),
                b'~' if !standard => out.push('~'),
                b'-' | b'_' | b'.' => out.push(byte as char),
                byte if byte.is_ascii_alphanumeric() => out.push(byte as char),
                byte => {
                    let _ = write!(&mut out, "%{byte:02X}");
                }
            }
        }
        out
    }

    fn json_escape_non_ascii(input: &str, uppercase: bool) -> String {
        use std::fmt::Write;
        let mut output = String::with_capacity(input.len());
        for character in input.chars() {
            if character.is_ascii() {
                output.push(character);
            } else {
                for unit in character.encode_utf16(&mut [0; 2]) {
                    if uppercase {
                        let _ = write!(output, "\\u{unit:04X}");
                    } else {
                        let _ = write!(output, "\\u{unit:04x}");
                    }
                }
            }
        }
        output
    }

    fn redact_fetch_echoes(bytes: &[u8], patterns: &[(String, String)]) -> Vec<u8> {
        let mut rest = bytes;
        let mut out = Vec::with_capacity(bytes.len());
        while let Some((first, tail)) = rest.split_first() {
            if let Some((value, placeholder)) = patterns.iter().find(|(value, _)| rest.starts_with(value.as_bytes())) {
                out.extend_from_slice(placeholder.as_bytes());
                rest = &rest[value.len()..];
            } else {
                out.push(*first);
                rest = tail;
            }
        }
        out
    }

    pub fn fetch(req: &HttpRequest) -> Result<HttpResponse, Error> {
        fetch_with_options(req, &HttpOptions::default())
    }
    pub fn fetch_with_options(req: &HttpRequest, options: &HttpOptions) -> Result<HttpResponse, Error> {
        with(|s| {
            let host = net_host(&req.url).ok_or_else(|| Error::Invalid(format!("{:?} is not a URL", req.url)))?;
            let kind = if req.url.starts_with("http://") && !matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1")
            {
                "net.http"
            } else {
                "net"
            };
            let cap = format!("{kind}:{host}");
            if !s.capabilities.iter().any(|c| {
                *c == cap
                    || c == &format!("{kind}:*")
                    || c.strip_prefix(&format!("{kind}:*.")).is_some_and(|suffix| host.ends_with(&format!(".{suffix}")))
            }) {
                return Err(Error::Denied(cap));
            }
            const MAX_REQUEST_BODY: usize = 8 << 20;
            let mut sent = req.clone();
            if sent.body.as_ref().is_some_and(|b| b.len() > MAX_REQUEST_BODY) {
                return Err(Error::Invalid("request body larger than 8 MiB".into()));
            }
            let mut used = BTreeMap::new();
            let mut fill = |input: &str, encode_form: bool, max_len: Option<usize>| -> Result<String, Error> {
                let mut out = String::with_capacity(input.len().min(max_len.unwrap_or(usize::MAX)));
                let push_bounded = |buf: &mut String, piece: &str| -> Result<(), Error> {
                    if let Some(limit) = max_len
                        && buf.len().saturating_add(piece.len()) > limit
                    {
                        return Err(Error::Invalid("request body larger than 8 MiB after secret expansion".into()));
                    }
                    buf.push_str(piece);
                    Ok(())
                };
                let mut rest = input;
                while let Some(i) = rest.find("{{secret:") {
                    require(s, "secrets")?;
                    push_bounded(&mut out, &rest[..i])?;
                    let after = &rest[i + 9..];
                    let end = after.find("}}").ok_or_else(|| Error::Invalid("unterminated secret".into()))?;
                    let name = &after[..end];
                    let secret =
                        s.secrets.get(name).cloned().ok_or_else(|| Error::NotFound(format!("secret {name:?}")))?;
                    if let Some(limit) = max_len
                        && out.len().saturating_add(secret.len()) > limit
                    {
                        return Err(Error::Invalid("request body larger than 8 MiB after secret expansion".into()));
                    }
                    used.entry(name.to_owned()).or_insert_with(|| secret.clone());
                    if encode_form {
                        push_bounded(&mut out, &encode_form_secret(&secret, false))?;
                    } else {
                        push_bounded(&mut out, &secret)?;
                    }
                    rest = &after[end + 2..];
                }
                push_bounded(&mut out, rest)?;
                Ok(out)
            };
            for (_, value) in &mut sent.headers {
                *value = fill(value, false, None)?;
            }
            if let Some(body) = sent.body.as_mut()
                && let Ok(text) = std::str::from_utf8(body)
                && text.contains("{{secret:")
            {
                let is_form = sent.headers.iter().any(|(name, value)| {
                    name.eq_ignore_ascii_case("content-type")
                        && value
                            .split(';')
                            .next()
                            .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/x-www-form-urlencoded"))
                });
                let filled = fill(text, is_form, Some(MAX_REQUEST_BODY))?;
                *body = filled.into_bytes();
                sent.headers.retain(|(name, _)| !name.eq_ignore_ascii_case("content-length"));
            }
            s.requests.push(sent.clone());
            s.request_options.push(*options);
            let handler =
                s.net.as_ref().ok_or_else(|| Error::Failed("no network in the mock (MockHost::on_fetch)".into()))?;
            let response = handler(&sent);
            let mut patterns = Vec::new();
            for (name, value) in used {
                if !value.is_empty() {
                    let placeholder = format!("{{{{secret:{name}}}}}");
                    let escaped = serde_json::Value::String(value.clone()).to_string();
                    let escaped = &escaped[1..escaped.len() - 1];
                    for pattern in [
                        encode_form_secret(&value, false),
                        encode_form_secret(&value, true),
                        json_escape_non_ascii(escaped, false),
                        json_escape_non_ascii(escaped, true),
                        escaped.to_owned(),
                        value,
                    ] {
                        patterns.push((pattern, placeholder.clone()));
                    }
                }
            }
            if patterns.is_empty() {
                return response;
            }
            patterns.sort_by_key(|(value, _)| std::cmp::Reverse(value.len()));
            let mut response = response.map_err(|_| Error::Failed("HTTP request using secrets failed".into()))?;
            response.body = redact_fetch_echoes(&response.body, &patterns);
            for (name, value) in &mut response.headers {
                *name = String::from_utf8_lossy(&redact_fetch_echoes(name.as_bytes(), &patterns)).into_owned();
                *value = String::from_utf8_lossy(&redact_fetch_echoes(value.as_bytes(), &patterns)).into_owned();
            }
            Ok(response)
        })
    }

    pub struct PendingResponseRes {
        id: u64,
        owner: Rc<RefCell<State>>,
    }
    impl Drop for PendingResponseRes {
        fn drop(&mut self) {
            self.owner.borrow_mut().started.remove(&self.id);
        }
    }
    /// Checked and answered like `fetch` when it starts; the outcome waits for
    /// `MockHost::finish_fetches`.
    pub fn start_fetch(req: &HttpRequest, timer: Option<&str>) -> Result<PendingResponseRes, Error> {
        start_fetch_with_options(req, timer, &HttpOptions::default())
    }
    pub fn start_fetch_with_options(
        req: &HttpRequest,
        timer: Option<&str>,
        options: &HttpOptions,
    ) -> Result<PendingResponseRes, Error> {
        let pending = with(|s| s.started.values().filter(|f| !matches!(f, StartedFetch::Gone(_))).count());
        if pending >= 8 {
            return Err(Error::Invalid(
                "at most eight started requests may be pending per plugin: poll or cancel one first".into(),
            ));
        }
        if timer.is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control)) {
            return Err(Error::Invalid("timer id must be 1-128 bytes without control characters".into()));
        }
        let sent = with(|s| s.requests.len());
        let outcome = fetch_with_options(req, options);
        // Refused before anything was sent: fails at start, like the IDE.
        if with(|s| s.requests.len()) == sent
            && let Err(error) = outcome
        {
            return Err(error);
        }
        with(|s| {
            s.next_started += 1;
            let id = s.next_started;
            s.started.insert(id, StartedFetch::Running { outcome, timer: timer.map(str::to_owned) });
            let owner = CURRENT.with(|c| c.borrow().as_ref().unwrap().clone());
            Ok(PendingResponseRes { id, owner })
        })
    }
    pub fn pending_response_id(p: &PendingResponseRes) -> u64 {
        p.id
    }
    pub fn pending_response_poll(p: &PendingResponseRes) -> Option<Result<HttpResponse, Error>> {
        let mut s = p.owner.borrow_mut();
        let started = s.started.get_mut(&p.id)?;
        match started {
            StartedFetch::Running { .. } => None,
            StartedFetch::Finished(_) => {
                let StartedFetch::Finished(outcome) = std::mem::replace(
                    started,
                    StartedFetch::Gone(Error::Invalid("the outcome of this request was already taken".into())),
                ) else {
                    unreachable!()
                };
                Some(outcome)
            }
            StartedFetch::Gone(error) => Some(Err(error.clone())),
        }
    }
    pub fn pending_response_cancel(p: &PendingResponseRes) {
        if let Some(started @ (StartedFetch::Running { .. } | StartedFetch::Finished(_))) =
            p.owner.borrow_mut().started.get_mut(&p.id)
        {
            *started = StartedFetch::Gone(Error::Cancelled);
        }
    }

    pub struct ResponseStreamRes {
        id: u64,
        status: u16,
        headers: Vec<(String, String)>,
        owner: Rc<RefCell<State>>,
    }
    impl Drop for ResponseStreamRes {
        fn drop(&mut self) {
            self.owner.borrow_mut().streams.remove(&self.id);
        }
    }
    /// Answered by the `MockHost::on_fetch` handler, like `fetch`.
    pub fn fetch_stream(req: &HttpRequest) -> Result<ResponseStreamRes, Error> {
        fetch_stream_with_options(req, &HttpOptions::default())
    }
    pub fn fetch_stream_with_options(req: &HttpRequest, options: &HttpOptions) -> Result<ResponseStreamRes, Error> {
        if with(|s| s.streams.len()) >= 8 {
            return Err(Error::Invalid("at most eight response streams per plugin".into()));
        }
        let response = fetch_with_options(req, options)?;
        with(|s| {
            s.next_stream += 1;
            s.streams.insert(s.next_stream, response.body.into());
            let owner = CURRENT.with(|c| c.borrow().as_ref().unwrap().clone());
            Ok(ResponseStreamRes { id: s.next_stream, status: response.status, headers: response.headers, owner })
        })
    }
    pub fn response_stream_status(r: &ResponseStreamRes) -> u16 {
        r.status
    }
    pub fn response_stream_headers(r: &ResponseStreamRes) -> Vec<(String, String)> {
        r.headers.clone()
    }
    pub fn response_stream_read(r: &ResponseStreamRes, max: u32, _timeout: u32) -> Result<(Vec<u8>, bool), Error> {
        let mut s = r.owner.borrow_mut();
        let body = s.streams.get_mut(&r.id).ok_or_else(|| Error::NotFound("response stream".into()))?;
        let count = body.len().min(max as usize).min(1 << 20);
        let bytes: Vec<u8> = body.drain(..count).collect();
        Ok((bytes, body.is_empty()))
    }
    pub fn response_stream_close(r: &ResponseStreamRes) {
        r.owner.borrow_mut().streams.remove(&r.id);
    }

    pub fn websocket_connect(project: &ProjectRes, req: &WebSocketRequest) -> Result<WebSocketRes, Error> {
        with(|s| {
            require(s, "project.read")?;
            if !req.url.starts_with("wss://") {
                return Err(Error::Invalid("background WebSocket requires wss://".into()));
            }
            let host = net_host(&req.url).ok_or_else(|| Error::Invalid("invalid WebSocket URL".into()))?;
            let capability = format!("net:{host}");
            if !s.capabilities.iter().any(|candidate| {
                candidate == &capability
                    || candidate == "net:*"
                    || candidate.strip_prefix("net:*.").is_some_and(|suffix| host.ends_with(&format!(".{suffix}")))
            }) {
                return Err(Error::Denied(capability));
            }
            if req.subprotocol.len() > 256 {
                return Err(Error::Invalid("WebSocket subprotocol is too long".into()));
            }
            if req.headers.iter().any(|(name, _)| websocket_handshake_header(name)) {
                return Err(Error::Invalid("WebSocket handshake headers are managed by the host".into()));
            }
            if s.websockets.values().filter(|socket| !socket.closed).count() >= 8 {
                return Err(Error::Invalid("at most 8 WebSocket connections per plugin".into()));
            }
            let mut request = req.clone();
            for (_, value) in &mut request.headers {
                while let Some(start) = value.find("{{secret:") {
                    require(s, "secrets")?;
                    let end =
                        value[start..].find("}}").ok_or_else(|| Error::Invalid("unterminated secret".into()))? + start;
                    let name = &value[start + 9..end];
                    let secret =
                        s.secrets.get(name).cloned().ok_or_else(|| Error::NotFound(format!("secret {name:?}")))?;
                    value.replace_range(start..end + 2, &secret);
                }
            }
            let id = s.next_websocket.max(1);
            s.next_websocket = id + 1;
            s.websockets.insert(
                id,
                WebSocketState {
                    project: project.root.clone(),
                    request,
                    sent: Vec::new(),
                    sent_text: Vec::new(),
                    incoming: VecDeque::new(),
                    closed: false,
                },
            );
            Ok(id)
        })
    }
    pub fn websocket_id(connection: &WebSocketRes) -> u64 {
        *connection
    }

    pub fn websocket_send(connection: &WebSocketRes, bytes: &[u8]) -> Result<(), Error> {
        with(|s| {
            let socket = s
                .websockets
                .get_mut(connection)
                .filter(|socket| !socket.closed)
                .ok_or_else(|| Error::NotFound("WebSocket connection".into()))?;
            socket.sent.push(bytes.to_vec());
            Ok(())
        })
    }

    pub fn websocket_send_text(connection: &WebSocketRes, text: &str) -> Result<(), Error> {
        with(|s| {
            let socket = s
                .websockets
                .get_mut(connection)
                .filter(|socket| !socket.closed)
                .ok_or_else(|| Error::NotFound("WebSocket connection".into()))?;
            socket.sent_text.push(text.into());
            Ok(())
        })
    }
    pub fn websocket_drain(connection: &WebSocketRes, limit: u32) -> Result<WebSocketBatch, Error> {
        with(|s| {
            if limit == 0 || limit > 256 {
                return Err(Error::Invalid("WebSocket drain limit must be between 1 and 256".into()));
            }
            let socket =
                s.websockets.get_mut(connection).ok_or_else(|| Error::NotFound("WebSocket connection".into()))?;
            let count = usize::min(limit as usize, socket.incoming.len());
            let messages = socket.incoming.drain(..count).collect();
            Ok(WebSocketBatch { messages, closed: socket.closed && socket.incoming.is_empty() })
        })
    }
    pub fn websocket_close(connection: &WebSocketRes) -> Result<(), Error> {
        with(|s| {
            if let Some(socket) = s.websockets.get_mut(connection) {
                socket.closed = true;
            }
        });
        Ok(())
    }

    pub fn secret_set(name: &str, value: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "secrets")?;
            if !s.declared_secrets.contains(name) {
                return Err(Error::NotFound(name.into()));
            }
            s.secrets.insert(name.into(), value.into());
            Ok(())
        })
    }
    pub fn secret_delete(name: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "secrets")?;
            if !s.declared_secrets.contains(name) {
                return Err(Error::NotFound(name.into()));
            }
            s.secrets.remove(name);
            Ok(())
        })
    }
    pub struct LoopbackRes {
        id: u64,
        owner: Rc<RefCell<State>>,
        uri: String,
    }
    impl Drop for LoopbackRes {
        fn drop(&mut self) {
            self.owner.borrow_mut().loopbacks.remove(&self.id);
        }
    }
    pub fn begin_loopback(path: &str) -> Result<LoopbackRes, Error> {
        begin_loopback_port(path, 0)
    }
    pub fn begin_loopback_port(path: &str, port: u16) -> Result<LoopbackRes, Error> {
        if port != 0 && port < 1024 {
            return Err(Error::Invalid("loopback port must be 0 or 1024..=65535".into()));
        }
        with(|s| {
            if s.loopbacks.len() >= 2 {
                return Err(Error::Invalid("at most two loopbacks".into()));
            }
            s.next_loopback += 1;
            s.loopbacks.insert(s.next_loopback);
            let clean = path.trim_start_matches('/');
            let uri = if port == 0 {
                format!("http://127.0.0.1:{}/{clean}", 49152 + s.next_loopback)
            } else {
                format!("http://localhost:{port}/{clean}")
            };
            Ok(LoopbackRes { id: s.next_loopback, owner: CURRENT.with(|c| c.borrow().as_ref().unwrap().clone()), uri })
        })
    }
    pub fn loopback_uri(l: &LoopbackRes) -> String {
        l.uri.clone()
    }
    pub fn loopback_wait(l: &LoopbackRes, _timeout_ms: u32) -> Result<Option<String>, Error> {
        if !l.owner.borrow_mut().loopbacks.remove(&l.id) {
            return Err(Error::Invalid("loopback already awaited".into()));
        }
        Ok(l.owner.borrow_mut().loopback_queries.pop_front().flatten())
    }
    pub fn output_append(channel: &str, text: &str) -> Result<(), Error> {
        with(|s| {
            if channel.is_empty() || channel.len() > 128 || channel.chars().any(char::is_control) {
                return Err(Error::Invalid("invalid channel".into()));
            }
            if !s.output.contains_key(channel) && s.output.len() >= 32 {
                return Err(Error::Invalid("at most 32 channels".into()));
            }
            let buffer = s.output.entry(channel.into()).or_default();
            buffer.push_str(text);
            let mut remove = buffer.len().saturating_sub(1 << 20);
            while !buffer.is_char_boundary(remove) {
                remove += 1;
            }
            buffer.drain(..remove);
            Ok(())
        })
    }
    pub fn output_clear(channel: &str) -> Result<(), Error> {
        output_append(channel, "")?;
        with(|s| s.output.get_mut(channel).unwrap().clear());
        Ok(())
    }
    pub fn output_reveal(channel: &str) -> Result<(), Error> {
        output_append(channel, "")?;
        with(|s| s.revealed_output.push(channel.into()));
        Ok(())
    }
    pub fn secret_is_set(name: &str) -> bool {
        with(|s| s.capabilities.iter().any(|c| c == "secrets") && s.secrets.contains_key(name))
    }

    pub fn refresh_view(view: &str) {
        with(|s| s.refreshed.push(view.into()))
    }

    pub fn refresh_project_view(view_id: &str, directory: Option<&str>) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            s.project_view_refreshes.push((view_id.into(), directory.map(str::to_owned)));
            Ok(())
        })
    }

    pub fn select_in_project_view(view_id: &str, path: &str, focus: Option<bool>) -> Result<(), Error> {
        with(|s| {
            require(s, "project.read")?;
            s.project_view_selections.push((view_id.into(), path.into(), focus.unwrap_or(true)));
            Ok(())
        })
    }

    pub fn post_view_message(view: &str, message: &str) -> Result<(), Error> {
        with(|s| s.view_messages.push((view.into(), message.into())));
        Ok(())
    }

    pub fn database_table_schema(project: &ProjectRes, table: &DatabaseTableRef) -> Result<DatabaseTableSchema, Error> {
        with(|s| {
            require(s, "database.schema")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.database_schemas
                .get(&(
                    project.root.clone(),
                    table.source_id.clone(),
                    table.catalog.clone(),
                    table.schema.clone(),
                    table.table.clone(),
                ))
                .cloned()
                .ok_or_else(|| Error::NotFound("no connected table".into()))
        })
    }
    pub fn database_connected_sources(project: &ProjectRes) -> Result<Vec<ConnectedDataSource>, Error> {
        with(|s| {
            require(s, "database.schema")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.database_connected_sources.get(&project.root).cloned().unwrap_or_default())
        })
    }
    pub fn database_list_schemas(project: &ProjectRes, source_id: &str) -> Result<Vec<String>, Error> {
        with(|s| {
            require(s, "database.schema")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.database_schema_names
                .get(&(project.root.clone(), source_id.into()))
                .cloned()
                .ok_or_else(|| Error::Invalid("Connect the data source in the Database tool window first".into()))
        })
    }
    pub fn database_list_tables(
        project: &ProjectRes,
        source_id: &str,
        schema: &str,
    ) -> Result<Vec<DatabaseTableSummary>, Error> {
        with(|s| {
            require(s, "database.schema")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.database_tables
                .get(&(project.root.clone(), source_id.into(), schema.into()))
                .cloned()
                .ok_or_else(|| Error::Invalid("Connect the data source in the Database tool window first".into()))
        })
    }
    pub fn database_execute_query(
        project: &ProjectRes,
        source_id: &str,
        sql: &str,
        max_rows: Option<u32>,
    ) -> Result<DatabaseQueryResult, Error> {
        with(|s| {
            require(s, "database.query")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let mut res = s
                .database_query_results
                .get(&(project.root.clone(), source_id.into(), sql.into()))
                .cloned()
                .ok_or_else(|| Error::Invalid("Connect the data source in the Database tool window first".into()))?;
            let cap = max_rows.unwrap_or(100).clamp(1, 1000) as usize;
            if res.rows.len() > cap {
                res.rows.truncate(cap);
                res.has_more = true;
            }
            Ok(res)
        })
    }
    pub fn database_upsert(project: &ProjectRes, source: &PluginDataSource) -> Result<(), Error> {
        with(|s| {
            require(s, "database.sources")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            if source.id.is_empty() || source.id.len() > 128 || source.name.trim().is_empty() {
                return Err(Error::Invalid("invalid data source".into()));
            }
            s.database_sources.insert((project.root.clone(), source.id.clone()), source.clone());
            Ok(())
        })
    }
    pub fn database_sources(project: &ProjectRes) -> Result<Vec<String>, Error> {
        with(|s| {
            require(s, "database.sources")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.database_sources.keys().filter(|(r, _)| r == &project.root).map(|(_, id)| id.clone()).collect())
        })
    }
    pub fn database_remove(project: &ProjectRes, id: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "database.sources")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let key = (project.root.clone(), id.into());
            s.database_sources
                .remove(&key)
                .ok_or_else(|| Error::NotFound("no owned data source with this id".into()))?;
            s.database_credentials.remove(&key);
            Ok(())
        })
    }
    pub fn database_credential(project: &ProjectRes, id: &str, _password: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "database.sources")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let key = (project.root.clone(), id.into());
            if !s.database_sources.contains_key(&key) {
                return Err(Error::NotFound("no owned data source with this id".into()));
            }
            s.database_credentials.insert(key);
            Ok(())
        })
    }
    pub fn database_connect(project: &ProjectRes, id: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "database.sources")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let key = (project.root.clone(), id.into());
            if !s.database_sources.contains_key(&key) {
                return Err(Error::NotFound("no owned data source with this id".into()));
            }
            s.database_connections.push(key);
            Ok(())
        })
    }
    pub fn database_open_console(
        project: &ProjectRes,
        source_id: &str,
        sql: Option<&str>,
        schema: Option<&str>,
    ) -> Result<(), Error> {
        with(|s| {
            require(s, "database.schema")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.opened_db_consoles.push((
                project.root.clone(),
                source_id.into(),
                sql.map(str::to_owned),
                schema.map(str::to_owned),
            ));
            Ok(())
        })
    }
    pub fn database_open_table_data(project: &ProjectRes, table: &DatabaseTableRef) -> Result<(), Error> {
        with(|s| {
            require(s, "database.query")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.opened_db_tables.push((project.root.clone(), table.clone()));
            Ok(())
        })
    }
    fn check_ssh_host(s: &State, host_id: &str) -> Result<(), Error> {
        if !s.ssh_hosts.iter().any(|h| h.id == host_id) {
            return Err(Error::NotFound(format!("no SSH configuration {host_id}")));
        }
        if let Some(allowed) = &s.ssh_allowed_hosts
            && !allowed.contains(host_id)
        {
            return Err(Error::Denied(format!("SSH host `{host_id}` is not allowed for this plugin")));
        }
        Ok(())
    }
    pub fn ssh_list_hosts(_project: &ProjectRes) -> Result<Vec<SshHostInfo>, Error> {
        with(|s| {
            require(s, "ssh.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.ssh_hosts.clone())
        })
    }
    pub fn ssh_upload_file(_project: &ProjectRes, req: &SshUploadRequest) -> Result<SshTransferResult, Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, &req.host_id)?;
            let bytes = if let Some(b) = s.file_bytes.get(&req.local_path) {
                require(s, "project.read")?;
                b.clone()
            } else if let Some(t) = s.files.get(&req.local_path) {
                require(s, "project.read")?;
                t.as_bytes().to_vec()
            } else if let Some(ext) = s.external.get(&req.local_path) {
                ext.bytes.clone()
            } else {
                return Err(Error::NotFound(req.local_path.clone()));
            };
            let len = bytes.len() as u64;
            s.ssh_remote_files.insert((req.host_id.clone(), req.remote_path.clone()), bytes);
            Ok(SshTransferResult { remote_path: req.remote_path.clone(), bytes: len, elapsed_ms: 0 })
        })
    }
    pub fn ssh_download_file(_project: &ProjectRes, req: &SshDownloadRequest) -> Result<SshTransferResult, Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, &req.host_id)?;
            let bytes = s
                .ssh_remote_files
                .get(&(req.host_id.clone(), req.remote_path.clone()))
                .cloned()
                .ok_or_else(|| Error::NotFound(req.remote_path.clone()))?;
            let len = bytes.len() as u64;
            require(s, "project.write")?;
            s.file_bytes.insert(req.local_path.clone(), bytes.clone());
            if let Ok(text) = String::from_utf8(bytes) {
                s.files.insert(req.local_path.clone(), text);
            }
            Ok(SshTransferResult { remote_path: req.remote_path.clone(), bytes: len, elapsed_ms: 0 })
        })
    }
    pub fn ssh_stat(_project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<Option<SshRemoteEntry>, Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, host_id)?;
            if let Some(bytes) = s.ssh_remote_files.get(&(host_id.into(), remote_path.into())) {
                let name = remote_path.rsplit('/').next().unwrap_or(remote_path).into();
                return Ok(Some(SshRemoteEntry {
                    name,
                    path: remote_path.into(),
                    is_dir: false,
                    is_symlink: false,
                    size: bytes.len() as u64,
                    mtime: None,
                    permissions: "rw-r--r--".into(),
                }));
            }
            if s.ssh_remote_dirs.contains(&(host_id.into(), remote_path.into())) {
                let name = remote_path.rsplit('/').next().unwrap_or(remote_path).into();
                return Ok(Some(SshRemoteEntry {
                    name,
                    path: remote_path.into(),
                    is_dir: true,
                    is_symlink: false,
                    size: 0,
                    mtime: None,
                    permissions: "rwxr-xr-x".into(),
                }));
            }
            Ok(None)
        })
    }
    pub fn ssh_list_dir(_project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<Vec<SshRemoteEntry>, Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, host_id)?;
            let prefix = format!("{}/", remote_path.trim_end_matches('/'));
            let mut out = Vec::new();
            for ((h, p), bytes) in &s.ssh_remote_files {
                if h == host_id
                    && let Some(rest) = p.strip_prefix(&prefix)
                    && !rest.is_empty()
                    && !rest.contains('/')
                {
                    out.push(SshRemoteEntry {
                        name: rest.into(),
                        path: p.clone(),
                        is_dir: false,
                        is_symlink: false,
                        size: bytes.len() as u64,
                        mtime: None,
                        permissions: "rw-r--r--".into(),
                    });
                }
            }
            Ok(out)
        })
    }
    pub fn ssh_mkdir(_project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, host_id)?;
            s.ssh_remote_dirs.insert((host_id.into(), remote_path.into()));
            Ok(())
        })
    }
    pub fn ssh_remove(_project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<(), Error> {
        with(|s| {
            require(s, "ssh.sftp")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, host_id)?;
            if remote_path.trim() == "/" {
                return Err(Error::Invalid("cannot remove `/`".into()));
            }
            let removed_file = s.ssh_remote_files.remove(&(host_id.into(), remote_path.into())).is_some();
            let removed_dir = s.ssh_remote_dirs.remove(&(host_id.into(), remote_path.into()));
            if !removed_file && !removed_dir {
                return Err(Error::NotFound(remote_path.into()));
            }
            Ok(())
        })
    }
    pub fn ssh_exec(_project: &ProjectRes, req: &SshExecRequest) -> Result<SshExecResult, Error> {
        with(|s| {
            require(s, "ssh.exec")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            check_ssh_host(s, &req.host_id)?;
            s.ssh_exec_results
                .get(&(req.host_id.clone(), req.command.clone()))
                .cloned()
                .ok_or_else(|| Error::Failed(format!("no mock SSH exec result for `{}`", req.command)))
        })
    }
    pub fn ssh_open_terminal(project: &ProjectRes, host_id: &str, directory: Option<&str>) -> Result<(), Error> {
        with(|s| {
            require(s, "ssh.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            if !s.ssh_hosts.iter().any(|h| h.id == host_id) {
                return Err(Error::NotFound(format!("no SSH configuration {host_id}")));
            }
            s.ssh_opened_terminals.push((project.root.clone(), host_id.into(), directory.map(str::to_owned)));
            Ok(())
        })
    }
    /// The host's rule: only a server's own methods, none of LSP's.
    fn lsp_method_allowed(method: &str) -> bool {
        const LSP: [&str; 14] = [
            "textDocument",
            "workspace",
            "window",
            "notebookDocument",
            "callHierarchy",
            "typeHierarchy",
            "completionItem",
            "codeAction",
            "codeLens",
            "documentLink",
            "inlayHint",
            "workspaceSymbol",
            "client",
            "telemetry",
        ];
        let namespace = method.split('/').next().unwrap_or_default();
        !(method.is_empty()
            || method.starts_with("$/")
            || ["initialize", "initialized", "shutdown", "exit"].contains(&method)
            || LSP.contains(&namespace))
    }
    fn lsp_message(s: &State, server: &str, method: &str, params: Option<&str>) -> Result<MockServerMessage, Error> {
        require(s, &format!("lsp:{server}"))?;
        if s.restricted {
            return Err(Error::Denied("project is not trusted".into()));
        }
        if !lsp_method_allowed(method) {
            return Err(Error::Invalid(format!("`{method}` is not one of the server's own methods")));
        }
        if !s.lsp_responses.keys().any(|(running, _)| running == server) {
            return Err(Error::NotFound(format!("no language server `{server}` is running for this project")));
        }
        Ok(MockServerMessage { server: server.into(), method: method.into(), params: params.map(str::to_owned) })
    }
    pub fn lsp_request(
        _project: &ProjectRes,
        server: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        with(|s| {
            let message = lsp_message(s, server, method, params)?;
            let answer = s.lsp_responses.get(&(server.to_owned(), method.to_owned())).cloned();
            s.lsp_requests.push(message);
            answer.ok_or_else(|| Error::Failed(format!("{server}: method not found: {method}")))
        })
    }
    pub fn plugin_api_call(
        _project: &ProjectRes,
        api: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        with(|s| {
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            if !s.plugin_apis.keys().any(|(known, _)| known == api) {
                return Err(Error::NotFound(format!("{api} is not available")));
            }
            require(s, &format!("plugin:{api}"))?;
            let answer = s
                .plugin_apis
                .get(&(api.to_owned(), method.to_owned()))
                .cloned()
                .ok_or_else(|| Error::NotFound(format!("{api} has no method {method}")))?;
            s.plugin_api_calls.push(MockApiCall {
                api: api.into(),
                method: method.into(),
                params: params.map(str::to_owned),
            });
            answer
        })
    }
    pub fn lsp_definition(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.lsp_definitions
                .get(&(project.root.clone(), path.into(), at.line, at.character))
                .cloned()
                .unwrap_or_default())
        })
    }
    pub fn lsp_type_definition(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.lsp_type_definitions
                .get(&(project.root.clone(), path.into(), at.line, at.character))
                .cloned()
                .unwrap_or_default())
        })
    }
    pub fn lsp_implementations(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.lsp_implementations
                .get(&(project.root.clone(), path.into(), at.line, at.character))
                .cloned()
                .unwrap_or_default())
        })
    }
    pub fn lsp_references(project: &ProjectRes, path: &str, at: Position, limit: u32) -> Result<Vec<Location>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let mut out = s
                .lsp_references
                .get(&(project.root.clone(), path.into(), at.line, at.character))
                .cloned()
                .unwrap_or_default();
            out.truncate(limit as usize);
            Ok(out)
        })
    }
    pub fn lsp_hover_info(project: &ProjectRes, path: &str, at: Position) -> Result<Option<String>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.lsp_hovers.get(&(project.root.clone(), path.into(), at.line, at.character)).cloned())
        })
    }
    pub fn lsp_document_symbols(project: &ProjectRes, path: &str) -> Result<Vec<SymbolInfo>, Error> {
        with(|s| {
            require(s, "code.semantics")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.lsp_document_symbols.get(&(project.root.clone(), path.into())).cloned().unwrap_or_default())
        })
    }
    /// The module roots matching `module` (`group:artifact`, or a Gradle path) and what is
    /// under them, with `parent` renumbered.
    pub fn build_dependencies(_project: &ProjectRes, module: Option<&str>) -> Result<Vec<DependencyNode>, Error> {
        with(|s| {
            require(s, "build.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let mut index = vec![None; s.build_graph.len()];
            let mut out: Vec<DependencyNode> = Vec::new();
            for (i, node) in s.build_graph.iter().enumerate() {
                let parent = match node.parent {
                    // A Maven module is named `group:artifact`, a Gradle project by its path.
                    None if module.is_none_or(|m| {
                        if node.group.is_empty() {
                            m == node.artifact
                        } else {
                            m == format!("{}:{}", node.group, node.artifact)
                        }
                    }) =>
                    {
                        None
                    }
                    None => continue,
                    Some(p) => match index.get(p as usize).copied().flatten() {
                        Some(p) => Some(p),
                        None => continue,
                    },
                };
                index[i] = Some(out.len() as u32);
                out.push(DependencyNode { parent, ..node.clone() });
            }
            match module {
                Some(m) if out.is_empty() => {
                    Err(Error::NotFound(format!("no Maven or Gradle module `{m}` in this project")))
                }
                _ => Ok(out),
            }
        })
    }
    pub fn build_sdks(_project: &ProjectRes, kind: Option<&str>) -> Result<Vec<SdkInfo>, Error> {
        const VALID_KINDS: [&str; 14] = [
            "jdk",
            "maven",
            "python",
            "node",
            "php",
            "package-manager",
            "rust",
            "go",
            "typescript",
            "ruby",
            "zig",
            "dotnet",
            "flutter",
            "xcode",
        ];
        if let Some(k) = kind
            && !VALID_KINDS.contains(&k)
        {
            return Err(Error::Invalid(format!("unknown SDK kind `{k}`")));
        }
        with(|s| {
            require(s, "build.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.sdks.iter().filter(|sdk| kind.is_none_or(|k| sdk.kind == k)).cloned().collect())
        })
    }
    pub fn set_project_structure(_project: &ProjectRes, structure: &ProjectStructure) -> Result<(), Error> {
        with(|s| {
            require(s, "project.structure")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.project_structure = (*structure != ProjectStructure::default()).then(|| structure.clone());
            Ok(())
        })
    }
    /// Checks the names only: the host also refuses files that are missing or not readable.
    pub fn set_script_libraries(_project: &ProjectRes, libraries: &ScriptLibraries) -> Result<(), Error> {
        with(|s| {
            require(s, "project.structure")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            for file in &libraries.files {
                check_absolute(file)?;
                if !(file.ends_with(".d.ts") || file.ends_with(".js")) {
                    return Err(Error::Invalid(format!("{file}: not a .d.ts or .js file")));
                }
            }
            s.script_libraries = (*libraries != ScriptLibraries::default()).then(|| libraries.clone());
            Ok(())
        })
    }
    pub fn build_artifacts(_project: &ProjectRes) -> Result<Vec<ArtifactInfo>, Error> {
        with(|s| {
            require(s, "build.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.artifacts.clone())
        })
    }
    pub fn build_maven_projects(_project: &ProjectRes) -> Result<Vec<MavenProjectInfo>, Error> {
        with(|s| {
            require(s, "build.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            Ok(s.maven_projects.clone())
        })
    }
    pub fn build_maven_dependencies(_project: &ProjectRes, pom: &str) -> Result<Vec<MavenDependencyNode>, Error> {
        with(|s| {
            require(s, "build.read")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.maven_dependencies
                .get(pom)
                .cloned()
                .ok_or_else(|| Error::NotFound(format!("no Maven module `{pom}` in this project")))
        })
    }
    pub fn reload_maven() -> Result<(), Error> {
        with(|s| {
            require(s, "build.run")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            s.maven_reloads += 1;
            Ok(())
        })
    }
    pub fn run_maven(request: &MavenRunRequest) -> Result<(), Error> {
        with(|s| {
            require(s, "build.run")?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            if request.pom.trim().is_empty() || request.goals.is_empty() {
                return Err(Error::Invalid("invalid Maven run request".into()));
            }
            s.maven_runs.push(request.clone());
            Ok(())
        })
    }
    pub fn lsp_notify(_project: &ProjectRes, server: &str, method: &str, params: Option<&str>) -> Result<(), Error> {
        with(|s| {
            let message = lsp_message(s, server, method, params)?;
            s.lsp_notifications.push(message);
            Ok(())
        })
    }
    pub fn mcp_tools_changed() {
        with(|s| s.mcp_tools_changes += 1);
    }

    pub fn mcp_stdio_command() -> Option<Vec<String>> {
        with(|s| s.mcp_stdio.clone())
    }
    pub fn extension_contributions(point: &str) -> Result<Vec<crate::Contribution>, Error> {
        with(|s| {
            s.extension_points
                .get(point)
                .cloned()
                .ok_or_else(|| Error::NotFound(format!("no running plugin declares {point}")))
        })
    }
    pub fn fork_agent_session(agent: &str, session_id: &str, cwd: &str) -> Result<String, Error> {
        with(|s| {
            require(s, "agents")?;
            let id = format!("mock-agent-task-{}", s.agent_forks.len());
            s.agent_forks.push((agent.into(), session_id.into(), cwd.into()));
            Ok(id)
        })
    }
    pub fn start_agent_task(task: &NewTask) -> Result<String, Error> {
        with(|s| {
            require(s, "agents")?;
            let id = format!("mock-agent-task-{}", s.agent_tasks.len());
            s.agent_tasks.push(task.clone());
            Ok(id)
        })
    }
    pub fn agent_usage_limits(provider: &str) -> Result<Vec<AgentUsageLimit>, Error> {
        with(|s| {
            require(s, "agents.limits")?;
            let provider = provider.trim();
            if provider.is_empty() {
                return Err(Error::Invalid("provider must not be empty".into()));
            }
            Ok(s.agent_limits.get(provider).cloned().unwrap_or_default())
        })
    }

    pub fn register_run_target(project: &ProjectRes, target: &crate::PluginRunTarget) -> Result<(), Error> {
        register_run_target_with_overrides(project, &target.clone().into())
    }
    pub fn register_run_target_with_overrides(
        project: &ProjectRes,
        target: &crate::PluginRunTargetWithOverrides,
    ) -> Result<(), Error> {
        with(|s| {
            require(s, &format!("process:{}", target.program))?;
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            let cur_gen = s.project_generations.get(&project.root).copied().unwrap_or(1);
            if project.generation < cur_gen {
                return Err(Error::Stale);
            }
            if target.id.is_empty()
                || target.name.is_empty()
                || target
                    .args
                    .iter()
                    .chain(&target.workdir_args)
                    .chain(target.commands.iter().flat_map(|c| c.args.iter().chain(c.workdir_args.iter().flatten())))
                    .any(|a| a.contains('\0'))
            {
                return Err(Error::Invalid("invalid run target".into()));
            }
            s.run_targets.insert((project.root.clone(), target.id.clone()), target.clone());
            Ok(())
        })
    }
    pub fn unregister_run_target(project: &ProjectRes, id: &str) {
        with(|s| {
            s.run_targets.remove(&(project.root.clone(), id.into()));
        });
    }
    pub fn start_run(config: &str, args: &[String], debug: bool) -> Result<String, Error> {
        start_run_with_options(config, args, &crate::RunStartOptions { debug, output_mode: None })
    }
    pub fn start_run_with_options(
        config: &str,
        args: &[String],
        options: &crate::RunStartOptions,
    ) -> Result<String, Error> {
        with(|s| {
            let c = s.run_configurations.get(config).ok_or_else(|| Error::NotFound(config.into()))?.clone();
            require(s, &format!("process:{}", c.program))?;
            let exec = s.execution_configurations.get(config);
            let debug = options.debug;
            let has_debugger = exec.is_some_and(|e| e.launch.debugger.is_some());
            if debug && !has_debugger {
                return Err(Error::Invalid("this configuration has no debugger".into()));
            }
            let has_target = s.run_remote_targets.contains(config);
            if debug && has_target {
                return Err(Error::Invalid("debugging this target is not supported".into()));
            }
            if debug && options.output_mode == Some(crate::OutputMode::Pty) {
                return Err(Error::Invalid("terminal emulation cannot be used when debugging".into()));
            }
            let plugin_default = exec.map_or(crate::OutputMode::Pipes, |e| e.output_mode);
            let effective_mode = if debug {
                crate::OutputMode::Pipes
            } else if let Some(&user_mode) = s.user_run_output_overrides.get(config) {
                user_mode
            } else if let Some(mode) = options.output_mode {
                mode
            } else {
                plugin_default
            };
            let requested_pty =
                effective_mode == crate::OutputMode::Pty || options.output_mode == Some(crate::OutputMode::Pty);
            if !debug && requested_pty {
                if c.test {
                    return Err(Error::Invalid("terminal emulation cannot be used for test configurations".into()));
                }
                if s.run_stdin_files.contains(config) {
                    return Err(Error::Invalid(
                        "input cannot be redirected from a file when emulating a terminal".into(),
                    ));
                }
                if has_target {
                    return Err(Error::Invalid("terminal emulation on this target is not supported".into()));
                }
            }
            let id = format!("mock-run-{}", s.configuration_runs.len());
            s.configuration_runs.push((id.clone(), config.into(), args.to_vec(), debug));
            s.configuration_run_options.push((id.clone(), config.into(), args.to_vec(), *options, effective_mode));
            Ok(id)
        })
    }
    pub fn stop_run(id: &str) -> Result<(), Error> {
        with(|s| {
            if !s.configuration_runs.iter().any(|(run_id, ..)| run_id == id) {
                return Err(Error::NotFound(format!("no active run `{id}`")));
            }
            s.stopped_runs.push(id.to_owned());
            Ok(())
        })
    }
    pub fn upsert_run_configuration(draft: &crate::RunConfigDraft) -> Result<String, Error> {
        with(|s| {
            if draft.name.trim().is_empty() || draft.type_id.trim().is_empty() {
                return Err(Error::Invalid("configuration name and type_id are required".into()));
            }
            let id = draft
                .id
                .clone()
                .unwrap_or_else(|| format!("plugin:mock:{}:{}", draft.type_id, s.saved_run_configs.len() + 1));
            s.saved_run_configs.insert(id.clone(), draft.clone());
            Ok(id)
        })
    }
    pub fn open_edit_configurations(config_id: Option<&str>) -> Result<(), Error> {
        with(|s| {
            s.opened_edit_configs.push(config_id.map(str::to_owned));
            Ok(())
        })
    }
    pub fn refresh_run_configurations(project: Option<&ProjectRes>) -> Result<(), Error> {
        with(|s| {
            if s.restricted {
                return Err(Error::Denied("project is not trusted".into()));
            }
            if let Some(p) = project {
                let cur_gen = s.project_generations.get(&p.root).copied().unwrap_or(1);
                if p.generation < cur_gen {
                    return Err(Error::Stale);
                }
            }
            s.refreshed_run_configurations.push(project.map(|p| p.root.clone()));
            Ok(())
        })
    }
    pub fn open_terminal_session(key: &str, title: &str, cmd: &crate::host::Command) -> Result<String, Error> {
        command_env(cmd)?;
        with(|s| {
            require(s, &format!("process:{}", cmd.program))?;
            if key.is_empty() || key.len() > 128 || title.is_empty() || title.len() > 256 {
                return Err(Error::Invalid("invalid terminal key or title".into()));
            }
            if let Some((id, _, _)) = s.terminal_sessions.get(key) {
                return Ok(id.clone());
            }
            s.next_child += 1;
            let id = format!("mock-terminal-{}", s.next_child);
            s.terminal_sessions.insert(key.into(), (id.clone(), cmd.clone(), title.into()));
            Ok(id)
        })
    }
    pub fn open_terminal_session_in(
        key: &str,
        title: &str,
        cmd: &crate::host::Command,
        cwd: &str,
    ) -> Result<String, Error> {
        let path = std::path::Path::new(cwd);
        if path.has_root() || path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
            return Err(Error::Invalid(format!("terminal directory {cwd:?}: outside the project")));
        }
        let id = open_terminal_session(key, title, cmd)?;
        with(|s| {
            s.terminal_cwds.entry(key.into()).or_insert_with(|| cwd.into());
        });
        Ok(id)
    }
    pub fn write_terminal(key: &str, text: &str) -> Result<(), Error> {
        with(|s| {
            if !s.terminal_sessions.contains_key(key) {
                return Err(Error::NotFound(key.into()));
            }
            s.terminal_writes.push((key.into(), text.into()));
            Ok(())
        })
    }
    pub fn open_content_tab(tab: &crate::ContentTab) -> Result<(), Error> {
        if tab.key.is_empty() || tab.title.is_empty() || tab.content.contains('\0') {
            return Err(Error::Invalid("invalid content tab".into()));
        }
        with(|s| {
            s.content_tabs.insert(tab.key.clone(), tab.clone());
        });
        Ok(())
    }

    fn validate_web_tab_icon(icon: &str, allow_empty: bool) -> Result<(), Error> {
        if allow_empty && icon.is_empty() {
            return Ok(());
        }
        if icon.trim().is_empty() || icon.chars().any(char::is_control) {
            return Err(Error::Invalid(
                "web tab icon must be a non-empty built-in icon name or relative package .svg path".into(),
            ));
        }
        if icon.contains('/') || icon.contains('\\') || icon.contains('.') || icon.contains(':') {
            if icon.len() > 256 || !icon.ends_with(".svg") || icon.contains('\\') || icon.contains(':') {
                return Err(Error::Invalid(
                    "web tab icon must be a built-in icon name or a relative package .svg path".into(),
                ));
            }
            let path = std::path::Path::new(icon);
            if path.as_os_str().is_empty() || !path.components().all(|c| matches!(c, std::path::Component::Normal(_))) {
                return Err(Error::Invalid("web tab icon must be a relative path inside the plugin".into()));
            }
            return Ok(());
        }
        if icon.len() > 128 {
            return Err(Error::Invalid("web tab icon is up to 128 bytes without control characters".into()));
        }
        Ok(())
    }

    /// Checks the shape of `icon-data`: a base64 `data:image/<png|jpeg|gif|webp>` URI of at most
    /// 32 KiB whose bytes start with the declared format's signature. The host also decodes the
    /// image and limits it to 256×256 px; the mock leaves that to the host.
    fn validate_web_tab_icon_data(data_url: &str, allow_empty: bool) -> Result<(), Error> {
        const MAX_DECODED_BYTES: usize = 32 << 10;
        const SHAPE: &str = "web tab icon-data must be a data:image/<png|jpeg|gif|webp>;base64,... URI";
        if allow_empty && data_url.is_empty() {
            return Ok(());
        }
        let (signature, payload): (&[&[u8]], &str) = if let Some(p) = data_url.strip_prefix("data:image/png;base64,") {
            (&[b"\x89PNG\r\n\x1a\n"], p)
        } else if let Some(p) = data_url.strip_prefix("data:image/jpeg;base64,") {
            (&[b"\xff\xd8\xff"], p)
        } else if let Some(p) = data_url.strip_prefix("data:image/gif;base64,") {
            (&[b"GIF87a", b"GIF89a"], p)
        } else if let Some(p) = data_url.strip_prefix("data:image/webp;base64,") {
            (&[b"RIFF"], p)
        } else {
            return Err(Error::Invalid(SHAPE.into()));
        };
        let bytes = payload.as_bytes();
        let pad = bytes.iter().rev().take_while(|&&b| b == b'=').count();
        let valid = !bytes.is_empty()
            && bytes.len().is_multiple_of(4)
            && pad <= 2
            && bytes[..bytes.len() - pad].iter().all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/');
        if !valid || bytes.len() / 4 * 3 - pad > MAX_DECODED_BYTES {
            return Err(Error::Invalid(format!(
                "web tab icon-data must be valid base64 decoding to at most {} KiB",
                MAX_DECODED_BYTES >> 10
            )));
        }
        // The first 16 base64 characters decode to the first 12 bytes, enough for every signature.
        let head = decode_base64_prefix(&payload[..payload.len().min(16)]);
        let webp = !data_url.starts_with("data:image/webp") || head.get(8..12) == Some(b"WEBP".as_slice());
        if !webp || !signature.iter().any(|s| head.starts_with(s)) {
            return Err(Error::Invalid("web tab icon-data does not match its declared image type".into()));
        }
        Ok(())
    }

    fn decode_base64_prefix(text: &str) -> Vec<u8> {
        let val = |c: u8| match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            _ => 63,
        };
        let mut out = Vec::new();
        for chunk in text.as_bytes().as_chunks::<4>().0 {
            let n = chunk.iter().filter(|&&c| c != b'=').fold(0u32, |n, &c| (n << 6) | u32::from(val(c)));
            let n = n << (6 * chunk.iter().filter(|&&c| c == b'=').count());
            out.extend_from_slice(&n.to_be_bytes()[1..]);
        }
        out
    }

    pub fn open_web_tab(tab: &crate::views::WebTab) -> Result<(), Error> {
        if tab.tab_id.trim().is_empty()
            || tab.tab_id.len() > 64
            || tab.tab_id.chars().any(char::is_control)
            || tab.key.trim().is_empty()
            || tab.key.len() > 128
            || tab.key.chars().any(char::is_control)
            || tab.title.trim().is_empty()
            || tab.title.len() > 256
            || tab.title.chars().any(char::is_control)
            || tab.params.as_deref().is_some_and(|p| p.len() > (256 << 10))
            || tab
                .badge_tooltip
                .as_deref()
                .is_some_and(|t| t.trim().is_empty() || t.len() > 128 || t.chars().any(char::is_control))
        {
            return Err(Error::Invalid("invalid web tab".into()));
        }
        if let Some(icon) = tab.icon.as_deref() {
            validate_web_tab_icon(icon, false)?;
        }
        if let Some(icon_data) = tab.icon_data.as_deref() {
            validate_web_tab_icon_data(icon_data, false)?;
        }
        with(|s| {
            s.web_tabs.insert((tab.tab_id.clone(), tab.key.clone()), tab.clone());
        });
        Ok(())
    }

    pub fn update_web_tab(tab_id: &str, key: &str, patch: &crate::views::WebTabPatch) -> Result<(), Error> {
        if tab_id.trim().is_empty()
            || key.trim().is_empty()
            || key.len() > 128
            || key.chars().any(char::is_control)
            || patch
                .title
                .as_deref()
                .is_some_and(|t| t.trim().is_empty() || t.len() > 256 || t.chars().any(char::is_control))
            || patch.params.as_deref().is_some_and(|p| p.len() > (256 << 10))
            || patch.badge_tooltip.as_deref().is_some_and(|t| t.len() > 128 || t.chars().any(char::is_control))
        {
            return Err(Error::Invalid("invalid web tab patch".into()));
        }
        if let Some(icon) = patch.icon.as_deref() {
            validate_web_tab_icon(icon, true)?;
        }
        if let Some(icon_data) = patch.icon_data.as_deref() {
            validate_web_tab_icon_data(icon_data, true)?;
        }
        with(|s| {
            s.web_tab_updates.push((tab_id.to_owned(), key.to_owned(), patch.clone()));
            if let Some(tab) = s.web_tabs.get_mut(&(tab_id.to_owned(), key.to_owned())) {
                if let Some(title) = &patch.title {
                    tab.title = title.clone();
                }
                if let Some(icon) = &patch.icon {
                    tab.icon = if icon.is_empty() { None } else { Some(icon.clone()) };
                }
                if let Some(icon_data) = &patch.icon_data {
                    tab.icon_data = if icon_data.is_empty() { None } else { Some(icon_data.clone()) };
                }
                if let Some(params) = &patch.params {
                    tab.params = if params.is_empty() { None } else { Some(params.clone()) };
                }
                if let Some(badge) = patch.badge {
                    tab.badge = Some(badge);
                    if badge == crate::views::TabBadge::None {
                        s.web_tab_badge_texts.remove(&(tab_id.to_owned(), key.to_owned()));
                    }
                }
                if let Some(tooltip) = &patch.badge_tooltip {
                    tab.badge_tooltip = if tooltip.is_empty() { None } else { Some(tooltip.clone()) };
                }
            }
        });
        Ok(())
    }

    pub fn set_web_tab_badge(
        tab_id: &str,
        key: &str,
        mut tone: crate::views::TabBadge,
        text: Option<&str>,
        tooltip: Option<&str>,
    ) -> Result<(), Error> {
        if tab_id.trim().is_empty()
            || tab_id.len() > 64
            || tab_id.chars().any(char::is_control)
            || key.trim().is_empty()
            || key.len() > 128
            || key.chars().any(char::is_control)
            || tooltip.is_some_and(|t| t.len() > 128 || t.chars().any(char::is_control))
        {
            return Err(Error::Invalid("invalid web tab badge".into()));
        }
        let mut normalized_text: Option<String> = None;
        if tone != crate::views::TabBadge::None
            && let Some(raw) = text
            && !raw.is_empty()
        {
            if raw.chars().count() > 4 || raw.chars().any(char::is_control) {
                return Err(Error::Invalid("view badge is limited to 4 non-control characters".into()));
            }
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                    let count: u32 = trimmed.parse().unwrap_or(u32::MAX);
                    if count == 0 {
                        tone = crate::views::TabBadge::None;
                    } else {
                        normalized_text = Some(if count > 99 { "99+".into() } else { count.to_string() });
                    }
                } else {
                    normalized_text = Some(trimmed.to_owned());
                }
            }
        }
        let eff_tooltip =
            if tone == crate::views::TabBadge::None { String::new() } else { tooltip.unwrap_or_default().to_owned() };
        with(|s| {
            let k = (tab_id.to_owned(), key.to_owned());
            if let Some(label) = normalized_text {
                s.web_tab_badge_texts.insert(k.clone(), label);
            } else {
                s.web_tab_badge_texts.remove(&k);
            }
            let patch = crate::views::WebTabPatch {
                badge: Some(tone),
                badge_tooltip: Some(eff_tooltip.clone()),
                ..Default::default()
            };
            s.web_tab_updates.push((tab_id.to_owned(), key.to_owned(), patch));
            if let Some(tab) = s.web_tabs.get_mut(&k) {
                tab.badge = Some(tone);
                tab.badge_tooltip = if eff_tooltip.is_empty() { None } else { Some(eff_tooltip) };
            }
        });
        Ok(())
    }

    pub fn close_web_tab(tab_id: &str, key: &str) -> Result<(), Error> {
        if tab_id.trim().is_empty() || key.trim().is_empty() || key.len() > 128 || key.chars().any(char::is_control) {
            return Err(Error::Invalid("invalid web tab key".into()));
        }
        with(|s| {
            let k = (tab_id.to_owned(), key.to_owned());
            s.web_tabs.remove(&k);
            s.web_tab_badge_texts.remove(&k);
            s.closed_web_tabs.push(k);
        });
        Ok(())
    }

    pub fn post_tab_message(tab_id: &str, key: &str, message: &str) -> Result<(), Error> {
        if tab_id.trim().is_empty()
            || key.trim().is_empty()
            || key.len() > 128
            || key.chars().any(char::is_control)
            || message.len() > (8 << 20)
        {
            return Err(Error::Invalid("invalid tab message".into()));
        }
        with(|s| {
            s.tab_messages.push((tab_id.to_owned(), key.to_owned(), message.to_owned()));
        });
        Ok(())
    }
    pub fn reply_content_tab(request: &str, reply: &crate::ContentTabReply) -> Result<(), Error> {
        with(|s| s.content_replies.push((request.into(), reply.clone())));
        Ok(())
    }
    pub fn open_review_diff(
        diff: &crate::FileDiff,
        key: &str,
        path: &str,
        review: &crate::DiffReview,
    ) -> Result<(), Error> {
        validate_diff_sides(diff)?;
        with(|s| s.review_diffs.push((diff.clone(), key.into(), path.into(), review.clone())));
        Ok(())
    }
    pub fn open_review_diff_at(
        diff: &crate::FileDiff,
        key: &str,
        path: &str,
        review: &crate::DiffReview,
        line: u32,
        side: crate::ReviewSide,
    ) -> Result<(), Error> {
        open_review_diff(diff, key, path, review)?;
        with(|s| s.review_diff_positions.push((s.review_diffs.len() - 1, line, side)));
        Ok(())
    }
    pub fn reply_diff_review(request: &str, reply: Result<&crate::DiffReview, &str>) -> Result<(), Error> {
        with(|s| s.review_replies.push((request.into(), reply.cloned().map_err(String::from))));
        Ok(())
    }
    pub fn open_diff(diff: &crate::ContentDiff, file_name: Option<&str>) -> Result<(), Error> {
        open_file_diff(&diff.clone().into(), file_name)
    }
    pub fn open_file_diff(diff: &crate::FileDiff, file_name: Option<&str>) -> Result<(), Error> {
        validate_diff_sides(diff)?;
        with(|s| s.diffs.push((diff.clone(), file_name.map(Into::into))));
        Ok(())
    }
    pub fn open_file_diff_at(
        diff: &crate::FileDiff,
        file_name: Option<&str>,
        line: u32,
        side: crate::ReviewSide,
    ) -> Result<(), Error> {
        open_file_diff(diff, file_name)?;
        with(|s| s.diff_positions.push((s.diffs.len() - 1, line, side)));
        Ok(())
    }
    fn validate_diff_sides(diff: &crate::FileDiff) -> Result<(), Error> {
        let sides = [&diff.left, &diff.right];
        if sides.iter().all(|s| s.is_none()) || sides.into_iter().flatten().any(|s| s.contains('\0')) {
            return Err(Error::Invalid("invalid diff".into()));
        }
        Ok(())
    }
    fn validate_revision_comparison(s: &State, comparison: &RevisionComparison) -> Result<(), Error> {
        require(s, "vcs.read")?;
        if [&comparison.left, &comparison.right]
            .into_iter()
            .any(|id| !matches!(id.len(), 40 | 64) || !id.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(Error::Invalid("expected full Git commit object IDs".into()));
        }
        Ok(())
    }
    pub fn open_revision_comparison(comparison: &RevisionComparison) -> Result<(), Error> {
        with(|s| {
            validate_revision_comparison(s, comparison)?;
            s.revision_comparisons.push(comparison.clone());
            Ok(())
        })
    }
    pub fn open_terminal(title: &str, program: &str, args: &[String]) -> Result<(), Error> {
        with(|s| {
            require(s, &format!("process:{program}"))?;
            s.terminals.push(MockTerminal { title: title.into(), program: program.into(), args: args.to_vec() });
            Ok(())
        })
    }

    pub fn open_log_tab(key: &str, title: &str, log: &crate::details::ProcessLog) -> Result<(), Error> {
        with(|s| {
            require(s, &format!("process:{}", log.program))?;
            let line =
                |t: &str, max: usize| !t.is_empty() && t.chars().count() <= max && !t.contains(['\0', '\r', '\n']);
            if !line(key, 128) || !line(title, 256) || log.toggles.len() > 32 {
                return Err(Error::Invalid("a log tab's key, title or toggles are over the limits".into()));
            }
            s.log_tabs.retain(|t| t.key != key);
            s.log_tabs.push(MockLogTab { key: key.into(), title: title.into(), log: log.clone() });
            Ok(())
        })
    }

    pub fn open_location(path: &str, line: u32, column: u32) -> Result<(), Error> {
        with(|s| {
            if !is_private_path(path) {
                require(s, "project.read")?;
            }
            s.locations.push((path.into(), line, column));
            Ok(())
        })
    }

    pub fn setting(key: &str) -> Option<String> {
        with(|s| s.settings.get(key).cloned())
    }

    pub fn open_settings(page: Option<&str>) -> Result<(), Error> {
        with(|s| s.opened_settings.push(page.map(str::to_owned)));
        Ok(())
    }

    pub fn open_permissions() -> Result<(), Error> {
        with(|s| s.opened_permissions += 1);
        Ok(())
    }

    fn approval(s: &State, program: &str) -> ProgramState {
        if require(s, &format!("process:{program}")).is_err() {
            return ProgramState::NotGranted;
        }
        s.program_states.get(program).copied().unwrap_or(ProgramState::Ready)
    }

    pub fn program_state(program: &str, _cwd: Option<&ProjectRes>) -> Result<ProgramState, Error> {
        Ok(with(|s| approval(s, program)))
    }

    pub fn approve_program(program: &str) -> Result<ProgramState, Error> {
        with(|s| {
            require(s, &format!("process:{program}"))?;
            if approval(s, program) != ProgramState::NotApproved {
                return Err(Error::Invalid(format!("process:{program} already has an approved executable")));
            }
            if !s.processes.contains_key(program) {
                return Err(Error::NotFound(program.into()));
            }
            if s.answers.pop_front().flatten().is_none() {
                return Err(Error::Cancelled);
            }
            s.program_states.insert(program.into(), ProgramState::Ready);
            Ok(ProgramState::Ready)
        })
    }

    fn require_program(s: &State, program: &str) -> Result<(), Error> {
        match approval(s, program) {
            ProgramState::Ready => Ok(()),
            ProgramState::NotGranted | ProgramState::Changed => Err(Error::Denied(format!("process:{program}"))),
            ProgramState::NotApproved => {
                Err(Error::Failed(format!("process:{program}: use Reset executable in Settings › Plugins")))
            }
        }
    }

    pub fn run_process(
        program: &str,
        args: &[String],
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
    ) -> Result<ProcessOutput, Error> {
        with(|s| {
            require_program(s, program)?;
            s.runs.push(ProcessRun {
                program: program.into(),
                args: args.to_vec(),
                env: Vec::new(),
                cwd: cwd.map(|p| p.root.clone()),
            });
            match s.processes.get(program) {
                Some(handler) => handler(args, stdin),
                None => Err(Error::NotFound(format!("{program} (MockHost::on_process)"))),
            }
        })
    }

    pub struct ChildRes {
        id: u64,
        owner: Rc<RefCell<State>>,
    }

    impl Drop for ChildRes {
        fn drop(&mut self) {
            self.owner.borrow_mut().children.remove(&self.id);
        }
    }

    fn command_env(cmd: &crate::host::Command) -> Result<(), Error> {
        if cmd.env.len() > 64 {
            return Err(Error::Invalid("at most 64 environment variables".into()));
        }
        let mut names: Vec<&str> = Vec::new();
        for (key, value) in &cmd.env {
            if key.is_empty()
                || key.len() > 256
                || key.contains(['=', '\0'])
                || value.len() > 4096
                || value.contains('\0')
            {
                return Err(Error::Invalid(format!("invalid environment variable {key:?}")));
            }
            if names.iter().any(|name| if cfg!(windows) { name.eq_ignore_ascii_case(key) } else { *name == key }) {
                return Err(Error::Invalid(format!("environment variable {key:?} already exists")));
            }
            names.push(key);
        }
        Ok(())
    }

    /// Runs a [`Command`]: like `run_process`, with its environment in front of
    /// what the program printed (the mock machine has none of its own, so this
    /// is how a test sees the variables arrived).
    pub fn run_command(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
    ) -> Result<ProcessOutput, Error> {
        with(|s| {
            require_program(s, &cmd.program)?;
            command_env(cmd)?;
            s.runs.push(ProcessRun {
                program: cmd.program.clone(),
                args: cmd.args.clone(),
                env: cmd.env.clone(),
                cwd: cwd.map(|p| p.root.clone()),
            });
            let Some(handler) = s.processes.get(&cmd.program) else {
                return Err(Error::NotFound(format!("{} (MockHost::on_process)", cmd.program)));
            };
            let mut out = handler(&cmd.args, stdin)?;
            let env: String = cmd.env.iter().map(|(k, v)| format!("{k}={v}\n")).collect();
            out.stdout.insert_str(0, &env);
            Ok(out)
        })
    }

    pub fn run_captured(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
        options: Option<crate::host::ProcessOptions>,
    ) -> Result<ProcessOutput, Error> {
        let _ = options;
        run_command(cmd, cwd, stdin)
    }

    pub fn start_stream(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        options: Option<crate::host::ProcessOptions>,
    ) -> Result<ChildRes, Error> {
        let _ = options;
        start(cmd, cwd)
    }

    /// Starts a [`Command`] and returns its handle (at most 8, as the host allows).
    pub fn start(cmd: &crate::host::Command, cwd: Option<&ProjectRes>) -> Result<ChildRes, Error> {
        with(|s| {
            require_program(s, &cmd.program)?;
            command_env(cmd)?;
            if s.children.len() >= MAX_CHILDREN {
                return Err(Error::Invalid(format!(
                    "{}: too many processes (at most {MAX_CHILDREN} at a time)",
                    cmd.program
                )));
            }
            s.next_child += 1;
            let id = s.next_child;
            let child = ChildState {
                program: cmd.program.clone(),
                args: cmd.args.clone(),
                env: cmd.env.clone(),
                cwd: cwd.map(|p| p.root.clone()),
                stdin: String::new(),
                stdin_closed: false,
                stdout: format!("started: {}\n", cmd.program),
                stderr: String::new(),
                status: None,
            };
            s.children.insert(id, child);
            let owner = CURRENT.with(|c| c.borrow().as_ref().unwrap().clone());
            Ok(ChildRes { id, owner })
        })
    }

    fn child_at(s: &mut State, id: u64) -> Result<&mut ChildState, Error> {
        s.children.get_mut(&id).ok_or_else(|| Error::NotFound(format!("{id} (no such process handle)")))
    }

    /// Up to `max` bytes from the front of `buf`, cut at a character boundary.
    fn take(buf: &mut String, max: u32) -> String {
        let mut cut = (max.max(1) as usize).min(1 << 20).min(buf.len());
        while !buf.is_char_boundary(cut) {
            cut -= 1;
        }
        if cut == 0 && !buf.is_empty() {
            cut = buf.chars().next().unwrap().len_utf8();
        }
        buf.drain(..cut).collect()
    }

    pub fn child_poll(child: &ChildRes, max_bytes: u32) -> Result<crate::host::Chunk, Error> {
        let id = child.id;
        with(|s| {
            let c = child_at(s, id)?;
            Ok(crate::host::Chunk {
                stdout: take(&mut c.stdout, max_bytes),
                stderr: take(&mut c.stderr, max_bytes),
                status: c.status,
            })
        })
    }

    pub fn child_write(child: &ChildRes, text: &str) -> Result<(), Error> {
        let id = child.id;
        with(|s| {
            let c = child_at(s, id)?;
            if c.status.is_some() {
                return Err(Error::Invalid(format!("{id}: the process has ended")));
            }
            if c.stdin_closed {
                return Err(Error::Invalid(format!("{id}: the input is closed")));
            }
            c.stdin.push_str(text);
            c.stdout.push_str(&format!("echo: {text}"));
            Ok(())
        })
    }

    pub fn child_close_stdin(child: &ChildRes) -> Result<(), Error> {
        let id = child.id;
        with(|s| {
            child_at(s, id)?.stdin_closed = true;
            Ok(())
        })
    }

    pub fn child_kill(child: &ChildRes) -> Result<(), Error> {
        let id = child.id;
        with(|s| {
            let c = child_at(s, id)?;
            if c.status.is_none() {
                c.status = Some(-1);
            }
            Ok(())
        })
    }

    pub fn child_wait(child: &ChildRes, timeout_ms: u32) -> Result<crate::host::Chunk, Error> {
        let id = child.id;
        with(|s| {
            let c = child_at(s, id)?;
            if timeout_ms > 0 && c.status.is_none() {
                c.status = Some(0);
            }
            Ok(crate::host::Chunk {
                stdout: std::mem::take(&mut c.stdout),
                stderr: std::mem::take(&mut c.stderr),
                status: c.status,
            })
        })
    }

    pub fn call_budget() -> CallBudget {
        with(|s| s.call_budget.unwrap_or(CallBudget { answer_ms: None, interrupt_ms: 5000 }))
    }

    pub fn begin_task(title: &str, _cancellable: bool) -> TaskRes {
        with(|s| {
            s.tasks.push(MockTask { title: title.into(), ..MockTask::default() });
            MockTaskRes { index: s.tasks.len() - 1 }
        })
    }

    pub fn begin_detached_task(id: &str, title: &str) -> Result<TaskRes, Error> {
        with(|s| {
            let open = s.tasks.iter().filter(|t| !t.ended).filter_map(|t| t.detached_id.as_deref());
            if !(1..=128).contains(&id.len()) || open.clone().any(|key| key == id) || open.count() >= 4 {
                return Err(Error::Invalid("invalid or unavailable detached task id".into()));
            }
            s.tasks.push(MockTask { detached_id: Some(id.into()), title: title.into(), ..MockTask::default() });
            Ok(MockTaskRes { index: s.tasks.len() - 1 })
        })
    }

    pub fn task_report(t: &TaskRes, done: u32, total: Option<u32>, message: Option<&str>) {
        with(|s| s.tasks[t.index].reports.push((done, total, message.map(str::to_owned))))
    }

    pub fn task_cancelled(t: &TaskRes) -> bool {
        with(|s| s.tasks[t.index].cancelled)
    }
}

/// `*` within a segment, `**` across segments, `?` one character.
fn glob_match(glob: &str, path: &str) -> bool {
    fn go(p: &[u8], s: &[u8]) -> bool {
        match p {
            [] => s.is_empty(),
            [b'*', b'*', b'/', rest @ ..] => go(rest, s) || (!s.is_empty() && go(p, &s[1..])),
            [b'*', b'*', rest @ ..] => (0..=s.len()).any(|i| go(rest, &s[i..])),
            [b'*', rest @ ..] => (0..=s.len()).take_while(|&i| i == 0 || s[i - 1] != b'/').any(|i| go(rest, &s[i..])),
            [b'?', rest @ ..] => !s.is_empty() && s[0] != b'/' && go(rest, &s[1..]),
            [c, rest @ ..] => s.first() == Some(c) && go(rest, &s[1..]),
        }
    }
    go(glob.as_bytes(), path.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{self, WebSocket, WebSocketRequest};

    #[test]
    fn call_budget_is_a_fixed_snapshot_without_capabilities() {
        let mock = MockHost::install().with_capabilities(&[]);
        assert_eq!(host::call_budget(), CallBudget { answer_ms: None, interrupt_ms: 5000 });
        mock.set_call_budget(Some(0), 450);
        for _ in 0..2 {
            assert_eq!(host::call_budget(), CallBudget { answer_ms: Some(0), interrupt_ms: 450 });
        }
        mock.set_call_budget(None, 0);
        assert_eq!(host::call_budget(), CallBudget { answer_ms: None, interrupt_ms: 0 });
    }

    #[test]
    fn install_grants_every_capability_the_mock_checks_by_name() {
        let source = include_str!("mock.rs");
        let mut checked: Vec<&str> = source
            .split("require(s, \"")
            .skip(1)
            .chain(source.split("c == \"").skip(1))
            .filter_map(|rest| rest.split_once('"').map(|(name, _)| name))
            .filter(|name| !name.contains(':'))
            .collect();
        checked.sort_unstable();
        checked.dedup();
        assert!(checked.contains(&"project.write") && checked.contains(&"secrets"), "{checked:?}");
        for name in checked {
            assert!(ALL.contains(&name), "MockHost::install() does not grant {name:?}, which the mock requires");
        }
    }

    #[test]
    fn background_websocket_mock_records_transport_and_resource_lifecycle() {
        let mock = MockHost::install().with_capabilities(&["project.read", "secrets", "net:relay.example"]);
        mock.declare_secret("token");
        host::secret_set("token", "member-secret").unwrap();
        let project = mock.invocation().project().unwrap();
        let socket = WebSocket::connect(
            &project,
            &WebSocketRequest {
                url: "wss://relay.example/socket".into(),
                headers: vec![("authorization".into(), "Bearer {{secret:token}}".into())],
                subprotocol: "example.v1".into(),
            },
        )
        .unwrap();
        socket.send(b"outbound").unwrap();
        socket.send_text("outbound text").unwrap();
        mock.push_websocket_message(socket.id(), b"inbound").unwrap();
        assert_eq!(socket.drain(8).unwrap().messages, [b"inbound"]);

        let recorded = &mock.websockets()[0];
        assert_eq!(recorded.request.headers[0].1, "Bearer member-secret");
        assert_eq!(recorded.sent, [b"outbound"]);
        assert_eq!(recorded.sent_text, ["outbound text"]);

        mock.close_websocket(socket.id()).unwrap();
        assert!(socket.drain(8).unwrap().closed);
    }

    #[test]
    fn background_websocket_mock_limits_open_resources_per_plugin() {
        let mock = MockHost::install().with_capabilities(&["project.read", "net:relay.example"]);
        let project = mock.invocation().project().unwrap();
        let request = WebSocketRequest {
            url: "wss://relay.example/socket".into(),
            headers: vec![("authorization".into(), "Bearer test".into())],
            subprotocol: "example.v1".into(),
        };
        let sockets: Vec<_> = (0..8).map(|_| WebSocket::connect(&project, &request).unwrap()).collect();
        assert!(
            matches!(WebSocket::connect(&project, &request), Err(Error::Invalid(message)) if message.contains("at most 8"))
        );
        drop(sockets);
        assert!(WebSocket::connect(&project, &request).is_ok());
    }

    #[test]
    fn path_subscriptions_replace_pause_and_restore() {
        let mock = MockHost::install();
        host::subscribe_paths("file-opened", &["config/*.yaml"]).unwrap();
        assert_eq!(mock.path_subscriptions()["file-opened"], ["config/*.yaml"]);
        host::subscribe_paths("file-opened", &[]).unwrap();
        assert!(mock.path_subscriptions()["file-opened"].is_empty());
        assert!(host::subscribe_paths("file-opened", &["../secret"]).is_err());
        host::subscribe(EventKind::FileOpened).unwrap();
        assert!(mock.path_subscriptions().is_empty());
        host::subscribe_paths("file-saved", &["**/*.rs"]).unwrap();
        host::unsubscribe(EventKind::FileSaved);
        assert!(mock.path_subscriptions().is_empty());
        let _denied = MockHost::install().with_capabilities(&[]);
        assert!(matches!(host::subscribe_paths("file-opened", &[]), Err(Error::Denied(_))));
    }

    #[test]
    fn project_lookup_uses_deepest_root_without_granting_read_access() {
        let mock = MockHost::install();
        mock.add_project("/project/nested");
        assert_eq!(host::project_of("/project/nested/new.txt").unwrap().root().unwrap(), "/project/nested");
        assert!(host::project_of("/project-other/file").is_none());
        assert!(host::project_of("relative/file").is_none());
        mock.add_project("C:/workspace");
        assert_eq!(host::project_of(r"C:\workspace\file.txt").unwrap().root().unwrap(), "C:/workspace");
        mock.add_project("//server/share");
        assert_eq!(host::project_of(r"\\server\share\file.txt").unwrap().root().unwrap(), "//server/share");
        let _denied = MockHost::install().with_capabilities(&[]);
        assert!(matches!(host::project_of("/project/file").unwrap().root(), Err(Error::Denied(_))));
    }

    #[test]
    fn invocations_carry_selected_paths() {
        let host = MockHost::install();
        assert!(host.invocation().selected_paths().is_empty());
        host.select_paths(&["/p/a", "/p/b"]);
        assert_eq!(host.invocation().selected_paths(), ["/p/a", "/p/b"]);
    }

    #[test]
    fn records_and_enforces() {
        let mock = MockHost::install();
        mock.add_file("src/a.txt", "hello");
        mock.add_file_bytes("src/a.bin", &[0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
        let ctx = mock.invocation();
        let project = ctx.project().unwrap();
        assert_eq!(project.read_file("/project/src/a.txt").unwrap(), "hello");
        assert_eq!(project.read_file("src/a.txt").unwrap(), "hello");
        assert!(matches!(project.read_file("../etc/passwd"), Err(Error::Invalid(_))));
        // The exact bytes, root-relative or absolute; escape and missing behave like read_file.
        assert_eq!(project.read_bytes("src/a.bin").unwrap(), [0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
        assert_eq!(project.read_bytes("/project/src/a.bin").unwrap(), [0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
        assert_eq!(project.read_bytes("src/a.txt").unwrap(), b"hello");
        assert!(matches!(project.read_bytes("../etc/passwd"), Err(Error::Invalid(_))));
        assert!(matches!(project.read_bytes("src/missing.bin"), Err(Error::NotFound(_))));
        host::notify(NotificationLevel::Info, "t", "b");
        assert_eq!(mock.notifications()[0].title, "t");
        host::storage::set("k", "v").unwrap();
        assert_eq!(host::storage::get("k").unwrap().as_deref(), Some("v"));
        assert_eq!(host::storage::keys("").unwrap(), ["k"]);
        host::set_status_item("s", &StatusItem { text: "x".into(), tooltip: None, command: None });
        assert_eq!(mock.status_items()["s"].text, "x");
        let menu = [
            StatusMenuEntry::Header("App".into()),
            StatusMenuEntry::action("Open website", "open").with_description("https://app.test").with_argument("web"),
            StatusMenuEntry::Separator,
        ];
        host::set_status_item_menu("s", &StatusItem { text: "y".into(), tooltip: None, command: None }, &menu).unwrap();
        assert_eq!((mock.status_items()["s"].text.as_str(), mock.status_menu("s")), ("y", menu.to_vec()));
        host::set_status_item("s", &StatusItem { text: "z".into(), tooltip: None, command: None });
        assert!(mock.status_menu("s").is_empty(), "a plain update drops the menu");
        host::set_context("a", 1.0).unwrap();
        host::set_context("b", "x").unwrap();
        assert_eq!(mock.context_keys()["a"], ContextValue::Number(1.0));
        assert_eq!(mock.context_keys()["b"], ContextValue::Text("x".into()));
        host::remove_context("a");
        host::remove_context("b");
        assert!(mock.context_keys().is_empty());
        mock.set_vcs_remotes(&[("origin", "git@github.com:o/r.git")]);
        assert_eq!(project.vcs_remotes().unwrap(), [("origin".into(), "git@github.com:o/r.git".into())]);
        host::copy_to_clipboard("copied").unwrap();
        assert_eq!(mock.clipboard().as_deref(), Some("copied"));
        host::open_url("https://example.com/a").unwrap();
        assert_eq!(mock.opened_urls(), ["https://example.com/a"]);
        assert!(matches!(host::open_url("file:///etc/passwd"), Err(Error::Invalid(_))));
        let items = [PickItem::new("a", "A"), PickItem::new("b", "B").description("second")];
        assert_eq!(host::pick("Pick", &items).unwrap(), None);
        mock.answer_next_prompt(Some(&["b"]));
        assert_eq!(host::pick("Pick", &items).unwrap().as_deref(), Some("b"));
        mock.answer_next_prompt(Some(&["a", "b"]));
        assert_eq!(host::pick_many("Pick", &items).unwrap(), Some(vec!["a".to_owned(), "b".to_owned()]));
        mock.queue_pick_query("other", None);
        mock.answer_next_prompt(Some(&["a", "other"]));
        let picked = host::pick_search("Find", &items, true, |text, cursor| {
            assert!(cursor.is_none());
            Ok(crate::PickPage { items: vec![PickItem::new(text, text)], next: None })
        })
        .unwrap();
        assert_eq!(picked.unwrap(), ["a", "other"]);
        mock.answer_next_prompt(Some(&["zzz"]));
        assert!(matches!(host::pick_many("Pick", &items), Err(Error::Invalid(_))));
        mock.answer_next_prompt(Some(&["x.txt"]));
        assert_eq!(host::input("Name", Some("a.txt")).unwrap().as_deref(), Some("x.txt"));
        mock.answer_next_prompt(Some(&["a\nb"]));
        assert_eq!(host::input_multiline("Notes", None).unwrap().as_deref(), Some("a\nb"));
        mock.answer_next_prompt(None);
        assert_eq!(host::input_multiline("Notes", None).unwrap(), None);
        mock.answer_next_prompt(Some(&["ArrowUp"]));
        assert_eq!(host::read_key().unwrap().as_deref(), Some("ArrowUp"));
        mock.answer_next_prompt(None);
        assert_eq!(host::read_key().unwrap(), None);
        mock.answer_next_prompt(Some(&[]));
        assert!(host::confirm("Sure?", "Really").unwrap());
        mock.answer_next_prompt(None);
        assert!(!host::confirm("Sure?", "Really").unwrap());
        host::reveal_view("panel").unwrap();
        assert_eq!(mock.revealed_views(), ["panel"]);
        assert_eq!(host::locale(), "en");
        mock.set_locale("zh-CN");
        assert_eq!(host::locale(), "zh-CN");
        assert_eq!(host::appearance(), Appearance::Light);
        mock.set_appearance(Appearance::Dark);
        assert_eq!(host::appearance(), Appearance::Dark);
        {
            let task = host::begin_task("Work", true);
            task.report(1, Some(2), None);
            mock.cancel_tasks();
            assert!(task.is_cancelled());
        }
        assert!(mock.tasks()[0].ended);
    }

    #[test]
    fn project_read_files_matches_read_file_in_order() {
        let mock = MockHost::install();
        mock.add_file("src/a.txt", "alpha");
        mock.add_file("src/b.txt", "beta\n");
        mock.open_editor("/project/src/b.txt", "text", "unsaved beta", &[]);
        let project = mock.invocation().project().unwrap();
        let paths = ["src/a.txt", "/project/src/a.txt", "src/b.txt", "src/missing.txt", "../outside.txt", "src"];
        assert_eq!(
            project.read_files(&paths).unwrap(),
            vec![Some("alpha".to_owned()), Some("alpha".to_owned()), Some("unsaved beta".to_owned()), None, None, None,]
        );
        let single: Vec<Option<String>> = paths.iter().map(|path| project.read_file(path).ok()).collect();
        assert_eq!(project.read_files(&paths).unwrap(), single);
        assert_eq!(project.read_files(&[]).unwrap(), Vec::<Option<String>>::new());

        let many = vec!["src/a.txt"; 513];
        let err = project.read_files(&many).unwrap_err();
        assert!(matches!(&err, Error::Invalid(message) if message.contains("split")), "{err:?}");

        let big = MockHost::install();
        big.add_file("a.txt", &"a".repeat(9 << 20));
        big.add_file("b.txt", &"b".repeat(9 << 20));
        let project = big.invocation().project().unwrap();
        let err = project.read_files(&["a.txt", "b.txt"]).unwrap_err();
        assert!(matches!(&err, Error::Invalid(message) if message.contains("split")), "{err:?}");

        let denied = MockHost::install().with_capabilities(&[]);
        let project = denied.invocation().project().unwrap();
        assert!(matches!(project.read_files(&["src/a.txt"]), Err(Error::Denied(_))));
    }

    #[test]
    fn detached_tasks_hold_their_ids_until_dropped() {
        let mock = MockHost::install().with_capabilities(&[]);
        let task = host::begin_detached_task("build", "Build").unwrap();
        task.report(1, Some(2), None);
        mock.cancel_tasks();
        assert!(task.is_cancelled());
        assert_eq!(mock.tasks()[0].reports, [(1, Some(2), None)]);
        assert!(matches!(host::begin_detached_task("build", "Again"), Err(Error::Invalid(_))));
        drop(task);
        assert!(mock.tasks()[0].ended);
        assert!(host::begin_detached_task("build", "Again").is_ok());
    }

    #[test]
    fn exists_and_stat_report_missing_as_not_found() {
        let mock = MockHost::install();
        mock.add_file("src/a.txt", "hello");
        mock.add_dir("src");
        mock.add_dir(".hidden");
        let project = mock.invocation().project().unwrap();
        assert!(project.exists("src/a.txt").unwrap());
        assert!(project.exists("src").unwrap());
        assert!(project.exists(".hidden").unwrap());
        assert!(project.exists("/project/src/a.txt").unwrap());
        assert!(!project.exists("missing.txt").unwrap());
        assert!(!project.exists("missing/dir").unwrap());
        assert!(matches!(project.exists("../outside"), Err(Error::Invalid(_))));
        assert!(matches!(project.read_file("missing.txt"), Err(Error::NotFound(_))));

        let file = project.stat("src/a.txt").unwrap();
        assert_eq!((file.kind, file.size), (FileKind::File, 5));
        let dir = project.stat("src").unwrap();
        assert_eq!(dir.kind, FileKind::Directory);
        assert!(matches!(project.stat("missing.txt"), Err(Error::NotFound(_))));
        assert!(matches!(project.stat("../outside"), Err(Error::Invalid(_))));

        let read_only = MockHost::install().with_capabilities(&[]);
        let project = read_only.invocation().project().unwrap();
        assert!(matches!(project.exists("x"), Err(Error::Denied(_))));
        assert!(matches!(project.stat("x"), Err(Error::Denied(_))));
    }

    #[test]
    fn indexed_symbols_are_bounded_scoped_and_capability_checked() {
        let mock = MockHost::install();
        let symbol = SymbolInfo {
            name: "OrderController".into(),
            kind: "class".into(),
            container: Some("App".into()),
            location: Location {
                path: "/project/Order.php".into(),
                range: Range::new(Position::new(0, 2), Position::new(0, 17)),
            },
        };
        let mut symbols = vec![symbol.clone(); 1001];
        let mut outside = symbol.clone();
        outside.location.path = "/project-other/Order.php".into();
        symbols.insert(0, outside);
        mock.set_symbols("/project", symbols);
        mock.add_project("/other");
        let project = mock.invocation().project().unwrap();
        assert_eq!(project.symbols("order", u32::MAX).unwrap().len(), 1000);
        assert_eq!(project.symbols("order", 1).unwrap(), [symbol]);
        assert!(project.symbols("", 1).unwrap().is_empty());
        assert!(project.symbols("order", 0).unwrap().is_empty());
        assert!(matches!(project.symbols(&"é".repeat(129), 1), Err(Error::Invalid(_))));
        assert!(host::projects().unwrap()[1].symbols("order", 1).unwrap().is_empty());
        mock.set_symbols("/project", Vec::new());
        assert!(project.symbols("order", 1).unwrap().is_empty());
        mock.set_project_root(None);
        assert!(matches!(project.symbols("order", 1), Err(Error::NotFound(_))));
        let _mock = mock.with_capabilities(&[]);
        assert_eq!(project.symbols("order", 1), Err(Error::Denied("project.read".into())));
    }

    #[test]
    fn versioned_edits() {
        let mock = MockHost::install();
        mock.open_editor("/project/a.txt", "text", "one two", &[(0, 0, 0, 3), (0, 4, 0, 7)]);
        let editor = mock.invocation().editor().unwrap();
        let v = editor.transform_selections(|s| s.to_uppercase()).unwrap();
        assert_eq!((mock.editor_text().as_str(), v), ("ONE TWO", 2));
        assert_eq!(editor.apply_edits(1, &[]), Err(Error::Stale));
        mock.type_in_editor("!");
        assert_eq!(mock.editor_version(), 3);
    }

    #[test]
    fn notification_buttons_are_recorded_and_bounded() {
        let mock = MockHost::install();
        let action = NotificationAction::new("Open", "open").argument("first\nsecond");
        host::notify_with_actions(NotificationLevel::Info, "Done", "", std::slice::from_ref(&action)).unwrap();
        assert_eq!(mock.notifications_with_actions()[0].actions, vec![action.clone()]);
        let too_many: [_; 4] = std::array::from_fn(|_| action.clone());
        assert!(host::notify_with_actions(NotificationLevel::Info, "Done", "", &too_many).is_err());
        assert_eq!(mock.notifications().len(), 1);
    }

    #[test]
    fn project_notifications_need_an_open_project() {
        let mock = MockHost::install();
        mock.add_project("/other");
        let action = NotificationAction::new("Disable", "disable").argument("/other");
        let other = host::project_of("/other/a.txt").unwrap();
        other.notify(NotificationLevel::Info, "Update", "", std::slice::from_ref(&action)).unwrap();
        let sent = mock.project_notifications();
        assert_eq!((sent[0].0.as_str(), &sent[0].1.actions), ("/other", &vec![action.clone()]));
        assert!(mock.notifications().is_empty() && mock.notifications_with_actions().is_empty());
        let too_many: [_; 4] = std::array::from_fn(|_| action.clone());
        assert!(matches!(other.notify(NotificationLevel::Info, "Update", "", &too_many), Err(Error::Invalid(_))));
        let project = host::project_of("/project/a.txt").unwrap();
        mock.set_project_root(None);
        assert!(matches!(project.notify(NotificationLevel::Info, "Update", "", &[]), Err(Error::NotFound(_))));
        assert_eq!(mock.project_notifications().len(), 1);
    }

    #[test]
    fn watched_paths_need_a_grant_an_existing_path_and_stay_outside_the_project() {
        let mock = MockHost::install().with_capabilities(&["events", "fs.read:/opt/tool"]);
        mock.add_external_file("/opt/tool/Taskfile.yml", "version: 3");
        mock.add_external_file("/opt/tool/inc/common.yml", "");
        mock.add_external_file("/opt/other/secret", "no");
        host::watch_paths(&["/opt/tool/Taskfile.yml", "/opt/tool/inc"]).unwrap();
        assert_eq!(mock.watched_paths(), ["/opt/tool/Taskfile.yml", "/opt/tool/inc"]);
        assert!(mock.subscriptions().contains(&EventKind::WatchedFilesChanged));
        assert!(matches!(host::watch_paths(&["/opt/other/secret"]), Err(Error::Denied(_))));
        assert!(matches!(host::watch_paths(&["/opt/tool/missing.yml"]), Err(Error::Invalid(_))));
        assert_eq!(mock.watched_paths().len(), 2, "a refused call changes nothing");
        host::watch_paths(&[]).unwrap();
        assert!(mock.watched_paths().is_empty());
        let inside = MockHost::install().with_capabilities(&["events", "fs.read:/project"]);
        inside.add_external_file("/project/Taskfile.yml", "");
        assert!(matches!(host::watch_paths(&["/project/Taskfile.yml"]), Err(Error::Invalid(_))));
        assert_eq!(
            Event::from_other(
                "watched-files-changed".into(),
                r#"{"project":"/p","created":[],"modified":["/opt/tool/Taskfile.yml"],"removed":[]}"#.into()
            ),
            Event::WatchedFilesChanged(crate::FilesChanged {
                project: Some("/p".into()),
                generation: None,
                created: vec![],
                modified: vec!["/opt/tool/Taskfile.yml".into()],
                removed: vec![],
            })
        );
    }

    #[test]
    fn files_outside_the_project_need_an_fs_read_grant() {
        let mock = MockHost::install().with_capabilities(&["fs.read:/opt/tool"]);
        mock.add_external_file("/opt/tool/conf/app.yaml", "port: 8080");
        mock.add_external_file("/opt/tool/README", "hi");
        mock.add_external_file("/opt/other/secret", "no");
        assert_eq!(host::fs::read_file("/opt/tool/conf/app.yaml").unwrap(), "port: 8080");
        assert_eq!(host::fs::read_bytes("/opt/tool/README").unwrap(), b"hi");
        assert_eq!(host::fs::stat("/opt/tool/conf").unwrap().kind, FileKind::Directory);
        let names: Vec<_> = host::fs::read_dir("/opt/tool").unwrap().into_iter().map(|e| (e.name, e.kind)).collect();
        assert_eq!(names, [("README".into(), FileKind::File), ("conf".into(), FileKind::Directory)]);
        assert!(matches!(host::fs::read_file("/opt/other/secret"), Err(Error::Denied(_))));
        assert!(matches!(host::fs::read_file("relative"), Err(Error::Invalid(_))));
    }

    #[test]
    fn missing_capabilities_are_denied() {
        let mock = MockHost::install().with_capabilities(&["project.read"]);
        mock.open_editor("/project/a.txt", "text", "x", &[]);
        let editor = mock.invocation().editor().unwrap();
        assert_eq!(editor.apply_edits(1, &[]), Err(Error::Denied("editor.write".into())));
        assert_eq!(host::storage::get("k"), Err(Error::Denied("storage".into())));
        assert_eq!(host::subscribe(EventKind::ActionPerformed), Err(Error::Denied("events.input".into())));
        assert_eq!(host::read_key(), Err(Error::Denied("events.input".into())));
        assert_eq!(mock.invocation().project().unwrap().vcs_remotes(), Err(Error::Denied("vcs.read".into())));
        assert_eq!(host::copy_to_clipboard("x"), Err(Error::Denied("clipboard".into())));
    }

    #[test]
    fn only_a_missing_pin_can_be_approved() {
        let mock = MockHost::install().with_capabilities(&[]);
        let cmd = host::Command::new("lint");
        assert_eq!(host::program_state("lint", None), Ok(ProgramState::NotGranted));
        assert!(matches!(host::approve_program("lint"), Err(Error::Denied(_))));
        mock.set_program_state("lint", ProgramState::NotApproved);
        assert!(matches!(host::approve_program("lint"), Err(Error::NotFound(_))));
        mock.on_process("lint", |_, _| Ok(ProcessOutput::default()));
        assert_eq!(host::program_state("lint", None), Ok(ProgramState::NotApproved));
        assert!(matches!(host::start(&cmd, None), Err(Error::Failed(_))));
        mock.answer_next_prompt(None);
        assert_eq!(host::approve_program("lint"), Err(Error::Cancelled));
        mock.answer_next_prompt(Some(&[]));
        assert_eq!(host::approve_program("lint"), Ok(ProgramState::Ready));
        assert_eq!(host::program_state("lint", None), Ok(ProgramState::Ready));
        host::start(&cmd, None).unwrap();
        mock.set_program_state("lint", ProgramState::Changed);
        assert_eq!(host::program_state("lint", None), Ok(ProgramState::Changed));
        assert!(matches!(host::approve_program("lint"), Err(Error::Invalid(_))));
        assert!(matches!(host::run_command(&cmd, None, None), Err(Error::Denied(_))));
    }

    #[test]
    fn child_resources_return_slots_and_zero_timeout_only_checks() {
        let _mock = MockHost::install().with_capabilities(&["process:git"]);
        let command = host::Command::new("git").env("NEW_KEY", "new");
        for _ in 0..10 {
            let child = host::start(&command, None).unwrap();
            assert_eq!(child.wait(0).unwrap().status, None);
            child.write("中").unwrap();
            assert_eq!(child.poll(0).unwrap().stdout, "e");
            child.kill().unwrap();
            assert_eq!(child.poll(100).unwrap().status, Some(-1));
        }
        let children: Vec<_> = (0..8).map(|_| host::start(&command, None).unwrap()).collect();
        assert!(matches!(host::start(&command, None), Err(Error::Invalid(_))));
        drop(children);
        assert!(host::start(&command, None).is_ok());
        assert!(matches!(host::start(&command.clone().env("NEW_KEY", "override"), None), Err(Error::Invalid(_))));
    }

    #[test]
    fn network_secrets_processes_and_files() {
        let mock = MockHost::install();
        mock.add_file("src/a/UserMapper.xml", "<mapper/>");
        mock.add_file("src/B.java", "class B {}");
        let project = mock.invocation().project().unwrap();
        assert_eq!(project.find_files("**/*Mapper.xml", 10).unwrap(), ["/project/src/a/UserMapper.xml"]);
        assert!(
            matches!(host::fetch(&HttpRequest::get("https://api.x.io/v1")), Err(Error::Denied(c)) if c == "net:api.x.io")
        );

        let mock = MockHost::install().with_capabilities(&["net:api.x.io", "secrets", "project.read", "process:java"]);
        mock.set_secret("key", "s3cr3t");
        mock.on_fetch(|r| Ok(HttpResponse { status: 200, headers: vec![], body: r.headers[0].1.clone().into_bytes() }));
        let r = host::fetch(&HttpRequest::get("https://api.x.io/v1").header("Authorization", "Bearer {{secret:key}}"))
            .unwrap();
        assert_eq!(r.text(), "Bearer {{secret:key}}");
        assert!(host::secret_is_set("key"));

        // Request body secret substitution (form-urlencoded percent-encoding + raw JSON + binary pass-through).
        mock.set_secret("refresh", "xoxe-1+a/b=c&d");
        mock.on_fetch(|r| Ok(HttpResponse { status: 200, headers: vec![], body: r.body.clone().unwrap_or_default() }));
        let form = host::fetch(&HttpRequest {
            method: "POST".into(),
            url: "https://api.x.io/oauth/token".into(),
            headers: vec![("Content-Type".into(), "application/x-www-form-urlencoded".into())],
            body: Some(b"grant_type=refresh_token&refresh_token={{secret:refresh}}".to_vec()),
            timeout_ms: None,
        })
        .unwrap();
        assert_eq!(form.text(), "grant_type=refresh_token&refresh_token={{secret:refresh}}");
        assert_eq!(
            mock.requests().last().unwrap().body.as_deref(),
            Some(b"grant_type=refresh_token&refresh_token=xoxe-1%2Ba%2Fb%3Dc%26d".as_slice())
        );
        mock.set_secret("reflected", "form *~");
        mock.on_fetch(|_| Ok(HttpResponse { status: 200, headers: vec![], body: b"form+*%7E".to_vec() }));
        let reflected =
            host::fetch(&HttpRequest::post("https://api.x.io/oauth/token", b"{{secret:reflected}}".as_slice()))
                .unwrap();
        assert_eq!(reflected.text(), "{{secret:reflected}}");
        mock.set_secret("unicode", "é😀");
        mock.on_fetch(|_| {
            Ok(HttpResponse { status: 200, headers: vec![], body: br#"["\u00e9\ud83d\ude00"]"#.to_vec() })
        });
        let reflected =
            host::fetch(&HttpRequest::post("https://api.x.io/oauth/token", b"{{secret:unicode}}".as_slice())).unwrap();
        assert_eq!(reflected.text(), r#"["{{secret:unicode}}"]"#);
        mock.on_fetch(|r| Ok(HttpResponse { status: 200, headers: vec![], body: r.body.clone().unwrap_or_default() }));
        let json = host::fetch(&HttpRequest {
            method: "POST".into(),
            url: "https://api.x.io/json".into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Some(br#"{"key":"{{secret:key}}"}"#.to_vec()),
            timeout_ms: None,
        })
        .unwrap();
        assert_eq!(json.text(), r#"{"key":"{{secret:key}}"}"#);
        let bin = vec![0x89, b'P', b'N', b'G', 0xff, 0x00];
        let raw = host::fetch(&HttpRequest {
            method: "POST".into(),
            url: "https://api.x.io/upload".into(),
            headers: vec![],
            body: Some(bin.clone()),
            timeout_ms: None,
        })
        .unwrap();
        assert_eq!(raw.body, bin);

        let no_secrets = MockHost::install().with_capabilities(&["net:api.x.io"]);
        no_secrets.set_secret("refresh", "tok");
        assert_eq!(
            host::fetch(&HttpRequest {
                method: "POST".into(),
                url: "https://api.x.io/oauth/token".into(),
                headers: vec![("Content-Type".into(), "application/x-www-form-urlencoded".into())],
                body: Some(b"refresh_token={{secret:refresh}}".to_vec()),
                timeout_ms: None,
            }),
            Err(Error::Denied("secrets".into()))
        );
        // Binary bodies are never treated as secret templates, even if a marker is present.
        no_secrets
            .on_fetch(|request| Ok(HttpResponse { status: 200, headers: vec![], body: request.body.clone().unwrap() }));
        let binary_template = b"\xFF{{secret:refresh}}".to_vec();
        let response = host::fetch(&HttpRequest {
            method: "POST".into(),
            url: "https://api.x.io/oauth/token".into(),
            headers: vec![],
            body: Some(binary_template.clone()),
            timeout_ms: None,
        })
        .unwrap();
        assert_eq!(response.body, binary_template);
        // Expanded body exceeding 8 MiB is rejected in MockHost just like production.
        let mock = MockHost::install().with_capabilities(&["net:api.x.io", "secrets", "project.read", "process:java"]);
        mock.set_secret("big", &"a".repeat(4096));
        assert!(matches!(
            host::fetch(&HttpRequest {
                method: "POST".into(),
                url: "https://api.x.io/big".into(),
                headers: vec![],
                body: Some("{{secret:big}}".repeat((8 << 20) / 4096 + 2).into_bytes()),
                timeout_ms: None,
            }),
            Err(Error::Invalid(_))
        ));
        mock.on_process("java", |args, _| {
            Ok(ProcessOutput { status: Some(0), stdout: args.join(" "), stderr: String::new() })
        });
        let out = mock.invocation().project().unwrap().run_process("java", &["-version".into()], None).unwrap();
        assert_eq!(out.stdout, "-version");
        assert_eq!(mock.process_runs()[0].cwd.as_deref(), Some("/project"));
        host::publish_diagnostics("/project/a.java", &[Diagnostic::new(Range::default(), Severity::Warning, "m")])
            .unwrap();
        assert_eq!(mock.diagnostics()["/project/a.java"].len(), 1);
    }

    #[test]
    fn streamed_responses_read_in_pieces_and_as_events() {
        let mock = MockHost::install().with_capabilities(&["net:api.x.io"]);
        assert!(matches!(host::fetch_stream(&HttpRequest::get("https://other.io")), Err(Error::Denied(_))));
        mock.on_fetch(|_| {
            Ok(HttpResponse {
                status: 200,
                headers: vec![("content-type".into(), "text/event-stream".into())],
                body: b"data: one\n\nevent: end\ndata: two\n\n".to_vec(),
            })
        });
        let stream = host::fetch_stream(&HttpRequest::get("https://api.x.io/v1")).unwrap();
        assert_eq!((stream.status(), stream.headers()[0].1.as_str()), (200, "text/event-stream"));
        assert_eq!(stream.read(4, 0).unwrap(), host::BodyChunk { bytes: b"data".to_vec(), done: false });
        stream.close();
        assert!(matches!(stream.read(4, 0), Err(Error::NotFound(_))));

        let mut events = host::fetch_stream(&HttpRequest::get("https://api.x.io/v1")).unwrap().events();
        assert_eq!(events.next(0).unwrap().unwrap().data, "one");
        let last = events.next(0).unwrap().unwrap();
        assert_eq!((last.event.as_str(), last.data.as_str()), ("end", "two"));
        assert_eq!(events.next(0).unwrap(), None);
        assert!(events.is_done());
        drop(events);

        let open: Vec<_> = (0..8).map(|_| host::fetch_stream(&HttpRequest::get("https://api.x.io")).unwrap()).collect();
        assert!(matches!(host::fetch_stream(&HttpRequest::get("https://api.x.io")), Err(Error::Invalid(_))));
        drop(open);
        assert!(host::fetch_stream(&HttpRequest::get("https://api.x.io")).is_ok());
    }

    #[test]
    fn private_directory_needs_no_filesystem_grants() {
        let _mock = MockHost::install().with_capabilities(&[]);
        let dir = host::fs::plugin_dir().unwrap();
        assert_eq!(host::fs::stat(&dir).unwrap().kind, FileKind::Directory);
        assert!(host::fs::read_dir(&dir).unwrap().is_empty());
        let file = format!("{dir}/fake.txt");
        host::fs::write_file(&file, "fake text").unwrap();
        assert_eq!(host::fs::read_file(&file).unwrap(), "fake text");
        host::fs::write_bytes(&file, b"fake bytes").unwrap();
        assert_eq!(host::fs::read_bytes(&file).unwrap(), b"fake bytes");
        assert_eq!(host::fs::read_dir(&dir).unwrap()[0].name, "fake.txt");
        for path in [format!("{dir}-other/file"), format!("{dir}/../other/file")] {
            assert!(matches!(host::fs::read_file(&path), Err(Error::Denied(_))));
            assert!(matches!(host::fs::write_file(&path, "x"), Err(Error::Denied(_))));
        }
    }

    #[test]
    fn private_directory_boundary_and_traversal_ignore_explicit_grants() {
        let dir = host::fs::plugin_dir().unwrap();
        let adjacent = format!("{dir}-other");
        let traversal = format!("{dir}/../other");
        let mock = MockHost::install().with_capabilities(&[
            &format!("fs.read:{adjacent}"),
            &format!("fs.write:{adjacent}"),
            &format!("fs.read:{dir}"),
            &format!("fs.write:{dir}"),
        ]);
        let file = format!("{adjacent}/fake.txt");
        mock.add_external_file(&file, "adjacent");
        assert_eq!(host::fs::read_file(&file).unwrap(), "adjacent");
        host::fs::write_file(&file, "updated").unwrap();
        assert!(host::fs::stat(&file).is_ok());
        assert!(host::fs::read_dir(&adjacent).is_ok());
        assert_eq!(host::open_location(&file, 0, 0), Err(Error::Denied("project.read".into())));
        for path in [dir.clone(), format!("{dir}/fake.txt")] {
            host::open_location(&path, 0, 0).unwrap();
        }
        let file = format!("{traversal}/fake.txt");
        mock.add_external_file(&file, "escaped");
        assert!(host::fs::read_file(&file).is_err());
        assert!(host::fs::read_bytes(&file).is_err());
        assert!(host::fs::write_file(&file, "x").is_err());
        assert!(host::fs::write_bytes(&file, b"x").is_err());
        assert!(host::fs::stat(&file).is_err());
        assert!(host::fs::read_dir(&traversal).is_err());
        assert!(host::open_location(&file, 0, 0).is_err());
        assert_eq!(mock.opened_locations().len(), 2);
    }

    #[test]
    fn log_tabs_need_the_program_grant() {
        let log = crate::details::ProcessLog::new("kubectl", &["logs", "-f", "api"]).toggle(
            "previous",
            "Previous",
            &["--previous"],
        );
        let _mock = MockHost::install();
        assert_eq!(host::open_log_tab("api", "api logs", &log), Err(Error::Denied("process:kubectl".into())));

        let mock = MockHost::install().with_capabilities(&["process:kubectl"]);
        host::open_log_tab("api", "api logs", &log).unwrap();
        // Reopening a key replaces that tab.
        host::open_log_tab("api", "api logs again", &log).unwrap();
        assert_eq!(mock.log_tabs().len(), 1);
        assert_eq!((mock.log_tabs()[0].title.as_str(), &mock.log_tabs()[0].log), ("api logs again", &log));
        assert!(matches!(host::open_log_tab("", "api logs", &log), Err(Error::Invalid(_))));
    }

    #[test]
    fn a_file_diff_may_miss_one_side() {
        let mock = MockHost::install();
        let added = crate::FileDiff { right: Some("new\n".into()), ..Default::default() };
        host::open_file_diff(&added, Some("src/new.rs")).unwrap();
        host::open_diff(&crate::ContentDiff { left: "a".into(), right: "b".into(), ..Default::default() }, None)
            .unwrap();
        assert!(matches!(host::open_file_diff(&crate::FileDiff::default(), None), Err(Error::Invalid(_))));
        let diffs = mock.opened_diffs();
        assert_eq!(diffs[0], (added, Some("src/new.rs".into())));
        assert_eq!((diffs[1].0.left.as_deref(), diffs[1].0.right.as_deref()), (Some("a"), Some("b")));
        assert_eq!(diffs.len(), 2);
    }

    #[test]
    fn a_file_diff_can_open_at_a_line() {
        let mock = MockHost::install();
        let diff = crate::FileDiff { left: Some("a\n".into()), right: Some("b\n".into()), ..Default::default() };
        host::open_file_diff_at(&diff, Some("src/lib.rs"), 41, crate::ReviewSide::Right).unwrap();
        assert_eq!(mock.opened_diffs(), vec![(diff, Some("src/lib.rs".into()))]);
        assert_eq!(mock.opened_diff_positions(), vec![(0, 41, crate::ReviewSide::Right)]);
        assert!(matches!(
            host::open_file_diff_at(&crate::FileDiff::default(), None, 0, crate::ReviewSide::Left),
            Err(Error::Invalid(_))
        ));
    }

    #[test]
    fn fs_read_range_slices_disk_bytes_with_the_read_grant() {
        use host::fs::{ByteRange, read_range};

        let mock = MockHost::install().with_capabilities(&["fs.read:/logs"]);
        let path = "/logs/build.log";
        mock.add_external_file(path, "abcd");
        assert_eq!(read_range(path, 1, 2).unwrap(), ByteRange { offset: 1, data: b"bc".to_vec(), size: 4 });
        assert_eq!(read_range(path, u64::MAX, 2).unwrap(), ByteRange { offset: 4, data: Vec::new(), size: 4 });
        assert!(matches!(read_range("/logs", 0, 0), Err(Error::Invalid(_))));
        assert!(matches!(read_range("/logs/missing", 0, 1), Err(Error::NotFound(_))));
        assert_eq!(read_range("/other/log", 0, 1), Err(Error::Denied("fs.read:/other/log".into())));
    }

    #[test]
    fn fs_write_needs_a_grant_of_its_own() {
        // `fs.read` does not let a plugin write.
        let mock = MockHost::install().with_capabilities(&["fs.read:/opt/seeyon"]);
        mock.add_external_file("/opt/seeyon/app.properties", "name=YonBIP\n");
        assert_eq!(
            host::fs::write_file("/opt/seeyon/app.properties", "name=YonBIP2\n"),
            Err(Error::Denied("fs.write:/opt/seeyon/app.properties".into()))
        );
        assert_eq!(host::fs::read_file("/opt/seeyon/app.properties").unwrap(), "name=YonBIP\n");

        // Nor does `fs.write` imply reading.
        let mock = MockHost::install().with_capabilities(&["fs.write:/opt/seeyon"]);
        mock.add_external_file("/opt/seeyon/app.properties", "name=YonBIP\n");
        host::fs::write_file("/opt/seeyon/app.properties", "name=YonBIP2\n").unwrap();
        assert_eq!(
            host::fs::read_file("/opt/seeyon/app.properties"),
            Err(Error::Denied("fs.read:/opt/seeyon/app.properties".into()))
        );

        let mock = MockHost::install().with_capabilities(&["fs.read:/opt/seeyon", "fs.write:/opt/seeyon"]);
        mock.add_external_file("/opt/seeyon/app.properties", "name=YonBIP\n");
        mock.add_external_file("/opt/seeyon/conf/licence.xml", "<licence/>");
        host::fs::write_file("/opt/seeyon/app.properties", "name=YonBIP2\n").unwrap();
        assert_eq!(host::fs::read_file("/opt/seeyon/app.properties").unwrap(), "name=YonBIP2\n");
        assert_eq!(host::fs::read_bytes("/opt/seeyon/app.properties").unwrap(), b"name=YonBIP2\n".to_vec());
        // A file that was not there is created; bytes stay bytes.
        host::fs::write_bytes("/opt/seeyon/blob.bin", &[0xff, 0x00, 0x7f]).unwrap();
        assert_eq!(host::fs::read_bytes("/opt/seeyon/blob.bin").unwrap(), [0xff, 0x00, 0x7f]);
        assert_eq!(host::fs::stat("/opt/seeyon/blob.bin").unwrap().size, 3);
        assert!(matches!(host::fs::read_file("/opt/seeyon/blob.bin"), Err(Error::Invalid(_))));

        // Relative paths are path errors, a directory is not a file, and a
        // missing parent directory is not created.
        assert!(matches!(host::fs::write_file("opt/seeyon/app.properties", "x"), Err(Error::Invalid(_))));
        assert!(matches!(host::fs::write_file("/opt/seeyon/conf", "x"), Err(Error::Invalid(_))));
        assert!(matches!(host::fs::write_bytes("/opt/seeyon/no/dir/x.bin", &[1]), Err(Error::Invalid(_))));
    }
}

#[cfg(test)]
mod project_ui_tests {
    use super::MockHost;
    use crate::{Error, host};
    #[test]
    fn folder_choices_and_project_requests_need_no_capability() {
        let mock = MockHost::install().with_capabilities(&[]);
        mock.answer_next_prompt(Some(&["C:/work/repo"]));
        assert_eq!(host::pick_directory("Target", Some("C:/work")).unwrap().as_deref(), Some("C:/work/repo"));
        assert_eq!(host::pick_directory("Target", None).unwrap(), None);
        host::open_project("C:/work/repo", true).unwrap();
        host::open_project("/home/user/repo", false).unwrap();
        assert_eq!(mock.opened_projects(), vec![("C:/work/repo".into(), true), ("/home/user/repo".into(), false)]);
        for path in ["relative", "C:relative", "/bad\npath", ""] {
            assert!(host::open_project(path, false).is_err());
        }
    }

    #[test]
    fn project_structure_is_recorded_and_needs_its_capability() {
        let mock = MockHost::install().with_capabilities(&["project.read"]);
        let proj = mock.invocation().project().unwrap();
        let structure = crate::ProjectStructure { excluded: vec!["bazel-out".into()], ..Default::default() };
        assert!(matches!(proj.set_structure(&structure), Err(Error::Denied(c)) if c == "project.structure"));
        let mock = MockHost::install().with_capabilities(&["project.structure"]);
        let proj = mock.invocation().project().unwrap();
        proj.set_structure(&structure).unwrap();
        assert_eq!(mock.project_structure(), Some(structure));
        proj.set_structure(&Default::default()).unwrap();
        assert_eq!(mock.project_structure(), None);
    }

    #[test]
    fn script_libraries_are_recorded_and_need_their_capability() {
        let libraries = crate::ScriptLibraries {
            files: vec!["/types/host.d.ts".into()],
            lib: vec!["ES2020".into()],
            shared_globals: true,
        };
        let mock = MockHost::install().with_capabilities(&["project.read"]);
        let proj = mock.invocation().project().unwrap();
        assert!(matches!(proj.set_script_libraries(&libraries), Err(Error::Denied(c)) if c == "project.structure"));
        let mock = MockHost::install().with_capabilities(&["project.structure"]);
        let proj = mock.invocation().project().unwrap();
        for file in ["types/host.d.ts", "/types/host.css"] {
            let bad = crate::ScriptLibraries { files: vec![file.into()], ..Default::default() };
            assert!(matches!(proj.set_script_libraries(&bad), Err(Error::Invalid(_))), "{file}");
        }
        proj.set_script_libraries(&libraries).unwrap();
        assert_eq!(mock.script_libraries(), Some(libraries));
        proj.set_script_libraries(&Default::default()).unwrap();
        assert_eq!(mock.script_libraries(), None);
    }

    #[test]
    fn maven_read_and_run_capabilities_are_enforced() {
        let mock = MockHost::install().with_capabilities(&["build.read"]);
        mock.set_maven_projects(vec![]);
        mock.set_maven_dependencies("pom.xml", vec![]);
        let proj = mock.invocation().project().unwrap();
        assert!(proj.maven_projects().unwrap().is_empty());
        assert!(proj.maven_dependencies("pom.xml").unwrap().is_empty());
        assert!(matches!(host::reload_maven(), Err(Error::Denied(_))));
        let req = crate::MavenRunRequest {
            pom: "pom.xml".into(),
            goals: vec!["test".into()],
            debug: false,
            name: None,
            save_configuration: false,
        };
        assert!(matches!(host::run_maven(&req), Err(Error::Denied(_))));

        let mock = MockHost::install().with_capabilities(&["build.run"]);
        host::reload_maven().unwrap();
        host::run_maven(&req).unwrap();
        assert_eq!(mock.maven_reloads(), 1);
        assert_eq!(mock.maven_runs(), vec![req.clone()]);

        mock.set_restricted(true);
        assert!(matches!(host::reload_maven(), Err(Error::Denied(_))));
        assert!(matches!(host::run_maven(&req), Err(Error::Denied(_))));
    }
}

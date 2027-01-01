//! User-facing settings. Layered: defaults → global `settings.toml` →
//! project `.openidea/settings.toml`. Loading/merging lives in `ide-workspace`.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

pub use crate::editor_settings::*;
pub use crate::inspection_settings::*;
pub use crate::proxy_settings::{ProxyKind, ProxyMode, ProxySettings};
pub use crate::remote_settings::*;
pub use crate::web_server_settings::*;
pub use crate::workflow_settings::*;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub general: GeneralSettings,
    pub appearance: AppearanceSettings,
    pub editor: EditorSettings,
    /// The active keymap of this operating system (see [`keymap_for_host_os`]).
    #[serde(deserialize_with = "keymap_for_host_os")]
    #[specta(type = String)]
    pub keymap: String,
    pub files: FileSettings,
    /// Per-action keybinding overrides on top of the `keymap` preset: action id →
    /// bindings (`Meta+Shift+O`, chords space-separated). An empty list unbinds.
    pub keymap_overrides: BTreeMap<String, Vec<String>>,
    /// User keymaps (Keymap › Duplicate…): id → name, parent preset and the
    /// keymap's own overrides. `keymap` may name one of these ids.
    pub custom_keymaps: BTreeMap<String, CustomKeymap>,
    /// Keymap › action abbreviations (global only): action id → short codes that
    /// find the action in Search Everywhere and Find Action.
    pub action_abbreviations: BTreeMap<String, Vec<String>>,
    pub notifications: NotificationSettings,
    /// System Settings › HTTP Proxy (global only).
    pub proxy: ProxySettings,
    /// Interpreters / toolchains per language (Python, Node.js, Rust, Go, TypeScript).
    pub languages: LanguagesSettings,
    /// Project Structure: source / test / resource / excluded folders (project-relative).
    pub project_structure: ProjectStructureSettings,
    /// Version Control (Git, Commit, Confirmation, Issue Navigation).
    pub vcs: VcsSettings,
    /// Build, Execution, Deployment › Compiler (Build tool window).
    pub build: BuildSettings,
    /// Build, Execution, Deployment › Console.
    pub console: ConsoleSettings,
    pub debugger: DebuggerSettings,
    pub run: RunSettings,
    /// Tools › Terminal.
    pub terminal: TerminalSettings,
    pub actions_on_save: ActionsOnSaveSettings,
    pub external_tools: Vec<ExternalTool>,
    /// Tools › Diff & Merge › External Diff Tools.
    pub external_diff: ExternalDiffSettings,
    /// Language servers / debug adapters at a user-chosen location, by the
    /// command the language definition launches (`elixir-ls`, `codelldb`).
    pub tools: BTreeMap<String, ToolSettings>,
    /// Per language server, by name (`rust-analyzer`): launch and protocol
    /// options on top of the language definition, or a server defined here.
    pub language_servers: BTreeMap<String, LanguageServerSettings>,
    /// Languages & Frameworks › JSON Schema Mappings: schemas for JSON and YAML files.
    pub json_schemas: Vec<JsonSchemaMapping>,
    /// Tools › Download sources: a mirror prefix for the release archives the installer fetches.
    pub tool_downloads: ToolDownloadSettings,
    /// Editor › Inspections profiles.
    pub inspections: InspectionSettings,
    /// Editor › Natural Languages › Spelling.
    pub spelling: SpellingSettings,
    /// Tools › SSH Configurations.
    pub ssh: SshSettings,
    pub remote_development: RemoteDevelopmentSettings,
    pub docker: DockerCliSettings,
    /// Build, Execution, Deployment › Deployment.
    pub deployment: DeploymentSettings,
    /// Build, Execution, Deployment › Run Targets.
    pub run_targets: Vec<RunTarget>,
    pub cmake: CMakeSettings,
    /// Build, Execution, Deployment › Toolchains; the first is the default.
    pub toolchains: Vec<Toolchain>,
    /// Settings › Agents.
    pub agents: AgentSettings,
    /// Agents › MCP Server (global only).
    pub mcp_server: McpServerSettings,
    /// Tools › Agents: Command Execution Policy.
    pub agent_security: AgentSecuritySettings,
    /// Appearance & Behavior › Scopes: named file sets other settings refer to.
    pub scopes: Vec<NamedScope>,
    /// Appearance & Behavior › File Colors.
    pub file_colors: FileColorSettings,
    /// Appearance & Behavior › Quick Lists: user-defined popup menus of actions.
    pub quick_lists: Vec<QuickList>,
    /// Database › Query Execution, Languages & Frameworks › SQL Resolution Scopes.
    pub database: DatabaseSettings,
    /// Settings › Settings Sync (global only, never synced itself).
    pub settings_sync: SettingsSyncSettings,
    /// Tools › Mobile Pairing: the relay servers phones pair through.
    pub mobile: MobileSettings,
    /// Settings › Tools › Web Server (global only): the web IDE server's sign-in and listener.
    pub web_server: WebServerSettings,
    /// Plugin settings (`[contributes.settings]`): plugin id → its values by key.
    #[specta(type = BTreeMap<String, BTreeMap<String, specta_typescript::Unknown>>)]
    pub plugins: BTreeMap<String, serde_json::Map<String, serde_json::Value>>,
}

/// Settings › Agents: what the conversation shows and how messages are sent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentSettings {
    /// Context window use.
    pub show_context_usage: bool,
    /// Time the agent spent on the task.
    pub show_work_time: bool,
    /// The account's usage-limit windows (Claude's 5-hour and weekly limits).
    pub show_usage_limits: bool,
    /// What the session has cost so far, as the agent reports it.
    pub show_cost: bool,
    /// Run the statusLine command from Claude Code settings and show its output.
    pub show_claude_status_line: bool,
    /// Streaming text is revealed at a steady pace rather than chunk by chunk.
    pub smooth_text: bool,
    /// How wide the column of conversations and the composer is.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = ConversationWidth)]
    pub conversation_width: ConversationWidth,
    /// The prompt shows the Optimize Prompt button left of Send.
    pub optimize_prompt_button: bool,
    /// The prompt shows a microphone that starts the system's dictation (Edit › Start Dictation).
    pub dictation_button: bool,
    /// Read Aloud voice by name, as the system lists it; empty picks one for each passage's language.
    pub read_aloud_voice: String,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = ReadAloudSpeed)]
    pub read_aloud_speed: ReadAloudSpeed,
    /// A reply is read aloud when its turn ends, in the task being looked at.
    pub read_replies_aloud: bool,
    /// Chat text follows the interface font (Appearance › Use custom font).
    pub chat_use_ui_font: bool,
    /// Chat text family when it does not follow the interface font.
    pub chat_font_family: String,
    /// Covers characters the chat font lacks.
    pub chat_font_fallback: String,
    pub chat_font_size: u32,
    /// Code in chat follows the built-in code font.
    pub code_use_default_font: bool,
    /// Code family when it does not follow the built-in code font.
    pub code_font_family: String,
    /// Covers characters the code font lacks.
    pub code_font_fallback: String,
    pub code_font_size: u32,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = ThinkingDisplay)]
    pub thinking: ThinkingDisplay,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = ToolCallDisplay)]
    pub tool_calls: ToolCallDisplay,
    /// A tool call's output (a command's, a diff) is shown without opening it.
    pub expand_tool_output: bool,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = SendKey)]
    pub send_with: SendKey,
    /// What sending does while the agent works: queue the message for after the turn, or
    /// send it into the turn.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = WhileRunning)]
    pub while_running: WhileRunning,
    /// Show the open editor file in the composer and include its path with prompts.
    pub attach_open_file: bool,
    /// Whether new tasks start in the agent's mode that approves everything (Claude Code's
    /// bypass permissions, Codex's full access) or in one that asks. User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = NewTaskApprovals)]
    pub new_task_approvals: NewTaskApprovals,
    /// Highlight an agent's edits in the editor, to undo them piece by piece, in the modes that
    /// approve everything or edit files without asking but ask before commands. User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = bool)]
    pub review_edits: bool,
    /// How long an in-flight turn hit by a transient network outage waits and probes for
    /// connectivity before degrading to a manual Resume prompt.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = NetworkRetryWindow)]
    pub network_retry_window: NetworkRetryWindow,
    /// What opening a project does with tasks interrupted when OpenIDEA closed or restarted.
    /// User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = ResumeInterruptedPolicy)]
    pub resume_interrupted: ResumeInterruptedPolicy,
    /// Warn before closing a local window whose project still has running agent tasks.
    /// User settings only.
    pub confirm_terminate_on_close: bool,
    /// Minutes an idle resumable agent stays alive after its turn before being stopped (at most
    /// 1440); 0 disables automatic idle release (the agent still stops on archive, window close,
    /// or quit). User settings only.
    pub idle_release_minutes: u32,
    /// Settings new tasks of an agent start with: agent id → option id → value.
    #[serde(deserialize_with = "agent_defaults")]
    #[specta(type = BTreeMap<String, BTreeMap<String, String>>)]
    pub defaults: BTreeMap<String, BTreeMap<String, String>>,
    /// Model IDs typed in for an agent that doesn't list them (relay services): agent id → IDs.
    /// User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = BTreeMap<String, Vec<String>>)]
    pub custom_models: BTreeMap<String, Vec<String>>,
    /// MCP servers passed to coding agents in `session/new`, `session/load` and `session/fork`,
    /// keyed by server name (`[agents.mcpServers.<name>]`).
    #[serde(deserialize_with = "or_default")]
    #[specta(type = BTreeMap<String, AgentMcpServer>)]
    pub mcp_servers: BTreeMap<String, AgentMcpServer>,
    /// Custom MCP Registry base URL (`agents.mcpRegistryUrl`); empty = GitHub MCP Registry.
    pub mcp_registry_url: String,
    /// Provider new tasks start with (`agents.defaultAgent`); empty = the last used one.
    /// User settings only.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_agent: String,
    /// How agent skills may run, keyed by skill name (`[agents.skills.<name>]`); `SKILL.md`
    /// files on disk are never modified.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = BTreeMap<String, AgentSkillPolicy>)]
    pub skills: BTreeMap<String, AgentSkillPolicy>,
    /// Agent memory policies (`[agents.memory]`): cross-session auto-memory mode, built-in
    /// MCP memory bridge, and per-entry modes; tracked files on disk are never modified.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentMemorySettings)]
    pub memory: AgentMemorySettings,
    /// Agent plugin bundle policies (`[agents.plugins]`): registered marketplaces and non-sensitive
    /// config. Enablement lives in each harness's native config; capability consent is stored per machine.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentPluginSettings)]
    pub plugins: AgentPluginSettings,
    /// Scheduled agent automations and headless scheduler host policies (`[agents.automations]`).
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentAutomationSettings)]
    pub automations: AgentAutomationSettings,
    /// Where swarm members may run and with which agents (`[agents.swarm]`).
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentSwarmSettings)]
    pub swarm: AgentSwarmSettings,
    /// Agent execution observability, dead-weight thresholds, and opt-in OTLP export (`[agents.observability]`).
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentObservabilitySettings)]
    pub observability: AgentObservabilitySettings,
    /// Status bar item behaviour (`[agents.statusBar]`): visibility and which tasks it counts.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentStatusBarSettings)]
    pub status_bar: AgentStatusBarSettings,
    /// Where agents UI is placed (`[agents.placement]`): the top bar menu and the panel dock.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentPlacementSettings)]
    pub placement: AgentPlacementSettings,
    /// Clicking a task of another project (`[agents.navigation]`): focus its window, or
    /// switch this window's project to it. User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentNavigationSettings)]
    pub navigation: AgentNavigationSettings,
    /// Which projects the Agents panel lists (`[agents.panel]`). User settings only.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentPanelSettings)]
    pub panel: AgentPanelSettings,
}

/// Which tasks the agents status bar item counts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentStatusBarScope {
    /// Only the current project's tasks.
    #[default]
    Current,
    /// Tasks across all open projects.
    All,
}

/// Status bar item behaviour (`[agents.statusBar]`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentStatusBarSettings {
    /// Show the agents item in the status bar.
    pub show: bool,
    /// Show it only while some agent task needs attention or is running.
    pub only_when_active: bool,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentStatusBarScope)]
    pub scope: AgentStatusBarScope,
}

impl Default for AgentStatusBarSettings {
    fn default() -> Self {
        Self { show: true, only_when_active: false, scope: AgentStatusBarScope::Current }
    }
}

/// Where the agents menu sits in the top bar.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentsTopMenuPlacement {
    /// Left side, before the project selector.
    LeftBeforeProject,
    /// Today's right-side new task button.
    #[default]
    Current,
}

/// Where the agents panel is docked.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentsPanelSide {
    /// Docked on the left.
    Left,
    /// Docked on the right, as before.
    #[default]
    Current,
}

/// Where agents UI is placed (`[agents.placement]`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentPlacementSettings {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentsTopMenuPlacement)]
    pub top_menu: AgentsTopMenuPlacement,
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentsPanelSide)]
    pub panel: AgentsPanelSide,
}

impl Default for AgentPlacementSettings {
    fn default() -> Self {
        Self { top_menu: AgentsTopMenuPlacement::Current, panel: AgentsPanelSide::Current }
    }
}

/// What clicking another project's task does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentNavigationClick {
    /// Focus (or open) the window bound to the task's project.
    #[default]
    Window,
    /// Switch this window's project to the task's.
    Project,
}

/// Clicking a task of another project (`[agents.navigation]`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentNavigationSettings {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentNavigationClick)]
    pub click: AgentNavigationClick,
    /// Move the Projects view and Git views to the active worktree task's folder.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = bool)]
    pub follow_worktree: bool,
}

/// Which projects the Agents panel lists.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentPanelScope {
    /// Only the current project's tasks.
    Current,
    /// Every open project's tasks.
    #[default]
    All,
}

/// Which projects the Agents panel lists (`[agents.panel]`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentPanelSettings {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentPanelScope)]
    pub scope: AgentPanelScope,
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            show_context_usage: true,
            show_work_time: true,
            show_usage_limits: true,
            show_cost: false,
            show_claude_status_line: false,
            smooth_text: true,
            conversation_width: ConversationWidth::Normal,
            optimize_prompt_button: true,
            dictation_button: true,
            read_aloud_voice: String::new(),
            read_aloud_speed: ReadAloudSpeed::Normal,
            read_replies_aloud: false,
            chat_use_ui_font: true,
            chat_font_family: "Inter".into(),
            chat_font_fallback: String::new(),
            chat_font_size: 13,
            code_use_default_font: true,
            code_font_family: "JetBrains Mono".into(),
            code_font_fallback: String::new(),
            code_font_size: 13,
            thinking: ThinkingDisplay::Auto,
            tool_calls: ToolCallDisplay::Grouped,
            expand_tool_output: false,
            send_with: SendKey::Enter,
            while_running: WhileRunning::Queue,
            attach_open_file: true,
            new_task_approvals: NewTaskApprovals::Bypass,
            review_edits: false,
            network_retry_window: NetworkRetryWindow::Hour1,
            resume_interrupted: ResumeInterruptedPolicy::Ask,
            confirm_terminate_on_close: true,
            idle_release_minutes: DEFAULT_AGENT_IDLE_RELEASE_MINUTES,
            defaults: BTreeMap::new(),
            custom_models: BTreeMap::new(),
            mcp_servers: BTreeMap::new(),
            mcp_registry_url: String::new(),
            default_agent: String::new(),
            skills: BTreeMap::new(),
            memory: AgentMemorySettings::default(),
            plugins: AgentPluginSettings::default(),
            automations: AgentAutomationSettings::default(),
            swarm: AgentSwarmSettings::default(),
            observability: AgentObservabilitySettings::default(),
            status_bar: AgentStatusBarSettings::default(),
            placement: AgentPlacementSettings::default(),
            navigation: AgentNavigationSettings::default(),
            panel: AgentPanelSettings::default(),
        }
    }
}

/// Default for [`AgentSettings::idle_release_minutes`]: stop idle resumable agents after 5 minutes.
pub const DEFAULT_AGENT_IDLE_RELEASE_MINUTES: u32 = 5;
/// Upper bound for [`AgentSettings::idle_release_minutes`]: 24 hours (0 disables idle release).
pub const MAX_AGENT_IDLE_RELEASE_MINUTES: u32 = 24 * 60;

/// Duration an idle resumable agent stays alive; `None` when `minutes` is 0 (idle release off).
pub fn agent_idle_release_delay(minutes: u32) -> Option<std::time::Duration> {
    (minutes > 0).then(|| std::time::Duration::from_secs(u64::from(minutes.min(MAX_AGENT_IDLE_RELEASE_MINUTES)) * 60))
}

/// Returns `true` when an HTTP header name looks like it carries credentials or secrets and must
/// not be persisted in plaintext settings files.
/// Keep in sync with `isSensitiveOtlpHeader` in `src/features/settings/model/schema.ts`.
pub fn is_sensitive_otlp_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(lower.as_str(), "authorization" | "proxy-authorization" | "cookie" | "set-cookie")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("credential")
}

fn non_secret_otlp_headers<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, String>, D::Error> {
    let raw = Option::<BTreeMap<String, String>>::deserialize(d)?.unwrap_or_default();
    Ok(raw
        .into_iter()
        .filter(|(k, _)| {
            let trimmed = k.trim();
            !trimmed.is_empty() && !is_sensitive_otlp_header(trimmed)
        })
        .collect())
}

/// Settings › Agents › Observability: local ledger indexing, dead-weight reporting thresholds,
/// and opt-in OpenTelemetry (OTLP/HTTP JSON) trace export.
/// Always read from user/global settings (`~/.config/openidea/settings.toml`); project-scoped
/// `.openidea/settings.toml` overrides are ignored so repositories cannot redirect trace export.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentObservabilitySettings {
    /// Persist compact local per-task summaries for cross-task workspace analytics.
    pub enabled: bool,
    /// Minimum attached sessions with 0 invocations before an asset appears in the Dead-Weight Report.
    pub dead_weight_min_sessions: u32,
    /// Opt-in OTLP/HTTP JSON traces endpoint (e.g. `http://127.0.0.1:4318/v1/traces`); empty = local only.
    pub otlp_endpoint: String,
    /// Optional non-secret HTTP headers sent with OTLP trace export requests. Secret-bearing header
    /// names (`Authorization`, `Cookie`, `*token*`, `*secret*`, `*api-key*`, etc.) are stripped on
    /// load and refused if passed to `push_otlp_traces`.
    #[serde(deserialize_with = "non_secret_otlp_headers")]
    #[specta(type = BTreeMap<String, String>)]
    pub otlp_headers: BTreeMap<String, String>,
}

impl Default for AgentObservabilitySettings {
    fn default() -> Self {
        Self { enabled: true, dead_weight_min_sessions: 3, otlp_endpoint: String::new(), otlp_headers: BTreeMap::new() }
    }
}

/// Settings › Agents › Swarm: the machines swarm members may run on and the agents they may be.
/// What a swarm does (how many members, who reviews) is up to its coordinator, not set here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentSwarmSettings {
    /// By machine: [`SWARM_LOCAL_MACHINE`] for this computer, else an SSH configuration's id.
    /// A machine not listed uses [`SwarmMachineSettings::default_for`].
    #[serde(deserialize_with = "or_default")]
    #[specta(type = BTreeMap<String, SwarmMachineSettings>)]
    pub machines: BTreeMap<String, SwarmMachineSettings>,
    /// The model members of an agent start with, by agent id; unset follows the coordinator
    /// when it is the same agent, else the agent's own default.
    pub member_models: BTreeMap<String, String>,
    /// The thinking effort members of an agent start with, by agent id; unset leaves the
    /// agent's own default.
    pub member_efforts: BTreeMap<String, String>,
}

/// This computer's key in [`AgentSwarmSettings::machines`].
pub const SWARM_LOCAL_MACHINE: &str = "local";

/// How many members a machine runs at once when nothing is set.
pub const SWARM_DEFAULT_PARALLEL: u32 = 4;

/// One machine of Settings › Agents › Swarm.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SwarmMachineSettings {
    /// Members may be placed here.
    pub enabled: bool,
    /// Members running here at once; more wait for a free place.
    pub parallel: u32,
    /// Agent ids that may not be members here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_agents: Vec<String>,
    /// Existing Git checkout of this project on the machine; its Git object store is
    /// borrowed via `objects/info/alternates` and its refs are excluded from push bundles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub remote_repo_path: Option<String>,
}

impl Default for SwarmMachineSettings {
    fn default() -> Self {
        Self { enabled: true, parallel: SWARM_DEFAULT_PARALLEL, excluded_agents: Vec::new(), remote_repo_path: None }
    }
}

impl SwarmMachineSettings {
    /// This computer is on unless turned off; a remote machine only once turned on.
    pub fn default_for(machine: &str) -> Self {
        Self { enabled: machine == SWARM_LOCAL_MACHINE, ..Self::default() }
    }
}

impl AgentSwarmSettings {
    pub fn machine(&self, machine: &str) -> SwarmMachineSettings {
        self.machines.get(machine).cloned().unwrap_or_else(|| SwarmMachineSettings::default_for(machine))
    }
}

/// Transport of an MCP server configured in Settings › Agents › MCP Servers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum McpTransport {
    #[default]
    Stdio,
    Http,
    Sse,
}

/// An MCP server passed to coding agents in `session/new`, `session/load` and `session/fork`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentMcpServer {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = McpTransport)]
    pub transport: McpTransport,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// Agent provider ids this server is enabled for (e.g. `["claude", "codex"]`);
    /// empty means enabled for all agents.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<String>,
    /// Canonical MCP registry server identifier (e.g. `microsoft/playwright-mcp`) when installed from a registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub registry_name: Option<String>,
    /// Normalized MCP registry base URL (e.g. `https://api.mcp.github.com`) when installed from a registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub registry_url: Option<String>,
}

impl Default for AgentMcpServer {
    fn default() -> Self {
        Self {
            transport: McpTransport::Stdio,
            enabled: true,
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            url: None,
            headers: BTreeMap::new(),
            agents: Vec::new(),
            registry_name: None,
            registry_url: None,
        }
    }
}

/// How an agent skill may run (`[agents.skills.<name>] mode = …`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSkillMode {
    /// The model decides when to use it.
    #[default]
    Auto,
    /// Only when the user invokes it with `/name`.
    SlashOnly,
    /// Never.
    Off,
}

/// A skill's policy in Settings › Agents › Skills, stored without touching its `SKILL.md`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentSkillPolicy {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AgentSkillMode)]
    pub mode: AgentSkillMode,
}

impl Default for AgentSkillPolicy {
    fn default() -> Self {
        Self { mode: AgentSkillMode::Auto }
    }
}

/// How an agent's automatic cross-session memory runs (`[agents.memory.providers.<id>]`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutoMemoryMode {
    /// Leave the agent's own configuration untouched.
    #[default]
    Inherit,
    /// Read past memories and record new ones.
    ReadWrite,
    /// Read past memories without recording new ones.
    ReadOnly,
    /// Neither read nor record cross-session auto-memories.
    Off,
}

/// Per-provider auto-memory policy (`[agents.memory.providers.<id>]`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentProviderMemoryPolicy {
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AutoMemoryMode)]
    pub auto_memory: AutoMemoryMode,
}

/// Agent memory settings (`[agents.memory]`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentMemorySettings {
    /// Per-provider cross-session auto-memory overrides (`[agents.memory.providers.<provider>]`).
    #[serde(deserialize_with = "or_default", skip_serializing_if = "BTreeMap::is_empty")]
    #[specta(type = BTreeMap<String, AgentProviderMemoryPolicy>)]
    pub providers: BTreeMap<String, AgentProviderMemoryPolicy>,
}

/// One agent plugin bundle's policy in Settings › Agents › Plugins
/// (`[agents.plugins.entries."<harness>:<plugin>@<marketplace>"]`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentPluginEntryPolicy {
    /// Non-sensitive `userConfig` / `variables` key-value pairs; sensitive values live in OS Keychain.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config: BTreeMap<String, String>,
}

/// Agent plugin bundle settings (`[agents.plugins]`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentPluginSettings {
    /// Registered plugin marketplaces (`owner/repo[#ref]`, GitHub URL, or local directory/manifest path).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marketplaces: Vec<String>,
    /// Per-plugin non-sensitive native option hints, keyed by `<harness>:<plugin>@<marketplace>`.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "BTreeMap::is_empty")]
    #[specta(type = BTreeMap<String, AgentPluginEntryPolicy>)]
    pub entries: BTreeMap<String, AgentPluginEntryPolicy>,
}

/// When OpenIDEA holds an OS idle-sleep assertion during active automation turns.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutomationPreventSleep {
    /// Prevent idle sleep while plugged into AC power.
    #[default]
    Ac,
    /// Prevent idle sleep whenever an automated turn is running.
    Always,
    /// Never hold an idle-sleep assertion.
    Never,
}

/// What the scheduler does when one or more scheduled occurrences fell due while asleep or offline.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutomationMisfirePolicy {
    /// Coalesce all missed occurrences into at most one catch-up run once awake and online.
    #[default]
    RunOnce,
    /// Skip missed occurrences and advance to the next future slot.
    Skip,
}

/// Agent automation and headless scheduler settings (`[agents.automations]`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentAutomationSettings {
    /// Automatically register the headless login/boot scheduler service while at least one
    /// automation is enabled, and unregister it when none remain enabled.
    pub auto_start_service: bool,
    /// Keep the local OpenIDEA host alive in the background when windows close while local
    /// automations are enabled.
    pub keep_alive_in_background: bool,
    /// Prevent system idle sleep while an automated turn is running.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AutomationPreventSleep)]
    pub prevent_sleep: AutomationPreventSleep,
    /// Default policy for scheduled occurrences missed during sleep, offline downtime, or reboot.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = AutomationMisfirePolicy)]
    pub misfire_policy: AutomationMisfirePolicy,
    /// Keep `openidea-server --daemon` alive across disconnects while the remote host has
    /// enabled scheduled automations.
    pub keep_remote_daemon_alive: bool,
    /// Automatically remove temporary automation worktrees when a run finishes with zero diff
    /// and zero commits.
    pub auto_clean_worktrees: bool,
    /// Maximum retained non-clean automation worktrees per automation before pruning oldest
    /// finished ones.
    pub max_dirty_worktrees: u32,
}

impl Default for AgentAutomationSettings {
    fn default() -> Self {
        Self {
            auto_start_service: false,
            keep_alive_in_background: true,
            prevent_sleep: AutomationPreventSleep::Ac,
            misfire_policy: AutomationMisfirePolicy::RunOnce,
            keep_remote_daemon_alive: true,
            auto_clean_worktrees: true,
            max_dirty_worktrees: 5,
        }
    }
}

/// A hand-edited value these settings don't know reads as the default, rather than
/// failing the whole settings file.
pub(crate) fn or_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned + Default,
{
    Ok(serde_json::from_value(serde_json::Value::deserialize(d)?).unwrap_or_default())
}

/// The built-in themes that were removed (#2981; the One Dark Pro plugin
/// maintains their look) and the built-in that stands in for each: read by
/// [`theme_id`], and the removal notice looks for them in settings files.
pub const REMOVED_THEMES: [(&str, &str); 2] = [("one-light", "light"), ("one-dark", "dark")];

/// A theme id, with the built-in themes that were removed read as the Islands theme of their kind.
fn theme_id<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let id = String::deserialize(d)?;
    Ok(match REMOVED_THEMES.iter().find(|(removed, _)| *removed == id.as_str()) {
        Some((_, stand_in)) => (*stand_in).to_owned(),
        None => id,
    })
}

/// [`AgentSettings::defaults`], keeping only the text values of each agent's table.
fn agent_defaults<'de, D>(d: D) -> Result<BTreeMap<String, BTreeMap<String, String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let serde_json::Value::Object(agents) = serde_json::Value::deserialize(d)? else { return Ok(BTreeMap::new()) };
    Ok(agents
        .into_iter()
        .filter_map(|(agent, options)| match options {
            serde_json::Value::Object(options) => Some((
                agent,
                options
                    .into_iter()
                    .filter_map(|(k, v)| match v {
                        serde_json::Value::String(v) => Some((k, v)),
                        _ => None,
                    })
                    .collect(),
            )),
            _ => None,
        })
        .collect())
}

/// How wide the column of a conversation is, in a pane with room for it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ConversationWidth {
    /// `--agent-conversation-width`.
    #[default]
    Normal,
    /// `--agent-conversation-width-wide`.
    Wide,
    /// The whole pane.
    Full,
}

/// How the agent's reasoning shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ThinkingDisplay {
    /// Open while it streams, folded once it ends.
    #[default]
    Auto,
    Expanded,
    Collapsed,
}

/// How tool calls between messages show.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ToolCallDisplay {
    /// A run of calls is one line saying what they did ("Read 4 files · Edited 2 files").
    #[default]
    Grouped,
    /// Each call on its own line.
    Each,
}

/// The key that sends a message; the other one starts a new line.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SendKey {
    #[default]
    Enter,
    ModEnter,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum WhileRunning {
    #[default]
    Queue,
    Steer,
}

/// The approvals new agent tasks start with.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NewTaskApprovals {
    /// The agent's mode that approves everything without asking, when it has one.
    #[default]
    Bypass,
    /// A mode in which the agent asks before edits and commands.
    Ask,
}

/// How fast Read Aloud speaks agent replies.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReadAloudSpeed {
    Slow,
    #[default]
    Normal,
    Fast,
    Faster,
    Fastest,
}

/// Default auto-retry window for transient network outages during an active agent turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub enum NetworkRetryWindow {
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "15m")]
    Minutes15,
    #[default]
    #[serde(rename = "1h")]
    Hour1,
    #[serde(rename = "4h")]
    Hours4,
    #[serde(rename = "24h")]
    Hours24,
}

impl NetworkRetryWindow {
    pub fn minutes(self) -> u32 {
        match self {
            Self::Off => 0,
            Self::Minutes15 => 15,
            Self::Hour1 => 60,
            Self::Hours4 => 240,
            Self::Hours24 => 1440,
        }
    }
}

/// How interrupted agent tasks are handled when a project reopens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ResumeInterruptedPolicy {
    /// Show Interrupted markers, banner and balloon; wait for the user to click Resume.
    #[default]
    Ask,
    /// Auto-resume tasks interrupted by an IDE restart or backend upgrade within 15 minutes.
    Restart,
    /// Auto-resume tasks interrupted by close, quit or restart within the session recovery window.
    Window,
    /// Settle quietly to Ready with no Interrupted markers or balloons.
    Off,
}

/// Which built-in IDE tools the MCP server exposes before per-tool `disabled_tools` overrides.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum McpToolProfile {
    /// Expose all built-in IDE tools (default).
    #[default]
    All,
    /// Expose IDE-exclusive tools (code insight, diagnostics, refactoring, editors, run/debug,
    /// database, dev containers, HTTP client, automations, plugins) and omit tools that duplicate
    /// an agent's built-in file, text-search, shell, and Git CLI tools.
    IdeOnly,
}

/// Which folders without an open window the MCP server still serves tools for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum McpBackgroundProjects {
    /// Only projects open in a window.
    #[default]
    Off,
    /// Also folders the user trusts: trusted projects, recent projects and the repositories inside
    /// trusted locations.
    Trusted,
    /// Only the folders in [`McpServerSettings::background_project_paths`] (and below them).
    Listed,
}

/// Agents › MCP Server: agents use the IDE's built-in tools.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct McpServerSettings {
    /// Serve the tools on [`Self::address`] while the IDE runs.
    pub enabled: bool,
    /// Let `claude` in a terminal connect to the project's window: its edits open in the diff viewer
    /// and it sees the selection. Independent of [`Self::enabled`].
    pub claude_code_ide: bool,
    /// Run the tools that change the project or start processes without asking first
    /// (IDEA's brave mode). Read from the IDE's own settings only, never a project's.
    pub run_without_confirmation: bool,
    /// Finished agent tabs (`run_command`) the Run tool window shows; older ones are archived.
    pub agent_tab_limit: u32,
    /// Archived agent tabs kept; older ones are closed.
    pub agent_archive_limit: u32,
    /// The IP address to listen on: `127.0.0.1` (this computer only, the default), another
    /// address of this computer, or `0.0.0.0` / `::` for every address.
    pub address: String,
    /// Listen on [`Self::port`] in every run, rather than a free port each time, so HTTP clients and
    /// port forwards keep working after a restart.
    pub fixed_port: bool,
    /// The port of [`Self::fixed_port`].
    pub port: u16,
    /// Keep the bearer token across runs (in the app data, readable by this user only) rather than
    /// make a new one each run.
    pub fixed_token: bool,
    /// Serve tools for folders that have no open window (see [`McpBackgroundProjects`]); the
    /// project loads when an agent first asks for it.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = McpBackgroundProjects)]
    pub background_projects: McpBackgroundProjects,
    /// The folders [`McpBackgroundProjects::Listed`] serves, and the ones `Trusted` serves even
    /// when untrusted.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = Vec<String>)]
    pub background_project_paths: Vec<String>,
    /// Minutes a background project may go without a tool call before it is unloaded, at most
    /// 1440; 0 keeps it until the IDE quits.
    pub background_idle_minutes: u32,
    /// Background projects loaded at once, 1 to 32; the least recently used one makes room.
    pub background_project_limit: u32,
    /// Exposed IDE Tools turned off: the server neither lists nor runs them. Read from the IDE's
    /// own settings only, never a project's.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = Vec<String>)]
    pub disabled_tools: Vec<String>,
    /// Preset controlling whether built-in IDE tools that overlap with CLI agent tools are exposed.
    /// Read from the IDE's own settings only, never a project's.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = McpToolProfile)]
    pub tool_profile: McpToolProfile,
    /// Omit tool groups whose backing features are absent from the project (Database with no data
    /// sources, Dev Containers without a `devcontainer.json`, HTTP Client without `.http`/`.rest`
    /// files, and Plugin views with no declared views). Read from the IDE's own settings only.
    pub contextual_tools: bool,
}

/// The default of [`McpServerSettings::port`].
pub const DEFAULT_MCP_PORT: u16 = 26371;
/// The default of [`McpServerSettings::address`]: this computer only.
pub const DEFAULT_MCP_ADDRESS: &str = "127.0.0.1";

impl Default for McpServerSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            claude_code_ide: true,
            run_without_confirmation: false,
            agent_tab_limit: 1,
            agent_archive_limit: 999,
            address: DEFAULT_MCP_ADDRESS.to_owned(),
            fixed_port: true,
            port: DEFAULT_MCP_PORT,
            fixed_token: false,
            background_projects: McpBackgroundProjects::Off,
            background_project_paths: Vec::new(),
            background_idle_minutes: 30,
            background_project_limit: 8,
            disabled_tools: Vec::new(),
            tool_profile: McpToolProfile::All,
            contextual_tools: false,
        }
    }
}

/// Tools › Download sources: mirrors the installer tries, in order, when `github.com` is slow
/// or unreachable.
///
/// A mirror is a proxy prefix: the official URL is appended to it unchanged
/// (`https://mirror.example/https://github.com/o/r/releases/download/…`), which is what the
/// public GitHub proxies speak. Only `github.com` downloads are affected — those proxies
/// hard-code that host, so Eclipse JDT LS and Open VSX keep their official addresses. Empty by
/// default, so every download stays on its official host until the user opts in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ToolDownloadSettings {
    /// Proxy prefixes prepended to `https://github.com/…` archive addresses only, separated by
    /// commas or whitespace and tried in order before the official host; empty keeps every
    /// download on its official host.
    pub github_mirror: String,
    /// Package registries only as configured (a company Nexus or Artifactory): npm and pnpm
    /// installs and update checks never retry against the public npm registry, and the IDE
    /// fetches nothing from public package registries itself (the JUnit Platform launcher from
    /// Maven Central, dependency version completion from Maven Central, npm, PyPI and
    /// crates.io). Off by default.
    pub configured_registries_only: bool,
    /// Use the IDE's Node.js for its npm tools even when the system version is suitable.
    pub prefer_managed_node: bool,
    /// The managed Vue Language Server release. Empty selects it from the project's Vue dependency.
    pub vue_language_server_version: String,
    /// System Settings › Updates: look for newer versions of the language servers and debuggers
    /// the IDE installed, once a day.
    pub auto_check_updates: bool,
    /// Download release archives for installation at the next startup. npm updates stay manual.
    pub auto_download_updates: bool,
}

impl Default for ToolDownloadSettings {
    fn default() -> Self {
        Self {
            github_mirror: String::new(),
            configured_registries_only: false,
            prefer_managed_node: false,
            vue_language_server_version: String::new(),
            auto_check_updates: true,
            auto_download_updates: false,
        }
    }
}

/// Tools › Mobile Pairing: how phones pair with this machine (`[mobile]`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct MobileSettings {
    /// The relay URLs pairing tries, separated by commas or whitespace
    /// (`https://relay.example:3340`); defaults to the built-in relay. For a self-hosted
    /// relay, to cut latency or when the built-in one is unreachable. Takes effect on restart.
    pub relay_urls: String,
}

impl Default for MobileSettings {
    fn default() -> Self {
        // Must match ide_pair::OPENIDEA_RELAY: ide-core does not depend on ide-pair.
        Self { relay_urls: "https://122.51.164.233".to_string() }
    }
}

/// The store Settings Sync keeps the settings repository in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SettingsSyncBackend {
    #[default]
    Git,
    Webdav,
}

/// Settings › Settings Sync: where the IDE settings sync through, and what syncs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SettingsSyncSettings {
    /// Which store holds the settings repository.
    pub backend: SettingsSyncBackend,
    /// Clone URL (a secret GitHub Gist's works too, though anyone with its link can read it);
    /// empty = sync off.
    pub repository: String,
    /// Folder of the Git repository the settings files live in; empty = its root.
    pub repository_folder: String,
    /// WebDAV collection URL (Jianguoyun, Nextcloud, Alist…); empty = sync off.
    pub webdav_url: String,
    /// WebDAV user; the password lives in the OS credential store, never here.
    pub webdav_username: String,
    /// Filled from the credential store for the Settings dialog; a settings write takes it
    /// out and saves it there, so it never reaches the settings file.
    pub webdav_password: String,
    /// Sync on startup and after the settings change, besides Sync Now.
    pub auto: bool,
    pub appearance: bool,
    /// Editor settings, color schemes, code style, inspections and spelling.
    pub editor: bool,
    pub keymaps: bool,
    /// Every other setting that is not machine-specific.
    pub other: bool,
    /// Live, file and postfix templates.
    pub templates: bool,
    pub macros: bool,
    /// Tool window layouts and view options.
    pub ui: bool,
    /// The list of installed plugins: missing ones are offered, never installed or removed.
    pub plugins: bool,
}

impl Default for SettingsSyncSettings {
    fn default() -> Self {
        Self {
            backend: SettingsSyncBackend::Git,
            repository: String::new(),
            repository_folder: String::new(),
            webdav_url: String::new(),
            webdav_username: String::new(),
            webdav_password: String::new(),
            auto: true,
            appearance: true,
            editor: true,
            keymaps: true,
            other: true,
            templates: true,
            macros: true,
            ui: true,
            plugins: true,
        }
    }
}

/// Absent profiles retain automatic discovery for existing projects.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CMakeSettings {
    /// Serialized as `null` when absent, so `cmake.profiles` stays a known settings key.
    #[specta(optional)]
    pub profiles: Option<Vec<CMakeProfile>>,
    /// `true` ignores `CMakePresets.json` / `CMakeUserPresets.json`; otherwise every visible
    /// configure preset whose condition holds is listed after the explicit profiles.
    pub ignore_presets: bool,
    /// Configure presets (by name) enabled as profiles. As in CLion, a preset is listed but
    /// disabled until enabled here.
    pub enabled_presets: Vec<String>,
    /// The profile (by name) that build, run and debug use, as CLion's toolbar switcher;
    /// empty or unknown = the first enabled one.
    pub active_profile: String,
}

/// The presets a profile made from `CMakePresets.json` runs with.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CMakePresetRef {
    pub configure: String,
    /// The first build preset of `configure`, used by `cmake --build --preset`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub build: Option<String>,
    /// The first test preset of `configure`, used by `ctest --preset`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub test: Option<String>,
    /// Cache variables the resolved preset sets itself, read when presets are loaded (never
    /// saved): a toolchain does not override them.
    #[serde(skip)]
    #[specta(skip)]
    pub cache_variables: Vec<String>,
    /// The preset names a toolchain file, which picks the compilers.
    #[serde(skip)]
    #[specta(skip)]
    pub toolchain_file: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CMakeProfile {
    pub name: String,
    pub build_type: String,
    pub generator: String,
    pub cmake_args: Vec<String>,
    /// Empty uses cmake-build-<lowercase build type>.
    pub build_dir: String,
    pub build_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// `false` keeps the profile listed but unused (CLion's "Enable profile").
    pub enabled: bool,
    /// Toolchain name (Settings › Toolchains); empty = the default (first) toolchain.
    pub toolchain: String,
    /// Set only on the profiles made from presets: configure with `cmake --preset`, and the
    /// generator and cache variables come from the preset.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub preset: Option<CMakePresetRef>,
    /// Resolved from the toolchain when profiles are put to use (never saved): the `cmake`
    /// to run (`ctest` next to it) and the debugger to prefer.
    #[serde(skip)]
    #[specta(skip)]
    pub cmake_program: Option<std::path::PathBuf>,
    #[serde(skip)]
    #[specta(skip)]
    pub debugger: Option<std::path::PathBuf>,
    /// Set from the toolchain when profiles are put to use (never saved): a Docker toolchain
    /// runs the profile's commands in a container, where this machine's paths mean nothing.
    #[serde(skip)]
    #[specta(skip)]
    pub container: bool,
}

impl Default for CMakeProfile {
    fn default() -> Self {
        Self {
            name: "Debug".into(),
            build_type: "Debug".into(),
            generator: String::new(),
            cmake_args: Vec::new(),
            build_dir: String::new(),
            build_args: Vec::new(),
            env: BTreeMap::new(),
            enabled: true,
            toolchain: String::new(),
            preset: None,
            cmake_program: None,
            debugger: None,
            container: false,
        }
    }
}

/// Splits a profile's build options into the cache variables (`-DNAME=VALUE`) a configure
/// takes and the options `cmake --build` takes (`-j 8`, `--clean-first`, `--target x`).
///
/// `cmake --build` rejects `-D` (it prints its option help and fails), while CLion's Build
/// options accept cache variables for the configure step in the same field, so a profile
/// written for CLion keeps working. Options after `--` belong to the native build tool and
/// are always kept.
pub fn split_build_args(args: &[String]) -> (Vec<String>, Vec<String>) {
    let at = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let (own, native) = args.split_at(at);
    let mut defines = Vec::new();
    let mut build = Vec::new();
    for arg in own {
        if arg.starts_with("-D") && arg.len() > 2 {
            defines.push(arg.clone());
        } else {
            build.push(arg.clone());
        }
    }
    build.extend_from_slice(native);
    (defines, build)
}

/// Whether a configured build directory already holds the values `defines` (`-DNAME=VALUE`, as
/// `split_build_args` returns them) ask for. A configure that is skipped keeps the values it
/// wrote, so the caller runs one when this is false.
pub fn cache_holds(cache: &str, defines: &[String]) -> bool {
    defines.iter().all(|define| {
        let Some(entry) = define.strip_prefix("-D").filter(|d| !d.is_empty()) else { return true };
        let (name, want) = entry.split_once('=').unwrap_or((entry, ""));
        let name = name.split_once(':').map_or(name, |(name, _)| name);
        cache.lines().any(|line| {
            let Some((key, value)) = line.trim_end_matches('\r').split_once('=') else { return false };
            let key = key.split_once(':').map_or(key, |(name, _)| name);
            // CMake quotes a value holding a `;`, which the `-D` on the command line does not.
            let value = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value);
            key == name && value == want
        })
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ToolchainKind {
    /// Tools from the chosen paths, else from `PATH`.
    #[default]
    System,
    /// A MinGW / MSYS2 directory: its `bin` goes first on `PATH`, with gcc, g++,
    /// mingw32-make and gdb from there.
    #[serde(rename = "mingw")]
    MinGw,
    /// A Visual Studio installation: configure, build and run get the environment its
    /// `vcvarsall.bat` sets up (Windows only).
    #[serde(rename = "visualStudio")]
    VisualStudio,
    /// A container of a Docker image: its CMake configures and builds the project folder,
    /// mounted at the path it has here, so the recorded build directory and
    /// `compile_commands.json` are the ones this machine reads.
    #[serde(rename = "docker")]
    Docker,
}

/// Build, Execution, Deployment › Toolchains (IDE-wide, as in CLion). Empty fields are
/// detected from the toolchain installation when it has them, else from `PATH`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct Toolchain {
    pub name: String,
    pub kind: ToolchainKind,
    /// The MinGW directory (the one holding `bin`), or the Visual Studio installation directory.
    pub path: String,
    /// `vcvarsall.bat`'s architecture argument (`x64`, `x86`, `x64_arm64` …); empty is the host's.
    pub arch: String,
    pub cmake: String,
    /// `CMAKE_MAKE_PROGRAM`: make, mingw32-make, nmake or ninja.
    pub build_tool: String,
    pub c_compiler: String,
    pub cxx_compiler: String,
    pub debugger: String,
    /// A script (`.sh`, or `.bat` / `.cmd` on Windows) run before the toolchain's tools; the
    /// variables it sets reach CMake, the build, and the programs it runs. Empty = none.
    pub environment_file: String,
    /// The image a Docker toolchain's CMake, compilers and make are in (`ubuntu:24.04`).
    pub image: String,
    /// A Docker connection (Services tool window) by id; empty = the CLI's daemon.
    pub docker_connection: String,
    /// Extra `docker run` options (`--network host`, `-e CCACHE_DIR=/ccache`).
    pub run_options: String,
    /// Run as the image's user rather than the project folder's owner (Linux only).
    pub image_user: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ToolSettings {
    /// Executable to launch instead of the managed / `PATH` one; empty = auto-detect.
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct LanguageServerSettings {
    /// `false` keeps the server from starting for any language.
    pub enabled: bool,
    /// Executable to launch instead of the definition's; required for a server
    /// defined here (one with `languages`).
    pub command: String,
    /// Replaces the definition's arguments.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub args: Option<Vec<String>>,
    /// Added to the server's environment.
    pub env: BTreeMap<String, String>,
    /// Merged over the definition's `initializationOptions` (sent once at startup).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional, type = Option<specta_typescript::Unknown>)]
    pub initialization_options: Option<serde_json::Value>,
    /// Answers the server's `workspace/configuration` requests; changes are pushed
    /// with `workspace/didChangeConfiguration` without a restart.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional, type = Option<specta_typescript::Unknown>)]
    pub settings: Option<serde_json::Value>,
    /// Language ids a server defined here serves (`python`); empty for the servers
    /// of the language definitions.
    pub languages: Vec<String>,
    /// Files marking a workspace root for a server defined here (`pyproject.toml`).
    pub root_markers: Vec<String>,
    /// Replaces the definition's `features`: what the server is used for
    /// (`code-action`, `hover`, …); an empty list means everything.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub features: Option<Vec<String>>,
    /// Replaces the definition's `code-action-kinds` (`refactor`); an empty
    /// list keeps every kind.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub code_action_kinds: Option<Vec<String>>,
}

impl Default for LanguageServerSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            command: String::new(),
            args: None,
            env: BTreeMap::new(),
            initialization_options: None,
            settings: None,
            languages: Vec::new(),
            root_markers: Vec::new(),
            features: None,
            code_action_kinds: None,
        }
    }
}

impl LanguageServerSettings {
    /// A server defined in settings rather than by a language definition.
    pub fn is_custom(&self) -> bool {
        !self.languages.is_empty()
    }
}

impl Settings {
    /// The configured executable for `command`, if any (`~/` not yet expanded).
    pub fn tool_path(&self, command: &str) -> Option<&str> {
        self.tools.get(command).map(|t| t.path.trim()).filter(|p| !p.is_empty())
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            general: GeneralSettings::default(),
            appearance: AppearanceSettings::default(),
            editor: EditorSettings::default(),
            keymap: default_keymap().into(),
            files: FileSettings::default(),
            keymap_overrides: BTreeMap::new(),
            custom_keymaps: BTreeMap::new(),
            action_abbreviations: BTreeMap::new(),
            notifications: NotificationSettings::default(),
            proxy: ProxySettings::default(),
            languages: LanguagesSettings::default(),
            project_structure: ProjectStructureSettings::default(),
            vcs: VcsSettings::default(),
            build: BuildSettings::default(),
            console: ConsoleSettings::default(),
            debugger: DebuggerSettings::default(),
            run: RunSettings::default(),
            terminal: TerminalSettings::default(),
            external_diff: ExternalDiffSettings::default(),
            actions_on_save: ActionsOnSaveSettings::default(),
            external_tools: Vec::new(),
            tools: BTreeMap::new(),
            language_servers: BTreeMap::new(),
            tool_downloads: ToolDownloadSettings::default(),
            inspections: InspectionSettings::default(),
            spelling: SpellingSettings::default(),
            ssh: SshSettings::default(),
            docker: DockerCliSettings::default(),
            remote_development: RemoteDevelopmentSettings::default(),
            deployment: DeploymentSettings::default(),
            run_targets: Vec::new(),
            cmake: CMakeSettings::default(),
            toolchains: Vec::new(),
            agents: AgentSettings::default(),
            mcp_server: McpServerSettings::default(),
            agent_security: AgentSecuritySettings::default(),
            scopes: Vec::new(),
            json_schemas: Vec::new(),
            file_colors: FileColorSettings::default(),
            quick_lists: Vec::new(),
            database: DatabaseSettings::default(),
            settings_sync: SettingsSyncSettings::default(),
            mobile: MobileSettings::default(),
            web_server: WebServerSettings::default(),
            plugins: BTreeMap::new(),
        }
    }
}

/// IDEA's keymap for the OS (`src/platform/keymaps/`).
fn default_keymap() -> &'static str {
    if cfg!(target_os = "macos") { "intellij-macos" } else { "intellij-windows" }
}

/// The operating systems the settings file keeps an active keymap for.
pub const KEYMAP_OS: [&str; 3] = ["macos", "windows", "linux"];

/// This system's entry in the `keymap` table.
pub const HOST_KEYMAP_OS: &str = if cfg!(target_os = "macos") {
    "macos"
} else if cfg!(target_os = "windows") {
    "windows"
} else {
    "linux"
};

/// The file holds one id for every system, or an id per system (`keymap = { macos = "custom.x" }`),
/// so that a synced file doesn't switch the keymap of the others. A system without an entry has
/// its default.
fn keymap_for_host_os<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Value {
        Id(String),
        PerOs(BTreeMap<String, String>),
    }
    Ok(match Value::deserialize(d)? {
        Value::Id(id) => id,
        Value::PerOs(mut ids) => {
            ids.remove(HOST_KEYMAP_OS).filter(|id| !id.trim().is_empty()).unwrap_or_else(|| default_keymap().into())
        }
    })
}

/// A named set of files: `file:src//*.ts && !file:*.test.ts` (project-relative path patterns
/// joined with `||`, `&&`, `!` and parentheses).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct NamedScope {
    pub name: String,
    pub pattern: String,
}

/// A user-defined Quick List (Appearance & Behavior › Quick Lists).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct QuickList {
    pub id: String,
    pub name: String,
    pub description: String,
    /// Action ids in display order, or `"-"` for a separator.
    pub actions: Vec<String>,
}

/// A schema for the JSON and YAML files matching `files`; wins over a built-in SchemaStore mapping.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct JsonSchemaMapping {
    pub name: String,
    /// A URL, or a file path relative to the project.
    pub schema: String,
    /// Project-relative paths or glob patterns (`config/*.json`, `**/*.app.yaml`).
    pub files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FileColorSettings {
    pub enabled: bool,
    pub editor_tabs: bool,
    pub project_view: bool,
    /// Scope → colour; the first scope that holds a file gives its colour.
    pub colors: Vec<FileColor>,
}

impl Default for FileColorSettings {
    fn default() -> Self {
        let color = |scope: &str, color: &str| FileColor { scope: scope.into(), color: color.into() };
        Self {
            enabled: true,
            editor_tabs: true,
            project_view: true,
            colors: vec![color("Non-Project Files", "yellow"), color("Tests", "green")],
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FileColor {
    /// A built-in scope (`Tests`, `Production`, `Project Files`, `Non-Project Files`) or a
    /// `scopes` entry, by name.
    pub scope: String,
    /// A palette name (`blue`, `green`, `orange`, `rose`, `violet`, `yellow`, `gray`) or `#rrggbb`.
    pub color: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomKeymap {
    pub name: String,
    /// Bundled preset the keymap derives from, e.g. `intellij-macos`.
    pub parent: String,
    /// Action id → bindings on top of `parent`; an empty list unbinds.
    pub overrides: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GeneralSettings {
    pub reopen_last_project: bool,
    pub confirm_exit: bool,
    /// When on, the last window closes instead of showing the Welcome screen.
    pub close_without_welcome: bool,
    /// When on, closing a window drops its saved editor tabs, so they are not restored next time.
    pub close_tabs_with_window: bool,
    /// Where Open… puts a project while one is open: `ask` | `new` | `same` | `attach`.
    pub open_project_in: String,
    /// macOS: Next / Previous Window skip windows on other desktops (Spaces).
    pub cycle_windows_on_current_desktop: bool,
    /// What closing a remote development window does with its backend: `ask` | `keep` | `stop`.
    pub close_remote_window: String,
    /// Initial folder of the Open / Clone dialogs; empty = the OS default.
    pub default_project_directory: String,
    /// Save all files after `idle_seconds` without input.
    pub save_on_idle: bool,
    pub idle_seconds: u32,
    /// Hibernate background project tabs that have not been focused for `hibernate_inactive_tabs_minutes`.
    pub hibernate_inactive_tabs: bool,
    pub hibernate_inactive_tabs_minutes: u32,
    /// Stop the language servers of web projects that had no open file for `stop_idle_language_servers_minutes`.
    pub stop_idle_language_servers: bool,
    pub stop_idle_language_servers_minutes: u32,
    pub date_format: DateFormatSettings,
    /// File › Power Save Mode: no automatic popups (completion, parameter info,
    /// quick documentation) or background highlighting (usages, code vision).
    pub power_save_mode: bool,
    /// File › Rename Project… (project layer): the name shown for the project; empty = its folder name.
    pub project_name: String,
    /// Keep at most this many recent projects (grouped ones stay); 0 uses the default of 30.
    pub recent_projects_limit: u32,
    /// Where updates come from: `auto` (the CNB mirror for the Chinese UI, else GitHub) | `github` | `cnb`.
    pub update_source: String,
    /// `stable` | `nightly`; defaults to the running build's channel.
    pub update_channel: String,
    pub auto_check_updates: bool,
    /// System Settings › Updates › Plugins: announce the marketplace's newer versions of installed
    /// plugins. The daily marketplace read (revocations) happens either way.
    pub auto_check_plugin_updates: bool,
    /// Download those updates without asking; they are installed the next time OpenIDEA starts.
    pub auto_download_plugin_updates: bool,
    /// System Settings › Block background network requests: OpenIDEA itself connects only for what
    /// the user opened or started. The settings of the individual checks keep their values.
    pub block_background_requests: bool,
    /// System Settings › Updates: open the What's New page after the app starts a new version.
    pub show_whats_new_after_update: bool,
    /// The version the app last started with, so the first start after an update is recognisable.
    pub last_run_version: String,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            reopen_last_project: true,
            confirm_exit: true,
            close_without_welcome: false,
            close_tabs_with_window: false,
            open_project_in: "ask".into(),
            cycle_windows_on_current_desktop: false,
            close_remote_window: "ask".into(),
            default_project_directory: String::new(),
            save_on_idle: false,
            idle_seconds: 15,
            hibernate_inactive_tabs: false,
            hibernate_inactive_tabs_minutes: 30,
            stop_idle_language_servers: true,
            stop_idle_language_servers_minutes: 30,
            date_format: DateFormatSettings::default(),
            power_save_mode: false,
            project_name: String::new(),
            recent_projects_limit: 0,
            update_source: "auto".into(),
            update_channel: crate::updates::UpdateChannel::of_version(env!("CARGO_PKG_VERSION")).as_str().into(),
            auto_check_updates: true,
            auto_check_plugin_updates: true,
            auto_download_plugin_updates: false,
            block_background_requests: false,
            show_whats_new_after_update: true,
            last_run_version: String::new(),
        }
    }
}

/// System Settings › Date Formats (Git log, Local History, blame).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct DateFormatSettings {
    /// Use `pattern` / `use24_hour` instead of the system locale's format.
    pub override_system: bool,
    /// `dd`, `MM`, `MMM`, `yy`, `yyyy` placeholders.
    pub pattern: String,
    pub use24_hour: bool,
    /// "Today", "Yesterday", "5 min ago".
    pub pretty: bool,
}

impl Default for DateFormatSettings {
    fn default() -> Self {
        Self { override_system: false, pattern: "dd.MM.yyyy".into(), use24_hour: true, pretty: true }
    }
}

/// Notifications page: global switches and the per-group display type.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationSettings {
    pub balloons: bool,
    pub sound: bool,
    /// Sounds of agent events, whatever `sound` and the popup type of their group say.
    pub agent_sounds: AgentSoundSettings,
    /// Mirror balloon notifications to the OS when no OpenIDEA window is focused.
    #[serde(default = "default_true")]
    pub system_notifications: bool,
    /// Flash the taskbar or Dock icon when an agent waits for an answer and no OpenIDEA window is focused.
    #[serde(default = "default_true")]
    pub flash_taskbar_on_agent_request: bool,
    /// Show the number of agent tasks waiting for the user on the app's icon (macOS: the Dock icon).
    #[serde(default = "default_true")]
    pub show_agent_tasks_on_app_icon: bool,
    /// Terminal command completions (#3712): `off` | `longRunning` | `all`.
    pub terminal_completion: String,
    /// `longRunning`: the run time a finished command must reach, in seconds.
    pub terminal_threshold_seconds: u32,
    /// Group id → display; groups not listed use their default.
    pub groups: BTreeMap<String, NotificationGroupSettings>,
    /// Notifications muted via "Don't Show Again" (Settings › Notifications).
    #[serde(default)]
    pub muted: Vec<MutedNotification>,
}

fn default_true() -> bool {
    true
}

fn default_terminal_completion() -> String {
    "longRunning".to_owned()
}

fn default_terminal_threshold_seconds() -> u32 {
    10
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            balloons: true,
            sound: false,
            agent_sounds: AgentSoundSettings::default(),
            system_notifications: true,
            flash_taskbar_on_agent_request: true,
            show_agent_tasks_on_app_icon: true,
            terminal_completion: default_terminal_completion(),
            terminal_threshold_seconds: default_terminal_threshold_seconds(),
            groups: BTreeMap::new(),
            muted: Vec::new(),
        }
    }
}

/// `none` | `chime` | `doubleChime` | `rising` | `falling` for each event that raises an agent notification.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentSoundSettings {
    pub finished: String,
    /// The agent waits for an answer.
    pub input: String,
    pub failed: String,
}

impl Default for AgentSoundSettings {
    fn default() -> Self {
        Self { finished: "none".into(), input: "none".into(), failed: "none".into() }
    }
}

/// A notification muted with "Don't Show Again": matched by `id` (its key, else its title), listed
/// by `title` (a catalog key unless `verbatim`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct MutedNotification {
    pub id: String,
    pub title: String,
    pub verbatim: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationGroupSettings {
    /// `balloon` | `sticky` | `none`
    pub display: String,
    /// Also list it in the Notifications tool window.
    pub log: bool,
}

impl Default for NotificationGroupSettings {
    fn default() -> Self {
        Self { display: "balloon".into(), log: true }
    }
}

/// Where the Navigation Bar (the file path breadcrumbs) is shown. Mirrors
/// IDEA's `View | Appearance | Navigation Bar` (Top / Status Bar / Don't show).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NavigationBarPosition {
    /// Above the editor, below the main menu / toolbar.
    Top,
    /// In the footer, next to the status bar widgets — the default, matching
    /// where the bar lived before the three-state choice existed.
    #[default]
    StatusBar,
    /// Not shown at all.
    Hidden,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AppearanceSettings {
    /// A built-in theme id (`light`, `dark`, `dark-hc`, …), `system` (legacy
    /// "Sync with OS"), or a plugin's theme: `plugin:<plugin-id>/<theme-id>`.
    #[serde(deserialize_with = "theme_id")]
    #[specta(type = String)]
    pub theme: String,
    pub accent: String,
    pub ui_font_size: f32,
    pub locale: String,
    /// Follow the OS light/dark mode with the preferred themes below.
    pub sync_with_os: bool,
    #[serde(deserialize_with = "theme_id")]
    #[specta(type = String)]
    pub preferred_light_theme: String,
    #[serde(deserialize_with = "theme_id")]
    #[specta(type = String)]
    pub preferred_dark_theme: String,
    /// A plugin's file icon theme (`<plugin-id>/<theme-id>`); empty = the built-in icons.
    pub file_icon_theme: String,
    pub file_icon_theme_options: BTreeMap<String, FileIconThemeOptions>,
    /// IDE zoom in percent (50–300).
    pub zoom: u32,
    /// Apply `ui_font_family` / `ui_font_size` (otherwise the theme's).
    pub use_custom_font: bool,
    pub ui_font_family: String,
    /// Font tried when `ui_font_family` lacks a glyph; empty = none.
    pub ui_font_fallback: String,
    pub contrast_scrollbars: bool,
    /// Adjust colours for red-green vision deficiency.
    pub red_green_vision: bool,
    /// Turn off animations and transitions (also on when the OS asks for reduced motion).
    pub reduce_motion: bool,
    pub different_tool_window_background: bool,
    pub compact_mode: bool,
    /// IDEA "Use smaller indents in trees": tool window trees indent less per level.
    pub small_tree_indents: bool,
    /// Trees that opt in (the Project view) keep the folders containing the top row pinned while scrolling.
    pub tree_sticky_scroll: bool,
    /// Most folders the sticky stack holds (1-20).
    pub tree_sticky_scroll_max_rows: u8,
    /// Linux: WebKit animates each mouse wheel step
    pub smooth_scrolling: bool,
    /// macOS: how far a step of a notched mouse wheel scrolls, in percent (10–400) of the system's distance.
    pub mouse_wheel_speed: u16,
    pub full_path_in_title: bool,
    /// Project tabs of a window group take the width of their names instead of sharing the row.
    pub project_tabs_fit_names: bool,
    pub project_colors_in_toolbar: bool,
    /// Spread the project colour across the toolbar instead of centring it on the project icon.
    pub project_color_full_width: bool,
    /// Strength of the project colour tint in the window header, in percent (10–70).
    pub project_color_strength: u8,
    pub dnd_with_alt_only: bool,
    pub menu_icons: bool,
    /// `hamburger` | `merged` | `toolbar` (a separate row): main menu presentation in the frameless title bar.
    pub main_menu_style: String,
    /// A lone Alt press focuses or opens the main menu (IDEA `ide.windows.main.menu.focus.on.alt`).
    pub main_menu_alt: bool,
    pub menu_mnemonics: bool,
    /// Settings open in a native window of their own (IDEA parity); off opens them
    /// as a dialog inside the project window, which needs no new webview.
    pub settings_in_separate_window: bool,
    /// `subpixel` | `greyscale` | `none`
    pub ide_antialiasing: String,
    pub editor_antialiasing: String,
    pub show_tool_window_bars: bool,
    pub show_tool_window_names: bool,
    pub show_tool_window_badges: bool,
    pub widescreen_tool_windows: bool,
    /// Each tool window keeps its own size; off, the windows of a side share one.
    pub remember_tool_window_sizes: bool,
    /// Tool window shortcuts hide an open unfocused window right away instead of focusing it first.
    pub toggle_tool_windows_on_shortcut: bool,
    /// Stripe buttons offer "Open In": a tool window's panel can open in another area than its button's.
    pub tool_window_open_in: bool,
    /// View › Appearance › Toolbar; hidden leaves IDEA's compact window header.
    pub show_main_toolbar: bool,
    pub show_status_bar: bool,
    /// The tab bar switching between open project windows; off hides it in every window.
    pub show_project_tabs: bool,
    /// The project window switcher in the left sidebar; opt-in, so it starts off.
    pub show_project_window_rail: bool,
    /// View › Appearance › Navigation Bar: the file path breadcrumbs, shown in
    /// the status bar by default, above the editor, or not at all.
    pub navigation_bar: NavigationBarPosition,
    /// Status bar widgets shown (`true`) or hidden (`false`) by the user
    /// (status bar context menu); widgets not listed use their default.
    pub status_bar_widgets: BTreeMap<String, bool>,
    /// Customize Main Toolbar; `None` = the default toolbar.
    pub main_toolbar: Option<MainToolbarSettings>,
    /// Appearance › Background Image: an image shown through the IDE window.
    pub background_image: BackgroundImageSettings,
    /// Translucent, blurred surfaces over the background image. `None` follows the
    /// selected theme: its `glass` defaults, or off.
    pub glass: Option<GlassSettings>,
    /// Appearance › Presentation Assistant: the name and shortcut of each action run.
    pub presentation_assistant: PresentationAssistantSettings,
}

/// Appearance › Glass: translucent, blurred surfaces that let the background image show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GlassSettings {
    pub enabled: bool,
    /// Percent, 0–100: how opaque the workbench surfaces stay (100 is opaque).
    pub ui_solidity: u8,
    /// Percent, 0–100: how opaque menus, popups and dialogs stay.
    pub popup_solidity: u8,
    /// Blur radius in pixels, 0–40.
    pub blur: u8,
    /// Percent, 100–300.
    pub saturation: u16,
}

impl Default for GlassSettings {
    fn default() -> Self {
        Self { enabled: false, ui_solidity: 30, popup_solidity: 50, blur: 24, saturation: 180 }
    }
}

/// Appearance › Presentation Assistant: shows the name and shortcut of each action the user runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct PresentationAssistantSettings {
    pub enabled: bool,
    /// `small` | `medium` | `large`.
    pub size: String,
    /// How long each popup stays, in seconds.
    pub duration_seconds: u32,
    /// `top-left`, `top`, `top-right`, `bottom-left`, `bottom` or `bottom-right` of the window.
    pub position: String,
    /// Also show the shortcut of the other platform's keymap (macOS ⇄ Windows/Linux).
    pub alternate_keymap: bool,
}

impl Default for PresentationAssistantSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            size: "medium".into(),
            duration_seconds: 4,
            position: "bottom".into(),
            alternate_keymap: false,
        }
    }
}

/// Appearance › Background Image. An empty `path` shows no image.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct BackgroundImageSettings {
    pub path: String,
    /// Percent, 0–100.
    pub opacity: u8,
    /// `scale` (cover the window) | `plain` (original size) | `tile`.
    pub fill: String,
    /// Where the image is anchored: `center`, `top-left`, `top`, `top-right`, `left`, `right`,
    /// `bottom-left`, `bottom`, `bottom-right`.
    pub anchor: String,
    /// `surfaces` (the editor and tool windows) | `window` (the whole window).
    pub scope: String,
}

impl Default for BackgroundImageSettings {
    fn default() -> Self {
        Self {
            path: String::new(),
            opacity: 15,
            fill: "scale".into(),
            anchor: "center".into(),
            scope: "surfaces".into(),
        }
    }
}

/// Main toolbar entries per side, in order: title widget ids (`project`,
/// `vcs.branch`…) or `action:<id>`. Widgets in neither list nor `hidden`
/// (registered later) keep their default place.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FileIconThemeOptions {
    pub groups: BTreeMap<String, bool>,
    pub choices: BTreeMap<String, String>,
    pub hide_files: bool,
    pub hide_folders: bool,
    pub hollow_folders: bool,
    pub hide_ui_icons: bool,
    pub hide_psi_icons: bool,
    pub file_icons_for_code: bool,
    pub monochrome: Option<String>,
    pub saturation: Option<u8>,
    pub opacity: Option<u8>,
    pub icon_size: Option<u8>,
    pub row_height: Option<u8>,
    pub accent: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct MainToolbarSettings {
    pub left: Vec<String>,
    /// Centred in the toolbar (between the other two groups when they leave too little room).
    pub center: Vec<String>,
    pub right: Vec<String>,
    /// Widgets the user removed.
    pub hidden: Vec<String>,
    /// Icons the user chose, by entry: a built-in icon name or the path of an SVG or PNG file.
    pub icons: BTreeMap<String, String>,
}

/// IDEA's antialiasing default: Subpixel (ClearType) on Windows, Greyscale elsewhere.
fn default_antialiasing() -> String {
    if cfg!(target_os = "windows") { "subpixel".into() } else { "greyscale".into() }
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: "light".into(),
            accent: "#3871e1".into(),
            ui_font_size: 13.0,
            locale: "en".into(),
            sync_with_os: false,
            preferred_light_theme: "light".into(),
            preferred_dark_theme: "dark".into(),
            file_icon_theme: String::new(),
            file_icon_theme_options: BTreeMap::new(),
            zoom: 100,
            use_custom_font: false,
            ui_font_family: "Inter".into(),
            ui_font_fallback: String::new(),
            contrast_scrollbars: false,
            red_green_vision: false,
            reduce_motion: false,
            different_tool_window_background: false,
            compact_mode: false,
            small_tree_indents: false,
            tree_sticky_scroll: false,
            tree_sticky_scroll_max_rows: 5,
            smooth_scrolling: true,
            mouse_wheel_speed: 100,
            full_path_in_title: false,
            project_tabs_fit_names: false,
            project_colors_in_toolbar: true,
            project_color_full_width: false,
            project_color_strength: 22,
            dnd_with_alt_only: false,
            menu_icons: true,
            main_menu_style: "hamburger".into(),
            main_menu_alt: true,
            menu_mnemonics: true,
            settings_in_separate_window: true,
            ide_antialiasing: default_antialiasing(),
            editor_antialiasing: default_antialiasing(),
            show_tool_window_bars: true,
            show_tool_window_names: false,
            show_tool_window_badges: true,
            widescreen_tool_windows: false,
            remember_tool_window_sizes: false,
            toggle_tool_windows_on_shortcut: false,
            tool_window_open_in: false,
            show_main_toolbar: true,
            show_status_bar: true,
            show_project_tabs: true,
            show_project_window_rail: false,
            navigation_bar: NavigationBarPosition::StatusBar,
            status_bar_widgets: BTreeMap::new(),
            main_toolbar: None,
            background_image: BackgroundImageSettings::default(),
            glass: None,
            presentation_assistant: PresentationAssistantSettings::default(),
        }
    }
}

/// Imported editor colour scheme on top of a built-in base.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomColorScheme {
    pub name: String,
    pub parent: String,
    pub attributes: BTreeMap<String, TextAttributesOverride>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorSettings {
    pub font_family: String,
    pub font_size: f32,
    /// Largest document (in MiB) eligible for syntax analysis and language-server features.
    #[serde(deserialize_with = "code_insight_limit_mb")]
    #[specta(type = u8)]
    pub max_code_insight_file_size_mb: u8,
    /// In pixels.
    pub line_height: f32,
    /// Line height as a multiple of the font's own height, as in IntelliJ IDEA: Settings keeps
    /// `line_height` at it when the font changes. `0`: `line_height` was set in pixels.
    pub line_spacing: f32,
    pub tab_size: u32,
    pub insert_spaces: bool,
    pub soft_wrap: bool,
    pub show_whitespace: bool,
    pub inlay_hints: bool,
    pub sticky_scroll: bool,
    pub format_on_save: bool,
    /// Editor colour scheme id; `theme-default` follows the IDE theme.
    pub color_scheme: String,
    /// Imported editor schemes, stored in user settings.
    pub custom_schemes: BTreeMap<String, CustomColorScheme>,
    /// Color Scheme edits: scheme id → attribute id → override.
    pub color_overrides: BTreeMap<String, BTreeMap<String, TextAttributesOverride>>,
    /// Color Scheme › Language Defaults › Semantic highlighting: local variables and
    /// parameters get a colour derived from their name (IDEA's rainbow identifiers).
    pub semantic_highlighting: bool,
    /// Color Scheme › Language Defaults › Dim inactive preprocessor code: grey out the
    /// `#if`/`#ifdef` branches clangd reports as inactive (C and C++).
    pub dim_inactive_code: bool,
    /// Docstring markup format whose tags and keywords the Python editor highlights
    /// (`plain`, `rest`, `epytext`, `google`, `numpy`).
    pub docstring_format: String,
    /// Settings › Python › Docstrings › Insert type placeholders in the documentation comment
    /// stub: write the signature's parameter and return annotations into the docstring stub.
    /// Off by default: the annotation in the signature already says the type.
    pub docstring_type_placeholders: bool,
    /// Color Scheme › Language Defaults › Rainbow brackets: `()`, `[]`, `{}` coloured by depth.
    pub rainbow_brackets: bool,
    /// The bracket kinds rainbow brackets colour.
    pub rainbow_bracket_kinds: RainbowBracketKinds,
    /// Colours the rainbow bracket depth cycles through (2–5).
    pub rainbow_bracket_colors: u32,
    pub ligatures: bool,
    /// Editor › Font and Tools › Terminal › Font: the font pickers list only monospaced fonts.
    pub only_monospaced_fonts: bool,
    /// Fallback font for glyphs the main font lacks; empty = none.
    pub fallback_font: String,
    /// Typography Settings › Main font weight (CSS 100–900), as IDEA.
    pub font_weight: u16,
    /// Typography Settings › Bold font weight: wherever the editor renders bold.
    pub bold_font_weight: u16,
    /// Editor › Font › Round character width to whole pixels (IDEA's integer font metrics).
    pub whole_pixel_width: bool,
    pub general: EditorGeneralSettings,
    pub appearance: EditorAppearanceSettings,
    pub breadcrumbs: BreadcrumbsSettings,
    pub completion: CompletionSettings,
    pub auto_import: AutoImportSettings,
    pub folding: FoldingSettings,
    pub tabs: EditorTabsSettings,
    pub smart_keys: SmartKeysSettings,
    pub code_editing: CodeEditingSettings,
    pub inlay: InlayHintsSettings,
    pub inline_completion: InlineCompletionSettings,
    /// Gutter icon groups turned off (`run`, `breakpoints`, `bookmarks`, `vcs`, `blame`).
    pub gutter_icons_disabled: Vec<String>,
    /// Opt-in gutter icon groups (off by default, `lambda`) turned on.
    pub gutter_icons_enabled: Vec<String>,
    pub show_gutter_icons: bool,
    pub code_style: CodeStyleSettings,
    pub encodings: EncodingSettings,
}

pub const DEFAULT_CODE_INSIGHT_LIMIT_MB: u8 = 5;
pub const MAX_CODE_INSIGHT_LIMIT_MB: u8 = 50;

fn code_insight_limit_mb<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_u64()
        .and_then(|n| u8::try_from(n).ok())
        .filter(|n| (1..=MAX_CODE_INSIGHT_LIMIT_MB).contains(n))
        .unwrap_or(DEFAULT_CODE_INSIGHT_LIMIT_MB))
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            font_family: "JetBrains Mono".into(),
            font_size: 13.0,
            max_code_insight_file_size_mb: DEFAULT_CODE_INSIGHT_LIMIT_MB,
            line_height: 22.0,
            line_spacing: 0.0,
            tab_size: 4,
            insert_spaces: true,
            soft_wrap: true,
            show_whitespace: false,
            inlay_hints: true,
            sticky_scroll: true,
            format_on_save: false,
            color_scheme: "theme-default".into(),
            color_overrides: BTreeMap::new(),
            custom_schemes: BTreeMap::new(),
            semantic_highlighting: false,
            dim_inactive_code: true,
            docstring_format: "rest".into(),
            docstring_type_placeholders: false,
            rainbow_brackets: false,
            rainbow_bracket_kinds: RainbowBracketKinds::default(),
            rainbow_bracket_colors: 3,
            ligatures: false,
            only_monospaced_fonts: true,
            fallback_font: String::new(),
            font_weight: 400,
            bold_font_weight: 700,
            whole_pixel_width: false,
            general: EditorGeneralSettings::default(),
            appearance: EditorAppearanceSettings::default(),
            breadcrumbs: BreadcrumbsSettings::default(),
            completion: CompletionSettings::default(),
            auto_import: AutoImportSettings::default(),
            folding: FoldingSettings::default(),
            tabs: EditorTabsSettings::default(),
            smart_keys: SmartKeysSettings::default(),
            code_editing: CodeEditingSettings::default(),
            inlay: InlayHintsSettings::default(),
            inline_completion: InlineCompletionSettings::default(),
            gutter_icons_disabled: Vec::new(),
            gutter_icons_enabled: Vec::new(),
            show_gutter_icons: true,
            code_style: CodeStyleSettings::default(),
            encodings: EncodingSettings::default(),
        }
    }
}

/// Color Scheme › Language Defaults › Rainbow brackets: which delimiters are coloured.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct RainbowBracketKinds {
    pub round: bool,
    pub square: bool,
    pub curly: bool,
    /// Type argument / parameter delimiters and markup tags, where the syntax tree marks them.
    pub angle: bool,
}

impl Default for RainbowBracketKinds {
    fn default() -> Self {
        Self { round: true, square: true, curly: true, angle: false }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FileSettings {
    /// Save on focus loss / tab switch, like IDEA.
    pub auto_save: bool,
    /// Re-check open files against disk when the IDE window gains focus.
    pub sync_on_focus: bool,
    pub exclude: Vec<String>,
    /// Ignored Files and Folders: name patterns hidden everywhere; see [`crate::ignored`].
    pub ignored_names: Vec<String>,
    pub trim_trailing_whitespace: bool,
    pub ensure_final_newline: bool,
    /// Local History keeps changes from this many working days (days with changes), like IDEA.
    pub local_history_days: u32,
    /// Upper bound for a project's Local History in MB; the oldest revisions go first.
    pub local_history_max_mb: u32,
    /// File Types › Recognized File Types: the user's changes, by language id.
    pub file_types: BTreeMap<String, FileTypeAssociation>,
    /// File types the user defined, by language id; their patterns are in `file_types`.
    pub custom_file_types: BTreeMap<String, CustomFileType>,
    /// Override File Type: file (project-relative and `/`-separated, or absolute) → language id.
    pub file_type_overrides: BTreeMap<String, String>,
    /// File Types › Files opened in associated applications: file-name patterns
    /// (`*.xlsx`) opened with the system application instead of an editor.
    pub associated_applications: Vec<String>,
    /// Compose detection choices, keyed by project-relative file path.
    pub compose_file_overrides: BTreeMap<String, ComposeFileOverride>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ComposeFileOverride {
    Kept,
    Excluded,
}

/// One language's file name and hashbang patterns on top of its definition.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FileTypeAssociation {
    /// Added file name patterns: `*.foo`, `Jenkinsfile`, `Dockerfile.*` (`*` and `?` wildcards).
    pub patterns: Vec<String>,
    /// Patterns of the definition (`*.ext`, file names) the user removed.
    pub removed_patterns: Vec<String>,
    /// Interpreters run by a `#!` first line, e.g. `node` for `#!/usr/bin/env node`.
    pub hashbangs: Vec<String>,
}

/// A user-defined file type: highlighting by words and comment delimiters, without a language server.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomFileType {
    pub name: String,
    pub line_comment: String,
    /// Block comments need both delimiters.
    pub block_comment_start: String,
    pub block_comment_end: String,
    /// Up to four keyword groups, each with its own colour.
    pub keywords: Vec<Vec<String>>,
    pub ignore_case: bool,
}

impl Default for FileSettings {
    fn default() -> Self {
        Self {
            auto_save: true,
            sync_on_focus: true,
            exclude: vec!["**/.git".into(), "**/node_modules".into(), "**/target".into()],
            ignored_names: crate::ignored::DEFAULT_IGNORED_NAMES.iter().map(|s| (*s).into()).collect(),
            trim_trailing_whitespace: true,
            ensure_final_newline: false,
            local_history_days: 5,
            local_history_max_mb: 512,
            file_types: BTreeMap::new(),
            custom_file_types: BTreeMap::new(),
            file_type_overrides: BTreeMap::new(),
            associated_applications: vec![
                "*.xlsx".into(),
                "*.xls".into(),
                "*.docx".into(),
                "*.doc".into(),
                "*.pptx".into(),
                "*.ppt".into(),
                "*.pdf".into(),
            ],
            compose_file_overrides: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct LanguagesSettings {
    /// User-registered installations by SDK kind. JDK and Python keep their existing lists.
    pub sdks: BTreeMap<String, Vec<String>>,
    /// Explicit plugin formatter, by language id. Empty entries use the normal formatter policy.
    pub plugin_formatters: BTreeMap<String, String>,
    pub python: PythonSettings,
    pub node: NodeSettings,
    pub php: PhpSettings,
    pub rust: RustSettings,
    pub go: GoSettings,
    pub typescript: TypeScriptSettings,
    pub prettier: ExternalFormatterSettings,
    pub oxfmt: ExternalFormatterSettings,
    pub biome: ExternalFormatterSettings,
    /// dprint formats every file its configuration covers: `languages` is unused.
    pub dprint: ExternalFormatterSettings,
    pub ruff: ExternalFormatterSettings,
    pub black: ExternalFormatterSettings,
    pub java: JavaSettings,
    pub ruby: RubySettings,
    pub markdown: MarkdownSettings,
    pub arduino: ArduinoSettings,
    pub zig: ZigSettings,
    pub flutter: FlutterSettings,
    pub swift: SwiftSettings,
    pub android: AndroidSettings,
    pub unity: UnitySettings,
    /// Build Tools › sbt.
    pub sbt: SbtSettings,
}

impl Default for LanguagesSettings {
    fn default() -> Self {
        Self {
            sdks: BTreeMap::new(),
            plugin_formatters: BTreeMap::new(),
            python: PythonSettings::default(),
            node: NodeSettings::default(),
            php: PhpSettings::default(),
            rust: RustSettings::default(),
            go: GoSettings::default(),
            typescript: TypeScriptSettings::default(),
            prettier: ExternalFormatterSettings::default(),
            oxfmt: ExternalFormatterSettings::default(),
            biome: ExternalFormatterSettings {
                languages: BIOME_LANGUAGES.iter().map(|&l| l.into()).collect(),
                ..ExternalFormatterSettings::default()
            },
            dprint: ExternalFormatterSettings { languages: Vec::new(), ..ExternalFormatterSettings::default() },
            ruff: ExternalFormatterSettings {
                languages: vec!["python".into()],
                ..ExternalFormatterSettings::default()
            },
            black: ExternalFormatterSettings {
                languages: vec!["python".into()],
                ..ExternalFormatterSettings::default()
            },
            java: JavaSettings::default(),
            ruby: RubySettings::default(),
            markdown: MarkdownSettings::default(),
            arduino: ArduinoSettings::default(),
            zig: ZigSettings::default(),
            flutter: FlutterSettings::default(),
            swift: SwiftSettings::default(),
            android: AndroidSettings::default(),
            unity: UnitySettings::default(),
            sbt: SbtSettings::default(),
        }
    }
}

/// Arduino tool discovery paths and default board FQBN, configured in `settings.toml`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ArduinoSettings {
    pub cli: String,
    pub clangd: String,
    pub language_server: String,
    pub cli_config: String,
    pub fqbn: String,
}

/// Languages & Frameworks › Markdown. Like IDEA's, it is application-level only.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct MarkdownSettings {
    /// Initial layout mode when opening or restoring a Markdown tab (`remember` uses the last chosen mode).
    pub default_view_mode: MarkdownDefaultViewMode,
    pub preview_layout: MarkdownPreviewLayout,
    /// Preview (and notebook Markdown cell) font size in px; unset follows the editor font size.
    pub preview_font_size: Option<u32>,
    /// How single newlines inside a paragraph are rendered in the Markdown preview.
    pub soft_line_breaks: MarkdownSoftLineBreaks,
    /// Whether `.mdx` previews ask before running JSX components/imports, run automatically in
    /// trusted projects, or stay in static safe mode.
    pub mdx_execution: MdxExecutionPolicy,
    /// "Detect commands that can be run right from Markdown files": gutter run icons on
    /// shell code blocks and on command lines in code blocks.
    pub run_commands: bool,
    /// Where those commands run; unset asks when the project and the file's folder differ.
    pub command_directory: Option<MarkdownCommandDirectory>,
}

impl Default for MarkdownSettings {
    fn default() -> Self {
        Self {
            default_view_mode: MarkdownDefaultViewMode::default(),
            preview_layout: MarkdownPreviewLayout::default(),
            preview_font_size: None,
            soft_line_breaks: MarkdownSoftLineBreaks::default(),
            mdx_execution: MdxExecutionPolicy::default(),
            run_commands: true,
            command_directory: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MarkdownDefaultViewMode {
    /// Remember the last layout mode chosen in a Markdown tab.
    #[default]
    Remember,
    /// Always open Markdown tabs in Editor Only mode.
    Editor,
    /// Always open Markdown tabs in Live Preview mode (MDX falls back to Editor and Preview).
    Live,
    /// Always open Markdown tabs in Editor and Preview mode.
    Split,
    /// Always open Markdown tabs in Preview Only mode.
    Preview,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MarkdownSoftLineBreaks {
    /// Standard Markdown: a single newline collapses into a space.
    #[default]
    Standard,
    /// Render each single newline inside a paragraph as a line break (`<br>`).
    Break,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MdxExecutionPolicy {
    #[default]
    Ask,
    Trusted,
    Off,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MarkdownPreviewLayout {
    #[default]
    SideBySide,
    Stacked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum MarkdownCommandDirectory {
    /// The project's root folder.
    Project,
    /// The Markdown file's parent folder.
    File,
}

impl LanguagesSettings {
    pub fn formatter(&self, tool: ExternalFormatter) -> &ExternalFormatterSettings {
        match tool {
            ExternalFormatter::Prettier => &self.prettier,
            ExternalFormatter::Oxfmt => &self.oxfmt,
            ExternalFormatter::Biome => &self.biome,
            ExternalFormatter::Dprint => &self.dprint,
            ExternalFormatter::Ruff => &self.ruff,
            ExternalFormatter::Black => &self.black,
        }
    }
}

/// A formatter that runs outside the language servers, with its own settings group.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum ExternalFormatter {
    Prettier,
    Oxfmt,
    Biome,
    Dprint,
    Ruff,
    Black,
}

impl ExternalFormatter {
    /// The name of the tool in the tool registry.
    pub fn name(self) -> &'static str {
        match self {
            Self::Prettier => "prettier",
            Self::Oxfmt => "oxfmt",
            Self::Biome => "biome",
            Self::Dprint => "dprint",
            Self::Ruff => "ruff",
            Self::Black => "black",
        }
    }
}

/// The languages Biome formats (of those Prettier formats).
pub const BIOME_LANGUAGES: [&str; 8] =
    ["css", "graphql", "javascript", "javascriptreact", "typescript", "typescriptreact", "json", "jsonc"];

/// An external formatter (Prettier, oxfmt, Biome, dprint, Ruff, Black) and the languages it formats.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ExternalFormatterSettings {
    /// Empty path: project node_modules (Prettier/oxfmt/Biome/dprint), managed installation, then PATH.
    pub path: String,
    /// Ruff only: directory containing its configuration, or a configuration file.
    pub configuration_directory: String,
    pub languages: Vec<String>,
    /// Prefer this formatter even when a language server offers formatting.
    pub prefer: bool,
    pub run_on_save: bool,
    /// Ruff only: apply safe lint fixes (`ruff check --fix-only`) on save, independently of formatting.
    pub fix_on_save: bool,
}

impl Default for ExternalFormatterSettings {
    fn default() -> Self {
        Self {
            path: String::new(),
            configuration_directory: String::new(),
            languages: [
                "markdown",
                "yaml",
                "css",
                "scss",
                "less",
                "html",
                "graphql",
                "javascript",
                "javascriptreact",
                "typescript",
                "typescriptreact",
                "json",
                "jsonc",
                "vue",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            prefer: false,
            run_on_save: false,
            fix_on_save: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct PythonSettings {
    /// Project interpreter executable; empty = auto-detect (project venv, else `python3`);
    /// `target:<run-target-id>` = the Python of a Docker or Compose run target.
    pub interpreter: String,
    /// Activate the interpreter's virtualenv in new terminal sessions.
    pub activate_virtualenv: bool,
    /// Interpreters the user added to Settings › Python › All Interpreters (executable paths).
    /// Detection contributes the rest; `hidden_interpreters` removes some of them.
    pub interpreters: Vec<String>,
    /// Interpreters the user removed from that list, as executable paths: detection does
    /// not list them again.
    pub hidden_interpreters: Vec<String>,
    /// Hide interpreters that belong to another project (a virtualenv inside its folder).
    pub hide_other_project_interpreters: bool,
    /// Show each interpreter's path under its name on the interpreters page.
    pub show_interpreter_paths: bool,
    /// Folders the user added to an interpreter's `sys.path` (All Interpreters › Show Paths),
    /// by interpreter executable; absolute or `~/`.
    pub interpreter_paths: BTreeMap<String, Vec<String>>,
    /// Default test runner (Settings › Python › Testing): `auto` (pytest when the project uses
    /// it, else unittest), `pytest` or `unittest`.
    pub test_runner: String,
    /// What Profile runs Python under (Settings › Python › Profiler): `auto` (yappi when the
    /// interpreter can import it, else py-spy where it is installed and samples without root, else
    /// cProfile), `cprofile`, `py-spy` or `yappi`.
    pub profiler: String,
    /// Show matplotlib figures of Python runs in the Plots tool window (the IDE sets `MPLBACKEND`
    /// unless the run sets it); off: matplotlib's own window.
    pub show_plots_in_tool_window: bool,
    /// Run the Python Console in IPython when the interpreter has it installed; off: a plain interpreter.
    pub use_ipython: bool,
}

impl Default for PythonSettings {
    fn default() -> Self {
        Self {
            interpreter: String::new(),
            activate_virtualenv: true,
            interpreters: Vec::new(),
            hidden_interpreters: Vec::new(),
            hide_other_project_interpreters: false,
            show_interpreter_paths: true,
            interpreter_paths: BTreeMap::new(),
            test_runner: "auto".into(),
            profiler: "auto".into(),
            show_plots_in_tool_window: true,
            use_ipython: true,
        }
    }
}

impl PythonSettings {
    /// What `interpreter` starts with when the project interpreter is a run target's.
    pub const TARGET_PREFIX: &str = "target:";

    /// The run target whose Python is the project interpreter (`target:<id>`), if one is.
    pub fn run_target(&self) -> Option<&str> {
        let id = self.interpreter.trim().strip_prefix(Self::TARGET_PREFIX)?.trim();
        (!id.is_empty()).then_some(id)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct PhpSettings {
    /// `php` CLI executable; empty = the one on `PATH`.
    pub interpreter: String,
    /// Run PHP/Composer or Node/package-manager commands in this target; empty = project default, `local` = local.
    pub run_target: String,
    /// PHP version the language server checks the code against (`7.4`); empty = from
    /// `composer.json` (`config.platform.php`, else the lowest version `require.php` allows).
    pub language_level: String,
    /// Folders outside the project whose code the language server indexes too (a platform a
    /// module extends); absolute, `~/`, or relative to the project.
    pub include_paths: Vec<String>,
    /// Intelephense stub sets loaded on top of its defaults and the `ext-*` entries of
    /// `composer.json` (`wordpress`).
    pub stubs: Vec<String>,
    /// `composer.json` file (or its folder) used for the Composer install check, Auto PHP
    /// language level, and Intelephense `ext-*` stubs; empty = automatic discovery. Absolute,
    /// `~/`, or relative to the project.
    pub composer_json: String,
    /// PHPStan configuration file for checking saved files; empty = the `phpstan.neon`,
    /// `phpstan.neon.dist` or `phpstan.dist.neon` PHPStan finds in the project root. Absolute,
    /// `~/`, or relative to the project.
    pub phpstan_config: String,
    /// Laravel Pint configuration file for Reformat Code; empty = the `pint.json` beside the
    /// `vendor` folder of `vendor/bin/pint`. Absolute, `~/`, or relative to the project.
    pub pint_config: String,
    /// What Reformat Code formats PHP files with.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = PhpFormatterChoice)]
    pub formatter: PhpFormatterChoice,
}

/// The formatter of PHP files. `Auto`: PHP-CS-Fixer when the project has its configuration, else
/// Laravel Pint when it has `pint.json`, else the language server.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PhpFormatterChoice {
    #[default]
    Auto,
    PhpCsFixer,
    Pint,
    LanguageServer,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct RubySettings {
    /// Project interpreter executable; empty = auto-detect (`.ruby-version`, mise / asdf, else `ruby` on PATH).
    pub interpreter: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct NodeSettings {
    /// `node` executable; empty = the one on `PATH`.
    pub interpreter: String,
    /// Run PHP/Composer or Node/package-manager commands in this target; empty = project default, `local` = local.
    pub run_target: String,
    /// `npm` | `pnpm` | `yarn`; empty = detect from the lock file / `packageManager`.
    pub package_manager: String,
    /// Runtime for running JavaScript / TypeScript files: `node` | `bun` | `deno`; empty = from the
    /// project (`deno.json` → Deno, `bun.lock` → Bun, else Node.js).
    pub runtime: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct RustSettings {
    /// Directory holding `cargo` / `rustc`; empty = `PATH` / rustup default.
    pub toolchain: String,
    /// Standard library sources (`RUST_SRC_PATH`); empty = from the toolchain.
    pub stdlib: String,
    /// Run the external linter on save (rust-analyzer `checkOnSave`).
    pub check_on_save: bool,
    /// Also save Rust files shortly after typing stops, so the linter runs on the code being edited.
    pub check_on_the_fly: bool,
    /// `check` | `clippy` (rust-analyzer `check.command`).
    pub check_command: String,
    /// Extra arguments for rustfmt (rust-analyzer `rustfmt.extraArgs`), space-separated.
    pub rustfmt_args: String,
    /// The Cargo features code is analysed with (rust-analyzer `cargo.features`), by package name;
    /// a package without an entry has its `default` feature.
    pub cargo_features: BTreeMap<String, Vec<String>>,
}

impl Default for RustSettings {
    fn default() -> Self {
        Self {
            toolchain: String::new(),
            stdlib: String::new(),
            check_on_save: true,
            check_on_the_fly: false,
            check_command: "check".into(),
            rustfmt_args: String::new(),
            cargo_features: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ZigSettings {
    /// Directory holding the `zig` executable; empty = the one on `PATH`.
    pub zig: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SwiftSettings {
    /// The Xcode (`Xcode.app` or its `Contents/Developer`) whose tools the project's sourcekit-lsp,
    /// `xcodebuild`, `xcrun` and terminals use, as `DEVELOPER_DIR`. Empty = the `xcode-select` one.
    pub xcode: String,
}

impl SwiftSettings {
    /// [`Self::xcode`] as a `DEVELOPER_DIR` value (`Xcode.app` gets `/Contents/Developer`); `None` when unset.
    pub fn developer_dir(&self) -> Option<std::path::PathBuf> {
        let xcode = self.xcode.trim();
        if xcode.is_empty() {
            return None;
        }
        let path = std::path::Path::new(xcode);
        Some(if path.extension().is_some_and(|e| e == "app") { path.join("Contents/Developer") } else { path.into() })
    }
}

/// Android Studio's "Android SDK Location", build variants, and layout preview defaults.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AndroidSettings {
    /// Android SDK folder given to the project's children as `ANDROID_HOME`. Empty = `sdk.dir`
    /// of the project's `local.properties`, then `ANDROID_HOME` / `ANDROID_SDK_ROOT`, then the
    /// default folder.
    pub sdk: String,
    /// The build variant of each Android module, by Gradle path (`":app": "freeDebug"`); a
    /// module missing here uses its first `debug` variant.
    pub build_variants: BTreeMap<String, String>,
    /// Default device preset id for Android Layout Preview (empty = `"pixel_8"`).
    pub preview_device: String,
    /// Default theme for Android Layout Preview (empty = `"auto"`, from `AndroidManifest.xml`).
    pub preview_theme: String,
}

/// The Flutter plugin's "Flutter SDK path".
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FlutterSettings {
    /// Flutter SDK root (holding `bin/flutter`); its `flutter` and Dart replace the ones on
    /// `PATH`. Empty = `PATH`.
    pub sdk: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct UnitySettings {
    /// The running Unity Editor imports changes after a file of the project is saved, as its own
    /// Auto Refresh preference allows.
    pub refresh_on_save: bool,
}

impl Default for UnitySettings {
    fn default() -> Self {
        Self { refresh_on_save: true }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GoSettings {
    /// Empty = the `go` on `PATH`.
    pub goroot: String,
    /// Empty = `go env GOPATH`.
    pub gopath: String,
    /// Format with gofumpt, a stricter gofmt (gopls `gofumpt`).
    pub gofumpt: bool,
    pub build_tags: GoBuildTags,
    pub modules: GoModules,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GoModules {
    pub env: BTreeMap<String, String>,
    pub auto_vendor: bool,
}

impl Default for GoModules {
    fn default() -> Self {
        Self { env: BTreeMap::new(), auto_vendor: true }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GoBuildTags {
    /// Empty values inherit the selected toolchain's defaults.
    pub os: String,
    pub arch: String,
    pub version: String,
    pub compiler: String,
    /// Empty = automatic, "1" = enabled, "0" = disabled.
    pub cgo: String,
    pub custom: String,
    pub experiments: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct JavaSettings {
    /// Project JDK home; empty = per module, the installed JDK matching the
    /// Java version it targets.
    pub jdk: String,
    /// Project Java language level (`8`, `11`, `17`, `21`, `25`); empty = SDK default.
    pub language_level: String,
    /// JDK home the Java language server (jdtls) runs on, apart from the project
    /// JDK (IDEA's "JDK for importer"); empty = the project JDK when new enough,
    /// else the first installed one that is.
    pub jdtls_jdk: String,
    /// Extra JVM options for the Java language server (jdtls), space-separated
    /// (VS Code's `java.jdt.ls.vmargs`).
    pub jdtls_vm_args: String,
    /// Share one JDT LS across builds in an ordinary project window; other windows remain separate.
    /// Maven builds that depend on each other share one either way.
    pub jdtls_shared: bool,
    /// JDK homes added by hand (Platform Settings › SDKs › Add JDK from Disk…), listed with the
    /// detected ones.
    pub added_jdks: Vec<String>,
    /// Build Tools › Maven.
    pub maven: MavenSettings,
    /// Build Tools › Gradle.
    pub gradle: GradleSettings,
}

/// Build Tools › Gradle.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GradleSettings {
    /// Linked build directories; absent preserves automatic discovery, empty unlinks all builds.
    pub linked_projects: Option<Vec<String>>,
    /// Empty = Project JDK; otherwise a JDK home.
    pub jvm: String,
    pub distribution: GradleDistribution,
    /// Used only for the local distribution.
    pub home: String,
    /// Empty = Gradle's default user home.
    pub user_home: String,
    /// IDEA's "Build and run using": who builds and launches an Application main.
    pub run_using: GradleRunUsing,
}

/// IDEA's "Build and run using" for Gradle builds; IDEA defaults to Gradle.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum GradleRunUsing {
    /// A `JavaExec` task on the source set's runtime classpath (`gradleRun.gradle`).
    #[default]
    Gradle,
    /// The Java language server's classpath, launched by OpenIDEA.
    Ide,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum GradleDistribution {
    #[default]
    Wrapper,
    Local,
}

/// Build Tools › sbt.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SbtSettings {
    /// Linked build directories; absent preserves automatic discovery, empty unlinks all builds.
    /// Inside the opened project a folder is project-relative with forward slashes; outside it,
    /// the canonical absolute path.
    pub linked_projects: Option<Vec<String>>,
    /// sbt home (or its `sbt` executable); empty = the build's `sbt` script, else `sbt` on `PATH`.
    pub home: String,
}

/// Build Tools › Maven.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct MavenSettings {
    /// Discover POMs in the project in addition to manually linked reactors.
    pub auto_discover: bool,
    /// JDK home used to run Maven; empty = Project JDK, else the POM's Java version.
    pub runner_jre: String,
    /// JVM options for Maven itself (`MAVEN_OPTS`, or `MVND_OPTS` under the Maven Daemon):
    /// heap limits (`-Xmx2g`), `-D…` properties; empty = the environment's own options.
    pub vm_options: String,
    /// Project-relative root POMs removed from the Maven project model.
    pub unlinked_projects: Vec<String>,
    /// POMs added as independent top-level projects. Inside the opened project the path is
    /// project-relative (`tools/pom.xml`); outside it, the canonical absolute path. Linking
    /// does not edit either POM.
    pub linked_projects: Vec<String>,
    /// Maven home (or its `mvn` executable); empty = the project's `mvnw`, else `mvn` on `PATH`.
    pub home: String,
    /// User `settings.xml` (`-s`); empty = `~/.m2/settings.xml`.
    pub user_settings: String,
    /// Toolchains file (`-t`); empty = `~/.m2/toolchains.xml`.
    pub toolchains: String,
    /// Local repository (`-Dmaven.repo.local`); empty = from `settings.xml`.
    pub local_repository: String,
    /// Run Maven through the Maven Daemon (`mvnd`) for faster builds. mvnd embeds
    /// its own Maven, so `home` and the project's `mvnw` are bypassed when it is on.
    pub daemon: bool,
    /// Maven Daemon home (or its `mvnd` executable); empty = `$MVND_HOME`, else
    /// `mvnd` on `PATH` / common install dirs. Only used when `daemon` is on.
    pub mvnd_home: String,
    /// Thread count of Maven builds (`-T`): a number of threads (`4`) or a core
    /// multiplier (`2C`, `2.5C`); empty = Maven's default (one thread per module).
    pub threads: String,
    /// Active Maven profiles (`-P`), comma-separated; empty leaves profiles to the POM/settings.
    pub active_profiles: String,
    /// Delegate IDE build/run actions to Maven: launches build with Maven (`javac`) instead of jdtls (ECJ).
    pub delegate_build: bool,
    /// Maven goals (`groupId:artifactId:goal`) the IDE may skip in compile phases. Empty by default.
    pub ignored_compile_goals: Vec<String>,
    /// Download `-sources.jar` of dependencies when the Java language server imports the
    /// project (jdtls `java.maven.downloadSources`). Off: sources are fetched on demand
    /// from a library class's Download Sources banner.
    pub download_sources: bool,
    /// Always update snapshots (`-U`): Maven checks remote repositories for newer SNAPSHOT
    /// dependencies on every sync, build and run, and jdtls on import (`java.maven.updateSnapshots`).
    pub update_snapshots: bool,
    /// Who runs the JUnit 5 tests of the gutter's Run / Debug.
    pub run_tests_using: MavenRunTestsUsing,
}

impl Default for MavenSettings {
    fn default() -> Self {
        Self {
            auto_discover: true,
            runner_jre: String::new(),
            vm_options: String::new(),
            unlinked_projects: Vec::new(),
            linked_projects: Vec::new(),
            home: String::new(),
            user_settings: String::new(),
            toolchains: String::new(),
            local_repository: String::new(),
            daemon: false,
            mvnd_home: String::new(),
            threads: String::new(),
            active_profiles: String::new(),
            delegate_build: false,
            ignored_compile_goals: Vec::new(),
            download_sources: false,
            update_snapshots: false,
            run_tests_using: MavenRunTestsUsing::Ide,
        }
    }
}

/// Build Tools › Maven › Run tests using. IDEA runs a Maven project's tests itself unless its build
/// and run actions are delegated to Maven.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MavenRunTestsUsing {
    /// OpenIDEA's JUnit Platform runner on the language server's test classpath (`java/junit-runner`).
    #[default]
    Ide,
    /// Surefire (`mvn test -Dtest=…`).
    Maven,
}

impl MavenSettings {
    /// Settings profiles followed by the Maven tool window's choices.
    pub fn profiles(&self, choices: &[String]) -> Vec<String> {
        let mut profiles = Vec::new();
        for profile in self.active_profiles.split(',').chain(choices.iter().map(String::as_str)).map(str::trim) {
            // Maven's explicit activation marker is not part of the profile ID in settings.xml.
            let profile = profile.strip_prefix('+').unwrap_or(profile);
            if !profile.is_empty() && !profiles.iter().any(|p| p == profile) {
                profiles.push(profile.to_owned());
            }
        }
        let excluded: Vec<String> =
            profiles.iter().filter_map(|p| p.strip_prefix(['!', '-']).map(str::to_owned)).collect();
        profiles.retain(|p| !excluded.contains(p));
        profiles
    }

    /// The `-T` value when it is one Maven accepts: a thread count (`4`) or a
    /// core multiplier with an optional decimal fraction (`1C`, `2.5C`).
    /// Anything else is dropped: a bad `-T` would make every Maven run fail.
    pub fn thread_count(&self) -> Option<&str> {
        let value = self.threads.trim();
        let Some(number) = value.strip_suffix('C') else {
            // Maven parses a fixed thread count with Integer.parseInt.
            let valid = value.bytes().all(|b| b.is_ascii_digit()) && value.parse::<i32>().is_ok_and(|n| n > 0);
            return valid.then_some(value);
        };
        let mut decimal = number.split('.');
        let well_formed = number.parse::<f64>().is_ok_and(|n| n > 0.0)
            && decimal.clone().count() <= 2
            && decimal.all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()));
        well_formed.then_some(value)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct TypeScriptSettings {
    /// `auto` (`node_modules/typescript` in trusted projects, else bundled),
    /// `bundled` (the server's own TypeScript), `workspace` (`node_modules/typescript`),
    /// or a path to a TypeScript `lib` directory.
    pub version: String,
    /// tsserver heap limit in MB. `0` = automatic: 8192 when vtsls hosts the Vue
    /// plugin (hybrid mode; a Vue project's program alone needs ~3 GiB, and the
    /// vtsls default 3072 dies in a GC death spiral), else unset (vtsls default).
    pub tsserver_max_memory: u32,
    /// tsserver's log (`typescript.tsserver.log`). TypeScript: Open TS Server Log opens it.
    #[serde(deserialize_with = "or_default")]
    #[specta(type = TsServerLog)]
    pub tsserver_log: TsServerLog,
    /// Problems › TypeScript project errors: the project's own `tsc --watch` per root
    /// `tsconfig.json` reports the errors of files that are not open.
    pub watch_problems: bool,
}

impl Default for TypeScriptSettings {
    fn default() -> Self {
        Self { version: "auto".into(), tsserver_max_memory: 0, tsserver_log: TsServerLog::Off, watch_problems: false }
    }
}

/// tsserver's log verbosity, as vtsls' `typescript.tsserver.log` spells it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TsServerLog {
    #[default]
    Off,
    Terse,
    Normal,
    RequestTime,
    Verbose,
}

/// Dependency scope for a module dependency or project library (IDEA's Modules › Dependencies).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DependencyScope {
    #[default]
    Compile,
    Test,
    Runtime,
    Provided,
}

/// A project-level library (Project Structure › Libraries).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectLibrary {
    pub name: String,
    /// Class archives (`.jar`) or class directories.
    pub classes: Vec<String>,
    /// Source archives (`-sources.jar`, `.zip`) or source directories.
    pub sources: Vec<String>,
    /// Documentation archives (`-javadoc.jar`) or directories.
    pub javadocs: Vec<String>,
    pub scope: DependencyScope,
}

/// A library class entry written as a jar glob: `dir/*.jar` → `(dir, false)`, `dir/**/*.jar` → `(dir, true)`.
pub fn split_jar_glob(entry: &str) -> Option<(&str, bool)> {
    let entry = entry.trim();
    if let Some(base) = entry.strip_suffix("/**/*.jar").or_else(|| entry.strip_suffix(r"\**\*.jar")) {
        return Some((base, true));
    }
    entry.strip_suffix("/*.jar").or_else(|| entry.strip_suffix(r"\*.jar")).map(|base| (base, false))
}

/// The `.jar` files in `dir` (and its subfolders when `recursive`), sorted by name per folder.
pub fn jar_files(dir: &std::path::Path, recursive: bool) -> Vec<std::path::PathBuf> {
    fn walk(dir: &std::path::Path, recursive: bool, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() && recursive => walk(&path, true, out),
                Ok(t) if t.is_file() && path.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar")) => {
                    out.push(path)
                }
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, recursive, &mut out);
    out
}

/// Dependency entry of a module (Project Structure › Modules › Dependencies).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ModuleDependency {
    /// `"library"` (references a `ProjectLibrary` by name or path) or `"module"` (references another module).
    pub kind: String,
    pub target: String,
    pub scope: DependencyScope,
    pub exported: bool,
}

/// Per-module Project Structure overrides (SDK, language level, output paths, dependencies).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ModuleStructureSettings {
    /// Module SDK home override; empty = inherit Project SDK.
    pub jdk: String,
    /// Module language level override; empty = inherit Project language level.
    pub language_level: String,
    /// Module compiler output directory override; empty = inherit Project compiler output.
    pub compiler_output: String,
    /// Module test compiler output directory override; empty = default.
    pub test_compiler_output: String,
    /// Additional module dependencies.
    pub dependencies: Vec<ModuleDependency>,
}

/// Framework facet attached to a module (Project Structure › Facets).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FacetConfig {
    /// `"groovy"` | `"hibernate"` | `"jpa"` | `"javaee"` | `"kotlin"` | `"spring"` | `"web"`.
    pub kind: String,
    /// Module relative path (`"."` for root module).
    pub module: String,
    /// Deployment descriptor path (e.g. `src/main/webapp/WEB-INF/web.xml`, `src/main/resources/META-INF/persistence.xml`).
    pub descriptor: String,
    /// Web resource root directory for Web facets (e.g. `src/main/webapp`).
    pub web_root: String,
    /// Servlet version used when creating a missing web.xml; empty for older settings.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub descriptor_version: String,
}

impl FacetConfig {
    /// The folder a Web facet serves at `/`: its web root, else the folder holding its descriptor.
    pub fn web_dir(&self) -> String {
        let dir = self.web_root.trim();
        if !dir.is_empty() {
            return dir.to_owned();
        }
        let descriptor = self.descriptor.trim().replace('\\', "/");
        descriptor.strip_suffix("/WEB-INF/web.xml").unwrap_or_default().to_owned()
    }
}

/// Packaging type of a Project Structure artifact.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactKind {
    #[default]
    Jar,
    War,
    WarExploded,
}

/// Packaging artifact definition (Project Structure › Artifacts).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ArtifactConfig {
    pub name: String,
    pub kind: ArtifactKind,
    /// Module relative path (`"."` for root module).
    pub module: String,
    /// Output directory (relative to project root or absolute).
    pub output_directory: String,
    /// Main class for executable JAR artifacts.
    pub main_class: String,
    /// Project library names included in the packaged artifact (`WEB-INF/lib` or JAR manifest).
    pub include_libraries: Vec<String>,
    /// Extract included libraries into the target JAR instead of copying them next to it and linking via `Class-Path`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub extract_libraries: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectStructureSettings {
    /// Project-relative folders, `/`-separated.
    pub source_roots: Vec<String>,
    pub test_roots: Vec<String>,
    pub resource_roots: Vec<String>,
    pub test_resource_roots: Vec<String>,
    /// Excluded from the project tree, search and indexing.
    pub excluded: Vec<String>,
    /// Auto-detected roots (from `pom.xml`, `build.gradle`, `Cargo.toml`, …) the user unmarked.
    pub unmarked: Vec<String>,
    /// Project-relative folders whose build files (`package.json`, `pyproject.toml`, `Cargo.toml`, …) are
    /// loaded in addition to the discovered ones. Maven, Gradle and sbt builds have settings of their own.
    pub linked_projects: Vec<String>,
    /// Content roots besides the project folder (absolute paths), shown and searched with it.
    pub content_roots: Vec<String>,
    /// Other projects (absolute paths) this project depends on; indexed and navigable like content roots.
    pub dependencies: Vec<String>,
    /// Per-workspace-member dependencies: member root (IPC path) → the roots it depends on.
    /// A member not listed here (or with an empty list) navigates only into itself.
    pub member_dependencies: BTreeMap<String, Vec<String>>,
    /// "Exclude files": `;`-separated name patterns (`*.log;tmp*`) excluded at any depth.
    pub exclude_files: String,
    /// Project compiler output directory (relative to project root or absolute; empty = default).
    pub compiler_output: String,
    /// Per-module SDK, language level, output paths and dependency overrides, keyed by module relative path (`"."` for root).
    pub modules: BTreeMap<String, ModuleStructureSettings>,
    /// Project-level libraries (`JAR`s / class folders / source archives).
    pub libraries: Vec<ProjectLibrary>,
    /// Module framework facets (`web`, `spring`, `jpa`).
    pub facets: Vec<FacetConfig>,
    /// Packaging artifacts (`jar`, `war`, `warExploded`).
    pub artifacts: Vec<ArtifactConfig>,
}

impl ProjectStructureSettings {
    /// Overrides belong to the module's full path, never just its directory name.
    pub fn module_settings(
        &self,
        root: &std::path::Path,
        module: &std::path::Path,
    ) -> Option<&ModuleStructureSettings> {
        self.modules.iter().find_map(|(key, settings)| (root.join(key) == module).then_some(settings))
    }

    /// The existing [`Self::linked_projects`] folders inside `root`, absolute.
    pub fn linked_dirs(&self, root: &std::path::Path) -> Vec<std::path::PathBuf> {
        let dirs =
            self.linked_projects.iter().map(|dir| crate::project_roots::resolve(root, std::path::Path::new(dir)));
        dirs.filter(|dir| dir != root && dir.starts_with(root) && dir.is_dir()).collect()
    }

    /// The "Exclude files" name patterns.
    pub fn exclude_file_patterns(&self) -> Vec<String> {
        self.exclude_files.split(';').map(str::trim).filter(|p| !p.is_empty()).map(str::to_owned).collect()
    }
}

impl Settings {
    /// `files.exclude`, the ignored names and the Project Structure excluded folders as globs.
    pub fn exclude_globs(&self) -> Vec<String> {
        let mut out = self.file_excludes();
        for dir in &self.project_structure.excluded {
            let dir = dir.trim().trim_matches('/');
            if !dir.is_empty() {
                out.push(format!("/{dir}"));
            }
        }
        out
    }

    /// `files.exclude`, `files.ignoredNames` and the Project Structure "Exclude files"
    /// patterns (a bare name matches at any depth).
    pub fn file_excludes(&self) -> Vec<String> {
        let mut out = self.files.exclude.clone();
        out.extend(self.files.ignored_names.iter().filter(|n| !n.trim().is_empty()).cloned());
        out.extend(self.project_structure.exclude_file_patterns().into_iter().filter(|p| !p.contains('/')));
        out
    }

    pub fn ignored_names(&self) -> crate::ignored::IgnoredNames {
        crate::ignored::IgnoredNames::new(&self.files.ignored_names)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quick_lists_default_empty_and_round_trip() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert!(old.quick_lists.is_empty());
        let parsed: Settings = serde_json::from_str(
            r#"{"quickLists":[{"id":"ql-1","name":"My Tools","description":"Common actions","actions":["editor.formatDocument","-","vcs.commit"]}]}"#,
        )
        .unwrap();
        assert_eq!(
            parsed.quick_lists,
            vec![QuickList {
                id: "ql-1".into(),
                name: "My Tools".into(),
                description: "Common actions".into(),
                actions: vec!["editor.formatDocument".into(), "-".into(), "vcs.commit".into()],
            }]
        );
        let round: Settings = serde_json::from_value(serde_json::to_value(&parsed).unwrap()).unwrap();
        assert_eq!(round.quick_lists, parsed.quick_lists);
    }

    #[test]
    fn the_xcode_setting_becomes_a_developer_dir() {
        let dir = |xcode: &str| SwiftSettings { xcode: xcode.into() }.developer_dir();
        assert_eq!(dir(""), None);
        assert_eq!(dir("  "), None);
        assert_eq!(dir("/Applications/Xcode-beta.app"), Some("/Applications/Xcode-beta.app/Contents/Developer".into()));
        assert_eq!(
            dir("/Applications/Xcode.app/Contents/Developer"),
            Some("/Applications/Xcode.app/Contents/Developer".into())
        );
        let s: Settings = serde_json::from_str(r#"{"languages":{"swift":{"xcode":"/X.app"}}}"#).unwrap();
        assert_eq!(s.languages.swift.xcode, "/X.app");
    }

    #[test]
    fn settings_sync_defaults_to_git_and_reads_webdav_fields() {
        let old: Settings = serde_json::from_str(r#"{"settingsSync":{"repository":"https://x.git"}}"#).unwrap();
        assert_eq!(old.settings_sync.backend, SettingsSyncBackend::Git);
        assert_eq!(old.settings_sync.webdav_url, "");
        let webdav: Settings = serde_json::from_str(
            r#"{"settingsSync":{"backend":"webdav","webdavUrl":"https://dav.example.com/settings","webdavUsername":"user@example.com"}}"#,
        )
        .unwrap();
        assert_eq!(webdav.settings_sync.backend, SettingsSyncBackend::Webdav);
        assert_eq!(webdav.settings_sync.webdav_url, "https://dav.example.com/settings");
        assert_eq!(webdav.settings_sync.webdav_username, "user@example.com");
        assert_eq!(serde_json::to_value(SettingsSyncBackend::Webdav).unwrap(), "webdav");
        let password: Settings = serde_json::from_str(r#"{"settingsSync":{"webdavPassword":"s3cret"}}"#).unwrap();
        assert_eq!(password.settings_sync.webdav_password, "s3cret");
    }

    #[test]
    fn editor_line_spacing_survives_a_save_and_defaults_to_pixels() {
        let saved: Settings = serde_json::from_str(r#"{"editor":{"lineHeight":27,"lineSpacing":1.5}}"#).unwrap();
        assert_eq!(serde_json::to_value(&saved).unwrap()["editor"]["lineSpacing"], 1.5);
        assert_eq!(Settings::default().editor.line_spacing, 0.0);
    }

    #[test]
    fn php_formatter_choice_defaults_to_auto_and_an_unknown_one_keeps_the_other_php_settings() {
        let old: Settings =
            serde_json::from_str(r#"{"languages":{"php":{"phpstanConfig":"build/phpstan.neon"}}}"#).unwrap();
        assert_eq!(old.languages.php.formatter, PhpFormatterChoice::Auto);
        assert_eq!(old.languages.php.pint_config, "");
        assert_eq!(old.languages.php.composer_json, "");
        let composer: Settings =
            serde_json::from_str(r#"{"languages":{"php":{"composerJson":"www/local/composer.json"}}}"#).unwrap();
        assert_eq!(composer.languages.php.composer_json, "www/local/composer.json");
        assert_eq!(
            serde_json::to_value(&composer).unwrap()["languages"]["php"]["composerJson"],
            "www/local/composer.json"
        );
        let pint: Settings =
            serde_json::from_str(r#"{"languages":{"php":{"formatter":"pint","pintConfig":"build/pint.json"}}}"#)
                .unwrap();
        assert_eq!(pint.languages.php.formatter, PhpFormatterChoice::Pint);
        assert_eq!(pint.languages.php.pint_config, "build/pint.json");
        assert_eq!(serde_json::to_value(&pint).unwrap()["languages"]["php"]["pintConfig"], "build/pint.json");
        let unknown: Settings = serde_json::from_str(
            r#"{"languages":{"php":{"formatter":"tidy","pintConfig":"pint.json","phpstanConfig":"phpstan.neon"}}}"#,
        )
        .unwrap();
        assert_eq!(unknown.languages.php.formatter, PhpFormatterChoice::Auto);
        assert_eq!(unknown.languages.php.pint_config, "pint.json");
        assert_eq!(unknown.languages.php.phpstan_config, "phpstan.neon");
        for (choice, name) in [
            (PhpFormatterChoice::Auto, "auto"),
            (PhpFormatterChoice::PhpCsFixer, "phpCsFixer"),
            (PhpFormatterChoice::Pint, "pint"),
            (PhpFormatterChoice::LanguageServer, "languageServer"),
        ] {
            assert_eq!(serde_json::to_value(choice).unwrap(), name);
            assert_eq!(serde_json::from_value::<PhpFormatterChoice>(name.into()).unwrap(), choice);
        }
    }

    #[test]
    fn ruff_safe_fixes_on_save_default_off_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"languages":{"ruff":{"runOnSave":true}}}"#).unwrap();
        assert!(old.languages.ruff.run_on_save);
        assert!(!old.languages.ruff.fix_on_save);
        let on: Settings = serde_json::from_str(r#"{"languages":{"ruff":{"fixOnSave":true}}}"#).unwrap();
        assert!(on.languages.ruff.fix_on_save);
        assert_eq!(serde_json::to_value(&on).unwrap()["languages"]["ruff"]["fixOnSave"], true);
    }

    #[test]
    fn tsserver_log_reads_known_levels_and_drops_anything_else() {
        let log = |v: &str| {
            let s: Settings =
                serde_json::from_str(&format!(r#"{{"languages":{{"typescript":{{"tsserverLog":{v}}}}}}}"#)).unwrap();
            s.languages.typescript.tsserver_log
        };
        assert_eq!(log(r#""requestTime""#), TsServerLog::RequestTime);
        assert_eq!(log(r#""verbose""#), TsServerLog::Verbose);
        assert_eq!(log(r#""--trace""#), TsServerLog::Off);
        assert_eq!(log("3"), TsServerLog::Off);
        assert_eq!(serde_json::to_value(TsServerLog::RequestTime).unwrap(), "requestTime");
    }

    #[test]
    fn python_interpreter_may_name_a_run_target() {
        let python = |interpreter: &str| PythonSettings { interpreter: interpreter.into(), ..Default::default() };
        assert_eq!(python("target:web").run_target(), Some("web"));
        assert_eq!(python(" target: web ").run_target(), Some("web"));
        for local in ["", "target:", "/usr/bin/python3", ".venv/bin/python", "targets/python"] {
            assert_eq!(python(local).run_target(), None, "{local}");
        }
    }

    #[test]
    fn python_console_uses_ipython_by_default_and_keeps_an_explicit_opt_out() {
        assert!(PythonSettings::default().use_ipython);
        let old: Settings = serde_json::from_str(r#"{"languages":{"python":{"testRunner":"pytest"}}}"#).unwrap();
        assert!(old.languages.python.use_ipython);
        let off: Settings = serde_json::from_str(r#"{"languages":{"python":{"useIpython":false}}}"#).unwrap();
        assert!(!off.languages.python.use_ipython);
        assert_eq!(serde_json::to_value(&off).unwrap()["languages"]["python"]["useIpython"], false);
        let round: PythonSettings =
            serde_json::from_value(serde_json::to_value(&off.languages.python).unwrap()).unwrap();
        assert!(!round.use_ipython);
    }

    #[test]
    fn removed_one_themes_read_as_islands_themes() {
        let settings: Settings = serde_json::from_str(
            r#"{"appearance":{"theme":"one-dark","preferredLightTheme":"one-light","preferredDarkTheme":"one-dark"}}"#,
        )
        .unwrap();
        let a = settings.appearance;
        assert_eq!((a.theme.as_str(), a.preferred_light_theme.as_str()), ("dark", "light"));
        assert_eq!(a.preferred_dark_theme, "dark");
        let kept: Settings = serde_json::from_str(r#"{"appearance":{"theme":"solarized-dark"}}"#).unwrap();
        assert_eq!(kept.appearance.theme, "solarized-dark");
    }

    #[test]
    fn smooth_scrolling_defaults_on_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"zoom":110}}"#).unwrap();
        assert!(old.appearance.smooth_scrolling);
        let off: Settings = serde_json::from_str(r#"{"appearance":{"smoothScrolling":false}}"#).unwrap();
        assert!(!off.appearance.smooth_scrolling);
        let json = serde_json::to_value(&off).unwrap();
        assert_eq!(json["appearance"]["smoothScrolling"], false);
    }

    #[test]
    fn alternate_row_colors_is_off_in_older_settings_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"database":{"inEditorResults":true}}"#).unwrap();
        assert!(!old.database.alternate_row_colors);

        let on: Settings = serde_json::from_str(r#"{"database":{"alternateRowColors":true}}"#).unwrap();
        assert!(on.database.alternate_row_colors);
        let saved = serde_json::to_value(&on).unwrap();
        assert_eq!(saved["database"]["alternateRowColors"], true);
    }

    #[test]
    fn table_color_mapping_has_ideas_defaults_in_older_settings_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"database":{"inEditorResults":true}}"#).unwrap();
        let old = serde_json::to_value(&old).unwrap();
        assert_eq!(old["database"]["tableColorMapping"], "off");
        assert_eq!(old["database"]["tableColorMappingScope"], "table");
        assert_eq!(old["database"]["colorBooleanColumns"], true);

        let set: Settings = serde_json::from_str(
            r#"{"database":{"tableColorMapping":"diverging","tableColorMappingScope":"column","colorBooleanColumns":false}}"#,
        )
        .unwrap();
        let set = serde_json::to_value(&set).unwrap();
        assert_eq!(set["database"]["tableColorMapping"], "diverging");
        assert_eq!(set["database"]["tableColorMappingScope"], "column");
        assert_eq!(set["database"]["colorBooleanColumns"], false);

        // A value this version does not know (a typo, a newer version's mode) reads as the default
        // and leaves the rest of the file readable.
        let unknown: Settings = serde_json::from_str(
            r#"{"database":{"tableColorMapping":"rainbow","tableColorMappingScope":"row","alternateRowColors":true}}"#,
        )
        .unwrap();
        let unknown = serde_json::to_value(&unknown).unwrap();
        assert_eq!(unknown["database"]["tableColorMapping"], "off");
        assert_eq!(unknown["database"]["tableColorMappingScope"], "table");
        assert_eq!(unknown["database"]["alternateRowColors"], true);
    }

    #[test]
    fn database_output_destination_defaults_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"database":{"inEditorResults":true}}"#).unwrap();
        assert_eq!(old.database.output_destination, DatabaseOutputDestination::DatabaseOutput);
        assert!(old.database.in_editor_results);

        let services: Settings = serde_json::from_str(r#"{"database":{"outputDestination":"services"}}"#).unwrap();
        assert_eq!(services.database.output_destination, DatabaseOutputDestination::Services);
        let saved = serde_json::to_value(&services).unwrap();
        assert_eq!(saved["database"]["outputDestination"], "services");
        assert_eq!(serde_json::from_value::<Settings>(saved).unwrap().database, services.database);
    }

    #[test]
    fn window_close_settings_default_off_and_round_trip() {
        for old in [r#"{}"#, r#"{"general":{"confirmExit":false}}"#] {
            let settings: Settings = serde_json::from_str(old).unwrap();
            assert!(!settings.general.close_without_welcome);
            assert!(!settings.general.close_tabs_with_window);
        }
        for close_window in [false, true] {
            for close_tabs in [false, true] {
                let mut settings = Settings::default();
                settings.general.close_without_welcome = close_window;
                settings.general.close_tabs_with_window = close_tabs;
                let json = serde_json::to_value(&settings).unwrap();
                assert_eq!(json["general"]["closeWithoutWelcome"], close_window);
                assert_eq!(json["general"]["closeTabsWithWindow"], close_tabs);
                assert_eq!(serde_json::from_value::<Settings>(json).unwrap().general, settings.general);
            }
        }
    }

    #[test]
    fn markdown_preview_layout_defaults_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"languages":{"markdown":{"previewFontSize":16}}}"#).unwrap();
        assert_eq!(old.languages.markdown.default_view_mode, MarkdownDefaultViewMode::Remember);
        assert_eq!(old.languages.markdown.preview_layout, MarkdownPreviewLayout::SideBySide);
        assert_eq!(old.languages.markdown.preview_font_size, Some(16));
        assert_eq!(old.languages.markdown.soft_line_breaks, MarkdownSoftLineBreaks::Standard);

        let stacked: Settings = serde_json::from_str(
            r#"{"languages":{"markdown":{"defaultViewMode":"preview","previewLayout":"stacked","softLineBreaks":"break"}}}"#,
        )
        .unwrap();
        assert_eq!(stacked.languages.markdown.default_view_mode, MarkdownDefaultViewMode::Preview);
        assert_eq!(stacked.languages.markdown.preview_layout, MarkdownPreviewLayout::Stacked);
        assert_eq!(stacked.languages.markdown.soft_line_breaks, MarkdownSoftLineBreaks::Break);
        let saved = serde_json::to_value(&stacked).unwrap();
        assert_eq!(saved["languages"]["markdown"]["defaultViewMode"], "preview");
        assert_eq!(saved["languages"]["markdown"]["previewLayout"], "stacked");
        assert_eq!(saved["languages"]["markdown"]["softLineBreaks"], "break");
        assert_eq!(serde_json::from_value::<Settings>(saved).unwrap().languages.markdown, stacked.languages.markdown);
    }

    #[test]
    fn cmake_profile_argument_arrays_round_trip() {
        let mut settings = Settings::default();
        assert!(settings.cmake.profiles.is_none());
        assert!(CMakeProfile::default().cmake_args.is_empty());
        assert!(CMakeProfile::default().build_args.is_empty());
        let profile = CMakeProfile {
            cmake_args: ["-DMESSAGE=two words", "-DQUOTE=\"hello\"", ""].map(String::from).into(),
            build_args: ["-j", "8", "--", "LABEL=it's a build"].map(String::from).into(),
            ..Default::default()
        };
        settings.cmake.profiles = Some(vec![profile.clone()]);
        let value = serde_json::to_value(&settings).unwrap();
        assert_eq!(value["cmake"]["profiles"][0]["cmakeArgs"], serde_json::json!(profile.cmake_args));
        assert_eq!(value["cmake"]["profiles"][0]["buildArgs"], serde_json::json!(profile.build_args));
        assert_eq!(serde_json::from_value::<Settings>(value).unwrap(), settings);
    }

    #[test]
    fn data_written_before_docker_toolchains_still_loads_and_the_new_fields_round_trip() {
        // A toolchain and a profile as the previous version saved them.
        let old: Settings = serde_json::from_str(
            r#"{"toolchains":[{"name":"MinGW","kind":"mingw","path":"C:/msys64/mingw64","buildTool":"mingw32-make"}],
                "cmake":{"profiles":[{"name":"Debug","buildType":"Debug","toolchain":"MinGW","buildArgs":["-j","8"]}]}}"#,
        )
        .unwrap();
        let toolchain = &old.toolchains[0];
        assert_eq!(toolchain.kind, ToolchainKind::MinGw);
        assert!(toolchain.image.is_empty() && toolchain.docker_connection.is_empty());
        assert!(toolchain.run_options.is_empty() && !toolchain.image_user);
        let profile = &old.cmake.profiles.as_ref().unwrap()[0];
        assert!(!profile.container, "resolved state is never read from a file");
        let docker = Toolchain {
            name: "Ubuntu".into(),
            kind: ToolchainKind::Docker,
            image: "ubuntu:24.04".into(),
            docker_connection: "remote".into(),
            run_options: "--network host".into(),
            image_user: true,
            ..Default::default()
        };
        let saved = serde_json::to_value(&docker).unwrap();
        assert_eq!(saved["kind"], serde_json::json!("docker"));
        assert_eq!(serde_json::from_value::<Toolchain>(saved).unwrap(), docker);
    }

    #[test]
    fn cache_variables_written_into_build_options_move_to_the_configure() {
        let args = |values: &[&str]| values.iter().map(|v| (*v).to_owned()).collect::<Vec<_>>();
        let (defines, build) = split_build_args(&args(&["-j", "8", "--clean-first"]));
        assert!(defines.is_empty());
        assert_eq!(build, ["-j", "8", "--clean-first"]);
        // `cmake --build` fails on `-D`; a CLion profile puts cache variables in this field.
        let (defines, build) =
            split_build_args(&args(&["-DCMAKE_TOOLCHAIN_FILE=/w/t.cmake", "-j", "8", "-DDEBUG=0", "--", "VERBOSE=1"]));
        assert_eq!(defines, ["-DCMAKE_TOOLCHAIN_FILE=/w/t.cmake", "-DDEBUG=0"]);
        assert_eq!(build, ["-j", "8", "--", "VERBOSE=1"], "what follows -- is the native tool's, kept as written");
        // After `--` nothing is CMake's, so a stray `-D` stays with the native build tool.
        let (defines, build) = split_build_args(&args(&["--", "-DSOMETHING=else"]));
        assert!(defines.is_empty());
        assert_eq!(build, ["--", "-DSOMETHING=else"]);
    }

    #[test]
    fn a_configure_is_skipped_only_when_the_cache_already_holds_the_defines() {
        let args = |values: &[&str]| values.iter().map(|v| (*v).to_owned()).collect::<Vec<_>>();
        let cache = "# a comment\nCMAKE_BUILD_TYPE:STRING=Debug\nDEBUG:BOOL=0\nQUOTED:STRING=\"a;b\"\n";
        assert!(cache_holds(cache, &[]), "no defines needs no configure");
        assert!(cache_holds(cache, &args(&["-DDEBUG=0"])), "the value it holds");
        assert!(cache_holds(cache, &args(&["-DDEBUG:BOOL=0"])), "a typed name names the same entry");
        assert!(cache_holds(cache, &args(&["-DQUOTED=a;b"])), "quotes are the cache's, not the value's");
        // What makes a configure necessary: a new value, one the cache never had, a name that only
        // shares a prefix, and an empty `-D`.
        assert!(!cache_holds(cache, &args(&["-DDEBUG=1"])));
        assert!(!cache_holds(cache, &args(&["-DUNSET=1"])));
        assert!(!cache_holds(cache, &args(&["-DDEBU=0"])));
        assert!(!cache_holds(cache, &args(&["-DDEBUG=0", "-DUNSET=1"])), "every define counts");
    }

    #[test]
    fn file_icon_theme_options_default_empty_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"fileIconTheme":"p/t"}}"#).unwrap();
        assert!(old.appearance.file_icon_theme_options.is_empty());
        let json = serde_json::json!({"appearance":{"fileIconThemeOptions":{"p/t":{
            "groups":{"tests":true},"choices":{"arrows":"plusminus"},"hideFiles":true,"hideFolders":false,"hollowFolders":true,"hideUiIcons":true,"hidePsiIcons":false,"fileIconsForCode":true,
            "monochrome":"#546e7a","saturation":5,"opacity":80,"iconSize":20,"rowHeight":30,"accent":"#009688"}}}});
        let settings: Settings = serde_json::from_value(json.clone()).unwrap();
        let options = &settings.appearance.file_icon_theme_options["p/t"];
        assert!(options.hide_files && options.hollow_folders && !options.hide_folders);
        assert!(options.hide_ui_icons && !options.hide_psi_icons && options.file_icons_for_code);
        assert!(options.groups["tests"]);
        assert_eq!(options.choices["arrows"], "plusminus");
        assert_eq!(
            (options.saturation, options.opacity, options.icon_size, options.row_height),
            (Some(5), Some(80), Some(20), Some(30))
        );
        assert_eq!(options.monochrome.as_deref(), Some("#546e7a"));
        assert_eq!(options.accent.as_deref(), Some("#009688"));
        let value = serde_json::to_value(&settings).unwrap();
        let restored: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(restored, settings);
        let plain = serde_json::to_value(FileIconThemeOptions::default()).unwrap();
        assert_eq!(plain["hideFiles"], false);
        assert_eq!(plain["hideUiIcons"], false);
        assert_eq!(plain["hidePsiIcons"], false);
        assert_eq!(plain["fileIconsForCode"], false);
        assert_eq!(plain["monochrome"], serde_json::Value::Null);
        assert_eq!(plain["groups"], serde_json::json!({}));
    }

    #[test]
    fn ui_font_fallback_defaults_empty_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"useCustomFont":true}}"#).unwrap();
        assert!(old.appearance.ui_font_fallback.is_empty());
        for family in ["", "Songti SC", "Maple Mono NF CN"] {
            let mut settings = Settings::default();
            settings.appearance.ui_font_fallback = family.into();
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["appearance"]["uiFontFallback"], family);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.appearance.ui_font_fallback, family);
        }
    }

    #[test]
    fn rainbow_bracket_options_default_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"editor":{"rainbowBrackets":true}}"#).unwrap();
        assert!(old.editor.rainbow_brackets);
        assert_eq!(old.editor.rainbow_bracket_kinds, RainbowBracketKinds::default());
        assert_eq!(old.editor.rainbow_bracket_colors, 3);
        let defaults = Settings::default().editor;
        assert!(!defaults.rainbow_brackets);
        let kinds = defaults.rainbow_bracket_kinds;
        assert!(kinds.round && kinds.square && kinds.curly && !kinds.angle);

        let mut settings = Settings::default();
        settings.editor.rainbow_bracket_kinds =
            RainbowBracketKinds { round: false, square: true, curly: true, angle: true };
        settings.editor.rainbow_bracket_colors = 5;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["editor"]["rainbowBracketKinds"]["angle"], true);
        assert_eq!(json["editor"]["rainbowBracketColors"], 5);
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert_eq!(restored.editor.rainbow_bracket_kinds, settings.editor.rainbow_bracket_kinds);
        assert_eq!(restored.editor.rainbow_bracket_colors, 5);
    }

    #[test]
    fn only_monospaced_fonts_defaults_on_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"editor":{"ligatures":true}}"#).unwrap();
        assert!(old.editor.only_monospaced_fonts);
        let mut settings = Settings::default();
        settings.editor.only_monospaced_fonts = false;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["editor"]["onlyMonospacedFonts"], false);
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert!(!restored.editor.only_monospaced_fonts);
    }

    #[test]
    fn docstring_format_defaults_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"editor":{"semanticHighlighting":true}}"#).unwrap();
        assert_eq!(old.editor.docstring_format, "rest");
        assert_eq!(Settings::default().editor.docstring_format, "rest");
        for format in ["plain", "rest", "epytext", "google", "numpy"] {
            let mut settings = Settings::default();
            settings.editor.docstring_format = format.into();
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["editor"]["docstringFormat"], format);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.editor.docstring_format, format);
        }
    }

    #[test]
    fn docstring_type_placeholders_default_off_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"editor":{"docstringFormat":"google"}}"#).unwrap();
        assert!(!old.editor.docstring_type_placeholders);
        assert!(!Settings::default().editor.docstring_type_placeholders);
        let mut settings = Settings::default();
        settings.editor.docstring_type_placeholders = true;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["editor"]["docstringTypePlaceholders"], true);
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert!(restored.editor.docstring_type_placeholders);
    }

    #[test]
    fn dim_inactive_code_defaults_on_and_round_trips() {
        let mut settings = Settings::default();
        assert!(settings.editor.dim_inactive_code);
        settings.editor.dim_inactive_code = false;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["editor"]["dimInactiveCode"], false);
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert!(!restored.editor.dim_inactive_code);
        // Settings written before the option existed keep clangd's inactive-code grey.
        let old: Settings = serde_json::from_str(r#"{"editor":{"semanticHighlighting":true}}"#).unwrap();
        assert!(old.editor.dim_inactive_code);
    }

    #[test]
    fn tool_window_badges_default_on_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"showToolWindowNames":true}}"#).unwrap();
        assert!(old.appearance.show_tool_window_badges);
        assert!(Settings::default().appearance.show_tool_window_badges);
        for enabled in [false, true] {
            let mut settings = Settings::default();
            settings.appearance.show_tool_window_badges = enabled;
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["appearance"]["showToolWindowBadges"], enabled);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.appearance.show_tool_window_badges, enabled);
        }
    }

    #[test]
    fn project_window_switchers_round_trip_with_expected_defaults() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{}}"#).unwrap();
        assert!(old.appearance.show_project_tabs);
        assert!(!old.appearance.show_project_window_rail);
        let defaults = Settings::default().appearance;
        assert!(defaults.show_project_tabs);
        assert!(!defaults.show_project_window_rail);
        for enabled in [false, true] {
            let mut settings = Settings::default();
            settings.appearance.show_project_tabs = enabled;
            settings.appearance.show_project_window_rail = enabled;
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["appearance"]["showProjectTabs"], enabled);
            assert_eq!(json["appearance"]["showProjectWindowRail"], enabled);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.appearance.show_project_tabs, enabled);
            assert_eq!(restored.appearance.show_project_window_rail, enabled);
        }
    }

    #[test]
    fn toggle_tool_windows_on_shortcut_defaults_off_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"showToolWindowNames":true}}"#).unwrap();
        assert!(!old.appearance.toggle_tool_windows_on_shortcut);
        assert!(!Settings::default().appearance.toggle_tool_windows_on_shortcut);
        for enabled in [true, false] {
            let mut settings = Settings::default();
            settings.appearance.toggle_tool_windows_on_shortcut = enabled;
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["appearance"]["toggleToolWindowsOnShortcut"], enabled);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.appearance.toggle_tool_windows_on_shortcut, enabled);
        }
    }

    #[test]
    fn tool_window_open_in_defaults_off_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"showToolWindowNames":true}}"#).unwrap();
        assert!(!old.appearance.tool_window_open_in);
        assert!(!Settings::default().appearance.tool_window_open_in);
        for enabled in [true, false] {
            let mut settings = Settings::default();
            settings.appearance.tool_window_open_in = enabled;
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["appearance"]["toolWindowOpenIn"], enabled);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.appearance.tool_window_open_in, enabled);
        }
    }

    #[test]
    fn antialiasing_defaults_match_os_and_round_trip() {
        let expected = if cfg!(target_os = "windows") { "subpixel" } else { "greyscale" };
        let defaults = AppearanceSettings::default();
        assert_eq!(defaults.ide_antialiasing, expected);
        assert_eq!(defaults.editor_antialiasing, expected);
        let old: Settings = serde_json::from_str(r#"{"appearance":{}}"#).unwrap();
        assert_eq!(old.appearance.ide_antialiasing, expected);
        assert_eq!(old.appearance.editor_antialiasing, expected);
    }

    #[test]
    fn tree_sticky_scroll_defaults_off_and_loads_from_old_settings() {
        let defaults = AppearanceSettings::default();
        assert!(!defaults.tree_sticky_scroll);
        assert_eq!(defaults.tree_sticky_scroll_max_rows, 5);
        let old: Settings = serde_json::from_str(r#"{"appearance":{"smallTreeIndents":true}}"#).unwrap();
        assert!(!old.appearance.tree_sticky_scroll);
        assert_eq!(old.appearance.tree_sticky_scroll_max_rows, 5);
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["appearance"]["treeStickyScroll"], false);
        assert_eq!(json["appearance"]["treeStickyScrollMaxRows"], 5);
    }

    #[test]
    fn double_click_opens_diff_is_unset_by_default_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"vcs":{"commit":{"nonModal":true}}}"#).unwrap();
        assert_eq!(old.vcs.commit.double_click_opens_diff, None);
        // The unset value shows up as `null` in the defaults: `SettingsStore::set` only
        // accepts a key path it finds there.
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["vcs"]["commit"]["doubleClickOpensDiff"], serde_json::Value::Null);
        for on in [true, false] {
            let mut settings = Settings::default();
            settings.vcs.commit.double_click_opens_diff = Some(on);
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["vcs"]["commit"]["doubleClickOpensDiff"], on);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.vcs.commit.double_click_opens_diff, Some(on));
        }
        // Explicit `null` reads back as unset.
        let cleared: Settings = serde_json::from_str(r#"{"vcs":{"commit":{"doubleClickOpensDiff":null}}}"#).unwrap();
        assert_eq!(cleared.vcs.commit.double_click_opens_diff, None);
    }

    #[test]
    fn diff_viewer_mode_defaults_split_and_round_trips() {
        // The reference's default layout is split (DEFAULT_DIFF_OPTIONS,
        // diffOptions.ts:41); an older settings file without the key reads
        // that default too (serde default).
        let old: Settings = serde_json::from_str(r#"{"vcs":{"limitHistory":true}}"#).unwrap();
        assert_eq!(old.vcs.diff.viewer_mode, "split");
        assert_eq!(old.vcs.diff.ignore_whitespace, "none", "the ignore default is none (diffOptions.ts:43)");
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["vcs"]["diff"]["viewerMode"], "split");
        assert_eq!(json["vcs"]["diff"]["ignoreWhitespace"], "none");
        for mode in ["split", "unified"] {
            let mut settings = Settings::default();
            settings.vcs.diff.viewer_mode = mode.into();
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["vcs"]["diff"]["viewerMode"], mode);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.vcs.diff.viewer_mode, mode);
        }
        // The ignore policy round-trips its four spellings (IGNORE_OPTIONS,
        // diffOptions.ts:33-38).
        for ignore in ["none", "trim", "whitespace", "whitespaceAndLines"] {
            let mut settings = Settings::default();
            settings.vcs.diff.ignore_whitespace = ignore.into();
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(json["vcs"]["diff"]["ignoreWhitespace"], ignore);
            let restored: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(restored.vcs.diff.ignore_whitespace, ignore);
        }
    }

    #[test]
    fn claude_status_line_default_and_round_trip() {
        let mut settings: Settings = serde_json::from_str(r#"{"agents":{"showCost":true}}"#).unwrap();
        assert!(!settings.agents.show_claude_status_line);
        assert!(!Settings::default().agents.show_claude_status_line);

        settings.agents.show_claude_status_line = true;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["agents"]["showClaudeStatusLine"], true);
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert!(restored.agents.show_claude_status_line);
    }

    #[test]
    fn agent_meters_default_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"agents":{"showCost":true,"foldTurns":true}}"#).unwrap();
        assert!(old.agents.show_cost);
        assert!(old.agents.show_context_usage && old.agents.show_work_time && old.agents.show_usage_limits);
        assert_eq!(old.agents.conversation_width, ConversationWidth::Normal);
        assert!(!Settings::default().agents.show_cost);
        let mut settings = Settings::default();
        settings.agents.show_usage_limits = false;
        settings.agents.conversation_width = ConversationWidth::Wide;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["agents"]["showUsageLimits"], false);
        assert_eq!(json["agents"]["conversationWidth"], "wide");
        let restored: Settings = serde_json::from_value(json).unwrap();
        assert_eq!(restored.agents, settings.agents);
    }

    #[test]
    fn hand_edited_agent_values_it_does_not_know_keep_the_rest() {
        let settings: Settings = serde_json::from_str(
            r#"{"editor":{"fontSize":17},"agents":{"thinking":"open","sendWith":"modEnter",
                "defaults":{"claude":{"model":"opus","effort":3},"codex":"x"},
                "customModels":{"codex":["relay/glm-6"]}}}"#,
        )
        .unwrap();
        assert_eq!(settings.editor.font_size, 17.0);
        assert_eq!(settings.agents.thinking, ThinkingDisplay::Auto);
        assert_eq!(settings.agents.send_with, SendKey::ModEnter);
        assert_eq!(
            settings.agents.defaults,
            BTreeMap::from([("claude".into(), BTreeMap::from([("model".into(), "opus".into())]))])
        );
        assert_eq!(settings.agents.custom_models, BTreeMap::from([("codex".into(), vec!["relay/glm-6".into()])]));
    }

    #[test]
    fn main_menu_style_defaults_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"compactMode":true}}"#).unwrap();
        assert_eq!(old.appearance.main_menu_style, "hamburger");
        assert!(old.appearance.main_menu_alt);
        assert!(old.appearance.menu_mnemonics);
        let merged: Settings = serde_json::from_str(r#"{"appearance":{"mainMenuStyle":"merged"}}"#).unwrap();
        assert_eq!(merged.appearance.main_menu_style, "merged");
        assert_eq!(serde_json::to_value(merged).unwrap()["appearance"]["mainMenuStyle"], "merged");
        let off: Settings =
            serde_json::from_str(r#"{"appearance":{"mainMenuAlt":false,"menuMnemonics":false}}"#).unwrap();
        assert!(!off.appearance.main_menu_alt);
        assert!(!off.appearance.menu_mnemonics);
        let stored = serde_json::to_value(off).unwrap();
        assert_eq!(stored["appearance"]["mainMenuAlt"], false);
        assert_eq!(stored["appearance"]["menuMnemonics"], false);
    }

    #[test]
    fn settings_open_in_a_separate_window_unless_turned_off() {
        let old: Settings = serde_json::from_str(r#"{"appearance":{"compactMode":true}}"#).unwrap();
        assert!(old.appearance.settings_in_separate_window);
        let off: Settings = serde_json::from_str(r#"{"appearance":{"settingsInSeparateWindow":false}}"#).unwrap();
        assert!(!off.appearance.settings_in_separate_window);
        assert_eq!(serde_json::to_value(off).unwrap()["appearance"]["settingsInSeparateWindow"], false);
    }

    #[test]
    fn editor_font_weights_default_to_regular_and_bold() {
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["editor"]["fontWeight"], 400);
        assert_eq!(json["editor"]["boldFontWeight"], 700);
        let s: Settings = serde_json::from_str(r#"{"editor":{"fontWeight":300,"boldFontWeight":600}}"#).unwrap();
        assert_eq!((s.editor.font_weight, s.editor.bold_font_weight), (300, 600));
        assert_eq!(s.editor.font_size, 13.0);
    }

    #[test]
    fn whole_pixel_character_width_defaults_off_and_round_trips() {
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["editor"]["wholePixelWidth"], false);
        let s: Settings = serde_json::from_str(r#"{"editor":{"wholePixelWidth":true}}"#).unwrap();
        assert!(s.editor.whole_pixel_width);
        assert_eq!(serde_json::to_value(s).unwrap()["editor"]["wholePixelWidth"], true);
    }

    #[test]
    fn keymap_per_os_table_resolves_to_the_host_os_entry() {
        let table = serde_json::json!({ "keymap": { HOST_KEYMAP_OS: "custom.x", "other": "custom.y" } });
        assert_eq!(serde_json::from_value::<Settings>(table).unwrap().keymap, "custom.x");
        let without = serde_json::json!({ "keymap": { "other": "custom.y" } });
        assert_eq!(serde_json::from_value::<Settings>(without).unwrap().keymap, default_keymap());
        let plain = serde_json::json!({ "keymap": "eclipse-windows" });
        assert_eq!(serde_json::from_value::<Settings>(plain).unwrap().keymap, "eclipse-windows");
    }

    #[test]
    fn keymap_overrides_are_camel_case_and_default_empty() {
        let s: Settings =
            serde_json::from_str(r#"{"keymapOverrides":{"file.save":["Meta+S","Ctrl+S"],"vcs.commit":[]}}"#).unwrap();
        assert_eq!(s.keymap_overrides["file.save"], vec!["Meta+S", "Ctrl+S"]);
        assert!(s.keymap_overrides["vcs.commit"].is_empty());
        assert_eq!(s.keymap, default_keymap());
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["keymapOverrides"], serde_json::json!({}));
    }

    #[test]
    fn custom_keymaps_round_trip() {
        let s: Settings = serde_json::from_str(
            r#"{"keymap":"custom.mine","customKeymaps":{"custom.mine":{"name":"Mine","parent":"vscode-macos","overrides":{"file.save":[]}}}}"#,
        )
        .unwrap();
        let k = &s.custom_keymaps["custom.mine"];
        assert_eq!((k.name.as_str(), k.parent.as_str()), ("Mine", "vscode-macos"));
        assert!(k.overrides["file.save"].is_empty());
        assert_eq!(serde_json::to_value(Settings::default()).unwrap()["customKeymaps"], serde_json::json!({}));
    }

    #[test]
    fn action_abbreviations_round_trip() {
        let s: Settings =
            serde_json::from_str(r#"{"actionAbbreviations":{"file.save":["save","s"],"vcs.commit":[]}}"#).unwrap();
        assert_eq!(s.action_abbreviations["file.save"], vec!["save", "s"]);
        assert!(s.action_abbreviations["vcs.commit"].is_empty());
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["actionAbbreviations"], serde_json::json!({}));
    }

    #[test]
    fn exclude_files_patterns_join_the_file_excludes() {
        let s: Settings = serde_json::from_str(
            r#"{"files":{"exclude":[],"ignoredNames":[]},"projectStructure":{"excludeFiles":" *.log ; tmp*;;"}}"#,
        )
        .unwrap();
        assert_eq!(s.project_structure.exclude_file_patterns(), vec!["*.log", "tmp*"]);
        assert_eq!(s.file_excludes(), vec!["*.log", "tmp*"]);
        assert!(Settings::default().files.file_types.is_empty());
    }

    #[test]
    fn project_structure_modules_libraries_facets_and_artifacts_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"projectStructure":{"sourceRoots":["src"]}}"#).unwrap();
        assert!(old.project_structure.compiler_output.is_empty());
        assert!(old.project_structure.modules.is_empty());
        assert!(old.project_structure.libraries.is_empty());
        assert!(old.project_structure.facets.is_empty());
        assert!(old.project_structure.artifacts.is_empty());
        assert!(old.languages.java.language_level.is_empty());

        let mut settings = Settings::default();
        settings.languages.java.language_level = "21".into();
        settings.project_structure.compiler_output = "out/production".into();
        settings.project_structure.modules.insert(
            "backend".into(),
            ModuleStructureSettings {
                jdk: "/opt/jdk-21".into(),
                language_level: "21".into(),
                compiler_output: "backend/target/classes".into(),
                test_compiler_output: "backend/target/test-classes".into(),
                dependencies: vec![ModuleDependency {
                    kind: "library".into(),
                    target: "custom-lib".into(),
                    scope: DependencyScope::Compile,
                    exported: true,
                }],
            },
        );
        settings.project_structure.libraries.push(ProjectLibrary {
            name: "custom-lib".into(),
            classes: vec!["lib/custom.jar".into()],
            sources: vec!["lib/custom-sources.jar".into()],
            javadocs: Vec::new(),
            scope: DependencyScope::Compile,
        });
        settings.project_structure.facets.push(FacetConfig {
            kind: "web".into(),
            module: "backend".into(),
            descriptor: "src/main/webapp/WEB-INF/web.xml".into(),
            descriptor_version: String::new(),
            web_root: "src/main/webapp".into(),
        });
        settings.project_structure.artifacts.push(ArtifactConfig {
            name: "backend:war exploded".into(),
            kind: ArtifactKind::WarExploded,
            module: "backend".into(),
            output_directory: "out/artifacts/backend_war_exploded".into(),
            main_class: String::new(),
            include_libraries: vec!["custom-lib".into()],
            extract_libraries: false,
        });

        let value = serde_json::to_value(&settings).unwrap();
        assert_eq!(value["languages"]["java"]["languageLevel"], "21");
        assert_eq!(value["projectStructure"]["compilerOutput"], "out/production");
        assert_eq!(value["projectStructure"]["artifacts"][0]["kind"], "warExploded");
        assert!(value["projectStructure"]["artifacts"][0].get("extractLibraries").is_none());
        let restored: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(restored, settings);

        // Old artifact JSON without `extractLibraries` defaults to false; true round-trips.
        let legacy: ArtifactConfig =
            serde_json::from_str(r#"{"name":"app","kind":"jar","module":".","includeLibraries":["deps"]}"#).unwrap();
        assert!(!legacy.extract_libraries);
        let fat = ArtifactConfig { extract_libraries: true, ..legacy };
        let fat_val = serde_json::to_value(&fat).unwrap();
        assert_eq!(fat_val["extractLibraries"], true);
        assert_eq!(serde_json::from_value::<ArtifactConfig>(fat_val).unwrap(), fat);
    }

    #[test]
    fn web_descriptor_versions_round_trip_and_old_facets_do_not_generate_descriptors() {
        let old: FacetConfig =
            serde_json::from_str(r#"{"kind":"web","module":".","descriptor":"web/WEB-INF/web.xml"}"#).unwrap();
        assert!(old.descriptor_version.is_empty());
        assert!(serde_json::to_value(&old).unwrap().get("descriptorVersion").is_none());
        for version in ["2.4", "2.5", "3.0", "3.1", "4.0", "5.0", "6.0", "6.1"] {
            let facet = FacetConfig { descriptor_version: version.into(), ..old.clone() };
            let value = serde_json::to_value(&facet).unwrap();
            assert_eq!(value["descriptorVersion"], version);
            assert_eq!(serde_json::from_value::<FacetConfig>(value).unwrap(), facet);
        }
    }

    #[test]
    fn a_web_facet_serves_its_web_root_or_the_folder_of_its_descriptor() {
        let mut facet = FacetConfig {
            kind: "web".into(),
            module: ".".into(),
            descriptor: "src/main/webapp/WEB-INF/web.xml".into(),
            web_root: String::new(),
            descriptor_version: String::new(),
        };
        assert_eq!(facet.web_dir(), "src/main/webapp");
        facet.web_root = " WebRoot ".into();
        assert_eq!(facet.web_dir(), "WebRoot");
        // A descriptor that is not a `WEB-INF/web.xml` names no folder at all.
        facet.web_root = String::new();
        facet.descriptor = "src/main/resources/META-INF/persistence.xml".into();
        assert_eq!(facet.web_dir(), "");
    }

    #[test]
    fn background_projects_default_to_off_with_no_paths_30_idle_minutes_and_a_limit_of_8() {
        for settings in [Settings::default(), serde_json::from_str(r#"{"mcpServer":{"enabled":true}}"#).unwrap()] {
            let mcp = settings.mcp_server;
            assert_eq!(mcp.background_projects, McpBackgroundProjects::Off);
            assert!(mcp.background_project_paths.is_empty());
            assert_eq!((mcp.background_idle_minutes, mcp.background_project_limit), (30, 8));
        }
    }

    #[test]
    fn a_bad_background_mode_or_path_list_reads_as_its_default_and_keeps_the_rest() {
        for (key, bad) in
            [("backgroundProjects", serde_json::json!("bogus")), ("backgroundProjectPaths", serde_json::json!(5))]
        {
            let mut json = serde_json::json!({
                "appearance": { "theme": "solarized-dark" },
                "mcpServer": {
                    "enabled": true,
                    "port": 7000,
                    "backgroundProjects": "listed",
                    "backgroundProjectPaths": ["/projects/inventory"],
                    "backgroundIdleMinutes": 10,
                    "backgroundProjectLimit": 3,
                },
            });
            json["mcpServer"][key] = bad;
            let settings: Settings = serde_json::from_value(json).unwrap_or_else(|e| panic!("{key}: {e}"));
            let mcp = settings.mcp_server;
            let (mode, paths) = if key == "backgroundProjects" {
                (McpBackgroundProjects::Off, vec!["/projects/inventory".to_owned()])
            } else {
                (McpBackgroundProjects::Listed, Vec::new())
            };
            assert_eq!((mcp.background_projects, mcp.background_project_paths), (mode, paths), "{key}");
            assert_eq!((mcp.enabled, mcp.port), (true, 7000), "{key}");
            assert_eq!((mcp.background_idle_minutes, mcp.background_project_limit), (10, 3), "{key}");
            assert_eq!(settings.appearance.theme, "solarized-dark", "{key}");
        }
    }

    #[test]
    fn background_project_settings_round_trip() {
        for mode in [McpBackgroundProjects::Off, McpBackgroundProjects::Trusted, McpBackgroundProjects::Listed] {
            let mut settings = Settings::default();
            settings.mcp_server.background_projects = mode;
            settings.mcp_server.background_project_paths =
                vec!["/projects/inventory".into(), "/projects/billing".into()];
            settings.mcp_server.background_idle_minutes = 0;
            settings.mcp_server.background_project_limit = 32;
            let json = serde_json::to_string(&settings).unwrap();
            assert!(json.contains(r#""backgroundProjects":""#), "{json}");
            let restored: Settings = serde_json::from_str(&json).unwrap();
            assert_eq!(restored.mcp_server, settings.mcp_server);
        }
        for profile in [McpToolProfile::All, McpToolProfile::IdeOnly] {
            let mut settings = Settings::default();
            settings.mcp_server.tool_profile = profile;
            settings.mcp_server.contextual_tools = true;
            let json = serde_json::to_string(&settings).unwrap();
            assert!(json.contains(r#""contextualTools":true"#), "{json}");
            let restored: Settings = serde_json::from_str(&json).unwrap();
            assert_eq!(restored.mcp_server, settings.mcp_server);
        }
    }

    #[test]
    fn agent_idle_release_minutes_defaults_to_5_round_trips_and_clamps_delay() {
        for settings in [Settings::default(), serde_json::from_str(r#"{"agents":{}}"#).unwrap()] {
            assert_eq!(settings.agents.idle_release_minutes, DEFAULT_AGENT_IDLE_RELEASE_MINUTES);
            assert_eq!(settings.agents.idle_release_minutes, 5);
        }
        for minutes in [0, 5, 30, MAX_AGENT_IDLE_RELEASE_MINUTES] {
            let mut settings = Settings::default();
            settings.agents.idle_release_minutes = minutes;
            let json = serde_json::to_string(&settings).unwrap();
            assert!(json.contains(&format!(r#""idleReleaseMinutes":{minutes}"#)), "{json}");
            let restored: Settings = serde_json::from_str(&json).unwrap();
            assert_eq!(restored.agents.idle_release_minutes, minutes);
        }
        assert_eq!(agent_idle_release_delay(0), None);
        assert_eq!(agent_idle_release_delay(5), Some(std::time::Duration::from_secs(5 * 60)));
        assert_eq!(agent_idle_release_delay(60), Some(std::time::Duration::from_secs(60 * 60)));
        assert_eq!(
            agent_idle_release_delay(MAX_AGENT_IDLE_RELEASE_MINUTES + 500),
            Some(std::time::Duration::from_secs(u64::from(MAX_AGENT_IDLE_RELEASE_MINUTES) * 60))
        );
    }
}

#[cfg(test)]
mod maven_linkage_tests {
    use super::*;

    #[test]
    fn maven_runner_jre_defaults_and_round_trips() {
        let old: MavenSettings = serde_json::from_str(r#"{"home":"/opt/maven"}"#).unwrap();
        assert!(old.runner_jre.is_empty());
        assert!(old.vm_options.is_empty());
        assert!(!old.delegate_build);
        assert_eq!(old.run_tests_using, MavenRunTestsUsing::Ide);
        assert!(MavenSettings::default().runner_jre.is_empty());
        let settings = MavenSettings {
            runner_jre: "/opt/jdk-21".into(),
            vm_options: "-Xmx2g -Dfile.encoding=UTF-8".into(),
            delegate_build: true,
            ..old
        };
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(encoded.contains(r#""runnerJre":"/opt/jdk-21""#));
        assert!(encoded.contains(r#""vmOptions":"-Xmx2g -Dfile.encoding=UTF-8""#));
        assert!(encoded.contains(r#""delegateBuild":true"#));
        assert_eq!(serde_json::from_str::<MavenSettings>(&encoded).unwrap(), settings);
    }

    #[test]
    fn maven_linkage_defaults_and_round_trips() {
        let old: MavenSettings = serde_json::from_str(r#"{"home":"/opt/maven"}"#).unwrap();
        assert!(old.unlinked_projects.is_empty());
        let settings =
            MavenSettings { unlinked_projects: vec!["pom.xml".into(), "services/api/pom.xml".into()], ..old };
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(encoded.contains("unlinkedProjects"));
        assert_eq!(serde_json::from_str::<MavenSettings>(&encoded).unwrap(), settings);
    }

    #[test]
    fn daemon_settings_round_trip() {
        // Old settings files predate the daemon fields; `serde(default)` keeps them loadable.
        let old: MavenSettings = serde_json::from_str(r#"{"home":"/opt/maven"}"#).unwrap();
        assert!(!old.daemon && old.mvnd_home.is_empty());
        let settings = MavenSettings { daemon: true, mvnd_home: "/opt/mvnd".into(), ..old };
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(encoded.contains("\"daemon\":true") && encoded.contains("mvndHome"));
        assert_eq!(serde_json::from_str::<MavenSettings>(&encoded).unwrap(), settings);
    }

    #[test]
    fn thread_count_takes_counts_and_core_multipliers_only() {
        let threads = |t: &str| {
            let m = MavenSettings { threads: t.into(), ..Default::default() };
            m.thread_count().map(str::to_owned)
        };
        // Empty = Maven's default (one thread per module).
        assert_eq!(threads("").as_deref(), None);
        assert_eq!(threads("   ").as_deref(), None);
        // A thread count, and a core multiplier whose fraction may be decimal.
        assert_eq!(threads("4").as_deref(), Some("4"));
        assert_eq!(threads(" 2 ").as_deref(), Some("2"));
        assert_eq!(threads("2147483647").as_deref(), Some("2147483647"));
        assert_eq!(threads("1C").as_deref(), Some("1C"));
        assert_eq!(threads("2.0C").as_deref(), Some("2.0C"));
        assert_eq!(threads("0.5C").as_deref(), Some("0.5C"));
        // Everything else a `-T` would make every Maven run reject is dropped.
        assert_eq!(threads("abc").as_deref(), None);
        assert_eq!(threads("4x").as_deref(), None);
        assert_eq!(threads("2.5").as_deref(), None);
        assert_eq!(threads("2.0").as_deref(), None);
        assert_eq!(threads("2147483648").as_deref(), None);
        assert_eq!(threads("0").as_deref(), None);
        assert_eq!(threads("-4").as_deref(), None);
        assert_eq!(threads("1e3").as_deref(), None);
        assert_eq!(threads("2..5C").as_deref(), None);
    }

    #[test]
    fn maven_profiles_combine_settings_and_tool_window_choices() {
        let settings = MavenSettings { active_profiles: " a, b, ,a ".into(), ..Default::default() };
        assert_eq!(settings.profiles(&["!b".into(), "c".into(), "a".into()]), ["a", "!b", "c"]);
        let settings = MavenSettings { active_profiles: "!a".into(), ..Default::default() };
        assert_eq!(settings.profiles(&["a".into()]), ["!a"]);
        let settings = MavenSettings { active_profiles: "+ci,+slow,+native".into(), ..Default::default() };
        assert_eq!(settings.profiles(&["ci".into(), "!slow".into(), "-native".into()]), ["ci", "!slow", "-native"]);
    }

    #[test]
    fn maven_profiles_and_toolchains_round_trip_and_default_to_empty() {
        let old: MavenSettings = serde_json::from_str(r#"{"home":"/opt/maven"}"#).unwrap();
        assert!(old.toolchains.is_empty() && old.active_profiles.is_empty());
        let settings =
            MavenSettings { toolchains: "config files/toolchains.xml".into(), active_profiles: "a,b,!c".into(), ..old };
        let encoded = serde_json::to_string(&settings).unwrap();
        assert_eq!(serde_json::from_str::<MavenSettings>(&encoded).unwrap(), settings);
    }

    #[test]
    fn thread_count_round_trips_and_defaults_to_empty() {
        // Old settings files predate the thread count; `serde(default)` keeps them loadable.
        let old: MavenSettings = serde_json::from_str(r#"{"home":"/opt/maven"}"#).unwrap();
        assert!(old.threads.is_empty() && old.thread_count().is_none());
        let settings = MavenSettings { threads: "2C".into(), ..old };
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(encoded.contains("\"threads\":\"2C\""));
        assert_eq!(serde_json::from_str::<MavenSettings>(&encoded).unwrap(), settings);
    }
}

#[cfg(test)]
mod java_settings_tests {
    use super::*;

    #[test]
    fn shared_jdtls_defaults_off_and_round_trips() {
        for old in [r#"{}"#, r#"{"jdk":"/jdk"}"#] {
            let java: JavaSettings = serde_json::from_str(old).unwrap();
            assert!(!java.jdtls_shared);
        }
        for shared in [false, true] {
            let java = JavaSettings { jdtls_shared: shared, ..JavaSettings::default() };
            let json = serde_json::to_value(&java).unwrap();
            assert_eq!(json["jdtlsShared"], serde_json::json!(shared));
            assert_eq!(serde_json::from_value::<JavaSettings>(json).unwrap(), java);
        }
        assert!(serde_json::from_str::<JavaSettings>(r#"{"jdtlsShared":"true"}"#).is_err());
    }
}

#[cfg(test)]
mod gradle_settings_tests {
    use super::*;

    #[test]
    fn absent_and_explicitly_empty_gradle_links_remain_distinct() {
        let automatic: GradleSettings = serde_json::from_str("{}").unwrap();
        let unlinked: GradleSettings = serde_json::from_str(r#"{"linkedProjects":[]}"#).unwrap();
        assert_eq!(automatic.linked_projects, None);
        assert_eq!(unlinked.linked_projects, Some(vec![]));
        let restored: GradleSettings = serde_json::from_str(&serde_json::to_string(&unlinked).unwrap()).unwrap();
        assert_eq!(restored.linked_projects, Some(vec![]));
    }

    #[test]
    fn defaults_and_round_trip() {
        let old: JavaSettings = serde_json::from_str(r#"{"jdk":"/jdk"}"#).unwrap();
        assert_eq!(old.gradle, GradleSettings::default());
        for distribution in [GradleDistribution::Wrapper, GradleDistribution::Local] {
            let mut settings = Settings::default();
            settings.languages.java.gradle = GradleSettings {
                jvm: "/jdk21".into(),
                distribution,
                home: "/gradle".into(),
                user_home: "/cache/gradle".into(),
                run_using: GradleRunUsing::Ide,
                linked_projects: Some(vec!["backend".into(), "../shared".into()]),
            };
            let restored: Settings = serde_json::from_str(&serde_json::to_string(&settings).unwrap()).unwrap();
            assert_eq!(restored.languages.java.gradle, settings.languages.java.gradle);
        }
    }
}

#[cfg(test)]
mod sbt_settings_tests {
    use super::*;

    #[test]
    fn absent_and_explicitly_empty_sbt_links_remain_distinct() {
        let automatic: SbtSettings = serde_json::from_str("{}").unwrap();
        let unlinked: SbtSettings = serde_json::from_str(r#"{"linkedProjects":[]}"#).unwrap();
        assert_eq!(automatic.linked_projects, None);
        assert_eq!(unlinked.linked_projects, Some(vec![]));
        let restored: SbtSettings = serde_json::from_str(&serde_json::to_string(&unlinked).unwrap()).unwrap();
        assert_eq!(restored.linked_projects, Some(vec![]));
    }

    #[test]
    fn sbt_links_survive_a_settings_round_trip() {
        let mut settings = Settings::default();
        settings.languages.sbt.linked_projects = Some(vec!["backend".into(), "../shared".into()]);
        let restored: Settings = serde_json::from_str(&serde_json::to_string(&settings).unwrap()).unwrap();
        assert_eq!(restored.languages.sbt.linked_projects, Some(vec!["backend".into(), "../shared".into()]));
        assert!(serde_json::to_string(&Settings::default()).unwrap().contains("\"sbt\""));
        let home: SbtSettings = serde_json::from_str(r#"{"home":"/opt/sbt"}"#).unwrap();
        assert_eq!(home.home, "/opt/sbt");
    }
}

#[cfg(test)]
mod go_module_tests {
    use super::*;
    #[test]
    fn old_go_settings_inherit_module_defaults() {
        let old: GoSettings = serde_json::from_str(r#"{"goroot":"/go"}"#).unwrap();
        assert!(old.modules.auto_vendor);
        assert!(old.modules.env.is_empty());
        let configured: GoSettings =
            serde_json::from_str(r#"{"modules":{"autoVendor":false,"env":{"GOPRIVATE":"example.com/private"}}}"#)
                .unwrap();
        assert!(!configured.modules.auto_vendor);
        assert_eq!(configured.modules.env["GOPRIVATE"], "example.com/private");
    }
}

#[cfg(test)]
mod observability_settings_tests {
    use super::*;

    #[test]
    fn otlp_headers_strip_secret_bearing_header_names() {
        let parsed: AgentObservabilitySettings = serde_json::from_str(
            r#"{"otlpHeaders":{"Authorization":"Bearer secret","X-Api-Key":"k","Cookie":"c","X-Tenant":"acme"}}"#,
        )
        .unwrap();
        assert_eq!(parsed.otlp_headers.len(), 1);
        assert_eq!(parsed.otlp_headers.get("X-Tenant").map(String::as_str), Some("acme"));
        assert!(is_sensitive_otlp_header("Authorization"));
        assert!(is_sensitive_otlp_header("x-auth-token"));
        assert!(!is_sensitive_otlp_header("X-Tenant"));
    }
}

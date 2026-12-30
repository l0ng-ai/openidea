//! Built-in IDE tools. Transport and discovery live in `ide-mcp`.
mod automations;
mod background;
mod check;
mod database;
mod debug;
mod devcontainer;
mod edit;
mod editors;
mod requests;
pub(crate) mod run;
mod vcs;
pub use background::{BackgroundProjects, McpBackgroundHold, McpBackgroundProject};
pub use requests::Requests;
mod files;
mod http;
mod language;
mod page;
mod plugins;
pub mod reports;
mod search;
pub mod service;
mod symbols;
mod tool;

pub(crate) use tool::{PROJECT_PATH, trusted_attachments};
mod util;

use crate::Host;
use ide_core::{CancellationToken, IdeError};
use ide_mcp::{ToolCallError, ToolRegistry};
pub use reports::{
    FileProblems, FocusedEditor, Reports, mcp_report_problems, mcp_set_focused_editor, mcp_set_open_editors,
};
pub use run::agent::{AGENT_PARAM, AgentRun, AgentRuns, NAME_PREFIX, SHELL_PARAM, TARGET_PARAM};
use serde_json::json;
pub use service::{McpServerStatus, McpService};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct Registry(Arc<Host>);
impl Registry {
    pub fn new(host: Arc<Host>) -> Self {
        Self(host)
    }
}

/// The built-in tools by the group Settings › Exposed IDE Tools lists them under.
fn tool_groups(local_desktop: bool) -> Vec<(&'static str, Vec<tool::Tool>)> {
    let mut groups = vec![
        ("Files", files::tools()),
        ("Search", search::tools()),
        ("Editors", editors::tools()),
        (
            "Code Insight",
            vec![
                check::check_files(),
                symbols::get_symbol_info(),
                symbols::find_references(),
                symbols::find_implementations(),
                symbols::get_call_hierarchy(),
                symbols::get_type_hierarchy(),
            ],
        ),
        ("Code Editing", edit::tools()),
        ("Run", run::tools()),
        ("Debug", debug::tools()),
        ("Version Control", vcs::tools()),
        ("HTTP Client", http::tools()),
        ("Database", database::tools()),
    ];
    if local_desktop {
        groups.push(("Dev Containers", devcontainer::tools()));
    }
    groups.push(("Automations", automations::tools()));
    groups.push(("Plugins", plugins::tools()));
    groups
}

fn tools(local_desktop: bool) -> Vec<tool::Tool> {
    tool_groups(local_desktop).into_iter().flat_map(|(_, tools)| tools).collect()
}

// What a project lists. A call checks the trust it has then (`call_with_client`), so a later
// trust change takes effect immediately.
fn allowed(tool: &ide_mcp::Tool, trusted: bool) -> bool {
    trusted || tool.read_only
}

/// Built-in IDE tools that duplicate native agent CLI file, text-search, shell, and Git tools.
/// Omitted from `tools/list` when `mcpServer.toolProfile == "ideOnly"`.
const CLI_OVERLAPPING_TOOLS: &[&str] = &[
    "read_file",
    "list_directory_tree",
    "search_text",
    "search_regex",
    "search_file",
    "create_new_file",
    "apply_patch",
    "run_command",
    "wait_for_run",
    "send_run_input",
    "stop_run",
    "get_run_status",
    "read_run_output",
    "list_runs",
    "get_repositories",
    "git_status",
    "git_diff",
];

#[derive(Default)]
struct ContextualOmissions {
    database: bool,
    devcontainer: bool,
    http_client: bool,
    plugin_views: bool,
}

impl ContextualOmissions {
    fn omits(&self, group: &str, name: &str) -> bool {
        (self.database && group == "Database")
            || (self.devcontainer && group == "Dev Containers")
            || (self.http_client && group == "HTTP Client")
            || (self.plugin_views && matches!(name, "list_plugin_views" | "reveal_plugin_view"))
    }
}

/// Computes which optional tool groups have no backing assets in `root`, without opening any
/// unloaded background project.
fn contextual_omissions(host: &Host, root: &Path) -> ContextualOmissions {
    if root.as_os_str().is_empty() {
        return ContextualOmissions::default();
    }
    let has_db = ide_db::source::load(root)
        .unwrap_or_default()
        .into_iter()
        .chain(ide_db::source::load_global(&host.data_dir).unwrap_or_default())
        .any(|s| s.plugin_owner.is_none());
    let has_devcontainer = !devcontainer::config_files(root).is_empty();
    let has_plugin_views = host.plugin_host().is_some_and(|plugins| !plugins.plugin_views(root).is_empty());
    // Only hide HTTP Client tools once a loaded project's index has finished scanning with no
    // `.http` / `.rest` files, so nothing is prematurely hidden during initial indexing.
    let loaded_project = {
        let projects = host.projects.read();
        projects.iter().find(|(w, p)| !p.light && Host::is_project_window(w) && p.root == root).map(|(_, p)| p.clone())
    }
    .or_else(|| host.mcp_background.project(host, root));
    let omit_http = loaded_project.is_some_and(|project| {
        let status = project.index.status();
        !status.indexing
            && status.files > 0
            && project.index.files_with_extensions(&["http".into(), "rest".into()], 1).is_empty()
    });
    ContextualOmissions {
        database: !has_db,
        devcontainer: !has_devcontainer,
        http_client: omit_http,
        plugin_views: !has_plugin_views,
    }
}

/// The tools turned off in Settings › Exposed IDE Tools (the IDE's own settings, never a project's).
fn disabled_tools(host: &Host) -> Vec<String> {
    host.global_settings.effective().mcp_server.disabled_tools
}

/// Every tool `root` may list, by group, including the ones turned off in the settings.
fn tool_list(host: &Host, root: &Path, trusted: bool, window: Option<&str>) -> Vec<(&'static str, ide_mcp::Tool)> {
    let mut all: Vec<_> = tool_groups(host.local_desktop)
        .into_iter()
        .flat_map(|(group, tools)| tools.into_iter().map(move |t| (group, t.metadata)))
        .collect();
    if let Some(plugins) = host.plugin_host() {
        all.extend(
            plugins
                .mcp_tools_for_window(root, window)
                .into_iter()
                .map(|(_, _, tool)| ("Plugins", with_project_path(tool))),
        );
    }
    all.into_iter().filter(|(_, t)| allowed(t, trusted)).collect()
}

fn tools_for(host: &Host, root: &Path, trusted: bool, window: Option<&str>) -> Vec<ide_mcp::Tool> {
    let settings = host.global_settings.effective().mcp_server;
    let ide_only = settings.tool_profile == ide_core::settings::McpToolProfile::IdeOnly;
    let omissions =
        if settings.contextual_tools { contextual_omissions(host, root) } else { ContextualOmissions::default() };
    tool_list(host, root, trusted, window)
        .into_iter()
        .filter(|(group, t)| {
            !settings.disabled_tools.contains(&t.name)
                && (!ide_only || !CLI_OVERLAPPING_TOOLS.contains(&t.name.as_str()))
                && !omissions.omits(group, &t.name)
        })
        .map(|(_, t)| t)
        .collect()
}

/// A plugin's tool as clients see it: it takes `projectPath` like every other tool, which the
/// plugin gets only if its own schema takes it (`PluginHost::call_mcp_tool`).
fn with_project_path(mut tool: ide_mcp::Tool) -> ide_mcp::Tool {
    if let Some(schema) = tool.input_schema.as_object_mut()
        && let Some(properties) = schema.entry("properties").or_insert_with(|| json!({})).as_object_mut()
    {
        properties.entry(tool::PROJECT_PATH).or_insert_with(tool::project_path);
    }
    tool
}

/// The tool a call runs: a plugin's or a built-in one.
enum Found {
    Plugin { plugins: Arc<crate::plugins::PluginHost>, plugin: String, tool: String, metadata: ide_mcp::Tool },
    Builtin(tool::Tool),
}
impl Found {
    fn writes(&self) -> bool {
        match self {
            Self::Plugin { metadata, .. } => !metadata.read_only,
            Self::Builtin(tool) => !tool.metadata.read_only,
        }
    }
}

/// Lists the built-in IDE and plugin-contributed MCP tools visible to `window`, by group, the
/// ones turned off in the settings included.
pub(crate) fn list_tools_for_window(host: &Host, window: &str) -> Vec<(&'static str, ide_mcp::Tool)> {
    match host.project(window).ok().filter(|p| !p.light) {
        Some(project) => tool_list(host, &project.root, project.is_trusted(), Some(window)),
        None => tool_list(host, Path::new(""), true, None),
    }
}

/// Count of built-in IDE and plugin-contributed MCP tools currently exposed to `window` after
/// applying `disabledTools`, `toolProfile`, and `contextualTools` (for Agent Observability).
pub(crate) fn active_tool_count_for_window(host: &Host, window: &str) -> u32 {
    match host.project(window).ok().filter(|p| !p.light) {
        Some(project) => tools_for(host, &project.root, project.is_trusted(), Some(window)).len() as u32,
        None => tools_for(host, Path::new(""), true, None).len() as u32,
    }
}

impl Registry {
    /// The window that answers for `root`: one with the root open, or one it is attached in.
    fn window(&self, root: &Path) -> Result<Option<(String, Arc<crate::Project>)>, String> {
        if self.0.mcp_reports.remote_roots().iter().any(|p| p == root) {
            return Err("project is on a remote host; connect to the MCP server on that host".into());
        }
        let projects = self.0.projects.read();
        let open = || projects.iter().filter(|(w, p)| !p.light && Host::is_project_window(w));
        let mut windows: Vec<_> = open().filter(|(_, p)| p.root == root).map(|(w, p)| (w.clone(), p.clone())).collect();
        if windows.is_empty() {
            // A project attached to an open one: the window it is attached in.
            windows = open()
                .filter(|(_, p)| tool::attached_projects(&p.root).iter().any(|a| a == root))
                .map(|(w, p)| (w.clone(), p.clone()))
                .collect();
        }
        drop(projects);
        // The window of this project the user worked in last, also while another project's
        // window or another application has the focus now. A closed window drops out of the
        // order, so the next most recent one answers.
        let mut names: Vec<String> = windows.iter().map(|(w, _)| w.clone()).collect();
        names.sort();
        self.0.mcp_reports.most_recently_focused_first(&mut names);
        windows.sort_by_key(|(w, _)| names.iter().position(|n| n == w));
        Ok(windows.into_iter().next())
    }

    /// The window and project a tool call for `root` runs in. Without a window the project
    /// is served in the background, under its key, and opened now if need be; the guard
    /// then keeps it loaded for as long as the caller holds it.
    fn target(&self, root: &Path) -> Result<background::Served, String> {
        match self.window(root)? {
            Some((window, project)) => Ok((window, project, None)),
            None => self.0.mcp_background.open(&self.0, root).map_err(|e| e.message),
        }
    }

    /// The tool `name` for `root`: a plugin's first. Loads nothing.
    fn find(&self, root: &Path, name: &str) -> Option<Found> {
        if let Some(plugins) = self.0.plugin_host()
            && let Some((plugin, tool, metadata)) =
                plugins.declared_mcp_tools(root).into_iter().find(|(_, _, t)| t.name == name)
        {
            return Some(Found::Plugin { plugins, plugin, tool, metadata });
        }
        tools(self.0.local_desktop).into_iter().find(|t| t.metadata.name == name).map(Found::Builtin)
    }

    /// Whether the tools listed for `root` include those that write and run. Opens nothing:
    /// a background project that is not loaded is judged as its open will judge it.
    fn listing_context(&self, root: &Path) -> Result<(Option<String>, bool), String> {
        if let Some((window, project)) = self.window(root)? {
            return Ok((Some(window), tool::trusted_in(&self.0.trust, &project, root)));
        }
        if let Some(project) = self.0.mcp_background.project(&self.0, root) {
            return Ok((None, project.is_trusted()));
        }
        if background::serving_root(&self.0, root, None).as_deref() == Some(root) {
            return Ok((None, self.0.trust.window_trusted(root).unwrap_or(false)));
        }
        Err("project is no longer open".into())
    }
}
/// Whether `caller` is in a scheduled turn of an [`AgentAutomation`] whose `allow_agent_schedule`
/// flag is enabled (falls back to `task_automation_id` while `session/new` is still connecting).
fn can_self_schedule(host: &Host, caller: &ide_agent::McpCallerSession) -> bool {
    if !caller.is_automation_session || !caller.in_scheduled_turn {
        return false;
    }
    caller
        .active_automation_id
        .as_deref()
        .or(caller.task_automation_id.as_deref())
        .and_then(|id| host.automations.get(id))
        .is_some_and(|auto| auto.allow_agent_schedule)
}

impl ToolRegistry for Registry {
    fn tool_changes(&self) -> Option<tokio::sync::watch::Receiver<()>> {
        self.0.plugin_host().map(|p| p.mcp_changes())
    }

    fn projects(&self) -> Vec<PathBuf> {
        // Window projects only: a background project is reached through `resolve`, so a
        // request that names no folder still means the only window.
        let open: Vec<_> = {
            let projects = self.0.projects.read();
            let windows = projects.iter().filter(|(w, p)| !p.light && Host::is_project_window(w));
            crate::unique(windows.map(|(_, p)| p.clone()))
        };
        // Attached projects are listed too, so a `projectPath` inside one names it.
        let attached: Vec<_> = open.iter().flat_map(|p| tool::attached_projects(&p.root)).collect();
        open.into_iter().map(|p| p.root.clone()).chain(attached).chain(self.0.mcp_reports.remote_roots()).collect()
    }
    fn resolve(&self, path: &Path, within: Option<&Path>) -> Option<PathBuf> {
        // A remote window's project holds that host's folders, even where this computer has
        // folders at the same paths.
        if within.is_some_and(|root| self.0.mcp_reports.remote_roots().iter().any(|remote| remote == root)) {
            return None;
        }
        background::serving_root(&self.0, path, within)
    }
    fn refusal(&self, path: &Path) -> String {
        background::refusal(&self.0, path).to_owned()
    }
    fn tools(&self, root: &Path) -> Result<Vec<ide_mcp::Tool>, String> {
        if let Some(reason) = crate::ai_policy::disabled_reason(&self.0, Some(root)) {
            return Err(reason);
        }
        let (window, trusted) = self.listing_context(root)?;
        Ok(tools_for(&self.0, root, trusted, window.as_deref()))
    }
    fn has_attached_projects(&self, root: &Path) -> bool {
        let window = self.window(root).ok().flatten();
        let main = window.as_ref().map_or(root, |(_, project)| &project.root);
        !tool::trusted_neighbours(&self.0.trust, main, root).is_empty()
    }
    fn tools_for_session(&self, root: &Path, session_nonce: Option<&str>) -> Result<Vec<ide_mcp::Tool>, String> {
        let mut tools = self.tools(root)?;
        let caller = session_nonce.and_then(|n| self.0.automations.resolve_mcp_caller(&self.0, n));
        if !caller.as_ref().is_some_and(|c| can_self_schedule(&self.0, c)) {
            tools.retain(|t| t.name != "schedule_next_run");
        }
        if caller.as_ref().is_some_and(|c| c.in_scheduled_turn) {
            tools.retain(|t| t.name != "save_automation" && t.name != "control_automation");
        }
        Ok(tools)
    }
    fn tools_without_project(&self) -> Vec<ide_mcp::Tool> {
        if !crate::ai_policy::global_enabled(&self.0) {
            return Vec::new();
        }
        let mut tools = tools_for(&self.0, Path::new(""), true, None);
        tools.retain(|t| t.name != "schedule_next_run");
        tools
    }
    fn tools_for_session_nonce(&self, session_nonce: &str) -> Option<Vec<ide_mcp::Tool>> {
        if !crate::ai_policy::global_enabled(&self.0) {
            return Some(Vec::new());
        }
        let caller = self.0.automations.resolve_mcp_caller(&self.0, session_nonce)?;
        Some(if caller.is_automation_session {
            automations::standalone_task_tools(can_self_schedule(&self.0, &caller))
        } else {
            self.tools_without_project()
        })
    }
    fn call_for_session_nonce(
        &self,
        session_nonce: &str,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
        _client: &str,
    ) -> Option<Result<String, ToolCallError>> {
        if !crate::ai_policy::global_enabled(&self.0) {
            return Some(Err(ToolCallError::Failed(
                crate::ai_policy::disabled_reason(&self.0, None).unwrap_or_else(|| "AI features are disabled".into()),
            )));
        }
        let Some(caller) = self.0.automations.resolve_mcp_caller(&self.0, session_nonce) else {
            return Some(Err(ToolCallError::Failed("invalid or expired MCP session nonce".into())));
        };
        match name {
            "schedule_next_run" => {
                if cancel.is_cancelled() {
                    return Some(Err(ToolCallError::Failed(IdeError::cancelled().message)));
                }
                let args: serde_json::Value = match serde_json::from_str(arguments) {
                    Ok(v) => v,
                    Err(e) => return Some(Err(ToolCallError::Failed(e.to_string()))),
                };
                Some(
                    automations::run_schedule_next_run_sync(&self.0, Some(&caller), &args)
                        .map(|o| o.0)
                        .map_err(|e| ToolCallError::Failed(e.message)),
                )
            }
            "preview_automation_schedule" if caller.active_automation_id.is_some() => {
                if cancel.is_cancelled() {
                    return Some(Err(ToolCallError::Failed(IdeError::cancelled().message)));
                }
                let args: serde_json::Value = match serde_json::from_str(arguments) {
                    Ok(v) => v,
                    Err(e) => return Some(Err(ToolCallError::Failed(e.to_string()))),
                };
                Some(
                    automations::run_preview_schedule_sync(&self.0, &args)
                        .map(|o| o.0)
                        .map_err(|e| ToolCallError::Failed(e.message)),
                )
            }
            "save_automation" | "control_automation" if caller.in_scheduled_turn => {
                Some(Err(ToolCallError::Failed(
                    "Unattended scheduled runs cannot create, modify, enable, delete, or trigger automations; use schedule_next_run if self-scheduling is enabled on this automation"
                        .into(),
                )))
            }
            _ => None,
        }
    }
    fn call(
        &self,
        root: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
    ) -> Result<String, ToolCallError> {
        self.call_with_client(root, name, arguments, cancel, "MCP client")
    }
    fn call_with_client(
        &self,
        root: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
        client: &str,
    ) -> Result<String, ToolCallError> {
        self.call_from(root, name, arguments, cancel, client, None)
    }
    fn call_from(
        &self,
        root: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
        client: &str,
        session_nonce: Option<&str>,
    ) -> Result<String, ToolCallError> {
        let caller_session = match session_nonce {
            Some(nonce) => Some(
                self.0
                    .automations
                    .resolve_mcp_caller(&self.0, nonce)
                    .ok_or_else(|| ToolCallError::Failed("invalid or expired MCP session nonce".into()))?,
            ),
            None => None,
        };
        let unknown = || ToolCallError::UnknownTool(format!("unknown tool: {name}"));
        // Refuse calls for a `.noai` project (or while AI features are off globally) before
        // touching the project: other projects keep working.
        if let Some(reason) = crate::ai_policy::disabled_reason(&self.0, Some(root)) {
            return Err(ToolCallError::Failed(reason));
        }
        if disabled_tools(&self.0).iter().any(|t| t == name) {
            return Err(ToolCallError::Failed(format!(
                "{name} is turned off in the IDE's Settings › Agents › MCP › IDE Server › Exposed IDE Tools"
            )));
        }
        // Before the project loads, so the refusal neither loads a background project nor
        // unloads an idle one at the limit to make room.
        if self.find(root, name).ok_or_else(unknown)?.writes() && matches!(self.listing_context(root), Ok((_, false))) {
            return Err(ToolCallError::Failed(crate::project::RESTRICTED_MODE.into()));
        }
        // The guard lives until the call ends, whichever way it leaves: neither the idle
        // sweep nor the limit unloads a background project a call runs in.
        let (window, project, _activity) = self.target(root).map_err(ToolCallError::Failed)?;
        // Found again: a plugin can change while a background project opens, and the call
        // runs the tool as it is now.
        let found = self.find(root, name).ok_or_else(unknown)?;
        if found.writes() && !tool::trusted_in(&self.0.trust, &project, root) {
            return Err(ToolCallError::Failed(crate::project::RESTRICTED_MODE.into()));
        }
        let tool = match found {
            Found::Plugin { plugins, plugin, tool, metadata } => {
                return self.call_plugin(
                    window,
                    project,
                    root,
                    plugins,
                    plugin,
                    tool,
                    metadata,
                    arguments,
                    cancel,
                    client,
                    caller_session.as_ref(),
                );
            }
            Found::Builtin(tool) => tool,
        };
        let args = serde_json::from_str(arguments).map_err(|e| ToolCallError::Failed(e.to_string()))?;
        let task_id_for_ledger = caller_session.as_ref().map(|c| c.task_id.clone());
        let confirm_wait = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let call = tool::Call {
            host: self.0.clone(),
            project,
            root: root.to_path_buf(),
            window,
            args,
            cancel: cancel.clone(),
            client: client.to_owned(),
            caller_session,
            tool: name.to_owned(),
            confirm_wait_ms: confirm_wait.clone(),
        };
        if cancel.is_cancelled() {
            return Err(ToolCallError::Failed(IdeError::cancelled().message));
        }
        let started_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        let started = std::time::Instant::now();
        let result = self.0.runtime.block_on((tool.handler)(call));
        let duration_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        let confirm_wait_ms =
            u32::try_from(confirm_wait.load(std::sync::atomic::Ordering::Relaxed)).unwrap_or(u32::MAX);
        if cancel.is_cancelled() {
            return Err(ToolCallError::Failed(IdeError::cancelled().message));
        }
        let mapped = result.map(|out| out.0).map_err(|e| ToolCallError::Failed(e.message));
        if let Some(task_id) = task_id_for_ledger {
            let (ok, error, result_bytes) = match &mapped {
                Ok(out) => (true, None, u32::try_from(out.len()).unwrap_or(u32::MAX)),
                Err(ToolCallError::Failed(msg) | ToolCallError::UnknownTool(msg)) => {
                    (false, Some(msg.chars().take(160).collect()), 0)
                }
            };
            self.0.automations.record_ide_mcp_invocation(
                &self.0,
                &task_id,
                ide_agent::McpInvocationRecord {
                    tool_name: name.to_owned(),
                    plugin: Some(ide_agent::AgentPluginRef {
                        ecosystem: ide_agent::AgentPluginEcosystem::IdeCore,
                        id: "openidea".into(),
                        name: "OpenIDEA Core MCP".into(),
                    }),
                    started_ms,
                    duration_ms,
                    confirm_wait_ms,
                    ok,
                    error,
                    result_bytes,
                    turn_index: 0,
                },
            );
        }
        mapped
    }
}

impl Registry {
    #[allow(clippy::too_many_arguments)]
    fn call_plugin(
        &self,
        window: String,
        project: Arc<crate::Project>,
        root: &Path,
        plugins: Arc<crate::plugins::PluginHost>,
        plugin: String,
        tool: String,
        metadata: ide_mcp::Tool,
        arguments: &str,
        cancel: CancellationToken,
        client: &str,
        caller_session: Option<&ide_agent::McpCallerSession>,
    ) -> Result<String, ToolCallError> {
        let started_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        let started = std::time::Instant::now();
        let confirm_wait = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let full_tool_name = metadata.name.clone();
        let plugin_name = plugins
            .list(Some(root))
            .plugins
            .into_iter()
            .find(|p| p.id == plugin)
            .map(|p| p.name)
            .unwrap_or_else(|| plugin.clone());
        let run = || -> ide_core::IdeResult<String> {
            let args = serde_json::from_str(arguments).map_err(|e| IdeError::invalid(e.to_string()))?;
            let call = tool::Call {
                host: self.0.clone(),
                project: project.clone(),
                root: root.to_path_buf(),
                window: window.clone(),
                args,
                cancel: cancel.clone(),
                client: client.into(),
                caller_session: caller_session.cloned(),
                tool: metadata.name,
                confirm_wait_ms: confirm_wait.clone(),
            };
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            plugins.require_exposed(
                &plugin,
                &tool,
                root,
                Host::is_project_window(&window).then_some(window.as_str()),
            )?;
            if metadata.destructive {
                self.0.runtime.block_on(call.confirm(&metadata.description, None))?;
            }
            if !metadata.read_only {
                call.require_trust()?;
            }
            let invocation = ide_plugin::Invocation {
                client: Host::is_project_window(&window).then_some(window),
                workspace_root: Some(root.to_path_buf()),
                confirmed_tool_call: metadata.destructive && !metadata.read_only,
                ..Default::default()
            };
            plugins.call_mcp_tool(&plugin, &tool, arguments, invocation, &cancel)
        };
        let mapped = run().map_err(|e| ToolCallError::Failed(e.message));
        let duration_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        let confirm_wait_ms =
            u32::try_from(confirm_wait.load(std::sync::atomic::Ordering::Relaxed)).unwrap_or(u32::MAX);
        if let Some(caller) = caller_session {
            let (ok, error, result_bytes) = match &mapped {
                Ok(out) => (true, None, u32::try_from(out.len()).unwrap_or(u32::MAX)),
                Err(ToolCallError::Failed(msg) | ToolCallError::UnknownTool(msg)) => {
                    (false, Some(msg.chars().take(160).collect()), 0)
                }
            };
            self.0.automations.record_ide_mcp_invocation(
                &self.0,
                &caller.task_id,
                ide_agent::McpInvocationRecord {
                    tool_name: full_tool_name,
                    plugin: Some(ide_agent::AgentPluginRef {
                        ecosystem: ide_agent::AgentPluginEcosystem::IdeWasm,
                        id: plugin,
                        name: plugin_name,
                    }),
                    started_ms,
                    duration_ms,
                    confirm_wait_ms,
                    ok,
                    error,
                    result_bytes,
                    turn_index: 0,
                },
            );
        }
        mapped
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn restricted_mode_excludes_execution_tools() {
        let mut tool = super::tools(false).remove(0).metadata;
        assert!(super::allowed(&tool, false));
        tool.read_only = false;
        assert!(!super::allowed(&tool, false));
        assert!(super::allowed(&tool, true));
    }

    #[test]
    fn dev_container_tools_that_start_run_or_stop_are_not_read_only() {
        let tools = super::devcontainer::tools();
        let read_only = |name: &str| tools.iter().find(|t| t.metadata.name == name).unwrap().metadata.read_only;
        assert!(read_only("devcontainer_status") && read_only("devcontainer_logs"));
        for name in ["devcontainer_up", "devcontainer_exec", "devcontainer_stop"] {
            assert!(!read_only(name), "{name}");
        }
        assert_eq!(tools.len(), 5);
    }
}

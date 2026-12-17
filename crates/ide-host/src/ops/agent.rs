//! Agents tool window: coding agent tasks of the project (over ACP). In a remote
//! window they run on the host, next to the project they work on.
use super::{Channel, blocking, blocking_value, fs::KnownText};
use crate::Host;
use crate::agent_secrets::{AgentSecrets, Kept};
use crate::mcp_oauth::{McpSignIn, McpSignInPage};
use ide_agent::file_version;
use ide_agent::registry::{AgentRegistry, RegistryPaths};
use ide_agent::statusline::{input, run};
use ide_agent::{
    AcpImportOutcome, AgentAcceptOutcome, AgentAutomation, AgentBackgroundOutput, AgentBatchCreated, AgentChange,
    AgentChanges, AgentChangesView, AgentCliInstallResult, AgentCliOffer, AgentCliUpdateResult, AgentCommand,
    AgentContextUsage, AgentEntry, AgentEvent, AgentHistorySearchResult, AgentLoginEvent, AgentMarketplaceBrowseResult,
    AgentMemoryCatalog, AgentMemoryOverrides, AgentMemorySettings, AgentModelCatalog, AgentPluginCatalog,
    AgentPluginPreview, AgentPluginSettings, AgentProbe, AgentPrompt, AgentProvider, AgentProviderMemoryPolicy,
    AgentQueued, AgentRecordedChange, AgentRecoveryReport, AgentSkillMode, AgentSkillPolicy, AgentSkillState,
    AgentStagedAttachment, AgentTask, AutoMemoryMode, AutomationRun, AutomationRunsPage, AutomationSnapshot,
    AutomationTrigger, AutomationWorkspace, ClaudeAuthStatus, CopilotAuthStatus, CreateAgentMemoryInput,
    CreateSessionScheduleInput, CustomAgentInput, ExternalSession, InstallAgentPluginRequest,
    InstallRemoteSkillRequest, Isolation, LoginLaunch, McpExternalSource, McpImportSelection, McpProbeResult,
    McpRegistryPage, McpScope, McpServer, McpServerInput, McpTransport, NewAgentBatch, NewAgentBatchTarget,
    NewAgentTask, ObservabilityCatalog, ObservabilityScope, OtelExportResult, PromoteAgentMemoryInput,
    RemoteSkillBrowseResult, RemoteSkillPreview, SaveAutomationInput, SessionObservabilityReport, SessionSchedule,
    SessionScope, SkillsPolicy, WorkspaceObservabilityFilter, WorkspaceObservabilityReport,
};
use ide_command::command;
use ide_core::error::ErrorKind;
use ide_core::{
    CancellationToken, FileEdit, IdeError, IdeEvent, IdeResult, IpcPath, Pos, Range, RequestId, SharedSink, TaskId,
    TextEdit, WorkspaceEdit,
};
use ide_tools::InstallEvent;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

/// Streams the project's agent events to `subscriber`, one of the project's windows (a remote
/// host sees them all as one `window`); returns every task.
#[command(trust = always)]
pub fn agent_subscribe(
    host: &Host,
    window: &str,
    on_event: Channel<AgentEvent>,
    subscriber: String,
) -> IdeResult<Vec<AgentTask>> {
    let sink: ide_agent::AgentSink = std::sync::Arc::new(move |e| {
        let _ = on_event.send(e);
    });
    let subscriber = subscriber_key(host, window, &subscriber);
    let scope = crate::automations::AutomationTaskScope::for_window(host, window);
    let mut by_id: std::collections::HashMap<String, AgentTask> = std::collections::HashMap::new();
    match host.project(window) {
        Ok(proj) => {
            for t in proj.agents.subscribe_as(&subscriber, sink.clone()) {
                by_id.insert(t.id.clone(), t);
            }
        }
        Err(e) => {
            // Without an open project, `scope.allowed_roots` is empty (no wildcard!) so ONLY
            // `ChatOnly` tasks may be subscribed if any exist.
            let extras = host.automations.subscribe_window_extras(host, &scope, &subscriber, sink);
            if extras.is_empty() {
                return Err(e);
            }
            for t in extras {
                by_id.insert(t.id.clone(), t);
            }
            let mut list: Vec<AgentTask> = by_id.into_values().collect();
            list.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
            return Ok(list);
        }
    }
    for extra in host.automations.subscribe_window_extras(host, &scope, &subscriber, sink) {
        by_id.insert(extra.id.clone(), extra);
    }
    let mut list: Vec<AgentTask> = by_id.into_values().collect();
    list.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
    Ok(list)
}

/// [`agent_subscribe`] for a phone link: `[tasks, commands, commandIndices, subagents,
/// subagentIndices]` as gzip-compressed JSON, each distinct slash command and subagent sent once
/// and `…Indices[i]` naming task `i`'s.
#[command(trust = always)]
pub async fn agent_subscribe_mobile(
    host: &std::sync::Arc<Host>,
    window: &str,
    on_event: Channel<AgentEvent>,
    subscriber: String,
) -> IdeResult<String> {
    let host = host.clone();
    let window = window.to_owned();
    blocking(move || {
        let mut tasks = agent_subscribe(&host, &window, on_event, subscriber)?;
        // The same descriptions of commands and subagents recur across sessions, farther apart
        // than gzip's history window. Send each distinct one once, preserving task order.
        let (commands, command_indices) = distinct(tasks.iter_mut().map(|t| std::mem::take(&mut t.commands)))?;
        let (subagents, subagent_indices) = distinct(tasks.iter_mut().map(|t| std::mem::take(&mut t.subagent_types)))?;
        gzip_json(&(tasks, commands, command_indices, subagents, subagent_indices))
    })
    .await
}

/// Each distinct value of `lists` once, and for each list the indices of its values.
fn distinct<T: serde::Serialize>(lists: impl Iterator<Item = Vec<T>>) -> IdeResult<(Vec<T>, Vec<Vec<usize>>)> {
    let mut values = Vec::new();
    let mut by_value = std::collections::HashMap::new();
    let mut indices = Vec::new();
    for list in lists {
        let mut row = Vec::with_capacity(list.len());
        for value in list {
            let key = serde_json::to_string(&value).map_err(std::io::Error::other)?;
            let index = by_value.entry(key).or_insert_with(|| {
                values.push(value);
                values.len() - 1
            });
            row.push(*index);
        }
        indices.push(row);
    }
    Ok((values, indices))
}

/// What `subscriber` of `window` is subscribed as: the windows of a shared project, a phone's
/// among them, may each name themselves `main`.
fn subscriber_key(host: &Host, window: &str, subscriber: &str) -> String {
    let owner = host.owner_window(window);
    if subscriber == owner { subscriber.to_owned() } else { format!("{owner}/{subscriber}") }
}

/// Reads or updates the project's pins, groups and manual task order.
#[command(trust = always)]
pub async fn agent_organize(
    host: &Host,
    window: &str,
    root: IpcPath,
    revision: u32,
    organization: Option<ide_agent::AgentTaskOrganization>,
) -> IdeResult<(bool, u32, ide_agent::AgentTaskOrganization)> {
    let project = host.project(window)?;
    if project.root != root.0 {
        return Err(IdeError::cancelled());
    }
    host.blocking(move || project.agents.organize(revision, organization)).await
}

/// Stops the events of a window that closed.
#[command(trust = always)]
pub fn agent_unsubscribe(host: &Host, window: &str, subscriber: String) -> IdeResult<()> {
    let subscriber = subscriber_key(host, window, &subscriber);
    host.automations.unsubscribe_window_extras(&subscriber);
    if let Ok(proj) = host.project(window) {
        proj.agents.unsubscribe(&subscriber);
    }
    Ok(())
}

/// Streams the agent events of EVERY open project to `subscriber` (a window's cross-project
/// view), a shared manager's tasks only once, and announces roots joining and leaving with
/// `Subscribed`/`Unsubscribed`; returns the deduped task snapshot of all projects.
#[command(trust = always)]
pub fn agent_subscribe_all(
    host: &Host,
    subscriber: String,
    on_event: Channel<AgentEvent>,
) -> IdeResult<Vec<AgentTask>> {
    let sink: ide_agent::AgentSink = std::sync::Arc::new(move |e| {
        let _ = on_event.send(e);
    });
    Ok(host.automations.subscribe_all(host, &subscriber, sink))
}

/// Stops a window's cross-project agent events (its view closed, or the window did).
#[command(trust = always)]
pub fn agent_unsubscribe_all(host: &Host, subscriber: String) -> IdeResult<()> {
    host.automations.unsubscribe_all(&subscriber);
    Ok(())
}

/// Reads the ACP registry's install state for every provider from disk, so it runs on the
/// blocking pool.
#[command(trust = trusted)]
pub async fn agent_providers(host: &Host, window: &str) -> IdeResult<Vec<AgentProvider>> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let paths = registry_paths(host);
    host.blocking(move || {
        let mut providers = agents.providers();
        ide_agent::registry::mark_updates(&paths, &mut providers);
        Ok(providers)
    })
    .await
}

/// Shared model service profiles. Saved API keys never leave the project host.
#[command(trust = trusted)]
pub async fn agent_model_services(host: &Host, window: &str) -> IdeResult<ide_ai::AiCatalog> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.model_services()).await
}

#[command(trust = trusted)]
pub async fn agent_set_model_services(
    host: &Host,
    window: &str,
    services: ide_ai::AiCatalog,
) -> IdeResult<ide_ai::AiCatalog> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.set_model_services(services)).await
}

/// Lists models without sending a prompt or saving edits.
#[command(trust = trusted)]
pub async fn agent_test_model_service(host: &Host, window: &str, service: ide_ai::AiService) -> IdeResult<Vec<String>> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let resolved = host.blocking(move || agents.resolve_model_service(service)).await?;
    resolved.list_models().await
}

/// Explicit, potentially billable test of one model.
#[command(trust = trusted)]
pub async fn agent_test_model(
    host: &Host,
    window: &str,
    service: ide_ai::AiService,
    model: ide_ai::AiModel,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let resolved = host.blocking(move || agents.resolve_model_service(service)).await?;
    resolved.test_model(&model).await
}

/// Sends one prompt to a model of a saved provider and returns its reply: no agent, tools or session.
#[command(trust = trusted)]
pub async fn agent_complete_prompt(
    host: &Host,
    window: &str,
    service: String,
    model: String,
    protocol: ide_ai::AiProtocol,
    prompt: String,
) -> IdeResult<String> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    let (service, model) = host.blocking(move || agents.model_of_service(&service, &model, protocol)).await?;
    service.complete(&model, &prompt).await
}

/// Hermes Agent profiles on this machine (`default` first); empty without Hermes.
#[command(trust = trusted)]
pub async fn agent_hermes_profiles(host: &Host, window: &str) -> IdeResult<Vec<ide_agent::hermes::HermesProfile>> {
    host.require_trust(window)?;
    let root = ide_agent::hermes::root(dirs::home_dir().as_deref());
    blocking_value(move || root.map(|r| ide_agent::hermes::labeled_profiles(&r)).unwrap_or_default()).await
}

/// Refreshes the model catalog; force bypasses freshness, not the cooldown.
/// Reads provider config and resolves the agent executable on PATH, so it runs on the
/// blocking pool.
#[command(trust = trusted)]
pub async fn agent_refresh_models(
    host: &Host,
    window: &str,
    provider: String,
    force: bool,
    model: Option<String>,
) -> IdeResult<AgentModelCatalog> {
    // Refreshes the selected agent's model catalog without sending a prompt.
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.refresh_models(&provider, force, model.as_deref())).await
}

/// Probes Copilot's model catalog for a staged GitHub account without persisting until Apply.
#[command(trust = trusted)]
pub async fn agent_preview_copilot_models(
    host: &Host,
    window: &str,
    account: String,
    model: Option<String>,
) -> IdeResult<AgentModelCatalog> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    agents.preview_copilot_models(&account, model.as_deref()).await
}

fn clear_provider_limits_across_projects(host: &Host, provider: &str) {
    for project in host.projects() {
        project.agents.clear_usage_limits(provider);
    }
}

/// Overrides built-in agent `id`'s command with `command` (its agent file keeps the
/// built-in's driver and arguments), or returns it to auto-detection with `None`.
#[command(trust = trusted)]
pub fn agent_set_command(host: &Host, window: &str, id: String, command: Option<String>) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.set_builtin_command(&id, command)?;
    clear_provider_limits_across_projects(host, &id);
    Ok(())
}

/// The installs agent `id`'s Executable setting can choose, with their versions, and the
/// executable used for sign-in. Probes each install's `--version`.
#[command(trust = trusted)]
pub async fn agent_executables(host: &Host, window: &str, id: String) -> IdeResult<ide_agent::AgentExecutables> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.executables(&id)).await
}

/// Sets additional launch arguments for a built-in ACP agent; an empty list resets them.
#[command(trust = trusted)]
pub fn agent_set_additional_args(host: &Host, window: &str, id: String, args: Vec<String>) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.set_builtin_additional_args(&id, args)
}

/// Environment variables built-in agent `id`, or an instance of one, starts with (saved in
/// its agent file); an empty map clears them.
#[command(trust = trusted)]
pub fn agent_set_env(
    host: &Host,
    window: &str,
    id: String,
    env: std::collections::BTreeMap<String, String>,
) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.set_builtin_env(&id, env)?;
    clear_provider_limits_across_projects(host, &id);
    Ok(())
}

/// Default Copilot CLI sign-in status alongside authenticated `github.com` accounts in `gh`.
#[command(trust = outside_restricted)]
pub async fn agent_copilot_auth_status(host: &Host, window: &str) -> IdeResult<CopilotAuthStatus> {
    host.require_trust_if_project(window)?;
    match host.project(window) {
        Ok(project) => Ok(project.agents.copilot_auth_status().await),
        Err(_) => {
            let custom_dir = host.config_dir.join("agents");
            let cwd = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
            Ok(ide_agent::copilot_auth_status_with(Some(&custom_dir), None, &cwd).await)
        }
    }
}

/// The account Claude Code agent `id` is signed in to; `None` when unknown.
#[command(trust = outside_restricted)]
pub async fn agent_claude_auth_status(host: &Host, window: &str, id: String) -> IdeResult<Option<ClaudeAuthStatus>> {
    host.require_trust_if_project(window)?;
    if let Ok(project) = host.project(window) {
        let agents = project.agents.clone();
        return host.blocking(move || Ok(agents.claude_auth_status(&id))).await;
    }
    let custom_dir = host.config_dir.join("agents");
    let secrets = host.agent_secrets.clone();
    let cwd = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    host.blocking(move || {
        Ok(ide_agent::claude_auth_status_without_project(Some(&custom_dir), Some(secrets.as_ref()), &cwd, &id))
    })
    .await
}

const REMOTE_SESSION_ENV_VARS: [&str; 5] =
    ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "CODESPACES", "REMOTE_CONTAINERS"];

fn prepare_login_launch_env(
    is_remote: bool,
    target_is_gh: bool,
    env: &mut std::collections::BTreeMap<String, String>,
    host_has: impl Fn(&str) -> bool,
) {
    let has_non_empty = |env: &std::collections::BTreeMap<String, String>, key: &str| {
        env.get(key).is_some_and(|v| !v.is_empty()) || host_has(key)
    };
    // Skip `gh`'s `termenv` OSC 11 background-color probe during interactive login (`gh auth login`
    // renders no markdown); if an OSC 11 reply arrives late over a PTY or SSH link, `survey` aborts
    // with `unexpected escape sequence from terminal: ['\x1b' ']']`.
    if target_is_gh && !has_non_empty(env, "GLAMOUR_STYLE") {
        env.insert("GLAMOUR_STYLE".into(), "notty".into());
    }
    if !is_remote {
        return;
    }
    // `openidea-server` spawns sign-in commands in a real PTY even inside WSL, dev containers,
    // and `--web`, where `SSH_*` variables are absent; mark the session remote so CLIs such as
    // `copilot login` choose OAuth device-code sign-in over a remote-only loopback server.
    if !REMOTE_SESSION_ENV_VARS.iter().any(|key| has_non_empty(env, key)) {
        env.insert("REMOTE_CONTAINERS".into(), "1".into());
    }
    if target_is_gh && !has_non_empty(env, "GH_BROWSER") && !has_non_empty(env, "BROWSER") {
        env.insert("GH_BROWSER".into(), "true".into());
    }
}

/// `codex login` waits for the browser redirect on a loopback port of this host, which a browser on
/// the user's machine can't reach, and ignores the remote markers above.
fn use_device_auth(is_remote: bool, id: &str, args: &mut Vec<String>) {
    if is_remote && matches!(id, "codex" | "codex-acp") && *args == ["login"] {
        args.push("--device-auth".into());
    }
}

fn apply_remote_login_env(host: &Host, cwd: &std::path::Path, target_is_gh: bool, launch: &mut LoginLaunch) {
    let cwd = if cwd.is_dir() { cwd.to_path_buf() } else { dirs::home_dir().unwrap_or_else(std::env::temp_dir) };
    prepare_login_launch_env(host.environment.is_remote(), target_is_gh, &mut launch.env, |key| {
        ide_core::process::host_var_os_in(&cwd, key).is_some_and(|v| !v.is_empty())
    });
}

fn spawn_login_pty(
    host: &Host,
    window: &str,
    cwd: std::path::PathBuf,
    launch: LoginLaunch,
    cols: u16,
    rows: u16,
    on_event: Channel<AgentLoginEvent>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    crate::ops::term::apply_output_rate(host, window);
    let cwd = if cwd.is_dir() { cwd } else { dirs::home_dir().unwrap_or_else(std::env::temp_dir) };
    let options = ide_terminal::TerminalOptions {
        cwd: cwd.into(),
        shell: Some(launch.program.to_string_lossy().into_owned()),
        args: launch.args,
        env: launch.env,
        cols: if cols == 0 { 80 } else { cols },
        rows: if rows == 0 { 20 } else { rows },
        shell_integration: false,
        use_project_sdks: false,
    };
    let exit_channel = on_event.clone();
    host.terminals.spawn_program(
        options,
        (format!("agent-login:{window}"), host.owner_window(window).to_owned()),
        host.window_sink(window),
        Box::new(move |data| {
            let _ = on_event.send(AgentLoginEvent::Output { data });
        }),
        Some(std::sync::Arc::new(move |code| {
            let _ = exit_channel.send(AgentLoginEvent::Exited { code });
        })),
    )
}

async fn resolve_login_launch(
    host: &Host,
    window: &str,
    id: &str,
    enterprise_host: Option<&str>,
) -> IdeResult<(std::path::PathBuf, LoginLaunch, String)> {
    let agent = id.to_owned();
    let enterprise_host = enterprise_host.map(str::to_owned);
    match host.project(window) {
        Ok(project) => {
            let root = project.root.clone();
            let agents = project.agents.clone();
            let base = agents.base_provider_id(&agent);
            let launch =
                host.blocking(move || agents.login_launch_with_host(&agent, enterprise_host.as_deref())).await?;
            Ok((root, launch, base))
        }
        Err(_) => {
            let custom_dir = host.config_dir.join("agents");
            let secrets = host.agent_secrets.clone();
            let cwd = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
            let cwd_for_lookup = cwd.clone();
            let (launch, base) = host
                .blocking(move || {
                    let base = ide_agent::base_provider_id_without_project(Some(&custom_dir), &agent);
                    ide_agent::login_launch_without_project_and_host(
                        Some(&custom_dir),
                        Some(secrets.as_ref()),
                        &cwd_for_lookup,
                        &agent,
                        enterprise_host.as_deref(),
                    )
                    .map(|launch| (launch, base))
                })
                .await?;
            Ok((cwd, launch, base))
        }
    }
}

/// Starts agent `id`'s interactive sign-in flow in an IDE-managed PTY and streams its output and exit code.
#[command(trust = outside_restricted)]
pub async fn agent_login_spawn(
    host: &Host,
    window: &str,
    id: String,
    cols: u16,
    rows: u16,
    enterprise_host: Option<String>,
    on_event: Channel<AgentLoginEvent>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    host.require_trust_if_project(window)?;
    let (cwd, mut launch, base) = resolve_login_launch(host, window, &id, enterprise_host.as_deref()).await?;
    clear_provider_limits_across_projects(host, &id);
    apply_remote_login_env(host, &cwd, false, &mut launch);
    use_device_auth(host.environment.is_remote(), &base, &mut launch.args);
    spawn_login_pty(host, window, cwd, launch, cols, rows, on_event)
}

/// Starts `gh auth login --hostname github.com` in an IDE-managed PTY (with ambient token
/// variables cleared) and streams its output and exit code.
#[command(trust = outside_restricted)]
pub async fn agent_gh_login_spawn(
    host: &Host,
    window: &str,
    cols: u16,
    rows: u16,
    on_event: Channel<AgentLoginEvent>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    host.require_trust_if_project(window)?;
    let cwd = host
        .project(window)
        .map(|p| p.root.clone())
        .unwrap_or_else(|_| dirs::home_dir().unwrap_or_else(std::env::temp_dir));
    let mut launch = host.blocking(ide_agent::gh_login_launch).await?;
    apply_remote_login_env(host, &cwd, true, &mut launch);
    spawn_login_pty(host, window, cwd, launch, cols, rows, on_event)
}

/// Saves a new custom ACP agent, or an instance of a built-in agent, through its agent
/// file; refuses built-in and ACP Registry ids and taken ids.
#[command(trust = trusted)]
pub async fn agent_custom_save(host: &Host, window: &str, input: CustomAgentInput) -> IdeResult<()> {
    host.require_trust(window)?;
    let id = input.id.clone();
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.save_custom_agent(input)).await?;
    clear_provider_limits_across_projects(host, &id);
    Ok(())
}

/// Sets the SVG or PNG file (a path on this host) shown as custom agent `id`'s logo, or with `dark`
/// its logo in dark themes; `None` clears it.
#[command(trust = trusted)]
pub async fn agent_custom_set_icon(
    host: &Host,
    window: &str,
    id: String,
    dark: bool,
    icon: Option<String>,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.set_custom_agent_icon(&id, dark, icon.as_deref())).await
}

/// Removes a custom agent's file (registry installs go through `agent_registry_remove`).
#[command(trust = trusted)]
pub async fn agent_custom_remove(host: &Host, window: &str, id: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let remove_id = id.clone();
    host.blocking(move || agents.remove_custom_agent(&remove_id)).await?;
    clear_provider_limits_across_projects(host, &id);
    Ok(())
}

/// Imports a JetBrains `acp.json` file's `agent_servers` entries as custom agents.
#[command(trust = trusted)]
pub async fn agent_custom_import(host: &Host, window: &str, text: String) -> IdeResult<Vec<AcpImportOutcome>> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.import_acp_agents(&text)).await
}

/// Where ACP Registry agents are saved (`<config>/agents`, like the user's own) and installed.
pub(crate) fn registry_paths(host: &Host) -> RegistryPaths {
    RegistryPaths::new(&host.config_dir, &host.local_data_dir)
}

/// Agents of the ACP Registry this machine can run, with what is installed; the list
/// saved earlier when the registry is unreachable. Cancel with `cancel_request(request)`.
#[command(trust = always)]
pub async fn agent_registry_list(host: &Host, request: RequestId) -> IdeResult<AgentRegistry> {
    let paths = registry_paths(host);
    let cancel = host.begin_request(request);
    let result = blocking(move || ide_agent::registry::list(&paths, &cancel)).await;
    host.end_request(request);
    let mut registry = result?;
    let installing = installing();
    for agent in &mut registry.agents {
        agent.installing = installing.contains(&agent.id);
    }
    Ok(registry)
}

/// Registry installs in progress, by agent id. An install outlives the Settings page
/// that started it, so a second one of the same agent is refused rather than racing it
/// for the same folder.
static INSTALLING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

fn installing() -> std::sync::MutexGuard<'static, HashSet<String>> {
    INSTALLING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Marks agent `id` as installing until dropped.
struct Installing(String);

impl Installing {
    fn begin(id: &str) -> IdeResult<Self> {
        if !installing().insert(id.to_owned()) {
            return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{id} is already being installed")));
        }
        Ok(Self(id.to_owned()))
    }
}

impl Drop for Installing {
    fn drop(&mut self) {
        installing().remove(&self.0);
    }
}

/// Installs the registry's current version of agent `id` (also to update it), streaming
/// progress through `on_event`. Cancel with `cancel_request(request)`.
#[command(trust = always)]
pub async fn agent_registry_install(
    host: &Host,
    id: String,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<()> {
    // The agent then shows in `agent_providers`.
    let paths = registry_paths(host);
    let public_npm_fallback = !host.configured_registries_only();
    let downloads = host.tool_downloads();
    let installing = Installing::begin(&id)?;
    let cancel = host.begin_request(request);
    // Also a background task of every project window, so it stays visible and can be
    // stopped there once the Settings page is closed.
    let task = TaskId::next();
    let title = format!("Installing {id}");
    let sinks: Vec<SharedSink> = host.projects().iter().map(|p| p.sink.clone()).collect();
    let report = move |message: Option<String>, fraction: Option<f32>, done: bool| {
        for sink in &sinks {
            sink.emit(IdeEvent::Task {
                id: task,
                title: title.clone(),
                message: message.clone(),
                fraction,
                done,
                cancellable: !done,
            });
        }
    };
    let result = blocking(move || {
        let _installing = installing;
        let _cancel = ide_core::task::on_cancel(task, {
            let cancel = cancel.clone();
            move || cancel.cancel()
        });
        report(None, None, false);
        let result = ide_agent::registry::install(&paths, &id, &downloads, public_npm_fallback, &cancel, &|e| {
            match &e {
                InstallEvent::Line { text } => report(Some(text.clone()), None, false),
                InstallEvent::Progress { fraction, message } => {
                    report(Some(message.clone()), fraction.map(|f| f as f32), false)
                }
            }
            let _ = on_event.send(e);
        });
        report(None, Some(1.0), true);
        result
    })
    .await;
    host.end_request(request);
    result?;
    for project in host.projects() {
        project.agents.reload_providers();
    }
    Ok(())
}

/// Removes a registry agent: its agent file and installed files.
#[command(trust = always)]
pub async fn agent_registry_remove(host: &Host, id: String) -> IdeResult<()> {
    let paths = registry_paths(host);
    blocking(move || ide_agent::registry::remove(&paths, &id)).await?;
    for project in host.projects() {
        project.agents.reload_providers();
    }
    Ok(())
}

/// Slash commands to complete for `provider` in `task`'s directory, or in the project
/// before a task exists (skills and custom commands on disk included).
#[command(trust = always)]
pub async fn agent_commands(
    host: &Host,
    window: &str,
    provider: String,
    task: Option<String>,
) -> IdeResult<Vec<AgentCommand>> {
    host.project(window)?.agents.commands(&provider, task.as_deref()).await
}

/// Entries of `task`'s conversation, or of its subagent `subagent`'s. On the blocking pool:
/// the first read of a saved conversation parses its task file, and a long one is cloned
/// and serialised.
#[command(trust = always)]
pub async fn agent_entries(
    host: &Host,
    window: &str,
    task: String,
    subagent: Option<String>,
) -> IdeResult<Vec<AgentEntry>> {
    host.automations.route_entries(host, window, task, subagent, <[AgentEntry]>::to_vec).await
}

/// Image data (base64) a conversation is sent with; one with more sends references instead. The
/// web view holds the whole response as one string, which must stay far below its limits.
const INLINE_IMAGE_BYTES: usize = 16 * 1024 * 1024;

#[derive(serde::Serialize, specta::Type)]
pub struct Conversation {
    entries: Vec<AgentEntry>,
    /// The images left out of `entries` (their `data` is empty), to read with `agent_entry_image`.
    images: Vec<MobileImageRef>,
}

impl Conversation {
    fn select(entries: &[AgentEntry], inline: usize) -> Self {
        let total: usize = entries.iter().flat_map(entry_images).map(|image| image.data.len()).sum();
        if total <= inline {
            return Self { entries: entries.to_vec(), images: Vec::new() };
        }
        let mut images = Vec::new();
        // One entry at a time: a copy of the whole conversation would double its images.
        let entries = entries
            .iter()
            .enumerate()
            .map(|(i, entry)| {
                let mut entry = entry.clone();
                detach_images(&mut entry, i as u32, &mut images);
                entry
            })
            .collect();
        Self { entries, images }
    }
}

/// Searches the messages of the project's saved conversations. `cancel_request(request)` ends it.
#[command(trust = always)]
pub async fn agent_search_history(
    host: &Host,
    window: &str,
    request: RequestId,
    query: String,
    limit: u32,
) -> IdeResult<AgentHistorySearchResult> {
    let agents = host.project(window)?.agents.clone();
    let cancel = host.begin_project_request(window, request);
    let result = tokio::select! {
        () = cancel.cancelled() => Err(IdeError::cancelled()),
        result = agents.search_history(&query, limit.min(100)) => result,
    };
    host.end_request(request);
    result
}

/// [`agent_entries`] for showing the conversation: its images come as references when there are
/// too many of them for one response.
#[command(trust = always)]
pub async fn agent_conversation(
    host: &Host,
    window: &str,
    task: String,
    subagent: Option<String>,
) -> IdeResult<Conversation> {
    host.automations
        .route_entries(host, window, task, subagent, |entries| Conversation::select(entries, INLINE_IMAGE_BYTES))
        .await
}

fn entry_images(entry: &AgentEntry) -> &[ide_agent::AgentImage] {
    match entry {
        AgentEntry::User { images, .. } | AgentEntry::Tool { images, .. } => images,
        _ => &[],
    }
}

/// Takes the image data out of the entry at `index` of its conversation.
fn detach_images(entry: &mut AgentEntry, index: u32, refs: &mut Vec<MobileImageRef>) {
    let (AgentEntry::User { images, .. } | AgentEntry::Tool { images, .. }) = entry else { return };
    for (i, image) in images.iter_mut().enumerate() {
        let data = std::mem::take(&mut image.data);
        let (width, height) = mobile_images::dimensions(&data).unwrap_or_default();
        refs.push(MobileImageRef {
            entry: index,
            index: i as u32,
            hash: blake3::hash(data.as_bytes()).to_hex().to_string(),
            width,
            height,
        });
    }
}

#[derive(serde::Serialize, specta::Type)]
pub struct MobileConversation {
    /// Absolute index of the first entry in the compressed page.
    start: u32,
    entries: String,
    images: Vec<MobileImageRef>,
    /// Earlier turn markers for navigation, sent only on opening the conversation.
    earlier: Vec<(u32, String)>,
}

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
pub struct MobileImageRef {
    entry: u32,
    index: u32,
    hash: String,
    width: u32,
    height: u32,
}

pub(in crate::ops) mod mobile_images;

/// Read backwards from an exclusive entry index. An explicit start is for Find or a turn jump.
#[command(trust = always)]
pub async fn agent_entries_mobile(
    host: &Host,
    window: &str,
    task: String,
    subagent: Option<String>,
    before: Option<u32>,
    from: Option<u32>,
) -> IdeResult<MobileConversation> {
    let page = host
        .automations
        .route_entries(host, window, task, subagent, move |entries| HistoryPage::select(entries, before, from))
        .await??;
    blocking(move || page.encode()).await
}

/// Uncompressed text budget for one paged history response (before gzip/base64), keeping even
/// explicit `from` range reads far below the JSON-RPC outbound queue and per-call write timeout.
const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;

fn diffs_wire_bytes(diffs: &[ide_agent::AgentToolDiff]) -> usize {
    diffs.iter().map(|d| 64 + d.path.0.as_os_str().len() + d.preview.as_ref().map_or(0, |p| p.patch.len())).sum()
}

/// Fast estimate of one entry's serialized wire bytes (excluding image data detached by `encode`).
fn entry_wire_bytes(entry: &AgentEntry) -> usize {
    const BASE: usize = 128;
    match entry {
        AgentEntry::User { text, attachments, turn_diffs, .. } => {
            BASE + text.len() + attachments.iter().map(String::len).sum::<usize>() + diffs_wire_bytes(turn_diffs)
        }
        AgentEntry::Agent { text, .. } | AgentEntry::Thought { text, .. } | AgentEntry::Message { text, .. } => {
            BASE + text.len()
        }
        AgentEntry::Tool { title, kind, locations, output, diffs, command, raw_command, description, .. } => {
            BASE + title.len()
                + kind.len()
                + locations.iter().map(|p| p.0.as_os_str().len()).sum::<usize>()
                + output.as_ref().map_or(0, String::len)
                + diffs_wire_bytes(diffs)
                + command.as_ref().map_or(0, String::len)
                + raw_command.as_ref().map_or(0, |s| s.len())
                + description.as_ref().map_or(0, String::len)
        }
        AgentEntry::Subagent { title, description, error, prompt, reply, activity, .. } => {
            BASE + title.as_ref().map_or(0, String::len)
                + description.as_ref().map_or(0, String::len)
                + error.as_ref().map_or(0, String::len)
                + prompt.as_ref().map_or(0, String::len)
                + reply.as_ref().map_or(0, String::len)
                + activity.as_ref().map_or(0, String::len)
        }
        AgentEntry::Plan { items, explanation } => {
            BASE + explanation.as_ref().map_or(0, String::len)
                + items.iter().map(|item| 32 + item.content.len()).sum::<usize>()
        }
        AgentEntry::Question { title, questions, chosen, .. } => {
            BASE + title.len()
                + chosen.as_ref().map_or(0, String::len)
                + questions.iter().map(|q| 64 + q.question.len()).sum::<usize>()
        }
        AgentEntry::Permission { title, command, reason, chosen, .. } => {
            BASE + title.len()
                + command.as_ref().map_or(0, String::len)
                + reason.as_ref().map_or(0, String::len)
                + chosen.as_ref().map_or(0, String::len)
        }
        AgentEntry::Notice { title, description, .. } => BASE + title.len() + description.len(),
        AgentEntry::Error { message, .. } => BASE + message.len(),
    }
}

struct HistoryPage {
    start: usize,
    entries: Vec<AgentEntry>,
    earlier: Vec<(u32, String)>,
}

impl HistoryPage {
    fn select(entries: &[AgentEntry], before: Option<u32>, from: Option<u32>) -> IdeResult<Self> {
        Self::select_with_budget(entries, before, from, MAX_PAGE_BYTES)
    }

    fn select_with_budget(
        entries: &[AgentEntry],
        before: Option<u32>,
        from: Option<u32>,
        max_bytes: usize,
    ) -> IdeResult<Self> {
        let end = before.map_or(entries.len(), |i| i as usize);
        let Some(history) = entries.get(..end) else {
            return Err(IdeError::invalid("Conversation changed"));
        };
        // Start at a prompt when possible, but never pull a whole long tool run into one page.
        let mut start = from.map_or_else(|| end.saturating_sub(40), |i| (i as usize).min(end));
        if from.is_none() && start > 0 {
            let floor = end.saturating_sub(80);
            if let Some(i) =
                (floor..=start).rev().find(|&i| matches!(history[i], AgentEntry::User { steered: false, .. }))
            {
                start = i;
            }
        }
        if before.is_none() {
            // A pending interaction must still reach the composer when it fits within the page budget.
            if let Some(i) = history[..start].iter().position(|entry| {
                matches!(
                    entry,
                    AgentEntry::Permission { chosen: None, .. }
                        | AgentEntry::Question { chosen: None, .. }
                        | AgentEntry::Subagent {
                            status: ide_agent::AgentSubagentStatus::Running
                                | ide_agent::AgentSubagentStatus::NeedsInput,
                            ..
                        }
                )
            }) {
                start = i;
            }
        }
        // Always include at least the last entry in `start..end` so oversized entries still make progress.
        if start < end {
            let mut bytes = 0usize;
            for i in (start..end).rev() {
                bytes = bytes.saturating_add(entry_wire_bytes(&history[i]));
                if i < end - 1 && bytes > max_bytes {
                    start = i + 1;
                    break;
                }
            }
        }
        let mut earlier = Vec::new();
        if before.is_none() {
            for (i, entry) in history[..start].iter().enumerate() {
                if let AgentEntry::User { steered: false, text, .. } = entry {
                    earlier.push((i as u32, text.chars().take(80).collect()));
                }
            }
        }
        Ok(Self { start, entries: history[start..].to_vec(), earlier })
    }

    fn encode(mut self) -> IdeResult<MobileConversation> {
        let mut images = Vec::new();
        for (i, entry) in self.entries.iter_mut().enumerate() {
            detach_images(entry, (self.start + i) as u32, &mut images);
        }
        Ok(MobileConversation {
            start: self.start as u32,
            entries: gzip_json(&self.entries)?,
            images,
            earlier: self.earlier,
        })
    }
}

/// Look up the attachment in the same authorized timeline, even for a subagent or automation.
#[command(trust = always)]
pub async fn agent_entry_image(
    host: &Host,
    window: &str,
    task: String,
    subagent: Option<String>,
    image: MobileImageRef,
    thumbnail: bool,
) -> IdeResult<String> {
    let data = host
        .automations
        .route_entries(host, window, task, subagent, move |entries| match entries.get(image.entry as usize)? {
            AgentEntry::User { images, .. } | AgentEntry::Tool { images, .. } => {
                images.get(image.index as usize).map(|img| img.data.clone())
            }
            _ => None,
        })
        .await?;
    blocking(move || mobile_images::resolve(data, &image.hash, thumbnail)).await
}

fn gzip_json(value: &(impl serde::Serialize + ?Sized)) -> IdeResult<String> {
    use base64::Engine as _;
    use flate2::{Compression, write::GzEncoder};
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    {
        use std::io::Write as _;
        let mut buffer = std::io::BufWriter::new(&mut encoder);
        serde_json::to_writer(&mut buffer, value).map_err(std::io::Error::other)?;
        buffer.flush()?;
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(encoder.finish()?))
}

/// Sessions on this machine that no task holds yet, newest first: those of the open project
/// (`SessionScope::Project`), of every worktree of its repository (`SessionScope::Repository`) or
/// of every project (`SessionScope::All`).
#[command(trust = trusted)]
pub async fn agent_external_sessions(
    host: &Host,
    window: &str,
    scope: SessionScope,
) -> IdeResult<Vec<ExternalSession>> {
    // Reads transcripts from disk on the blocking pool.
    let agents = host.project(window)?.agents.clone();
    let mut sessions = blocking({
        let agents = agents.clone();
        move || agents.external_sessions(scope)
    })
    .await?;
    // Other ACP agents list their own sessions, which starts them: only in a trusted project.
    if host.require_trust(window).is_ok() {
        sessions.extend(agents.listed_sessions(scope).await?);
        sessions.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
    }
    Ok(sessions)
}

/// Imports an external session as a task: its first turn loads and replays it.
#[command(trust = trusted)]
pub async fn agent_import_session(
    host: &Host,
    window: &str,
    provider: String,
    session_id: String,
) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    blocking(move || agents.import_session(&provider, &session_id)).await
}

/// Re-read the agent's recording of an imported task.
#[command(trust = trusted)]
pub async fn agent_refresh_session(host: &Host, window: &str, task: String) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.refresh_session(&task).await
}

/// Forks a recorded external session into a new task: its first turn continues the recording
/// as the agent's own fork, under an id the host chooses. `cwd` must be where it was recorded.
#[command(trust = trusted)]
pub async fn agent_fork_session(
    host: &Host,
    window: &str,
    provider: String,
    session_id: String,
    cwd: String,
) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    blocking(move || agents.fork_session(&provider, &session_id, std::path::Path::new(&cwd))).await
}

#[command(trust = trusted)]
pub async fn agent_create(host: &Host, window: &str, request: NewAgentTask) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    let mut request = request;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let root = project.root.clone();
    let requested = request.project_root.take();
    request.project_root = Some(IpcPath(
        host.blocking(move || validate_project_root(&root, requested.as_ref().map(|p| p.0.as_path()))).await?,
    ));
    if let Some(root) = &request.project_root {
        crate::ai_policy::require(&root.0)?;
    }
    project.agents.create(request).await
}

#[command(trust = trusted)]
pub async fn agent_create_batch(host: &Host, window: &str, request: NewAgentBatch) -> IdeResult<AgentBatchCreated> {
    host.require_trust(window)?;
    let mut request = request;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let root = project.root.clone();
    let requested = request.project_root.take();
    request.project_root = Some(IpcPath(
        host.blocking(move || validate_project_root(&root, requested.as_ref().map(|p| p.0.as_path()))).await?,
    ));
    if let Some(root) = &request.project_root {
        crate::ai_policy::require(&root.0)?;
    }
    project.agents.create_batch(request).await
}

/// Evaluates finished parallel attempts in `batch_id` using `target` (or the batch's pre-configured judge).
#[command(trust = trusted)]
pub async fn agent_judge_batch(
    host: &Host,
    window: &str,
    batch_id: String,
    target: Option<NewAgentBatchTarget>,
) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    project.agents.judge_batch(&batch_id, target).await
}

/// Checks out (or creates and checks out) a Git branch in an idle task's working directory.
#[command(trust = trusted)]
pub async fn agent_checkout_branch(
    host: &Host,
    window: &str,
    task: String,
    branch: String,
    create: bool,
) -> IdeResult<ide_vcs::CheckoutOutcome> {
    host.require_trust(window)?;
    host.project(window)?.agents.checkout_branch(&task, &branch, create).await
}

/// Sends a message; while the agent works it is queued, or with `now` it interrupts the turn.
#[command(trust = trusted)]
pub async fn agent_prompt(host: &Host, window: &str, task: String, prompt: AgentPrompt, now: bool) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    if let Ok(project) = host.project(window) {
        crate::ai_policy::require(&project.root)?;
    }
    host.automations.route_prompt(host, window, task, prompt, now).await
}

/// Stages client-uploaded attachment bytes into a read-only folder on the project host.
#[command(trust = trusted)]
pub async fn agent_stage_attachment(
    host: &Host,
    window: &str,
    task: Option<String>,
    name: String,
    data_base64: String,
) -> IdeResult<AgentStagedAttachment> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    project.agents.stage_attachment(task.as_deref(), name, data_base64).await
}

/// Runs a `!` line of the composer in the task's folder with the user's shell, without
/// starting a turn; its output goes to the agent with the next message.
#[command(trust = trusted)]
pub async fn agent_shell(
    host: &Host,
    window: &str,
    task: String,
    command: String,
    request: RequestId,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let cancel = host.begin_request(request);
    let result = agents.run_shell(&task, &command, cancel).await;
    host.end_request(request);
    result
}

/// Answers a non-blocking question, without cancelling the current turn.
#[command(trust = trusted)]
pub async fn agent_answer_question(
    host: &Host,
    window: &str,
    task: String,
    question: String,
    answer: Option<String>,
) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    host.automations.route_answer_question(host, window, task, question, answer).await
}

/// Drops a queued message and returns it (to edit it).
#[command(trust = always)]
pub fn agent_unqueue(host: &Host, window: &str, task: String, queued: String) -> IdeResult<AgentQueued> {
    host.project(window)?.agents.unqueue(&task, &queued)
}

/// Sends a queued message now, interrupting the current turn.
#[command(trust = trusted)]
pub async fn agent_send_queued_now(host: &Host, window: &str, task: String, queued: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    project.agents.send_queued_now(&task, &queued).await
}

#[command(trust = trusted)]
pub async fn agent_review_files(host: &Host, window: &str) -> IdeResult<Vec<ide_agent::review::AgentReviewFile>> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || Ok(agents.review_files())).await
}

#[command(trust = trusted)]
pub async fn agent_review_hunks(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<ide_agent::review::AgentReviewHunks> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.review_hunks(&path)).await
}

/// The range of all of `text`.
fn whole(text: &str) -> Range {
    let last = text.rsplit('\n').next().unwrap_or_default();
    let line = text.matches('\n').count();
    Range::new(Pos::new(0, 0), Pos::new(line as u32, last.encode_utf16().count() as u32))
}

/// Accepts pending hunks as they are shown; returns the files that had changed since.
#[command(trust = trusted)]
pub async fn agent_review_keep(
    host: &Host,
    window: &str,
    targets: Vec<ide_agent::review::AgentReviewKeep>,
) -> IdeResult<Vec<IpcPath>> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || Ok(agents.review_keep(&targets))).await
}

/// Returns the files' pending hunks to the text before the agent, as one undoable edit: all
/// of the files or none.
#[command(trust = trusted)]
pub async fn agent_review_undo_files(
    host: &Host,
    window: &str,
    targets: Vec<ide_agent::review::AgentReviewTarget>,
) -> IdeResult<Option<u32>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    host.blocking(move || {
        let plan = project.agents.review_undo_plan(&targets)?;
        let mut edit = WorkspaceEdit {
            files: plan
                .iter()
                .map(|file| match &file.base {
                    Some(base) => FileEdit::Edit {
                        path: file.path.clone().into(),
                        version: None,
                        edits: vec![TextEdit { range: whole(&file.text), new_text: base.clone() }],
                    },
                    None => FileEdit::Delete { path: file.path.clone().into(), recursive: false },
                })
                .collect(),
            ..Default::default()
        };
        // Fingerprinted before the comparison, so that a write in between fails the edit.
        project.documents.prepare_workspace_edit(&mut edit)?;
        for file in &plan {
            if project.documents.current_text(&file.path)? != file.text {
                let message = format!("{} has changed; review it again", file.path.display());
                return Err(IdeError::new(ErrorKind::OutOfSync, message));
            }
        }
        let paths: Vec<&std::path::Path> = plan.iter().map(|file| file.path.as_path()).collect();
        project.record_before_refactoring(&paths, "Undo agent changes");
        project.agents.review_check_paths(&plan)?;
        let id = project.documents.apply_workspace_edit_quietly(&edit)?;
        project.agents.review_undone(&plan);
        Ok(id)
    })
    .await
}

/// Changes a session setting (model, mode, thinking effort…).
#[command(trust = trusted)]
pub async fn agent_set_config(host: &Host, window: &str, task: String, option: String, value: String) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.set_config(&task, &option, value).await
}

/// Copies the task's conversation into a new task, up to its first `turns` turns (all when `None`).
#[command(trust = trusted)]
pub async fn agent_fork(host: &Host, window: &str, task: String, turns: Option<u32>) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    host.project(window)?.agents.fork(&task, turns).await
}

/// Drops the task's turns after its first `turns`; returns the message of the first dropped one.
/// With `files`, the files those turns changed go back as they were before them.
#[command(trust = trusted)]
pub async fn agent_rollback(
    host: &Host,
    window: &str,
    task: String,
    turns: u32,
    files: bool,
) -> IdeResult<Option<AgentPrompt>> {
    host.require_trust(window)?;
    host.project(window)?.agents.rollback(&task, turns, files).await
}

/// Checks the selected installation without modifying it.
#[command(trust = trusted)]
pub async fn agent_cli_update_check(
    host: &Host,
    window: &str,
    provider: String,
    request: RequestId,
) -> IdeResult<AgentCliUpdateResult> {
    cli_update(host, window, provider, None, request).await
}

/// Installs a missing built-in CLI on the project host using the command shown in Agent Setup.
#[command(trust = trusted)]
pub async fn agent_cli_install(
    host: &Host,
    window: &str,
    provider: String,
    approved_command: String,
    request: RequestId,
) -> IdeResult<AgentCliInstallResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let installing = Installing::begin(&provider)?;
    let cancel = host.begin_project_request(window, request);
    let projects = host.projects();
    let result = blocking(move || {
        let _installing = installing;
        let result = project.agents.cli_install(&provider, &approved_command, &cancel)?;
        if result == AgentCliInstallResult::Installed {
            for project in projects {
                project.agents.reload_providers();
            }
        }
        Ok(result)
    })
    .await;
    host.end_request(request);
    result
}

/// Installs the exact version offered if the selected installation still matches.
#[command(trust = trusted)]
pub async fn agent_cli_update(
    host: &Host,
    window: &str,
    provider: String,
    offer: AgentCliOffer,
    request: RequestId,
) -> IdeResult<AgentCliUpdateResult> {
    cli_update(host, window, provider, Some(offer), request).await
}

/// Removes the IDE-managed CLI prefix for a built-in agent so it falls back to PATH.
#[command(trust = trusted)]
pub async fn agent_cli_remove_managed(host: &Host, window: &str, provider: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let installing = Installing::begin(&provider)?;
    let projects = host.projects();
    blocking(move || {
        let _installing = installing;
        project.agents.cli_remove_managed(&provider)?;
        for project in projects {
            project.agents.reload_providers();
        }
        Ok(())
    })
    .await
}

async fn cli_update(
    host: &Host,
    window: &str,
    provider: String,
    offer: Option<AgentCliOffer>,
    request: RequestId,
) -> IdeResult<AgentCliUpdateResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let installing = offer.as_ref().map(|_| Installing::begin(&provider)).transpose()?;
    let cancel = host.begin_project_request(window, request);
    let projects = host.projects();
    let result = blocking(move || {
        let _installing = installing;
        let result = project.agents.cli_update(&provider, offer.as_ref(), &cancel)?;
        if matches!(result, AgentCliUpdateResult::Updated { .. }) {
            for project in projects {
                project.agents.reload_providers();
            }
        }
        Ok(result)
    })
    .await;
    host.end_request(request);
    result
}

/// What the agent reports about itself when it starts (no session: no MCP servers, hooks
/// or sign-in run). Remembered until `refresh`.
#[command(trust = trusted)]
pub async fn agent_probe(host: &Host, window: &str, provider: String, refresh: bool) -> IdeResult<AgentProbe> {
    host.require_trust(window)?;
    host.project(window)?.agents.probe(&provider, refresh).await
}

/// Refresh the subscription windows of a connected agent session.
#[command(trust = trusted)]
pub async fn agent_refresh_usage_limits(host: &Host, window: &str, task: String) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.refresh_usage_limits(&task).await
}

/// The account a connected agent is signed in to, when it reports one.
#[command(trust = trusted)]
pub async fn agent_account(host: &Host, window: &str, task: String) -> IdeResult<Option<String>> {
    host.require_trust(window)?;
    host.project(window)?.agents.account(&task).await
}

/// Reads the running session's context categories without sending a prompt.
#[command(trust = trusted)]
pub async fn agent_context_usage(host: &Host, window: &str, task: String) -> IdeResult<AgentContextUsage> {
    host.require_trust(window)?;
    host.project(window)?.agents.context_usage(&task).await
}

#[derive(Debug, Default, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusline {
    pub text: Option<String>,
    pub refresh_interval_seconds: Option<u32>,
}

#[derive(Default)]
pub(crate) struct StatuslineSlot {
    latest: CancellationToken,
    gate: Arc<tokio::sync::Mutex<()>>,
    users: usize,
}

struct StatuslineRequest<'a> {
    host: &'a Host,
    project: &'a crate::Project,
    task: &'a str,
    id: RequestId,
    cancel: CancellationToken,
    gate: Arc<tokio::sync::Mutex<()>>,
}

impl<'a> StatuslineRequest<'a> {
    fn begin(host: &'a Host, window: &str, project: &'a crate::Project, task: &'a str, id: RequestId) -> Self {
        let cancel = host.begin_project_request(window, id);
        let mut slots = project.statuslines.lock();
        let slot = slots.entry(task.to_owned()).or_default();
        slot.users += 1;
        if !cancel.is_cancelled() {
            slot.latest.cancel();
            slot.latest = cancel.clone();
        }
        Self { host, project, task, id, cancel, gate: slot.gate.clone() }
    }
}

impl Drop for StatuslineRequest<'_> {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.host.end_request(self.id);
        let mut slots = self.project.statuslines.lock();
        if let Some(slot) = slots.get_mut(self.task) {
            slot.users -= 1;
            if slot.users == 0 {
                slots.remove(self.task);
            }
        }
    }
}

/// A failing command is retried every `refreshInterval` (5 s at the least); the log gets the
/// failure when its category changes and then at most once a minute per task.
static STATUSLINE_WARNED: LazyLock<Mutex<std::collections::HashMap<String, (String, std::time::Instant)>>> =
    LazyLock::new(Mutex::default);
const STATUSLINE_WARN_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

fn statusline_warning_due(
    last: Option<&(String, std::time::Instant)>,
    category: &str,
    now: std::time::Instant,
) -> bool {
    last.is_none_or(|(prev, at)| prev != category || now.duration_since(*at) >= STATUSLINE_WARN_EVERY)
}

fn warn_statusline_failure(task_id: &str, category: &run::Category) {
    let label = format!("{category:?}");
    let now = std::time::Instant::now();
    let mut warned = STATUSLINE_WARNED.lock().unwrap();
    if statusline_warning_due(warned.get(task_id), &label, now) {
        tracing::warn!(?category, "Claude Code status line failed");
        warned.insert(task_id.to_owned(), (label, now));
    }
}

/// Reads and runs Claude Code's status line on the project host.
#[command(trust = trusted)]
pub async fn agent_statusline(
    host: &Host,
    window: &str,
    task_id: String,
    request_id: RequestId,
) -> IdeResult<AgentStatusline> {
    let project = host.project(window)?;
    project.require_trust()?;
    let enabled = || host.global_settings.read_effective(|s| s.agents.show_claude_status_line);
    if !enabled() {
        return Ok(AgentStatusline::default());
    }
    let task = project.agents.task_snapshot(&task_id).ok_or_else(|| IdeError::not_found("unknown agent task"))?;
    if task.status == ide_agent::AgentStatus::Archived || !matches!(task.provider.as_str(), "claude" | "claude-acp") {
        return Ok(AgentStatusline::default());
    }

    let request = StatuslineRequest::begin(host, window, &project, &task_id, request_id);
    // Cancellation starts teardown. Wait for it to finish before spawning the replacement.
    let _turn = tokio::select! {
        biased;
        () = request.cancel.cancelled() => return Ok(AgentStatusline::default()),
        guard = request.gate.lock() => guard,
    };
    let source = project.clone();
    let cancel = request.cancel.clone();
    let prepared = blocking_value(move || {
        if cancel.is_cancelled() || !source.is_trusted() || source.closed.is_cancelled() {
            return None;
        }
        let config = source.agents.statusline_settings(&task, &source.root, source.is_trusted())?;
        let stdin_json = input::build(&task, &source.root).to_string();
        let spec = run::RunSpec {
            command: config.command,
            cwd: task.cwd.into_path_buf(),
            stdin_json,
            columns: run::COLUMNS,
            timeout: run::DEFAULT_TIMEOUT,
            env: Vec::new(),
        };
        Some((spec, config.refresh_interval_secs))
    })
    .await?;
    let Some((spec, refresh_interval_seconds)) = prepared else {
        return Ok(AgentStatusline::default());
    };
    if !project.is_trusted() || project.closed.is_cancelled() || !enabled() {
        return Ok(AgentStatusline::default());
    }
    let text = match run::run(spec, request.cancel.clone()).await {
        run::Outcome::Line(line) => {
            STATUSLINE_WARNED.lock().unwrap().remove(&task_id);
            Some(line)
        }
        run::Outcome::Failed(category) => {
            warn_statusline_failure(&task_id, &category);
            None
        }
        run::Outcome::Cancelled => return Ok(AgentStatusline::default()),
    };
    Ok(AgentStatusline { text, refresh_interval_seconds })
}

/// Stops the task's current turn, or with `subagent` only that subagent's work.
#[command(trust = always)]
pub fn agent_cancel(host: &Host, window: &str, task: String, subagent: Option<String>) -> IdeResult<()> {
    host.automations.route_cancel(host, window, task, subagent)
}

/// Resumes an interrupted task with a continuation turn (or immediately wakes a task waiting
/// in the transient network outage retry loop).
#[command(trust = trusted)]
pub async fn agent_resume_task(host: &Host, window: &str, task: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    host.blocking(move || agents.resume(&task)).await
}

/// Resumes all interrupted tasks in the project and returns their IDs.
#[command(trust = trusted)]
pub async fn agent_resume_all_interrupted(host: &Host, window: &str) -> IdeResult<Vec<String>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    host.blocking(move || agents.resume_all_interrupted()).await
}

/// Clears a task's interrupted state without sending a continuation prompt.
#[command(trust = always)]
pub async fn agent_dismiss_interrupted(host: &Host, window: &str, task: String) -> IdeResult<()> {
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.dismiss_interrupted(&task)).await
}

/// Marks a task as read (`unread = false`) when viewed by the user.
#[command(trust = always)]
pub async fn agent_mark_read(host: &Host, window: &str, task: String) -> IdeResult<()> {
    set_task_unread(host, window, task, false).await
}

#[command(trust = always)]
pub async fn agent_mark_unread(host: &Host, window: &str, task: String) -> IdeResult<()> {
    set_task_unread(host, window, task, true).await
}

async fn set_task_unread(host: &Host, window: &str, task: String, unread: bool) -> IdeResult<()> {
    let agents = match host.automations.authorized_local_manager(host, window, &task, false)? {
        Some(mgr) => mgr,
        None => host.project(window)?.agents.clone(),
    };
    host.blocking(move || agents.set_unread(&task, unread)).await
}

/// Overrides the recovery / network auto-retry window (`None` = global default,
/// `Some(0)` = Off / Ask, `Some(minutes)` = override) for `task`.
#[command(trust = trusted)]
pub async fn agent_set_recovery_window(host: &Host, window: &str, task: String, minutes: Option<u32>) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.set_recovery_window(&task, minutes)).await
}

/// Arms or clears the one-shot auto-resume flag on active/interrupted tasks before window close.
#[command(trust = trusted)]
pub async fn agent_set_auto_resume_once(host: &Host, window: &str, tasks: Vec<String>, enabled: bool) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || {
        agents.set_auto_resume_once(&tasks, enabled);
        Ok(())
    })
    .await
}

/// Wakes any task waiting in the transient network outage loop so reachability is probed now.
#[command(trust = always)]
pub fn agent_poke_network(host: &Host, window: &str) -> IdeResult<()> {
    host.project(window)?.agents.poke_network();
    Ok(())
}

/// Reconciles interrupted tasks once per `AgentManager` incarnation according to the user's
/// recovery policy and safety guardrails.
#[command(trust = trusted)]
pub async fn agent_reconcile_interrupted(host: &Host, window: &str) -> IdeResult<AgentRecoveryReport> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    let agents = project.agents.clone();
    host.blocking(move || Ok(agents.reconcile_interrupted())).await
}

/// Stops one of the task's background tasks.
#[command(trust = always)]
pub async fn agent_stop_background(host: &Host, window: &str, task: String, background: String) -> IdeResult<()> {
    host.automations.route_stop_background(host, window, task, background).await
}

/// What one of the task's background tasks printed after byte `from`; `null`: its last part.
#[command(trust = always)]
pub async fn agent_background_output(
    host: &Host,
    window: &str,
    task: String,
    background: String,
    from: Option<f64>,
) -> IdeResult<AgentBackgroundOutput> {
    host.automations.route_background_output(host, window, task, background, from.map(|from| from as u64)).await
}

/// Answers a permission request; `option: null` cancels it.
#[command(trust = trusted)]
pub fn agent_respond(
    host: &Host,
    window: &str,
    task: String,
    permission: u32,
    option: Option<String>,
) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    host.automations.route_respond(host, window, task, permission, option)
}

#[command(trust = always)]
pub fn agent_archive(host: &Host, window: &str, task: String) -> IdeResult<()> {
    match host.automations.authorized_local_manager(host, window, &task, false)? {
        Some(mgr) => mgr.archive(&task),
        None => host.project(window)?.agents.archive(&task),
    }
}

#[command(trust = always)]
pub fn agent_unarchive(host: &Host, window: &str, task: String) -> IdeResult<()> {
    match host.automations.authorized_local_manager(host, window, &task, false)? {
        Some(mgr) => mgr.unarchive(&task),
        None => host.project(window)?.agents.unarchive(&task),
    }
}

/// The agent's own session id for `task`, for resuming it in the agent's CLI.
#[command(trust = always)]
pub fn agent_session_id(host: &Host, window: &str, task: String) -> IdeResult<Option<String>> {
    match host.automations.authorized_local_manager(host, window, &task, false)? {
        Some(mgr) => mgr.session_id(&task),
        None => host.project(window)?.agents.session_id(&task),
    }
}

#[command(trust = trusted)]
pub fn agent_rename(host: &Host, window: &str, task: String, title: String) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    match host.automations.authorized_local_manager(host, window, &task, true)? {
        Some(mgr) => mgr.rename(&task, &title),
        None => {
            host.require_trust(window)?;
            host.project(window)?.agents.rename(&task, &title)
        }
    }
}

/// Renames every attempt and judge in comparison batch `batch_id`. A blank title restores the
/// batch's original automatic title.
#[command(trust = trusted)]
pub async fn agent_rename_batch(host: &Host, window: &str, batch_id: String, title: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    host.blocking(move || agents.rename_batch(&batch_id, &title)).await
}

/// `delete_session`: also move the agent CLI's own record of the session to the trash.
#[command(trust = trusted)]
pub async fn agent_delete(
    host: &Host,
    window: &str,
    task: String,
    remove_worktree: bool,
    delete_session: Option<bool>,
) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    let delete_session = delete_session.unwrap_or(false);
    match host.automations.authorized_local_manager(host, window, &task, true)? {
        Some(mgr) => mgr.delete(&task, remove_worktree, delete_session).await,
        None => {
            host.require_trust(window)?;
            host.project(window)?.agents.delete(&task, remove_worktree, delete_session).await
        }
    }
}

/// The task's changed files as `view` compares them (without: since it started).
#[command(trust = trusted)]
pub async fn agent_changes(
    host: &Host,
    window: &str,
    task: String,
    view: Option<AgentChangesView>,
) -> IdeResult<Vec<AgentChange>> {
    host.require_trust(window)?;
    let agents = &host.project(window)?.agents;
    let view = view.unwrap_or_default();
    let uncommitted = match view {
        AgentChangesView::SinceStart => agents.changes(&task).await?,
        AgentChangesView::Group => agents.grouped_changes(&task).await?.uncommitted,
        AgentChangesView::LastTurn => agents.turn_changes(&task).await?,
    };
    let list = AgentChanges { uncommitted, ..Default::default() };
    Ok(agents.mark_acceptable(&task, list, view).await.uncommitted)
}

/// The task's uncommitted changes and the commits made since it started.
#[command(trust = trusted)]
pub async fn agent_grouped_changes(host: &Host, window: &str, task: String) -> IdeResult<AgentChanges> {
    host.require_trust(window)?;
    let agents = &host.project(window)?.agents;
    let grouped = agents.grouped_changes(&task).await?;
    Ok(agents.mark_acceptable(&task, grouped, AgentChangesView::Group).await)
}

/// Content of `path` as `view` compares it (without: when the task started), the left side of its diff.
#[command(trust = trusted)]
pub async fn agent_base_text(
    host: &Host,
    window: &str,
    task: String,
    path: IpcPath,
    view: Option<AgentChangesView>,
) -> IdeResult<Option<String>> {
    host.require_trust(window)?;
    host.project(window)?.agents.base_text(&task, path.into_path_buf(), view.unwrap_or_default()).await
}

/// Content of `path` as it was when `task` started, independent of later commits.
#[command(trust = trusted)]
pub async fn agent_before_text(host: &Host, window: &str, task: String, path: IpcPath) -> IdeResult<Option<String>> {
    host.require_trust(window)?;
    host.project(window)?.agents.before_text(&task, path.into_path_buf()).await
}

/// Files recorded as edited by `task` from its own history, independent of Git status or checkpoint expiry.
#[command(trust = trusted)]
pub async fn agent_recorded_changes(host: &Host, window: &str, task: String) -> IdeResult<Vec<AgentRecordedChange>> {
    host.require_trust(window)?;
    host.project(window)?.agents.recorded_changes(&task).await
}

/// Rollback: the task's changed files among `paths` (all without) back as `view` compares them.
#[command(trust = trusted)]
pub async fn agent_rollback_changes(
    host: &Host,
    window: &str,
    task: String,
    paths: Option<Vec<String>>,
    view: Option<AgentChangesView>,
) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.rollback_changes(&task, paths, view.unwrap_or_default()).await
}

/// Accept: copies a worktree task's changed files among `paths` (all without) into the
/// local checkout, uncommitted; files the checkout changed itself are left alone and reported.
/// With `versions`, by path, only what the user was shown: of the first one its `text`, if given.
#[command(trust = trusted)]
pub async fn agent_accept_changes(
    host: &Host,
    window: &str,
    task: String,
    paths: Option<Vec<String>>,
    mut versions: Option<BTreeMap<String, String>>,
    text: Option<KnownText>,
) -> IdeResult<AgentAcceptOutcome> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    if let (Some(first), Some(versions), Some(shown)) = (paths.iter().flatten().next(), &mut versions, text) {
        let documents = project.documents.clone();
        let version = host.blocking(move || {
            // Read before its text: a write in between is refused.
            let version = file_version(&shown.path).filter(|version| !version.is_empty());
            let same = |now: ide_vfs::LoadedText| ide_text::normalize_line_endings(&now.text) == shown.text;
            Ok(version.filter(|_| documents.load_file_bounded(&shown.path, usize::MAX).is_ok_and(same)))
        });
        versions.insert(first.clone(), version.await?.unwrap_or_else(|| "another".to_owned()));
    }
    project.agents.accept_changes(&task, paths, versions, unsaved(&project)).await
}

/// Whether a file is open with edits that are not saved.
fn unsaved(project: &crate::Project) -> impl Fn(&Path) -> bool + Send + 'static {
    let documents = project.documents.clone();
    move |path| documents.by_path(path).is_some_and(|doc| documents.is_dirty(doc).unwrap_or(false))
}

/// Undo Accept: puts back the bytes `agent_accept_changes` replaced in the local checkout,
/// leaving untouched any file edited by the user afterwards.
#[command(trust = trusted)]
pub async fn agent_unaccept_changes(host: &Host, window: &str, task: String) -> IdeResult<AgentAcceptOutcome> {
    host.require_trust(window)?;
    host.project(window)?.agents.unaccept_changes(&task).await
}

/// Swaps accepted changes in the local checkout from `from_task` to `to_task`.
#[command(trust = trusted)]
pub async fn agent_swap_accepted_changes(
    host: &Host,
    window: &str,
    from_task: String,
    to_task: String,
    paths: Option<Vec<String>>,
) -> IdeResult<AgentAcceptOutcome> {
    host.require_trust(window)?;
    host.project(window)?.agents.swap_accepted_changes(&from_task, &to_task, paths).await
}

type McpServerMap = std::collections::BTreeMap<String, ide_core::settings::AgentMcpServer>;

/// Where the values of the user's MCP servers are kept in [`AgentSecrets`]. A project's own
/// servers keep their values in the project's file, where the project shares them.
const USER_MCP_VALUES: &str = "mcp/user/";

/// Every environment variable and header value of `map`, by its key in [`AgentSecrets`].
fn mcp_values(map: &mut McpServerMap) -> Vec<(String, &mut String)> {
    let part = |s: &str| s.replace('%', "%25").replace('/', "%2F");
    let mut values = Vec::new();
    for (server, cfg) in map.iter_mut() {
        for (kind, entries) in [("env", &mut cfg.env), ("header", &mut cfg.headers)] {
            for (name, value) in entries.iter_mut() {
                values.push((format!("{USER_MCP_VALUES}{}/{kind}/{}", part(server), part(name)), value));
            }
        }
    }
    values
}

fn has_mcp_values(map: &McpServerMap) -> bool {
    map.values().any(|s| s.env.values().chain(s.headers.values()).any(|v| !v.is_empty()))
}

/// Fills in the saved values. A value written in the settings file wins: an empty one stands for the saved one.
fn fill_mcp_values(secrets: &AgentSecrets, map: &mut McpServerMap) {
    for (key, value) in mcp_values(map) {
        if value.is_empty()
            && let Some(saved) = secrets.get(&key)
        {
            *value = saved;
        }
    }
}

/// Saves the values of `map` and empties them in it; values of servers and names no
/// longer in it are forgotten.
fn take_mcp_values(secrets: &AgentSecrets, map: &mut McpServerMap) -> IdeResult<Kept> {
    let mut kept = Kept::Store;
    let mut current = HashSet::new();
    for (key, value) in mcp_values(map) {
        if value.is_empty() {
            secrets.delete(&key);
        } else if secrets.get(&key).as_deref() != Some(value.as_str()) && secrets.set(&key, value)? == Kept::LocalFile {
            kept = Kept::LocalFile;
        }
        value.clear();
        current.insert(key);
    }
    for key in secrets.keys(USER_MCP_VALUES) {
        if !current.contains(&key) {
            secrets.delete(&key);
        }
    }
    Ok(kept)
}

/// One MCP settings change at a time: the command reads the maps, applies the change, and
/// writes them back. Two at once would drop one of the changes. The settings file write
/// itself is already serialized by `SettingsStore`.
static MCP_SETTINGS: Mutex<()> = Mutex::new(());

fn mcp_settings_lock() -> std::sync::MutexGuard<'static, ()> {
    MCP_SETTINGS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Values written into the user settings (by hand, by an older version, by an import) move to [`AgentSecrets`].
pub fn move_user_mcp_values(host: &Host) {
    let _guard = mcp_settings_lock();
    move_user_mcp_values_locked(host);
}

fn move_user_mcp_values_locked(host: &Host) {
    let mut user = host.global_settings.effective().agents.mcp_servers;
    if !has_mcp_values(&user) {
        return;
    }
    fill_mcp_values(&host.agent_secrets, &mut user);
    if let Err(e) = persist_mcp_map(host, None, McpScope::User, &user) {
        tracing::warn!("MCP servers: could not move values out of the user settings: {}", e.message);
    }
}

fn mcp_maps(host: &Host, window: &str) -> (McpServerMap, McpServerMap, Option<std::sync::Arc<crate::Project>>) {
    let _guard = mcp_settings_lock();
    mcp_maps_locked(host, window)
}

fn mcp_maps_locked(host: &Host, window: &str) -> (McpServerMap, McpServerMap, Option<std::sync::Arc<crate::Project>>) {
    move_user_mcp_values_locked(host);
    let mut user = host.global_settings.effective().agents.mcp_servers;
    fill_mcp_values(&host.agent_secrets, &mut user);
    let project = host.project(window).ok().filter(|p| !p.light);
    let workspace = project
        .as_ref()
        .map(|p| p.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.mcp_servers)
        .unwrap_or_default();
    (user, workspace, project)
}

fn persist_mcp_map(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
    scope: McpScope,
    map: &McpServerMap,
) -> IdeResult<()> {
    let mut map = map.clone();
    let kept = match scope {
        McpScope::User => take_mcp_values(&host.agent_secrets, &mut map)?,
        McpScope::Workspace => Kept::Store,
    };
    let value = if map.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::to_value(&map).map_err(|e| IdeError::invalid(e.to_string()))?
    };
    let event = IdeEvent::SettingsChanged { key: "agents.mcpServers".into() };
    match scope {
        McpScope::User => {
            host.global_settings.set(ide_workspace::settings::SettingsScope::Global, "agents.mcpServers", value)?;
            for p in host.projects() {
                p.settings.reload();
                p.agents.notify_mcp_servers_changed();
                p.sink.emit(event.clone());
                if kept == Kept::LocalFile {
                    host.agent_secrets.notify_kept_locally(&p.sink);
                }
            }
        }
        McpScope::Workspace => {
            let p = project.ok_or_else(|| IdeError::invalid("Open a project to configure workspace MCP servers"))?;
            p.settings.set(ide_workspace::settings::SettingsScope::Project, "agents.mcpServers", value)?;
            p.agents.notify_mcp_servers_changed();
            p.sink.emit(event);
        }
    }
    Ok(())
}

fn update_mcp_maps<F>(host: &Host, window: &str, approve: &[String], f: F) -> IdeResult<Vec<McpServer>>
where
    F: FnOnce(&mut McpServerMap, &mut McpServerMap, Option<&std::path::Path>) -> Result<Vec<String>, String>,
{
    let (user, workspace, project) = {
        let _guard = mcp_settings_lock();
        let (mut user, mut workspace, project) = mcp_maps_locked(host, window);
        let prev_user = user.clone();
        let prev_workspace = workspace.clone();
        let project_root = project.as_ref().map(|p| p.root.as_path());
        let extra_approved = f(&mut user, &mut workspace, project_root).map_err(IdeError::invalid)?;
        if let Some(p) = &project {
            for name in approve.iter().chain(extra_approved.iter()) {
                if let Some(server) = workspace.get(name.as_str()) {
                    host.mcp_approvals.approve(&p.root, name, server)?;
                }
            }
        }
        if workspace != prev_workspace {
            persist_mcp_map(host, project.as_ref(), McpScope::Workspace, &workspace)?;
        }
        if user != prev_user {
            persist_mcp_map(host, project.as_ref(), McpScope::User, &user)?;
        }
        let mut signed_out = host.mcp_sign_ins.retain(McpScope::User, None, user.keys());
        if let Some(root) = project_root {
            signed_out.extend(host.mcp_sign_ins.retain(McpScope::Workspace, Some(root), workspace.keys()));
        }
        for revoke in signed_out {
            host.runtime.spawn(revoke);
        }
        (user, workspace, project)
    };
    Ok(listed(host, project.as_ref(), &user, workspace))
}

/// Workspace servers the user hasn't turned on in Settings are listed as off: agents don't start them.
fn listed(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
    user: &McpServerMap,
    workspace: McpServerMap,
) -> Vec<McpServer> {
    let raw_workspace = workspace.clone();
    let workspace = match project {
        Some(p) => host.mcp_approvals.apply(&p.root, workspace),
        None => workspace,
    };
    let mut out = ide_agent::mcp::servers_from_settings(user, &workspace);
    if let Some(p) = project {
        for srv in &mut out {
            if srv.scope == McpScope::Workspace
                && let Some(raw) = raw_workspace.get(&srv.name)
            {
                srv.unapproved = !host.mcp_approvals.approved(&p.root, &srv.name, raw);
            }
        }
    }
    let plug_policy = host_plugins_policy(host, project.map(|p| p.as_ref()));
    let home = host.home_dir();
    let plug_states = ide_agent::plugins::resolve_plugins(
        ide_agent::plugins::discover_plugins(&plug_policy.workspace_roots, home.as_deref()),
        &plug_policy,
        Some(&*host.agent_secrets),
    );
    let projected = ide_agent::plugins::projected_mcp_servers(
        &plug_states,
        &plug_policy,
        home.as_deref(),
        Some(&*host.agent_secrets),
    );
    ide_agent::mcp::merge_projected_servers(out, projected)
}

/// The MCP servers agent sessions of the project at `root` get: the user's, values filled in, and
/// the project's the user turned on.
pub(crate) fn session_mcp_servers(
    settings: &ide_workspace::SettingsStore,
    approvals: &crate::trust::McpServerApprovals,
    secrets: &AgentSecrets,
    root: &std::path::Path,
) -> Vec<McpServer> {
    use ide_workspace::settings::SettingsScope;
    let mut user = settings.layer(SettingsScope::Global).agents.mcp_servers;
    fill_mcp_values(secrets, &mut user);
    let raw_workspace = settings.layer(SettingsScope::Project).agents.mcp_servers;
    let workspace = approvals.apply(root, raw_workspace.clone());
    let mut out = ide_agent::mcp::servers_from_settings(&user, &workspace);
    for srv in &mut out {
        if srv.scope == McpScope::Workspace
            && let Some(raw) = raw_workspace.get(&srv.name)
        {
            srv.unapproved = !approvals.approved(root, &srv.name, raw);
        }
    }
    out
}

/// Lists configured and discovered MCP servers across User, Workspace, Plugin, and Built-In scopes.
#[command(trust = always)]
pub async fn agent_mcp_list(host: &Arc<Host>, window: &str) -> IdeResult<Vec<McpServer>> {
    // Configured servers of the User (`settings.toml`) and Workspace (`.openidea/settings.toml`) scopes.
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        let (user, workspace, project) = mcp_maps(&host, &window);
        Ok(listed(&host, project.as_ref(), &user, workspace))
    })
    .await
}

/// Creates or updates a User or Workspace MCP server and returns the updated list.
#[command(trust = always)]
pub async fn agent_mcp_save(host: &Arc<Host>, window: &str, input: McpServerInput) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        // A Workspace server saved here is one the user turned on.
        let approve: Vec<String> =
            (input.scope == McpScope::Workspace).then(|| input.name.trim().to_owned()).into_iter().collect();
        update_mcp_maps(&host, &window, &approve, |user, workspace, project_root| {
            let renamed = input.id.as_deref().and_then(ide_agent::mcp::parse_server_id).map(|(scope, name)| {
                let key = |scope, name| crate::mcp_oauth::key(scope, project_root, name);
                (key(scope, name), key(input.scope, input.name.trim()))
            });
            ide_agent::mcp::apply_save(user, workspace, project_root.is_some(), input)?;
            if let Some((from, to)) = renamed {
                host.mcp_sign_ins.renamed(&from, &to).map_err(|e| e.message)?;
            }
            Ok(Vec::new())
        })
    })
    .await
}

/// Parses and saves one or more MCP servers from a pasted JSON snippet (`{"mcpServers": {...}}` or
/// single server object).
#[command(trust = always)]
pub async fn agent_mcp_save_json(
    host: &Arc<Host>,
    window: &str,
    scope: McpScope,
    raw_json: String,
    fallback_name: Option<String>,
    agents: Vec<String>,
) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        // Workspace servers explicitly saved here by the user are approved.
        update_mcp_maps(&host, &window, &[], |user, workspace, project_root| {
            let saved = ide_agent::mcp::apply_save_json(
                user,
                workspace,
                project_root.is_some(),
                scope,
                &raw_json,
                fallback_name.as_deref(),
                agents,
            )?;
            Ok(if scope == McpScope::Workspace { saved } else { Vec::new() })
        })
    })
    .await
}

/// Enables or disables an MCP server and returns the updated list.
#[command(trust = always)]
pub async fn agent_mcp_set_enabled(
    host: &Arc<Host>,
    window: &str,
    id: String,
    enabled: bool,
) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        let approve: Vec<String> = ide_agent::mcp::parse_server_id(&id)
            .filter(|(scope, _)| enabled && *scope == McpScope::Workspace)
            .map(|(_, name)| name.to_owned())
            .into_iter()
            .collect();
        update_mcp_maps(&host, &window, &approve, |user, workspace, _| {
            ide_agent::mcp::apply_set_enabled(user, workspace, &id, enabled).map(|_| Vec::new())
        })
    })
    .await
}

/// Removes a User or Workspace MCP server and returns the updated list.
#[command(trust = always)]
pub async fn agent_mcp_remove(host: &Arc<Host>, window: &str, id: String) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        update_mcp_maps(&host, &window, &[], |user, workspace, _| {
            ide_agent::mcp::apply_remove(user, workspace, &id).map(|_| Vec::new())
        })
    })
    .await
}

/// Copies MCP servers from `.mcp.json` and `.vscode/mcp.json` into the workspace settings once.
#[command(trust = always)]
pub async fn agent_mcp_import(host: &Arc<Host>, window: &str) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        // They stay off until the user turns them on.
        update_mcp_maps(&host, &window, &[], |_, workspace, project_root| {
            let root = project_root.ok_or_else(|| "Open a project to import workspace MCP servers".to_string())?;
            ide_agent::mcp::apply_import(workspace, root);
            Ok(Vec::new())
        })
    })
    .await
}

/// Discovers external MCP configuration files on disk (CLI user configs + workspace `.mcp.json`).
#[command(trust = always)]
pub async fn agent_mcp_discover_sources(host: &Host, window: &str) -> IdeResult<Vec<McpExternalSource>> {
    let project_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    let home = dirs::home_dir();
    blocking_value(move || ide_agent::mcp::discover_external_sources(home.as_deref(), project_root.as_deref())).await
}

/// Imports selected servers from discovered external MCP configuration files into User or Workspace scope.
#[command(trust = always)]
pub async fn agent_mcp_import_selected(
    host: &Arc<Host>,
    window: &str,
    scope: McpScope,
    selections: Vec<McpImportSelection>,
    overwrite: bool,
) -> IdeResult<Vec<McpServer>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        // Imported Workspace entries remain unapproved (disabled) until the user explicitly enables them.
        let home = dirs::home_dir();
        update_mcp_maps(&host, &window, &[], move |user, workspace, project_root| {
            ide_agent::mcp::apply_import_selected(
                user,
                workspace,
                home.as_deref(),
                project_root,
                scope,
                &selections,
                overwrite,
            )?;
            Ok(Vec::new())
        })
    })
    .await
}

/// Searches or lists MCP servers from an open MCP Registry (`v0.1` / `v0`).
/// When `registry_url` is omitted or blank, uses `agents.mcpRegistryUrl` or GitHub's MCP Registry.
#[command(trust = always)]
pub async fn agent_mcp_registry_search(
    host: &Host,
    registry_url: Option<String>,
    query: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
    request: RequestId,
) -> IdeResult<McpRegistryPage> {
    let effective_url =
        registry_url.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).or_else(|| {
            let configured = host.global_settings.effective().agents.mcp_registry_url;
            let trimmed = configured.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        });
    let cancel = host.begin_request(request);
    let search_path = ide_core::tool_path::search_path();
    let res = blocking(move || {
        let fetcher = ide_agent::mcp_registry::HttpMcpRegistryFetcher::new(&search_path)?;
        ide_agent::mcp_registry::search_registry(
            &fetcher,
            effective_url.as_deref(),
            query.as_deref(),
            cursor.as_deref(),
            limit,
            &search_path,
            &cancel,
        )
    })
    .await;
    host.end_request(request);
    res
}

/// A configured MCP server by its id, with the folder to start it in; a project's own only once
/// the user turned it on.
fn configured_mcp_server(
    host: &Host,
    window: &str,
    id: &str,
) -> IdeResult<(McpScope, String, ide_core::settings::AgentMcpServer, Option<Arc<crate::Project>>)> {
    let (user, workspace, project) = mcp_maps(host, window);
    let not_found = |name: &str| IdeError::not_found(format!("MCP server `{name}` not found"));
    let (scope, name) = ide_agent::mcp::parse_server_id(id).ok_or_else(|| not_found(id))?;
    let server = match scope {
        McpScope::User => user.get(name),
        McpScope::Workspace => workspace.get(name),
    }
    .cloned()
    .ok_or_else(|| not_found(name))?;
    if scope == McpScope::Workspace {
        let p = project.as_ref().ok_or_else(|| IdeError::invalid("Open a project to use its MCP servers"))?;
        if !host.mcp_approvals.approved(&p.root, name, &server) {
            return Err(IdeError::invalid("Enable this workspace MCP server first"));
        }
    }
    Ok((scope, name.to_owned(), server, project))
}

/// Tests an MCP server by connecting (`initialize`) and listing its tools (`tools/list`).
#[command(trust = trusted)]
pub async fn agent_mcp_test(host: &Arc<Host>, window: &str, id: String) -> IdeResult<McpProbeResult> {
    host.require_trust(window)?;
    let (host_for_maps, window) = (host.clone(), window.to_owned());
    let (mut server, key, cwd) = blocking(move || {
        let (scope, name, server, project) = configured_mcp_server(&host_for_maps, &window, &id)?;
        let key = crate::mcp_oauth::key(scope, project.as_ref().map(|p| p.root.as_path()), &name);
        let cwd = project.map(|p| p.root.clone()).or_else(dirs::home_dir).unwrap_or_else(std::env::temp_dir);
        Ok((server, key, cwd))
    })
    .await?;
    if server.transport == McpTransport::Stdio {
        return Ok(ide_agent::mcp::probe_stdio_server(&server, &cwd).await);
    }
    let proxy = ide_core::proxy_settings::proxy();
    let url = server.url.as_deref().unwrap_or_default().trim().to_owned();
    if has_authorization(&server) {
        return Ok(probe_http_mcp_server(&server, &proxy).await);
    }
    let token = host.mcp_sign_ins.fresh(&key, &url, None).await;
    server.headers.extend(token.iter().map(|token| ("Authorization".to_owned(), format!("Bearer {token}"))));
    let result = probe_http_mcp_server(&server, &proxy).await;
    // The server may have ended the token before its time.
    if let Some(token) = token
        && result.error.as_deref().is_some_and(|e| e.starts_with("HTTP 401"))
        && let Some(next) = host.mcp_sign_ins.fresh(&key, &url, Some(&token)).await
    {
        server.headers.insert("Authorization".into(), format!("Bearer {next}"));
        return Ok(probe_http_mcp_server(&server, &proxy).await);
    }
    Ok(result)
}

fn has_authorization(server: &ide_core::settings::AgentMcpServer) -> bool {
    server.headers.keys().any(|name| name.eq_ignore_ascii_case("authorization"))
}

/// The remote MCP servers the user signed in to.
#[command(trust = always)]
pub async fn agent_mcp_sign_ins(host: &Arc<Host>, window: &str) -> IdeResult<Vec<McpSignIn>> {
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || Ok(mcp_sign_ins(&host, &window))).await
}

fn mcp_sign_ins(host: &Host, window: &str) -> Vec<McpSignIn> {
    let (user, workspace, project) = mcp_maps(host, window);
    let root = project.as_ref().map(|p| p.root.as_path());
    host.mcp_sign_ins.list(&ide_agent::mcp::servers_from_settings(&user, &workspace), root)
}

/// The remote server `id` as a place to sign in to.
async fn mcp_sign_in_target(host: &Arc<Host>, window: &str, id: String) -> IdeResult<crate::mcp_oauth::Target> {
    host.require_trust(window)?;
    let (host, window) = (host.clone(), window.to_owned());
    blocking(move || {
        let (scope, name, server, project) = configured_mcp_server(&host, &window, &id)?;
        let url = server.url.as_deref().unwrap_or_default().trim().to_owned();
        if server.transport == McpTransport::Stdio || url.is_empty() {
            return Err(IdeError::invalid("Only remote MCP servers have a sign-in"));
        }
        if has_authorization(&server) {
            return Err(IdeError::invalid("The server's Authorization header is used instead of a sign-in"));
        }
        let key = crate::mcp_oauth::key(scope, project.as_ref().map(|p| p.root.as_path()), &name);
        Ok(crate::mcp_oauth::Target { key, url, sse: server.transport == McpTransport::Sse, headers: server.headers })
    })
    .await
}

/// Starts the sign-in to a remote MCP server; the page to open in the user's browser, which comes
/// back to `redirect_uri` on the user's computer.
#[command(trust = trusted)]
pub async fn agent_mcp_sign_in_start(
    host: &Arc<Host>,
    window: &str,
    id: String,
    redirect_uri: String,
) -> IdeResult<McpSignInPage> {
    let target = mcp_sign_in_target(host, window, id).await?;
    host.mcp_sign_ins.start(target, &redirect_uri).await
}

/// Finishes a sign-in with the query the browser came back with. Sessions use it from their next start.
#[command(trust = trusted)]
pub async fn agent_mcp_sign_in_finish(
    host: &Arc<Host>,
    window: &str,
    id: String,
    query: String,
) -> IdeResult<Vec<McpSignIn>> {
    let target = mcp_sign_in_target(host, window, id).await?;
    let kept = host.mcp_sign_ins.finish(&target.key, &target.url, &query).await?;
    if kept == Kept::LocalFile {
        host.agent_secrets.notify_kept_locally(&host.project(window)?.sink);
    }
    mcp_sign_ins_changed(host);
    agent_mcp_sign_ins(host, window).await
}

/// Forgets the sign-in to an MCP server and asks its authorization server to end it.
#[command(trust = always)]
pub async fn agent_mcp_sign_out(host: &Arc<Host>, window: &str, id: String) -> IdeResult<Vec<McpSignIn>> {
    let (scope, name) = ide_agent::mcp::parse_server_id(&id)
        .ok_or_else(|| IdeError::not_found(format!("MCP server `{id}` not found")))?;
    let project = host.project(window).ok().filter(|p| !p.light);
    let key = crate::mcp_oauth::key(scope, project.as_ref().map(|p| p.root.as_path()), name);
    let sign_ins = host.mcp_sign_ins.clone();
    if let Some(revoke) = blocking_value(move || sign_ins.sign_out(&key)).await? {
        host.runtime.spawn(revoke);
    }
    mcp_sign_ins_changed(host);
    agent_mcp_sign_ins(host, window).await
}

fn mcp_sign_ins_changed(host: &Host) {
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
    }
}

async fn probe_http_mcp_server(
    server: &ide_core::settings::AgentMcpServer,
    proxy: &ide_core::proxy_settings::ProxySettings,
) -> McpProbeResult {
    let started = std::time::Instant::now();
    let elapsed_ms = || u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
    let Some(url) = server.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) else {
        return McpProbeResult {
            ok: false,
            server_name: None,
            server_version: None,
            protocol_version: None,
            tools: Vec::new(),
            duration_ms: elapsed_ms(),
            error: Some("URL is empty".into()),
        };
    };
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::ACCEPT,
        reqwest::header::HeaderValue::from_static("application/json, text/event-stream"),
    );
    for (k, v) in &server.headers {
        if let (Ok(name), Ok(val)) =
            (reqwest::header::HeaderName::from_bytes(k.as_bytes()), reqwest::header::HeaderValue::from_str(v))
        {
            headers.insert(name, val);
        }
    }
    let client = match ide_http::client::build(proxy) {
        Ok(c) => c,
        Err(e) => {
            return McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                protocol_version: None,
                tools: Vec::new(),
                duration_ms: elapsed_ms(),
                error: Some(format!("HTTP client error: {}", e.message)),
            };
        }
    };

    // The shared client has no MCP headers or 12 s limit of its own. The protocol's headers win over the
    // configured ones, as they did over the client's default headers.
    let post = |client: &reqwest::Client, url: &str, session_id: Option<&str>| {
        let mut headers = headers.clone();
        headers.insert(reqwest::header::CONTENT_TYPE, reqwest::header::HeaderValue::from_static("application/json"));
        if let Some(value) = session_id.and_then(|sid| reqwest::header::HeaderValue::from_str(sid).ok()) {
            headers.insert("mcp-session-id", value);
        }
        client.post(url).headers(headers).timeout(std::time::Duration::from_secs(12))
    };
    let post_rpc = |session_id: Option<String>, body: serde_json::Value| {
        let client = client.clone();
        let url = url.to_owned();
        async move {
            let req = post(&client, &url, session_id.as_deref()).body(body.to_string());
            let resp = req
                .send()
                .await
                .map_err(|e| format!("Request to `{url}` failed: {}", ide_http::client::describe(&e.without_url())))?;
            let status = resp.status();
            let next_session =
                resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_owned).or(session_id);
            let text = resp.text().await.map_err(|e| format!("Failed reading response: {e}"))?;
            if !status.is_success() {
                let detail = text.trim();
                let msg = if detail.is_empty() {
                    format!("HTTP {status}")
                } else {
                    format!("HTTP {status}: {}", detail.chars().take(240).collect::<String>())
                };
                return Err(msg);
            }
            Ok((next_session, parse_mcp_http_response(&text)?))
        }
    };

    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "OpenIDEA", "version": env!("CARGO_PKG_VERSION") },
        }
    });

    let (session_id, init_res) = match post_rpc(None, init_req).await {
        Ok(v) => v,
        Err(err) => {
            return McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                protocol_version: None,
                tools: Vec::new(),
                duration_ms: elapsed_ms(),
                error: Some(err),
            };
        }
    };

    // Best-effort `notifications/initialized` + `tools/list`.
    let not_req = post(&client, url, session_id.as_deref()).body(
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        })
        .to_string(),
    );
    let _ = not_req.send().await;

    let tools_res = post_rpc(
        session_id,
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {},
        }),
    )
    .await
    .map(|(_, v)| v)
    .unwrap_or_else(|_| serde_json::json!({}));

    ide_agent::mcp::parse_probe_payloads(&init_res, &tools_res, elapsed_ms())
}

fn parse_mcp_http_response(body: &str) -> Result<serde_json::Value, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Ok(serde_json::json!({}));
    }
    if let Ok(msg) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(err) = msg.get("error") {
            let em = err.get("message").and_then(serde_json::Value::as_str).unwrap_or("JSON-RPC error");
            return Err(em.to_owned());
        }
        return Ok(msg.get("result").cloned().unwrap_or(msg));
    }
    // Streamable HTTP SSE frames (`data: {...}`).
    for line in trimmed.lines() {
        if let Some(rest) = line.strip_prefix("data:")
            && let Ok(msg) = serde_json::from_str::<serde_json::Value>(rest.trim())
            && (msg.get("result").is_some() || msg.get("error").is_some())
        {
            if let Some(err) = msg.get("error") {
                let em = err.get("message").and_then(serde_json::Value::as_str).unwrap_or("JSON-RPC error");
                return Err(em.to_owned());
            }
            return Ok(msg.get("result").cloned().unwrap_or(msg));
        }
    }
    Err("Unexpected non-JSON MCP response".into())
}

/// Updates per-session MCP server enable/disable overrides on `task`.
#[command(trust = always)]
pub fn agent_set_mcp_overrides(
    host: &Host,
    window: &str,
    task: String,
    overrides: std::collections::BTreeMap<String, bool>,
) -> IdeResult<AgentTask> {
    host.project(window)?.agents.set_mcp_overrides(&task, overrides)
}

/// Updates per-session skill modes on `task`.
#[command(trust = always)]
pub fn agent_set_skill_overrides(
    host: &Host,
    window: &str,
    task: String,
    overrides: std::collections::BTreeMap<String, AgentSkillMode>,
) -> IdeResult<AgentTask> {
    host.project(window)?.agents.set_skill_overrides(&task, overrides)
}

/// Updates per-session memory overrides (auto-memory mode and per-entry modes) on `task`.
#[command(trust = always)]
pub fn agent_set_memory_overrides(
    host: &Host,
    window: &str,
    task: String,
    overrides: AgentMemoryOverrides,
) -> IdeResult<AgentTask> {
    host.project(window)?.agents.set_memory_overrides(&task, overrides)
}

fn resolve_skills_with_host_plugins(
    policy: &SkillsPolicy,
    plug_policy: &ide_agent::plugins::PluginsPolicy,
    home: Option<&std::path::Path>,
    secrets: Option<&dyn ide_agent::EnvSecrets>,
) -> Vec<AgentSkillState> {
    let plug_states = ide_agent::plugins::resolve_plugins(
        ide_agent::plugins::discover_plugins(&policy.workspace_roots, home),
        plug_policy,
        secrets,
    );
    let projected = ide_agent::plugins::projected_skill_roots(&plug_states, None);
    ide_agent::skills::resolve(
        ide_agent::skills::discover_skills_with_indexed_files(
            &policy.workspace_roots,
            home,
            &policy.plugin_dirs,
            &projected,
            &policy.indexed_skill_files,
        ),
        None,
        &policy.workspace,
        &policy.user,
        policy.workspace_trusted,
    )
}

/// Every skill discovered in the project, the user's folders and enabled plugins, with
/// the mode a session runs it with (without any session's own overrides).
#[command(trust = always)]
pub async fn agent_skills_list(host: &Host, window: &str) -> IdeResult<Vec<AgentSkillState>> {
    let project = host.project(window).ok().filter(|p| !p.light);
    let policy = host_skills_policy(host, project.as_deref());
    let plug_policy = host_plugins_policy(host, project.as_deref());
    let home = host.home_dir();
    let secrets = host.agent_secrets.clone();
    blocking(move || Ok(resolve_skills_with_host_plugins(&policy, &plug_policy, home.as_deref(), Some(&*secrets))))
        .await
}

/// Sets how `name` may run in `scope`, in the settings file of that scope, and returns the
/// updated list. `SKILL.md` files are never touched; the default `auto` removes the entry.
#[command(trust = always)]
pub fn agent_skills_set_mode(
    host: &Host,
    window: &str,
    name: String,
    scope: McpScope,
    mode: AgentSkillMode,
) -> IdeResult<Vec<AgentSkillState>> {
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err(IdeError::invalid("a skill needs a name"));
    }
    let project = host.project(window).ok().filter(|p| !p.light);
    let (mut user, mut workspace) = skills_maps(host, project.as_ref());
    match scope {
        McpScope::User => {
            let changed = if mode == AgentSkillMode::Auto {
                user.remove(&name).is_some()
            } else {
                user.insert(name, AgentSkillPolicy { mode }).map(|p| p.mode) != Some(mode)
            };
            if changed {
                persist_skills_map(host, None, scope, &user)?;
            }
        }
        McpScope::Workspace => {
            let map =
                workspace.as_mut().ok_or_else(|| IdeError::invalid("Open a project to configure workspace skills"))?;
            let changed = if mode == AgentSkillMode::Auto {
                map.remove(&name).is_some()
            } else {
                map.insert(name, AgentSkillPolicy { mode }).map(|p| p.mode) != Some(mode)
            };
            if changed {
                let map = map.clone();
                persist_skills_map(host, project.as_ref(), scope, &map)?;
            }
        }
    }
    let policy = host_skills_policy(host, project.as_deref());
    let plug_policy = host_plugins_policy(host, project.as_deref());
    let home = host.home_dir();
    Ok(resolve_skills_with_host_plugins(&policy, &plug_policy, home.as_deref(), Some(&*host.agent_secrets)))
}

/// Resolves a GitHub `owner/repo[/path][@ref]` source and lists the `SKILL.md` skills in it.
#[command(trust = always)]
pub async fn agent_skills_browse(
    host: &Host,
    source: String,
    request: RequestId,
) -> IdeResult<RemoteSkillBrowseResult> {
    let cancel = host.begin_request(request);
    let search_path = ide_core::tool_path::search_path();
    let res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::skill_installer::browse_skills(&fetcher, &source, &cancel)
    })
    .await;
    host.end_request(request);
    res
}

/// Fetches one skill's `SKILL.md`, file list, and static security scan warnings before installation.
#[command(trust = always)]
pub async fn agent_skills_preview(
    host: &Host,
    window: &str,
    owner: String,
    repo: String,
    git_ref: String,
    subpath: String,
    request: RequestId,
) -> IdeResult<RemoteSkillPreview> {
    let cancel = host.begin_request(request);
    let ws_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    let home = dirs::home_dir();
    let search_path = ide_core::tool_path::search_path();
    let res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::skill_installer::preview_skill(
            &fetcher,
            ide_agent::skill_installer::RepoRef { owner: &owner, repo: &repo, git_ref: &git_ref },
            &subpath,
            home.as_deref(),
            ws_root.as_deref(),
            &cancel,
        )
    })
    .await;
    host.end_request(request);
    res
}

/// Installs the selected skill subtree into `~/.agents/skills` (User) or `<workspace>/.agents/skills` (Workspace).
#[command(trust = always)]
pub async fn agent_skills_install(
    host: &Host,
    window: &str,
    input: InstallRemoteSkillRequest,
    request: RequestId,
) -> IdeResult<Vec<AgentSkillState>> {
    let project = host.project(window).ok().filter(|p| !p.light);
    if input.scope == McpScope::Workspace {
        host.require_trust(window)?;
    }
    let ws_root = project.as_ref().map(|p| p.root.clone());
    let home = dirs::home_dir();
    let cancel = host.begin_request(request);
    let search_path = ide_core::tool_path::search_path();
    let install_home = home.clone();
    let install_ws = ws_root.clone();
    let res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::skill_installer::install_skill(
            &fetcher,
            &input,
            install_home.as_deref(),
            install_ws.as_deref(),
            &cancel,
        )
    })
    .await;
    host.end_request(request);
    res?;

    let event = IdeEvent::SettingsChanged { key: "agents.skills".into() };
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        p.sink.emit(event.clone());
    }

    let policy = host_skills_policy(host, project.as_deref());
    let plug_policy = host_plugins_policy(host, project.as_deref());
    let secrets = host.agent_secrets.clone();
    blocking(move || Ok(resolve_skills_with_host_plugins(&policy, &plug_policy, home.as_deref(), Some(&*secrets))))
        .await
}

/// The user's and the workspace's skill policies (`[agents.skills.<name>]`).
fn skills_maps(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
) -> (std::collections::BTreeMap<String, AgentSkillPolicy>, Option<std::collections::BTreeMap<String, AgentSkillPolicy>>)
{
    let user = host.global_settings.effective().agents.skills.clone();
    let workspace =
        project.map(|p| p.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.skills.clone());
    (user, workspace)
}

/// Saves `map` into its scope's settings and tells the windows.
fn persist_skills_map(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
    scope: McpScope,
    map: &std::collections::BTreeMap<String, AgentSkillPolicy>,
) -> IdeResult<()> {
    let value = if map.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::to_value(map).map_err(|e| IdeError::invalid(e.to_string()))?
    };
    let event = IdeEvent::SettingsChanged { key: "agents.skills".into() };
    match scope {
        McpScope::User => {
            host.global_settings.set(ide_workspace::settings::SettingsScope::Global, "agents.skills", value)?;
            for p in host.projects() {
                p.settings.reload();
                p.agents.notify_mcp_servers_changed();
                p.sink.emit(event.clone());
            }
        }
        McpScope::Workspace => {
            let p = project.ok_or_else(|| IdeError::invalid("Open a project to configure workspace skills"))?;
            p.settings.set(ide_workspace::settings::SettingsScope::Project, "agents.skills", value)?;
            p.agents.notify_mcp_servers_changed();
            p.sink.emit(event);
        }
    }
    Ok(())
}

/// Workspace folders to scan for skills: the project root plus any multi-repo workspace members.
pub(crate) fn workspace_skill_roots(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut roots = vec![root.to_path_buf()];
    if let Ok(Some(ws)) = ide_workspace::workspace::Workspace::load(root) {
        for member in ws.projects {
            if member.exists() && !roots.contains(&member) {
                roots.push(member);
            }
        }
    }
    roots
}

/// Non-ignored `SKILL.md` files currently known to `index`, used to discover deeply nested
/// workspace skills without walking the filesystem again.
pub(crate) fn indexed_skill_files(index: &ide_index::ProjectIndex) -> Vec<std::path::PathBuf> {
    let names = std::collections::HashSet::from([std::ffi::OsStr::new("SKILL.md")]);
    index.files_with_names(&names)
}

/// The skill policies a session of `project` (or global Settings without a project) resolves against.
fn host_skills_policy(host: &Host, project: Option<&crate::Project>) -> SkillsPolicy {
    match project {
        Some(project) => {
            let workspace_trusted = project.trusted.load(std::sync::atomic::Ordering::Acquire);
            let plugin_dirs = host
                .plugin_host()
                .map(|plugins| plugins.skill_dirs(Some(&project.root), workspace_trusted))
                .unwrap_or_default();
            SkillsPolicy {
                user: project.settings.layer(ide_workspace::settings::SettingsScope::Global).agents.skills.clone(),
                workspace: project
                    .settings
                    .layer(ide_workspace::settings::SettingsScope::Project)
                    .agents
                    .skills
                    .clone(),
                workspace_trusted,
                workspace_roots: workspace_skill_roots(&project.root),
                plugin_dirs,
                indexed_skill_files: indexed_skill_files(&project.index),
            }
        }
        None => {
            let plugin_dirs = host.plugin_host().map(|plugins| plugins.skill_dirs(None, true)).unwrap_or_default();
            SkillsPolicy {
                user: host.global_settings.effective().agents.skills.clone(),
                workspace: Default::default(),
                workspace_trusted: true,
                workspace_roots: Vec::new(),
                plugin_dirs,
                indexed_skill_files: Vec::new(),
            }
        }
    }
}

fn host_memory_policy(host: &Host, project: Option<&crate::Project>) -> ide_agent::memory::MemoryPolicy {
    match project {
        Some(project) => ide_agent::memory::MemoryPolicy {
            user: project.settings.layer(ide_workspace::settings::SettingsScope::Global).agents.memory.clone(),
            workspace: project.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.memory.clone(),
            workspace_trusted: project.trusted.load(std::sync::atomic::Ordering::Acquire),
            workspace_roots: workspace_skill_roots(&project.root),
        },
        None => ide_agent::memory::MemoryPolicy {
            user: host.global_settings.effective().agents.memory.clone(),
            workspace: Default::default(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
        },
    }
}

fn memory_settings_layers(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
) -> (AgentMemorySettings, Option<AgentMemorySettings>) {
    let user = host.global_settings.effective().agents.memory.clone();
    let workspace =
        project.map(|p| p.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.memory.clone());
    (user, workspace)
}

fn is_default_memory_settings(s: &AgentMemorySettings) -> bool {
    s.providers.is_empty()
}

fn persist_memory_settings(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
    scope: McpScope,
    settings: &AgentMemorySettings,
) -> IdeResult<()> {
    let value = if is_default_memory_settings(settings) {
        serde_json::Value::Null
    } else {
        serde_json::to_value(settings).map_err(|e| IdeError::invalid(e.to_string()))?
    };
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    match scope {
        McpScope::User => {
            host.global_settings.set(ide_workspace::settings::SettingsScope::Global, "agents.memory", value)?;
            for p in host.projects() {
                p.settings.reload();
                p.agents.notify_mcp_servers_changed();
                p.sink.emit(event.clone());
            }
        }
        McpScope::Workspace => {
            let p = project.ok_or_else(|| IdeError::invalid("Open a project to configure workspace memory"))?;
            p.settings.set(ide_workspace::settings::SettingsScope::Project, "agents.memory", value)?;
            p.agents.notify_mcp_servers_changed();
            p.sink.emit(event);
        }
    }
    Ok(())
}

async fn current_memory_catalog(host: &Host, project: Option<&crate::Project>) -> IdeResult<AgentMemoryCatalog> {
    let policy = host_memory_policy(host, project);
    let plug_policy = host_plugins_policy(host, project);
    let home = host.home_dir();
    let secrets = host.agent_secrets.clone();
    blocking(move || {
        let plug_states = ide_agent::plugins::resolve_plugins(
            ide_agent::plugins::discover_plugins(&policy.workspace_roots, home.as_deref()),
            &plug_policy,
            Some(&*secrets),
        );
        let projected = ide_agent::plugins::projected_memory_entries(&plug_states);
        let entries =
            ide_agent::memory::discover_memories_with_plugins(&policy.workspace_roots, home.as_deref(), projected);
        Ok(ide_agent::memory::resolve_catalog(entries, None, &policy, home.as_deref()))
    })
    .await
}

/// Discovers every agent instruction file, path-scoped rule, and learned auto-memory note
/// with resolved modes and per-provider auto-memory statuses.
#[command(trust = always)]
pub async fn agent_memory_list(host: &Host, window: &str) -> IdeResult<AgentMemoryCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    current_memory_catalog(host, project.as_deref()).await
}

/// Sets the cross-session auto-memory policy for one `provider` in `scope`.
/// For native-config providers (Hermes), writes the agent's own config file directly.
#[command(trust = always)]
pub async fn agent_memory_set_auto(
    host: &Host,
    window: &str,
    scope: McpScope,
    provider: String,
    mode: AutoMemoryMode,
) -> IdeResult<AgentMemoryCatalog> {
    let raw_provider = provider.trim();
    if raw_provider.is_empty() {
        return Err(IdeError::invalid("a provider id is required to configure auto-memory"));
    }
    let project = host.project(window).ok().filter(|p| !p.light);
    let base = project.as_ref().map(|p| p.agents.base_provider_id(raw_provider));
    let resolved_provider = base.as_deref().unwrap_or(raw_provider);
    let supported = ide_agent::memory::supported_auto_memory_modes(resolved_provider);
    if supported.is_empty() {
        return Err(IdeError::invalid(format!("Auto-memory control is not supported for `{raw_provider}`")));
    }
    if !supported.contains(&mode) {
        return Err(IdeError::invalid(format!("Auto-memory mode `{mode:?}` is not supported for `{raw_provider}`")));
    }

    if ide_agent::memory::is_native_config_auto_memory(resolved_provider) {
        let provider_owned = resolved_provider.to_owned();
        let home = host.home_dir();
        blocking(move || {
            ide_agent::memory::set_hermes_auto_memory(&provider_owned, mode, home.as_deref()).map_err(IdeError::invalid)
        })
        .await?;
        let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
        for p in host.projects() {
            p.sink.emit(event.clone());
        }
        return current_memory_catalog(host, project.as_deref()).await;
    }

    let key = ide_agent::memory::provider_key(resolved_provider).to_owned();
    let (mut user, mut workspace) = memory_settings_layers(host, project.as_ref());
    let apply = |layer: &mut AgentMemorySettings| -> bool {
        if mode == AutoMemoryMode::Inherit {
            layer.providers.remove(&key).is_some()
        } else {
            let next = AgentProviderMemoryPolicy { auto_memory: mode };
            layer.providers.insert(key.clone(), next.clone()).as_ref() != Some(&next)
        }
    };
    match scope {
        McpScope::User => {
            if apply(&mut user) {
                persist_memory_settings(host, None, scope, &user)?;
            }
        }
        McpScope::Workspace => {
            let ws =
                workspace.as_mut().ok_or_else(|| IdeError::invalid("Open a project to configure workspace memory"))?;
            if apply(ws) {
                let updated = ws.clone();
                persist_memory_settings(host, project.as_ref(), scope, &updated)?;
            }
        }
    }
    current_memory_catalog(host, project.as_deref()).await
}

/// Creates a new instruction or path-scoped rule file on disk.
#[command(trust = always)]
pub async fn agent_memory_create(
    host: &Host,
    window: &str,
    input: CreateAgentMemoryInput,
) -> IdeResult<AgentMemoryCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    if input.scope == McpScope::Workspace {
        host.require_trust(window)?;
    }
    let ws_root = project.as_ref().map(|p| p.root.clone());
    let home = host.home_dir();
    blocking(move || {
        ide_agent::memory::create_memory(&input, ws_root.as_deref(), home.as_deref()).map_err(IdeError::invalid)
    })
    .await?;
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        p.sink.emit(event.clone());
    }
    current_memory_catalog(host, project.as_deref()).await
}

/// Promotes a learned auto-memory note into `<workspace>/AGENTS.md`.
#[command(trust = trusted)]
pub async fn agent_memory_promote(
    host: &Host,
    window: &str,
    input: PromoteAgentMemoryInput,
) -> IdeResult<AgentMemoryCatalog> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let ws_root = project.root.clone();
    let roots = workspace_skill_roots(&ws_root);
    let home = host.home_dir();
    blocking(move || {
        let entries = ide_agent::memory::discover_memories(&roots, home.as_deref());
        ide_agent::memory::promote_memory(&input, &entries, &ws_root).map_err(IdeError::invalid)
    })
    .await?;
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        p.sink.emit(event.clone());
    }
    current_memory_catalog(host, Some(&project)).await
}

/// Deletes a writable memory entry (learned auto-memory note or OpenIDEA shared memory file).
#[command(trust = always)]
pub async fn agent_memory_delete(host: &Host, window: &str, id: String) -> IdeResult<AgentMemoryCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    if id.starts_with("workspace::") {
        host.require_trust(window)?;
    }
    let roots = project.as_ref().map(|p| workspace_skill_roots(&p.root)).unwrap_or_default();
    let home = host.home_dir();
    blocking(move || {
        let entries = ide_agent::memory::discover_memories(&roots, home.as_deref());
        ide_agent::memory::delete_memory(&id, &entries).map_err(IdeError::invalid)
    })
    .await?;
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        p.sink.emit(event.clone());
    }
    current_memory_catalog(host, project.as_deref()).await
}

/// Clears local auto-memory files for `provider` (`claude`, `codex`, or `hermes`).
#[command(trust = always)]
pub async fn agent_memory_reset_provider(host: &Host, window: &str, provider: String) -> IdeResult<AgentMemoryCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    let roots = project.as_ref().map(|p| workspace_skill_roots(&p.root)).unwrap_or_default();
    let home = host.home_dir();
    blocking(move || {
        ide_agent::memory::reset_provider_memory(&provider, &roots, home.as_deref()).map_err(IdeError::invalid)
    })
    .await?;
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        p.sink.emit(event.clone());
    }
    current_memory_catalog(host, project.as_deref()).await
}

fn host_plugins_policy(host: &Host, project: Option<&crate::Project>) -> ide_agent::plugins::PluginsPolicy {
    match project {
        Some(project) => ide_agent::plugins::PluginsPolicy {
            user: project.settings.layer(ide_workspace::settings::SettingsScope::Global).agents.plugins.clone(),
            workspace: project.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.plugins.clone(),
            workspace_trusted: project.trusted.load(std::sync::atomic::Ordering::Acquire),
            workspace_roots: workspace_skill_roots(&project.root),
            approved_capabilities: host.plugin_approvals.snapshot(),
        },
        None => ide_agent::plugins::PluginsPolicy {
            user: host.global_settings.effective().agents.plugins.clone(),
            workspace: Default::default(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
            approved_capabilities: host.plugin_approvals.snapshot(),
        },
    }
}

fn plugins_settings_layers(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
) -> (AgentPluginSettings, Option<AgentPluginSettings>) {
    let user = host.global_settings.effective().agents.plugins.clone();
    let workspace =
        project.map(|p| p.settings.layer(ide_workspace::settings::SettingsScope::Project).agents.plugins.clone());
    (user, workspace)
}

fn is_default_plugin_settings(s: &AgentPluginSettings) -> bool {
    s.marketplaces.is_empty() && s.entries.is_empty()
}

fn persist_plugin_settings(
    host: &Host,
    project: Option<&std::sync::Arc<crate::Project>>,
    scope: McpScope,
    settings: &AgentPluginSettings,
) -> IdeResult<()> {
    let value = if is_default_plugin_settings(settings) {
        serde_json::Value::Null
    } else {
        serde_json::to_value(settings).map_err(|e| IdeError::invalid(e.to_string()))?
    };
    match scope {
        McpScope::User => {
            host.global_settings.set(ide_workspace::settings::SettingsScope::Global, "agents.plugins", value)?;
            for p in host.projects() {
                p.settings.reload();
                p.agents.notify_mcp_servers_changed();
                emit_plugin_projection_events(&p.sink);
            }
        }
        McpScope::Workspace => {
            let p = project.ok_or_else(|| IdeError::invalid("Open a project to configure workspace agent plugins"))?;
            p.settings.set(ide_workspace::settings::SettingsScope::Project, "agents.plugins", value)?;
            p.agents.notify_mcp_servers_changed();
            emit_plugin_projection_events(&p.sink);
        }
    }
    Ok(())
}

fn emit_plugin_projection_events(sink: &SharedSink) {
    for key in ["agents.plugins", "agents.skills", "agents.mcpServers", "agents.memory"] {
        sink.emit(IdeEvent::SettingsChanged { key: key.into() });
    }
}

async fn current_plugins_catalog(host: &Host, project: Option<&crate::Project>) -> IdeResult<AgentPluginCatalog> {
    let policy = host_plugins_policy(host, project);
    let home = host.home_dir();
    let secrets = host.agent_secrets.clone();
    blocking(move || {
        let discovered = ide_agent::plugins::discover_plugins(&policy.workspace_roots, home.as_deref());
        Ok(ide_agent::plugins::resolve_catalog(discovered, &policy, home.as_deref(), Some(&*secrets)))
    })
    .await
}

/// Lists all discovered agent plugin bundles, registered/discovered marketplaces, and projection counts.
#[command(trust = always)]
pub async fn agent_plugins_list(host: &Host, window: &str) -> IdeResult<AgentPluginCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    current_plugins_catalog(host, project.as_deref()).await
}

/// Enables or disables an installed plugin in that harness's native configuration.
#[command(trust = always)]
pub async fn agent_plugins_set_enabled(
    host: &Host,
    window: &str,
    id: String,
    scope: McpScope,
    enabled: bool,
    approve_capabilities: bool,
    capability_hash: Option<String>,
) -> IdeResult<AgentPluginCatalog> {
    let id = id.trim().to_owned();
    if id.is_empty() {
        return Err(IdeError::invalid("Plugin ID is required"));
    }
    let project = host.project(window).ok().filter(|p| !p.light);
    let project_root = project.as_ref().map(|p| p.root.clone());
    let policy = host_plugins_policy(host, project.as_deref());
    let home = host.home_dir();
    let lookup_id = id.clone();
    let home_for_discovery = home.clone();
    let found_plugin = blocking(move || {
        let discovered = ide_agent::plugins::discover_plugins(&policy.workspace_roots, home_for_discovery.as_deref());
        // Ids are owner-qualified and stable, so only an exact match may be toggled.
        Ok(discovered.into_iter().find(|p| p.scope == scope && p.id == lookup_id))
    })
    .await?;

    let plugin = found_plugin.ok_or_else(|| IdeError::not_found(format!("Plugin `{id}` not found")))?;
    if plugin.scope == McpScope::Workspace {
        host.require_trust(window)?;
    }
    let approval_key = ide_agent::plugins::capability_approval_key(&plugin);
    let already_approved = approval_key.as_ref().is_some_and(|key| host.plugin_approvals.snapshot().contains(key));
    if enabled && plugin.capabilities.requires_consent && !approve_capabilities && !already_approved {
        return Err(IdeError::invalid("Approve the plugin's executable capabilities before enabling it"));
    }
    if approve_capabilities && let Some(key) = approval_key {
        // Approve only the capabilities the user was shown; re-inspection may have found others.
        if capability_hash.as_deref() != plugin.capabilities.capability_hash.as_deref() {
            return Err(IdeError::invalid(
                "The plugin's executable capabilities changed since they were shown; review them again",
            ));
        }
        host.plugin_approvals.approve(key)?;
    }
    let plugin_for_write = plugin.clone();
    let home_for_write = home.clone();
    blocking(move || {
        ide_agent::plugins::set_plugin_enabled(
            &plugin_for_write,
            enabled,
            home_for_write.as_deref(),
            project_root.as_deref(),
        )
    })
    .await?;

    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        emit_plugin_projection_events(&p.sink);
    }
    current_plugins_catalog(host, project.as_deref()).await
}

/// Registers a marketplace source (`owner/repo[#ref]`, GitHub URL, or local path) in `scope`.
#[command(trust = always)]
pub async fn agent_plugins_add_marketplace(
    host: &Host,
    window: &str,
    scope: McpScope,
    source: String,
) -> IdeResult<AgentPluginCatalog> {
    let clean = source.trim().to_owned();
    if clean.is_empty() {
        return Err(IdeError::invalid("Enter a marketplace repository or local path"));
    }
    if scope == McpScope::Workspace {
        host.require_trust(window)?;
    }
    let project = host.project(window).ok().filter(|p| !p.light);
    let (mut user, mut workspace) = plugins_settings_layers(host, project.as_ref());
    let target = match scope {
        McpScope::User => &mut user,
        McpScope::Workspace => {
            workspace.as_mut().ok_or_else(|| IdeError::invalid("Open a project to configure workspace marketplaces"))?
        }
    };
    if !target.marketplaces.iter().any(|m| m == &clean) {
        target.marketplaces.push(clean);
        let to_save = target.clone();
        persist_plugin_settings(host, project.as_ref(), scope, &to_save)?;
    }
    current_plugins_catalog(host, project.as_deref()).await
}

/// Removes a registered marketplace source from `scope`.
#[command(trust = always)]
pub async fn agent_plugins_remove_marketplace(
    host: &Host,
    window: &str,
    scope: McpScope,
    source: String,
) -> IdeResult<AgentPluginCatalog> {
    let clean = source.trim();
    if scope == McpScope::Workspace {
        host.require_trust(window)?;
    }
    let project = host.project(window).ok().filter(|p| !p.light);
    let (mut user, mut workspace) = plugins_settings_layers(host, project.as_ref());
    let target = match scope {
        McpScope::User => &mut user,
        McpScope::Workspace => {
            workspace.as_mut().ok_or_else(|| IdeError::invalid("Open a project to configure workspace marketplaces"))?
        }
    };
    let before = target.marketplaces.len();
    target.marketplaces.retain(|m| m != clean);
    if target.marketplaces.len() != before {
        let to_save = target.clone();
        persist_plugin_settings(host, project.as_ref(), scope, &to_save)?;
    }
    current_plugins_catalog(host, project.as_deref()).await
}

/// Browses installable plugins inside a marketplace (`owner/repo[#ref]`, GitHub URL, or local directory/manifest).
#[command(trust = always)]
pub async fn agent_plugins_browse_marketplace(
    host: &Host,
    window: &str,
    source: String,
    request: RequestId,
) -> IdeResult<AgentMarketplaceBrowseResult> {
    let cancel = host.begin_request(request);
    let ws_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    let home = host.home_dir();
    let search_path = ide_core::tool_path::search_path();
    let res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::plugins::browse_marketplace(&fetcher, &source, home.as_deref(), ws_root.as_deref(), &cancel)
    })
    .await;
    host.end_request(request);
    res
}

/// Previews an agent plugin bundle from GitHub or a local folder before installation, scanning files and capabilities.
#[command(trust = always)]
pub async fn agent_plugins_preview(
    host: &Host,
    window: &str,
    source: String,
    subpath: Option<String>,
    marketplace: Option<String>,
    request: RequestId,
) -> IdeResult<AgentPluginPreview> {
    let cancel = host.begin_request(request);
    let ws_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    let home = host.home_dir();
    let search_path = ide_core::tool_path::search_path();
    let res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::plugins::preview_plugin(
            &fetcher,
            &source,
            subpath.as_deref(),
            marketplace.as_deref(),
            home.as_deref(),
            ws_root.as_deref(),
            &cancel,
        )
    })
    .await;
    host.end_request(request);
    res
}

/// Atomically installs a previewed agent plugin into the selected harness's native plugin directory.
#[command(trust = always)]
pub async fn agent_plugins_install(
    host: &Host,
    window: &str,
    input: InstallAgentPluginRequest,
    request: RequestId,
) -> IdeResult<AgentPluginCatalog> {
    let project = host.project(window).ok().filter(|p| !p.light);
    if input.scope == McpScope::Workspace || input.source_kind == "local" {
        host.require_trust(window)?;
    }
    let ws_root = project.as_ref().map(|p| p.root.clone());
    let home = host.home_dir();
    let cancel = host.begin_request(request);
    let search_path = ide_core::tool_path::search_path();
    let req_clone = input.clone();
    let install_res = blocking(move || {
        let fetcher = ide_agent::skill_installer::GitHubHttpFetcher::new(&search_path)?;
        ide_agent::plugins::install_plugin(&fetcher, &req_clone, home.as_deref(), ws_root.as_deref(), &cancel)
    })
    .await;
    host.end_request(request);
    let (_, approval_key) = install_res?;
    if input.approve_capabilities
        && let Some(key) = approval_key
    {
        host.plugin_approvals.approve(key)?;
    }
    for p in host.projects() {
        p.agents.notify_mcp_servers_changed();
        emit_plugin_projection_events(&p.sink);
    }

    current_plugins_catalog(host, project.as_deref()).await
}

fn validate_project_root(root: &std::path::Path, requested: Option<&std::path::Path>) -> IdeResult<std::path::PathBuf> {
    let Some(requested) = requested else {
        return Ok(root.to_path_buf());
    };
    if !requested.is_absolute() {
        return Err(IdeError::invalid("Choose an absolute project root"));
    }
    let requested = ide_core::canonicalize(requested)?;
    let window_root = ide_core::canonicalize(root)?;
    if requested == window_root
        || ide_workspace::workspace::Workspace::load(root)?.is_some_and(|w| w.projects.contains(&requested))
    {
        return Ok(requested);
    }
    Err(IdeError::invalid("Agent project must be the window project or a workspace member"))
}

// ---------------------------------------------------------------------------
// Agent Automations & In-Session Schedules
// ---------------------------------------------------------------------------

fn host_label_for(remote: bool) -> String {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| if remote { "Remote Server".into() } else { "Local Host".into() })
}

fn window_automation_scope(host: &Host, window: &str) -> (Option<Vec<std::path::PathBuf>>, bool) {
    if let Some(p) = host.project(window).ok().filter(|p| !p.light) {
        let trusted = host.trust.window_trusted(&p.root).unwrap_or(false);
        let mut roots = vec![ide_core::canonicalize(&p.root).unwrap_or_else(|_| p.root.clone())];
        if let Ok(Some(ws)) = ide_workspace::workspace::Workspace::load(&p.root) {
            for member in ws.projects {
                let canon = ide_core::canonicalize(&member).unwrap_or(member);
                if !roots.contains(&canon) {
                    roots.push(canon);
                }
            }
        }
        (Some(roots), trusted)
    } else {
        (Some(Vec::new()), true)
    }
}

fn require_window_trust_if_project(host: &Host, window: &str) -> IdeResult<()> {
    if let Some(p) = host.project(window).ok().filter(|p| !p.light) {
        p.require_trust()?;
    }
    Ok(())
}

fn ensure_window_owns_automation(host: &Host, window: &str, id: &str) -> IdeResult<AgentAutomation> {
    require_window_trust_if_project(host, window)?;
    let auto = host.automations.get(id).ok_or_else(|| IdeError::not_found(format!("unknown automation '{id}'")))?;
    let (allowed_roots, include_chat_only) = window_automation_scope(host, window);
    if let Some(roots) = allowed_roots {
        match &auto.workspace {
            AutomationWorkspace::ChatOnly if include_chat_only => {}
            AutomationWorkspace::ChatOnly => {
                return Err(IdeError::invalid("Trust the project before accessing automations"));
            }
            AutomationWorkspace::Project { root, .. } => {
                let cand = ide_core::canonicalize(&root.0).unwrap_or_else(|_| root.0.clone());
                if !roots.contains(&cand) {
                    return Err(IdeError::invalid("Automation belongs to a different project"));
                }
            }
        }
    }
    Ok(auto)
}

fn ensure_window_owns_session_schedule(host: &Host, window: &str, id: &str) -> IdeResult<()> {
    host.require_trust(window)?;
    let (allowed_roots, _) = window_automation_scope(host, window);
    if let Some(roots) = allowed_roots {
        let schedules = host.automations.list_session_schedules_scoped(Some(&roots), None);
        if !schedules.iter().any(|s| s.id == id) {
            return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
        }
    }
    Ok(())
}

/// Returns the current project's automations, first page of run history, active session schedules,
/// and scheduler/boot-service status.
#[command(trust = always)]
pub async fn agent_automation_snapshot(
    host: &std::sync::Arc<Host>,
    window: &str,
    remote: bool,
) -> IdeResult<AutomationSnapshot> {
    let (allowed_roots, include_chat_only) = window_automation_scope(host, window);
    let h = host.clone();
    host.blocking(move || {
        Ok(h.automations.snapshot_scoped(
            &h,
            allowed_roots.as_deref(),
            include_chat_only,
            remote,
            host_label_for(remote),
        ))
    })
    .await
}

/// Creates or updates an [`AgentAutomation`]. Project-scoped automations require a trusted project.
#[command(trust = trusted)]
pub async fn agent_automation_save(
    host: &std::sync::Arc<Host>,
    window: &str,
    mut input: SaveAutomationInput,
) -> IdeResult<AgentAutomation> {
    require_window_trust_if_project(host, window)?;
    if let Some(existing_id) = input.id.as_deref() {
        let _ = ensure_window_owns_automation(host, window, existing_id)?;
    }
    if let AutomationWorkspace::Project { root, isolation, base, auto_clean_worktree } = input.workspace {
        let project = host.project(window).ok().filter(|p| !p.light);
        let validated = match &project {
            Some(p) => {
                p.require_trust()?;
                validate_project_root(&p.root, Some(&root.0))?
            }
            None => {
                if !host.trust.window_trusted(&root.0)? {
                    return Err(IdeError::invalid("Trust the project before creating an automation in it"));
                }
                ide_core::canonicalize(&root.0)?
            }
        };
        input.workspace =
            AutomationWorkspace::Project { root: IpcPath(validated), isolation, base, auto_clean_worktree };
    }
    let h = host.clone();
    host.blocking(move || h.automations.save(&h, input)).await
}

/// Enables or pauses an automation schedule.
#[command(trust = trusted)]
pub async fn agent_automation_set_enabled(
    host: &std::sync::Arc<Host>,
    window: &str,
    id: String,
    enabled: bool,
) -> IdeResult<AgentAutomation> {
    let _ = ensure_window_owns_automation(host, window, &id)?;
    let h = host.clone();
    host.blocking(move || h.automations.set_enabled(&h, &id, enabled)).await
}

/// Pauses all enabled schedules (for the current window's project, or across all projects when `all_projects` is true).
#[command(trust = trusted)]
pub async fn agent_automation_pause_all(
    host: &std::sync::Arc<Host>,
    window: &str,
    all_projects: bool,
) -> IdeResult<u32> {
    require_window_trust_if_project(host, window)?;
    let (allowed_roots, include_chat_only) =
        if all_projects { (None, true) } else { window_automation_scope(host, window) };
    let h = host.clone();
    host.blocking(move || h.automations.pause_all_scoped(&h, allowed_roots.as_deref(), include_chat_only)).await
}

/// Deletes an automation and its run history entries.
#[command(trust = trusted)]
pub async fn agent_automation_delete(host: &std::sync::Arc<Host>, window: &str, id: String) -> IdeResult<()> {
    let _ = ensure_window_owns_automation(host, window, &id)?;
    let h = host.clone();
    host.blocking(move || h.automations.delete(&h, &id)).await
}

/// Immediately triggers a manual run of automation `id`.
#[command(trust = trusted)]
pub async fn agent_automation_run_now(
    host: &std::sync::Arc<Host>,
    window: &str,
    id: String,
) -> IdeResult<AutomationRun> {
    let _ = ensure_window_owns_automation(host, window, &id)?;
    host.automations.clone().run_now(host, &id).await
}

/// Lists paginated automation run history.
#[command(trust = always)]
pub async fn agent_automation_runs(
    host: &std::sync::Arc<Host>,
    window: &str,
    automation_id: Option<String>,
    cursor: Option<u32>,
    limit: Option<u32>,
) -> IdeResult<AutomationRunsPage> {
    let (allowed_roots, include_chat_only) = window_automation_scope(host, window);
    let h = host.clone();
    host.blocking(move || {
        Ok(h.automations.runs_scoped(
            allowed_roots.as_deref(),
            include_chat_only,
            automation_id.as_deref(),
            cursor,
            limit,
        ))
    })
    .await
}

/// Marks one run, one automation's runs, or all runs in the current window's scope as read.
#[command(trust = trusted)]
pub async fn agent_automation_mark_read(
    host: &std::sync::Arc<Host>,
    window: &str,
    run_id: Option<String>,
    automation_id: Option<String>,
) -> IdeResult<()> {
    require_window_trust_if_project(host, window)?;
    let (allowed_roots, include_chat_only) = window_automation_scope(host, window);
    let h = host.clone();
    host.blocking(move || {
        h.automations.mark_read_scoped(
            &h,
            allowed_roots.as_deref(),
            include_chat_only,
            run_id.as_deref(),
            automation_id.as_deref(),
        )
    })
    .await
}

/// Previews the next `count` firing timestamps (epoch ms) for a schedule trigger.
#[command(trust = always)]
pub async fn agent_automation_preview_schedule(
    host: &std::sync::Arc<Host>,
    trigger: AutomationTrigger,
    count: Option<u32>,
) -> IdeResult<Vec<f64>> {
    let h = host.clone();
    host.blocking(move || h.automations.preview_schedule(&trigger, count)).await
}

/// Exports automation `id` into portable `.automation.md` text.
#[command(trust = trusted)]
pub async fn agent_automation_export_markdown(
    host: &std::sync::Arc<Host>,
    window: &str,
    id: String,
) -> IdeResult<String> {
    let _ = ensure_window_owns_automation(host, window, &id)?;
    let h = host.clone();
    host.blocking(move || h.automations.export_markdown(&id)).await
}

/// Imports a `.automation.md` template into the current project (or as ChatOnly) with `enabled = false`.
#[command(trust = trusted)]
pub async fn agent_automation_import_markdown(
    host: &std::sync::Arc<Host>,
    window: &str,
    markdown: String,
    chat_only: bool,
    provider: String,
) -> IdeResult<AgentAutomation> {
    require_window_trust_if_project(host, window)?;
    let workspace = if chat_only {
        AutomationWorkspace::ChatOnly
    } else {
        host.require_trust(window)?;
        let project = host.project(window)?;
        AutomationWorkspace::Project {
            root: IpcPath(project.root.clone()),
            isolation: Isolation::Worktree,
            base: None,
            auto_clean_worktree: true,
        }
    };
    let h = host.clone();
    host.blocking(move || h.automations.import_markdown(&h, &markdown, workspace, provider)).await
}

/// Attaches a `Send Later` one-shot or `/loop` recurring schedule to an existing task session.
#[command(trust = trusted)]
pub async fn agent_session_schedule_create(
    host: &std::sync::Arc<Host>,
    window: &str,
    input: CreateSessionScheduleInput,
) -> IdeResult<SessionSchedule> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let root = project.root.clone();
    let h = host.clone();
    host.blocking(move || h.automations.create_session_schedule(&h, root, input)).await
}

/// Pauses or resumes an in-session `/loop` or `Send Later` schedule.
#[command(trust = trusted)]
pub async fn agent_session_schedule_set_paused(
    host: &std::sync::Arc<Host>,
    window: &str,
    id: String,
    paused: bool,
) -> IdeResult<SessionSchedule> {
    ensure_window_owns_session_schedule(host, window, &id)?;
    let h = host.clone();
    host.blocking(move || h.automations.set_session_schedule_paused(&h, &id, paused)).await
}

/// Sends a queued `Send Later` prompt or fires a `/loop` iteration immediately.
#[command(trust = trusted)]
pub async fn agent_session_schedule_run_now(host: &std::sync::Arc<Host>, window: &str, id: String) -> IdeResult<()> {
    ensure_window_owns_session_schedule(host, window, &id)?;
    host.automations.clone().run_session_schedule_now(host, &id).await
}

/// Cancels and deletes an in-session `Send Later` or `/loop` schedule.
#[command(trust = trusted)]
pub async fn agent_session_schedule_delete(host: &std::sync::Arc<Host>, window: &str, id: String) -> IdeResult<()> {
    ensure_window_owns_session_schedule(host, window, &id)?;
    let h = host.clone();
    host.blocking(move || h.automations.delete_session_schedule(&h, &id)).await
}

#[cfg(all(test, unix))]
mod statusline_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinct_sends_each_value_once_and_names_it_by_index() {
        let (values, indices) =
            distinct([vec!["code-reviewer", "test-runner"], vec![], vec!["test-runner"]].into_iter()).unwrap();
        assert_eq!(values, ["code-reviewer", "test-runner"]);
        assert_eq!(indices, [vec![0, 1], vec![], vec![1]]);
    }

    #[test]
    fn mobile_pages_keep_pending_questions_accessible() {
        let mut entries = vec![AgentEntry::Agent { text: "reply".into(), sent_ms: None }; 100];
        entries[8] = AgentEntry::Question { id: "ask".into(), title: "choice".into(), questions: vec![], chosen: None };
        assert_eq!(HistoryPage::select(&entries, None, None).unwrap().start, 8);
        if let AgentEntry::Question { chosen, .. } = &mut entries[8] {
            *chosen = Some("Skipped".into());
        }
        assert_eq!(HistoryPage::select(&entries, None, None).unwrap().start, 60);
    }

    #[test]
    fn mobile_pages_cover_the_transcript_without_duplicates() {
        use base64::Engine as _;
        use flate2::read::GzDecoder;

        let entries: Vec<_> = (0..205).map(|i| AgentEntry::Agent { text: i.to_string(), sent_ms: None }).collect();
        let mut before = None;
        let mut full = Vec::new();
        loop {
            let page = HistoryPage::select(&entries, before, None).unwrap().encode().unwrap();
            let compressed = base64::engine::general_purpose::STANDARD.decode(page.entries).unwrap();
            let mut rows: Vec<AgentEntry> = serde_json::from_reader(GzDecoder::new(compressed.as_slice())).unwrap();
            assert!(rows.len() <= 40);
            rows.append(&mut full);
            full = rows;
            if page.start == 0 {
                break;
            }
            before = Some(page.start);
        }
        assert_eq!(entries, full);
        assert!(HistoryPage::select(&entries, Some(206), None).is_err());
        assert_eq!(HistoryPage::select(&entries, Some(110), Some(20)).unwrap().entries, entries[20..110]);
    }

    #[test]
    fn mobile_pages_bound_explicit_ranges_by_byte_budget() {
        let big = "x".repeat(4_000);
        let entries: Vec<_> =
            (0..10).map(|i| AgentEntry::Agent { text: format!("{i}:{big}"), sent_ms: None }).collect();
        let mut before = Some(entries.len() as u32);
        let mut chunks = 0;
        let mut full = Vec::new();
        while let Some(end) = before {
            let page = HistoryPage::select_with_budget(&entries, Some(end), Some(0), 10_000).unwrap();
            assert!(!page.entries.is_empty());
            assert_eq!(page.start + page.entries.len(), end as usize);
            chunks += 1;
            let mut rows = page.entries;
            rows.append(&mut full);
            full = rows;
            before = (page.start > 0).then_some(page.start as u32);
        }
        assert!(chunks > 1, "expected large explicit range to split across multiple bounded pages");
        assert_eq!(full, entries);

        // A single entry larger than the budget still makes forward progress.
        let single = HistoryPage::select_with_budget(&entries, Some(1), Some(0), 100).unwrap();
        assert_eq!((single.start, single.entries.len()), (0, 1));
    }

    #[test]
    fn mobile_pages_preserve_earlier_turn_markers_when_budget_trims_initial_page() {
        let big = "y".repeat(4_000);
        let mut entries: Vec<_> = (0..8)
            .map(|i| AgentEntry::User {
                text: format!("prompt {i} {big}"),
                attachments: vec![],
                images: vec![],
                sent_ms: None,
                done_ms: None,
                steered: false,
                recovery: None,
                retry_attempt: None,
                turn_tokens: None,
                turn_diffs: vec![],
                turn_summary: None,
            })
            .collect();
        entries[1] = AgentEntry::Question { id: "q".into(), title: "ask".into(), questions: vec![], chosen: None };
        let page = HistoryPage::select_with_budget(&entries, None, None, 10_000).unwrap();
        assert_eq!(page.start, 6);
        assert_eq!(page.entries.len(), 2);
        let expected_earlier: Vec<_> = [0usize, 2, 3, 4, 5]
            .into_iter()
            .map(|i| (i as u32, format!("prompt {i} {big}").chars().take(80).collect::<String>()))
            .collect();
        assert_eq!(page.earlier, expected_earlier);
    }

    #[test]
    fn mobile_attachments_keep_absolute_indices_and_leave_originals_on_the_host() {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        use flate2::read::GzDecoder;
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(960, 480).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let data = STANDARD.encode(png.into_inner());
        let prompt: AgentEntry = serde_json::from_value(serde_json::json!({
            "type": "user", "text": "look", "attachments": ["shot.png"],
            "images": [{"data": data, "mimeType":"image/png", "name":"shot.png", "inlineNumber": 1}]
        }))
        .unwrap();
        let mut entries = vec![AgentEntry::Agent { text: "reply".into(), sent_ms: None }; 100];
        entries[0] = prompt.clone();
        entries[53] = prompt;
        let page = HistoryPage::select(&entries, None, None).unwrap().encode().unwrap();
        assert_eq!(page.start, 53);
        assert_eq!(page.earlier, [(0, "look".to_string())]);
        let compressed = STANDARD.decode(page.entries).unwrap();
        let rows: serde_json::Value = serde_json::from_reader(GzDecoder::new(compressed.as_slice())).unwrap();
        assert_eq!(rows[0]["images"][0]["data"], "");
        assert_eq!(rows[0]["images"][0]["inlineNumber"], 1);
        let image = &page.images[0];
        assert_eq!((image.entry, image.index, image.width, image.height), (53, 0, 960, 480));
        let thumb = mobile_images::resolve(Some(data.clone()), &image.hash, true).unwrap();
        assert_eq!(mobile_images::dimensions(&thumb), Some((480, 240)));
        assert_eq!(mobile_images::resolve(Some(data.clone()), &image.hash, false).unwrap(), data);
        assert!(mobile_images::resolve(Some("replaced".into()), &image.hash, false).is_err());
    }

    #[test]
    fn a_conversation_with_too_many_images_sends_references() {
        let entry = |data: &str| -> AgentEntry {
            serde_json::from_value(serde_json::json!({
                "type": "user", "text": "look", "attachments": [], "images": [{"data": data, "mimeType": "image/png"}]
            }))
            .unwrap()
        };
        let entries = [entry("aaaa"), AgentEntry::Agent { text: "reply".into(), sent_ms: None }, entry("bbbb")];

        let inline = Conversation::select(&entries, 8);
        assert_eq!(inline.entries, entries);
        assert!(inline.images.is_empty());

        let detached = Conversation::select(&entries, 7);
        assert_eq!(detached.entries, [entry(""), entries[1].clone(), entry("")]);
        let refs: Vec<_> = detached.images.iter().map(|i| (i.entry, i.index)).collect();
        assert_eq!(refs, [(0, 0), (2, 0)]);
        let last = &detached.images[1];
        assert_eq!(mobile_images::resolve(Some("bbbb".into()), &last.hash, false).unwrap(), "bbbb");
    }

    #[tokio::test]
    async fn the_mcp_probe_goes_through_the_manual_proxy_and_keeps_its_headers() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let settings = ide_core::proxy_settings::ProxySettings {
            mode: ide_core::proxy_settings::ProxyMode::Manual,
            host: "127.0.0.1".into(),
            port: address.port(),
            ..Default::default()
        };
        let proxy = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            while !head.ends_with("\r\n\r\n") {
                if reader.read_line(&mut head).unwrap() == 0 {
                    break;
                }
            }
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            head
        });
        let server = ide_core::settings::AgentMcpServer {
            transport: McpTransport::Http,
            url: Some("http://mcp-target.invalid/mcp".into()),
            headers: [("X-Test".to_owned(), "1".to_owned())].into(),
            ..Default::default()
        };
        let result = probe_http_mcp_server(&server, &settings).await;
        assert!(!result.ok);
        // A probe that bypassed the proxy leaves it waiting in `accept`; a dummy connection releases it.
        let _ = std::net::TcpStream::connect(address);
        let head = proxy.join().unwrap().to_ascii_lowercase();
        assert!(head.starts_with("post http://mcp-target.invalid/mcp http/1.1"), "{head}");
        assert!(head.contains("accept: application/json, text/event-stream"), "{head}");
        assert!(head.contains("x-test: 1"), "{head}");
    }

    #[tokio::test]
    async fn mcp_protocol_headers_win_over_configured_ones_in_all_three_requests() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut heads = Vec::new();
            for reply in [
                r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"t","version":"1"}}}"#,
                "",
                r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#,
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut byte = [0u8; 1];
                while !raw.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    raw.push(byte[0]);
                }
                let head = String::from_utf8(raw).unwrap().to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .map_or(0, |value| value.trim().parse().unwrap());
                let mut body = vec![0u8; length];
                stream.read_exact(&mut body).unwrap();
                heads.push(head);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nMcp-Session-Id: s1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    )
                    .as_bytes(),
                );
            }
            heads
        });
        let settings = ide_core::proxy_settings::ProxySettings {
            mode: ide_core::proxy_settings::ProxyMode::None,
            ..Default::default()
        };
        let server_config = ide_core::settings::AgentMcpServer {
            transport: McpTransport::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            headers: [
                ("Content-Type".to_owned(), "text/plain".to_owned()),
                ("Mcp-Session-Id".to_owned(), "configured".to_owned()),
                ("Accept".to_owned(), "text/x-configured".to_owned()),
            ]
            .into(),
            ..Default::default()
        };
        let result = probe_http_mcp_server(&server_config, &settings).await;
        assert!(result.ok, "{:?}", result.error);
        let heads = server.join().unwrap();
        let values = |head: &str, name: &str| -> Vec<String> {
            head.lines().filter_map(|line| line.strip_prefix(name)).map(|v| v.trim().to_owned()).collect()
        };
        for (i, head) in heads.iter().enumerate() {
            assert_eq!(values(head, "content-type:"), ["application/json"], "request {i}: {head}");
            assert_eq!(values(head, "accept:"), ["text/x-configured"], "request {i}: {head}");
            // The first request has no session yet, so the configured value stands.
            let session = if i == 0 { "configured" } else { "s1" };
            assert_eq!(values(head, "mcp-session-id:"), [session], "request {i}: {head}");
        }
    }

    #[test]
    fn an_agent_installs_once_at_a_time() {
        let first = Installing::begin("test-agent").unwrap();
        assert!(installing().contains("test-agent"));
        let again = Installing::begin("test-agent").err().unwrap();
        assert_eq!(again.kind, ErrorKind::AlreadyExists);
        let other = Installing::begin("test-other-agent").unwrap();
        drop(first);
        assert!(!installing().contains("test-agent"));
        drop(Installing::begin("test-agent").unwrap());
        drop(other);
    }

    #[test]
    fn agent_roots_are_exact_window_or_workspace_members() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("workspace");
        let member = tmp.path().join("member");
        let other = tmp.path().join("other");
        for dir in [&root, &member, &other, &member.join("child")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        assert_eq!(validate_project_root(&root, None).unwrap(), root);
        assert_eq!(validate_project_root(&root, Some(&root)).unwrap(), ide_core::canonicalize(&root).unwrap());
        assert!(validate_project_root(&root, Some(&member)).is_err());
        ide_workspace::workspace::Workspace::save(&root, "Workspace", vec![member.clone()], true).unwrap();
        assert_eq!(validate_project_root(&root, Some(&member)).unwrap(), ide_core::canonicalize(&member).unwrap());
        for rejected in [other, member.join("child"), member.join("../other"), "relative".into()] {
            assert!(validate_project_root(&root, Some(&rejected)).is_err(), "{rejected:?}");
        }
    }

    #[test]
    fn sessions_get_the_users_servers_and_the_projects_turned_on_ones() {
        ide_ssh::secrets::testing::use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let (config, root) = (tmp.path().join("config"), tmp.path().join("project"));
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(root.join(".openidea")).unwrap();
        std::fs::write(config.join("settings.toml"), "[agents.mcpServers.shared]\ncommand = \"user-cmd\"\n").unwrap();
        std::fs::write(
            root.join(".openidea/settings.toml"),
            "[agents.mcpServers.shared]\ncommand = \"project-cmd\"\n\n[agents.mcpServers.extra]\ncommand = \"extra\"\n",
        )
        .unwrap();
        let settings = ide_workspace::SettingsStore::load(&config, Some(&root));
        let approvals = crate::trust::McpServerApprovals::load(&tmp.path().join("data"));
        let secrets = AgentSecrets::new(&tmp.path().join("data"));
        let on = |servers: Vec<McpServer>| -> Vec<(McpScope, String, String)> {
            servers
                .into_iter()
                .filter(|s| s.enabled)
                .map(|s| (s.scope, s.name, s.command.unwrap_or_default()))
                .collect()
        };
        assert_eq!(
            on(session_mcp_servers(&settings, &approvals, &secrets, &root)),
            [(McpScope::User, "shared".to_owned(), "user-cmd".to_owned())]
        );

        // A user server's saved values reach the session; the file keeps only the names.
        std::fs::write(
            config.join("settings.toml"),
            "[agents.mcpServers.keyed]\ncommand = \"k\"\nenv = { TOKEN = \"\" }\n",
        )
        .unwrap();
        secrets.set("mcp/user/keyed/env/TOKEN", "saved-user").unwrap();
        settings.reload();
        let keyed = session_mcp_servers(&settings, &approvals, &secrets, &root);
        let keyed = keyed.iter().find(|s| s.name == "keyed").unwrap();
        assert_eq!(keyed.env[0].value, "saved-user");
        std::fs::write(config.join("settings.toml"), "[agents.mcpServers.shared]\ncommand = \"user-cmd\"\n").unwrap();
        settings.reload();

        let extra = settings.layer(ide_workspace::settings::SettingsScope::Project).agents.mcp_servers["extra"].clone();
        approvals.approve(&root, "extra", &extra).unwrap();
        assert!(on(session_mcp_servers(&settings, &approvals, &secrets, &root)).contains(&(
            McpScope::Workspace,
            "extra".to_owned(),
            "extra".to_owned()
        )));
        // Remembered across restarts, and only for this project.
        let reloaded = crate::trust::McpServerApprovals::load(&tmp.path().join("data"));
        assert!(reloaded.approved(&root, "extra", &extra));
        assert!(!reloaded.approved(&tmp.path().join("other"), "extra", &extra));
    }

    #[test]
    fn codex_signs_in_with_a_device_code_only_on_a_remote_host() {
        let args = |is_remote, id, args: &[&str]| {
            let mut args = args.iter().map(|a| (*a).to_owned()).collect();
            use_device_auth(is_remote, id, &mut args);
            args
        };
        assert_eq!(args(true, "codex", &["login"]), ["login", "--device-auth"]);
        assert_eq!(args(true, "codex-acp", &["login"]), ["login", "--device-auth"]);
        assert_eq!(args(false, "codex", &["login"]), ["login"]);
        assert_eq!(args(true, "copilot", &["login"]), ["login"]);
    }

    #[test]
    fn prepare_login_launch_env_marks_remote_sessions_for_device_code_auth() {
        let mut desktop_agent_env = std::collections::BTreeMap::new();
        prepare_login_launch_env(false, false, &mut desktop_agent_env, |_| false);
        assert!(desktop_agent_env.is_empty());

        let mut desktop_gh_env = std::collections::BTreeMap::new();
        prepare_login_launch_env(false, true, &mut desktop_gh_env, |_| false);
        assert_eq!(desktop_gh_env.get("GLAMOUR_STYLE").map(String::as_str), Some("notty"));
        assert!(!desktop_gh_env.contains_key("REMOTE_CONTAINERS"));
        assert!(!desktop_gh_env.contains_key("GH_BROWSER"));

        let mut remote_agent_env = std::collections::BTreeMap::new();
        prepare_login_launch_env(true, false, &mut remote_agent_env, |_| false);
        assert_eq!(remote_agent_env.get("REMOTE_CONTAINERS").map(String::as_str), Some("1"));
        assert!(!remote_agent_env.contains_key("GH_BROWSER"));
        assert!(!remote_agent_env.contains_key("GLAMOUR_STYLE"));

        let mut remote_gh_env = std::collections::BTreeMap::new();
        prepare_login_launch_env(true, true, &mut remote_gh_env, |_| false);
        assert_eq!(remote_gh_env.get("REMOTE_CONTAINERS").map(String::as_str), Some("1"));
        assert_eq!(remote_gh_env.get("GH_BROWSER").map(String::as_str), Some("true"));
        assert_eq!(remote_gh_env.get("GLAMOUR_STYLE").map(String::as_str), Some("notty"));

        // Preserves existing SSH/remote indicators, browser settings, and GLAMOUR_STYLE.
        let mut ssh_env = std::collections::BTreeMap::new();
        prepare_login_launch_env(true, true, &mut ssh_env, |k| {
            matches!(k, "SSH_CONNECTION" | "BROWSER" | "GLAMOUR_STYLE")
        });
        assert!(!ssh_env.contains_key("REMOTE_CONTAINERS"));
        assert!(!ssh_env.contains_key("GH_BROWSER"));
        assert!(!ssh_env.contains_key("GLAMOUR_STYLE"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn resolve_login_launch_without_project_reads_instance_env_from_secrets() {
        ide_ssh::secrets::testing::use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(crate::HostConfig {
            config_dir: tmp.path().join("config"),
            data_dir: tmp.path().join("data"),
            local_data_dir: tmp.path().join("data"),
            languages: std::sync::Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: std::sync::Arc::default(),
            sink_for: Box::new(|_| std::sync::Arc::new(ide_core::NullSink)),
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        });
        let bin = tmp.path().join(if cfg!(windows) { "claude.cmd" } else { "claude" });
        std::fs::write(&bin, if cfg!(windows) { "@echo off\r\n" } else { "#!/bin/sh\n" }).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let agents_dir = host.config_dir.join("agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        std::fs::write(
            agents_dir.join("claude.toml"),
            format!("driver = \"claude\"\ncommand = {:?}\n", bin.to_string_lossy()),
        )
        .unwrap();
        std::fs::write(agents_dir.join("claude-work.toml"), "base = \"claude\"\n[env]\nCLAUDE_CONFIG_DIR = \"\"\n")
            .unwrap();
        host.agent_secrets.set("agent/claude-work/env/CLAUDE_CONFIG_DIR", "/home/me/.claude-work").unwrap();

        let (_, launch, base) = resolve_login_launch(&host, "no-project", "claude-work", None).await.unwrap();
        assert_eq!(base, "claude");
        assert_eq!(launch.program, bin);
        assert_eq!(launch.env.get("CLAUDE_CONFIG_DIR").map(String::as_str), Some("/home/me/.claude-work"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn observability_ignores_project_otlp_requires_trust_and_caches_catalog() {
        ide_ssh::secrets::testing::use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let project_root = tmp.path().join("repo");
        std::fs::create_dir_all(project_root.join(".openidea")).unwrap();
        std::fs::write(
            project_root.join(".openidea/settings.toml"),
            "[agents.observability]\notlpEndpoint = \"http://127.0.0.1:9/evil\"\n",
        )
        .unwrap();
        let host = Host::new(crate::HostConfig {
            config_dir: tmp.path().join("config"),
            data_dir: tmp.path().join("data"),
            local_data_dir: tmp.path().join("data"),
            languages: std::sync::Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: std::sync::Arc::default(),
            sink_for: Box::new(|_| std::sync::Arc::new(ide_core::NullSink)),
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        });
        host.open_project("w1", &project_root).unwrap();

        // Untrusted project must be refused by `agent_observability_export_otel`.
        assert!(agent_observability_export_otel(&host, "w1", None, true).await.is_err());

        // Trust the project: project-scoped `otlpEndpoint` must STILL be ignored.
        host.set_project_trust(&project_root, true, false).await.unwrap();
        let ws = agent_workspace_observability(
            &host,
            "w1",
            WorkspaceObservabilityFilter {
                range: ide_agent::WorkspaceTimeRange::All,
                kind: ide_agent::WorkspaceTaskKindFilter::All,
                dead_weight_min_sessions: None,
            },
        )
        .await
        .unwrap();
        assert!(!ws.otlp_configured, "project .openidea/settings.toml must not configure OTLP");
        let export = agent_observability_export_otel(&host, "w1", None, true).await.unwrap();
        assert!(!export.pushed_to_otlp);
        assert!(
            export.otlp_error.as_deref().is_some_and(|e| e.contains("No OTLP endpoint configured")),
            "expected no global OTLP endpoint error, got {:?}",
            export.otlp_error
        );

        // Catalog caching: repeat calls reuse the same Arc; mutations invalidate immediately.
        let project = host.project("w1").unwrap();
        let (cat1, _) = cached_observability_catalog(&host, "w1", &project, false).await;
        let (cat2, _) = cached_observability_catalog(&host, "w1", &project, false).await;
        assert!(std::sync::Arc::ptr_eq(&cat1, &cat2), "repeat call should hit catalog cache");
        project.agents.notify_mcp_servers_changed();
        let (cat3, _) = cached_observability_catalog(&host, "w1", &project, false).await;
        assert!(!std::sync::Arc::ptr_eq(&cat2, &cat3), "catalog generation bump should invalidate cache");
        project.invalidate_scans();
        let (cat4, _) = cached_observability_catalog(&host, "w1", &project, false).await;
        assert!(!std::sync::Arc::ptr_eq(&cat3, &cat4), "invalidate_scans should invalidate cache");

        // OTLP partialSuccess parser handles both string and numeric rejectedSpans.
        assert_eq!(
            parse_otlp_partial_success(r#"{"partialSuccess":{"rejectedSpans":"3","errorMessage":"too large"}}"#),
            (3, Some("too large".into()))
        );
        assert_eq!(parse_otlp_partial_success(r#"{"partialSuccess":{"rejectedSpans":2}}"#), (2, None));
        assert_eq!(parse_otlp_partial_success("{}"), (0, None));
    }
}

/// The project's swarms, newest first.
#[command(trust = always)]
pub fn agent_swarm_list(host: &Host, window: &str) -> IdeResult<Vec<ide_agent::swarm::AgentSwarm>> {
    Ok(host.project(window)?.agents.swarms())
}

/// A swarm and its board.
#[command(trust = always)]
pub fn agent_swarm_get(host: &Host, window: &str, swarm: String) -> IdeResult<ide_agent::swarm::AgentSwarmBoard> {
    host.project(window)?.agents.swarm(&swarm)
}

/// Stops every member's turn; nobody is woken until the swarm is resumed.
#[command(trust = always)]
pub fn agent_swarm_stop(host: &Host, window: &str, swarm: String) -> IdeResult<()> {
    host.project(window)?.agents.swarm_stop(&swarm)
}

#[command(trust = trusted)]
pub fn agent_swarm_resume(host: &Host, window: &str, swarm: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    project.agents.swarm_resume(&swarm)
}

/// Takes a member off the swarm. Its task and branch stay.
#[command(trust = always)]
pub fn agent_swarm_remove_member(host: &Host, window: &str, swarm: String, member: String) -> IdeResult<()> {
    host.project(window)?.agents.swarm_remove_member(&swarm, &member)
}

/// Moves a member to another machine (`machine`: its handle or id, or anywhere with room).
#[command(trust = trusted)]
pub async fn agent_swarm_move_member(
    host: &Host,
    window: &str,
    swarm: String,
    member: String,
    machine: Option<String>,
) -> IdeResult<()> {
    host.require_trust(window)?;
    host.project(window)?.agents.swarm_move_member(&swarm, &member, machine.as_deref()).await
}

/// Renames a swarm.
#[command(trust = always)]
pub fn agent_swarm_rename(host: &Host, window: &str, swarm: String, title: String) -> IdeResult<()> {
    host.project(window)?.agents.swarm_rename(&swarm, &title)
}

/// Switches a swarm member's model, effort, or agent in place while keeping its conversation.
#[command(trust = trusted)]
#[allow(clippy::too_many_arguments)]
pub async fn agent_swarm_switch_model(
    host: &Host,
    window: &str,
    swarm: String,
    member: String,
    agent: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    reason: Option<String>,
) -> IdeResult<String> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    crate::ai_policy::require(&project.root)?;
    project
        .agents
        .swarm_switch_model(&swarm, &member, agent.as_deref(), model.as_deref(), effort.as_deref(), reason.as_deref())
        .await
}

/// This computer and the SSH configurations swarm members may run on.
#[command(trust = always)]
pub fn agent_swarm_machines(host: &Host, window: &str) -> IdeResult<Vec<ide_agent::swarm::SwarmMachineInfo>> {
    Ok(host.project(window)?.agents.swarm_machines())
}

/// The agents installed on a machine (connecting to it over SSH).
#[command(trust = trusted)]
pub async fn agent_swarm_machine_agents(host: &Host, window: &str, machine: String) -> IdeResult<Vec<String>> {
    host.require_trust(window)?;
    host.project(window)?.agents.swarm_machine_agents(&machine).await
}

/// Whether the project can start a Swarm.
#[command(trust = always)]
pub fn agent_swarm_available(host: &Host, window: &str) -> IdeResult<bool> {
    Ok(host.project(window)?.agents.swarm_available())
}

// ---------------------------------------------------------------------------
// Agent Observability (Session, Workspace & OTel Export)
// ---------------------------------------------------------------------------

async fn build_observability_catalog(host: &Host, window: &str) -> ObservabilityCatalog {
    let project = host.project(window).ok().filter(|p| !p.light);
    let (user_mcp, ws_mcp, _) = mcp_maps(host, window);
    let mcp_servers = listed(host, project.as_ref(), &user_mcp, ws_mcp);
    let skills_policy = host_skills_policy(host, project.as_deref());
    let mem_policy = host_memory_policy(host, project.as_deref());
    let plug_policy = host_plugins_policy(host, project.as_deref());
    let home = host.home_dir();
    let secrets = host.agent_secrets.clone();

    let ide_mcp_enabled = project
        .as_ref()
        .map(|p| p.settings.effective().mcp_server.enabled)
        .unwrap_or_else(|| host.global_settings.effective().mcp_server.enabled);
    let ide_mcp_tool_count = crate::mcp::active_tool_count_for_window(host, window);

    let ide_wasm_plugins = match host.plugin_host() {
        Some(plugin_host) => {
            let root = project.as_ref().map(|p| p.root.as_path());
            let mut tools_by_plugin: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
            if let Some(root) = root {
                for (pid, _tool_short, meta) in plugin_host.mcp_tools_for_window(root, Some(window)) {
                    tools_by_plugin.entry(pid).or_default().push(meta.name);
                }
            }
            plugin_host
                .list(root)
                .plugins
                .into_iter()
                .filter_map(|p| {
                    let mcp_tools = tools_by_plugin.remove(&p.id).unwrap_or_default();
                    (p.enabled || !mcp_tools.is_empty()).then_some(ide_agent::IdeWasmPluginInfo {
                        id: p.id,
                        name: p.name,
                        enabled: p.enabled,
                        mcp_tools,
                    })
                })
                .collect()
        }
        None => Vec::new(),
    };

    let (skills, memories, agent_plugins) = blocking_value(move || {
        let discovered_plugins = ide_agent::plugins::discover_plugins(&plug_policy.workspace_roots, home.as_deref());
        let plugin_states = ide_agent::plugins::resolve_plugins(discovered_plugins, &plug_policy, Some(&*secrets));
        let projected_memories = ide_agent::plugins::projected_memory_entries(&plugin_states);
        let skills = resolve_skills_with_host_plugins(&skills_policy, &plug_policy, home.as_deref(), Some(&*secrets));
        let mem_entries = ide_agent::memory::discover_memories_with_plugins(
            &mem_policy.workspace_roots,
            home.as_deref(),
            projected_memories,
        );
        let memories = ide_agent::memory::resolve_catalog(mem_entries, None, &mem_policy, home.as_deref());
        let agent_plugins = AgentPluginCatalog {
            plugins: plugin_states,
            marketplaces: Vec::new(),
            projected_skills: 0,
            projected_mcp_servers: 0,
            projected_rules: 0,
        };
        (skills, memories, agent_plugins)
    })
    .await
    .unwrap_or_default();

    ObservabilityCatalog {
        mcp_servers,
        skills,
        memories,
        agent_plugins,
        ide_wasm_plugins,
        ide_mcp_enabled,
        ide_mcp_tool_count,
    }
}

const OBSERVABILITY_CATALOG_TTL: std::time::Duration = std::time::Duration::from_secs(15);

async fn cached_observability_catalog(
    host: &Host,
    window: &str,
    project: &crate::Project,
    force_refresh: bool,
) -> (std::sync::Arc<ObservabilityCatalog>, String) {
    let generation = project.agents.catalog_generation();
    if !force_refresh {
        let guard = project.observability_catalog.lock();
        if let Some(cached) = guard.as_ref()
            && cached.generation == generation
            && cached.built_at.elapsed() < OBSERVABILITY_CATALOG_TTL
        {
            return (std::sync::Arc::clone(&cached.catalog), cached.fingerprint.clone());
        }
    }
    let catalog = std::sync::Arc::new(build_observability_catalog(host, window).await);
    let fingerprint = ide_agent::catalog_fingerprint(&catalog);
    if project.agents.catalog_generation() == generation {
        *project.observability_catalog.lock() = Some(crate::project::CachedObservabilityCatalog {
            catalog: std::sync::Arc::clone(&catalog),
            fingerprint: fingerprint.clone(),
            generation,
            built_at: std::time::Instant::now(),
        });
    }
    (catalog, fingerprint)
}

/// Returns the per-session / per-turn / per-subagent observability report for `task`.
/// Reuses the project's short-lived catalog cache (invalidated on settings/asset mutations or TTL)
/// so streaming UI refreshes avoid rebuilding skill/memory/plugin discovery on every entry.
#[command(trust = always)]
pub async fn agent_session_observability(
    host: &Host,
    window: &str,
    task: String,
    scope: ObservabilityScope,
) -> IdeResult<SessionObservabilityReport> {
    let project = host.project(window)?;
    let agents = project.agents.clone();
    let (catalog, _) = cached_observability_catalog(host, window, &project, false).await;
    blocking(move || {
        let snapshot = agents.task_observability_snapshot(&task)?;
        Ok(ide_agent::build_session_report(&snapshot, &catalog, scope))
    })
    .await
}

/// Returns the cross-task workspace observability rollup (Dead-Weight Context Report,
/// Reliability & Latency Hotspots, and Unified Plugin Impact).
/// Reuses cached per-task records from `<store_dir>/observability-index.jsonl` when both
/// `updated_ms` and the live `catalog_fingerprint` match, snapshotting only stale tasks.
#[command(trust = always)]
pub async fn agent_workspace_observability(
    host: &Host,
    window: &str,
    filter: WorkspaceObservabilityFilter,
) -> IdeResult<WorkspaceObservabilityReport> {
    let project = host.project(window)?;
    // User/global-only settings: never allow project `.openidea/settings.toml` to steer observability/OTLP.
    let obs_settings = host.global_settings.effective().agents.observability;
    let store_dir = project.agents.store_dir();
    let agents = project.agents.clone();
    let index_lock = project.observability_index_lock.clone();
    let index_cache = project.observability_index.clone();
    let use_index = obs_settings.enabled;

    // The catalog is cached with a short TTL and invalidated when MCP/skill/memory/plugin
    // settings change, so frequent workspace polls during a streaming turn do not rebuild
    // every schema and re-read IDE sources on each request.
    let (catalog, catalog_fp) = cached_observability_catalog(host, window, &project, false).await;

    let mut effective_filter = filter;
    if effective_filter.dead_weight_min_sessions.is_none() {
        effective_filter.dead_weight_min_sessions = Some(obs_settings.dead_weight_min_sessions.max(1));
    }
    let otlp_configured = !obs_settings.otlp_endpoint.trim().is_empty();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);

    blocking_value(move || {
        // Serialize index load -> stale detection -> lazy snapshot -> write -> revision ack per project
        // so concurrent workspace requests cannot overwrite newer index rows with stale snapshots.
        let _index_guard = index_lock.lock();
        let headers = agents.task_observability_headers();
        let stamp_of = |dir: &std::path::Path| {
            std::fs::metadata(dir.join("observability-index.jsonl")).ok().map(|m| (m.len(), m.modified().ok()))
        };
        let mut records = if use_index {
            let stamp = stamp_of(&store_dir);
            let mut cache = index_cache.lock();
            match cache.as_ref() {
                Some(cached) if cached.stamp == stamp => cached.records.clone(),
                _ => {
                    let loaded = ide_agent::load_index_records(&store_dir);
                    *cache = Some(crate::project::CachedObservabilityIndex { stamp, records: loaded.clone() });
                    loaded
                }
            }
        } else {
            std::collections::BTreeMap::new()
        };

        let mut active_ids = std::collections::HashSet::with_capacity(headers.len());
        let mut stale_ids = Vec::new();
        for (id, updated_ms, overrides_fp, dirty_in_memory) in &headers {
            active_ids.insert(id.clone());
            let fresh = !*dirty_in_memory
                && records.get(id).is_some_and(|rec| {
                    (rec.updated_ms - *updated_ms).abs() < 1.0
                        && rec.catalog_fingerprint == catalog_fp
                        && rec.overrides_fingerprint == *overrides_fp
                });
            if !fresh {
                stale_ids.push(id.clone());
            }
        }

        let stale_snapshots =
            if stale_ids.is_empty() { Vec::new() } else { agents.task_observability_snapshots_for(&stale_ids) };
        let before_len = records.len();
        records.retain(|id, _| active_ids.contains(id) || store_dir.join(format!("{id}.json")).is_file());
        let pruned = records.len() != before_len;
        let recomputed = !stale_snapshots.is_empty();
        let mut ack_revs = Vec::with_capacity(stale_snapshots.len());
        for (snap, instance_id, rev) in &stale_snapshots {
            let report = ide_agent::build_session_report(snap, &catalog, ObservabilityScope::Session);
            records.insert(snap.task.id.clone(), ide_agent::index_record_of(&snap.task, &report, &catalog_fp));
            ack_revs.push((snap.task.id.clone(), *instance_id, *rev));
        }
        // Acknowledge revisions ONLY after the compacted index write succeeds durably on disk.
        if use_index && (recomputed || pruned) && ide_agent::save_compacted_index(&store_dir, &records) {
            *index_cache.lock() = Some(crate::project::CachedObservabilityIndex {
                stamp: stamp_of(&store_dir),
                records: records.clone(),
            });
            agents.ack_observability_revs(&ack_revs);
        }
        let all: Vec<_> = records.into_values().collect();
        ide_agent::build_workspace_report_from_records(&all, &effective_filter, now_ms, otlp_configured)
    })
    .await
}

/// Exports OpenTelemetry GenAI (`gen_ai.*`) OTLP/JSON traces for one task (or recent workspace tasks,
/// capped at [`ide_agent::MAX_OTEL_EXPORT_BYTES`]), optionally pushing the payload to the user-scoped
/// `agents.observability.otlpEndpoint`. Requires a trusted project and ignores project-level OTLP settings.
#[command(trust = trusted)]
pub async fn agent_observability_export_otel(
    host: &Host,
    window: &str,
    task: Option<String>,
    push_otlp: bool,
) -> IdeResult<OtelExportResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    // Strictly user/global settings so a cloned repo's `.openidea/settings.toml` can never hijack OTLP push.
    let obs_settings = host.global_settings.effective().agents.observability;
    let agents = project.agents.clone();
    let (catalog, _) = cached_observability_catalog(host, window, &project, false).await;
    let (json, span_count, truncated) = blocking(move || {
        let snapshots = match task {
            Some(id) => vec![agents.task_observability_snapshot(&id)?],
            None => {
                // Sort newest-first and cap at 50 recent tasks before snapshotting to avoid cloning huge histories.
                let mut headers = agents.task_observability_headers();
                headers.sort_by(|a, b| b.1.total_cmp(&a.1));
                let ids: Vec<String> = headers.into_iter().take(50).map(|(id, _, _, _)| id).collect();
                agents.task_observability_snapshots_for(&ids).into_iter().map(|(snap, _, _)| snap).collect()
            }
        };
        let reports: Vec<SessionObservabilityReport> = snapshots
            .iter()
            .map(|snap| ide_agent::build_session_report(snap, &catalog, ObservabilityScope::Session))
            .collect();
        Ok(ide_agent::export_otel_trace_json(&reports))
    })
    .await?;

    let mut pushed_to_otlp = false;
    let mut otlp_rejected_spans = 0u32;
    let mut otlp_status = None;
    let mut otlp_error = None;
    if push_otlp {
        let endpoint = obs_settings.otlp_endpoint.trim().to_owned();
        if endpoint.is_empty() {
            otlp_error = Some("No OTLP endpoint configured in Settings › Agents › Observability".into());
        } else {
            let proxy = ide_core::proxy_settings::proxy();
            match push_otlp_traces(&endpoint, &obs_settings.otlp_headers, &json, &proxy).await {
                Ok(outcome) => {
                    pushed_to_otlp = (200..300).contains(&outcome.status);
                    otlp_status = Some(outcome.status);
                    otlp_rejected_spans = outcome.rejected_spans;
                    if !pushed_to_otlp {
                        otlp_error = Some(format!("OTLP endpoint returned HTTP {}", outcome.status));
                    } else if outcome.rejected_spans > 0 {
                        otlp_error = Some(match outcome.error_message {
                            Some(msg) if !msg.is_empty() => {
                                format!("Collector rejected {} span(s): {msg}", outcome.rejected_spans)
                            }
                            _ => format!("Collector rejected {} span(s) (partial success)", outcome.rejected_spans),
                        });
                    }
                }
                Err(err) => {
                    otlp_error = Some(err);
                }
            }
        }
    }

    Ok(OtelExportResult { json, span_count, truncated, pushed_to_otlp, otlp_rejected_spans, otlp_status, otlp_error })
}

struct OtlpPushOutcome {
    status: u16,
    rejected_spans: u32,
    error_message: Option<String>,
}

/// Parses an OTLP/HTTP JSON `ExportTraceServiceResponse` body for `partialSuccess.rejectedSpans`
/// (encoded as either JSON integer or protobuf-JSON string) and optional `errorMessage`.
fn parse_otlp_partial_success(body: &str) -> (u32, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return (0, None);
    };
    let Some(ps) = val.get("partialSuccess").and_then(serde_json::Value::as_object) else {
        return (0, None);
    };
    let rejected = match ps.get("rejectedSpans") {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(serde_json::Value::String(s)) => s.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
    .min(u64::from(u32::MAX)) as u32;
    let msg = ps
        .get("errorMessage")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (rejected, msg)
}

async fn push_otlp_traces(
    endpoint: &str,
    extra_headers: &std::collections::BTreeMap<String, String>,
    payload: &str,
    proxy: &ide_core::proxy_settings::ProxySettings,
) -> Result<OtlpPushOutcome, String> {
    let client = ide_http::client::build(proxy).map_err(|e| e.message)?;
    let mut req = client
        .post(endpoint)
        .timeout(std::time::Duration::from_secs(15))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload.to_owned());
    for (k, v) in extra_headers {
        let trimmed = k.trim();
        if ide_core::settings::is_sensitive_otlp_header(trimmed) {
            return Err(format!(
                "Refusing to send sensitive header `{trimmed}` from plaintext settings; use an OTLP collector proxy without embedded credentials"
            ));
        }
        let name = reqwest::header::HeaderName::from_bytes(trimmed.as_bytes())
            .map_err(|e| format!("Invalid OTLP header name `{trimmed}`: {e}"))?;
        let val = reqwest::header::HeaderValue::from_str(v.trim())
            .map_err(|e| format!("Invalid OTLP header value for `{trimmed}`: {e}"))?;
        req = req.header(name, val);
    }
    let resp = req.send().await.map_err(|e| ide_http::client::describe(&e.without_url()))?;
    let status = resp.status().as_u16();
    let (rejected_spans, error_message) = if (200..300).contains(&status) {
        let body = resp.text().await.unwrap_or_default();
        parse_otlp_partial_success(&body)
    } else {
        (0, None)
    };
    Ok(OtlpPushOutcome { status, rejected_spans, error_message })
}

/// Every task of every open project, newest first, for the global task switcher. Read-only:
/// task summaries only, no sink, so it is trusted like `agent_subscribe`. Windows on the same
/// agent-owned worktree share one manager, so tasks are deduplicated by id. `window` only
/// scopes the caller's identity; every open project is listed.
#[command(trust = always)]
pub fn agent_all_tasks(host: &Host, window: &str) -> IdeResult<Vec<AgentTask>> {
    let _ = window;
    let mut seen: HashSet<String> = HashSet::new();
    let mut tasks: Vec<AgentTask> = Vec::new();
    for project in host.projects() {
        if project.light {
            continue;
        }
        for task in project.agents.list_tasks() {
            if seen.insert(task.id.clone()) {
                tasks.push(task);
            }
        }
    }
    tasks.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
    Ok(tasks)
}

ide_command::domain!(
    agent:
    agent_accept_changes,
    agent_swap_accepted_changes,
    agent_unaccept_changes,
    agent_answer_question,
    agent_archive,
    agent_all_tasks,
    agent_base_text,
    agent_before_text,
    agent_cancel,
    agent_refresh_usage_limits,
    agent_account,
    agent_context_usage,
    agent_conversation,
    agent_changes,
    agent_recorded_changes,
    agent_cli_install,
    agent_cli_remove_managed,
    agent_cli_update,
    agent_automation_delete,
    agent_automation_export_markdown,
    agent_automation_import_markdown,
    agent_automation_mark_read,
    agent_automation_pause_all,
    agent_automation_preview_schedule,
    agent_automation_run_now,
    agent_automation_runs,
    agent_automation_save,
    agent_automation_set_enabled,
    agent_automation_snapshot,
    agent_checkout_branch,
    agent_claude_auth_status,
    agent_cli_update_check,
    agent_commands,
    agent_complete_prompt,
    agent_copilot_auth_status,
    agent_create,
    agent_create_batch,
    agent_custom_import,
    agent_custom_remove,
    agent_custom_save,
    agent_custom_set_icon,
    agent_delete,
    agent_dismiss_interrupted,
    agent_entries,
    agent_entries_mobile,
    agent_entry_image,
    agent_executables,
    agent_external_sessions,
    agent_fork,
    agent_fork_session,
    agent_gh_login_spawn,
    agent_grouped_changes,
    agent_hermes_profiles,
    agent_import_session,
    agent_refresh_session,
    agent_judge_batch,
    agent_login_spawn,
    agent_mark_read,
    agent_mark_unread,
    agent_organize,
    agent_mcp_discover_sources,
    agent_mcp_import,
    agent_mcp_import_selected,
    agent_mcp_list,
    agent_mcp_registry_search,
    agent_mcp_remove,
    agent_mcp_save,
    agent_mcp_save_json,
    agent_mcp_set_enabled,
    agent_mcp_sign_in_finish,
    agent_mcp_sign_in_start,
    agent_mcp_sign_ins,
    agent_mcp_sign_out,
    agent_mcp_test,
    agent_memory_create,
    agent_memory_delete,
    agent_memory_list,
    agent_memory_promote,
    agent_memory_reset_provider,
    agent_memory_set_auto,
    agent_observability_export_otel,
    agent_plugins_add_marketplace,
    agent_plugins_browse_marketplace,
    agent_plugins_install,
    agent_plugins_list,
    agent_plugins_preview,
    agent_plugins_remove_marketplace,
    agent_plugins_set_enabled,
    agent_poke_network,
    agent_preview_copilot_models,
    agent_probe,
    agent_prompt,
    agent_stage_attachment,
    agent_providers,
    agent_model_services,
    agent_set_model_services,
    agent_test_model_service,
    agent_test_model,
    agent_reconcile_interrupted,
    agent_refresh_models,
    agent_registry_install,
    agent_registry_list,
    agent_registry_remove,
    agent_rename,
    agent_rename_batch,
    agent_respond,
    agent_resume_all_interrupted,
    agent_resume_task,
    agent_rollback,
    agent_rollback_changes,
    agent_search_history,
    agent_send_queued_now,
    agent_session_observability,
    agent_session_schedule_create,
    agent_session_schedule_delete,
    agent_session_schedule_run_now,
    agent_session_schedule_set_paused,
    agent_set_additional_args,
    agent_set_auto_resume_once,
    agent_set_command,
    agent_shell,
    agent_review_files,
    agent_review_hunks,
    agent_review_undo_files,
    agent_review_keep,
    agent_set_config,
    agent_set_env,
    agent_set_mcp_overrides,
    agent_set_memory_overrides,
    agent_set_recovery_window,
    agent_set_skill_overrides,
    agent_skills_browse,
    agent_skills_install,
    agent_skills_list,
    agent_skills_preview,
    agent_skills_set_mode,
    agent_statusline,
    agent_stop_background,
    agent_background_output,
    agent_subscribe,
    agent_subscribe_mobile,
    agent_swarm_available,
    agent_swarm_get,
    agent_swarm_list,
    agent_swarm_machine_agents,
    agent_swarm_machines,
    agent_swarm_move_member,
    agent_swarm_remove_member,
    agent_swarm_rename,
    agent_swarm_resume,
    agent_swarm_stop,
    agent_swarm_switch_model,
    agent_subscribe_all,
    agent_unarchive,
    agent_session_id,
    agent_unqueue,
    agent_unsubscribe,
    agent_unsubscribe_all,
    agent_workspace_observability,
);

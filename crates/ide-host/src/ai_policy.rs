//! Host-side AI policy: global `ai.enabled` plus each project's `.noai` marker.
//!
//! Start points (agent tasks, automations, the built-in MCP server and inline completion)
//! ask this module; changing the policy stops what is already running and emits
//! `SettingsChanged { key: "ai" }` so windows reload their settings and probes.

use crate::Host;
use ide_agent::AgentShutdownReason;
use ide_core::IdeResult;
use std::path::Path;
use std::sync::Arc;

/// The global AI switch (default on).
pub fn global_enabled(host: &Host) -> bool {
    host.global_settings.read_effective(|s| s.ai.enabled)
}

/// Whether AI features run for the project at `root`.
pub fn enabled_for_root(host: &Host, root: &Path) -> bool {
    ide_core::ai_policy::ai_enabled(global_enabled(host), root)
}

/// Why AI features are off for `root` (`None` for chat-only work), or `None` when they are on.
pub fn disabled_reason(host: &Host, root: Option<&Path>) -> Option<String> {
    ide_core::ai_policy::disabled_reason(global_enabled(host), root)
}

/// Refuses starting AI work when the policy turns it off.
pub fn require(host: &Host, root: Option<&Path>) -> IdeResult<()> {
    match disabled_reason(host, root) {
        Some(reason) => Err(ide_core::IdeError::invalid(reason)),
        None => Ok(()),
    }
}

/// Whether an automation workspace's project allows AI features (`ChatOnly` follows the global switch).
pub fn workspace_enabled(host: &Host, workspace: &ide_agent::AutomationWorkspace) -> bool {
    match workspace {
        ide_agent::AutomationWorkspace::Project { root, .. } => enabled_for_root(host, &root.0),
        ide_agent::AutomationWorkspace::ChatOnly => global_enabled(host),
    }
}

/// Refuses starting an automation whose project (or the global switch) turns AI off.
pub fn require_workspace(host: &Host, workspace: &ide_agent::AutomationWorkspace) -> IdeResult<()> {
    match workspace {
        ide_agent::AutomationWorkspace::Project { root, .. } => require(host, Some(&root.0)),
        ide_agent::AutomationWorkspace::ChatOnly => require(host, None),
    }
}

/// The global switch changed: stop running work when it turns off, restart the MCP server
/// when it turns on, and tell every open project's windows.
pub fn apply_global_change(host: &Arc<Host>) {
    let enabled = global_enabled(host);
    let projects = host.projects();
    if !enabled {
        for project in &projects {
            project.agents.shutdown_with(AgentShutdownReason::Quit);
        }
        host.automations.stop_for_ai_policy(None);
    }
    // Stopping the server on off, starting it again on on (when `mcpServer.enabled`).
    host.mcp.apply(host);

    for project in projects {
        project.sink.emit(ide_core::IdeEvent::SettingsChanged { key: "ai".into() });
    }
}

/// A project's `.noai` marker appeared, disappeared or was written. Stops that project's
/// running agents and automations when it disables AI, unloads its background MCP project,
/// and tells its windows.
pub fn project_noai_changed(host: &Arc<Host>, root: &Path) {
    let projects: Vec<_> = host.projects().into_iter().filter(|p| p.root == root).collect();
    let disabled = !enabled_for_root(host, root);
    if disabled {
        for project in &projects {
            project.agents.shutdown_with(AgentShutdownReason::Quit);
        }
        host.automations.stop_for_ai_policy(Some(root));
    }
    let h = host.clone();
    host.runtime.spawn_blocking(move || h.apply_background_policy());
    for project in projects {
        project.sink.emit(ide_core::IdeEvent::SettingsChanged { key: "ai".into() });
    }
}

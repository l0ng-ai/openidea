//! Host-side AI policy: each project's `.noai` marker.
//!
//! Start points (agent tasks, automations, the built-in MCP server and inline completion)
//! ask this module; a marker appearing or disappearing stops what is already running for
//! that project and emits `SettingsChanged { key: NOAI_CHANGED }` so its windows re-probe.

use crate::Host;
use ide_agent::AgentShutdownReason;
use ide_core::IdeResult;
use std::path::Path;
use std::sync::Arc;

/// Key of the `SettingsChanged` event emitted when a project's `.noai` marker changes.
pub const NOAI_CHANGED: &str = "ai.noai";

/// Whether AI features run for the project at `root`.
pub fn enabled_for_root(root: &Path) -> bool {
    !ide_core::ai_policy::project_noai(root)
}

/// Why AI features are off for the project at `root`, or `None` when they are on.
pub fn disabled_reason(root: &Path) -> Option<String> {
    ide_core::ai_policy::disabled_reason(root)
}

/// Refuses starting AI work in a project whose `.noai` marker turns it off.
pub fn require(root: &Path) -> IdeResult<()> {
    match disabled_reason(root) {
        Some(reason) => Err(ide_core::IdeError::invalid(reason)),
        None => Ok(()),
    }
}

/// Why an automation's workspace turns AI off (`None` for chat-only work, which has no project).
pub fn workspace_disabled_reason(workspace: &ide_agent::AutomationWorkspace) -> Option<String> {
    match workspace {
        ide_agent::AutomationWorkspace::Project { root, .. } => disabled_reason(&root.0),
        ide_agent::AutomationWorkspace::ChatOnly => None,
    }
}

/// Refuses starting an automation whose project turns AI off.
pub fn require_workspace(workspace: &ide_agent::AutomationWorkspace) -> IdeResult<()> {
    match workspace_disabled_reason(workspace) {
        Some(reason) => Err(ide_core::IdeError::invalid(reason)),
        None => Ok(()),
    }
}

/// A project's `.noai` marker appeared, disappeared or was written. Stops that project's
/// running agents and automations when it disables AI, unloads its background MCP project,
/// and tells its windows.
pub fn project_noai_changed(host: &Arc<Host>, root: &Path) {
    let projects: Vec<_> = host.projects().into_iter().filter(|p| p.root == root).collect();
    if !enabled_for_root(root) {
        for project in &projects {
            project.agents.shutdown_with(AgentShutdownReason::Quit);
        }
        host.automations.stop_project(root);
    }
    let h = host.clone();
    host.runtime.spawn_blocking(move || h.apply_background_policy());
    for project in projects {
        project.sink.emit(ide_core::IdeEvent::SettingsChanged { key: NOAI_CHANGED.into() });
    }
}

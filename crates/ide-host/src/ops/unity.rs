//! The running Unity Editor. It is reached from the project host, where Unity runs too.
use crate::Host;
use ide_command::command;
use ide_core::event::UnityEditorState;
use ide_core::{IdeError, IdeResult};
use ide_workspace::unity::editor::UnityCommand;

/// The Unity Editor that has the project open, followed from the first call until the project
/// closes. Changes arrive as `IdeEvent::UnityEditor`.
#[command(trust = trusted)]
pub fn unity_editor_state(host: &Host, window: &str) -> IdeResult<UnityEditorState> {
    Ok(host.project(window)?.unity_editor.follow())
}

/// Sends `command` once the Editor confirmed that it has this project open.
#[command(trust = trusted)]
pub async fn unity_editor_command(host: &Host, window: &str, command: UnityCommand) -> IdeResult<()> {
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || project.unity_editor.send(command))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

ide_command::domain!(unity: unity_editor_state, unity_editor_command);

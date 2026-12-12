//! The running Unity Editor. It is reached from the project host, where Unity runs too.
use crate::Host;
use ide_command::command;
use ide_core::IdeResult;
use ide_core::event::UnityEditorState;
use ide_workspace::unity::editor::UnityCommand;

/// Follows the Unity Editor while the project is open and trusted. Changes arrive as `IdeEvent::UnityEditor`.
#[command(trust = trusted)]
pub async fn unity_editor_state(host: &Host, window: &str) -> IdeResult<UnityEditorState> {
    let project = host.project(window)?;
    super::blocking_value(move || project.unity_editor.follow()).await
}

/// Sends `command` once the Editor confirmed that it has this project open.
#[command(trust = trusted)]
pub async fn unity_editor_command(host: &Host, window: &str, command: UnityCommand) -> IdeResult<()> {
    let project = host.project(window)?;
    super::blocking(move || project.unity_editor.send(command)).await
}

ide_command::domain!(unity: unity_editor_state, unity_editor_command);

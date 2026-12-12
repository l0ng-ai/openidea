//! The running Unity Editor. It is reached from the project host, where Unity runs too.
use crate::Host;
use ide_command::command;
use ide_core::error::ErrorKind;
use ide_core::event::UnityEditorState;
use ide_core::{FileEdit, IdeError, IdeResult, WorkspaceEdit};
use ide_workspace::unity::{editor::UnityCommand, package};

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

/// Adds the OpenIDEA package to the Unity project's manifest, or raises its version. Unity installs
/// it when it next has the focus. Nothing changes when the manifest already has it.
#[command(trust = trusted)]
pub async fn unity_add_package(host: &Host, window: &str) -> IdeResult<()> {
    let project = host.project(window)?;
    super::blocking(move || {
        let path = project.root.join(package::MANIFEST);
        let text = project.text_of(&path).map_err(|error| match error.kind {
            ErrorKind::NotFound => IdeError::not_found("The project has no Packages/manifest.json"),
            _ => error,
        })?;
        let Some((_, edit)) = package::edit(&text)? else { return Ok(()) };
        let file = FileEdit::Edit { path: path.into(), edits: vec![edit], version: None };
        project.documents.apply_workspace_edit(&WorkspaceEdit { files: vec![file], ..Default::default() })
    })
    .await
}

ide_command::domain!(unity: unity_editor_state, unity_editor_command, unity_add_package);

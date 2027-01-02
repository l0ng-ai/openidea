//! The running Unity Editor. It is reached from the project host, where Unity runs too.
use crate::Host;
use ide_command::command;
use ide_core::event::{
    UnityEditorState, UnityPipelineState, UnityRecompileResult, UnityScreenshot, UnityScreenshotView, UnityTestMode,
    UnityTestRun,
};
use ide_core::{FileEdit, IdeError, IdeResult, RequestId, WorkspaceEdit};
use ide_workspace::unity::{
    self,
    editor::UnityCommand,
    model::{self, UnityProjectModel},
    package::{self, UnityPackage},
};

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

/// Follows the running Unity Editor's `com.unity.pipeline` service while the project is open and
/// trusted. Changes arrive as `IdeEvent::UnityPipeline`.
#[command(trust = trusted)]
pub async fn unity_pipeline_state(host: &Host, window: &str) -> IdeResult<UnityPipelineState> {
    let project = host.project(window)?;
    super::blocking_value(move || project.unity_pipeline.follow()).await
}

/// Triggers a script recompile through `com.unity.pipeline`, waits through any domain reload,
/// publishes compiler errors to Problems and returns the outcome.
#[command(trust = trusted)]
pub async fn unity_recompile_scripts(host: &Host, window: &str, request: RequestId) -> IdeResult<UnityRecompileResult> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = super::blocking(move || project.unity_pipeline.recompile_scripts(&cancel)).await;
    host.end_request(request);
    result
}

/// Runs Unity EditMode or PlayMode tests, optionally filtered by test name, follows their progress
/// through Editor reloads, publishes failed tests to Problems and returns the completed run.
#[command(trust = trusted)]
pub async fn unity_run_tests(
    host: &Host,
    window: &str,
    mode: UnityTestMode,
    filter: Option<String>,
    request: RequestId,
) -> IdeResult<UnityTestRun> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = super::blocking(move || project.unity_pipeline.run_tests_with_cancel(mode, filter, &cancel)).await;
    host.end_request(request);
    result
}

/// Captures the running Unity Editor's Game or Scene view as a PNG in IDE-managed temporary
/// storage outside the project. Cancellable with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn unity_capture_screenshot(
    host: &Host,
    window: &str,
    view: UnityScreenshotView,
    request: RequestId,
) -> IdeResult<UnityScreenshot> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = super::blocking(move || project.unity_pipeline.capture_screenshot_with_cancel(view, &cancel)).await;
    host.end_request(request);
    result
}

/// Adds the OpenIDEA package to the Unity project's manifest, or raises its version. Unity installs
/// it when it next has the focus. Returns the status before the edit, or `installed` for a no-op.
#[command(trust = trusted)]
pub async fn unity_add_package(host: &Host, window: &str) -> IdeResult<UnityPackage> {
    let project = host.project(window)?;
    super::blocking(move || {
        project.require_trust()?;
        if !unity::is_project(&project.root) {
            return Err(IdeError::invalid("This is not a Unity project"));
        }
        let path = package::manifest_path(&project.root)?;
        let file = FileEdit::Edit { path: path.clone().into(), edits: Vec::new(), version: None };
        let mut change = WorkspaceEdit { files: vec![file], ..Default::default() };
        // Unity can rewrite the file while we compute the insertion point.
        project.documents.prepare_workspace_edit(&mut change)?;
        // Workspace edits leave dirty buffers unsaved, but Unity reads the manifest on disk.
        if let Some(doc) = project.documents.by_path(&path)
            && project.documents.is_dirty(doc)?
        {
            return Err(IdeError::invalid("Save Packages/manifest.json first, then try again."));
        }
        let Some((status, edit)) = package::edit(&project.text_of(&path)?)? else {
            return Ok(UnityPackage::Installed);
        };
        if package::is_embedded(&project.root) {
            return Ok(UnityPackage::Installed);
        }
        change.files[0] = FileEdit::Edit { path: path.into(), edits: vec![edit], version: None };
        project.documents.apply_workspace_edit(&change)?;
        Ok(status)
    })
    .await
}

/// The read-only Unity project model: editor version, installed packages, assembly definitions
/// and `.asmref` files with resolved GUID references, and diagnostics about the assembly graph.
#[command(trust = always)]
pub async fn unity_project_model(host: &Host, window: &str, request: RequestId) -> IdeResult<UnityProjectModel> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = super::blocking(move || model::load(&project.root, &project.exclude_globs(), &cancel)).await;
    host.end_request(request);
    result
}

ide_command::domain!(
    unity: unity_editor_state,
    unity_editor_command,
    unity_add_package,
    unity_project_model,
    unity_pipeline_state,
    unity_recompile_scripts,
    unity_capture_screenshot,
    unity_run_tests
);

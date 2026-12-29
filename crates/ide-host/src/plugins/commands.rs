//! Plugin window commands shared by local IPC and remote RPC.

use super::devices::{Device, DeviceProvider};
use super::{
    ClipboardAnswer, CommandAnswer, CommitAnswer, DecorationSet, EventKind, PluginContextKey, PluginEditor, PluginHost,
    PluginInfo, PluginProgram, PluginStatusItem, PluginViewBadge, WorkbenchEvent,
};
use crate::Host;
use crate::ops::blocking;
use ide_command::command;
use ide_core::{DocId, IdeError, IdeResult, Range, RequestId};
use ide_plugin::{GitActionContext, Invocation, ProviderDocument, SyntaxDecorationBatch, SyntaxNodeSnapshot};
use ide_workspace::settings::SettingsScope;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

/// Device providers (simulators, emulators…) of enabled plugins whose programs are granted.
#[command(trust = trusted)]
pub async fn plugin_device_providers(plugins: &Arc<PluginHost>) -> IdeResult<Vec<DeviceProvider>> {
    let plugins = plugins.clone();
    blocking(move || {
        plugins.wait_initial_load(std::time::Duration::from_secs(5));
        Ok(plugins.device_providers())
    })
    .await
}

/// The devices a provider lists now, its command running in this window's project.
#[command(trust = trusted)]
pub async fn plugin_devices(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    provider_id: String,
) -> IdeResult<Vec<Device>> {
    let plugins = plugins.clone();
    let root = host.project(window).ok().map(|p| p.root.clone());
    blocking(move || plugins.list_devices(&plugin_id, &provider_id, root.as_deref())).await
}

/// Gets a device ready (boots an emulator…) and returns the id to run with.
#[command(trust = trusted)]
pub async fn plugin_device_prepare(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    provider_id: String,
    device_id: String,
) -> IdeResult<String> {
    let plugins = plugins.clone();
    let root = host.project(window).ok().map(|p| p.root.clone());
    blocking(move || plugins.prepare_device(&plugin_id, &provider_id, &device_id, root.as_deref())).await
}

/// Runs a plugin command in the context of this window's project and focused editor.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_run_command(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    command_id: String,
    arg: Option<String>,
    editor: Option<PluginEditor>,
    paths: Option<Vec<PathBuf>>,
    settings_scope: Option<SettingsScope>,
    command_chain: Option<Vec<String>>,
    request: Option<RequestId>,
) -> IdeResult<Option<String>> {
    let plugins = plugins.clone();
    let invocation = Invocation {
        command_chain: command_chain.unwrap_or_default(),
        client: Some(window.to_owned()),
        workspace_root: host.project(window).ok().map(|p| p.root.clone()),
        editor: editor.map(PluginEditor::context),
        selected_paths: paths.unwrap_or_default(),
        global_settings: matches!(settings_scope, Some(SettingsScope::Global)),
        git_action: None,
        confirmed_tool_call: false,
        input_ordering_navigation: None,
    };
    let cancel = request.map(|id| host.begin_project_read_request(window, id));
    let result = host
        .blocking(move || {
            plugins.run_command_with_cancel(&plugin_id, &command_id, arg.as_deref(), invocation, cancel.as_ref())
        })
        .await;
    if let Some(request) = request {
        host.end_request(request);
    }
    result
}

/// Runs a declared Git menu command with the menu's repository, branch, or commit snapshot.
#[command(trust = trusted)]
pub async fn plugin_run_git_command(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    command_id: String,
    context: GitActionContext,
    editor: Option<PluginEditor>,
) -> IdeResult<Option<String>> {
    let project = host.project(window)?;
    let plugins = plugins.clone();
    let invocation = Invocation {
        client: Some(window.to_owned()),
        workspace_root: Some(project.root.clone()),
        editor: editor.map(PluginEditor::context),
        ..Default::default()
    };
    host.blocking(move || {
        if !project.git_enabled() {
            return Err(IdeError::not_found("Git integration is disabled"));
        }
        plugins.run_git_command(&plugin_id, &command_id, invocation, context, &project.repos())
    })
    .await
}

/// Rearranges native children for one plugin-owned Project pane.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_project_view_modify(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    view_id: String,
    parent: ide_plugin::ProjectViewNativeNode,
    children: Vec<ide_plugin::ProjectViewNativeNode>,
    settings: String,
    request: Option<RequestId>,
) -> IdeResult<Option<Vec<ide_plugin::ProjectViewProjectionNode>>> {
    let root = host.project(window)?.root.clone();
    let invocation = Invocation { workspace_root: Some(root), client: Some(window.to_owned()), ..Default::default() };
    let input = Arc::new(super::project_view::ModifyProjectView { view: view_id, parent, children, settings });
    let plugins = plugins.clone();
    let cancel = request.map(|id| host.begin_project_read_request(window, id)).unwrap_or_default();
    let work_cancel = cancel.clone();
    let result = tokio::select! {
        _ = cancel.cancelled() => Err(IdeError::cancelled()),
        result = tokio::time::timeout(super::project_view::CALL_BUDGET, host.blocking(move || {
            plugins.modify_project_view(&plugin_id, invocation, input, &work_cancel)
        })) => match result {
            Ok(result) => result,
            Err(_) => Err(IdeError::new(ide_core::error::ErrorKind::TimedOut, "project view provider timed out")),
        },
    };
    cancel.cancel();
    if let Some(request) = request {
        host.end_request(request);
    }
    result
}

/// Run Anything entries of the plugin declaring `prefix` for the field's `text` (API 1.18).
#[command(trust = trusted)]
pub async fn plugin_run_anything_suggest(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    prefix: String,
    text: String,
) -> IdeResult<Vec<ide_plugin::RunAnythingItem>> {
    let (plugins, window_id) = (plugins.clone(), window.to_owned());
    let root = host.project(window).ok().map(|p| p.root.clone());
    host.blocking(move || plugins.run_anything_suggest(&plugin_id, &window_id, root, &prefix, &text)).await
}

/// Runs a Run Anything line starting with the plugin's `prefix` (API 1.18): whether
/// the plugin claimed it.
#[command(trust = trusted)]
pub async fn plugin_run_anything_run(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    prefix: String,
    line: String,
) -> IdeResult<bool> {
    let (plugins, window_id) = (plugins.clone(), window.to_owned());
    let root = host.project(window).ok().map(|p| p.root.clone());
    host.blocking(move || plugins.run_anything_run(&plugin_id, &window_id, root, &prefix, &line)).await
}

/// Completions for a field of a plugin's own run configuration (API 1.18).
#[command(trust = trusted)]
pub async fn plugin_run_configuration_complete(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    config_id: String,
    field: String,
    text: String,
    caret: u32,
) -> IdeResult<Vec<ide_plugin::RunConfigCompletion>> {
    let (plugins, window_id) = (plugins.clone(), window.to_owned());
    let root = host.project(window)?.root.clone();
    host.blocking(move || plugins.run_configuration_complete(&window_id, &root, &config_id, &field, &text, caret)).await
}

/// The UI language (BCP 47) that plugin code reads with `ui.locale()`.
#[command(trust = always)]
pub async fn plugin_set_ui_locale(plugins: &Arc<PluginHost>, tag: String) -> IdeResult<()> {
    plugins.set_ui_locale(&tag);
    Ok(())
}

/// The light/dark appearance of the active theme that plugin code reads with `ui.appearance()`.
#[command(trust = always)]
pub async fn plugin_set_ui_appearance(plugins: &Arc<PluginHost>, appearance: ide_plugin::Appearance) -> IdeResult<()> {
    plugins.set_ui_appearance(appearance);
    Ok(())
}

/// Workbench events from this window (only the kinds of `plugin_event_kinds`).
#[command(trust = trusted)]
pub async fn plugin_post_events(
    plugins: &Arc<PluginHost>,
    window: &str,
    events: Vec<WorkbenchEvent>,
    editor: Option<PluginEditor>,
) {
    let (plugins, window) = (plugins.clone(), window.to_owned());
    let _ = tokio::task::spawn_blocking(move || plugins.post_window_events(&window, events, editor)).await;
}

/// Kinds of workbench events plugins want (re-fetch on `subscriptionsChanged`).
#[command(trust = trusted, desktop_body = async)]
pub async fn plugin_event_kinds(plugins: &Arc<PluginHost>) -> Vec<EventKind> {
    plugins.event_kinds().into_iter().collect()
}

/// Every plugin status bar item (later changes arrive as `statusItemChanged`).
#[command(trust = trusted)]
pub fn plugin_status_items(plugins: &Arc<PluginHost>, window: &str) -> Vec<PluginStatusItem> {
    plugins.status_snapshot(window)
}

/// Active stripe badges of plugin views in this window (later changes arrive as `viewBadgeChanged`, API 1.21).
#[command(trust = trusted)]
pub fn plugin_view_badges(plugins: &Arc<PluginHost>, window: &str) -> Vec<PluginViewBadge> {
    plugins.view_badges_snapshot(window)
}

/// Plugin context keys in effect for this window (later changes arrive as `contextChanged`).
#[command(trust = trusted)]
pub fn plugin_context_keys(plugins: &Arc<PluginHost>, window: &str) -> Vec<PluginContextKey> {
    plugins.context_keys(Some(window))
}

/// Cancels a plugin task (`taskStarted` with `cancellable`).
#[command(trust = trusted)]
pub fn plugin_cancel_task(plugins: &Arc<PluginHost>, window: &str, task_id: String) -> bool {
    plugins.cancel_task(window, &task_id)
}

/// Search within an open picker, cancel a superseded query, or finish the session.
#[command(trust = trusted)]
pub async fn plugin_picker_action(
    plugins: &Arc<PluginHost>,
    window: &str,
    prompt_id: String,
    action: crate::plugins::PickerAction,
) -> IdeResult<Option<ide_plugin::PickerPage>> {
    plugins.picker_action(window, &prompt_id, action).await
}

/// Reports the user's answer to a plugin's `promptRequested`: the chosen keys
/// (pick), `[text]` (input), anything (confirm: OK), or `None` when dismissed.
#[command(trust = trusted)]
pub fn plugin_answer_prompt(plugins: &Arc<PluginHost>, prompt_id: String, answer: Option<Vec<String>>) -> bool {
    plugins.answer_prompt(&prompt_id, answer)
}

/// A window's answer to a plugin's `commitRequested`; false when the call no
/// longer waits.
#[command(trust = trusted)]
pub fn plugin_answer_commit(plugins: &Arc<PluginHost>, request_id: String, answer: CommitAnswer) -> bool {
    plugins.answer_commit(&request_id, answer)
}

/// The UI reports the focused editor's file (`editor-focused` events), with its
/// caret so plugins can scope line labels without re-reading the document.
#[command(trust = always)]
pub async fn plugin_set_active_file(
    plugins: &Arc<PluginHost>,
    window: &str,
    path: Option<String>,
    #[default] editor: Option<PluginEditor>,
) {
    let (plugins, window) = (plugins.clone(), window.to_owned());
    let _ = tokio::task::spawn_blocking(move || plugins.set_active_file(&window, path, editor)).await;
}

/// The invoking window's reply to a plugin command request.
#[command(trust = trusted)]
pub fn plugin_answer_command(
    plugins: &Arc<PluginHost>,
    window: &str,
    request_id: String,
    answer: CommandAnswer,
) -> IdeResult<bool> {
    Ok(plugins.answer_command(window, &request_id, answer))
}

/// This window's clipboard for a plugin's `clipboardRequested`; false when the call no
/// longer waits or asked another window.
#[command(trust = trusted)]
pub fn plugin_answer_clipboard(
    plugins: &Arc<PluginHost>,
    window: &str,
    request_id: String,
    answer: ClipboardAnswer,
) -> IdeResult<bool> {
    Ok(plugins.answer_clipboard(window, &request_id, answer))
}

/// The project root a `scope` setting applies to (`None`: global).
fn scope_root(host: &Host, window: &str, scope: SettingsScope) -> IdeResult<Option<PathBuf>> {
    Ok(match scope {
        SettingsScope::Global => None,
        SettingsScope::Project => Some(host.project(window)?.root.clone()),
    })
}

/// Re-approves a plugin's executable, globally or for this window's project.
#[command(trust = outside_restricted)]
pub async fn plugin_choose_program(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    capability: String,
    scope: SettingsScope,
    path: Option<PathBuf>,
) -> IdeResult<PluginInfo> {
    let plugins = plugins.clone();
    let root = scope_root(host, window, scope)?;
    blocking(move || plugins.choose_program(&plugin_id, &capability, root.as_deref(), path.as_deref())).await
}

/// Inspect an executable for Settings without authorizing its use.
#[command(trust = outside_restricted)]
pub async fn plugin_program(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    program: String,
    scope: SettingsScope,
) -> IdeResult<Option<PluginProgram>> {
    let plugins = plugins.clone();
    let root = scope_root(host, window, scope)?;
    blocking(move || plugins.inspect_program(&plugin_id, &program, root.as_deref())).await
}

/// Accept only the same replacement shown by plugin_program on the execution host.
#[command(trust = outside_restricted)]
pub async fn plugin_reapprove_program(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    program: String,
    scope: SettingsScope,
    revision: String,
) -> IdeResult<()> {
    let plugins = plugins.clone();
    let root = scope_root(host, window, scope)?;
    blocking(move || plugins.reapprove_program(&plugin_id, &program, root.as_deref(), &revision)).await
}

/// Project-scoped decoration snapshots; the window filters to its current root.
#[command(trust = trusted)]
pub fn plugin_decoration_sets(plugins: &Arc<PluginHost>) -> BTreeMap<String, Vec<DecorationSet>> {
    plugins.decoration_sets()
}

/// Dismiss only the publication the user saw, across all windows.
#[command(trust = trusted)]
pub fn plugin_dismiss_editor_notice(plugins: &Arc<PluginHost>, plugin_id: String, token: String) -> IdeResult<()> {
    plugins.shared.dismiss_editor_notice(&plugin_id, &token);
    Ok(())
}

/// Languages that have a syntax-decoration provider. Does not load plugin code.
#[command(trust = trusted)]
pub fn plugin_syntax_decoration_languages(plugins: &Arc<PluginHost>) -> Vec<String> {
    plugins.syntax_decoration_languages()
}

/// Foreground marks for one open document. An unknown document, a document the
/// window does not have, or an invalid snapshot answers with no marks.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_syntax_decorations(
    host: &Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    request: RequestId,
    doc: DocId,
    ranges: Vec<Range>,
    nodes: Vec<SyntaxNodeSnapshot>,
    epoch: u64,
) -> IdeResult<SyntaxDecorationBatch> {
    let Ok(project) = host.project(window) else {
        return Ok(SyntaxDecorationBatch { version: 0, epoch, stale: false, marks: Vec::new() });
    };
    let plugins = plugins.clone();
    let documents = project.documents.clone();
    let cancel = host.begin_project_request(window, request);
    let work_cancel = cancel.clone();
    let result = blocking(move || {
        if work_cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Ok(snap) = documents.snapshot(doc) else { return Ok(None) };
        let version = u64::from(snap.version);
        // `large` is the code insight limit stamped when the document was opened.
        if snap.large {
            return Ok(Some((version, Vec::new())));
        }
        let document = ProviderDocument { path: snap.path.0, language: snap.language.0, version, text: snap.text };
        let marks = plugins.provide_syntax_decorations(&document, &ranges, &nodes, &work_cancel);
        Ok(Some((version, marks)))
    })
    .await;
    host.end_request(request);
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Some((version, marks)) = result? else {
        return Ok(SyntaxDecorationBatch { version: 0, epoch, stale: false, marks: Vec::new() });
    };
    let current = host
        .project(window)
        .ok()
        .filter(|current| Arc::ptr_eq(current, &project))
        .and_then(|project| project.documents.version(doc).ok())
        .map(u64::from);
    if current != Some(version) {
        return Ok(SyntaxDecorationBatch {
            version: current.unwrap_or(version),
            epoch,
            stale: true,
            marks: Vec::new(),
        });
    }
    Ok(SyntaxDecorationBatch { version, epoch, stale: false, marks })
}

/// Every plugin's console highlight rules (later changes arrive as `consoleRulesChanged`).
#[command(trust = trusted)]
pub fn plugin_console_rules(plugins: &Arc<PluginHost>) -> BTreeMap<String, Vec<ide_plugin::ConsoleRule>> {
    plugins.console_rules()
}

/// Every plugin's clickable console link rules (later changes arrive as `consoleLinksChanged`, API 1.21).
#[command(trust = trusted)]
pub fn plugin_console_links(plugins: &Arc<PluginHost>) -> BTreeMap<String, Vec<ide_plugin::ConsoleLinkRule>> {
    plugins.console_links()
}

/// Reports exactly one completion from the operation's launching window.
#[command(trust = trusted)]
pub fn plugin_finish_operation(
    plugins: &Arc<PluginHost>,
    window: &str,
    id: String,
    status: Option<i32>,
    stopped: bool,
) -> IdeResult<bool> {
    Ok(plugins.finish_operation(window, &id, status, stopped))
}

/// Sends one action to the owner of a review and returns its replacement snapshot.
#[command(trust = trusted)]
pub async fn plugin_diff_review_action(
    plugins: &Arc<PluginHost>,
    window: &str,
    session: String,
    action: ide_plugin::DiffReviewAction,
) -> IdeResult<ide_plugin::DiffReview> {
    plugins.diff_review_action(window, &session, action).await
}

/// Release an editor's review session, including any pending reply.
#[command(trust = trusted)]
pub fn plugin_close_diff_review(plugins: &Arc<PluginHost>, window: &str, session: String) -> IdeResult<()> {
    plugins.close_diff_review(window, &session);
    Ok(())
}

/// Dispatches a wasm content editor action through the owning plugin's event handler.
#[command(trust = trusted)]
pub fn plugin_content_tab_action(
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    action: ide_plugin::ContentTabAction,
) -> IdeResult<()> {
    plugins.content_tab_action(window, &plugin_id, action)
}

/// Selects test-tree paths in an owned plugin test configuration.
#[command(trust = trusted)]
pub async fn plugin_select_tests(
    plugins: &Arc<PluginHost>,
    window: &str,
    config: String,
    tests: Vec<Vec<String>>,
) -> IdeResult<Option<Vec<String>>> {
    let (plugins, client) = (plugins.clone(), window.to_owned());
    blocking(move || plugins.select_tests(&client, &config, tests)).await
}

/// Parses one batch of an owned test configuration's output.
#[command(trust = trusted)]
pub async fn plugin_parse_test_results(
    plugins: &Arc<PluginHost>,
    window: &str,
    config: String,
    chunk: String,
) -> IdeResult<Option<Vec<ide_plugin::PluginTestEvent>>> {
    let (plugins, client) = (plugins.clone(), window.to_owned());
    blocking(move || plugins.parse_test_results(&client, &config, chunk)).await
}

/// Starts only the pinned command recorded for this window's terminal operation.
#[command(trust = trusted)]
pub async fn plugin_terminal_session_spawn(
    host: &Arc<Host>,
    plugins: &Arc<PluginHost>,
    window: &str,
    operation: String,
    cols: u16,
    rows: u16,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<ide_terminal::TerminalInfo> {
    let (plugins, host, window) = (plugins.clone(), host.clone(), window.to_owned());
    blocking(move || {
        plugins.spawn_terminal_session(
            &host,
            &window,
            &operation,
            cols,
            rows,
            Arc::new(move |chunk| {
                let _ = on_output.send(chunk);
            }),
        )
    })
    .await
}

/// Marks a keyed tab closed before ending its process.
#[command(trust = trusted)]
pub fn plugin_terminal_session_close(plugins: &Arc<PluginHost>, window: &str, operation: String) -> IdeResult<()> {
    plugins.close_terminal_session(window, &operation)
}

/// Revalidates a plugin run's executable before debugging, including reruns.
#[command(trust = trusted)]
pub async fn plugin_prepare_debug_run(
    plugins: &Arc<PluginHost>,
    window: &str,
    config: ide_run::RunConfig,
) -> IdeResult<ide_run::RunConfig> {
    let (plugins, client) = (plugins.clone(), window.to_owned());
    blocking(move || plugins.prepare_debug_run(&client, config)).await
}

/// Waits for the process an `attach-child` plugin configuration's debugger attaches to.
#[command(trust = trusted)]
pub async fn plugin_debug_attach_target(
    host: &Arc<Host>,
    plugins: &Arc<PluginHost>,
    window: &str,
    config: String,
    run: ide_core::RunId,
) -> IdeResult<ide_dap::attach::AttachableProcess> {
    let (plugins, host, client) = (plugins.clone(), host.clone(), window.to_owned());
    blocking(move || plugins.debug_attach_target(&host, &client, &config, run)).await
}

/// Bounded slice of a log file tailed for a plugin run console tab.
#[derive(Clone, Debug, Default, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginLogTailChunk {
    pub content: String,
    pub offset: u64,
    pub truncated: bool,
    pub exists: bool,
}

/// Reads an incremental chunk of an authorized log file for a plugin run session.
#[command(trust = trusted)]
pub async fn plugin_run_log_tail(
    host: &Arc<Host>,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    path: String,
    offset: u64,
    max_bytes: Option<u32>,
) -> IdeResult<PluginLogTailChunk> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let plugins = plugins.clone();
    let root = project.root.clone();
    blocking(move || {
        use std::io::{Read, Seek, SeekFrom};
        let (resolved, exists) = plugins.authorize_run_log_read(&plugin_id, &root, &path)?;
        if !exists || !resolved.is_file() {
            return Ok(PluginLogTailChunk { content: String::new(), offset: 0, truncated: false, exists: false });
        }
        let mut file = std::fs::File::open(&resolved)?;
        let len = file.metadata()?.len();
        let (start, truncated) = if offset > len { (0, true) } else { (offset, false) };
        file.seek(SeekFrom::Start(start))?;
        let cap = usize::try_from(max_bytes.unwrap_or(131_072).min(262_144)).unwrap_or(131_072);
        let mut buf = vec![0u8; cap];
        let n = file.read(&mut buf)?;
        buf.truncate(n);
        // Leave a character cut by the chunk size for the next read.
        if let Err(e) = std::str::from_utf8(&buf)
            && e.error_len().is_none()
            && e.valid_up_to() > 0
        {
            buf.truncate(e.valid_up_to());
        }
        let n = buf.len();
        let content = String::from_utf8_lossy(&buf).into_owned();
        Ok(PluginLogTailChunk { content, offset: start + n as u64, truncated, exists: true })
    })
    .await
}

ide_command::domain!(
    plugins_commands:
    plugin_answer_clipboard,
    plugin_answer_command,
    plugin_answer_commit,
    plugin_answer_prompt,
    plugin_picker_action,
    plugin_cancel_task,
    plugin_choose_program,
    plugin_console_links,
    plugin_console_rules,
    plugin_content_tab_action,
    plugin_diff_review_action,
    plugin_close_diff_review,
    plugin_context_keys,
    plugin_debug_attach_target,
    plugin_decoration_sets,
    plugin_dismiss_editor_notice,
    plugin_device_prepare,
    plugin_device_providers,
    plugin_devices,
    plugin_event_kinds,
    plugin_finish_operation,
    plugin_parse_test_results,
    plugin_post_events,
    plugin_prepare_debug_run,
    plugin_project_view_modify,
    plugin_program,
    plugin_reapprove_program,
    plugin_run_anything_run,
    plugin_run_anything_suggest,
    plugin_run_command,
    plugin_run_configuration_complete,
    plugin_run_git_command,
    plugin_run_log_tail,
    plugin_select_tests,
    plugin_set_active_file,
    plugin_set_ui_locale,
    plugin_set_ui_appearance,
    plugin_status_items,
    plugin_syntax_decoration_languages,
    plugin_syntax_decorations,
    plugin_terminal_session_close,
    plugin_terminal_session_spawn,
    plugin_view_badges,
);

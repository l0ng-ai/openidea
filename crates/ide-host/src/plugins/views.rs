//! Declarative views and custom editors as the
//! window commands `plugin_view_render` / `plugin_view_event` (and, for services views,
//! `plugin_service_detail` / `plugin_service_log`) serve them —
//! the desktop for local projects, `openidea-server` for remote ones.

use super::{PluginEditor, PluginHost, PluginOutputLine};
use crate::ops::blocking;
use ide_command::command;
use ide_core::{DocId, IdeError, IdeResult};
use ide_plugin::review::{ReviewReply, ReviewRequest};
use ide_plugin::{EditorContext, Invocation, ServiceTab, View, ViewEvent, Viewport};
use std::sync::Arc;

/// The window's project, plus the editor the call is about: the document a
/// custom editor shows, else (a tool window) the window's active editor, as
/// a command gets it, so a view's buttons can act on what the user is editing.
pub fn view_invocation(
    host: &crate::Host,
    window: &str,
    doc: Option<DocId>,
    editor: Option<PluginEditor>,
) -> IdeResult<Invocation> {
    let project = host.project(window).ok();
    let editor = match doc {
        None => editor.map(PluginEditor::context),
        Some(doc) => {
            let project = project.as_ref().ok_or_else(|| IdeError::not_found("no project is open in this window"))?;
            let info = project.documents.snapshot(doc)?;
            Some(EditorContext {
                path: info.path.0,
                language: info.language.0,
                selections: Vec::new(),
                visible_lines: None,
            })
        }
    };
    Ok(Invocation {
        client: Some(window.to_owned()),
        workspace_root: project.as_ref().map(|p| p.root.clone()),
        editor,
        ..Invocation::default()
    })
}

/// Content of a plugin view (`doc`: the document of a custom editor; `editor`: for
/// a tool window, the window's active editor, as commands get it).
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_view_render(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    view: String,
    viewport: Option<Viewport>,
    doc: Option<DocId>,
    editor: Option<PluginEditor>,
) -> IdeResult<View> {
    let plugins = plugins.clone();
    let invocation = view_invocation(host, window, doc, editor)?;
    blocking(move || plugins.render_view(&plugin_id, &view, viewport, invocation)).await
}

/// A user action in a plugin view or custom editor (`doc`, `editor`: as for rendering).
/// Clone-source pages live in projectless Get from VCS windows; Restricted Mode still runs no plugin code.
#[allow(clippy::too_many_arguments)]
#[command(trust = outside_restricted)]
pub async fn plugin_view_event(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    view: String,
    event: ViewEvent,
    doc: Option<DocId>,
    editor: Option<PluginEditor>,
) -> IdeResult<()> {
    let plugins = plugins.clone();
    let invocation = view_invocation(host, window, doc, editor)?;
    blocking(move || plugins.view_event(&plugin_id, &view, event, invocation)).await
}

pub struct ReviewWindow {
    client: String,
    lifetime: ide_core::CancellationToken,
}

impl PluginHost {
    /// Capture before resolving the project or crossing the blocking boundary.
    pub fn review_window(&self, window: &str) -> IdeResult<ReviewWindow> {
        let mut windows = self.review_windows.lock();
        if self.shared.client_closed(window) {
            return Err(IdeError::cancelled());
        }
        let lifetime = windows.entry(window.to_owned()).or_default().clone();
        Ok(ReviewWindow { client: window.to_owned(), lifetime })
    }

    pub(super) fn close_reviews(&self, window: &str) {
        // Queue the drop before a reopened window can acquire a new lifetime.
        let mut windows = self.review_windows.lock();
        let Some(lifetime) = windows.remove(window) else { return };
        lifetime.cancel();
        for plugin in self.plugins.read().values() {
            if let Some(actor) = plugin.runtime.lock().as_ref() {
                let window = window.to_owned();
                actor.post(move |runtime| runtime.close_reviews(&window), |_| {});
            }
        }
    }

    pub fn review(
        &self,
        id: &str,
        view: &str,
        mount: String,
        request: ReviewRequest,
        window: ReviewWindow,
        root: std::path::PathBuf,
    ) -> IdeResult<ReviewReply> {
        if window.lifetime.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let invocation =
            Invocation { client: Some(window.client), workspace_root: Some(root), ..Invocation::default() };
        // A web tab supplies only a revision. The workbench binds its own tab id
        // and key to the mount. Keys can themselves contain colons.
        let (point, declaration) = if let Some(target) = view.strip_prefix("tab:") {
            let mut parts = target.splitn(3, ':');
            let tab = parts.next().unwrap_or_default();
            let revision = parts.next().unwrap_or_default();
            let key = parts.next().unwrap_or_default();
            if revision.parse::<u32>().is_err() || ide_plugin::validate_web_tab_key(key).is_err() {
                return Err(IdeError::invalid("invalid web tab review"));
            }
            (super::ui_points::WEB_TABS, tab)
        } else {
            (super::ui_points::VIEWS, view)
        };
        if !self.ui.items(point, Some(id)).iter().any(|item| item.key == declaration && item.decl["review"] == true) {
            return Err(IdeError::not_found("unknown review view"));
        }
        let view = view.to_owned();
        let reply = self.code_call(id, invocation, "reviewing changes", move |rt, inv| {
            if window.lifetime.is_cancelled() {
                return Err(ide_plugin::CallError::Guest(ide_plugin::GuestError::Stale));
            }
            let reply = rt.review(&view, &mount, request.clone(), inv)?;
            if window.lifetime.is_cancelled() {
                return Err(ide_plugin::CallError::Guest(ide_plugin::GuestError::Stale));
            }
            Ok(reply)
        })?;
        match &reply {
            ReviewReply::Diff(diff) => ide_plugin::validate_file_diff(diff, None),
            ReviewReply::Opened { diff, name } => ide_plugin::validate_file_diff(diff, name.as_deref()),
            _ => Ok(()),
        }
        .map_err(|err| IdeError::invalid(err.to_string()))?;
        Ok(reply)
    }
}

#[command(trust = trusted)]
pub async fn plugin_review(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    view: String,
    mount: String,
    request: ReviewRequest,
) -> IdeResult<ReviewReply> {
    let plugins = plugins.clone();
    let scope = plugins.review_window(window)?;
    let root = host.project(window)?.root.clone();
    blocking(move || plugins.review(&plugin_id, &view, mount, request, scope, root)).await
}

/// The Services pane of node `key` of a plugin's `location = "services"` view.
#[command(trust = trusted)]
pub async fn plugin_service_detail(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    plugin_id: String,
    view: String,
    key: String,
) -> IdeResult<Vec<ServiceTab>> {
    let plugins = plugins.clone();
    let invocation = view_invocation(host, window, None, None)?;
    blocking(move || plugins.service_detail(&plugin_id, &view, &key, invocation)).await
}

/// Runs the program of the log tab `tab` of node `key`'s Services pane (with
/// the toggles in `on`), streaming its output until it exits or `request` is
/// cancelled; returns the exit code.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn plugin_service_log(
    host: &crate::Host,
    plugins: &Arc<PluginHost>,
    window: &str,
    request: ide_core::RequestId,
    plugin_id: String,
    view: String,
    key: String,
    tab: String,
    on: Vec<String>,
    on_line: crate::ops::Channel<PluginOutputLine>,
) -> IdeResult<Option<i32>> {
    // Runs in the window's project root.
    let plugins = plugins.clone();
    let invocation = view_invocation(host, window, None, None)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        plugins.stream_service_log(&plugin_id, &view, &key, &tab, &on, invocation, &cancel, &|line| {
            let _ = on_line.send(line);
        })
    })
    .await;
    host.end_request(request);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};

    #[tokio::test]
    async fn a_tool_window_call_carries_the_active_editor() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let range = ide_core::Range::new(ide_core::Pos::new(1, 0), ide_core::Pos::new(1, 4));
        let active = PluginEditor {
            path: "/p/a.rs".into(),
            language: "rust".into(),
            selections: vec![range],
            visible_lines: None,
        };
        let inv = view_invocation(&host, "main", None, Some(active)).unwrap();
        let editor = inv.editor.expect("the active editor");
        assert_eq!((editor.path.to_string_lossy().as_ref(), editor.selections.as_slice()), ("/p/a.rs", &[range][..]));
        assert_eq!(inv.client.as_deref(), Some("main"));
        assert!(view_invocation(&host, "main", None, None).unwrap().editor.is_none());
    }
}

ide_command::domain!(
    plugins_views:
    plugin_review,
    plugin_service_detail,
    plugin_service_log,
    plugin_view_event,
    plugin_view_render,
);

//! Desktop adapter for application-drawn project tabs. Each member retains its WebView and services.
use crate::{
    state::AppState,
    windows::{self, WindowsState},
};
use ide_core::{IdeError, IdeEvent, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(not(target_os = "macos"))]
mod frames;

type Group = ide_workspace::window_groups::WindowGroup;

fn is_project_window(app: &AppHandle, label: &str) -> bool {
    let state = app.state::<AppState>();
    state.remote_dev.get(label).is_some() || state.project(label).is_ok_and(|p| !p.light)
}

fn is_project_or_opening_window(app: &AppHandle, label: &str) -> bool {
    is_project_window(app, label)
        || app
            .try_state::<WindowsState>()
            .and_then(|s| s.pending(label))
            .is_some_and(|l| l.project.is_some() || l.remote.is_some())
}

pub fn open_in_tab_enabled(app: &AppHandle) -> bool {
    app.try_state::<AppState>().is_some_and(|s| s.global_settings.effective().general.open_project_in == "tab")
}

pub fn in_same_group(app: &AppHandle, a: &str, b: &str) -> bool {
    app.try_state::<WindowsState>().is_some_and(|s| s.groups.lock().in_same_group(a, b))
}

/// Existing project window a new or ungrouped project window should join when
/// `general.openProjectIn == "tab"`.
pub fn merge_anchor(app: &AppHandle, exclude: Option<&str>) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    let focused = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .map(|w| w.label().to_owned())
        .or_else(|| app.try_state::<WindowsState>().and_then(|s| s.last_focused()));
    let preferred = focused.as_deref().map(|label| windows::auxiliary_parent(label).unwrap_or(label));
    let all = windows::project_window_labels(app);
    let anchor = ide_workspace::window_groups::merge_anchor(&all, preferred, exclude, |label| {
        is_project_or_opening_window(app, label)
    })?;
    windows.get(&anchor).cloned()
}

/// Merges `label` into an existing project window's tab group when `general.openProjectIn == "tab"`
/// (for example, a Welcome window that just opened a project). The subject `label` is
/// already open (`is_project_window`), while the chosen anchor may still be opening its launch
/// (`is_project_or_opening_window`) so rapid parallel opens still merge together.
pub fn ensure_merged_into_existing(app: &AppHandle, label: &str) -> IdeResult<bool> {
    if !open_in_tab_enabled(app) || !is_project_window(app, label) {
        return Ok(false);
    }
    if let Some(state) = app.try_state::<WindowsState>() {
        let skip = state.take_skip_auto_merge(label);
        if skip || state.groups.lock().group(label).is_some() {
            return Ok(false);
        }
    }
    let Some(anchor) = merge_anchor(app, Some(label)) else {
        return Ok(false);
    };
    if in_same_group(app, anchor.label(), label) {
        return Ok(false);
    }
    join(app, anchor.label(), label)?;
    Ok(true)
}

/// Merges every open project window into one tab group when `general.openProjectIn` is set to
/// `"tab"`, if at least two project windows are open and not already in a single group.
pub async fn merge_all_if_needed(app: &AppHandle, preferred: Option<&str>) -> IdeResult<()> {
    if !open_in_tab_enabled(app) {
        return Ok(());
    }
    let all = windows::project_window_labels(app);
    let projects: Vec<String> = all.into_iter().filter(|label| is_project_window(app, label)).collect();
    if projects.len() < 2 {
        return Ok(());
    }
    let caller = preferred
        .map(|label| windows::auxiliary_parent(label).unwrap_or(label))
        .filter(|label| projects.iter().any(|p| p == label))
        .map(str::to_owned)
        .or_else(|| merge_anchor(app, None).map(|w| w.label().to_owned()))
        .unwrap_or_else(|| projects[0].clone());
    let Some(windows_state) = app.try_state::<WindowsState>() else {
        return Ok(());
    };
    let already_merged = windows_state
        .groups
        .lock()
        .group(&caller)
        .is_some_and(|group| projects.iter().all(|label| group.members.iter().any(|member| member == label)));
    if already_merged {
        return Ok(());
    }
    merge(app, &caller).await?;
    persist(app).await
}

#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WindowTab {
    pub label: String,
    pub name: String,
    pub root: Option<ide_core::IpcPath>,
    pub current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_host: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dormant: bool,
}

pub(crate) fn dormant_tab_from_path_with_name(
    path: &std::path::Path,
    custom_name: Option<String>,
) -> windows::DormantTab {
    if let Some(remote) = windows::saved_remote(path) {
        let name = remote
            .path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty() && *s != "~")
            .unwrap_or(&remote.path)
            .to_owned();
        let remote_host = match &remote.target {
            crate::remote_dev::RemoteTarget::Ssh { config } => Some(config.clone()),
            crate::remote_dev::RemoteTarget::Wsl { distro } => Some(distro.clone()),
            crate::remote_dev::RemoteTarget::DevContainer { .. } | crate::remote_dev::RemoteTarget::Iroh { .. } => None,
        };
        return windows::DormantTab { path: path.to_path_buf(), name, remote_host };
    }
    let name = custom_name
        .map(|n| n.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| path.file_name().map(|n| n.to_string_lossy().into_owned()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| path.display().to_string());
    windows::DormantTab { path: path.to_path_buf(), name, remote_host: None }
}

pub(crate) fn dormant_custom_name(path: &std::path::Path, recent_name: Option<String>) -> Option<String> {
    ide_host::ops::project::own_name(path)
        .or_else(|| recent_name.map(|name| name.trim().to_owned()).filter(|name| !name.is_empty()))
}

pub(crate) fn dormant_tab_from_path(app: &AppHandle, path: &std::path::Path) -> windows::DormantTab {
    if windows::saved_remote(path).is_some() {
        return dormant_tab_from_path_with_name(path, None);
    }
    let recent_name = app.state::<AppState>().recent.list().into_iter().find_map(|entry| {
        (windows::same_saved_project(&entry.path, path) && !entry.name.trim().is_empty())
            .then(|| entry.name.trim().to_owned())
    });
    dormant_tab_from_path_with_name(path, dormant_custom_name(path, recent_name))
}

pub fn current(app: &AppHandle, caller: &str) -> Vec<WindowTab> {
    let state = app.state::<WindowsState>();
    let Some(group) = state.groups.lock().group(caller).cloned() else { return Vec::new() };
    let host = app.state::<AppState>();
    group
        .members
        .iter()
        .filter_map(|label| {
            if let Some(d) = state.dormant(label) {
                return Some(WindowTab {
                    label: label.clone(),
                    name: d.name,
                    root: Some(d.path.into()),
                    current: false,
                    remote_host: d.remote_host,
                    dormant: true,
                });
            }
            let window = app.get_webview_window(label)?;
            let (name, root, remote_host) = if let Some(c) = host.remote_dev.get(label) {
                let loc = crate::remote_dev::remote_location(&c.target, &c.root);
                (c.display_name.clone(), Some(PathBuf::from(loc).into()), Some(c.host.clone()))
            } else if let Ok(p) = host.project(label) {
                (ide_host::ops::project::display_name(&p), Some(p.root.clone().into()), None)
            } else if let Some(launch) = state.pending(label) {
                if let Some(remote) = launch.remote {
                    let loc = crate::remote_dev::remote_location(&remote.target, &remote.path);
                    let name = remote
                        .path
                        .trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| window.title().unwrap_or_default());
                    (name, Some(PathBuf::from(loc).into()), None)
                } else {
                    let name = launch
                        .project
                        .as_ref()
                        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                        .unwrap_or_else(|| window.title().unwrap_or_default());
                    (name, launch.project, None)
                }
            } else {
                (window.title().unwrap_or_default(), None, None)
            };
            Some(WindowTab { label: label.clone(), name, root, current: label == caller, remote_host, dormant: false })
        })
        .collect()
}

pub(crate) fn notify_changed(app: &AppHandle) {
    changed(app);
}

fn changed(app: &AppHandle) {
    app.state::<AppState>().sink.emit(IdeEvent::WindowGroupsChanged);
}

/// macOS, main thread, `label` focused: when AppKit showed its tab without `select` (the Window
/// menu), the group's selection follows, as it is saved and decides which tab a close hides.
#[cfg(target_os = "macos")]
pub fn focused(app: &AppHandle, label: &str) {
    let state = app.state::<WindowsState>();
    if state.quitting() {
        return;
    }
    // Held from reading the members to the update, so a merge cannot change the group in between.
    let mut groups = state.groups.lock();
    let Some(members) = groups.group(label).map(|g| g.members.clone()) else { return };
    let members: Vec<_> = members.iter().filter_map(|m| app.get_webview_window(m)).collect();
    // A late focus of a tab `select` has already left is not the shown one; during a merge or
    // join the native group does not hold every member yet, and `select` still has to anchor it.
    if !app.get_webview_window(label).is_some_and(|w| crate::macos::shown_tab(&w, &members)) {
        return;
    }
    let shown = groups.shown(label);
    drop(groups);
    if shown {
        state.clear_backgrounded(label);
        if let Some(group) = state.groups.lock().group(label) {
            for member in &group.members {
                if member != label && app.get_webview_window(member).is_some() {
                    state.mark_backgrounded(member);
                }
            }
        }
        app.state::<AppState>().sink.emit(IdeEvent::WindowFullscreenChanged);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = persist(&app).await;
        });
    }
}

/// A presented group window moved or resized. Native tabs (macOS) share one frame already.
pub fn frame_changed(app: &AppHandle, label: &str) {
    #[cfg(not(target_os = "macos"))]
    frames::frame_changed(app, label);
    #[cfg(target_os = "macos")]
    let _ = (app, label);
}

/// Fullscreen for `window`. On macOS a group is one native tab group, which AppKit takes into a
/// fullscreen Space as a whole.
pub fn toggle_fullscreen(window: &WebviewWindow) -> IdeResult<bool> {
    let err = |e: tauri::Error| IdeError::internal(e.to_string());
    let on = !window.is_fullscreen().map_err(err)?;
    window.set_fullscreen(on).map_err(err)?;
    Ok(on)
}

pub fn select(app: &AppHandle, caller: &str, target: &str) -> IdeResult<()> {
    select_returning_label(app, caller, target, false).map(|_| ())
}

trait SuccessorWake: Send {
    fn begin(&self);
    fn end(&self);
}

impl SuccessorWake for AppHandle {
    fn begin(&self) {
        self.state::<WindowsState>().begin_successor_wake();
    }

    fn end(&self) {
        if let Some(state) = self.try_state::<WindowsState>() {
            state.end_successor_wake();
        }
    }
}

impl SuccessorWake for &WindowsState {
    fn begin(&self) {
        self.begin_successor_wake();
    }

    fn end(&self) {
        self.end_successor_wake();
    }
}

/// Keeps `WindowsState::waking_successor` raised for as long as a successor wake runs.
struct SuccessorWakeGuard<O: SuccessorWake = AppHandle> {
    owner: O,
}

impl<O: SuccessorWake> SuccessorWakeGuard<O> {
    fn new(owner: O) -> Self {
        owner.begin();
        Self { owner }
    }
}

impl<O: SuccessorWake> Drop for SuccessorWakeGuard<O> {
    fn drop(&mut self) {
        self.owner.end();
    }
}

fn next_untried_dormant_in(members: &[String], state: &WindowsState, tried: &HashSet<String>) -> Option<String> {
    members.iter().find(|member| !tried.contains(*member) && state.is_dormant(member)).cloned()
}

fn next_untried_dormant(state: &WindowsState, anchor: &str, tried: &HashSet<String>) -> Option<String> {
    let members = state.groups.lock().group(anchor).map(|group| group.members.clone())?;
    next_untried_dormant_in(&members, state, tried)
}

/// Wakes a dormant tab's window and puts it in the place of the dormant entry. Returns `None`
/// if its project folder no longer exists; the dormant tab is left for the caller to clean up.
fn wake_dormant_in_place(
    app: &AppHandle,
    target: &str,
    hidden: bool,
    skip_auto_merge: bool,
) -> IdeResult<Option<WebviewWindow>> {
    let state = app.state::<WindowsState>();
    let Some(dormant) = state.dormant(target) else {
        return Ok(app.get_webview_window(target));
    };
    let Some(window) = windows::wake_dormant_window(app, &dormant.path, hidden)? else {
        return Ok(None);
    };
    if skip_auto_merge {
        state.mark_skip_auto_merge(window.label());
    }
    let new_label = window.label().to_owned();
    let (accepted, grouped) = {
        let mut groups = state.groups.lock();
        if state.quitting() {
            (false, false)
        } else if groups.group(target).is_some() {
            (groups.replace_member(target, &new_label), true)
        } else {
            (state.take_dormant(target).is_some(), false)
        }
    };
    if accepted {
        if grouped {
            state.take_dormant(target);
        }
        Ok(Some(window))
    } else {
        if skip_auto_merge {
            state.take_skip_auto_merge(window.label());
        }
        let _ = window.close();
        if grouped { Err(IdeError::not_found("This window is not grouped")) } else { Ok(None) }
    }
}

/// Wakes the first still-existing dormant member of a group's dormant chain, dropping tabs whose
/// folder is gone and returning the live window that should take its place.
fn wake_dormant_successor(app: &AppHandle, first: &str) -> Option<WebviewWindow> {
    let state = app.state::<WindowsState>();
    let _guard = SuccessorWakeGuard::new(&*state);
    let mut current = first.to_owned();
    let mut tried = HashSet::new();
    loop {
        if state.quitting() {
            return None;
        }
        if !state.is_dormant(&current) {
            return app.get_webview_window(&current);
        }
        if !tried.insert(current.clone()) {
            current = next_untried_dormant(&state, &current, &tried)?;
            continue;
        }
        match wake_dormant_in_place(app, &current, false, true) {
            Ok(Some(window)) => return Some(window),
            Ok(None) => {
                let group_members =
                    state.groups.lock().group(&current).map(|group| group.members.clone()).unwrap_or_default();
                let next = state.groups.lock().detach(&current);
                state.take_dormant(&current);
                changed(app);
                let app_clone = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = persist(&app_clone).await;
                });
                match next {
                    Some(next_label) if state.is_dormant(&next_label) && !tried.contains(&next_label) => {
                        current = next_label;
                        continue;
                    }
                    Some(next_label) if state.is_dormant(&next_label) => {}
                    Some(next_label) if state.is_closing(&next_label) => return None,
                    Some(next_label) => return app.get_webview_window(&next_label),
                    None => {}
                }
                current = next_untried_dormant_in(&group_members, &state, &tried)?;
            }
            Err(err) => {
                tracing::warn!(label = %current, error = %err.message, "cannot wake dormant window");
                current = next_untried_dormant(&state, &current, &tried)?;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SelectEvents {
    groups_changed: bool,
    fullscreen_changed: bool,
}

/// Which broadcast events `select_returning_label` must emit.
///
/// Switching between already-live tabs changes neither tab membership, order, titles, dormancy,
/// nor any window's `current` flag (`label == caller`), so broadcasting `WindowGroupsChanged`
/// would trigger redundant `window_group_current` and `loadRecent` IPC storms in every open
/// window. Structural changes (`join`, `merge`, `reorder`, `detach`, waking a dormant tab) still
/// emit `WindowGroupsChanged`.
fn select_events(woke_dormant: bool, selection_changed: bool, succeeded: bool) -> SelectEvents {
    SelectEvents { groups_changed: woke_dormant, fullscreen_changed: succeeded && (woke_dormant || selection_changed) }
}

/// Selects `target`, waking it first when it is a dormant tab; returns the selected window's label.
fn select_returning_label(app: &AppHandle, caller: &str, target: &str, skip_auto_merge: bool) -> IdeResult<String> {
    let state = app.state::<WindowsState>();
    let mut woke_dormant = false;
    let live_target = if state.is_dormant(target) {
        if !state.groups.lock().in_same_group(caller, target) {
            return Err(IdeError::invalid("The window is not in this group"));
        }
        match wake_dormant_in_place(app, target, true, skip_auto_merge)? {
            Some(window) => {
                woke_dormant = true;
                window.label().to_owned()
            }
            None => {
                state.groups.lock().detach(target);
                state.take_dormant(target);
                changed(app);
                let app_clone = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = persist(&app_clone).await;
                });
                return Err(IdeError::not_found("Project folder no longer exists"));
            }
        }
    } else {
        target.to_owned()
    };
    let to = app.get_webview_window(&live_target).ok_or_else(|| IdeError::not_found("Window closed"))?;
    let previous = state.groups.lock().select(caller, &live_target)?;
    #[cfg(target_os = "macos")]
    let result = native_select(app, &previous, &to);
    #[cfg(not(target_os = "macos"))]
    let result = frames::present(app, &previous, &live_target, &to);
    if let Err(error) = &result {
        tracing::debug!(caller, target = %live_target, error = %error.message, "window group select failed");
    } else {
        tracing::debug!(caller, target = %live_target, "window group select succeeded");
    }
    if result.is_err() {
        let _ = state.groups.lock().select(caller, &previous.selected);
        #[cfg(target_os = "macos")]
        if let Some(window) = app.get_webview_window(&previous.selected) {
            let _ = native_select(app, &previous, &window);
        }
        #[cfg(not(target_os = "macos"))]
        frames::restore_selection(app, &previous);
    } else if !state.quitting() {
        #[cfg(not(target_os = "macos"))]
        frames::selected(app, &live_target);
        state.clear_backgrounded(&live_target);
        for member in &previous.members {
            if member != &live_target && app.get_webview_window(member).is_some() {
                state.mark_backgrounded(member);
            }
        }
    }
    let events = select_events(woke_dormant, previous.selected != live_target, result.is_ok());
    if events.groups_changed {
        changed(app);
    }
    if events.fullscreen_changed {
        // A tab shown in a fullscreen group is in full screen too; its title bar asks again.
        app.state::<AppState>().sink.emit(IdeEvent::WindowFullscreenChanged);
    }
    result.map(|()| live_target)
}

/// Opens the project at `path` in the window of its dormant tab instead of a new one.
pub(crate) fn wake_dormant_by_path(
    app: &AppHandle,
    path: &std::path::Path,
    files: &[PathBuf],
    tab_anchor: Option<&str>,
) -> IdeResult<Option<String>> {
    let state = app.state::<WindowsState>();
    let Some(dormant_label) = state.find_dormant_by_path(path) else {
        return Ok(None);
    };
    let Some(dormant) = state.dormant(&dormant_label) else {
        return Ok(None);
    };
    let group_selected = state.groups.lock().group(&dormant_label).map(|g| g.selected.clone());
    if group_selected.is_none() {
        // Stale dormant entry outside any group: drop it so the caller opens normally.
        state.take_dormant(&dormant_label);
        return Ok(None);
    }
    let (live_label, used_select) = if let Some(caller) = tab_anchor
        .map(str::to_owned)
        .filter(|a| state.groups.lock().in_same_group(a, &dormant_label))
        .or(group_selected)
        .filter(|l| app.get_webview_window(l).is_some())
    {
        (select_returning_label(app, &caller, &dormant_label, false)?, true)
    } else {
        // No window of its group is open to show it: wake it as the group's window.
        let Some(window) = windows::wake_dormant_window(app, &dormant.path, false)? else {
            state.groups.lock().detach(&dormant_label);
            state.take_dormant(&dormant_label);
            changed(app);
            return Ok(None);
        };
        let label = window.label().to_owned();
        state.groups.lock().replace_member(&dormant_label, &label);
        state.take_dormant(&dormant_label);
        changed(app);
        (label, false)
    };
    let anchor = tab_anchor.map(str::to_owned).or_else(|| {
        open_in_tab_enabled(app).then(|| merge_anchor(app, Some(&live_label)).map(|a| a.label().to_owned())).flatten()
    });
    if let Some(anchor) = anchor
        && live_label != anchor
        && !in_same_group(app, &anchor, &live_label)
    {
        join(app, &anchor, &live_label)?;
    } else if !used_select
        && files.is_empty()
        && let Some(window) = app.get_webview_window(&live_label)
    {
        windows::focus(&window);
    }
    if !files.is_empty()
        && let Some(window) = app.get_webview_window(&live_label)
    {
        windows::send_files(app, &window, files.to_vec());
    }
    Ok(Some(live_label))
}

/// Shows `to` as the selected tab of the group's native tab group.
#[cfg(target_os = "macos")]
fn native_select(app: &AppHandle, group: &Group, to: &WebviewWindow) -> IdeResult<()> {
    let members = group.members.iter().filter_map(|m| app.get_webview_window(m)).collect();
    let anchor = app.get_webview_window(&group.selected).unwrap_or_else(|| to.clone());
    to.unminimize().map_err(|e| IdeError::internal(e.to_string()))?;
    crate::macos::sync_tab_group(members, &anchor, to).map_err(|e| IdeError::internal(e.to_string()))
}

pub fn join(app: &AppHandle, anchor: &str, new_window: &str) -> IdeResult<()> {
    let state = app.state::<WindowsState>();
    let has_window = |label: &str| app.get_webview_window(label).is_some();
    if has_window(anchor) && has_window(new_window) {
        show_replacement(
            &state,
            anchor,
            new_window,
            has_window,
            |label| state.dormant(label).is_some_and(|d| windows::saved_project_window(app, &d.path).is_none()),
            // The page of a woken tab would otherwise merge it into `anchor`'s group and take the focus.
            |next| select_returning_label(app, new_window, next, true).map(|_| ()),
        )?;
    }
    let rollback = {
        let mut groups = state.groups.lock();
        if app.get_webview_window(anchor).is_none() || app.get_webview_window(new_window).is_none() {
            tracing::debug!(anchor, new_window, "window group join failed: window closed");
            return Err(IdeError::not_found("Window closed"));
        }
        prepare_join(&mut groups, anchor, new_window)?
    };
    let result = select(app, anchor, new_window);
    let rolled_back = result.is_err() && rollback_join(&mut state.groups.lock(), anchor, new_window, &rollback);
    if result.is_ok() || rolled_back {
        changed(app);
    }
    if let Err(error) = &result {
        tracing::debug!(anchor, new_window, rolled_back, error = %error.message, "window group join failed");
    } else {
        tracing::debug!(anchor, new_window, "window group join succeeded");
    }
    result
}

/// The tabs that can take the place of `leaving` on screen, best first: those with a window, then the
/// nearest dormant one, then the other dormant ones.
fn successors_in_order(
    members: &[String],
    leaving: &str,
    live: impl Fn(&str) -> bool,
    dormant: impl Fn(&str) -> bool,
) -> Vec<String> {
    let at = members.iter().position(|m| m == leaving).unwrap_or(0);
    let nearest = members[at..].iter().chain(members[..at].iter().rev()).find(|m| *m != leaving && dormant(m));
    let mut ordered: Vec<String> = members.iter().filter(|m| *m != leaving && live(m)).cloned().collect();
    for member in nearest.into_iter().chain(members.iter().filter(|m| *m != leaving && dormant(m))) {
        if !ordered.contains(member) {
            ordered.push(member.clone());
        }
    }
    ordered
}

/// Before `leaving` moves to `anchor`'s group, shows the tab that takes its place in its own, chosen
/// as when `leaving` closes. On an error `leaving` stays.
fn show_replacement(
    state: &WindowsState,
    anchor: &str,
    leaving: &str,
    has_window: impl Fn(&str) -> bool,
    can_wake: impl Fn(&str) -> bool,
    mut show: impl FnMut(&str) -> IdeResult<()>,
) -> IdeResult<()> {
    // AppKit shows the neighbour of a tab that moves to another native group. Decided once: a tab that
    // woke but could not be shown leaves no dormant tab behind.
    if cfg!(target_os = "macos")
        && state.groups.lock().group(leaving).is_some_and(|g| !g.members.iter().any(|m| state.is_dormant(m)))
    {
        return Ok(());
    }
    let mut tried = HashSet::new();
    let mut failed = None;
    loop {
        // Read again each time: the lock is not held while a tab wakes.
        let Some(group) = state.groups.lock().group(leaving).cloned() else { return Ok(()) };
        let another_shown = group.selected != leaving && has_window(&group.selected);
        if another_shown || group.members.iter().any(|m| m == anchor) {
            return Ok(());
        }
        let successors = successors_in_order(&group.members, leaving, &has_window, &can_wake);
        let Some(next) = successors.into_iter().find(|m| !tried.contains(m)) else {
            if let Some(error) = failed {
                return Err(error);
            }
            // Only tabs whose project is open in another window are left: no window would show them.
            for stale in group.members.iter().filter(|m| state.is_dormant(m)) {
                state.groups.lock().detach(stale);
                state.take_dormant(stale);
            }
            return Ok(());
        };
        let Err(error) = show(&next) else { return Ok(()) };
        // A tab whose folder is gone has left the group: it holds nothing up.
        if state.groups.lock().in_same_group(leaving, &next) {
            failed = Some(error);
        }
        tried.insert(next);
    }
}

struct JoinRollback {
    already_in_anchor_group: bool,
    previous_selected: Option<String>,
}

fn prepare_join(
    groups: &mut ide_workspace::window_groups::WindowGroups,
    anchor: &str,
    new_window: &str,
) -> IdeResult<JoinRollback> {
    let previous = groups.group(anchor).cloned();
    let already_in_anchor_group = previous.as_ref().is_some_and(|g| g.members.iter().any(|m| m == new_window));
    let previous_selected = previous.map(|g| g.selected);
    groups.join(anchor, new_window)?;
    Ok(JoinRollback { already_in_anchor_group, previous_selected })
}

fn rollback_join(
    groups: &mut ide_workspace::window_groups::WindowGroups,
    anchor: &str,
    member: &str,
    rollback: &JoinRollback,
) -> bool {
    let mut reverted = false;
    if !rollback.already_in_anchor_group {
        reverted |= groups.detach(member).is_some();
    }
    if let Some(selected) = &rollback.previous_selected
        && groups.group(anchor).is_some_and(|g| g.selected != *selected)
    {
        reverted |= groups.select(anchor, selected).is_ok();
    }
    reverted
}

pub async fn merge(app: &AppHandle, caller: &str) -> IdeResult<()> {
    let all_windows = windows::project_window_labels(app);
    let members =
        ide_workspace::window_groups::merge_candidates(&all_windows, caller, |label| is_project_window(app, label));
    if members.len() < 2 || !members.iter().any(|label| label == caller) {
        return Err(IdeError::invalid("Open at least two project windows to create a window group"));
    }
    // Windows in full screen, or already leaving it (another Merge All, the user): an `entered`
    // left over from a failed entry is neither, so it cannot hold Merge All up.
    #[cfg(target_os = "macos")]
    let leaving: Vec<_> = {
        let windows: Vec<_> = members.iter().filter_map(|label| app.get_webview_window(label)).collect();
        let states = crate::titlebar::fullscreen_states(&windows).map_err(|e| IdeError::internal(e.to_string()))?;
        windows
            .into_iter()
            .zip(states)
            .filter(|(w, (_, leaving))| *leaving || w.is_fullscreen().unwrap_or(false))
            .map(|(w, _)| w)
            .collect()
    };
    // Native fullscreen puts each window in a separate Space; leave it before grouping.
    for label in &members {
        if let Some(window) = app.get_webview_window(label) {
            window.set_fullscreen(false).map_err(|e| IdeError::internal(e.to_string()))?;
        }
    }
    // Leaving full screen animates after `set_fullscreen` returns, and moving tabs into a window
    // still leaving it raises an Objective-C exception that aborts the app.
    #[cfg(target_os = "macos")]
    if !leaving.is_empty() {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while crate::titlebar::fullscreen_states(&leaving)
            .map_err(|e| IdeError::internal(e.to_string()))?
            .iter()
            .any(|(entered, _)| *entered)
        {
            if std::time::Instant::now() >= deadline {
                return Err(IdeError::invalid("Project windows are still leaving full screen"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        // Project windows may have opened or closed while waiting.
        let now = windows::project_window_labels(app);
        let now = ide_workspace::window_groups::merge_candidates(&now, caller, |label| is_project_window(app, label));
        if now.iter().collect::<HashSet<_>>() != members.iter().collect::<HashSet<_>>() {
            return Err(IdeError::invalid("Project windows changed while leaving full screen"));
        }
    }
    // If a member is currently grouped with a window outside `members` (e.g. a non-project
    // window), separate it from that native/frame group before merging.
    let state = app.state::<WindowsState>();
    let member_set: HashSet<&str> = members.iter().map(String::as_str).collect();
    // Each survivor is paired with the selected member it replaces on screen.
    let (split_members, leftover_survivors): (Vec<String>, Vec<(String, String)>) = {
        let groups = state.groups.lock();
        let mut split = Vec::new();
        let mut survivors = Vec::new();
        for group in groups.groups() {
            let has_in = group.members.iter().any(|m| member_set.contains(m.as_str()));
            let has_out = group.members.iter().any(|m| !member_set.contains(m.as_str()));
            if has_in && has_out {
                for m in &group.members {
                    if member_set.contains(m.as_str()) {
                        split.push(m.clone());
                    }
                }
                if member_set.contains(group.selected.as_str())
                    && let Some(survivor) = group.members.iter().find(|m| !member_set.contains(m.as_str()))
                {
                    survivors.push((survivor.clone(), group.selected.clone()));
                }
            }
        }
        (split, survivors)
    };
    #[cfg(target_os = "macos")]
    {
        let _ = &leftover_survivors;
        for label in &split_members {
            if let Some(window) = app.get_webview_window(label) {
                crate::macos::move_tab_to_new_window(&window).map_err(|e| IdeError::internal(e.to_string()))?;
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = &split_members;
        for (label, replaced) in &leftover_survivors {
            if let Some(window) = app.get_webview_window(label) {
                #[cfg(windows)]
                if let Some(from) = app.get_webview_window(replaced) {
                    frames::align_hidden_fullscreen(&from, &window);
                }
                #[cfg(not(windows))]
                let _ = replaced;
                let _ = window.show();
            }
        }
    }
    // Dormant tabs of the groups being merged stay in the new group.
    let dormant_extras: Vec<String> = {
        let groups = state.groups.lock();
        let mut extras = Vec::new();
        for group in groups.groups() {
            if group.members.iter().any(|m| member_set.contains(m.as_str())) {
                for m in &group.members {
                    if state.is_dormant(m) && !member_set.contains(m.as_str()) && !extras.iter().any(|e| e == m) {
                        extras.push(m.clone());
                    }
                }
            }
        }
        extras
    };
    let mut merged = members;
    merged.extend(dormant_extras);
    state.groups.lock().merge(merged, caller)?;
    let result = select(app, caller, caller);
    changed(app);
    result
}

#[cfg(target_os = "macos")]
static DEFERRED_DETACH: parking_lot::Mutex<Vec<String>> = parking_lot::Mutex::new(Vec::new());

pub fn detach(app: &AppHandle, caller: &str) -> IdeResult<()> {
    let err = |e: tauri::Error| IdeError::internal(e.to_string());
    let state = app.state::<WindowsState>();
    if let Some(dormant) = state.dormant(caller) {
        let woken = windows::reopen_saved_window(app, &dormant.path)?;
        let next = state.groups.lock().detach(caller);
        state.take_dormant(caller);
        let next = match next {
            Some(next_label) if state.is_dormant(&next_label) => {
                wake_dormant_successor(app, &next_label).map(|w| w.label().to_owned())
            }
            other => other,
        };
        if let Some(next_label) = next
            && let Some(next_win) = app.get_webview_window(&next_label)
            && state.groups.lock().group(next_win.label()).is_some()
        {
            let _ = select(app, next_win.label(), next_win.label());
        }
        if let Some(window) = woken {
            windows::focus(&window);
        }
        changed(app);
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if state.groups.lock().group(caller).is_some()
        && app.get_webview_window(caller).is_some_and(|w| crate::macos::fullscreen_in_background(&w))
    {
        DEFERRED_DETACH.lock().push(caller.to_owned());
        return Ok(());
    }
    let Some(next) = state.groups.lock().detach(caller) else {
        changed(app);
        return Ok(());
    };
    let next = if state.is_dormant(&next) {
        wake_dormant_successor(app, &next).map(|w| w.label().to_owned())
    } else {
        Some(next)
    };
    let window = app.get_webview_window(caller);
    // A tab moved out of a fullscreen group stays fullscreen in a Space of its own.
    #[cfg(target_os = "macos")]
    if let Some(window) = &window {
        crate::macos::move_tab_to_new_window(window).map_err(err)?;
    }
    if let Some(next) = next.as_deref().and_then(|label| app.get_webview_window(label)) {
        #[cfg(target_os = "macos")]
        if state.groups.lock().group(next.label()).is_some() {
            select(app, next.label(), next.label())?;
        }
        #[cfg(windows)]
        if let Some(from) = &window {
            frames::align_hidden_fullscreen(from, &next);
        }
        #[cfg(not(target_os = "macos"))]
        next.show().map_err(err)?;
    }
    if let Some(window) = window {
        if !window.is_fullscreen().map_err(err)?
            && let Ok(position) = window.outer_position()
        {
            let _ = window.set_position(tauri::PhysicalPosition::new(position.x + 32, position.y + 32));
        }
        windows::focus(&window);
    }
    changed(app);
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn detach_deferred(app: &AppHandle) {
    let labels = std::mem::take(&mut *DEFERRED_DETACH.lock());
    if labels.is_empty() {
        return;
    }
    let app = app.clone();
    // Called from the focus event on the main thread; leaving full screen animates on that
    // thread, so wait for it on a blocking thread instead.
    tauri::async_runtime::spawn_blocking(move || {
        for label in labels {
            leave_fullscreen_before_close(&app, &label);
            let _ = detach(&app, &label);
        }
    });
}

async fn wake_next_dormant(app: AppHandle, first: String, _guard: SuccessorWakeGuard) {
    let state = app.state::<WindowsState>();
    let mut current = first;
    let mut tried = HashSet::new();
    loop {
        if state.quitting() {
            return;
        }
        let Some(dormant) = state.dormant(&current) else {
            return;
        };
        tried.insert(current.clone());
        match windows::wake_dormant_window(&app, &dormant.path, false) {
            Ok(Some(window)) => {
                state.mark_skip_auto_merge(window.label());
                let accepted = {
                    let mut groups = state.groups.lock();
                    if state.quitting() || state.dormant(&current).is_none() {
                        false
                    } else if groups.group(&current).is_some() {
                        if groups.replace_member(&current, window.label()) {
                            state.take_dormant(&current);
                            true
                        } else {
                            false
                        }
                    } else {
                        state.take_dormant(&current).is_some()
                    }
                };
                if !accepted {
                    state.take_skip_auto_merge(window.label());
                    let _ = window.close();
                    return;
                }
                windows::focus(&window);
                changed(&app);
                let _ = persist(&app).await;
                return;
            }
            Ok(None) => {}
            Err(err) => {
                tracing::warn!(label = %current, error = %err.message, "cannot wake dormant window");
                match next_untried_dormant(&state, &current, &tried) {
                    Some(next) => {
                        current = next;
                        continue;
                    }
                    None => return,
                }
            }
        }
        let group_members = state.groups.lock().group(&current).map(|group| group.members.clone()).unwrap_or_default();
        let next = {
            let mut groups = state.groups.lock();
            let next = groups.detach(&current);
            state.take_dormant(&current);
            next
        };
        changed(&app);
        let _ = persist(&app).await;
        match next {
            Some(next_label) if state.is_dormant(&next_label) && !tried.contains(&next_label) => {
                current = next_label;
                continue;
            }
            Some(next_label) if state.is_dormant(&next_label) => {}
            Some(next_label) => {
                if let Some(window) = app.get_webview_window(&next_label) {
                    windows::focus(&window);
                }
                return;
            }
            None => {}
        }
        match next_untried_dormant_in(&group_members, &state, &tried) {
            Some(next) => current = next,
            None => return,
        }
    }
}

/// Whether a window group must leave full screen before a tab moves out of it: a member is in
/// native full screen, or a member's full-screen transition (`(entered, leaving)` from
/// `titlebar::fullscreen_states`) is still running.
#[cfg(target_os = "macos")]
fn group_in_fullscreen(is_fullscreen: &[bool], states: &[(bool, bool)]) -> bool {
    is_fullscreen.iter().any(|f| *f) || states.iter().any(|(entered, _)| *entered)
}

/// macOS: leaves full screen before `caller` is moved out of its tab group. Moving a tab out of
/// a full-screen group and destroying its window during AppKit's full-screen transition crashes
/// WebKit's display link (SIGSEGV) or leaves the window behind as a blank zombie (Destroyed
/// fires, the NSWindow stays). Leaving full screen first (as `merge` does) and waiting for the
/// transition to finish avoids both.
#[cfg(target_os = "macos")]
fn leave_fullscreen_before_close(app: &AppHandle, caller: &str) {
    let state = app.state::<WindowsState>();
    let (labels, selected) = {
        let groups = state.groups.lock();
        match groups.group(caller) {
            Some(group) => (group.members.clone(), group.selected.clone()),
            None => (vec![caller.to_owned()], caller.to_owned()),
        }
    };
    let windows: Vec<WebviewWindow> = labels.iter().filter_map(|l| app.get_webview_window(l)).collect();
    let fullscreen: Vec<bool> = windows.iter().map(|w| w.is_fullscreen().unwrap_or(false)).collect();
    let states = crate::titlebar::fullscreen_states(&windows).unwrap_or_default();
    if !group_in_fullscreen(&fullscreen, &states) {
        return;
    }
    // A full-screen group is full screen as a whole and AppKit only shows its selected tab:
    // toggling every member would leave and re-enter full screen, so leave through the shown tab.
    let Some(target) = app.get_webview_window(&selected).or_else(|| windows.first().cloned()) else {
        return;
    };
    let _ = target.set_fullscreen(false);
    // Leaving full screen animates after `set_fullscreen` returns.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        let Ok(states) = crate::titlebar::fullscreen_states(&windows) else { return };
        if !group_in_fullscreen(&[], &states) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// Leaves `caller`'s window group when closing its project (e.g. returning to Welcome).
/// A whole-window close (OS Close Window button) closes dormant siblings along with the window
/// instead of waking one; File -> Close Project detaches normally so a dormant sibling wakes.
pub fn leave_on_project_close(app: &AppHandle, caller: &str) {
    let state = app.state::<WindowsState>();
    #[cfg(target_os = "macos")]
    leave_fullscreen_before_close(app, caller);
    if !state.quitting() && state.is_whole_window_close(caller) {
        let mut groups = state.groups.lock();
        if let Some(group) = groups.group(caller).cloned() {
            let has_other_live = group
                .members
                .iter()
                .any(|m| m != caller && !state.is_dormant(m) && app.get_webview_window(m).is_some());
            if !has_other_live {
                for member in &group.members {
                    if member != caller && state.is_dormant(member) {
                        groups.detach(member);
                        state.take_dormant(member);
                    }
                }
                groups.detach(caller);
                drop(groups);
                changed(app);
                return;
            }
        }
    }
    let _ = detach(app, caller);
}

pub fn destroyed(app: &AppHandle, caller: &str) {
    let Some(state) = app.try_state::<WindowsState>() else { return };
    state.clear_backgrounded(caller);
    // A hibernated tab already became dormant: nothing is left to select or persist.
    if state.take_hibernating(caller) {
        return;
    }
    let whole_window_close = !state.quitting() && state.is_whole_window_close(caller);
    let next = {
        let mut groups = state.groups.lock();
        if whole_window_close
            && let Some(group) = groups.group(caller).cloned()
            && !group.members.iter().any(|m| m != caller && !state.is_dormant(m) && app.get_webview_window(m).is_some())
        {
            for member in &group.members {
                if member != caller && state.is_dormant(member) {
                    groups.detach(member);
                    state.take_dormant(member);
                }
            }
            groups.detach(caller);
            None
        } else {
            groups.detach(caller)
        }
    };
    let completed_batch = {
        let mut batch = state.tab_closes.lock();
        if let Some(b) = batch.as_mut()
            && b.pending.remove(caller)
            && b.pending.is_empty()
        {
            batch.take()
        } else {
            None
        }
    };
    let batch_done_keep = completed_batch.as_ref().map(|b| b.keep.clone());
    let batch_done_dormant = completed_batch.map(|b| b.dormant).unwrap_or_default();
    if !batch_done_dormant.is_empty() {
        let mut groups = state.groups.lock();
        for label in &batch_done_dormant {
            groups.detach(label);
            state.take_dormant(label);
        }
        drop(groups);
        changed(app);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = persist(&app).await;
        });
    }
    let next_closing = next.as_deref().is_some_and(|label| state.is_closing(label));
    let more_closing = state.has_other_pending_closes(caller);
    if !state.quitting() {
        if let Some(keep) = batch_done_keep {
            if let Some(window) = app.get_webview_window(&keep)
                && !window.is_focused().unwrap_or(false)
            {
                windows::focus(&window);
            }
        } else if !next_closing && let Some(next_label) = next.as_deref() {
            if state.is_dormant(next_label) {
                let guard = SuccessorWakeGuard::new(app.clone());
                tauri::async_runtime::spawn(wake_next_dormant(app.clone(), next_label.to_owned(), guard));
            } else if let Some(window) = app.get_webview_window(next_label) {
                windows::focus(&window);
            }
        }
        if !more_closing {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = persist(&app).await;
            });
        }
    }
    if !next_closing || !more_closing {
        changed(app);
    }
}

/// Closes the project tab `label`, a dormant one included.
pub fn close(app: &AppHandle, label: &str) -> IdeResult<()> {
    let state = app.state::<WindowsState>();
    if state.is_dormant(label) {
        state.groups.lock().detach(label);
        state.take_dormant(label);
        changed(app);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = persist(&app).await;
        });
        return Ok(());
    }
    let window = app.get_webview_window(label).ok_or_else(|| IdeError::not_found("Window closed"))?;
    state.mark_single_tab_close(label);
    let result = window.close().map_err(|err| IdeError::internal(err.to_string()));
    if result.is_err() {
        state.close_settled(label);
    }
    result
}

/// Tabs closing together in a batch (Close Other / Left / Right Tabs), keeping `keep`.
pub struct TabCloses {
    pub(crate) keep: String,
    pub(crate) pending: HashSet<String>,
    /// Dormant members closed with the batch; removed only once every live target finished.
    pub(crate) dormant: Vec<String>,
}

impl TabCloses {
    pub(crate) fn contains(&self, label: &str) -> bool {
        self.pending.contains(label)
    }

    pub(crate) fn has_other(&self, exclude: &str) -> bool {
        self.pending.iter().any(|l| l != exclude)
    }
}

/// Closes `labels` in parallel without flipping tabs; any tab that needs a confirmation prompt
/// acquires the prompt turn and raises itself, and `keep` stays selected when the batch finishes.
pub fn close_tabs(app: &AppHandle, caller: &str, keep: &str, labels: Vec<String>) -> IdeResult<()> {
    let state = app.state::<WindowsState>();
    let members = state
        .groups
        .lock()
        .group(caller)
        .map(|g| g.members.clone())
        .ok_or_else(|| IdeError::not_found("This window is not grouped"))?;
    if !members.iter().any(|m| m == keep) {
        return Err(IdeError::invalid("The window is not in this group"));
    }
    let woken_keep = state.is_dormant(keep);
    let live_keep = if woken_keep {
        match wake_dormant_in_place(app, keep, false, false)? {
            Some(window) => {
                let label = window.label().to_owned();
                windows::focus(&window);
                label
            }
            None => {
                state.groups.lock().detach(keep);
                state.take_dormant(keep);
                changed(app);
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = persist(&app).await;
                });
                return Err(IdeError::not_found("Project folder no longer exists"));
            }
        }
    } else {
        keep.to_owned()
    };
    let members = state
        .groups
        .lock()
        .group(caller)
        .map(|g| g.members.clone())
        .ok_or_else(|| IdeError::not_found("This window is not grouped"))?;
    if !members.iter().any(|m| m == &live_keep) {
        return Err(IdeError::invalid("The window is not in this group"));
    }
    let targets: Vec<String> = members.into_iter().filter(|m| m != &live_keep && labels.contains(m)).collect();
    if targets.is_empty() {
        if woken_keep && let Some(window) = app.get_webview_window(&live_keep) {
            windows::focus(&window);
        }
        return Ok(());
    }
    let mut dormant_targets = Vec::new();
    let mut live_targets = Vec::new();
    for label in targets {
        if state.is_dormant(&label) {
            dormant_targets.push(label);
        } else {
            live_targets.push(label);
        }
    }
    if live_targets.is_empty() {
        if !dormant_targets.is_empty() {
            let mut groups = state.groups.lock();
            for label in &dormant_targets {
                groups.detach(label);
                state.take_dormant(label);
            }
            drop(groups);
            changed(app);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = persist(&app).await;
            });
        }
        if woken_keep && let Some(window) = app.get_webview_window(&live_keep) {
            windows::focus(&window);
        }
        return Ok(());
    }
    let pending: HashSet<String> = live_targets.iter().cloned().collect();
    *state.tab_closes.lock() = Some(TabCloses { keep: live_keep.clone(), pending, dormant: dormant_targets });
    // Pre-register every target before invoking `close()` so early responders see the full cohort.
    for label in &live_targets {
        state.close_requested(label);
    }
    let mut any_sent = false;
    for label in live_targets {
        if let Some(window) = app.get_webview_window(&label)
            && window.close().is_ok()
        {
            any_sent = true;
            continue;
        }
        if let Some(b) = state.tab_closes.lock().as_mut() {
            b.pending.remove(&label);
        }
        state.close_settled(&label);
    }
    if !any_sent {
        *state.tab_closes.lock() = None;
        if let Some(window) = app.get_webview_window(&live_keep) {
            windows::focus(&window);
        }
    }
    Ok(())
}

/// The closing tab stayed open (either its prompt was cancelled or it returned to Welcome).
pub fn cancel_close(app: &AppHandle, caller: &str) {
    let state = app.state::<WindowsState>();
    let cancelled_batch = {
        let mut batch = state.tab_closes.lock();
        if batch.as_ref().is_some_and(|b| b.pending.contains(caller)) { batch.take() } else { None }
    };
    if let Some(batch) = cancelled_batch {
        // A vetoed Close Other/Left/Right Tabs leaves the remaining tabs open too.
        state.abort_batch(batch.pending.into_iter().filter(|l| l != caller));
        state.close_settled(caller);
        return;
    }
    state.close_settled(caller);
    if !state.has_other_pending_closes(caller) && !state.quitting() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = persist(&app).await;
        });
    }
}

/// Waits for the caller's interactive prompt turn in a parallel batch close and brings it forward.
/// Returns `false` if the batch was cancelled while waiting (the caller should stay open quietly).
pub async fn begin_prompt(app: &AppHandle, window: &WebviewWindow) -> bool {
    let label = window.label();
    let state = app.state::<WindowsState>();
    loop {
        let notified = state.close_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        match state.try_acquire_prompt(label) {
            Ok(true) => {
                windows::focus(window);
                return true;
            }
            Ok(false) => {
                notified.await;
            }
            Err(()) => {
                state.take_aborted(label);
                return false;
            }
        }
    }
}

pub fn end_prompt(app: &AppHandle, caller: &str) {
    app.state::<WindowsState>().release_prompt(caller);
}

/// Coordinates the final hide/destroy step across windows closing together.
/// Returns `false` if the batch was cancelled while waiting (the caller must stay open).
pub async fn ready_to_close(app: &AppHandle, window: &WebviewWindow) -> bool {
    let label = window.label();
    let state = app.state::<WindowsState>();
    if !state.mark_ready(label) {
        return false;
    }

    const BARRIER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
    const POLL_STEP: std::time::Duration = std::time::Duration::from_millis(250);
    let mut waited_idle = std::time::Duration::ZERO;
    let mut last_tick = std::time::Instant::now();

    loop {
        let notified = state.close_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        if state.take_aborted(label) {
            return false;
        }

        let (cohort, keep_label) = close_cohort(app, &state, label);
        let any_undecided =
            cohort.iter().any(|peer| peer != label && app.get_webview_window(peer).is_some() && !state.is_ready(peer));

        if !any_undecided {
            finish_cohort_visuals(app, &state, label, &cohort, keep_label.as_deref());
            state.close_notify.notify_waiters();
            return true;
        }

        match tokio::time::timeout(POLL_STEP, notified).await {
            Ok(()) => {
                waited_idle = std::time::Duration::ZERO;
                last_tick = std::time::Instant::now();
            }
            Err(_) => {
                // Never time out while another tab is waiting on the user's answer to a dialog.
                if state.has_prompt_holder() {
                    waited_idle = std::time::Duration::ZERO;
                } else {
                    waited_idle += last_tick.elapsed();
                    if waited_idle >= BARRIER_TIMEOUT {
                        let single = vec![label.to_owned()];
                        if !state.claim_hide(&single).is_empty() && state.groups.lock().group(label).is_none() {
                            windows::hide_windows(vec![window.clone()]);
                        }
                        return true;
                    }
                }
                last_tick = std::time::Instant::now();
            }
        }
    }
}

fn close_cohort(app: &AppHandle, state: &WindowsState, label: &str) -> (Vec<String>, Option<String>) {
    if state.quitting() {
        let pending = state.pending_closes();
        let mut cohort: Vec<String> = windows::project_window_labels(app)
            .into_iter()
            .filter(|l| l == label || pending.iter().any(|p| p == l))
            .collect();
        if !cohort.iter().any(|l| l == label) {
            cohort.push(label.to_owned());
        }
        return (cohort, None);
    }
    if let Some((keep, pending)) = state
        .tab_closes
        .lock()
        .as_ref()
        .filter(|b| b.pending.contains(label))
        .map(|b| (b.keep.clone(), b.pending.iter().cloned().collect::<Vec<_>>()))
    {
        return (pending, Some(keep));
    }
    let pending = state.pending_closes();
    let group_members = state.groups.lock().group(label).map(|g| g.members.clone());
    if let Some(members) = group_members {
        let mut cohort: Vec<String> =
            members.into_iter().filter(|m| m == label || pending.iter().any(|p| p == m)).collect();
        if !cohort.iter().any(|l| l == label) {
            cohort.push(label.to_owned());
        }
        return (cohort, None);
    }
    (vec![label.to_owned()], None)
}

/// Applies the visual transition once every peer in `cohort` is ready to close:
/// - Whole closing window or whole closing tab group (or quit): hide all of them in a single frame.
/// - Partial tab group close (Close Other Tabs, single tab close, or keeper returning to Welcome):
///   ensure a surviving tab is selected so the closing tabs tear down invisibly behind it.
fn finish_cohort_visuals(
    app: &AppHandle,
    state: &WindowsState,
    label: &str,
    cohort: &[String],
    keep_label: Option<&str>,
) {
    if state.quitting() {
        let to_hide = state.claim_hide(cohort);
        let windows: Vec<_> = to_hide.into_iter().filter_map(|l| app.get_webview_window(&l)).collect();
        windows::hide_windows(windows);
        return;
    }
    let group_snapshot = state.groups.lock().group(label).cloned();
    if let Some(group) = group_snapshot {
        let cohort_set: HashSet<&str> = cohort.iter().map(String::as_str).collect();
        let has_window = |m: &str| app.get_webview_window(m).is_some();
        let survivors = successors_in_order(
            &group.members,
            label,
            |m| !cohort_set.contains(m) && has_window(m),
            |m| !cohort_set.contains(m) && state.is_dormant(m),
        );
        let has_live_survivor = survivors.first().is_some_and(|m| has_window(m));
        let whole_window_close = cohort.iter().all(|m| state.is_whole_window_close(m));
        if !has_live_survivor && !survivors.is_empty() && !whole_window_close {
            // Closing the last live window of a group that still has dormant tabs: wake a dormant
            // sibling in place before hiding the closing windows, so a live window stays on screen.
            let mut ordered = survivors;
            if let Some(keep) = ordered.iter().position(|m| Some(m.as_str()) == keep_label) {
                ordered[..=keep].rotate_right(1);
            }
            let mut woken = None;
            for candidate in &ordered {
                if state.is_dormant(candidate)
                    && let Some(window) = wake_dormant_successor(app, candidate)
                {
                    woken = Some(window);
                    break;
                }
            }
            if let Some(window) = woken {
                windows::focus(&window);
            }
            let closing_live: Vec<String> = group
                .members
                .iter()
                .filter(|m| cohort_set.contains(m.as_str()) && app.get_webview_window(m).is_some())
                .cloned()
                .collect();
            let to_hide = state.claim_hide(&closing_live);
            let windows: Vec<_> = to_hide.into_iter().filter_map(|l| app.get_webview_window(&l)).collect();
            windows::hide_windows(windows);
        } else {
            let all_closing = group
                .members
                .iter()
                .filter(|m| app.get_webview_window(m).is_some())
                .all(|m| cohort_set.contains(m.as_str()));
            if all_closing {
                let live_members: Vec<String> =
                    group.members.iter().filter(|m| app.get_webview_window(m).is_some()).cloned().collect();
                let to_hide = state.claim_hide(&live_members);
                let windows: Vec<_> = to_hide.into_iter().filter_map(|l| app.get_webview_window(&l)).collect();
                windows::hide_windows(windows);
            } else {
                let survivor = keep_label
                    .filter(|k| !cohort_set.contains(*k))
                    .map(str::to_owned)
                    .or_else(|| survivors.into_iter().next());
                // Only switch tabs if the currently visible tab is one of the closing ones.
                if cohort_set.contains(group.selected.as_str())
                    && let Some(survivor) = survivor
                    && !state.claim_hide(cohort).is_empty()
                    && let Some(window) = app.get_webview_window(&survivor)
                {
                    windows::focus(&window);
                }
            }
        }
    } else {
        let to_hide = state.claim_hide(cohort);
        let windows: Vec<_> = to_hide.into_iter().filter_map(|l| app.get_webview_window(&l)).collect();
        windows::hide_windows(windows);
    }
}

/// Window labels in creation order: `main`, then `project-1`, `project-2`, ….
fn labels_in_order(app: &AppHandle) -> Vec<String> {
    let mut labels: Vec<String> = app.webview_windows().into_keys().collect();
    labels.sort_by_key(|l| (l != "main", l.rsplit('-').next().and_then(|n| n.parse::<u32>().ok()), l.clone()));
    labels
}

/// Saves the open project windows (groups and single windows) for "Reopen projects on startup".
/// Nothing is written while quitting, so the windows open at quit are the ones reopened.
pub async fn persist(app: &AppHandle) -> IdeResult<()> {
    let state = app.state::<WindowsState>();
    let mut previous = state.groups_persist.lock().await;
    if state.quitting() {
        return Ok(());
    }
    let host = app.state::<AppState>();
    let path = host.config_dir.join("window-groups.json");
    if previous.is_none() {
        *previous = Some(read_session(path.clone()).await);
    }
    let groups = state.groups.lock().groups().to_vec();
    let windows = labels_in_order(app);
    let project_of = |label: &str| {
        if let Some(dormant) = state.dormant(label) {
            return Some(dormant.path);
        }
        if let Some(path) = windows::window_project_path(app, label) {
            return Some(path);
        }
        // Taken its launch, not finished opening: keep the remote location or local folder.
        state.pending(label).and_then(|launch| {
            launch
                .remote
                .as_ref()
                .map(|remote| PathBuf::from(crate::remote_dev::remote_location(&remote.target, &remote.path)))
                .or_else(|| launch.project.clone().map(Into::into))
        })
    };
    let Some(saved) = ide_workspace::window_groups::session(&groups, &windows, project_of) else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = serde_json::to_vec(&saved).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(&path, &bytes).map(|_| ())
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// The saved session; empty when there is none or it can't be read.
async fn read_session(path: PathBuf) -> Vec<ide_workspace::window_groups::SavedWindows> {
    let read = tauri::async_runtime::spawn_blocking(move || match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    read.unwrap_or_else(|e| {
        tracing::warn!("cannot read the saved windows: {e}");
        Vec::new()
    })
}

pub async fn restore(app: &AppHandle, caller: &str) -> IdeResult<()> {
    if caller != "main" {
        return Ok(());
    }
    let state = app.state::<WindowsState>();
    let host = app.state::<AppState>();
    // A remote window has no local project. Leave the flag clear until this window has
    // one, so the call that runs once the connection is up can still restore its siblings.
    let Some(root) = windows::window_project_path(app, caller) else {
        return Ok(());
    };
    let reopen_last_project = match host.host.project(caller) {
        Ok(project) => project.settings.read_effective(|s| s.general.reopen_last_project),
        Err(_) => host.host.global_settings.read_effective(|s| s.general.reopen_last_project),
    };
    if !reopen_last_project || state.groups_restored.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let saved = {
        let mut previous = state.groups_persist.lock().await;
        if previous.is_none() {
            *previous = Some(read_session(host.config_dir.join("window-groups.json")).await);
        }
        previous.clone().unwrap_or_default()
    };
    // The caller's own group first (it already shows one of its projects), then every other
    // group and single window that was open at quit. Missing folders are skipped.
    let owns = |group: &ide_workspace::window_groups::SavedWindows| {
        group.projects.iter().any(|path| windows::same_saved_project(path, &root))
    };
    let order = saved.iter().filter(|group| owns(group)).chain(saved.iter().filter(|group| !owns(group)));
    let merge_all = open_in_tab_enabled(app);
    let can_wake = |path: &std::path::Path| windows::saved_project_launch(path).is_some();
    let mut restored = Vec::new();
    for group in order {
        let group_owns_caller = owns(group);
        // The caller's group, and every group once all are merged into it, has a window on screen
        // already: its other tabs wait as dormant tabs. A group shown on its own opens its selected
        // tab, or the first one left when that folder is gone.
        let shown_path = if merge_all || group_owns_caller {
            None
        } else {
            group
                .projects
                .get(group.selected)
                .filter(|p| can_wake(p))
                .or_else(|| group.projects.iter().find(|p| can_wake(p)))
        };
        let mut labels = Vec::new();
        let mut selected = None;
        let selected_path = group.projects.get(group.selected);
        for path in &group.projects {
            let is_caller = windows::same_saved_project(path, &root);
            let label = if is_caller {
                Some(caller.to_owned())
            } else if shown_path == Some(path) {
                match windows::reopen_saved_window(app, path) {
                    Ok(Some(w)) => Some(w.label().to_owned()),
                    Ok(None) => None,
                    Err(e) => {
                        tracing::warn!("cannot reopen {}: {e}", path.display());
                        None
                    }
                }
            } else if let Some(w) = windows::find_project_window(app, path) {
                Some(w.label().to_owned())
            } else if can_wake(path) {
                Some(state.insert_dormant(dormant_tab_from_path(app, path)))
            } else {
                None
            };
            if let Some(label) = label {
                if selected_path == Some(path) {
                    selected = Some(label.clone());
                }
                labels.push(label);
            }
        }
        if !labels.is_empty() {
            restored.push((labels, selected));
        }
    }
    for group in ide_workspace::window_groups::plan_restore(&restored, caller, merge_all) {
        // Merge anchored on a live window so the saved selected tab can be woken on top of it.
        let active = if state.is_dormant(&group.selected) {
            group
                .members
                .iter()
                .find(|m| !state.is_dormant(m) && app.get_webview_window(m).is_some())
                .cloned()
                .unwrap_or_else(|| caller.to_owned())
        } else {
            group.selected.clone()
        };
        state.groups.lock().merge(group.members.clone(), &active)?;
        let selected_label = if state.is_dormant(&group.selected) {
            select_returning_label(app, &active, &group.selected, false)
                .or_else(|_| select_returning_label(app, &active, &active, false))?
        } else {
            select_returning_label(app, &active, &active, false)?
        };
        if let Some(current_group) = state.groups.lock().group(&selected_label).cloned() {
            for member in &current_group.members {
                if member != &selected_label && app.get_webview_window(member).is_some() {
                    state.mark_backgrounded(member);
                }
            }
        }
    }
    changed(app);
    persist(app).await?;
    Ok(())
}

/// Whether the project tab `label` may be hibernated: a background tab of a group with a local
/// project, and nothing in it that closing the window would lose or interrupt.
pub fn can_hibernate(app: &AppHandle, label: &str) -> Result<(), &'static str> {
    let state = app.state::<WindowsState>();
    if state.quitting() || state.is_closing(label) {
        return Err("Window is closing");
    }
    let Some(group) = state.groups.lock().group(label).cloned() else {
        return Err("This tab is not in a window group");
    };
    if group.selected == label {
        return Err("Cannot hibernate the active tab");
    }
    if state.is_dormant(label) {
        return Err("Tab is already hibernated");
    }
    if app.get_webview_window(label).is_none() {
        return Err("Window is not open");
    }
    let host = app.state::<AppState>();
    if host.remote_dev.get(label).is_some() {
        return Err("Cannot hibernate a remote project tab");
    }
    let Ok(project) = host.project(label) else {
        return Err("No local project open");
    };
    if project.light {
        return Err("Cannot hibernate a lightweight editor tab");
    }
    if project.views.windows().len() > 1 {
        return Err("Project is open in another view");
    }
    // A hidden auxiliary window (a Settings window kept for reuse) does not depend on this one.
    let has_aux = app
        .webview_windows()
        .iter()
        .any(|(w, window)| windows::auxiliary_parent(w) == Some(label) && window.is_visible().unwrap_or(true));
    if has_aux {
        return Err("Project has open auxiliary windows");
    }
    if project.documents.open_documents().into_iter().any(|id| project.documents.is_dirty(id).unwrap_or(false)) {
        return Err("Project has unsaved changes");
    }
    if state.is_hibernation_blocked(label) {
        return Err("Project has unsaved page state or an open dialog");
    }
    let term_key = host.terminal_key(label);
    if !host.terminals.list_key(&term_key, label).is_empty() {
        return Err("Project has an open terminal session");
    }
    if !host.processes.running_in(&project.root).is_empty() {
        return Err("Project has running tasks");
    }
    if !host.debugger.sessions(Some(label)).is_empty() || host.debugger.has_live_under(&project.root) {
        return Err("Project has an active debug session");
    }
    if project.agents.has_live_work() {
        return Err("Project has an active agent task");
    }
    Ok(())
}

/// Closes the window of background tab `label` and keeps its project as a dormant tab of the group.
pub fn hibernate(app: &AppHandle, label: &str) -> IdeResult<()> {
    if let Err(reason) = can_hibernate(app, label) {
        return Err(IdeError::invalid(reason));
    }
    let state = app.state::<WindowsState>();
    let host = app.state::<AppState>();
    let project = host.project(label).map_err(|_| IdeError::invalid("No local project open"))?;
    let window = app.get_webview_window(label).ok_or_else(|| IdeError::not_found("Window closed"))?;
    let dormant = windows::DormantTab {
        path: project.root.clone(),
        name: ide_host::ops::project::display_name(&project),
        remote_host: None,
    };
    let dormant_label = state.insert_dormant(dormant);
    if !state.groups.lock().replace_member(label, &dormant_label) {
        state.take_dormant(&dormant_label);
        return Err(IdeError::invalid("This tab is not in a window group"));
    }
    state.mark_hibernating(label);
    state.clear_backgrounded(label);
    if let Err(err) = window.destroy() {
        state.take_hibernating(label);
        state.groups.lock().replace_member(&dormant_label, label);
        state.take_dormant(&dormant_label);
        return Err(IdeError::internal(err.to_string()));
    }
    changed(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = persist(&app).await;
        ide_core::memory::release_free_pages_soon();
    });
    Ok(())
}

/// Hibernates background project tabs that were not focused for the configured idle time.
pub fn spawn_hibernation_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            let Some(state) = app.try_state::<WindowsState>() else { break };
            if state.quitting() {
                break;
            }
            let Some(host) = app.try_state::<AppState>() else { break };
            let (enabled, minutes) = {
                let general = &host.global_settings.effective().general;
                (general.hibernate_inactive_tabs, general.hibernate_inactive_tabs_minutes)
            };
            if !enabled {
                continue;
            }
            let min_idle = std::time::Duration::from_secs(u64::from(minutes.clamp(1, 1440)) * 60);
            for label in state.stale_background_tabs(min_idle) {
                match hibernate(&app, &label) {
                    Ok(()) => tracing::info!(label, "hibernated idle background project tab"),
                    Err(err) => tracing::debug!(label, reason = %err.message, "skipped tab hibernation"),
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{prepare_join, rollback_join};
    use ide_workspace::window_groups::WindowGroups;

    fn members(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| (*s).into()).collect()
    }

    #[test]
    fn rolling_back_a_join_removes_only_the_new_member_and_restores_selection() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b"]), "a").unwrap();
        let rollback = prepare_join(&mut groups, "b", "c").unwrap();

        assert!(rollback_join(&mut groups, "b", "c", &rollback));

        let group = groups.group("a").unwrap();
        assert_eq!(group.members, members(&["a", "b"]));
        assert_eq!(group.selected, "a");
    }

    #[test]
    fn rolling_back_the_second_member_dissolves_the_group() {
        let mut groups = WindowGroups::default();
        let rollback = prepare_join(&mut groups, "a", "b").unwrap();

        assert!(rollback_join(&mut groups, "a", "b", &rollback));

        assert!(groups.group("a").is_none());
    }

    #[test]
    fn rolling_back_a_duplicate_join_preserves_existing_group_and_selection() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b"]), "a").unwrap();
        let rollback = prepare_join(&mut groups, "b", "a").unwrap();

        assert!(rollback_join(&mut groups, "b", "a", &rollback));

        let group = groups.group("a").unwrap();
        assert_eq!(group.members, members(&["a", "b"]));
        assert_eq!(group.selected, "a");
    }

    #[test]
    fn a_tab_joining_another_group_first_shows_the_one_that_takes_its_place() {
        use super::{IdeError, show_replacement};
        use crate::windows::{DormantTab, WindowsState};

        // `~name` is dormant; `~open` has its project open in another window. Returns whether `c` may
        // leave, the tab its group shows, and how many tabs are still dormant once it has left.
        // A `broken` tab gets no window; a `stuck` one wakes but cannot be shown.
        let run_stuck = |tabs: &[&str], selected: &str, broken: &[&str], gone: &[&str], stuck: &[&str]| {
            let state = WindowsState::default();
            let labels = tabs
                .iter()
                .map(|tab| match tab.strip_prefix('~') {
                    Some(name) => {
                        state.insert_dormant(DormantTab { path: name.into(), name: name.into(), remote_host: None })
                    }
                    None => (*tab).to_owned(),
                })
                .collect();
            state.groups.lock().merge(labels, selected).unwrap();
            let result = show_replacement(
                &state,
                "a",
                "c",
                |label| !state.is_dormant(label),
                |label| state.dormant(label).is_some_and(|d| d.name != "open"),
                |label| {
                    let mut groups = state.groups.lock();
                    let shown = match state.dormant(label) {
                        Some(tab) if broken.contains(&tab.name.as_str()) => {
                            return Err(IdeError::internal("no window"));
                        }
                        Some(tab) => {
                            state.take_dormant(label);
                            if gone.contains(&tab.name.as_str()) {
                                groups.detach(label);
                                return Err(IdeError::not_found("folder gone"));
                            }
                            assert!(groups.replace_member(label, &tab.name));
                            tab.name
                        }
                        None => label.to_owned(),
                    };
                    if stuck.contains(&shown.as_str()) {
                        return Err(IdeError::internal("not shown"));
                    }
                    groups.select("c", &shown).map(|_| ())
                },
            );
            let shown = state.groups.lock().group("c").map(|g| g.selected.clone());
            if result.is_ok() {
                let mut groups = state.groups.lock();
                prepare_join(&mut groups, "a", "c").unwrap();
                assert!(groups.in_same_group("a", "c"));
            }
            for (label, _) in state.dormant_entries() {
                assert!(state.groups.lock().group(&label).is_some(), "{label} is in no window: {tabs:?}");
            }
            (result.is_ok(), shown, state.dormant_count())
        };
        let run = |tabs: &[&str], selected: &str, broken: &[&str], gone: &[&str]| {
            run_stuck(tabs, selected, broken, gone, &[])
        };
        let shows = |label: &str, dormant| (true, Some(label.to_owned()), dormant);

        assert_eq!(run(&["c", "~b"], "c", &[], &[]), shows("b", 0));
        assert_eq!(run(&["c", "~b", "~d"], "c", &[], &[]), shows("b", 1));
        assert_eq!(run(&["c", "~b", "x"], "c", &[], &[]), shows("x", 1));
        assert_eq!(run(&["c", "x", "~b"], "x", &[], &[]), shows("x", 1));
        let live_only = if cfg!(target_os = "macos") { "c" } else { "x" };
        assert_eq!(run(&["c", "x"], "c", &[], &[]), shows(live_only, 0));
        // Already in the anchor's group.
        assert_eq!(run(&["a", "c", "~b"], "c", &[], &[]), shows("c", 1));
        // The folder is gone, or the window cannot be created.
        assert_eq!(run(&["c", "~b"], "c", &[], &["b"]), (true, None, 0));
        assert_eq!(run(&["c", "~b", "~d"], "c", &["b"], &[]), shows("d", 1));
        assert_eq!(run(&["c", "~b"], "c", &["b"], &[]), (false, Some("c".into()), 1));
        assert_eq!(run(&["c", "~b", "~d"], "c", &["b"], &["d"]), (false, Some("c".into()), 1));
        // The same order as closing `c`.
        assert_eq!(run(&["x", "c", "~b", "y"], "c", &[], &[]), shows("x", 1));
        assert_eq!(run(&["~x", "c", "~b", "~d"], "c", &["b"], &[]), shows("x", 2));
        // The tab woke but its window cannot be shown.
        assert_eq!(run_stuck(&["c", "~b"], "c", &[], &[], &["b"]), (false, Some("c".into()), 0));
        assert_eq!(run_stuck(&["c", "~b", "~d"], "c", &[], &[], &["b"]), shows("d", 0));
        // Open in another window: that window is left alone, and a tab nothing would show is dropped.
        assert_eq!(run(&["c", "~open"], "c", &[], &[]), (true, None, 0));
        assert_eq!(run(&["c", "~open", "~open"], "c", &[], &[]), (true, None, 0));
        assert_eq!(run(&["c", "~open", "~d"], "c", &[], &[]), shows("d", 1));
    }

    #[test]
    fn dormant_tab_metadata_and_windows_state_tracking() {
        use super::dormant_tab_from_path_with_name;
        use crate::windows::WindowsState;
        use std::path::Path;
        use std::time::Duration;

        let local = dormant_tab_from_path_with_name(Path::new("/projects/traffic-core"), None);
        assert_eq!(local.name, "traffic-core");
        assert_eq!(local.remote_host, None);
        let remote = dormant_tab_from_path_with_name(Path::new("ssh://box/home/me/traffic-core/"), None);
        assert_eq!(remote.name, "traffic-core");
        assert_eq!(remote.remote_host.as_deref(), Some("box"));

        let state = WindowsState::default();
        let dormant_label = state.insert_dormant(local);
        assert!(dormant_label.starts_with("dormant-"));
        assert_eq!(state.dormant_count(), 1);
        assert!(state.is_dormant(&dormant_label));
        assert_eq!(state.find_dormant_by_path(Path::new("/projects/traffic-core")), Some(dormant_label.clone()));
        assert!(state.take_dormant(&dormant_label).is_some());
        assert_eq!(state.dormant_count(), 0);
        assert!(!state.is_dormant(&dormant_label));

        state.mark_backgrounded("project-2");
        assert_eq!(state.stale_background_tabs(Duration::ZERO), vec!["project-2".to_string()]);
        // Marking again does not restart the idle time.
        state.mark_backgrounded("project-2");
        assert_eq!(state.stale_background_tabs(Duration::ZERO).len(), 1);
        assert!(state.stale_background_tabs(Duration::from_secs(60)).is_empty());
        state.clear_backgrounded("project-2");
        assert!(state.stale_background_tabs(Duration::ZERO).is_empty());

        state.mark_hibernating("project-2");
        assert!(state.take_hibernating("project-2"));
        assert!(!state.take_hibernating("project-2"));

        assert!(!state.is_hibernation_blocked("project-2"));
        state.set_hibernation_blocked("project-2", true);
        assert!(state.is_hibernation_blocked("project-2"));
        state.set_hibernation_blocked("project-2", true);
        state.set_hibernation_blocked("project-2", false);
        assert!(!state.is_hibernation_blocked("project-2"));

        // A removed window leaves none of the three behind.
        state.mark_backgrounded("project-3");
        state.mark_hibernating("project-3");
        state.set_hibernation_blocked("project-3", true);
        state.forget("project-3");
        assert!(state.stale_background_tabs(Duration::ZERO).is_empty());
        assert!(!state.take_hibernating("project-3"));
        assert!(!state.is_hibernation_blocked("project-3"));
    }

    #[test]
    fn renamed_project_name_is_preserved_in_dormant_tab() {
        use super::{dormant_custom_name, dormant_tab_from_path_with_name};
        use std::path::Path;

        let renamed = dormant_tab_from_path_with_name(Path::new("/projects/traffic-core"), Some("Payments".into()));
        assert_eq!(renamed.name, "Payments");
        let blank = dormant_tab_from_path_with_name(Path::new("/projects/traffic-core"), Some("  ".into()));
        assert_eq!(blank.name, "traffic-core");

        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join(".openidea")).unwrap();
        std::fs::write(project.path().join(".openidea/settings.toml"), "[general]\nprojectName = \"Payments\"\n")
            .unwrap();
        assert_eq!(dormant_custom_name(project.path(), Some("traffic-core".into())), Some("Payments".to_owned()));
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(dormant_custom_name(plain.path(), Some("Stale Recent".into())), Some("Stale Recent".to_owned()));
    }

    #[test]
    fn skip_auto_merge_is_consumed_once_and_forgotten() {
        use crate::windows::WindowsState;

        let state = WindowsState::default();
        assert!(!state.take_skip_auto_merge("project-1"));
        state.mark_skip_auto_merge("project-1");
        assert!(state.take_skip_auto_merge("project-1"));
        assert!(!state.take_skip_auto_merge("project-1"));
        state.mark_skip_auto_merge("project-1");
        state.forget("project-1");
        assert!(!state.take_skip_auto_merge("project-1"));
    }

    #[test]
    fn waking_successor_guard_tracks_nested_wakes() {
        use super::SuccessorWakeGuard;
        use crate::windows::WindowsState;

        let state = WindowsState::default();
        assert!(!state.is_waking_successor());
        {
            let _guard = SuccessorWakeGuard::new(&state);
            assert!(state.is_waking_successor());
            {
                let _nested = SuccessorWakeGuard::new(&state);
                assert!(state.is_waking_successor());
            }
            assert!(state.is_waking_successor());
        }
        assert!(!state.is_waking_successor());
    }

    #[test]
    fn whole_window_close_excludes_own_group_dormant_tabs_and_distinguishes_single_tab_close() {
        use crate::windows::{DormantTab, WindowsState};

        let state = WindowsState::default();
        let d1 = state.insert_dormant(DormantTab { path: "/tmp/p1".into(), name: "p1".into(), remote_host: None });
        let d2 = state.insert_dormant(DormantTab { path: "/tmp/p2".into(), name: "p2".into(), remote_host: None });
        let d3 = state.insert_dormant(DormantTab { path: "/tmp/p3".into(), name: "p3".into(), remote_host: None });
        state.groups.lock().merge(vec!["main".into(), d1, d2], "main").unwrap();
        state.groups.lock().merge(vec!["project-1".into(), d3], "project-1").unwrap();

        assert_eq!(state.dormant_count(), 3);
        assert_eq!(state.dormant_count_outside_group("main"), 1);
        assert_eq!(state.dormant_count_outside_group("project-1"), 2);

        // Before CloseRequested, neither whole-window nor single-tab close is active.
        assert!(!state.is_whole_window_close("main"));

        // OS close button: close_requested without mark_single_tab_close => whole-window close.
        state.close_requested("main");
        assert!(state.is_whole_window_close("main"));
        state.close_settled("main");
        assert!(!state.is_whole_window_close("main"));

        // Close Tab: mark_single_tab_close + close_requested => NOT a whole-window close.
        state.mark_single_tab_close("main");
        state.close_requested("main");
        assert!(!state.is_whole_window_close("main"));
        state.close_settled("main");
        assert!(!state.is_single_tab_close("main"));
    }

    #[test]
    fn select_events_skip_group_broadcast_for_live_tab_switches() {
        use super::{SelectEvents, select_events};

        // Switching between two already-live tabs changes no tab membership, order, title, or dormancy.
        assert_eq!(select_events(false, true, true), SelectEvents { groups_changed: false, fullscreen_changed: true });
        // Selecting the already-selected live tab emits neither broadcast.
        assert_eq!(
            select_events(false, false, true),
            SelectEvents { groups_changed: false, fullscreen_changed: false }
        );
        // Waking a dormant tab changes its label and dormancy state across all windows.
        assert_eq!(select_events(true, true, true), SelectEvents { groups_changed: true, fullscreen_changed: true });
        // A failed live switch rolled back without changing membership or fullscreen state.
        assert_eq!(
            select_events(false, true, false),
            SelectEvents { groups_changed: false, fullscreen_changed: false }
        );
        // Even if native selection failed after waking a dormant tab, membership still changed.
        assert_eq!(select_events(true, true, false), SelectEvents { groups_changed: true, fullscreen_changed: false });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_fullscreen_tab_group_leaves_fullscreen_before_a_tab_moves_out() {
        use super::group_in_fullscreen;

        // Desktop windows: nothing to leave.
        assert!(!group_in_fullscreen(&[false, false], &[(false, false), (false, false)]));
        // The anchor window is in full screen; the second tab reports no full-screen style bit.
        assert!(group_in_fullscreen(&[true, false], &[(true, false), (false, false)]));
        // Leaving full screen: the style bit is already clear but the transition still runs.
        assert!(group_in_fullscreen(&[false, false], &[(true, true), (false, false)]));
    }
}

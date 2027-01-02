//! Desktop bodies of the workspace and rename commands (`ide_host::ops::project`): after the shared
//! implementation they record the project and retitle the window.

use crate::state::AppState;
use ide_core::{IdeError, IdeResult};
use ide_host::ops::project::ProjectInfo;
use std::path::PathBuf;
use tauri::{Manager, Window};

pub(crate) async fn workspace_update(window: Window, name: String, projects: Vec<PathBuf>) -> IdeResult<ProjectInfo> {
    let host = window.state::<AppState>().host.clone();
    let label = window.label().to_owned();
    let info = tauri::async_runtime::spawn_blocking(move || {
        ide_host::ops::project::save_workspace(&host, &label, &name, projects)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;
    let state = window.state::<AppState>();
    let project = state.project(window.label())?;
    state.record_project(&project)?;
    let _ = window.set_title(&info.display_name);
    state.sink.emit(ide_core::IdeEvent::WindowGroupsChanged);
    Ok(info)
}

pub(crate) async fn project_rename(window: Window, name: String) -> IdeResult<ProjectInfo> {
    let host = window.state::<AppState>().host.clone();
    let label = window.label().to_owned();
    let project = tauri::async_runtime::spawn_blocking(move || ide_host::ops::project::rename(&host, &label, &name))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
    let state = window.state::<AppState>();
    state.record_project(&project)?;
    let info = ide_host::ops::project::info(&project);
    let _ = window.set_title(&info.display_name);
    state.sink.emit(ide_core::IdeEvent::WindowGroupsChanged);
    Ok(info)
}

pub(crate) async fn workspace_attach(window: Window, path: PathBuf) -> IdeResult<ide_core::IpcPath> {
    let host = window.state::<AppState>().host.clone();
    let label = window.label().to_owned();
    let root =
        tauri::async_runtime::spawn_blocking(move || ide_host::ops::project::attach_workspace(&host, &label, &path))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;
    let state = window.state::<AppState>();
    let project = state.project(window.label())?;
    state.record_project(&project)?;
    let _ = window.set_title(&ide_host::ops::project::display_name(&project));
    state.sink.emit(ide_core::IdeEvent::WindowGroupsChanged);
    Ok(root)
}

//! IPC commands of `ide_host::ops::nav` (the shared implementation).

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::IdeResult;
use tauri::{State, Window};

/// Spring Web mapping sources for the request-path index of Search Everywhere.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn spring_route_sources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::ops::routes::RouteSource>> {
    ide_host::ops::routes::spring_route_sources(&state.host, window.label()).await
}

/// Flask and FastAPI sources for the request-path index of Search Everywhere.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn python_route_sources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::ops::routes::RouteSource>> {
    ide_host::ops::routes::python_route_sources(&state.host, window.label()).await
}

/// Laravel and Symfony route sources for the request-path index of Search Everywhere.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn php_route_sources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::ops::routes::RouteSource>> {
    ide_host::ops::routes::php_route_sources(&state.host, window.label()).await
}

/// ASP.NET Core route sources (controllers, Minimal APIs, Razor Pages) for the request-path index.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn aspnet_route_sources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::ops::routes::RouteSource>> {
    ide_host::ops::routes::aspnet_route_sources(&state.host, window.label()).await
}

/// Cucumber feature files and step definition files, for step navigation.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn cucumber_sources(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<ide_host::ops::bdd::StepSource>> {
    let host = state.host.clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || ide_host::ops::bdd::cucumber_sources(&host, &label))
        .await
        .map_err(|e| ide_core::IdeError::internal(e.to_string()))?
}

/// Cucumber sources among `paths`, for a save that may have changed steps.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn cucumber_sources_for(
    window: Window,
    state: State<'_, AppState>,
    paths: Vec<std::path::PathBuf>,
) -> IdeResult<Vec<ide_host::ops::bdd::StepSource>> {
    let host = state.host.clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || ide_host::ops::bdd::cucumber_sources_for(&host, &label, paths))
        .await
        .map_err(|e| ide_core::IdeError::internal(e.to_string()))?
}

ide_command::desktop_domain!(
    aspnet_route_sources,
    cucumber_sources,
    cucumber_sources_for,
    php_route_sources,
    python_route_sources,
    spring_route_sources
);

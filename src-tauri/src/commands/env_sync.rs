//! Thin desktop IPC glue for Remote Environment Sync (#6657).
//!
//! All planning, diffing, CAS apply, baseline, and backup logic lives in `ide-env-sync`.

use crate::remote_dev::{Connection, RemoteTarget};
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use ide_env_sync::backup::{list_backups, rollback_snapshot};
use ide_env_sync::baseline::load_baseline;
use ide_env_sync::discover::{DiscoveryContext, discover_host_manifest, read_host_item};
use ide_env_sync::orchestrator::{
    build_apply_batch, build_preview_from_reads, collect_probe_commands, read_request_for_item,
    remote_read_requests_for_pull, update_baseline_after_apply,
};
use ide_env_sync::sync::{apply_write_ops, build_plan};
use ide_env_sync::{
    EnvSyncApplyRequest, EnvSyncApplyResult, EnvSyncBackupSummary, EnvSyncDirection, EnvSyncHostManifest, EnvSyncPlan,
    EnvSyncPreview, EnvSyncReadItemResponse, EnvSyncRollbackResult,
};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{State, Window};

fn desktop_home() -> IdeResult<PathBuf> {
    dirs::home_dir().ok_or_else(|| IdeError::unavailable("cannot determine desktop home directory"))
}

fn active_connection(window: &Window, state: &AppState) -> IdeResult<Arc<Connection>> {
    let label = AppState::owner_window(window.label());
    let conn = state
        .remote_dev
        .get(label)
        .ok_or_else(|| IdeError::unavailable("This window is not connected to a remote host."))?;
    if !conn.supports_env_sync() {
        return Err(IdeError::unavailable(format!(
            "The remote openidea-server ({}) does not support Environment Sync. Update or restart the remote backend.",
            conn.server_version
        )));
    }
    Ok(conn)
}

fn local_workspace_for(conn: &Connection, explicit: Option<String>) -> Option<PathBuf> {
    if let Some(p) = explicit.filter(|s| !s.trim().is_empty()) {
        let pb = PathBuf::from(p);
        if pb.is_dir() {
            return Some(pb);
        }
    }
    match &conn.target {
        RemoteTarget::DevContainer { folder, .. } => {
            let pb = PathBuf::from(folder);
            pb.is_dir().then_some(pb)
        }
        _ => None,
    }
}

async fn compute_plan(state: &AppState, conn: &Connection, workspace: Option<PathBuf>) -> IdeResult<EnvSyncPlan> {
    let home = desktop_home()?;
    let config_dir = state.host.config_dir.clone();
    let data_dir = state.host.data_dir.clone();
    let ws = workspace.clone();
    let local = tauri::async_runtime::spawn_blocking(move || {
        discover_host_manifest(&DiscoveryContext {
            home_dir: &home,
            config_dir: &config_dir,
            data_dir: &data_dir,
            workspace_root: ws.as_deref(),
            probe_commands: &[],
        })
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;

    let probe_commands = collect_probe_commands(&local);
    let remote: EnvSyncHostManifest =
        conn.invoke_rpc("env_sync_remote_manifest", json!({ "probeCommands": probe_commands })).await?;

    let host_key = conn.host_key();
    let baseline = load_baseline(&state.host.data_dir, &host_key);
    let plan = build_plan(&host_key, &local, &remote, &baseline);
    state.env_sync_plans.put(&host_key, &workspace, &plan);
    Ok(plan)
}

/// Computes the 3-way Environment Sync plan between desktop and the window's remote host.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_env_sync_plan(
    window: Window,
    state: State<'_, AppState>,
    local_workspace: Option<String>,
) -> IdeResult<EnvSyncPlan> {
    let conn = active_connection(&window, &state)?;
    compute_plan(&state, &conn, local_workspace_for(&conn, local_workspace)).await
}

/// Builds a side-by-side diff preview for one planned item in the requested direction.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_env_sync_preview(
    window: Window,
    state: State<'_, AppState>,
    item_id: String,
    direction: EnvSyncDirection,
    binary_rewrites: BTreeMap<String, String>,
    local_workspace: Option<String>,
) -> IdeResult<EnvSyncPreview> {
    let conn = active_connection(&window, &state)?;
    let ws = local_workspace_for(&conn, local_workspace);
    let plan = match state.env_sync_plans.get(&conn.host_key(), &ws) {
        Some(cached) => cached,
        None => compute_plan(&state, &conn, ws.clone()).await?,
    };
    let (item, read_req) = read_request_for_item(&plan, &item_id)?;
    let home = desktop_home()?;
    let config_dir = state.host.config_dir.clone();
    let req_local = read_req.clone();
    let local_read =
        tauri::async_runtime::spawn_blocking(move || read_host_item(&home, &config_dir, ws.as_deref(), &req_local))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;

    let remote_reads: Vec<EnvSyncReadItemResponse> =
        conn.invoke_rpc("env_sync_remote_read", json!({ "requests": [read_req] })).await?;
    build_preview_from_reads(&plan, &item, direction, Some(&local_read), remote_reads.first(), &binary_rewrites)
}

/// Applies Push (Local → Remote), Pull (Remote → Local), or Dry Run with CAS verification and backup snapshots.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_env_sync_apply(
    window: Window,
    state: State<'_, AppState>,
    request: EnvSyncApplyRequest,
    local_workspace: Option<String>,
) -> IdeResult<EnvSyncApplyResult> {
    let conn = active_connection(&window, &state)?;
    let ws = local_workspace_for(&conn, local_workspace);
    let plan = compute_plan(&state, &conn, ws.clone()).await?;

    let pull_reqs = remote_read_requests_for_pull(&plan, &request);
    let remote_reads: HashMap<String, EnvSyncReadItemResponse> = if pull_reqs.is_empty() {
        HashMap::new()
    } else {
        let list: Vec<EnvSyncReadItemResponse> =
            conn.invoke_rpc("env_sync_remote_read", json!({ "requests": pull_reqs })).await?;
        list.into_iter().map(|r| (r.item_id.clone(), r)).collect()
    };

    let home = desktop_home()?;
    let config_dir = state.host.config_dir.clone();
    let ws_for_build = ws.clone();
    let home_for_build = home.clone();
    let cfg_for_build = config_dir.clone();
    let plan_for_build = plan.clone();
    let req_for_build = request.clone();
    let (batch, recorded_rewrites) = tauri::async_runtime::spawn_blocking(move || {
        build_apply_batch(
            &plan_for_build,
            &req_for_build,
            &home_for_build,
            &cfg_for_build,
            ws_for_build.as_deref(),
            &remote_reads,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;

    let result: EnvSyncApplyResult = match request.direction {
        EnvSyncDirection::Push => conn.invoke_rpc("env_sync_remote_apply", json!({ "request": batch })).await?,
        EnvSyncDirection::Pull => {
            let data_dir = state.host.data_dir.clone();
            tauri::async_runtime::spawn_blocking(move || {
                apply_write_ops(&home, &config_dir, &data_dir, ws.as_deref(), "local", &batch)
            })
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??
        }
    };

    if !request.dry_run {
        state.env_sync_plans.invalidate_host(&plan.host_key);
        let _ = update_baseline_after_apply(&state.host.data_dir, &plan, &result, recorded_rewrites);
    }
    Ok(result)
}

/// Lists remote and local pre-overwrite backup snapshots for rollback.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn remote_env_sync_backups(
    window: Window,
    state: State<'_, AppState>,
) -> IdeResult<Vec<EnvSyncBackupSummary>> {
    let conn = active_connection(&window, &state)?;
    let mut out = list_backups(&state.host.data_dir, "local");
    match conn.invoke_rpc::<Vec<EnvSyncBackupSummary>>("env_sync_remote_backups", json!({})).await {
        Ok(remote) => out.extend(remote),
        Err(err) => tracing::warn!(host = %conn.host, error = %err.message, "failed to list remote env sync backups"),
    }
    out.sort_by(|a, b| b.created_at_ms.total_cmp(&a.created_at_ms));
    Ok(out)
}

/// Rolls back a remote or local backup snapshot (`location`: `"remote"` or `"local"`).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn remote_env_sync_rollback(
    window: Window,
    state: State<'_, AppState>,
    snapshot_id: String,
    location: String,
) -> IdeResult<EnvSyncRollbackResult> {
    if location == "local" {
        if let Ok(conn) = active_connection(&window, &state) {
            state.env_sync_plans.invalidate_host(&conn.host_key());
        }
        let data_dir = state.host.data_dir.clone();
        return tauri::async_runtime::spawn_blocking(move || rollback_snapshot(&data_dir, &snapshot_id))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
    }
    let conn = active_connection(&window, &state)?;
    state.env_sync_plans.invalidate_host(&conn.host_key());
    conn.invoke_rpc("env_sync_remote_rollback", json!({ "snapshotId": snapshot_id })).await
}

ide_command::desktop_domain!(
    remote_env_sync_apply,
    remote_env_sync_backups,
    remote_env_sync_plan,
    remote_env_sync_preview,
    remote_env_sync_rollback,
);

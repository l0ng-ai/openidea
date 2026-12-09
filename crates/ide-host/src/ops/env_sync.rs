//! Remote-side JSON-RPC commands for Environment Sync (#6657).
//!
//! These commands run inside `openidea-server` on the remote host (SSH, WSL, or Dev Container)
//! and are invoked by the desktop commands in `src-tauri/src/commands/env_sync.rs`.

use crate::Host;
use crate::ops::{blocking, project};
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_env_sync::backup::{list_backups, rollback_snapshot};
use ide_env_sync::discover::{DiscoveryContext, discover_host_manifest, read_host_item};
use ide_env_sync::sync::apply_write_ops;
use ide_env_sync::{
    EnvSyncApplyResult, EnvSyncBackupSummary, EnvSyncCategory, EnvSyncHostManifest, EnvSyncReadItemRequest,
    EnvSyncReadItemResponse, EnvSyncRemoteApplyRequest, EnvSyncRollbackResult,
};
use std::path::PathBuf;
use std::sync::Arc;

fn host_home_dir() -> IdeResult<PathBuf> {
    dirs::home_dir().ok_or_else(|| IdeError::unavailable("cannot determine user home directory on host"))
}

/// Discovers user-scope & open workspace-scope assets, persistent host-id marker,
/// and `which` lookup results on this host.
#[command(trust = always)]
pub async fn env_sync_remote_manifest(
    host: &Arc<Host>,
    window: &str,
    probe_commands: Vec<String>,
) -> IdeResult<EnvSyncHostManifest> {
    let home = host_home_dir()?;
    let config_dir = host.config_dir.clone();
    let data_dir = host.data_dir.clone();
    let workspace_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    blocking(move || {
        discover_host_manifest(&DiscoveryContext {
            home_dir: &home,
            config_dir: &config_dir,
            data_dir: &data_dir,
            workspace_root: workspace_root.as_deref(),
            probe_commands: &probe_commands,
        })
    })
    .await
}

/// Reads bounded contents (or declared structured slices) of specific items on this host
/// for side-by-side diff previews or Pull.
#[command(trust = always)]
pub async fn env_sync_remote_read(
    host: &Arc<Host>,
    window: &str,
    requests: Vec<EnvSyncReadItemRequest>,
) -> IdeResult<Vec<EnvSyncReadItemResponse>> {
    let home = host_home_dir()?;
    let config_dir = host.config_dir.clone();
    let workspace_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    blocking(move || {
        let mut out = Vec::with_capacity(requests.len());
        for req in &requests {
            out.push(read_host_item(&home, &config_dir, workspace_root.as_deref(), req)?);
        }
        Ok(out)
    })
    .await
}

/// Applies a batch of CAS-verified write/patch operations on this host, snapshotting previous
/// files for rollback and reloading live OpenIDEA settings (`mcpServer.enabled`, MCP servers, skills).
#[command(trust = trusted)]
pub async fn env_sync_remote_apply(
    host: &Arc<Host>,
    window: &str,
    request: EnvSyncRemoteApplyRequest,
) -> IdeResult<EnvSyncApplyResult> {
    let home = host_home_dir()?;
    let config_dir = host.config_dir.clone();
    let data_dir = host.data_dir.clone();
    let workspace_root = host.project(window).ok().filter(|p| !p.light).map(|p| p.root.clone());
    let touches_settings = request.ops.iter().any(|op| {
        matches!(op.category, EnvSyncCategory::McpConfig | EnvSyncCategory::AgentDefaults)
            && op.adapter_id.contains("openidea.")
    });

    let result =
        blocking(move || apply_write_ops(&home, &config_dir, &data_dir, workspace_root.as_deref(), "remote", &request))
            .await?;

    if !result.dry_run && result.applied_count > 0 && touches_settings {
        reload_host_settings(host, window);
    }
    Ok(result)
}

/// Lists recent pre-overwrite backup snapshots stored on this host.
#[command(trust = always)]
pub async fn env_sync_remote_backups(host: &Arc<Host>) -> IdeResult<Vec<EnvSyncBackupSummary>> {
    let data_dir = host.data_dir.clone();
    blocking(move || Ok(list_backups(&data_dir, "remote"))).await
}

/// Rolls back a remote backup snapshot with CAS verification and reloads OpenIDEA settings.
#[command(trust = trusted)]
pub async fn env_sync_remote_rollback(
    host: &Arc<Host>,
    window: &str,
    snapshot_id: String,
) -> IdeResult<EnvSyncRollbackResult> {
    let data_dir = host.data_dir.clone();
    let result = blocking(move || rollback_snapshot(&data_dir, &snapshot_id)).await?;
    if result.restored_count > 0 {
        reload_host_settings(host, window);
    }
    Ok(result)
}

fn reload_host_settings(host: &Arc<Host>, window: &str) {
    let _ = host.global_settings.reload();
    if let Ok(p) = host.project(window) {
        let _ = p.settings.reload();
    }
    project::apply_setting(host, window, "mcpServer.enabled");
    project::apply_setting(host, window, "agents.mcpServers");
    project::apply_setting(host, window, "agents.skills");
}

ide_command::domain!(
    env_sync: env_sync_remote_manifest,
    env_sync_remote_read,
    env_sync_remote_apply,
    env_sync_remote_backups,
    env_sync_remote_rollback
);

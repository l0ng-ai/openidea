//! Desktop-side sync orchestration helpers kept inside `ide-env-sync` so `src-tauri` stays thin glue.

use crate::adapters::{adapter_structured_keys, find_adapter};
use crate::baseline::{BaselineEntry, load_baseline, now_ms, save_baseline};
use crate::discover::read_host_item;
use crate::model::{
    EnvSyncApplyRequest, EnvSyncApplyResult, EnvSyncConflictAction, EnvSyncDirection, EnvSyncHostManifest,
    EnvSyncMergeStrategy, EnvSyncPathRewrite, EnvSyncPlan, EnvSyncPlanItem, EnvSyncPreview, EnvSyncReadItemRequest,
    EnvSyncReadItemResponse, EnvSyncRemoteApplyRequest, EnvSyncTrust, EnvSyncWriteOp,
};
use crate::portability::PathContext;
use crate::sync::{build_preview, transform_structured_payload};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PLAN_CACHE_TTL: Duration = Duration::from_secs(10);

struct CachedPlan {
    cached_at: Instant,
    plan: EnvSyncPlan,
}

/// Short-TTL per-`(host_key, workspace)` plan cache reused by preview calls and invalidated after mutations.
#[derive(Default)]
pub struct PlanCache {
    entries: Mutex<HashMap<(String, Option<PathBuf>), CachedPlan>>,
}

impl PlanCache {
    pub fn get(&self, host_key: &str, workspace: &Option<PathBuf>) -> Option<EnvSyncPlan> {
        let mut cache = self.entries.lock();
        let key = (host_key.to_owned(), workspace.clone());
        if let Some(entry) = cache.get(&key) {
            if entry.cached_at.elapsed() <= PLAN_CACHE_TTL {
                return Some(entry.plan.clone());
            }
            cache.remove(&key);
        }
        None
    }

    pub fn put(&self, host_key: &str, workspace: &Option<PathBuf>, plan: &EnvSyncPlan) {
        self.entries.lock().insert(
            (host_key.to_owned(), workspace.clone()),
            CachedPlan { cached_at: Instant::now(), plan: plan.clone() },
        );
    }

    pub fn invalidate_host(&self, host_key: &str) {
        self.entries.lock().retain(|(hk, _), _| hk != host_key);
    }
}

/// Collects every `stdio` binary referenced in a local manifest for remote `which` verification.
pub fn collect_probe_commands(local: &EnvSyncHostManifest) -> Vec<String> {
    let mut cmds: Vec<String> = local.items.iter().flat_map(|i| i.stdio_binaries.iter().cloned()).collect();
    cmds.sort();
    cmds.dedup();
    cmds
}

/// Looks up one planned item and constructs its read request.
pub fn read_request_for_item(
    plan: &EnvSyncPlan,
    item_id: &str,
) -> IdeResult<(EnvSyncPlanItem, EnvSyncReadItemRequest)> {
    let item = plan
        .items
        .iter()
        .find(|i| i.id == item_id)
        .ok_or_else(|| IdeError::not_found(format!("sync item `{item_id}`")))?
        .clone();
    let req = EnvSyncReadItemRequest {
        item_id: item.id.clone(),
        adapter_id: item.adapter_id.clone(),
        scope: item.scope,
        merge_strategy: item.merge_strategy,
        relative_path: item.relative_path.clone(),
    };
    Ok((item, req))
}

/// Builds a preview response from local and remote item reads, handling binary/too-large guards.
pub fn build_preview_from_reads(
    plan: &EnvSyncPlan,
    item: &EnvSyncPlanItem,
    direction: EnvSyncDirection,
    local_read: Option<&EnvSyncReadItemResponse>,
    remote_read: Option<&EnvSyncReadItemResponse>,
    binary_rewrites: &BTreeMap<String, String>,
) -> IdeResult<EnvSyncPreview> {
    if local_read.is_some_and(|r| r.binary) || remote_read.is_some_and(|r| r.binary) {
        return Ok(EnvSyncPreview {
            item_id: item.id.clone(),
            label: item.label.clone(),
            display_path: item.display_path.clone(),
            before_label: String::new(),
            after_label: String::new(),
            before_text: String::new(),
            after_text: String::new(),
            binary: true,
            too_large: false,
            warnings: item.warnings.clone(),
            portability_hints: item.portability_hints.clone(),
            patch_summary: Vec::new(),
            executable_warning: None,
        });
    }
    if local_read.is_some_and(|r| r.too_large) || remote_read.is_some_and(|r| r.too_large) {
        return Ok(EnvSyncPreview {
            item_id: item.id.clone(),
            label: item.label.clone(),
            display_path: item.display_path.clone(),
            before_label: String::new(),
            after_label: String::new(),
            before_text: String::new(),
            after_text: String::new(),
            binary: false,
            too_large: true,
            warnings: item.warnings.clone(),
            portability_hints: item.portability_hints.clone(),
            patch_summary: Vec::new(),
            executable_warning: None,
        });
    }

    let local_ctx = PathContext {
        home_dir: plan.local_home.clone(),
        workspace_root: plan.local_workspace.clone(),
        os: plan.local_os.clone(),
    };
    let remote_ctx = PathContext {
        home_dir: plan.remote_home.clone(),
        workspace_root: plan.remote_workspace.clone(),
        os: plan.remote_os.clone(),
    };

    build_preview(
        item,
        direction,
        local_read.filter(|r| r.exists).map(|r| r.content.as_str()),
        remote_read.filter(|r| r.exists).map(|r| r.content.as_str()),
        &local_ctx,
        &remote_ctx,
        binary_rewrites,
    )
}

/// Enforces the Pull executable trust boundary: executable items are never applied silently on Pull.
pub fn validate_pull_trust(plan: &EnvSyncPlan, request: &EnvSyncApplyRequest) -> IdeResult<()> {
    if request.direction != EnvSyncDirection::Pull || request.dry_run || request.allow_executable_pull {
        return Ok(());
    }
    let plan_map: BTreeMap<&str, &EnvSyncPlanItem> = plan.items.iter().map(|i| (i.id.as_str(), i)).collect();
    let blocked: Vec<&str> = request
        .items
        .iter()
        .filter(|choice| choice.conflict_action == EnvSyncConflictAction::UseSource)
        .filter_map(|choice| plan_map.get(choice.item_id.as_str()))
        .filter(|item| item.trust == EnvSyncTrust::Executable)
        .map(|item| item.label.as_str())
        .collect();
    if !blocked.is_empty() {
        return Err(IdeError::invalid(format!(
            "Pull blocked by security policy: executable items ({}) require explicit confirmation before writing to desktop.",
            blocked.join(", ")
        )));
    }
    Ok(())
}

/// Lists remote read requests needed to execute a Pull batch in one RPC call.
pub fn remote_read_requests_for_pull(plan: &EnvSyncPlan, request: &EnvSyncApplyRequest) -> Vec<EnvSyncReadItemRequest> {
    if request.direction != EnvSyncDirection::Pull {
        return Vec::new();
    }
    let plan_map: BTreeMap<&str, &EnvSyncPlanItem> = plan.items.iter().map(|i| (i.id.as_str(), i)).collect();
    request
        .items
        .iter()
        .filter(|c| c.conflict_action == EnvSyncConflictAction::UseSource && !c.delete_target)
        .filter_map(|c| plan_map.get(c.item_id.as_str()))
        .map(|item| EnvSyncReadItemRequest {
            item_id: item.id.clone(),
            adapter_id: item.adapter_id.clone(),
            scope: item.scope,
            merge_strategy: item.merge_strategy,
            relative_path: item.relative_path.clone(),
        })
        .collect()
}

/// Builds the CAS-verified `EnvSyncRemoteApplyRequest` and recorded reversible rewrites for Push or Pull.
pub fn build_apply_batch(
    plan: &EnvSyncPlan,
    request: &EnvSyncApplyRequest,
    local_home: &Path,
    local_config_dir: &Path,
    local_workspace: Option<&Path>,
    remote_reads: &HashMap<String, EnvSyncReadItemResponse>,
) -> IdeResult<(EnvSyncRemoteApplyRequest, BTreeMap<String, Vec<EnvSyncPathRewrite>>)> {
    validate_pull_trust(plan, request)?;

    let plan_map: BTreeMap<&str, &EnvSyncPlanItem> = plan.items.iter().map(|i| (i.id.as_str(), i)).collect();
    let local_ctx = PathContext {
        home_dir: plan.local_home.clone(),
        workspace_root: plan.local_workspace.clone(),
        os: plan.local_os.clone(),
    };
    let remote_ctx = PathContext {
        home_dir: plan.remote_home.clone(),
        workspace_root: plan.remote_workspace.clone(),
        os: plan.remote_os.clone(),
    };

    let mut ops = Vec::new();
    let mut recorded_rewrites: BTreeMap<String, Vec<EnvSyncPathRewrite>> = BTreeMap::new();

    for choice in &request.items {
        if choice.conflict_action != EnvSyncConflictAction::UseSource {
            continue;
        }
        let Some(item) = plan_map.get(choice.item_id.as_str()).copied() else {
            continue;
        };

        let expected_raw_hash = match request.direction {
            EnvSyncDirection::Push => item.remote_raw_hash.clone(),
            EnvSyncDirection::Pull => item.local_raw_hash.clone(),
        };

        if choice.delete_target {
            ops.push(EnvSyncWriteOp {
                item_id: item.id.clone(),
                adapter_id: item.adapter_id.clone(),
                scope: item.scope,
                category: item.category,
                merge_strategy: item.merge_strategy,
                relative_path: item.relative_path.clone(),
                label: item.label.clone(),
                expected_raw_hash,
                payload: String::new(),
                patch_keys: Vec::new(),
                executable: false,
                plugin_files: BTreeMap::new(),
                delete_target: true,
            });
            continue;
        }

        let source_read = match request.direction {
            EnvSyncDirection::Push => {
                let req_item = EnvSyncReadItemRequest {
                    item_id: item.id.clone(),
                    adapter_id: item.adapter_id.clone(),
                    scope: item.scope,
                    merge_strategy: item.merge_strategy,
                    relative_path: item.relative_path.clone(),
                };
                read_host_item(local_home, local_config_dir, local_workspace, &req_item)?
            }
            EnvSyncDirection::Pull => match remote_reads.get(&item.id) {
                Some(r) => r.clone(),
                None => continue,
            },
        };
        if !source_read.exists || source_read.binary || source_read.too_large {
            continue;
        }

        let (src_ctx, dst_ctx) = match request.direction {
            EnvSyncDirection::Push => (&local_ctx, &remote_ctx),
            EnvSyncDirection::Pull => (&remote_ctx, &local_ctx),
        };

        let patch_keys: Vec<String> = find_adapter(&item.adapter_id)
            .map(|s| adapter_structured_keys(s).iter().map(|k| (*k).to_owned()).collect())
            .unwrap_or_default();

        let payload = match item.merge_strategy {
            EnvSyncMergeStrategy::StructuredJsonPatch | EnvSyncMergeStrategy::StructuredTomlPatch => {
                let (materialized, rewrites) =
                    transform_structured_payload(&source_read.content, src_ctx, dst_ctx, &choice.rewrite_binaries)?;
                recorded_rewrites.insert(item.id.clone(), rewrites);
                serde_json::to_string(&materialized).map_err(|e| IdeError::internal(e.to_string()))?
            }
            _ => source_read.content,
        };

        ops.push(EnvSyncWriteOp {
            item_id: item.id.clone(),
            adapter_id: item.adapter_id.clone(),
            scope: item.scope,
            category: item.category,
            merge_strategy: item.merge_strategy,
            relative_path: item.relative_path.clone(),
            label: item.label.clone(),
            expected_raw_hash,
            payload,
            patch_keys,
            executable: source_read.executable,
            plugin_files: source_read.plugin_files,
            delete_target: false,
        });
    }

    Ok((
        EnvSyncRemoteApplyRequest {
            host_key: plan.host_key.clone(),
            direction: request.direction,
            dry_run: request.dry_run,
            ops,
        },
        recorded_rewrites,
    ))
}

/// Persists updated 3-way baseline hashes after a non-dry-run apply.
pub fn update_baseline_after_apply(
    data_dir: &Path,
    plan: &EnvSyncPlan,
    result: &EnvSyncApplyResult,
    mut recorded_rewrites: BTreeMap<String, Vec<EnvSyncPathRewrite>>,
) -> IdeResult<()> {
    if result.dry_run {
        return Ok(());
    }
    let mut baseline = load_baseline(data_dir, &plan.host_key);
    baseline.remote_host_id = Some(plan.remote_host_id.clone());
    let ts = now_ms() as u64;
    for outcome in &result.outcomes {
        if outcome.applied
            && let Some(norm_hash) = outcome.new_normalized_hash.as_ref()
        {
            baseline.entries.insert(
                outcome.item_id.clone(),
                BaselineEntry {
                    normalized_hash: norm_hash.clone(),
                    rewrites: recorded_rewrites.remove(&outcome.item_id).unwrap_or_default(),
                    last_synced_ms: ts,
                },
            );
        }
    }
    save_baseline(data_dir, &baseline)
}

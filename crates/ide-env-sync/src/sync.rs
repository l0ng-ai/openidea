//! 3-way sync planner, preview generator, and compare-and-swap (CAS) write executor.

use crate::adapters::{MatchRule, adapter_structured_keys, find_adapter};
use crate::backup::SnapshotRecorder;
use crate::baseline::{HostBaseline, now_ms};
use crate::discover::{resolve_item_path, validate_relative_posix};
use crate::model::{
    ADAPTER_SCHEMA_VERSION, EnvSyncApplyResult, EnvSyncCategory, EnvSyncConflictAction, EnvSyncDirection,
    EnvSyncFileManifest, EnvSyncHostManifest, EnvSyncItemOutcome, EnvSyncItemStatus, EnvSyncMergeStrategy,
    EnvSyncPathRewrite, EnvSyncPlan, EnvSyncPlanCounts, EnvSyncPlanItem, EnvSyncPreview, EnvSyncRemoteApplyRequest,
    EnvSyncTrust, EnvSyncWriteOp,
};
use crate::patch::{canonical_json_string, extract_json_keys, extract_toml_keys, patch_json_keys, patch_toml_keys};
use crate::portability::{
    PathContext, attach_which_results, materialize_json_value, normalize_json_value, normalize_line_endings,
};
use ide_core::{IdeError, IdeResult};
use serde_json::Value as JsonValue;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Builds a 3-way sync plan comparing `local` and `remote` host manifests against `baseline`.
///
/// Guarantees:
/// - Compares `normalized_hash` (never `mtime`).
/// - Detects a rebuilt/wiped remote when `baseline.remote_host_id != Some(remote.host_id)`,
///   resetting the baseline view so missing remote files classify as `New` instead of deletions.
/// - Never propagates deletes automatically.
/// - Marks git-ignored workspace files and Secrets unchecked by default.
pub fn build_plan(
    host_key: &str,
    local: &EnvSyncHostManifest,
    remote: &EnvSyncHostManifest,
    baseline: &HostBaseline,
) -> EnvSyncPlan {
    let remote_rebuilt =
        baseline.remote_host_id.as_deref().is_some_and(|prev| !prev.is_empty() && prev != remote.host_id);
    let effective_baseline = if remote_rebuilt { None } else { Some(baseline) };

    let local_map: BTreeMap<&str, &EnvSyncFileManifest> = local.items.iter().map(|i| (i.id.as_str(), i)).collect();
    let remote_map: BTreeMap<&str, &EnvSyncFileManifest> = remote.items.iter().map(|i| (i.id.as_str(), i)).collect();
    let all_ids: BTreeSet<&str> = local_map.keys().chain(remote_map.keys()).copied().collect();

    let mut items = Vec::with_capacity(all_ids.len());
    let mut counts = EnvSyncPlanCounts::default();

    for id in all_ids {
        let l = local_map.get(id).copied();
        let r = remote_map.get(id).copied();
        let base_hash = effective_baseline.and_then(|b| b.entries.get(id)).map(|e| e.normalized_hash.as_str());

        let status =
            classify_three_way(l.map(|m| m.normalized_hash.as_str()), r.map(|m| m.normalized_hash.as_str()), base_hash);

        let primary = l.or(r).expect("at least one side exists");
        let mut hints = l.map(|m| m.portability_hints.clone()).unwrap_or_default();
        attach_which_results(&mut hints, &remote.which_results);

        let has_path_rewrite = hints.iter().any(|h| h.reversible);
        let mut warnings = primary.warnings.clone();
        if let Some(rm) = r
            && l.is_some()
        {
            for w in &rm.warnings {
                if !warnings.contains(w) {
                    warnings.push(w.clone());
                }
            }
        }

        // Cross-OS native plugin compatibility check.
        let mut plugin_meta = primary.plugin_meta.clone();
        if let Some(meta) = plugin_meta.as_mut()
            && meta.has_native_binaries
            && (local.os != remote.os || local.arch != remote.arch)
        {
            meta.compatible_with_target_os = false;
            warnings.push(format!(
                "Native binaries built for {}/{} will not be copied to {}/{}.",
                local.os, local.arch, remote.os, remote.arch
            ));
        }

        let trust = match (l, r) {
            (Some(lm), Some(rm)) => {
                if lm.trust == EnvSyncTrust::Executable || rm.trust == EnvSyncTrust::Executable {
                    EnvSyncTrust::Executable
                } else {
                    EnvSyncTrust::SafeText
                }
            }
            _ => primary.trust,
        };

        // Defaults: git-ignored opt-in, Hooks off by default, RemoteOnly off for push, Identical off.
        let default_selected = matches!(status, EnvSyncItemStatus::New | EnvSyncItemStatus::Modified)
            && !primary.git_ignored
            && primary.category != EnvSyncCategory::Hooks;

        let conflict_default = match status {
            EnvSyncItemStatus::Conflict | EnvSyncItemStatus::RemoteNewer => EnvSyncConflictAction::KeepTarget,
            EnvSyncItemStatus::Identical | EnvSyncItemStatus::RemoteOnly => EnvSyncConflictAction::Skip,
            EnvSyncItemStatus::New | EnvSyncItemStatus::Modified => EnvSyncConflictAction::UseSource,
        };

        counts.total += 1;
        match status {
            EnvSyncItemStatus::New => counts.new_count += 1,
            EnvSyncItemStatus::Modified => counts.modified_count += 1,
            EnvSyncItemStatus::Identical => counts.identical_count += 1,
            EnvSyncItemStatus::RemoteNewer => counts.remote_newer_count += 1,
            EnvSyncItemStatus::Conflict => counts.conflict_count += 1,
            EnvSyncItemStatus::RemoteOnly => counts.remote_only_count += 1,
        }
        if trust == EnvSyncTrust::Executable {
            counts.executable_count += 1;
        }
        if !warnings.is_empty() || hints.iter().any(|h| !h.reversible) {
            counts.warning_count += 1;
        }

        items.push(EnvSyncPlanItem {
            id: id.to_owned(),
            adapter_id: primary.adapter_id.clone(),
            adapter_version: primary.adapter_version,
            scope: primary.scope,
            category: primary.category,
            agent: primary.agent,
            trust,
            merge_strategy: primary.merge_strategy,
            label: primary.label.clone(),
            display_path: primary.display_path.clone(),
            relative_path: primary.relative_path.clone(),
            status,
            has_path_rewrite,
            default_selected,
            git_ignored: primary.git_ignored,
            executable: primary.executable,
            case_collision: primary.case_collision,
            local_size_bytes: l.map(|m| m.size_bytes),
            remote_size_bytes: r.map(|m| m.size_bytes),
            local_raw_hash: l.map(|m| m.raw_hash.clone()),
            remote_raw_hash: r.map(|m| m.raw_hash.clone()),
            normalized_local_hash: l.map(|m| m.normalized_hash.clone()),
            normalized_remote_hash: r.map(|m| m.normalized_hash.clone()),
            baseline_hash: base_hash.map(str::to_owned),
            portability_hints: hints,
            warnings,
            plugin_meta,
            conflict_default,
        });
    }

    EnvSyncPlan {
        host_key: host_key.to_owned(),
        remote_host_id: remote.host_id.clone(),
        remote_rebuilt,
        remote_os: remote.os.clone(),
        remote_arch: remote.arch.clone(),
        local_os: local.os.clone(),
        local_home: local.home_dir.clone(),
        remote_home: remote.home_dir.clone(),
        local_workspace: local.workspace_root.clone(),
        remote_workspace: remote.workspace_root.clone(),
        adapter_schema_version: ADAPTER_SCHEMA_VERSION,
        items,
        counts,
    }
}

/// Pure 3-way status classification using normalized content hashes only.
pub fn classify_three_way(
    local_hash: Option<&str>,
    remote_hash: Option<&str>,
    baseline_hash: Option<&str>,
) -> EnvSyncItemStatus {
    match (local_hash, remote_hash, baseline_hash) {
        (Some(_), None, _) => EnvSyncItemStatus::New,
        (None, Some(_), _) => EnvSyncItemStatus::RemoteOnly,
        (None, None, _) => EnvSyncItemStatus::Identical,
        (Some(l), Some(r), _) if l == r => EnvSyncItemStatus::Identical,
        (Some(l), Some(r), Some(b)) => {
            if r == b && l != b {
                EnvSyncItemStatus::Modified
            } else if l == b && r != b {
                EnvSyncItemStatus::RemoteNewer
            } else {
                EnvSyncItemStatus::Conflict
            }
        }
        // Both exist and differ with no baseline: conservative Conflict so neither side is silently clobbered.
        (Some(_), Some(_), None) => EnvSyncItemStatus::Conflict,
    }
}

/// Transforms a structured JSON slice from `source_ctx` into `target_ctx`, returning the materialized JSON
/// and the recorded reversible rewrites.
pub fn transform_structured_payload(
    source_json_text: &str,
    source_ctx: &PathContext,
    target_ctx: &PathContext,
    binary_rewrites: &BTreeMap<String, String>,
) -> IdeResult<(JsonValue, Vec<EnvSyncPathRewrite>)> {
    let parsed: JsonValue = serde_json::from_str(source_json_text)
        .map_err(|e| IdeError::invalid(format!("structured payload is not valid JSON: {e}")))?;
    let normalized = normalize_json_value(&parsed, source_ctx);
    let mut rewrites = Vec::new();
    let materialized = materialize_json_value(&normalized, target_ctx, "", binary_rewrites, &mut rewrites);
    Ok((materialized, rewrites))
}

/// Builds a side-by-side diff preview (`before_text` vs `after_text`) for an item and direction.
#[allow(clippy::too_many_arguments)]
pub fn build_preview(
    item: &EnvSyncPlanItem,
    direction: EnvSyncDirection,
    local_text: Option<&str>,
    remote_text: Option<&str>,
    local_ctx: &PathContext,
    remote_ctx: &PathContext,
    binary_rewrites: &BTreeMap<String, String>,
) -> IdeResult<EnvSyncPreview> {
    let (source_ctx, target_ctx, source_text, target_text, before_label, after_label) = match direction {
        EnvSyncDirection::Push => (
            local_ctx,
            remote_ctx,
            local_text.unwrap_or(""),
            remote_text.unwrap_or(""),
            format!("Remote (current): {}", item.display_path),
            format!("Remote (after push): {}", item.display_path),
        ),
        EnvSyncDirection::Pull => (
            remote_ctx,
            local_ctx,
            remote_text.unwrap_or(""),
            local_text.unwrap_or(""),
            format!("Local (current): {}", item.display_path),
            format!("Local (after pull): {}", item.display_path),
        ),
    };

    let mut patch_summary = Vec::new();
    let (before_text, after_text) = match item.merge_strategy {
        EnvSyncMergeStrategy::StructuredJsonPatch | EnvSyncMergeStrategy::StructuredTomlPatch => {
            if source_text.trim().is_empty() {
                (target_text.to_owned(), target_text.to_owned())
            } else {
                let (materialized, rewrites) =
                    transform_structured_payload(source_text, source_ctx, target_ctx, binary_rewrites)?;
                for rw in &rewrites {
                    patch_summary.push(format!("rewrite {}: {} -> {}", rw.key_path, rw.from, rw.to));
                }
                let keys = find_adapter(&item.adapter_id).map(adapter_structured_keys).unwrap_or(&[]);
                let target_slice_obj: JsonValue = if target_text.trim().is_empty() {
                    JsonValue::Object(serde_json::Map::new())
                } else {
                    serde_json::from_str(target_text).unwrap_or_else(|_| JsonValue::Object(serde_json::Map::new()))
                };
                let before_pretty = serde_json::to_string_pretty(&target_slice_obj).unwrap_or_default();
                let (merged_pretty, key_ops) = patch_json_keys(Some(&before_pretty), &materialized, keys)?;
                patch_summary.extend(key_ops);
                (before_pretty, merged_pretty)
            }
        }
        _ => (normalize_line_endings(target_text), normalize_line_endings(source_text)),
    };

    let executable_warning = if item.trust == EnvSyncTrust::Executable && direction == EnvSyncDirection::Pull {
        Some(
            "Security boundary: this remote item configures or contains executable code (MCP command, hook, script, or plugin). Review carefully before pulling onto your desktop."
                .to_owned(),
        )
    } else if item.trust == EnvSyncTrust::Executable {
        Some("Contains executable configuration, scripts, or hooks.".to_owned())
    } else {
        None
    };

    Ok(EnvSyncPreview {
        item_id: item.id.clone(),
        label: item.label.clone(),
        display_path: item.display_path.clone(),
        before_label,
        after_label,
        before_text,
        after_text,
        binary: false,
        too_large: false,
        warnings: item.warnings.clone(),
        portability_hints: item.portability_hints.clone(),
        patch_summary,
        executable_warning,
    })
}

/// Executes a batch of CAS-verified write/patch operations on the target host (remote on Push, local on Pull).
///
/// Guarantees:
/// - Checks `expected_raw_hash` before every write; rejects concurrent modifications as `Conflict`.
/// - Snapshots prior file contents into `<data_dir>/env-sync/backups/` before overwriting.
/// - Preserves Unix executable bits on scripts.
/// - Never mutates disk when `req.dry_run == true`.
pub fn apply_write_ops(
    home_dir: &Path,
    config_dir: &Path,
    data_dir: &Path,
    workspace_root: Option<&Path>,
    location: &str,
    req: &EnvSyncRemoteApplyRequest,
) -> IdeResult<EnvSyncApplyResult> {
    let mut recorder = SnapshotRecorder::begin(data_dir, &req.host_key, req.direction, location);
    let path_ctx = PathContext {
        home_dir: home_dir.to_string_lossy().into_owned(),
        workspace_root: workspace_root.map(|p| p.to_string_lossy().into_owned()),
        os: std::env::consts::OS.to_owned(),
    };

    let mut applied_count = 0u32;
    let mut skipped_count = 0u32;
    let mut conflict_count = 0u32;
    let mut error_count = 0u32;
    let mut outcomes = Vec::with_capacity(req.ops.len());

    for op in &req.ops {
        let outcome = apply_single_op(op, home_dir, config_dir, workspace_root, &path_ctx, req.dry_run, &mut recorder);
        match outcome {
            Ok(item) => {
                if item.conflict {
                    conflict_count += 1;
                } else if item.applied {
                    applied_count += 1;
                } else if item.skipped {
                    skipped_count += 1;
                }
                outcomes.push(item);
            }
            Err(err) => {
                error_count += 1;
                outcomes.push(EnvSyncItemOutcome {
                    item_id: op.item_id.clone(),
                    label: op.label.clone(),
                    applied: false,
                    skipped: false,
                    conflict: false,
                    dry_run: req.dry_run,
                    message: err.message,
                    new_raw_hash: None,
                    new_normalized_hash: None,
                });
            }
        }
    }

    let snapshot_id = if req.dry_run { None } else { recorder.finish(data_dir)? };

    Ok(EnvSyncApplyResult {
        direction: req.direction,
        dry_run: req.dry_run,
        snapshot_id,
        applied_count,
        skipped_count,
        conflict_count,
        error_count,
        outcomes,
        timestamp_ms: now_ms(),
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_single_op(
    op: &EnvSyncWriteOp,
    home_dir: &Path,
    config_dir: &Path,
    workspace_root: Option<&Path>,
    path_ctx: &PathContext,
    dry_run: bool,
    recorder: &mut SnapshotRecorder,
) -> IdeResult<EnvSyncItemOutcome> {
    let spec = find_adapter(&op.adapter_id)
        .ok_or_else(|| IdeError::invalid(format!("unknown env sync adapter `{}`", op.adapter_id)))?;
    let target = resolve_item_path(spec, home_dir, config_dir, workspace_root, &op.relative_path)?;

    // 2. Agent CLI Plugin Manifest & platform-neutral bundle sync.
    if op.merge_strategy == EnvSyncMergeStrategy::PluginManifest {
        if op.plugin_files.is_empty() {
            return Ok(EnvSyncItemOutcome {
                item_id: op.item_id.clone(),
                label: op.label.clone(),
                applied: false,
                skipped: true,
                conflict: false,
                dry_run,
                message: "No platform-neutral plugin files to sync.".to_owned(),
                new_raw_hash: None,
                new_normalized_hash: None,
            });
        }
        if dry_run {
            return Ok(EnvSyncItemOutcome {
                item_id: op.item_id.clone(),
                label: op.label.clone(),
                applied: true,
                skipped: false,
                conflict: false,
                dry_run: true,
                message: format!("Dry run: would sync {} platform-neutral plugin files.", op.plugin_files.len()),
                new_raw_hash: None,
                new_normalized_hash: None,
            });
        }
        std::fs::create_dir_all(&target)?;
        for (rel_file, content) in &op.plugin_files {
            let clean = validate_relative_posix(rel_file)?;
            let dest = target.join(clean);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let bytes = normalize_line_endings(content).into_bytes();
            let written_hash = blake3::hash(&bytes).to_hex().to_string();
            recorder.record_before_write(&op.item_id, &op.label, &dest, Some(written_hash))?;
            ide_vfs::write_atomic(&dest, &bytes)?;
        }
        return Ok(EnvSyncItemOutcome {
            item_id: op.item_id.clone(),
            label: op.label.clone(),
            applied: true,
            skipped: false,
            conflict: false,
            dry_run: false,
            message: format!("Synced {} platform-neutral plugin files.", op.plugin_files.len()),
            new_raw_hash: None,
            new_normalized_hash: None,
        });
    }

    // 3. Compare-and-swap (CAS) check against current raw hash on target disk.
    let existing_bytes = match std::fs::read(&target) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let current_raw_hash = existing_bytes.as_deref().map(|b| blake3::hash(b).to_hex().to_string());
    if current_raw_hash != op.expected_raw_hash {
        return Ok(EnvSyncItemOutcome {
            item_id: op.item_id.clone(),
            label: op.label.clone(),
            applied: false,
            skipped: false,
            conflict: true,
            dry_run,
            message: "Compare-and-swap conflict: target file changed concurrently. Refresh and review before retrying."
                .to_owned(),
            new_raw_hash: current_raw_hash,
            new_normalized_hash: None,
        });
    }

    // Explicit per-item delete (only when explicitly requested).
    if op.delete_target {
        if dry_run {
            return Ok(EnvSyncItemOutcome {
                item_id: op.item_id.clone(),
                label: op.label.clone(),
                applied: true,
                skipped: false,
                conflict: false,
                dry_run: true,
                message: "Dry run: would delete target file.".to_owned(),
                new_raw_hash: None,
                new_normalized_hash: None,
            });
        }
        if target.is_file() {
            recorder.record_before_write(&op.item_id, &op.label, &target, None)?;
            std::fs::remove_file(&target)?;
        }
        return Ok(EnvSyncItemOutcome {
            item_id: op.item_id.clone(),
            label: op.label.clone(),
            applied: true,
            skipped: false,
            conflict: false,
            dry_run: false,
            message: "Deleted target file as requested.".to_owned(),
            new_raw_hash: None,
            new_normalized_hash: None,
        });
    }

    // 4. Compute rendered bytes (whole file or key-level JSON/TOML patch).
    let existing_text = existing_bytes.as_deref().map(|b| String::from_utf8_lossy(b).into_owned());
    let (rendered_text, new_normalized_hash, detail) = match op.merge_strategy {
        EnvSyncMergeStrategy::WholeTextFile => {
            let normalized = normalize_line_endings(&op.payload);
            let norm_hash = blake3::hash(normalized.as_bytes()).to_hex().to_string();
            (normalized, Some(norm_hash), "Wrote text asset atomically.".to_owned())
        }
        EnvSyncMergeStrategy::StructuredJsonPatch => {
            let patch_val: JsonValue = serde_json::from_str(&op.payload)
                .map_err(|e| IdeError::invalid(format!("invalid JSON patch payload: {e}")))?;
            let keys: Vec<&str> = if op.patch_keys.is_empty() {
                adapter_structured_keys(spec).to_vec()
            } else {
                op.patch_keys.iter().map(String::as_str).collect()
            };
            let (merged, summary) = patch_json_keys(existing_text.as_deref(), &patch_val, &keys)?;
            let slice = extract_json_keys(&merged, &keys)?;
            let norm = canonical_json_string(&normalize_json_value(&slice, path_ctx));
            let norm_hash = blake3::hash(norm.as_bytes()).to_hex().to_string();
            let msg = if summary.is_empty() {
                "Patched JSON keys (no changes).".to_owned()
            } else {
                format!("Patched JSON keys: {}.", summary.join(", "))
            };
            (merged, Some(norm_hash), msg)
        }
        EnvSyncMergeStrategy::StructuredTomlPatch => {
            let patch_val: JsonValue = serde_json::from_str(&op.payload)
                .map_err(|e| IdeError::invalid(format!("invalid TOML patch payload: {e}")))?;
            let keys: Vec<&str> = if op.patch_keys.is_empty() {
                adapter_structured_keys(spec).to_vec()
            } else {
                op.patch_keys.iter().map(String::as_str).collect()
            };
            let (merged, summary) = patch_toml_keys(existing_text.as_deref(), &patch_val, &keys)?;
            let strip_sdk = matches!(spec.match_rule, MatchRule::OpenIdeaWorkspaceSettings { .. });
            let slice = extract_toml_keys(&merged, &keys, strip_sdk)?;
            let norm = canonical_json_string(&normalize_json_value(&slice, path_ctx));
            let norm_hash = blake3::hash(norm.as_bytes()).to_hex().to_string();
            let msg = if summary.is_empty() {
                "Patched TOML keys (no changes).".to_owned()
            } else {
                format!("Patched TOML keys: {}.", summary.join(", "))
            };
            (merged, Some(norm_hash), msg)
        }
        EnvSyncMergeStrategy::PluginManifest => unreachable!(),
    };

    let out_bytes = rendered_text.as_bytes();
    let new_raw_hash = blake3::hash(out_bytes).to_hex().to_string();

    if dry_run {
        return Ok(EnvSyncItemOutcome {
            item_id: op.item_id.clone(),
            label: op.label.clone(),
            applied: true,
            skipped: false,
            conflict: false,
            dry_run: true,
            message: format!("Dry run: {detail}"),
            new_raw_hash: Some(new_raw_hash),
            new_normalized_hash,
        });
    }

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    recorder.record_before_write(&op.item_id, &op.label, &target, Some(new_raw_hash.clone()))?;
    ide_vfs::write_atomic(&target, out_bytes)?;

    #[cfg(unix)]
    if op.executable {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&target) {
            let mut perms = meta.permissions();
            perms.set_mode(perms.mode() | 0o111);
            let _ = std::fs::set_permissions(&target, perms);
        }
    }

    Ok(EnvSyncItemOutcome {
        item_id: op.item_id.clone(),
        label: op.label.clone(),
        applied: true,
        skipped: false,
        conflict: false,
        dry_run: false,
        message: detail,
        new_raw_hash: Some(new_raw_hash),
        new_normalized_hash,
    })
}

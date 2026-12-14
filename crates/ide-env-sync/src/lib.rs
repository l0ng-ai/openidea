//! Dedicated Remote Environment Sync engine (#6657).
//!
//! Coordinates selective, bidirectional synchronization of coding-agent instructions,
//! memories, skills, slash commands, hooks, MCP configurations, OpenIDEA defaults,
//! plugins, and secrets between desktop and remote (`openidea-server`) hosts.

pub mod adapters;
pub mod backup;
pub mod baseline;
pub mod discover;
pub mod model;
pub mod orchestrator;
pub mod patch;
pub mod portability;
pub mod sync;

pub use model::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::{list_backups, rollback_snapshot};
    use crate::baseline::{BaselineEntry, HostBaseline, load_baseline, save_baseline};
    use crate::discover::{DiscoveryContext, discover_host_manifest, ensure_host_id};
    use crate::orchestrator::{PlanCache, validate_pull_trust};
    use crate::patch::{extract_json_keys, extract_toml_keys, patch_json_keys, patch_toml_keys};
    use crate::portability::{PathContext, scan_markdown_path_warnings};
    use crate::sync::{apply_write_ops, build_plan, build_preview, classify_three_way, transform_structured_payload};
    use std::collections::BTreeMap;
    use tempfile::TempDir;

    fn write_file(path: &std::path::Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    #[test]
    fn three_way_classification_uses_hashes_without_mtime() {
        assert_eq!(classify_three_way(Some("a"), None, None), EnvSyncItemStatus::New);
        assert_eq!(classify_three_way(None, Some("a"), None), EnvSyncItemStatus::RemoteOnly);
        assert_eq!(classify_three_way(Some("a"), Some("a"), Some("b")), EnvSyncItemStatus::Identical);
        assert_eq!(classify_three_way(Some("b"), Some("a"), Some("a")), EnvSyncItemStatus::Modified);
        assert_eq!(classify_three_way(Some("a"), Some("b"), Some("a")), EnvSyncItemStatus::RemoteNewer);
        assert_eq!(classify_three_way(Some("b"), Some("c"), Some("a")), EnvSyncItemStatus::Conflict);
        assert_eq!(classify_three_way(Some("b"), Some("c"), None), EnvSyncItemStatus::Conflict);
    }

    #[test]
    fn rebuilt_remote_marker_resets_baseline_instead_of_flagging_deletes() {
        let local_tmp = TempDir::new().unwrap();
        let remote_tmp = TempDir::new().unwrap();
        write_file(&local_tmp.path().join(".claude/CLAUDE.md"), "# User rules\n");

        let local = discover_host_manifest(&DiscoveryContext {
            home_dir: local_tmp.path(),
            config_dir: &local_tmp.path().join(".openidea/config"),
            data_dir: &local_tmp.path().join(".openidea/data"),
            workspace_root: None,
            probe_commands: &[],
        })
        .unwrap();

        let remote = discover_host_manifest(&DiscoveryContext {
            home_dir: remote_tmp.path(),
            config_dir: &remote_tmp.path().join(".openidea/config"),
            data_dir: &remote_tmp.path().join(".openidea/data"),
            workspace_root: None,
            probe_commands: &[],
        })
        .unwrap();

        let mut baseline = HostBaseline {
            host_key: "devcontainer://proj".to_owned(),
            remote_host_id: Some("old-container-uuid".to_owned()),
            entries: BTreeMap::new(),
        };
        let item_id = local.items[0].id.clone();
        baseline.entries.insert(
            item_id.clone(),
            BaselineEntry {
                normalized_hash: local.items[0].normalized_hash.clone(),
                rewrites: Vec::new(),
                last_synced_ms: 1,
            },
        );

        let plan = build_plan("devcontainer://proj", &local, &remote, &baseline);
        assert!(plan.remote_rebuilt);
        let planned = plan.items.iter().find(|i| i.id == item_id).unwrap();
        assert_eq!(planned.status, EnvSyncItemStatus::New);
        assert!(planned.baseline_hash.is_none());
    }

    #[test]
    fn key_level_json_patch_preserves_remote_auth_and_history() {
        let remote_claude = r#"{
  "oauthAccount": { "email": "dev@example.com" },
  "projects": { "/home/remote/app": { "history": ["hi"] } },
  "mcpServers": {
    "remote-only": { "command": "remote-mcp" },
    "shared": { "command": "old" }
  }
}"#;
        let local_claude = r#"{
  "oauthAccount": { "email": "local@example.com" },
  "mcpServers": {
    "shared": { "command": "new" },
    "local-added": { "command": "npx" }
  }
}"#;
        let patch = extract_json_keys(local_claude, &["mcpServers"]).unwrap();
        let (merged, summary) = patch_json_keys(Some(remote_claude), &patch, &["mcpServers"]).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&merged).unwrap();

        assert_eq!(parsed["oauthAccount"]["email"], "dev@example.com");
        assert_eq!(parsed["projects"]["/home/remote/app"]["history"][0], "hi");
        assert_eq!(parsed["mcpServers"]["remote-only"]["command"], "remote-mcp");
        assert_eq!(parsed["mcpServers"]["shared"]["command"], "new");
        assert_eq!(parsed["mcpServers"]["local-added"]["command"], "npx");
        assert!(summary.iter().any(|s| s.contains("mcpServers.shared")));
        assert!(summary.iter().any(|s| s.contains("mcpServers.local-added")));
    }

    #[test]
    fn key_level_toml_patch_preserves_unrelated_settings_and_includes_mcp_enabled() {
        let remote_toml = r#"# Remote comment
[editor]
fontSize = 15

[mcpServer]
enabled = false
port = 9999
"#;
        let local_toml = r#"[mcpServer]
enabled = true

[agents.mcpServers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
"#;
        let patch = extract_toml_keys(local_toml, &["agents.mcpServers", "mcpServer.enabled"], false).unwrap();
        let (merged, _) =
            patch_toml_keys(Some(remote_toml), &patch, &["agents.mcpServers", "mcpServer.enabled"]).unwrap();
        assert!(merged.contains("# Remote comment"));
        assert!(merged.contains("fontSize = 15"));
        assert!(merged.contains("port = 9999"));
        let parsed: toml::Value = toml::from_str(&merged).unwrap();
        assert_eq!(parsed["mcpServer"]["enabled"].as_bool(), Some(true));
        assert_eq!(parsed["agents"]["mcpServers"]["github"]["command"].as_str(), Some("npx"));
    }

    #[test]
    fn reversible_path_rewrite_prevents_permanent_drift_and_inverts_on_pull() {
        let local_ctx = PathContext {
            home_dir: "/Users/alice".to_owned(),
            workspace_root: Some("/Users/alice/src/app".to_owned()),
            os: "macos".to_owned(),
        };
        let remote_ctx = PathContext {
            home_dir: "/home/coder".to_owned(),
            workspace_root: Some("/home/coder/app".to_owned()),
            os: "linux".to_owned(),
        };
        let local_slice = r#"{
  "mcpServers": {
    "tools": {
      "command": "/opt/homebrew/bin/mise",
      "args": ["--cd", "/Users/alice/src/app", "--config", "/Users/alice/.config/mise.toml"]
    }
  }
}"#;
        let mut rewrites_map = BTreeMap::new();
        rewrites_map.insert("/opt/homebrew/bin/mise".to_owned(), "mise".to_owned());

        let (pushed, rewrites) =
            transform_structured_payload(local_slice, &local_ctx, &remote_ctx, &rewrites_map).unwrap();
        assert_eq!(pushed["mcpServers"]["tools"]["command"], "mise");
        assert_eq!(pushed["mcpServers"]["tools"]["args"][1], "/home/coder/app");
        assert_eq!(pushed["mcpServers"]["tools"]["args"][3], "/home/coder/.config/mise.toml");
        assert!(!rewrites.is_empty());

        // Pull back: inverse transform restores desktop workspace and home paths!
        let pushed_str = serde_json::to_string(&pushed).unwrap();
        let (pulled, _) = transform_structured_payload(&pushed_str, &remote_ctx, &local_ctx, &BTreeMap::new()).unwrap();
        assert_eq!(pulled["mcpServers"]["tools"]["args"][1], "/Users/alice/src/app");
        assert_eq!(pulled["mcpServers"]["tools"]["args"][3], "/Users/alice/.config/mise.toml");
    }

    #[test]
    fn markdown_paths_are_flagged_never_auto_rewritten() {
        let ctx = PathContext { home_dir: "/Users/alice".to_owned(), workspace_root: None, os: "macos".to_owned() };
        let text = "Use /Users/alice/.local/bin/tool and /opt/homebrew/bin/rg.\n";
        let hints = scan_markdown_path_warnings(text, &ctx);
        assert!(hints.len() >= 2);
        assert!(hints.iter().all(|h| !h.reversible && h.suggested.is_none()));
    }

    #[test]
    fn cas_rejects_concurrent_write_and_rollback_restores_backup() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let config = home.join(".openidea/config");
        let data = home.join(".openidea/data");
        let target = home.join(".claude/CLAUDE.md");
        write_file(&target, "original remote text\n");
        let orig_hash = blake3::hash(b"original remote text\n").to_hex().to_string();

        // 1. Wrong expected hash -> CAS conflict, file untouched.
        let bad_req = EnvSyncRemoteApplyRequest {
            host_key: "ssh://devbox".to_owned(),
            direction: EnvSyncDirection::Push,
            dry_run: false,
            ops: vec![EnvSyncWriteOp {
                item_id: "claude.user.instructions::.claude/CLAUDE.md".to_owned(),
                adapter_id: "claude.user.instructions".to_owned(),
                scope: EnvSyncScope::User,
                category: EnvSyncCategory::Instructions,
                merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
                relative_path: ".claude/CLAUDE.md".to_owned(),
                label: "CLAUDE.md".to_owned(),
                expected_raw_hash: Some("stale-hash".to_owned()),
                payload: "new text\n".to_owned(),
                patch_keys: Vec::new(),
                executable: false,
                plugin_files: BTreeMap::new(),
                delete_target: false,
            }],
        };
        let res = apply_write_ops(&home, &config, &data, None, "remote", &bad_req).unwrap();
        assert_eq!(res.conflict_count, 1);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "original remote text\n");

        // 2. Correct expected hash -> writes atomically and records backup snapshot.
        let mut ok_req = bad_req;
        ok_req.ops[0].expected_raw_hash = Some(orig_hash);
        let res = apply_write_ops(&home, &config, &data, None, "remote", &ok_req).unwrap();
        assert_eq!(res.applied_count, 1);
        let snap_id = res.snapshot_id.expect("backup snapshot id");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new text\n");

        // 3. Rollback restores original contents cleanly.
        let backups = list_backups(&data, "remote");
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].id, snap_id);
        let rolled = rollback_snapshot(&data, &snap_id).unwrap();
        assert_eq!(rolled.restored_count, 1);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "original remote text\n");
    }

    #[test]
    fn workspace_git_ignored_is_opt_in_and_crlf_normalizes_identically() {
        let local_tmp = TempDir::new().unwrap();
        let remote_tmp = TempDir::new().unwrap();
        write_file(&local_tmp.path().join(".gitignore"), "CLAUDE.local.md\n");
        write_file(&local_tmp.path().join("CLAUDE.local.md"), "line1\r\nline2\r\n");
        write_file(&remote_tmp.path().join("CLAUDE.local.md"), "line1\nline2\n");

        let local = discover_host_manifest(&DiscoveryContext {
            home_dir: &local_tmp.path().join("h"),
            config_dir: &local_tmp.path().join("c"),
            data_dir: &local_tmp.path().join("d"),
            workspace_root: Some(local_tmp.path()),
            probe_commands: &[],
        })
        .unwrap();
        let remote = discover_host_manifest(&DiscoveryContext {
            home_dir: &remote_tmp.path().join("h"),
            config_dir: &remote_tmp.path().join("c"),
            data_dir: &remote_tmp.path().join("d"),
            workspace_root: Some(remote_tmp.path()),
            probe_commands: &[],
        })
        .unwrap();

        let item = local.items.iter().find(|i| i.relative_path == "CLAUDE.local.md").unwrap();
        assert!(item.git_ignored);
        let plan = build_plan("wsl://ubuntu", &local, &remote, &HostBaseline::default());
        let planned = plan.items.iter().find(|i| i.relative_path == "CLAUDE.local.md").unwrap();
        assert_eq!(planned.status, EnvSyncItemStatus::Identical);
        assert!(!planned.default_selected);
    }

    #[test]
    fn host_id_persists_baseline_plan_cache_and_pull_trust_guard_work() {
        let tmp = TempDir::new().unwrap();
        let id1 = ensure_host_id(tmp.path()).unwrap();
        let id2 = ensure_host_id(tmp.path()).unwrap();
        assert_eq!(id1, id2);

        let mut b = load_baseline(tmp.path(), "ssh://box");
        b.remote_host_id = Some(id1);
        save_baseline(tmp.path(), &b).unwrap();
        assert_eq!(load_baseline(tmp.path(), "ssh://box").remote_host_id, b.remote_host_id);

        let hook_item = EnvSyncPlanItem {
            id: "claude.user.hooks_settings::.claude/settings.json".to_owned(),
            adapter_id: "claude.user.hooks_settings".to_owned(),
            adapter_version: 1,
            scope: EnvSyncScope::User,
            category: EnvSyncCategory::Hooks,
            agent: EnvSyncAgent::Claude,
            trust: EnvSyncTrust::Executable,
            merge_strategy: EnvSyncMergeStrategy::StructuredJsonPatch,
            label: "Claude Code Hooks".to_owned(),
            display_path: "~/.claude/settings.json".to_owned(),
            relative_path: ".claude/settings.json".to_owned(),
            status: EnvSyncItemStatus::RemoteOnly,
            has_path_rewrite: false,
            default_selected: false,
            git_ignored: false,
            executable: false,
            case_collision: false,
            local_size_bytes: None,
            remote_size_bytes: Some(42),
            local_raw_hash: None,
            remote_raw_hash: Some("abc".to_owned()),
            normalized_local_hash: None,
            normalized_remote_hash: Some("abc".to_owned()),
            baseline_hash: None,
            portability_hints: Vec::new(),
            warnings: Vec::new(),
            plugin_meta: None,
            conflict_default: EnvSyncConflictAction::Skip,
        };
        let plan = EnvSyncPlan {
            host_key: "ssh://box".to_owned(),
            remote_host_id: "uuid".to_owned(),
            remote_rebuilt: false,
            remote_os: "linux".to_owned(),
            remote_arch: "x86_64".to_owned(),
            local_os: "macos".to_owned(),
            local_home: "/Users/a".to_owned(),
            remote_home: "/home/a".to_owned(),
            local_workspace: None,
            remote_workspace: None,
            adapter_schema_version: 1,
            items: vec![hook_item],
            counts: EnvSyncPlanCounts::default(),
        };

        let cache = PlanCache::default();
        cache.put("ssh://box", &None, &plan);
        assert!(cache.get("ssh://box", &None).is_some());
        cache.invalidate_host("ssh://box");
        assert!(cache.get("ssh://box", &None).is_none());

        let pull_req = EnvSyncApplyRequest {
            direction: EnvSyncDirection::Pull,
            dry_run: false,
            allow_executable_pull: false,
            items: vec![EnvSyncApplyItem {
                item_id: "claude.user.hooks_settings::.claude/settings.json".to_owned(),
                conflict_action: EnvSyncConflictAction::UseSource,
                rewrite_binaries: BTreeMap::new(),
                delete_target: false,
            }],
        };
        assert!(validate_pull_trust(&plan, &pull_req).is_err());
        let mut allowed_req = pull_req;
        allowed_req.allow_executable_pull = true;
        assert!(validate_pull_trust(&plan, &allowed_req).is_ok());
    }

    #[test]
    fn preview_warns_on_executable_pull() {
        let item = EnvSyncPlanItem {
            id: "claude.user.hooks_settings::.claude/settings.json".to_owned(),
            adapter_id: "claude.user.hooks_settings".to_owned(),
            adapter_version: 1,
            scope: EnvSyncScope::User,
            category: EnvSyncCategory::Hooks,
            agent: EnvSyncAgent::Claude,
            trust: EnvSyncTrust::Executable,
            merge_strategy: EnvSyncMergeStrategy::StructuredJsonPatch,
            label: "Claude Code Hooks".to_owned(),
            display_path: "~/.claude/settings.json".to_owned(),
            relative_path: ".claude/settings.json".to_owned(),
            status: EnvSyncItemStatus::RemoteOnly,
            has_path_rewrite: false,
            default_selected: false,
            git_ignored: false,
            executable: false,
            case_collision: false,
            local_size_bytes: None,
            remote_size_bytes: Some(42),
            local_raw_hash: None,
            remote_raw_hash: Some("abc".to_owned()),
            normalized_local_hash: None,
            normalized_remote_hash: Some("abc".to_owned()),
            baseline_hash: None,
            portability_hints: Vec::new(),
            warnings: Vec::new(),
            plugin_meta: None,
            conflict_default: EnvSyncConflictAction::Skip,
        };
        let preview = build_preview(
            &item,
            EnvSyncDirection::Pull,
            None,
            Some(r#"{"hooks":{"PreToolUse":[{"command":"echo hi"}]}}"#),
            &PathContext::default(),
            &PathContext::default(),
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(preview.executable_warning.is_some());
        assert!(preview.after_text.contains("PreToolUse"));
    }
}

//! Integration tests for remote `env_sync_*` RPC ops (manifest, read, CAS apply, live settings reload, backup & rollback).

use ide_core::SharedSink;
use ide_env_sync::{
    EnvSyncApplyResult, EnvSyncBackupSummary, EnvSyncCategory, EnvSyncDirection, EnvSyncHostManifest,
    EnvSyncMergeStrategy, EnvSyncReadItemRequest, EnvSyncReadItemResponse, EnvSyncRemoteApplyRequest,
    EnvSyncRollbackResult, EnvSyncScope, EnvSyncWriteOp,
};
use ide_host::rpc::{self, Dispatcher, Invoke};
use ide_host::{Host, HostConfig};
use ide_jsonrpc::{NoopHandler, Peer};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_env_sync_rpc_manifest_apply_cas_and_rollback() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let host = Arc::new(Host::new(HostConfig {
        config_dir: base.join("config"),
        data_dir: base.join("data"),
        local_data_dir: base.join("data"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(ide_core::NullSink) as SharedSink),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: false,
    }));

    let proj = base.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    host.trust.decide(&proj, true, false).unwrap();
    host.open_project("main", &proj).unwrap();

    let dispatcher = Dispatcher::standard();
    let cmds = dispatcher.commands();
    assert!(cmds.contains(&"env_sync_remote_manifest"));
    assert!(cmds.contains(&"env_sync_remote_read"));
    assert!(cmds.contains(&"env_sync_remote_apply"));
    assert!(cmds.contains(&"env_sync_remote_backups"));
    assert!(cmds.contains(&"env_sync_remote_rollback"));

    let (server_io, client_io) = tokio::io::duplex(64 * 1024);
    let (s_read, s_write) = tokio::io::split(server_io);
    let (c_read, c_write) = tokio::io::split(client_io);

    let server_peer = Arc::new(OnceLock::new());
    let serve_host = host.clone();
    let serve_task = tokio::spawn(rpc::serve(serve_host, dispatcher, server_peer, s_read, s_write));
    let client_peer = Peer::connect(c_read, c_write, Arc::new(NoopHandler));

    // 1. Call `env_sync_remote_manifest` over JSON-RPC.
    let manifest: EnvSyncHostManifest = client_peer
        .request(
            "invoke",
            Invoke {
                window: "main".into(),
                cmd: "env_sync_remote_manifest".into(),
                args: json!({ "probeCommands": ["sh"] }),
            },
            None,
        )
        .await
        .unwrap();
    assert!(!manifest.host_id.is_empty());

    // 2. Call `env_sync_remote_apply` to patch OpenIDEA global settings (`mcpServer.enabled = true`).
    let apply_req = EnvSyncRemoteApplyRequest {
        host_key: "ssh://test".into(),
        direction: EnvSyncDirection::Push,
        dry_run: false,
        ops: vec![EnvSyncWriteOp {
            item_id: "openidea.user.mcp::.openidea/config/settings.toml".into(),
            adapter_id: "openidea.user.mcp".into(),
            scope: EnvSyncScope::User,
            category: EnvSyncCategory::McpConfig,
            merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
            relative_path: ".openidea/config/settings.toml".into(),
            label: "OpenIDEA MCP Servers".into(),
            expected_raw_hash: None,
            payload: json!({ "mcpServer": { "enabled": true } }).to_string(),
            patch_keys: vec!["mcpServer.enabled".into()],
            executable: false,
            plugin_files: BTreeMap::new(),
            delete_target: false,
        }],
    };
    let applied: EnvSyncApplyResult = client_peer
        .request(
            "invoke",
            Invoke {
                window: "main".into(),
                cmd: "env_sync_remote_apply".into(),
                args: json!({ "request": apply_req }),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(applied.applied_count, 1);
    let snapshot_id = applied.snapshot_id.expect("backup snapshot recorded");
    assert!(host.global_settings.effective().mcp_server.enabled);

    // 3. Read back via `env_sync_remote_read`.
    let reads: Vec<EnvSyncReadItemResponse> = client_peer
        .request(
            "invoke",
            Invoke {
                window: "main".into(),
                cmd: "env_sync_remote_read".into(),
                args: json!({
                    "requests": [EnvSyncReadItemRequest {
                        item_id: "openidea.user.mcp::.openidea/config/settings.toml".into(),
                        adapter_id: "openidea.user.mcp".into(),
                        scope: EnvSyncScope::User,
                        merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
                        relative_path: ".openidea/config/settings.toml".into(),
                    }]
                }),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(reads.len(), 1);
    assert!(reads[0].exists);
    assert!(reads[0].content.contains("true"));

    // 4. List backups and roll back cleanly.
    let backups: Vec<EnvSyncBackupSummary> = client_peer
        .request(
            "invoke",
            Invoke { window: "main".into(), cmd: "env_sync_remote_backups".into(), args: json!({}) },
            None,
        )
        .await
        .unwrap();
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0].id, snapshot_id);

    let rolled: EnvSyncRollbackResult = client_peer
        .request(
            "invoke",
            Invoke {
                window: "main".into(),
                cmd: "env_sync_remote_rollback".into(),
                args: json!({ "snapshotId": snapshot_id }),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(rolled.restored_count, 1);
    assert!(!host.global_settings.effective().mcp_server.enabled);

    client_peer.kill();
    let _ = serve_task.await;
}

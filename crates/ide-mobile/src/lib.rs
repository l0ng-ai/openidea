//! Shared Rust mobile companion core for OpenIDEA Mobile.
//!
//! Pure-Rust SSH (`russh` with pinned SHA-256 host key verification), `ide-jsonrpc`,
//! 1-scan QR public key deployment, multi-machine Inbox triage, and Demo Mode —
//! free of desktop crates so it cross-compiles cleanly to iOS and Android.

pub mod demo;
pub mod hub_client;
pub mod identity;
pub mod manager;
pub mod pair_client;
pub mod protocol;

pub use demo::{
    DemoAgentDetail, DemoAgentTurn, DemoCluster, DemoEditorBuffer, DemoPermissionPrompt, DemoRunBuffer,
    DemoTerminalBuffer,
};
pub use hub_client::{HubClient, HubNotificationSink};
pub use identity::{FileKeyVault, KeyVault, MemoryKeyVault, MobileIdentity};
pub use manager::{
    CompanionStateSnapshot, MachineConnectionState, MachineView, MobileCompanionManager, MobileInboxItem, SearchHit,
    reconnect_backoff_secs,
};
pub use pair_client::{PairedMachineConfig, QrPairPayload, complete_qr_pairing, parse_qr_payload};
pub use protocol::{
    AgentStatus, AgentTaskSummary, DirEntry, DiscoveredHost, HubInfo, HubSnapshot, InboxItem, InboxUrgency,
    MOBILE_HUB_PROTOCOL, MobileError, MobileResult, OpenDocumentSummary, ProjectTabSnapshot, ProvisionedProject,
    ProvisionedRemote, ProvisionedRemoteCatalog, RecentProject, RunInfo, TerminalSessionInfo,
};

#[cfg(test)]
mod integration_tests {
    use super::*;
    use ide_host::mobile_pair::{MobilePairManager, MobilePairState, list_paired_devices};
    use std::net::SocketAddr;
    use std::time::Duration;

    #[tokio::test]
    async fn end_to_end_qr_pairing_deploys_ed25519_key_and_pins_host_fingerprint() {
        let server_home = tempfile::tempdir().unwrap();
        let mobile_data = tempfile::tempdir().unwrap();
        let vault = FileKeyVault::new(mobile_data.path());

        let server_mgr = MobilePairManager::default();
        let session = server_mgr
            .start(
                server_home.path().to_path_buf(),
                Some("linux-devbox".into()),
                Some(30),
                Some(SocketAddr::from(([127, 0, 0, 1], 0))),
            )
            .await
            .unwrap();

        let companion = MobileCompanionManager::new(mobile_data.path().to_path_buf(), &vault).unwrap();
        assert!(companion.is_demo_mode());

        let paired = companion.pair_via_qr(&session.pair_uri, "iPhone 16 Pro").await.unwrap();
        assert_eq!(paired.label, "linux-devbox");
        assert_eq!(paired.host, "127.0.0.1");
        assert_eq!(paired.host_fingerprint, session.host_fingerprint);
        assert!(!companion.is_demo_mode());

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(matches!(server_mgr.status().state, MobilePairState::Paired { .. }));
        let devices = list_paired_devices(server_home.path()).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].name, "iPhone 16 Pro");
        assert_eq!(devices[0].fingerprint, companion.identity().fingerprint());
    }

    #[tokio::test]
    async fn end_to_end_hub_client_talks_to_mobile_hub_over_duplex_stream() {
        let base = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join("my-repo/.git")).unwrap();

        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let (sr, sw) = tokio::io::split(server_io);
        let (cr, cw) = tokio::io::split(client_io);

        let srv_base = base.path().to_path_buf();
        let srv_home = home.path().to_path_buf();
        let server_task = tokio::spawn(async move {
            ide_host::mobile_hub::serve(srv_base, srv_home, sr, sw).await;
        });

        let client = HubClient::connect_stream(cr, cw, None).await.unwrap();
        let info = client.info().await.unwrap();
        assert_eq!(info.protocol, ide_host::mobile_hub::MOBILE_HUB_PROTOCOL);

        let snap = client.snapshot().await.unwrap();
        assert_eq!(snap.info.home, home.path().to_string_lossy());

        let entries = client.list_dir("~").await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "my-repo");
        assert!(entries[0].is_git_repo);

        client.close();
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn demo_manager_handles_inbox_pin_approval_open_project_editor_save_and_search() {
        let data = tempfile::tempdir().unwrap();
        let vault = MemoryKeyVault::default();
        let mgr = MobileCompanionManager::new(data.path().to_path_buf(), &vault).unwrap();

        let state = mgr.state_snapshot();
        assert!(state.demo_mode);
        assert_eq!(state.machines.len(), 2);
        assert_eq!(state.inbox[0].item.task_id, "task-daemon-mux");
        assert_eq!(state.inbox[0].item.urgency, InboxUrgency::NeedsInput);

        // Pinning promotes a Ready task to top of Inbox.
        assert!(mgr.toggle_pin("task-qr-pair"));
        mgr.mark_read("task-qr-pair");
        let after_pin = mgr.state_snapshot();
        assert_eq!(after_pin.inbox[0].item.task_id, "task-qr-pair");
        assert!(!after_pin.inbox[0].unread);

        // Approving permission updates agent state and resolves NeedsInput.
        let detail = mgr.demo().respond_permission("demo-linux-devbox", "task-daemon-mux", "approve").unwrap();
        assert_eq!(detail.permission.unwrap().resolved.as_deref(), Some("approve"));

        // Opening a recent project adds it under linux-devbox.
        let opened = mgr.open_project("demo-linux-devbox", "/home/dev/git/openidea-kubernetes").await.unwrap();
        assert_eq!(opened.name, "openidea-kubernetes");

        // Saving editor marks buffer clean.
        let saved = mgr
            .demo()
            .save_editor("demo-linux-devbox", "/home/dev/git/openidea/crates/ide-host/src/rpc.rs", "// updated\n")
            .unwrap();
        assert!(!saved.dirty);

        // Search Everywhere finds open editor tabs across machines.
        let hits = mgr.search_everywhere("rpc.rs");
        assert!(hits.iter().any(|h| h.kind == "editor" && h.title == "rpc.rs"));
        assert_eq!(reconnect_backoff_secs(0), 2);
        assert_eq!(reconnect_backoff_secs(10), 120);

        // Demo Run tabs support Stop & Rerun state transitions.
        let stopped = mgr.demo().stop_run("demo-linux-devbox", 101).unwrap();
        assert!(!stopped.running);
        assert_eq!(stopped.exit_code, Some(130));
        let restarted = mgr.demo().rerun("demo-linux-devbox", 101).unwrap();
        assert!(restarted.running);
        assert_eq!(restarted.exit_code, None);

        // Importing a Desktop-provisioned remote catalog persists remotes and exits Demo Mode.
        let imported = mgr
            .import_desktop_catalog(ProvisionedRemoteCatalog {
                desktop_name: "MacBook Pro".into(),
                remotes: vec![ProvisionedRemote {
                    id: "ssh-devbox".into(),
                    label: "devbox-1".into(),
                    host: "100.84.12.9".into(),
                    ssh_port: 22,
                    user: "dengliu".into(),
                    host_fingerprint: "SHA256:TestHostFp".into(),
                    iroh_addr: None,
                    transport: "directSsh".into(),
                    projects: vec![ProvisionedProject {
                        path: "/home/dengliu/git/openidea".into(),
                        name: "openidea".into(),
                        opened_at_ms: 1765200000000.0,
                    }],
                    provisioned_key: true,
                    error: None,
                }],
            })
            .unwrap();
        assert_eq!(imported.len(), 1);
        assert!(!mgr.is_demo_mode());
        let after_import = mgr.state_snapshot();
        assert_eq!(after_import.machines.len(), 1);
        assert_eq!(after_import.machines[0].config.known_projects.len(), 1);
    }
}

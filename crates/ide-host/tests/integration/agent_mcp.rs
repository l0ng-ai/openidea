//! External MCP servers in Settings › Agents, as the host stores and lists them.

use crate::common;

use ide_agent::{McpScope, McpServer, McpServerInput};
use ide_core::settings::McpTransport;
use ide_host::Host;
use ide_host::ops::agent::{
    agent_mcp_import as mcp_import, agent_mcp_list as mcp_list, agent_mcp_remove as mcp_remove,
    agent_mcp_save as mcp_save, agent_mcp_set_enabled as mcp_set_enabled,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn open(base: &Path) -> (Arc<Host>, PathBuf) {
    let root = ide_core::canonicalize(base).unwrap().join("project");
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    let host = Arc::new(Host::new(common::host_config(base)));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    (host, root)
}

fn enabled(list: &[McpServer], id: &str) -> bool {
    list.iter().find(|s| s.id == id).unwrap_or_else(|| panic!("{id} not listed: {list:?}")).enabled
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_servers_from_the_project_file_stay_off_until_the_user_turns_them_on() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = open(tmp.path());
    let settings_file = root.join(".openidea/settings.toml");
    std::fs::write(&settings_file, "[agents.mcpServers.helper]\ncommand = \"node\"\nargs = [\"helper.js\"]\n").unwrap();
    host.project("main").unwrap().settings.reload();

    assert!(!enabled(&mcp_list(&host, "main").await.unwrap(), "workspace::helper"));
    assert!(enabled(
        &mcp_set_enabled(&host, "main", "workspace::helper".into(), true).await.unwrap(),
        "workspace::helper"
    ));
    assert!(enabled(&mcp_list(&host, "main").await.unwrap(), "workspace::helper"));

    // A changed definition is off again until turned back on.
    std::fs::write(&settings_file, "[agents.mcpServers.helper]\ncommand = \"node\"\nargs = [\"other.js\"]\n").unwrap();
    host.project("main").unwrap().settings.reload();
    assert!(!enabled(&mcp_list(&host, "main").await.unwrap(), "workspace::helper"));

    // What the user adds in Settings is on.
    let saved = mcp_save(
        &host,
        "main",
        McpServerInput {
            id: None,
            name: "mine".into(),
            scope: McpScope::Workspace,
            transport: McpTransport::Stdio,
            enabled: true,
            command: Some("uvx".into()),
            args: vec!["mcp-server-git".into()],
            env: vec![],
            url: None,
            headers: vec![],
            agents: vec![],
            registry_name: None,
            registry_url: None,
        },
    )
    .await
    .unwrap();
    assert!(enabled(&saved, "workspace::mine"));

    // Imported servers come from the project's own files: off until turned on.
    std::fs::write(root.join(".mcp.json"), r#"{"mcpServers":{"imported":{"command":"uvx","args":["x"]}}}"#).unwrap();
    let imported = mcp_import(&host, "main").await.unwrap();
    assert!(!enabled(&imported, "workspace::imported"));
    assert!(enabled(&imported, "workspace::mine"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registry_provenance_round_trips_survives_edit_and_uninstalls_cleanly() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, _root) = open(tmp.path());

    // Install from registry into User scope.
    let saved = mcp_save(
        &host,
        "main",
        McpServerInput {
            id: None,
            name: "playwright-mcp".into(),
            scope: McpScope::User,
            transport: McpTransport::Stdio,
            enabled: true,
            command: Some("npx".into()),
            args: vec!["-y".into(), "@playwright/mcp".into()],
            env: vec![],
            url: None,
            headers: vec![],
            agents: vec![],
            registry_name: Some("microsoft/playwright-mcp".into()),
            registry_url: Some("https://api.mcp.github.com".into()),
        },
    )
    .await
    .unwrap();
    let installed = saved.iter().find(|s| s.id == "user::playwright-mcp").expect("installed server present");
    assert_eq!(installed.registry_name.as_deref(), Some("microsoft/playwright-mcp"));
    assert_eq!(installed.registry_url.as_deref(), Some("https://api.mcp.github.com"));

    // Updating the server without re-sending registry fields preserves provenance.
    let edited = mcp_save(
        &host,
        "main",
        McpServerInput {
            id: Some("user::playwright-mcp".into()),
            name: "playwright-mcp".into(),
            scope: McpScope::User,
            transport: McpTransport::Stdio,
            enabled: true,
            command: Some("npx".into()),
            args: vec!["-y".into(), "@playwright/mcp".into(), "--headless".into()],
            env: vec![],
            url: None,
            headers: vec![],
            agents: vec!["copilot".into()],
            registry_name: None,
            registry_url: None,
        },
    )
    .await
    .unwrap();
    let after_edit = edited.iter().find(|s| s.id == "user::playwright-mcp").expect("edited server present");
    assert_eq!(after_edit.registry_name.as_deref(), Some("microsoft/playwright-mcp"));
    assert_eq!(after_edit.registry_url.as_deref(), Some("https://api.mcp.github.com"));
    assert_eq!(after_edit.agents, vec!["copilot"]);

    // One-click uninstall removes the server cleanly.
    let after_remove = mcp_remove(&host, "main", "user::playwright-mcp".into()).await.unwrap();
    assert!(!after_remove.iter().any(|s| s.id == "user::playwright-mcp"));
}

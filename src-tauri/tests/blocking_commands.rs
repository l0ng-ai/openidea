//! Tauri runs a sync command on the main thread, so disk I/O or a large diff there freezes the
//! window (input, painting, every other IPC call).

use ide_host::catalogue::Mode;

/// Commands that read or write project files, Local History or `.env` files, diff two
/// arbitrary texts, scan the project index or tree, split a SQL console or script, read agent
/// registries and transcripts, MCP settings and secrets, or call the OS keychain, open query consoles, search `PATH` for programs or create
/// directories: they must do
/// that work off the main thread. Commands that parse and validate another project's settings
/// recurse deeply enough to overflow the main thread's stack in a debug build on Windows.
const OFF_MAIN_THREAD: &[&str] = &[
    "project_workspace_members",
    "project_workspace_member_set",
    "window_group_current",
    "fs_create_file",
    "http_cookie_delete",
    "http_cookies",
    "http_cookies_clear",
    "http_history",
    "http_history_clear",
    "http_history_get",
    "history_list",
    "history_content",
    "find_files",
    "find_dirs",
    "find_symbols",
    "vcs_diff_hunks",
    "vcs_shelves",
    "vcs_shelf_delete",
    "vcs_shelf_rename",
    "vcs_shelf_patch",
    "vcs_changelists_load",
    "run_save_configs",
    "run_templates",
    "run_save_templates",
    "run_import_sources",
    "run_import_configs",
    "run_env_files",
    "agent_conversation",
    "agent_custom_import",
    "agent_custom_remove",
    "agent_custom_save",
    "agent_entries",
    "agent_providers",
    "agent_refresh_models",
    "agent_memory_list",
    "agent_memory_create",
    "agent_memory_promote",
    "agent_memory_delete",
    "agent_memory_reset_provider",
    "agent_plugins_list",
    "agent_plugins_set_enabled",
    "agent_plugins_add_marketplace",
    "agent_plugins_remove_marketplace",
    "agent_plugins_browse_marketplace",
    "agent_plugins_preview",
    "agent_plugins_install",
    "agent_automation_snapshot",
    "agent_automation_save",
    "agent_automation_set_enabled",
    "agent_automation_pause_all",
    "agent_automation_delete",
    "agent_automation_run_now",
    "agent_automation_runs",
    "agent_automation_mark_read",
    "agent_automation_export_markdown",
    "agent_automation_import_markdown",
    "plugin_post_events",
    "plugin_secrets",
    "plugin_set_active_file",
    "plugin_set_secret",
    "spring_route_sources",
    "python_route_sources",
    "php_route_sources",
    "aspnet_route_sources",
    "node_route_sources",
    "go_route_sources",
    "cucumber_sources",
    "cucumber_sources_for",
    "ssh_set_secret",
    "ssh_password_saved",
    "ssh_needs_secret",
    "settings_get",
    "settings_get_global",
    "settings_set",
    "db_statements",
    "agent_mcp_list",
    "agent_mcp_save",
    "agent_mcp_save_json",
    "agent_mcp_set_enabled",
    "agent_mcp_remove",
    "agent_mcp_import",
    "history_put_label",
    "xcode_bsp_setup",
    "db_console_path",
    "db_consoles",
    "db_consoles_dir",
    "fs_create_dir",
    "fs_scratches_dir",
    "term_available_shells",
    "vcs_detected_git",
];

#[test]
fn disk_and_diff_commands_stay_off_the_main_thread() {
    let declarations = openidea_lib::declarations();
    let on_main: Vec<_> = OFF_MAIN_THREAD
        .iter()
        .filter(|name| {
            let declared = declarations.iter().find(|c| c.name == **name);
            declared.unwrap_or_else(|| panic!("no command {name}")).mode == Mode::Sync
        })
        .collect();
    assert!(on_main.is_empty(), "synchronous commands run on the main thread: {on_main:?}");
}

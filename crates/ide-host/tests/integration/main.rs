#[path = "../common/mod.rs"]
mod common;

mod agent_approvals;
mod agent_automations;
mod agent_env_secrets;
mod agent_mcp;
#[cfg(unix)]
mod agent_model_refresh;
#[cfg(unix)]
mod agent_review;
#[cfg(unix)]
mod agent_review_background;
mod agent_search;
#[cfg(unix)]
mod android_problems;
#[cfg(unix)]
mod android_resources;
mod attached_excludes;
mod binary_args;
#[cfg(unix)]
mod close_project;
mod container_php_real;
#[cfg(unix)]
mod container_python_real;
mod copy_java_package;
mod csharpier;
mod data_dirs;
mod db_consoles;
mod debug_jvm_memory_ipc;
mod deployment_external;
#[cfg(target_os = "linux")]
mod devcontainer_ssh;
mod directory_sync;
mod distribution;
#[cfg(unix)]
mod docker_run_targets_real;
mod external_log;
mod file_language;
mod folder_moved;
mod go_fix;
mod gradle_linkage;
mod groovy_excluded_classpath;
mod ij_svn_roots;
mod ilspy;
mod java_analyzer_encoding;
mod java_analyzer_exclusions;
mod java_analyzer_hard_wrap;
mod java_analyzer_profile_indent;
mod java_build;
mod java_builds_while_open;
mod jdtls_excluded_checkout;
mod light_edit;
#[cfg(unix)] // Its fake tools are executable scripts.
mod light_edit_trust;
mod maven_external;
mod maven_reload_all;
mod mcp;
mod mcp_secrets;
mod nav_inheritance;
mod nav_string_keys;
#[cfg(windows)]
mod network_images;
mod open_project;
mod outer_ignore;
mod outer_ignore_random;
mod plugin_agent_limits;
mod plugin_apis;
mod plugin_clipboard;
mod plugin_code_actions;
mod plugin_code_semantics;
mod plugin_commit;
mod plugin_commit_svn;
mod plugin_completion_list;
mod plugin_completion_resolve;
mod plugin_data_tools;
mod plugin_database_open;
mod plugin_definition_origin;
mod plugin_dependencies;
mod plugin_diagnostics;
mod plugin_hover;
mod plugin_hover_image;
mod plugin_indexing;
mod plugin_inlay_hints;
mod plugin_inline_completion;
mod plugin_input_method;
mod plugin_install_set;
mod plugin_language_features;
mod plugin_merge_editor;
mod plugin_net_redirects;
mod plugin_net_start;
mod plugin_problems_changed;
mod plugin_project_structure;
mod plugin_project_view;
mod plugin_refactoring;
mod plugin_remote_events;
mod plugin_remote_fonts;
mod plugin_rename;
mod plugin_run_anything;
mod plugin_run_metrics;
mod plugin_run_output;
mod plugin_run_refresh;
mod plugin_script_libraries;
mod plugin_semantic_tokens;
mod plugin_server_commands;
mod plugin_symbols;
mod plugin_syntax_decorations;
mod plugin_timers;
mod plugin_view_badge;
mod plugin_watch_paths;
mod plugin_web_tabs;
mod plugin_window_focus;
mod plugin_workbench;
mod pom_encoding;
mod properties;
mod pytest_fixtures;
mod python_move;
mod python_rename_comments;
mod python_signature;
mod python_signature_ops;
#[cfg(unix)]
mod remote_daemon;
#[cfg(unix)]
mod remote_plugins;
mod replace_all;
mod replace_stale;
mod roslyn_doc_comment;
mod roslyn_editorconfig;
mod roslyn_hints;
mod roslyn_metadata_as_source;
mod roslyn_project_references;
mod roslyn_unity;
mod rpc;
mod run_configs;
mod sbt_linkage;
mod search_encoding;
mod settings_file_watch;
mod settings_folder_events;
mod settings_sync;
mod shared_project;
mod spell_check;
mod spell_dictionary;
mod ssh_terminal;
mod svg_icons;
mod svn;
// Runs the machine's commands with `sh`.
#[cfg(unix)]
mod swarm_machines;
mod syntax_functions;
#[cfg(any(unix, windows))]
mod terminal_images;
mod trust;
#[cfg(unix)]
mod trust_git_binary;
mod trust_vcs_sweep;
mod unity;
mod vcs_backends;
mod vcs_blame_watch;
mod vcs_class_revision;
mod vcs_delete_added;
mod vcs_documents;
mod vcs_encoding;
mod vcs_flow;
mod vcs_mailmap_watch;
mod vcs_move;
mod vcs_revision_documents;
mod vcs_roots;
mod vcs_shelf_roots;
mod vcs_watcher_moved_repository;
mod vcs_worktrees;
mod web_content_refs;
#[cfg(unix)]
mod web_server_claude_ide;
#[cfg(windows)]
mod windows_host;
mod workspace_edits;
mod workspace_framework_modes;
mod workspaces;

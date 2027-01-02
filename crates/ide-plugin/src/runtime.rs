//! Wasmtime glue for the `openidea:plugin@1.0.0` world (`wit/`): one shared
//! engine, one `Store` per plugin. Everything a call may do outside the
//! sandbox goes through [`HostApi`], implemented by the host; the imports
//! themselves are in `wit_host`.

use crate::limiter::PluginLimiter;
use crate::plugin_stderr::{DrainedStderr, LOG_CAP, PluginStderr};
use crate::types::{
    CodeAction, CommitDraft, CommitProblem, CompletionItem, ConsoleLinkRule, FileOperation, InlineSuggestion,
    LineMarker, Location, PluginCompletionItemRef, PluginHover, PluginInlayHint, PluginResolvableCompletionList,
    PrepareRenameResult, ProviderDocument, SemanticToken, SymbolInfo,
};
use crate::types::{
    EventKind, HostError, HttpRequest, HttpResponse, HttpStreamHead, Invocation, Limits, NotificationLevel,
    ProcessChunk, ProcessCommand, ProcessOutput, Prompt, RepositoryStatus, StatusItem, SyntaxFold, SyntaxSymbol,
    SyntaxToken, WorkbenchEvent,
};
use crate::types::{
    FieldValue, ServiceLog, ServiceLogToggle, ServicePane, ServiceTab, TableSort, View, ViewBody, ViewButton,
    ViewEvent, ViewField, ViewListItem, ViewTable, ViewTreeItem, Viewport,
};
use crate::wit_host::api_provider_bindings::exports::openidea::plugin::api_provider as wit_api_provider;
use crate::wit_host::completion_list_bindings::exports::openidea::plugin::completion_list_provider as wit_cl;
use crate::wit_host::completion_resolve_bindings::exports::openidea::plugin::completion_resolve_provider as wit_cr;
use crate::wit_host::definition_origin_bindings::exports::openidea::plugin::definition_origin_provider as wit_dor;
use crate::wit_host::hover_actions_bindings::exports::openidea::plugin::hover_actions as wit_hia;
use crate::wit_host::injections_bindings::exports::openidea::plugin::injections as wit_inj;
use crate::wit_host::inline_suggestions_bindings::exports::openidea::plugin::inline_suggestions_provider as wit_is;
use crate::wit_host::language_features_bindings::exports::openidea::plugin::language_features as wit_lf;
use crate::wit_host::project_view_bindings::exports::openidea::plugin::project_view_inline_provider as wit_pvi;
use crate::wit_host::project_view_bindings::exports::openidea::plugin::project_view_provider as wit_pvp;
use crate::wit_host::rename_bindings::exports::openidea::plugin::rename_provider as wit_rename;
use crate::wit_host::rename_policy_bindings::exports::openidea::plugin::rename_policy_provider as wit_rename_policy;
use crate::wit_host::run_anything_bindings::exports::openidea::plugin::run_anything_provider as wit_ra;
use crate::wit_host::run_config_completion_bindings::exports::openidea::plugin::run_configuration_completion as wit_rcc;
use crate::wit_host::run_target_validation_bindings::exports::openidea::plugin::run_target_validation as wit_rtv;
use crate::wit_host::search_bindings::exports::openidea::plugin::search_provider as wit_search;
use crate::wit_host::{
    bindings, commit_checks_bindings, details_bindings, endpoints_bindings, file_actions_bindings, hover_bindings,
    indexing_bindings, inlay_bindings, providers_bindings, semantic_bindings, syntax_bindings,
    syntax_decoration_bindings, views_bindings,
};
use ide_core::CancellationToken;
use ide_core::ipc_path::to_ipc;
use ide_extension::Capability;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use wasmtime::component::{Component, HasSelf, Linker, Resource, ResourceTable};
use wasmtime::{Config, Engine, Store, UpdateDeadline};
use wasmtime_wasi::{WasiCtx, WasiCtxView, WasiView};

use crate::wit_host::editor_tab_title_bindings::exports::openidea::plugin::editor_tab_title_provider as wit_tab;
use crate::wit_host::execution_configurations_bindings::exports::openidea::plugin::execution_configurations as wit_exec;
use crate::wit_host::execution_configurations_bindings::openidea::plugin::launch_configurations as wit_exec_launch;
use crate::wit_host::hover_append_bindings::exports::openidea::plugin::hover_append_provider as wit_ha;
use crate::wit_host::hover_image_bindings::exports::openidea::plugin::hover_image_provider as wit_hi;
use crate::wit_host::launch_configurations_bindings::exports::openidea::plugin::launch_configurations as wit_launch;
use crate::wit_host::rendered_doc_bindings::exports::openidea::plugin::rendered_doc_provider as wit_rd;
use crate::wit_host::run_configurations_bindings::exports::openidea::plugin::run_configurations as wit_configs;
use crate::wit_host::test_results_bindings::exports::openidea::plugin::test_results as wit_tests;
use bindings::openidea::plugin::events as wit_events;
use bindings::openidea::plugin::project_view_types as wit_pv;
use bindings::openidea::plugin::run as wit_run;
use bindings::openidea::plugin::types as wit_types;
use commit_checks_bindings::exports::openidea::plugin::commit_checker as wit_cc;
use details_bindings::exports::openidea::plugin::detail_provider as wit_detail;
use details_bindings::openidea::plugin::detail_types as wit_dt;
use endpoints_bindings::exports::openidea::plugin::endpoints_provider as wit_endpoints;
use file_actions_bindings::exports::openidea::plugin::file_actions as wit_fa;
use hover_bindings::exports::openidea::plugin::hover_provider as wit_hover;
use indexing_bindings::exports::openidea::plugin::document_indexer as wit_index;
use inlay_bindings::exports::openidea::plugin::inlay_hints_provider as wit_inlay;
use providers_bindings::exports::openidea::plugin::providers as wit_prov;
use semantic_bindings::exports::openidea::plugin::semantic_tokens_provider as wit_sem;
use syntax_bindings::exports::openidea::plugin::syntax_provider as wit_syntax;
use syntax_decoration_bindings::exports::openidea::plugin::syntax_decorations_provider as wit_syn;
use views_bindings::exports::openidea::plugin::view_provider as wit_view;
use views_bindings::openidea::plugin::view_types as wit_vt;

/// The API version of the world above, `major.minor` of [`host_api`].
pub const API_VERSION: &str = "1.28";
const EPOCH_TICK: Duration = Duration::from_millis(10);
pub(crate) const MAX_TEXT: usize = 1 << 20;
/// The most text, and the most PNG bytes, `ui.read-clipboard` returns.
pub const MAX_CLIPBOARD_BYTES: usize = 16 << 20;
pub(crate) const MAX_TITLE: usize = 256;
const STDERR_CAPACITY: usize = LOG_CAP;
/// Message of a call interrupted through [`Runtime::cancel_handle`].
pub const CANCELLED: &str = "was cancelled";

/// What plugin code may ask of the IDE, per plugin. Implemented by the host,
/// which routes notifications and status items to windows and edits to open
/// documents. Capabilities are already checked when these are called.
/// Where `settings.open` / `settings.open-permissions` take the user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettingsTarget {
    /// The plugin's settings node, or the declared sub-page with this id.
    Page(Option<String>),
    /// Settings › Plugins with the plugin's permissions in view.
    Permissions,
}

pub trait HostApi: Send + Sync {
    /// Read only the schema of a connected project table; database.schema was checked.
    fn database_table_schema(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _table: &crate::PluginDatabaseTableRef,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<crate::PluginDatabaseTableSchema, HostError> {
        Err(HostError::Invalid("Database schema access is unavailable on this host".into()))
    }
    /// Lists already-connected project sources; database.schema was checked (API 1.21).
    fn database_connected_sources(
        &self,
        _root: &Path,
        _client: Option<&str>,
    ) -> Result<Vec<crate::PluginConnectedDataSource>, HostError> {
        Err(HostError::Invalid("Database schema access is unavailable on this host".into()))
    }
    /// Lists schemas of an already-connected project source; database.schema was checked (API 1.21).
    fn database_list_schemas(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _source_id: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<String>, HostError> {
        Err(HostError::Invalid("Database schema access is unavailable on this host".into()))
    }
    /// Lists tables and views in a schema of a connected project source; database.schema was checked (API 1.21).
    fn database_list_tables(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _source_id: &str,
        _schema: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<crate::PluginDatabaseTableSummary>, HostError> {
        Err(HostError::Invalid("Database schema access is unavailable on this host".into()))
    }
    /// Executes SQL against an already-connected project source; database.query was checked (API 1.21).
    #[allow(clippy::too_many_arguments)]
    fn database_execute_query(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _source_id: &str,
        _sql: &str,
        _max_rows: Option<u32>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<crate::PluginDatabaseQueryResult, HostError> {
        Err(HostError::Invalid("Database query execution is unavailable on this host".into()))
    }
    /// Opens the IDE's native Query Console for `source_id` in the invoking window (API 1.21).
    fn database_open_console(
        &self,
        _root: &Path,
        _client: &str,
        _source_id: &str,
        _sql: Option<&str>,
        _schema: Option<&str>,
    ) -> Result<(), HostError> {
        Err(HostError::Invalid("Database console opening is unavailable on this host".into()))
    }
    /// Opens the IDE's native table data grid for `table` in the invoking window (API 1.21).
    fn database_open_table_data(
        &self,
        _root: &Path,
        _client: &str,
        _table: &crate::PluginDatabaseTableRef,
    ) -> Result<(), HostError> {
        Err(HostError::Invalid("Database table grid opening is unavailable on this host".into()))
    }
    /// Lists saved SSH configurations without credentials; `ssh.read` was checked (API 1.28).
    fn ssh_list_hosts(&self, _root: &Path, _client: Option<&str>) -> Result<Vec<crate::PluginSshHostInfo>, HostError> {
        Err(HostError::Invalid("SSH host access is unavailable on this host".into()))
    }
    /// Checks whether `host_id` is allowed for this plugin under `cap` (`ssh.sftp` / `ssh.exec`),
    /// prompting the user when invoked interactively from a window (API 1.28).
    /// Returns `Ok(Some(remembered))` when allowed, `Ok(None)` when refused or unattended.
    #[allow(clippy::too_many_arguments)]
    fn ssh_ask_host(
        &self,
        _subject: &ide_extension::ledger::Subject,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _cap: Capability,
        _cancel: &CancellationToken,
    ) -> Result<Option<bool>, HostError> {
        Err(HostError::Invalid("SSH host access is unavailable on this host".into()))
    }
    /// Uploads `local_path` (already sandbox-verified) to `remote_path` on `host_id` over SFTP (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_upload_file(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _local_path: &Path,
        _remote_path: &str,
        _preserve_mtime: bool,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<crate::PluginSshTransferResult, HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Downloads `remote_path` on `host_id` over SFTP to `local_path` (already sandbox-verified, API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_download_file(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _remote_path: &str,
        _local_path: &Path,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<crate::PluginSshTransferResult, HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Inspects metadata of `remote_path` on `host_id` over SFTP (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_stat(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _remote_path: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Option<crate::PluginSshRemoteEntry>, HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Lists entries of `remote_path` on `host_id` over SFTP (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_list_dir(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _remote_path: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<crate::PluginSshRemoteEntry>, HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Creates `remote_path` and missing parents on `host_id` over SFTP (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_mkdir(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _remote_path: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Removes `remote_path` on `host_id` over SFTP (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_remove(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _host_id: &str,
        _remote_path: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Invalid("SSH SFTP access is unavailable on this host".into()))
    }
    /// Executes a command on `host_id` with bounded output (API 1.28).
    #[allow(clippy::too_many_arguments)]
    fn ssh_exec(
        &self,
        _root: &Path,
        _client: Option<&str>,
        _req: &crate::PluginSshExecRequest,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<crate::PluginSshExecResult, HostError> {
        Err(HostError::Invalid("SSH command execution is unavailable on this host".into()))
    }
    /// Opens the IDE's native SSH terminal tab for `host_id` in the invoking window (API 1.28).
    fn ssh_open_terminal(
        &self,
        _root: &Path,
        _client: &str,
        _host_id: &str,
        _directory: Option<&str>,
    ) -> Result<(), HostError> {
        Err(HostError::Invalid("SSH terminal opening is unavailable on this host".into()))
    }
    /// Creates/replaces this plugin's non-secret project connection settings.
    fn database_upsert(&self, root: &Path, source: crate::PluginDataSource) -> Result<(), HostError>;
    /// Removes only an owned data source and its credentials.
    fn database_remove(&self, root: &Path, id: &str) -> Result<(), HostError>;
    /// Private ids of only this plugin's sources.
    fn database_sources(&self, root: &Path) -> Result<Vec<String>, HostError>;
    /// Writes a password to the Database credential store, without a read path.
    fn database_credential(&self, root: &Path, id: &str, password: String) -> Result<(), HostError>;
    /// Requests normal connection/introspection in the invoking project's window.
    fn database_connect(
        &self,
        root: &Path,
        client: &str,
        id: &str,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError>;
    /// Sends `method` to the running language server named `server` of the project at
    /// `root`: a request (the result as JSON), or with `notify` a notification (`null`).
    /// `params` is JSON. Never starts a server.
    #[allow(clippy::too_many_arguments)]
    fn lsp_request(
        &self,
        root: &Path,
        server: &str,
        method: &str,
        params: Option<String>,
        notify: bool,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<String, HostError>;
    /// Calls `method` of `api`, which another plugin exposes, for the project at `root` (API 1.27).
    /// `invocation` is the running call's. `params` and the answer are JSON. Checks everything:
    /// that the plugin lists the API, that the user granted it, that the project is trusted.
    #[allow(clippy::too_many_arguments)]
    fn plugin_api_call(
        &self,
        _invocation: &Invocation,
        _root: &Path,
        api: &str,
        _method: &str,
        _params: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<String, HostError> {
        Err(HostError::NotFound(format!("{api} is not available")))
    }
    /// Read-only semantic definition query via running LSPs (`code.semantics`, API 1.21).
    fn lsp_definition(
        &self,
        _root: &Path,
        _path: &str,
        _at: ide_core::Pos,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<Location>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// Read-only semantic type-definition query via running LSPs (`code.semantics`, API 1.21).
    fn lsp_type_definition(
        &self,
        _root: &Path,
        _path: &str,
        _at: ide_core::Pos,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<Location>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// Read-only semantic implementations query via running LSPs (`code.semantics`, API 1.21).
    fn lsp_implementations(
        &self,
        _root: &Path,
        _path: &str,
        _at: ide_core::Pos,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<Location>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// Read-only bounded references query via running LSPs (`code.semantics`, API 1.21).
    fn lsp_references(
        &self,
        _root: &Path,
        _path: &str,
        _at: ide_core::Pos,
        _limit: usize,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<Location>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// Read-only hover/type signature Markdown via running LSPs (`code.semantics`, API 1.21).
    fn lsp_hover_info(
        &self,
        _root: &Path,
        _path: &str,
        _at: ide_core::Pos,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Option<String>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// Read-only document outline symbols via running LSPs (`code.semantics`, API 1.21).
    fn lsp_document_symbols(
        &self,
        _root: &Path,
        _path: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Vec<SymbolInfo>, HostError> {
        Err(HostError::Invalid("Language server semantic queries are unavailable on this host".into()))
    }
    /// The flat dependency graph of the Maven / Gradle builds of the project at `root`
    /// (of the module `module` only, when given), as the IDE last resolved it; never runs
    /// a build tool.
    fn build_dependencies(&self, root: &Path, module: Option<&str>) -> Result<Vec<crate::DependencyNode>, HostError>;
    /// Installed SDKs / toolchains relevant to `root`, optionally narrowed by `kind` (API 1.21).
    fn build_sdks(&self, root: &Path, kind: Option<&str>) -> Result<Vec<crate::SdkInfo>, HostError>;
    /// Project Structure › Artifacts definitions of `root` (API 1.21).
    fn build_artifacts(&self, root: &Path) -> Result<Vec<crate::ArtifactInfo>, HostError>;
    /// Replaces the plugin's Project Structure contribution for `root` and applies it (API 1.24).
    fn set_project_structure(&self, _root: &Path, _structure: crate::StructureContribution) -> Result<(), HostError> {
        Err(HostError::Failed("Project Structure contributions are unavailable on this host".into()))
    }
    /// Replaces the plugin's script libraries for `root` and applies them (API 1.26).
    fn set_script_libraries(&self, _root: &Path, _libraries: crate::ScriptLibraries) -> Result<(), HostError> {
        Err(HostError::Failed("Script libraries are unavailable on this host".into()))
    }
    /// Maven modules of `root`, from POMs and last sync (API 1.23).
    fn build_maven_projects(&self, _root: &Path) -> Result<Vec<crate::MavenProjectInfo>, HostError> {
        Err(HostError::Failed("Maven project inspection is unavailable on this host".into()))
    }
    /// Full Maven dependency tree for `pom` under `root` (API 1.23).
    fn build_maven_dependencies(&self, _root: &Path, _pom: &str) -> Result<Vec<crate::MavenDependencyNode>, HostError> {
        Err(HostError::Failed("Maven dependency inspection is unavailable on this host".into()))
    }
    /// Triggers a Maven reload/sync in the invoking window (API 1.23).
    fn build_reload_maven(
        &self,
        _client: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("Maven reload is unavailable on this host".into()))
    }
    /// Runs, debugs, or saves a Maven goal configuration in the invoking window (API 1.23).
    fn build_run_maven(
        &self,
        _client: &str,
        _request: crate::MavenRunRequest,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("Maven execution is unavailable on this host".into()))
    }
    /// The plugin's runtime visibility changed.
    fn mcp_tools_changed(&self);
    /// Stdio argv only; no URL or bearer token.
    fn mcp_stdio_command(&self, client: &str) -> Option<Vec<String>>;
    /// What other plugins contributed to `point`, as (plugin id, JSON). Only the
    /// plugin that declares the point may read it.
    fn extension_contributions(&self, point: &str) -> Result<Vec<(String, String)>, HostError>;

    /// Registers a project-scoped wrapper after validating its process grant and pin.
    fn register_run_target(
        &self,
        root: &Path,
        target: crate::PluginRunTarget,
        generation: Option<u64>,
    ) -> Result<(), HostError>;
    /// Withdraws this plugin's target, preserving the user's remembered prompt answer.
    fn unregister_run_target(&self, root: &Path, id: &str);

    /// Starts one of this plugin's configurations in a window.
    fn start_run(
        &self,
        client: &str,
        config: &str,
        args: Vec<String>,
        options: crate::PluginRunStartOptions,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<String, HostError>;
    /// Stops an active run started from one of this plugin's configurations (API 1.21).
    fn stop_run(
        &self,
        _client: &str,
        _id: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::NotFound("run configuration unavailable".into()))
    }
    /// Creates or updates a saved run configuration of one of this plugin's own types (API 1.21).
    fn upsert_run_configuration(
        &self,
        _client: &str,
        _draft: crate::RunConfigDraft,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<String, HostError> {
        Err(HostError::NotFound("run configuration unavailable".into()))
    }
    /// Opens the Run/Debug Configurations dialog, optionally selecting `config_id` (API 1.21).
    fn open_edit_configurations(
        &self,
        _client: &str,
        _config_id: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::NotFound("run configuration unavailable".into()))
    }
    /// Schedules an asynchronous refresh of this plugin's dynamic run configurations (API 1.24).
    fn refresh_run_configurations(
        &self,
        _client: Option<&str>,
        _explicit_root: Option<&Path>,
        _invocation_root: Option<&Path>,
    ) -> Result<(), HostError> {
        Err(HostError::NotFound("run configuration unavailable".into()))
    }
    /// Opens/reuses a keyed terminal, retained across idle instance reclamation; `cwd`
    /// (API 1.18) is a directory relative to the window's project root.
    #[allow(clippy::too_many_arguments)]
    fn open_terminal_session(
        &self,
        client: &str,
        key: String,
        title: String,
        cmd: ProcessCommand,
        cwd: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
        review: Option<&crate::ProcessReview<'_>>,
    ) -> Result<String, HostError>;
    /// Writes only to an owned, live terminal.
    fn write_terminal(
        &self,
        client: &str,
        key: &str,
        text: String,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError>;
    /// Opens a content tab through the shared editor implementation.
    fn open_content_tab(
        &self,
        client: &str,
        tab: crate::ContentTab,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError>;
    /// Register the session before presenting it as an activation reply or a standalone event.
    /// A `standalone` review of a key, path and diff already open in `client` gets its session back.
    fn register_diff_review(
        &self,
        client: &str,
        diff: &crate::FileDiff,
        key: String,
        path: &str,
        review: &crate::DiffReview,
        standalone: bool,
    ) -> Result<String, HostError>;
    fn show_diff_review(
        &self,
        client: &str,
        session: String,
        diff: crate::FileDiff,
        path: String,
        review: crate::DiffReview,
        at: Option<crate::DiffPosition>,
    );
    fn close_diff_review(&self, client: &str, session: &str);
    fn reply_diff_review(
        &self,
        client: &str,
        request: &str,
        reply: Result<crate::DiffReview, String>,
    ) -> Result<(), HostError>;
    /// Opens a diff of two texts in the invoking window; a `None` side doesn't exist. `at`
    /// scrolls it to a line.
    fn open_diff(
        &self,
        client: &str,
        diff: crate::FileDiff,
        file_name: Option<String>,
        at: Option<crate::DiffPosition>,
    ) -> Result<(), HostError>;
    /// Opens the native comparison of two commits in the invoking window.
    fn open_revision_comparison(
        &self,
        _invocation: &Invocation,
        _comparison: crate::RevisionComparison,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::NotFound("revision comparison is unavailable on this host".into()))
    }
    /// Answers a content action in the invoking window.
    fn reply_content_tab(&self, client: &str, request: &str, reply: crate::ContentTabReply) -> Result<(), HostError>;
    /// The invoking window's editors.
    fn open_editors(&self, client: &str) -> Result<Vec<crate::OpenEditor>, HostError>;
    /// The language id the IDE assigns to `path` by file name and extension only (API 1.28),
    /// or `None` for plain text and unknown paths.
    fn language_for_path(&self, _invocation: &Invocation, _path: &str) -> Option<String> {
        None
    }
    /// Opens a validated file and optionally selects a range; `as_text` skips custom editors.
    fn editor_open(
        &self,
        client: &str,
        path: &Path,
        selection: Option<ide_core::Range>,
        as_text: bool,
    ) -> Result<(), HostError>;
    /// Changes the selections, or reveals a range, only in an editor of this window.
    fn editor_ranges(
        &self,
        client: &str,
        path: &Path,
        ranges: Vec<ide_core::Range>,
        reveal: bool,
    ) -> Result<(), HostError>;
    /// Find in Files with the project's document overlay.
    fn search_text(
        &self,
        client: Option<&str>,
        root: &Path,
        query: crate::TextQuery,
        limit: u32,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<crate::TextSearch, HostError>;
    /// Window-reported Problems view snapshot.
    fn problems(&self, client: &str, path: Option<&Path>) -> Result<Vec<crate::FileProblems>, HostError>;
    /// Replace or clear an editor decoration set.
    fn decorations(&self, path: Option<&Path>, set: &str, items: Vec<crate::Decoration>) -> Result<(), HostError>;
    /// Replace a file notice, or clear it on one or all files.
    fn editor_notice(
        &self,
        path: Option<&Path>,
        id: &str,
        notice: Option<crate::EditorNotice>,
    ) -> Result<(), HostError>;
    /// Replace or clear a tree decoration set.
    fn file_decorations(
        &self,
        path: Option<&Path>,
        set: &str,
        item: Option<crate::FileDecoration>,
    ) -> Result<(), HostError>;
    /// Replace all `(path, icon)` entries of a tree decoration set at once (API 1.8).
    fn file_icon_decorations(&self, set: &str, items: Vec<(PathBuf, String)>) -> Result<(), HostError>;
    /// Fork a recorded native agent session into a new task in the invoking
    /// window's project, returning the new task id (API 1.18).
    fn fork_agent_session(&self, client: &str, agent: &str, session_id: &str, cwd: &Path) -> Result<String, HostError>;
    /// Start a new agent task in the invoking window's project, unsent, and open it in
    /// the Agents window for the user to review and send (API 1.21). `fork` (session id,
    /// cwd) continues a recorded native session exactly like `fork_agent_session`.
    fn start_agent_task(
        &self,
        client: &str,
        provider: &str,
        prompt: &str,
        fork: Option<(&str, &Path)>,
    ) -> Result<String, HostError>;
    /// Latest usage-limit windows reported by `provider` for the configured account (API 1.24).
    fn agent_usage_limits(
        &self,
        _client: Option<&str>,
        _provider: &str,
    ) -> Result<Vec<crate::AgentUsageLimit>, HostError> {
        Ok(Vec::new())
    }
    /// Trusted repository history.
    fn vcs_log(
        &self,
        root: &Path,
        path: Option<&str>,
        limit: u32,
        cancel: &CancellationToken,
    ) -> Result<Vec<crate::CommitInfo>, HostError>;
    /// Trusted repository attribution, including unsaved documents.
    fn vcs_blame(&self, client: Option<&str>, root: &Path, path: &str) -> Result<Vec<crate::BlameLine>, HostError>;
    /// Trusted repository working-tree patch, bounded to 4 MiB.
    fn vcs_diff(
        &self,
        root: &Path,
        path: Option<&str>,
        against: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Option<String>, HostError>;

    /// Shows a notification; `actions` name commands the plugin declares.
    fn notify(
        &self,
        client: Option<&str>,
        level: NotificationLevel,
        title: String,
        body: String,
        actions: Vec<crate::NotificationAction>,
    ) -> Result<(), HostError>;
    /// [`HostApi::notify`] in the most recently focused window of the open project at
    /// `root`; not-found (and nothing shown) once it has closed.
    fn notify_project(
        &self,
        root: &Path,
        level: NotificationLevel,
        title: String,
        body: String,
        actions: Vec<crate::NotificationAction>,
    ) -> Result<(), HostError>;
    fn copy_to_clipboard(&self, client: Option<&str>, text: String) -> Result<(), HostError>;
    /// The clipboard of the machine `client`'s window runs on, as that window reads it;
    /// waits for the window until `cancel` fires.
    fn read_clipboard(&self, client: &str, cancel: &CancellationToken) -> Result<crate::ClipboardContent, HostError>;
    fn open_url(&self, client: Option<&str>, url: String) -> Result<(), HostError>;
    fn open_project(&self, client: Option<&str>, path: String, new_window: bool) -> Result<(), HostError>;
    /// Shows `prompt` in `client`'s window and waits for the answer until the
    /// user gives one or `cancel` fires: the chosen keys (`QuickPick`), the
    /// text (`Input`, one element), the pressed DOM key (`ReadKey`, one element)
    /// or any value (`Confirm`: OK, `Message`); `None` when dismissed.
    fn ask(
        &self,
        client: Option<&str>,
        prompt: Prompt,
        cancel: &CancellationToken,
    ) -> Result<Option<Vec<String>>, HostError>;
    fn open_picker(
        &self,
        client: Option<&str>,
        title: String,
        items: Vec<crate::PickItem>,
        multiple: bool,
        cancel: CancellationToken,
    ) -> Result<Box<dyn crate::PickerSession>, HostError>;
    /// Brings the plugin's declared view to the front in `client`'s window.
    /// When `allow_dialogs` is `false` (non-interactive MCP presentation), only declared
    /// tool-window views are allowed. When `anchor` is `Some`, only a `popup = true` dialog
    /// may be opened, anchored to that editor range (API 1.27).
    fn reveal_view(
        &self,
        client: Option<&str>,
        view: &str,
        allow_dialogs: bool,
        anchor: Option<crate::RevealAnchor>,
    ) -> Result<(), HostError>;
    /// Sets (`Some`) or clears (`None`) the stripe badge of the plugin's declared view in `client`'s window (API 1.21).
    fn set_view_badge(&self, client: Option<&str>, view: &str, badge: Option<String>) -> Result<(), HostError>;
    /// Opens Settings in `client`'s window at one of the plugin's own pages
    /// (`settings.open`, `settings.open-permissions`).
    fn open_settings(&self, client: Option<&str>, target: SettingsTarget) -> Result<(), HostError>;
    /// Whether this stable id is a command declared by this plugin.
    fn owns_command(&self, id: &str) -> bool;
    /// Executes a stable command in the invoking window and waits for its result.
    fn execute_command(
        &self,
        invocation: &Invocation,
        id: &str,
        arg: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<Option<String>, HostError>;
    /// Appends text, or clears (`None`), in a plugin-owned output channel.
    fn output_write(&self, channel: &str, text: Option<&str>) -> Result<(), HostError>;
    /// Reveals an output channel in the invoking window.
    fn output_reveal(&self, client: &str, channel: &str) -> Result<(), HostError>;
    /// Checks manifest minimum API requirements for new declarations or subscriptions.
    fn require_api(&self, what: &str, minor: u64) -> Result<(), HostError>;
    /// Sets (`Some`) or removes the plugin's status bar item `id`.
    fn status_item(&self, id: &str, item: Option<StatusItem>);
    /// Checks a status item menu before it is set: its actions name commands the plugin declares.
    fn check_status_menu(&self, menu: &[crate::StatusMenuEntry]) -> Result<(), HostError>;
    /// Sets or removes the status override in the invoking window.
    fn window_status_item(&self, client: &str, id: &str, item: Option<StatusItem>) -> Result<(), HostError>;
    /// Replaces the plugin's console highlight rules (API 1.12); empty removes them.
    fn console_rules(&self, rules: Vec<crate::ConsoleRule>) -> Result<(), HostError>;
    /// Replaces the plugin's clickable console link rules (API 1.21); empty removes them.
    fn console_links(&self, _rules: Vec<ConsoleLinkRule>) -> Result<(), HostError> {
        Err(HostError::Invalid("Console link rules are unavailable on this host".into()))
    }
    /// Sets (`Some`, validated JSON text) or removes the plugin's context key,
    /// for window `client` (every window if `None`).
    fn set_context(&self, client: Option<&str>, key: &str, value: Option<String>) -> Result<(), HostError>;
    /// Roots of the open projects.
    fn projects(&self) -> Vec<std::path::PathBuf>;
    /// Roots of the workspace members attached to the project at `root` (a
    /// project window group's folders, as the editor and LSP resolve them).
    /// Empty for a plain project.
    fn member_roots(&self, root: &Path) -> Vec<std::path::PathBuf>;
    /// The most specific open project containing a document (including a new file).
    fn project_of(&self, path: &Path) -> Option<std::path::PathBuf> {
        crate::sandbox::innermost_root(self.projects(), path)
    }

    /// Searches the current in-memory index of an open project.
    fn symbols(
        &self,
        root: &Path,
        query: &str,
        limit: usize,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<Vec<crate::SymbolInfo>, HostError>;
    /// Unsaved text of an open editor's file.
    fn buffer_text(&self, path: &Path) -> Option<String>;
    /// Version and text of the open document at `path`.
    fn document(&self, path: &Path) -> Option<(u64, String)>;
    /// Ask visible editors for this plugin's line markers again.
    fn refresh_line_markers(&self, root: &Path, path: Option<&Path>) -> Result<(), HostError>;
    /// Invalidate this plugin's cached editor tab titles.
    fn refresh_tab_titles(&self, root: &Path, path: Option<&Path>) -> Result<(), HostError>;
    /// Ask visible editors for this plugin's rendered documentation again (API 1.25).
    fn refresh_rendered_docs(&self, root: &Path, path: Option<&Path>) -> Result<(), HostError>;
    /// Ask visible editors for this plugin's inlay hints again (API 1.27).
    fn refresh_inlay_hints(&self, root: &Path, path: Option<&Path>) -> Result<(), HostError>;
    /// Applies edits to the open document at `path` if it is still at `version`.
    fn apply_edits(
        &self,
        client: Option<&str>,
        path: &Path,
        version: u64,
        edits: Vec<ide_core::TextEdit>,
    ) -> Result<u64, HostError>;
    fn storage_get(&self, key: &str) -> Result<Option<String>, HostError>;
    /// Sets, or (`None`) deletes.
    fn storage_set(&self, key: &str, value: Option<String>) -> Result<(), HostError>;
    fn storage_keys(&self, prefix: &str) -> Result<Vec<String>, HostError>;
    fn vcs_status(&self, root: &Path) -> Result<Option<RepositoryStatus>, HostError>;
    fn vcs_remotes(&self, root: &Path) -> Result<Vec<(String, String)>, HostError>;
    fn vcs_roots(&self, root: &Path) -> Result<Vec<String>, HostError>;
    fn vcs_repository_at(&self, root: &Path, path: &str) -> Result<Option<crate::RepositoryInfo>, HostError>;
    fn vcs_fetch(&self, root: &Path, cancel: &CancellationToken) -> Result<(), HostError>;
    /// Marks conflicted `path` (resolved inside the project) resolved and tells `client`'s
    /// window, or every window, to refresh its conflicts (API 1.26).
    fn vcs_mark_resolved(&self, client: Option<&str>, root: &Path, path: &Path) -> Result<(), HostError>;
    /// The commit being prepared in `client`'s window (`None`: no repository),
    /// waiting for the window until `cancel` fires.
    fn pending_commit(
        &self,
        client: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Option<CommitDraft>, HostError>;
    /// Replaces the commit message of `client`'s window if its draft is still at
    /// `revision` (else [`HostError::Stale`]).
    fn set_commit_message(&self, client: Option<&str>, revision: u64, message: String) -> Result<(), HostError>;
    /// Subscribes to (or unsubscribes from) a kind of workbench event.
    /// Project files matching `glob` (root-relative), at most `limit`.
    /// Stops cooperatively on `cancel` or once `deadline` passes.
    fn find_files(
        &self,
        root: &Path,
        glob: &str,
        limit: usize,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<Vec<String>, HostError>;
    /// Replaces the plugin's diagnostics for `path`.
    fn publish_diagnostics(&self, path: &Path, items: Vec<ide_core::Diagnostic>) -> Result<(), HostError>;
    /// Performs `request` (its host is granted), filling in secret placeholders.
    fn fetch(&self, request: HttpRequest, cancel: &CancellationToken) -> Result<HttpResponse, HostError>;
    /// As [`HostApi::fetch`], returning once the headers arrive (`request.timeout`
    /// bounds only that wait); the body is read with [`HostApi::http_stream_read`].
    fn fetch_stream(&self, request: HttpRequest, cancel: &CancellationToken) -> Result<HttpStreamHead, HostError>;
    /// The next body bytes of an owned stream, at most `max`: empty and not done
    /// when nothing arrived within `timeout`; `true` once the body has ended.
    fn http_stream_read(
        &self,
        id: u64,
        max: usize,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(Vec<u8>, bool), HostError>;
    /// Closes an owned stream, including when its resource is dropped.
    fn http_stream_close(&self, id: u64);
    /// Starts `request` (its host is granted) without waiting for it (API 1.26) and
    /// returns its id; `request.timeout` bounds the whole request. Once it finishes,
    /// the plugin's timer `timer` (if any) fires in window `client`.
    fn fetch_start(&self, request: HttpRequest, client: Option<&str>, timer: Option<String>) -> Result<u64, HostError>;
    /// `None` while request `id` is in flight; then its outcome, once, which frees it.
    fn fetch_poll(&self, id: u64) -> Result<Option<Result<HttpResponse, HostError>>, HostError>;
    /// Cancels request `id` and frees it, including when its resource is dropped.
    fn fetch_cancel(&self, id: u64);

    fn websocket_connect(
        &self,
        root: &Path,
        request: crate::WebSocketRequest,
        timeout: Duration,
    ) -> Result<u64, HostError>;
    fn websocket_send(&self, connection: u64, bytes: Vec<u8>) -> Result<(), HostError>;
    fn websocket_send_text(&self, connection: u64, text: String) -> Result<(), HostError>;
    fn websocket_drain(&self, connection: u64, limit: usize) -> Result<crate::WebSocketBatch, HostError>;
    fn websocket_close(&self, connection: u64);
    /// Resolve only the setting grants in the current invocation's scope.
    fn setting_network_grants(&self, subject: &ide_extension::ledger::Subject, scope: &[Capability])
    -> Vec<Capability>;

    /// The `net:ask` answer for a request to HTTPS host `host` of this plugin
    /// (`subject`): `Some(true)` allowed and remembered (a host the user
    /// already allowed connects without asking again, also in the background),
    /// `Some(false)` allowed for this request only, `None` refused — also when
    /// nobody could be asked (`client` is `None` outside commands and native view actions).
    fn net_ask(
        &self,
        subject: &ide_extension::ledger::Subject,
        client: Option<&str>,
        host: &str,
        cancel: &CancellationToken,
    ) -> Result<Option<bool>, HostError>;
    fn secret_is_set(&self, name: &str) -> bool;

    /// Stores or deletes a secret declared by this plugin; never returns its value.
    fn secret_set(&self, name: &str, value: Option<&str>) -> Result<(), HostError>;
    /// Creates a desktop loopback listener and returns its handle and redirect URI.
    fn begin_loopback(&self, client: &str, path: &str) -> Result<(u64, String), HostError>;
    /// Creates a desktop loopback listener on an explicit unprivileged port (`1024..=65535`, or `0` for ephemeral; API 1.23).
    fn begin_loopback_port(&self, client: &str, path: &str, port: u16) -> Result<(u64, String), HostError>;
    /// Awaits a browser redirect, excluded from the caller's execution budget.
    fn wait_loopback(
        &self,
        client: &str,
        id: u64,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Option<String>, HostError>;
    /// Releases a desktop listener when its resource or plugin stops.
    fn close_loopback(&self, id: u64);
    /// Connects to an approved host-local socket; owned by this plugin instance.
    fn ipc_connect(&self, name: &str, cancel: &CancellationToken, timeout: Duration) -> Result<u64, HostError>;
    /// Writes to an owned IPC connection.
    fn ipc_write(
        &self,
        id: u64,
        bytes: Vec<u8>,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError>;
    /// Reads from an owned IPC connection, empty on timeout or EOF.
    fn ipc_read(
        &self,
        id: u64,
        max: usize,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>, HostError>;
    /// Closes an owned IPC connection, including when its resource is dropped.
    fn ipc_close(&self, id: u64);
    /// Checks the effective executable without starting it or disclosing its path.
    fn program_state(
        &self,
        subject: &ide_extension::ledger::Subject,
        program: &str,
        root: Option<&Path>,
    ) -> Result<crate::ProgramState, HostError>;
    /// Asks the invoking window to confirm a previously missing executable.
    fn approve_program(
        &self,
        subject: &ide_extension::ledger::Subject,
        program: &str,
        client: &str,
        cancel: &CancellationToken,
    ) -> Result<(), HostError>;

    /// Runs the approved file of `process:<program>` with `cmd.env` added to
    /// the inherited environment, and waits.
    fn run_process(
        &self,
        cmd: ProcessCommand,
        cwd: Option<&Path>,
        stdin: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<ProcessOutput, HostError>;
    /// Runs `cmd` with configurable capture options (API 1.15).
    #[allow(clippy::too_many_arguments)]
    fn run_process_with_options(
        &self,
        cmd: ProcessCommand,
        cwd: Option<&Path>,
        stdin: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
        options: Option<crate::types::ProcessOptions>,
        review: Option<&crate::ProcessReview<'_>>,
    ) -> Result<ProcessOutput, HostError>;
    /// Read the current OS input source for this window, if the desktop can supply it.
    fn current_input_method(&self, _client: &str) -> Result<Option<crate::InputMethodSnapshot>, HostError> {
        Ok(None)
    }
    /// Delivers every event of `kind`, dropping its path filter.
    fn subscribe(&self, kind: EventKind);
    /// Delivers `kind` (`file-opened`, `file-saved`, `files-changed`) only for matching paths.
    fn subscribe_paths(&self, kind: &str, globs: Vec<String>) -> Result<(), HostError> {
        self.subscribe_paths_with_options(kind, globs, None)
    }
    /// Delivers `kind` with optional debounce window in milliseconds (API 1.18).
    fn subscribe_paths_with_options(
        &self,
        kind: &str,
        globs: Vec<String>,
        debounce_ms: Option<u32>,
    ) -> Result<(), HostError>;
    /// Monotonically increasing project generation (API 1.18).
    fn project_generation(&self, root: &Path) -> Result<u64, HostError>;
    /// Replaces what this plugin watches outside `project` for the window `client`
    /// (API 1.18): `paths` are real paths an `fs.read` grant covers, already checked.
    /// Empty stops watching.
    fn watch_paths(&self, _client: &str, _project: &Path, _paths: Vec<PathBuf>) -> Result<(), HostError> {
        Err(HostError::Failed("watching paths is unavailable here".into()))
    }
    fn unsubscribe(&self, kind: &str);
    /// Wakes this plugin with a `timer` event `id` after `after`, in window `client`
    /// (API 1.21); replaces a pending timer with the same id. `id` and `after` are checked.
    fn schedule(&self, _client: Option<&str>, _id: &str, _after: std::time::Duration) -> Result<(), HostError> {
        Err(HostError::Failed("timers are unavailable here".into()))
    }
    /// Cancels this plugin's pending timer `id`, if any (API 1.21).
    fn cancel_schedule(&self, _id: &str) {}
    /// Starts `cmd` and returns the handle to it without waiting.
    fn start_process(&self, cmd: ProcessCommand, cwd: Option<&Path>, client: Option<&str>) -> Result<u64, HostError>;
    /// Starts `cmd` with streaming options (API 1.15).
    fn start_process_stream(
        &self,
        cmd: ProcessCommand,
        cwd: Option<&Path>,
        client: Option<&str>,
        options: Option<crate::types::ProcessOptions>,
        review: Option<&crate::ProcessReview<'_>>,
    ) -> Result<u64, HostError>;
    /// What process `id` printed since the last call, each stream at most
    /// `max` bytes (the rest waits for the next call), and its status once it
    /// ended.
    fn poll_process(&self, id: u64, max: usize) -> Result<ProcessChunk, HostError>;
    /// Writes `text` to the stdin of process `id`.
    fn write_process(
        &self,
        id: u64,
        text: &str,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError>;
    /// Closes the stdin of process `id`.
    fn close_process_stdin(&self, id: u64) -> Result<(), HostError>;
    /// Ends process `id`; not an error if it already ended.
    fn kill_process(&self, id: u64) -> Result<(), HostError>;
    /// Forgets the handle and ends its process if it still runs.
    fn release_process(&self, id: u64);
    /// Waits up to `timeout` for process `id` to end (`ZERO` only checks) and
    /// returns what it printed meanwhile with its status once it ended.
    fn wait_process(
        &self,
        id: u64,
        max: usize,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<ProcessChunk, HostError>;
    /// Starts a progress indicator; cancelling it from the UI cancels `cancel`.
    fn task_begin(&self, client: Option<&str>, title: String, cancellable: bool, cancel: CancellationToken) -> u64;
    fn task_begin_detached(&self, client: &str, key: String, title: String) -> Result<u64, HostError>;
    fn task_report(&self, id: u64, done: u32, total: Option<u32>, message: Option<String>);
    /// None when the task has ended, e.g. its window closed.
    fn task_cancelled(&self, id: u64) -> Option<bool>;
    fn task_end(&self, id: u64);
    /// The plugin's view (or custom editors) `view` must be rendered again.
    fn refresh_view(&self, view: &str);
    fn refresh_project_view(
        &self,
        client: Option<&str>,
        root: Option<&Path>,
        view: &str,
        directory: Option<String>,
    ) -> Result<(), HostError>;
    fn select_in_project_view(&self, client: &str, view: &str, path: String, focus: bool) -> Result<(), HostError>;
    /// A message for the script of the `html` body of `view`, delivered to
    /// `client`'s window (a broadcast without one).
    fn post_view_message(&self, client: Option<&str>, view: &str, message: String) -> Result<(), HostError>;
    /// Opens a terminal in `client`'s window running the approved file of
    /// `process:<program>` in `cwd`.
    fn open_terminal(
        &self,
        client: Option<&str>,
        title: String,
        program: &str,
        args: Vec<String>,
        cwd: Option<&Path>,
        review: Option<&crate::ProcessReview<'_>>,
    ) -> Result<(), HostError>;
    fn open_location(&self, client: Option<&str>, path: &Path, line: u32, column: u32) -> Result<(), HostError>;
    /// Opens a log tab `key` in `client`'s window following `log` (already
    /// checked against the plugin's grants and limits).
    fn open_log_tab(
        &self,
        client: &str,
        key: String,
        title: String,
        log: ServiceLog,
        review: Option<&crate::ProcessReview<'_>>,
    ) -> Result<(), HostError>;
    /// Opens or focuses a plugin web tab in `client`'s window (API 1.23).
    fn open_web_tab(&self, client: &str, tab: crate::WebTab) -> Result<(), HostError>;
    /// Updates an open web tab's title, icon, params, or trailing badge (API 1.23).
    fn update_web_tab(
        &self,
        client: Option<&str>,
        tab_id: &str,
        key: &str,
        patch: crate::WebTabPatch,
    ) -> Result<(), HostError>;
    /// Closes an open web tab in `client`'s window (API 1.23).
    fn close_web_tab(&self, client: &str, tab_id: &str, key: &str) -> Result<(), HostError>;
    /// Sends a message to a specific web tab instance `(tab_id, key)` (API 1.23).
    fn post_tab_message(&self, client: Option<&str>, tab_id: &str, key: &str, message: String)
    -> Result<(), HostError>;
    /// The IDE's UI language as a BCP 47 tag.
    fn locale(&self) -> String;
    /// The active window theme's light/dark appearance (API 1.26).
    fn appearance(&self) -> crate::Appearance;
    /// HTTP Client environment selected in `client`'s window for `path`, or selected there last.
    fn http_environment(&self, _client: Option<&str>, _path: Option<&str>) -> Option<String> {
        None
    }
    /// Sets the active HTTP Client environment in `client`'s window for `path` (or active `.http` editor).
    fn set_http_environment(
        &self,
        _client: Option<&str>,
        _path: Option<&str>,
        _environment: Option<&str>,
    ) -> Result<(), HostError> {
        Ok(())
    }
    /// A setting of the plugin as JSON (project over global over the schema default).
    fn setting(&self, root: Option<&Path>, key: &str) -> Option<String>;
    /// Reads and decodes a text file outside the project, whose real path an
    /// `fs.read` grant already covers: the unsaved buffer wins, then the disk.
    /// `max` bounds the bytes read.
    fn read_text_file(&self, real: &Path, max: usize) -> Result<String, HostError>;
    /// The plugin's private directory, independent of the current invocation.
    fn plugin_dir(&self) -> Result<PathBuf, HostError>;
    /// The plugin's install / package directory (read-only for the guest).
    fn install_dir(&self) -> Result<PathBuf, HostError>;
    /// Checks dirty buffers, project trust and path substitution. Returns true
    /// for the plugin's private directory, where output must stay owner-only.
    fn check_file_write(&self, real: &Path) -> Result<bool, HostError>;
    /// Replaces the text of a file whose real path the caller already checked:
    /// in one step, keeping its encoding and BOM (a new file is UTF-8). Refused
    /// while an editor holds unsaved changes for it.
    fn write_text_file(&self, real: &Path, text: &str) -> Result<(), HostError>;
    /// Replaces the bytes of a file whose real path the caller already checked,
    /// in one step. Refused while an editor holds unsaved changes for it.
    fn write_bytes_file(&self, real: &Path, bytes: &[u8]) -> Result<(), HostError>;
}

/// Shared compilation engine plus an epoch ticker thread for wall-clock limits.
pub struct PluginEngine {
    engine: Engine,
    linker: Linker<StoreData>,
    /// Cumulative milliseconds the epoch ticker itself was delayed by process suspension or sleep.
    suspended_ms: Arc<AtomicU64>,
}

/// An epoch-ticker sleep exceeding this (`EPOCH_TICK` is 10 ms) indicates process-wide
/// suspension (e.g., sleep/wake or OS freeze) rather than slow plugin execution.
const PROCESS_SUSPEND_THRESHOLD: Duration = Duration::from_millis(250);

impl PluginEngine {
    pub fn new() -> Result<Self, String> {
        let mut config = Config::new();
        config.wasm_component_model(true).consume_fuel(true).epoch_interruption(true);
        let engine = Engine::new(&config).map_err(|e| format!("wasm engine: {e}"))?;
        let mut linker = Linker::new(&engine);
        wasmtime_wasi::p2::add_to_linker_sync(&mut linker).map_err(|e| e.to_string())?;
        review::add_to_linker::<_, HasSelf<_>>(&mut linker, |s| s).map_err(|e| e.to_string())?;
        bindings::Plugin::add_to_linker::<_, HasSelf<_>>(&mut linker, |s| s).map_err(|e| e.to_string())?;
        // Cranelift caches fuel in a JIT local across `new_epoch` yields and only
        // reloads `VMStoreContext::fuel_consumed` across host import calls, so
        // `tasks` host calls refill `StoreContextMut::set_fuel` directly on return.
        bind_task_fuel_refill(&mut linker).map_err(|e| e.to_string())?;

        let weak = engine.weak();
        let suspended_ms = Arc::new(AtomicU64::new(0));
        let suspended_tick = suspended_ms.clone();
        std::thread::Builder::new()
            .name("plugin-epoch".into())
            .spawn(move || {
                let mut last = Instant::now();
                while let Some(engine) = weak.upgrade() {
                    engine.increment_epoch();
                    drop(engine);
                    std::thread::sleep(EPOCH_TICK);
                    let now = Instant::now();
                    let step = now.saturating_duration_since(last);
                    last = now;
                    if step >= PROCESS_SUSPEND_THRESHOLD {
                        let paused = step.saturating_sub(EPOCH_TICK).as_millis().min(u128::from(u64::MAX)) as u64;
                        suspended_tick.fetch_add(paused, Ordering::Relaxed);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { engine, linker, suspended_ms })
    }

    pub fn compile(&self, wasm: &Path) -> Result<Component, String> {
        let bytes = std::fs::read(wasm).map_err(|e| format!("{}: {e}", wasm.display()))?;
        self.compile_bytes(&bytes).map_err(|e| format!("{}: {e}", wasm.display()))
    }

    pub fn compile_bytes(&self, bytes: &[u8]) -> Result<Component, String> {
        Component::new(&self.engine, bytes).map_err(|e| format!("not a valid plugin component: {e}"))
    }

    /// Compiles `wasm`, or loads it precompiled from `cache_dir`: the key is the module's hash plus the engine's compatibility hash,
    /// so an engine upgrade simply misses and recompiles. Cache failures only
    /// cost the compilation.
    pub fn compile_cached(&self, wasm: &Path, cache_dir: &Path) -> Result<Component, String> {
        let bytes = std::fs::read(wasm).map_err(|e| format!("{}: {e}", wasm.display()))?;
        let file = cache_dir.join(format!("{}.cwasm", self.cache_key(&bytes)));
        // Read into memory rather than `deserialize_file`: that maps the file and makes its pages
        // executable, which the hardened runtime of the signed macOS app refuses ("failed to make
        // memory executable"), so the cache never hit and every activation compiled again.
        if let Ok(precompiled) = std::fs::read(&file) {
            // SAFETY: the cache directory belongs to the IDE (inside its plugins
            // directory) and is written only by `store_precompiled` below from
            // components this engine compiled; a corrupt file fails validation.
            match unsafe { Component::deserialize(&self.engine, &precompiled) } {
                Ok(component) => return Ok(component),
                Err(e) => {
                    tracing::info!("discarding precompiled {}: {e}", file.display());
                    let _ = std::fs::remove_file(&file);
                }
            }
        }
        let component = self.compile_bytes(&bytes).map_err(|e| format!("{}: {e}", wasm.display()))?;
        store_precompiled(&component, &file);
        Ok(component)
    }

    /// Fills the cache for `wasm` if needed (background warm-up). Returns the
    /// cache file name, to keep it when pruning.
    pub fn precompile(&self, wasm: &Path, cache_dir: &Path) -> Result<String, String> {
        let bytes = std::fs::read(wasm).map_err(|e| format!("{}: {e}", wasm.display()))?;
        let name = format!("{}.cwasm", self.cache_key(&bytes));
        let file = cache_dir.join(&name);
        if !file.is_file() {
            let component = self.compile_bytes(&bytes)?;
            store_precompiled(&component, &file);
        }
        Ok(name)
    }

    fn cache_key(&self, bytes: &[u8]) -> String {
        use std::hash::{Hash, Hasher};
        let mut engine = std::collections::hash_map::DefaultHasher::new();
        self.engine.precompile_compatibility_hash().hash(&mut engine);
        let module = blake3::hash(bytes).to_hex();
        format!("{}-{:016x}", &module[..32], engine.finish())
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    /// Rejects a component this host can't run, with a message that says what
    /// to do: one importing interfaces outside the plugin API and WASI, or one
    /// built for a plugin API this host doesn't implement (another major, or a
    /// newer minor), or one that doesn't link: an import the host lacks or
    /// declares with another type (same API version, different WIT), or a
    /// missing plugin export. Returns the API version the component was built
    /// for (`None`: it uses no plugin interface).
    pub fn check_component(&self, component: &Component) -> Result<Option<semver::Version>, String> {
        let ty = component.component_type();
        let imports: Vec<String> = ty.imports(&self.engine).map(|(name, _)| name.to_owned()).collect();
        let foreign: Vec<&str> = imports
            .iter()
            .map(String::as_str)
            .filter(|i| !(i.starts_with(PLUGIN_PACKAGE_PREFIX) || i.starts_with("wasi:")))
            .collect();
        if !foreign.is_empty() {
            return Err(format!("the component imports interfaces the IDE does not provide: {}", foreign.join(", ")));
        }
        let exports = ty.exports(&self.engine).map(|(name, _)| name.to_owned()).collect::<Vec<_>>();
        let built_for = component_api(imports.iter().chain(&exports).map(String::as_str))?;
        if let Some(v) = &built_for {
            check_api(v, &host_api())?;
        }
        let pre = self.linker.instantiate_pre(component).map_err(|e| link_error(&format!("{e:#}")))?;
        bindings::PluginIndices::new(&pre).map_err(|e| link_error(&format!("{e:#}")))?;
        Ok(built_for)
    }

    /// Whether the component exports the optional `interface` of the plugin API (`api-provider`).
    pub fn exports(&self, component: &Component, interface: &str) -> bool {
        let name = format!("{PLUGIN_PACKAGE_PREFIX}{interface}@");
        component.component_type().exports(&self.engine).any(|(export, _)| export.starts_with(&name))
    }
}

/// Explains a component that doesn't link against this host's plugin API.
fn link_error(detail: &str) -> String {
    format!(
        "the component doesn't match the plugin API of this IDE ({API_VERSION}): {detail}. \
         If it was built for a newer OpenIDEA, update OpenIDEA; otherwise rebuild it with the {API_VERSION} SDK"
    )
}

/// Interface names of the plugin API start with this (`openidea:plugin/log@1.0.0`).
const PLUGIN_PACKAGE_PREFIX: &str = "openidea:plugin/";

/// The plugin API this host implements: the version of the `wit/` package.
pub fn host_api() -> semver::Version {
    semver::Version::parse(ide_extension::ENGINE_VERSION).expect("ENGINE_VERSION is a semantic version")
}

/// The plugin API version a component was built for: the highest version on
/// its `openidea:plugin/*` imports and exports. An unversioned plugin
/// interface is an error, since nothing could tell compatible hosts apart.
pub fn component_api<'a>(names: impl IntoIterator<Item = &'a str>) -> Result<Option<semver::Version>, String> {
    let mut highest: Option<semver::Version> = None;
    for name in names {
        let Some(rest) = name.strip_prefix(PLUGIN_PACKAGE_PREFIX) else { continue };
        let Some((_, version)) = rest.split_once('@') else {
            return Err(format!("the component uses the unversioned plugin interface {name:?}"));
        };
        let version =
            semver::Version::parse(version).map_err(|e| format!("bad plugin API version in {name:?}: {e}"))?;
        if highest.as_ref().is_none_or(|h| version > *h) {
            highest = Some(version);
        }
    }
    Ok(highest)
}

/// A component built for `built_for` runs on a host implementing `host` when
/// the major versions match and the host's minor is at least as new (1.x only
/// adds; patches change no interface; 0.x makes no promise, so there every
/// minor is its own API).
pub fn check_api(built_for: &semver::Version, host: &semver::Version) -> Result<(), String> {
    let (b, h) = ((built_for.major, built_for.minor), (host.major, host.minor));
    let same_line = b.0 == h.0 && (h.0 > 0 || b.1 == h.1);
    if same_line && b <= h {
        return Ok(());
    }
    let newer = b > h;
    let (b, h) = (format!("{}.{}", b.0, b.1), format!("{}.{}", h.0, h.1));
    Err(if newer {
        format!("the component was built for plugin API {b}, newer than this IDE's {h}: update OpenIDEA")
    } else {
        format!("the component was built for plugin API {b}; this IDE runs {h}: rebuild it with the {h} SDK")
    })
}

fn store_precompiled(component: &Component, file: &Path) {
    let Ok(bytes) = component.serialize() else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // Unique per write: two threads may store the same component at once, and a
    // shared temporary file could be renamed into place half written.
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let tmp = file.with_extension(format!("tmp{}-{}", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)));
    if std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, file)).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Interrupts the running call: the epoch callback traps on `flag`, host
/// operations (a fetch) watch `token`. Reset when a call starts.
#[derive(Default)]
pub struct CallCancel {
    flag: AtomicBool,
    token: Mutex<CancellationToken>,
    /// Unlike call cancellation, shutdown applies to queued calls and `deactivate` too.
    writes_stopped: AtomicBool,
}

impl CallCancel {
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Release);
        self.token.lock().cancel();
    }

    /// Cooperative cancellation: host operations (`net`, `process`, fetch)
    /// return `cancelled` and tasks report it; the guest keeps its instance.
    pub fn cancel_soft(&self) {
        self.token.lock().cancel();
    }

    pub(crate) fn stop_writes(&self) {
        self.writes_stopped.store(true, Ordering::Release);
    }

    pub(crate) fn writes_stopped(&self) -> bool {
        self.writes_stopped.load(Ordering::Acquire)
    }

    pub(crate) fn token(&self) -> CancellationToken {
        self.token.lock().clone()
    }

    pub(crate) fn is_set(&self) -> bool {
        self.flag.load(Ordering::Acquire)
    }

    fn reset(&self) {
        self.flag.store(false, Ordering::Release);
        *self.token.lock() = CancellationToken::new();
    }
}

/// The actor starts this clock when it queues a job. A soft limit only
/// discards late answers, while a bounded call also stops the running job.
#[derive(Clone, Copy)]
pub(crate) enum CallerDeadline {
    None,
    Soft { call: Option<&'static str>, queued_at: Instant, budget: Duration, deadline: Instant },
    Bounded(Instant),
}

impl CallerDeadline {
    pub(crate) fn soft(call: Option<&'static str>, budget: Duration) -> Self {
        let queued_at = Instant::now();
        Self::Soft { call, queued_at, budget, deadline: queued_at + budget }
    }

    pub(crate) fn answer_by(self) -> Option<Instant> {
        match self {
            Self::None => None,
            Self::Soft { deadline, .. } | Self::Bounded(deadline) => Some(deadline),
        }
    }
}

/// Minimum interval between soft-budget warning lines for the same `(plugin, call)`.
const SOFT_BUDGET_LOG_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
struct SoftBudgetWarnEntry {
    last_logged: Instant,
    suppressed: u32,
}

/// Rate-limits soft-budget warnings to one line per call kind per [`SOFT_BUDGET_LOG_INTERVAL`],
/// shared across runtime restarts of the same loaded plugin.
#[derive(Clone, Default)]
pub struct SoftBudgetLogThrottle(Arc<Mutex<HashMap<&'static str, SoftBudgetWarnEntry>>>);

impl SoftBudgetLogThrottle {
    pub(crate) fn allow(&self, call: &'static str, now: Instant) -> Option<u32> {
        let mut entries = self.0.lock();
        match entries.get_mut(call) {
            Some(entry) if now.saturating_duration_since(entry.last_logged) < SOFT_BUDGET_LOG_INTERVAL => {
                entry.suppressed = entry.suppressed.saturating_add(1);
                None
            }
            Some(entry) => {
                let suppressed = entry.suppressed;
                *entry = SoftBudgetWarnEntry { last_logged: now, suppressed: 0 };
                Some(suppressed)
            }
            None => {
                entries.insert(call, SoftBudgetWarnEntry { last_logged: now, suppressed: 0 });
                Some(0)
            }
        }
    }
}

/// A lookup counts against the call's budget up to this long. The rest is the host's own delay.
const PROMPT_LOOKUP: Duration = Duration::from_millis(20);
/// Most time one call gets back for stalled local host reads/writes.
const MAX_HOST_STALL: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct HostCallTrace {
    /// Instrumented host imports completed during the running call.
    pub(crate) count: u32,
    /// Cumulative wall-clock time spent inside instrumented host imports.
    pub(crate) total: Duration,
    /// Slowest single host import observed during the running call.
    pub(crate) slowest: Option<(&'static str, Duration)>,
    /// Most recent host import that completed during the running call.
    pub(crate) last: Option<(&'static str, Duration)>,
}

impl HostCallTrace {
    pub(crate) fn record(&mut self, op: &'static str, elapsed: Duration) {
        self.count = self.count.saturating_add(1);
        self.total = self.total.saturating_add(elapsed);
        self.last = Some((op, elapsed));
        if self.slowest.is_none_or(|(_, prev)| elapsed > prev) {
            self.slowest = Some((op, elapsed));
        }
    }

    pub(crate) fn merge(&mut self, other: Self) {
        self.count = self.count.saturating_add(other.count);
        self.total = self.total.saturating_add(other.total);
        if other.last.is_some() {
            self.last = other.last;
        }
        if let Some((op, elapsed)) = other.slowest
            && self.slowest.is_none_or(|(_, prev)| elapsed > prev)
        {
            self.slowest = Some((op, elapsed));
        }
    }
}

/// Diagnostic breakdown captured when a plugin call trips its wall-clock epoch deadline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimeoutDiagnostics {
    pub call: &'static str,
    pub timeout: Duration,
    pub elapsed: Duration,
    pub host_calls: u32,
    pub host_total: Duration,
    pub slowest_host: Option<(&'static str, Duration)>,
    pub last_host: Option<(&'static str, Duration)>,
    pub fuel_consumed: u64,
    pub fuel_budget: u64,
}

pub struct StoreData {
    pub(crate) caller_deadline: CallerDeadline,
    /// The running call is interrupted at the next epoch tick past this.
    pub(crate) deadline: Instant,
    /// Wall-clock limit of the running call (for the message).
    pub(crate) timeout: Duration,
    pub(crate) call_started: Instant,
    /// Set by the epoch callback when the running call tripped `deadline`.
    pub(crate) timed_out: bool,
    /// Host-import timing summary accumulated during the running call.
    pub(crate) host_calls: HostCallTrace,
    /// Most recent Wasm guest call started on this instance.
    pub(crate) last_call: &'static str,
    /// Guest call summary across the active actor job (which may invoke more than one export).
    pub(crate) job_call: Option<&'static str>,
    pub(crate) job_started: Option<Instant>,
    pub(crate) job_host_calls: HostCallTrace,
    pub(crate) soft_budget_log: SoftBudgetLogThrottle,
    pub(crate) cancel: Arc<CallCancel>,
    pub(crate) limits: Limits,
    wasi: WasiCtx,
    pub(crate) table: ResourceTable,
    limiter: PluginLimiter,
    stderr: PluginStderr,
    pub(crate) plugin_id: String,
    pub(crate) granted: Vec<Capability>,
    /// The plugin is answering another one (`api-provider`): `granted` is cut down to what
    /// the called API uses.
    pub(crate) answering: bool,
    pub(crate) subject: ide_extension::ledger::Subject,
    pub(crate) host: Arc<dyn HostApi>,
    review_activation: Option<review::Activation>,
    pub(crate) invocation: Invocation,
    /// The running call is a command or an event.
    pub(crate) interactive: bool,
    pub(crate) picker: Option<Box<dyn crate::PickerSession>>,
    pub(crate) save_choice: Option<crate::write_session::SaveChoice>,
    pub(crate) lookup_cancel: Option<CancellationToken>,
    /// Non-modal UI presentation is permitted (commands, events, or MCP tool calls with an open window).
    pub(crate) can_present: bool,
    /// The running call is an MCP tool invocation.
    pub(crate) in_mcp_call: bool,
    /// The user ran it: a command, or a view action other than a web view message.
    /// Gates what must not happen unattended (`net:ask` prompts, reading the clipboard).
    pub(crate) user_invoked: bool,
    /// Editor window for pick, pick-many, input, confirm and message during action resolution.
    pub(crate) action_prompt_client: Option<String>,
    /// Call-scoped tasks only. Detached handles own their lifetime.
    pub(crate) open_tasks: Vec<u64>,
    pub(crate) last_report: Option<Instant>,
    /// One-shot unwind window after a blocking host I/O call times out.
    pub(crate) host_io_grace_used: bool,
    /// How much longer the running call may take because of stalled lookups.
    pub(crate) stall_allowance: Duration,
    /// Shared monotonic counter of process-wide suspension milliseconds from `PluginEngine`.
    pub(crate) suspended_ms: Arc<AtomicU64>,
    /// Value of `suspended_ms` already accounted for in `deadline` during the running call.
    pub(crate) seen_suspended_ms: u64,
    /// Currently inside a `run-configurations` / `launch-configurations` / `execution-configurations` export call.
    pub(crate) in_run_configurations: bool,
    /// Fuel budget active for the running call (scales when a background task begins).
    pub(crate) active_fuel: u64,
}

impl WasiView for StoreData {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
    }
}

/// Advances `deadline` by any newly observed process-wide suspension / sleep duration so a
/// frozen or sleeping OS does not falsely time out a plugin when execution resumes.
fn advance_deadline_for_suspension(
    deadline: &mut Instant,
    suspended_ms: &AtomicU64,
    seen_suspended_ms: &mut u64,
) -> Duration {
    let cur = suspended_ms.load(Ordering::Relaxed);
    let delta = cur.saturating_sub(*seen_suspended_ms);
    if delta == 0 {
        return Duration::ZERO;
    }
    *seen_suspended_ms = cur;
    let paused = Duration::from_millis(delta);
    *deadline += paused;
    paused
}

/// Extends `deadline` for a local host operation that took `elapsed` wall time, first crediting
/// any process-wide suspension observed during the call so suspension and local I/O stalls are
/// never double-counted against `stall_allowance`.
fn credit_local_host_stall(
    deadline: &mut Instant,
    stall_allowance: &mut Duration,
    suspended_ms: &AtomicU64,
    seen_suspended_ms: &mut u64,
    elapsed: Duration,
) -> Duration {
    let suspended = advance_deadline_for_suspension(deadline, suspended_ms, seen_suspended_ms);
    let non_suspended = elapsed.saturating_sub(suspended);
    let stalled = non_suspended.saturating_sub(PROMPT_LOOKUP).min(*stall_allowance);
    *stall_allowance -= stalled;
    *deadline += stalled;
    suspended + stalled
}

impl StoreData {
    /// New guest stderr output since the last call (panic messages, eprintln!).
    fn drain_stderr(&mut self) -> DrainedStderr {
        self.stderr.drain()
    }

    /// Times one host import so wall-clock timeout logs show whether the call stalled in host I/O
    /// or spent its budget in Wasm execution.
    pub(crate) fn trace_host<R>(&mut self, op: &'static str, f: impl FnOnce(&mut Self) -> R) -> R {
        let started = Instant::now();
        let out = f(self);
        self.host_calls.record(op, started.elapsed());
        out
    }

    /// Advances `deadline` by any newly observed process-wide suspension / sleep duration so a
    /// frozen or sleeping OS does not falsely time out a plugin when execution resumes.
    pub(crate) fn advance_for_process_suspension(&mut self) -> Duration {
        advance_deadline_for_suspension(&mut self.deadline, &self.suspended_ms, &mut self.seen_suspended_ms)
    }

    /// Like `trace_host`, for a local host operation (settings, storage, reading a local file).
    /// When the machine is too busy or I/O-throttled to answer promptly, the call gets the time it
    /// waited back: the plugin did nothing wrong, and its instance would be dropped for it.
    pub(crate) fn trace_lookup<R>(&mut self, op: &'static str, f: impl FnOnce(&mut Self) -> R) -> R {
        let started = Instant::now();
        let out = f(self);
        let elapsed = started.elapsed();
        self.host_calls.record(op, elapsed);
        credit_local_host_stall(
            &mut self.deadline,
            &mut self.stall_allowance,
            &self.suspended_ms,
            &mut self.seen_suspended_ms,
            elapsed,
        );
        out
    }
}

pub(crate) fn clip(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut end = max;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

/// A call failed: either the plugin returned an error (it stays usable) or it
/// trapped / ran out of budget (the instance is poisoned and must be dropped).
#[derive(Debug)]
pub enum CallError {
    /// The plugin returned an error.
    Guest(GuestError),
    /// The instance trapped (panic, fuel, memory, timeout) and is unusable.
    Trap(String),
}

impl CallError {
    fn missing_export(interface: &str) -> Self {
        Self::Guest(GuestError::Failed(format!("the plugin does not export {interface}")))
    }
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Guest(e) => e.fmt(f),
            Self::Trap(e) => f.write_str(e),
        }
    }
}

/// An error a plugin returned (the API's `error` variant).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GuestError {
    /// A capability it needs is not granted.
    Denied(String),
    Stale,
    NotFound(String),
    Invalid(String),
    /// The user cancelled, or the plugin is being stopped.
    Cancelled,
    Failed(String),
}

impl GuestError {
    /// Whether this is the plugin failing, as opposed to an outcome the
    /// user or the host caused (cancelling, a missing grant, bad input).
    pub fn is_failure(&self) -> bool {
        matches!(self, Self::Failed(_))
    }
}

impl std::fmt::Display for GuestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Denied(c) => write!(f, "permission {c} was not granted"),
            Self::Stale => f.write_str("the document changed meanwhile"),
            Self::NotFound(m) => write!(f, "not found: {m}"),
            Self::Invalid(m) => write!(f, "invalid: {m}"),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Failed(m) => f.write_str(m),
        }
    }
}

impl From<GuestError> for ide_core::IdeError {
    fn from(e: GuestError) -> Self {
        use ide_core::error::ErrorKind;
        let kind = match &e {
            GuestError::Denied(_) => ErrorKind::PermissionDenied,
            GuestError::Stale => ErrorKind::OutOfSync,
            GuestError::NotFound(_) => ErrorKind::NotFound,
            GuestError::Invalid(_) => ErrorKind::InvalidInput,
            GuestError::Cancelled => ErrorKind::Cancelled,
            GuestError::Failed(_) => ErrorKind::Internal,
        };
        ide_core::IdeError::new(kind, e.to_string())
    }
}

pub struct RuntimeSetup {
    pub plugin_id: String,
    pub version: String,
    /// Capabilities granted to the plugin.
    pub granted: Vec<Capability>,
    /// Whose grant this is (installed id, or the package directory of a
    /// linked or project plugin): what `net:ask` answers are remembered for.
    pub subject: ide_extension::ledger::Subject,
    pub host: Arc<dyn HostApi>,
    pub limits: Limits,
    pub soft_budget_log: SoftBudgetLogThrottle,
}

pub mod review;

pub struct Runtime {
    reviews: review::Mounts,
    store: Store<StoreData>,
    exports: Exports,
    limits: Limits,
    version: String,
    last_timeout: Option<TimeoutDiagnostics>,
}

/// What the component exports: the `plugin` world, plus optional interfaces.
struct Exports {
    run_target_validation: Option<wit_rtv::Guest>,
    run_anything: Option<wit_ra::Guest>,
    run_config_completion: Option<wit_rcc::Guest>,
    language_features: Option<wit_lf::Guest>,
    injections: Option<wit_inj::Guest>,
    plugin: bindings::Plugin,
    syntax: Option<wit_syntax::Guest>,
    providers: Option<wit_prov::Guest>,
    indexer: Option<wit_index::Guest>,
    file_actions: Option<wit_fa::Guest>,
    review: Option<review::provider::Guest>,
    views: Option<wit_view::Guest>,
    project_view: Option<wit_pvp::Guest>,
    project_view_inline: Option<wit_pvi::Guest>,
    semantic: Option<wit_sem::Guest>,
    details: Option<wit_detail::Guest>,
    diagnostics: Option<crate::wit_host::diagnostics_bindings::exports::openidea::plugin::diagnostics_provider::Guest>,
    hover: Option<wit_hover::Guest>,
    hover_append: Option<wit_ha::Guest>,
    hover_image: Option<wit_hi::Guest>,
    editor_tab_title: Option<wit_tab::Guest>,
    rendered_doc: Option<wit_rd::Guest>,
    commit_checks: Option<wit_cc::Guest>,
    inlay: Option<wit_inlay::Guest>,
    syntax_decorations: Option<wit_syn::Guest>,
    endpoints: Option<wit_endpoints::Guest>,
    search: Option<wit_search::Guest>,
    hover_actions: Option<wit_hia::Guest>,
    completion_list: Option<wit_cl::Guest>,
    definition_origin: Option<wit_dor::Guest>,
    inline_suggestions: Option<wit_is::Guest>,
    completion_resolve: Option<wit_cr::Guest>,
    rename: Option<wit_rename::Guest>,
    rename_policy: Option<wit_rename_policy::Guest>,
    api_provider: Option<wit_api_provider::Guest>,
    run_configurations: Option<wit_configs::Guest>,
    launch_configurations: Option<wit_launch::Guest>,
    execution_configurations: Option<wit_exec::Guest>,
    test_results: Option<wit_tests::Guest>,
    visibility: Option<crate::wit_host::visibility_bindings::exports::openidea::plugin::mcp_tool_visibility::Guest>,
    mcp: Option<crate::wit_host::mcp_bindings::exports::openidea::plugin::mcp_provider::Guest>,
}

/// Most ghost text variants one plugin may return (more are dropped).
const MAX_INLINE_SUGGESTIONS: usize = 8;
/// Most results one syntax call may return (more are dropped).
const MAX_SYNTAX_ITEMS: usize = 200_000;
/// Most HTML one `rendered-doc` provider may return (API 1.25).
const MAX_RENDERED_DOC_HTML: usize = 256 << 10;
/// Most events per delivered batch.
const MAX_BATCH: usize = 1000;

fn event_to_wit(e: WorkbenchEvent) -> wit_events::Event {
    match e {
        WorkbenchEvent::DocumentChanged(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "document-changed".into(),
            data: serde_json::to_string(&value).expect("document change serializes"),
        }),
        WorkbenchEvent::WebsocketReady(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "websocket-ready".into(),
            data: serde_json::to_string(&value).expect("WebSocket ready event serializes"),
        }),
        WorkbenchEvent::RunStarted(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "run-started".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::RunOutput(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "run-output".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::RunExited(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "run-exited".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::TerminalExited(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "terminal-exited".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::ContentTabAction(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "content-tab-action".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::DiffReviewAction(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "diff-review-action".into(),
            data: serde_json::to_string(&value).unwrap(),
        }),
        WorkbenchEvent::FileClosed(p) => wit_events::Event::Other(wit_types::Extension {
            kind: "file-closed".into(),
            data: serde_json::to_string(&p).expect("path serializes"),
        }),
        WorkbenchEvent::SettingsChanged(keys) => wit_events::Event::Other(wit_types::Extension {
            kind: "settings-changed".into(),
            data: serde_json::to_string(&keys).expect("keys serialize"),
        }),
        WorkbenchEvent::ExtensionsChanged(points) => wit_events::Event::Other(wit_types::Extension {
            kind: "extensions-changed".into(),
            data: serde_json::to_string(&points).expect("points serialize"),
        }),
        WorkbenchEvent::InputModeChanged(mode) => wit_events::Event::Other(wit_types::Extension {
            kind: "input-mode-changed".into(),
            data: serde_json::to_string(&mode).expect("mode serializes"),
        }),
        WorkbenchEvent::InputMethodChanged(state) => wit_events::Event::Other(wit_types::Extension {
            kind: "input-method-changed".into(),
            data: serde_json::to_string(&state).expect("input method state serializes"),
        }),
        WorkbenchEvent::EditorContextChanged(Some(snapshot)) => wit_events::Event::Other(wit_types::Extension {
            kind: "editor-context-changed".into(),
            data: serde_json::to_string(&snapshot).expect("editor context serializes"),
        }),
        WorkbenchEvent::EditorContextChanged(None) => unreachable!("focus invalidations are not guest events"),
        WorkbenchEvent::CaretMoved(caret) => wit_events::Event::Other(wit_types::Extension {
            kind: "caret-moved".into(),
            data: serde_json::json!({
                "path": caret.path,
                "line": caret.line,
                "col": caret.col,
                "settled": caret.settled,
            })
            .to_string(),
        }),
        WorkbenchEvent::FileOpened(p) => wit_events::Event::FileOpened(p),
        WorkbenchEvent::FileSaved(p) => wit_events::Event::FileSaved(p),
        WorkbenchEvent::FilesChanged(batch) => wit_events::Event::Other(wit_types::Extension {
            kind: "files-changed".into(),
            data: serde_json::to_string(&batch).expect("file paths serialize"),
        }),
        WorkbenchEvent::WatchedFilesChanged(batch) => wit_events::Event::Other(wit_types::Extension {
            kind: "watched-files-changed".into(),
            data: serde_json::to_string(&batch).expect("file paths serialize"),
        }),
        WorkbenchEvent::JavaClassesRedefined(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "java-classes-redefined".into(),
            data: serde_json::to_string(&value).expect("redefined classes serialize"),
        }),
        WorkbenchEvent::AgentLimitsChanged(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "agent-limits-changed".into(),
            data: serde_json::to_string(&value).expect("agent limits event serializes"),
        }),
        WorkbenchEvent::HttpEnvironmentChanged(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "http-environment-changed".into(),
            data: serde_json::to_string(&value).expect("http environment event serializes"),
        }),
        WorkbenchEvent::EditorFocused(p) => wit_events::Event::EditorFocused(p),
        WorkbenchEvent::VcsChanged(p) => wit_events::Event::VcsChanged(p),
        WorkbenchEvent::ProblemsChanged => {
            wit_events::Event::Other(wit_types::Extension { kind: "problems-changed".into(), data: "{}".into() })
        }
        WorkbenchEvent::WindowFocused => {
            wit_events::Event::Other(wit_types::Extension { kind: "window-focused".into(), data: "{}".into() })
        }
        WorkbenchEvent::ProblemsChangedPaths(value) => wit_events::Event::Other(wit_types::Extension {
            kind: "problems-changed-paths".into(),
            data: serde_json::to_string(&value).expect("problems paths serialize"),
        }),
        WorkbenchEvent::ProjectClosed(p) => wit_events::Event::Other(wit_types::Extension {
            kind: "project-closed".into(),
            data: serde_json::to_string(&p).expect("path serializes"),
        }),
        WorkbenchEvent::ProjectTreeExpanded(paths) => wit_events::Event::Other(wit_types::Extension {
            kind: "project-tree-expanded".into(),
            data: serde_json::to_string(&paths).expect("paths serialize"),
        }),
        WorkbenchEvent::BuildSynced { tool, ok } => wit_events::Event::Other(wit_types::Extension {
            kind: "build-synced".into(),
            data: serde_json::json!({ "tool": tool, "ok": ok }).to_string(),
        }),
        WorkbenchEvent::Scheduled => wit_events::Event::Scheduled,
        WorkbenchEvent::Timer(id) => wit_events::Event::Other(wit_types::Extension {
            kind: "timer".into(),
            data: serde_json::to_string(&id).expect("id serializes"),
        }),
        WorkbenchEvent::ActionPerformed(a) => wit_events::Event::ActionPerformed(wit_events::ActionPerformed {
            action: a.action,
            title: a.title,
            source: a.source.name().to_owned(),
            shortcut: a.shortcut,
        }),
    }
}

/// Keep unknown debugger extension kinds compatible with older plugins.
fn decode_debugger_extension(kind: &str, data: &str) -> Option<crate::PluginDebugger> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct LaunchBuilt {
        build: crate::DebugBuildCommand,
        program: String,
        args: Vec<String>,
        debugger: String,
    }
    if kind != "launch-built" || data.len() > 1 << 20 {
        return None;
    }
    let launch: LaunchBuilt = serde_json::from_str(data).ok()?;
    if launch.debugger != "native" {
        return None;
    }
    Some(crate::PluginDebugger::LaunchBuilt { build: launch.build, program: launch.program, args: launch.args })
}

#[cfg(test)]
#[test]
fn launch_built_extension_decodes_without_changing_wit() {
    let data =
        r#"{"build":{"program":"c3c","args":["build","app"]},"program":"build/app","args":[],"debugger":"native"}"#;
    let parsed = decode_debugger_extension("launch-built", data).unwrap();
    assert_eq!(
        parsed,
        crate::PluginDebugger::LaunchBuilt {
            build: crate::DebugBuildCommand { program: "c3c".into(), args: vec!["build".into(), "app".into()] },
            program: "build/app".into(),
            args: vec![],
        }
    );
    assert!(decode_debugger_extension("future-kind", data).is_none());
    assert!(decode_debugger_extension("launch-built", "{}").is_none());
    assert!(decode_debugger_extension("launch-built", &data.replace("native", "python")).is_none());
}

impl Runtime {
    pub fn instantiate(engine: &PluginEngine, component: &Component, setup: RuntimeSetup) -> Result<Self, String> {
        let stderr = PluginStderr::new();
        // No preopened dirs, env, args or network: host imports are the only way out.
        let wasi = WasiCtx::builder().stderr(stderr.clone()).build();
        let now = Instant::now();
        let data = StoreData {
            caller_deadline: CallerDeadline::None,
            deadline: now + setup.limits.timeout,
            timeout: setup.limits.timeout,
            call_started: now,
            timed_out: false,
            host_calls: HostCallTrace::default(),
            last_call: "none",
            job_call: None,
            job_started: None,
            job_host_calls: HostCallTrace::default(),
            soft_budget_log: setup.soft_budget_log,
            cancel: Arc::default(),
            limits: setup.limits,
            wasi,
            table: ResourceTable::new(),
            limiter: PluginLimiter::new(&setup.limits),
            stderr,
            plugin_id: setup.plugin_id,
            granted: setup.granted,
            answering: false,
            subject: setup.subject,
            host: setup.host,
            review_activation: None,
            invocation: Invocation::default(),
            interactive: false,
            picker: None,
            save_choice: None,
            lookup_cancel: None,
            can_present: false,
            in_mcp_call: false,
            user_invoked: false,
            action_prompt_client: None,
            open_tasks: Vec::new(),
            last_report: None,
            host_io_grace_used: false,
            stall_allowance: MAX_HOST_STALL,
            suspended_ms: engine.suspended_ms.clone(),
            seen_suspended_ms: engine.suspended_ms.load(Ordering::Relaxed),
            in_run_configurations: false,
            active_fuel: setup.limits.fuel,
        };
        let mut store = Store::new(&engine.engine, data);
        store.limiter(|d| &mut d.limiter);
        // Checked every epoch tick: the per-call deadline and cancellation.
        store.epoch_deadline_callback(|mut ctx| {
            let data = ctx.data_mut();
            if data.cancel.is_set() {
                Err(wasmtime::Error::msg(CANCELLED))
            } else {
                data.advance_for_process_suspension();
                if Instant::now() >= data.deadline {
                    data.timed_out = true;
                    Err(wasmtime::Error::msg(format!("timed out after {:?}", data.timeout)))
                } else {
                    Ok(UpdateDeadline::Continue(1))
                }
            }
        });
        arm(&mut store, &setup.limits, setup.limits.timeout).map_err(|e| e.to_string())?;
        let api_hint = |e: wasmtime::Error| {
            let msg = describe_trap(&e, &setup.limits, setup.limits.fuel);
            if msg.contains("openidea:plugin/") { link_error(&msg) } else { msg }
        };
        let pre = engine.linker.instantiate_pre(component).map_err(api_hint)?;
        let plugin_indices = bindings::PluginIndices::new(&pre).map_err(api_hint)?;
        let syntax_indices = wit_syntax::GuestIndices::new(&pre).ok();
        let index_indices = wit_index::GuestIndices::new(&pre).ok();
        let file_action_indices = wit_fa::GuestIndices::new(&pre).ok();
        let provider_indices = wit_prov::GuestIndices::new(&pre).ok();
        let review_indices = review::provider::GuestIndices::new(&pre).ok();
        let view_indices = wit_view::GuestIndices::new(&pre).ok();
        let semantic_indices = wit_sem::GuestIndices::new(&pre).ok();
        let detail_indices = wit_detail::GuestIndices::new(&pre).ok();
        use crate::wit_host::diagnostics_bindings::exports::openidea::plugin::diagnostics_provider as wit_diag;
        let diagnostics_indices = wit_diag::GuestIndices::new(&pre).ok();
        let hover_append_indices = wit_ha::GuestIndices::new(&pre).ok();
        let hover_image_indices = wit_hi::GuestIndices::new(&pre).ok();
        let editor_tab_title_indices = wit_tab::GuestIndices::new(&pre).ok();
        let rendered_doc_indices = wit_rd::GuestIndices::new(&pre).ok();
        let hover_indices = wit_hover::GuestIndices::new(&pre).ok();
        let commit_check_indices = wit_cc::GuestIndices::new(&pre).ok();
        let inlay_indices = wit_inlay::GuestIndices::new(&pre).ok();
        let syntax_decoration_indices = wit_syn::GuestIndices::new(&pre).ok();
        let endpoint_indices = wit_endpoints::GuestIndices::new(&pre).ok();
        let search_indices = wit_search::GuestIndices::new(&pre).ok();
        let project_view_indices = wit_pvp::GuestIndices::new(&pre).ok();
        let project_view_inline_indices = wit_pvi::GuestIndices::new(&pre).ok();
        let hover_actions_indices = wit_hia::GuestIndices::new(&pre).ok();
        let completion_list_indices = wit_cl::GuestIndices::new(&pre).ok();
        let definition_origin_indices = wit_dor::GuestIndices::new(&pre).ok();
        let inline_suggestions_indices = wit_is::GuestIndices::new(&pre).ok();
        let completion_resolve_indices = wit_cr::GuestIndices::new(&pre).ok();
        let rename_indices = wit_rename::GuestIndices::new(&pre).ok();
        let api_provider_indices = wit_api_provider::GuestIndices::new(&pre).ok();
        let rename_policy_indices = wit_rename_policy::GuestIndices::new(&pre).ok();
        let configs_indices = wit_configs::GuestIndices::new(&pre).ok();
        let launch_indices = wit_launch::GuestIndices::new(&pre).ok();
        let exec_indices = wit_exec::GuestIndices::new(&pre).ok();
        let tests_indices = wit_tests::GuestIndices::new(&pre).ok();
        let validation_indices = wit_rtv::GuestIndices::new(&pre).ok();
        let run_anything_indices = wit_ra::GuestIndices::new(&pre).ok();
        let run_config_completion_indices = wit_rcc::GuestIndices::new(&pre).ok();
        let lf_indices = wit_lf::GuestIndices::new(&pre).ok();
        let inj_indices = wit_inj::GuestIndices::new(&pre).ok();
        let visibility_indices =
            crate::wit_host::visibility_bindings::exports::openidea::plugin::mcp_tool_visibility::GuestIndices::new(
                &pre,
            )
            .ok();
        let mcp_indices =
            crate::wit_host::mcp_bindings::exports::openidea::plugin::mcp_provider::GuestIndices::new(&pre).ok();
        let instance = pre.instantiate(&mut store).map_err(api_hint)?;
        let visibility = visibility_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let mcp = mcp_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let run_configurations =
            configs_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let launch_configurations =
            launch_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let execution_configurations =
            exec_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let test_results = tests_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let language_features = lf_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let injections = inj_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let run_target_validation =
            validation_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let run_anything = run_anything_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let run_config_completion =
            run_config_completion_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let plugin = plugin_indices.load(&mut store, &instance).map_err(api_hint)?;
        let syntax = match syntax_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let providers = match provider_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let indexer = match index_indices {
            Some(i) => Some(i.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let file_actions = match file_action_indices {
            Some(i) => Some(i.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let views = match view_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let semantic = match semantic_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let details = match detail_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let diagnostics = match diagnostics_indices {
            Some(i) => Some(i.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let hover_append = hover_append_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let hover_image = hover_image_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let editor_tab_title =
            editor_tab_title_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let rendered_doc = rendered_doc_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let hover = match hover_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let commit_checks = match commit_check_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let inlay = match inlay_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let syntax_decorations = match syntax_decoration_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let search = search_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let project_view = project_view_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let project_view_inline =
            project_view_inline_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let hover_actions =
            hover_actions_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let completion_list =
            completion_list_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let definition_origin =
            definition_origin_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let inline_suggestions =
            inline_suggestions_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let completion_resolve =
            completion_resolve_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let rename = rename_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let api_provider = api_provider_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let rename_policy =
            rename_policy_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        let endpoints = match endpoint_indices {
            Some(indices) => Some(indices.load(&mut store, &instance).map_err(api_hint)?),
            None => None,
        };
        let review = review_indices.map(|i| i.load(&mut store, &instance)).transpose().map_err(api_hint)?;
        Ok(Self {
            reviews: Default::default(),
            store,
            exports: Exports {
                review,
                run_target_validation,
                run_anything,
                run_config_completion,
                language_features,
                injections,
                plugin,
                syntax,
                providers,
                views,
                project_view,
                project_view_inline,
                indexer,
                semantic,
                details,
                diagnostics,
                hover,
                hover_append,
                hover_image,
                editor_tab_title,
                rendered_doc,
                commit_checks,
                inlay,
                syntax_decorations,
                endpoints,
                search,
                hover_actions,
                completion_list,
                definition_origin,
                inline_suggestions,
                completion_resolve,
                rename,
                rename_policy,
                api_provider,
                run_configurations,
                launch_configurations,
                execution_configurations,
                test_results,
                mcp,
                visibility,
                file_actions,
            },
            limits: setup.limits,
            version: setup.version,
            last_timeout: None,
        })
    }

    /// Diagnostics recorded for the most recent wall-clock timeout trap on this runtime.
    pub fn last_timeout(&self) -> Option<&TimeoutDiagnostics> {
        self.last_timeout.as_ref()
    }

    pub fn has_run_anything(&self) -> bool {
        self.exports.run_anything.is_some()
    }

    /// Run Anything entries for `text` (API 1.18); none without the export.
    pub fn run_anything_suggest(
        &mut self,
        prefix: &str,
        text: &str,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Vec<crate::RunAnythingItem>, CallError> {
        if self.exports.run_anything.is_none() {
            return Ok(Vec::new());
        }
        let root = invocation.workspace_root.as_deref().map(to_ipc).unwrap_or_default();
        let items = self.call("run-anything.suggest", invocation, timeout, |e, store| {
            e.run_anything.as_ref().unwrap().call_suggest(store, &root, prefix, text)
        })?;
        Ok(items
            .into_iter()
            .take(crate::MAX_RUN_ANYTHING_ITEMS)
            .map(|i| crate::RunAnythingItem {
                label: clip(i.label, MAX_TITLE),
                detail: i.detail.map(|d| clip(d, MAX_TITLE)),
                line: i.line.map(|l| clip(l, 4096)),
            })
            .collect())
    }

    /// Runs a Run Anything line (API 1.18): whether the plugin claimed it.
    pub fn run_anything_run(
        &mut self,
        prefix: &str,
        line: &str,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<bool, CallError> {
        if self.exports.run_anything.is_none() {
            return Ok(false);
        }
        let root = invocation.workspace_root.as_deref().map(to_ipc).unwrap_or_default();
        self.call("run-anything.run", invocation, timeout, |e, store| {
            e.run_anything.as_ref().unwrap().call_run(store, &root, prefix, line)
        })
    }

    /// Completions for `field` of this plugin's configuration `config` (API 1.18); none
    /// without the export. Items whose range falls outside `text`, or whose text is over the
    /// limit, are dropped.
    pub fn run_configuration_complete(
        &mut self,
        config: &str,
        field: &str,
        text: &str,
        caret: u32,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Vec<crate::RunConfigCompletion>, CallError> {
        if self.exports.run_config_completion.is_none() {
            return Ok(Vec::new());
        }
        let root = invocation.workspace_root.as_deref().map(to_ipc).unwrap_or_default();
        let items = self.call("run-config.complete", invocation, timeout, |e, store| {
            e.run_config_completion.as_ref().unwrap().call_complete(store, &root, config, field, text, caret)
        })?;
        let len = text.encode_utf16().count() as u32;
        Ok(items
            .into_iter()
            .filter(|i| i.replace_start <= i.replace_end && i.replace_end <= len)
            .take(crate::MAX_RUN_CONFIG_COMPLETIONS)
            .filter(|i| i.insert.as_ref().unwrap_or(&i.label).len() <= MAX_RUN_CONFIG_INSERT)
            .map(|i| crate::RunConfigCompletion {
                insert: i.insert.unwrap_or_else(|| i.label.clone()),
                label: clip(i.label, MAX_TITLE),
                detail: i.detail.map(|d| clip(d, MAX_TITLE)),
                replace_start: i.replace_start,
                replace_end: i.replace_end,
            })
            .collect())
    }

    pub fn has_run_target_validation(&self) -> bool {
        self.exports.run_target_validation.is_some()
    }

    /// Missing optional validators allow the launch without a guest call.
    pub fn validate_run_target(
        &mut self,
        root: String,
        target: String,
        launch: crate::RunTargetLaunch,
        timeout: Duration,
    ) -> Result<Result<(), String>, CallError> {
        if self.exports.run_target_validation.is_none() {
            return Ok(Ok(()));
        }
        let invocation = Invocation { workspace_root: Some(root.clone().into()), ..Default::default() };
        let launch = wit_rtv::LaunchInfo {
            operation: match launch.operation {
                crate::RunTargetOperation::Run => wit_rtv::Operation::Run,
                crate::RunTargetOperation::Test => wit_rtv::Operation::Test,
            },
            program: launch.program,
            cwd: launch.cwd,
        };
        self.call("run-target.validate", invocation, timeout, |e, store| {
            e.run_target_validation.as_ref().unwrap().call_validate(store, &root, &target, &launch)
        })
        .map(|r| r.map_err(|message| clip(message, 4096)))
    }

    /// Complete configurations from the optional API 1.18 export, else API 1.9, else API 1.4.
    pub fn run_configurations(
        &mut self,
        root: String,
        timeout: Duration,
    ) -> Result<Vec<crate::PluginRunConfiguration>, CallError> {
        self.store.data_mut().in_run_configurations = true;
        let result = self.run_configurations_inner(root, timeout);
        self.store.data_mut().in_run_configurations = false;
        result
    }

    fn run_configurations_inner(
        &mut self,
        root: String,
        timeout: Duration,
    ) -> Result<Vec<crate::PluginRunConfiguration>, CallError> {
        let invocation = Invocation { workspace_root: Some(root.clone().into()), ..Default::default() };
        let items: Vec<crate::PluginRunConfiguration> = if self.exports.execution_configurations.is_some() {
            let items = self.call("run-configurations", invocation, timeout, |e, store| {
                e.execution_configurations.as_ref().unwrap().call_configurations(store, &root)
            })?;
            if items.len() > 1000 {
                return Err(CallError::Guest(GuestError::Invalid("too many run configurations".into())));
            }
            items
                .into_iter()
                .map(|c| crate::PluginRunConfiguration {
                    id: c.id,
                    name: c.name,
                    program: c.program,
                    args: c.args,
                    cwd: c.cwd,
                    test: c.test,
                    framework: c.framework,
                    env: c.env,
                    debugger: match c.debugger {
                        Some(wit_exec_launch::Debugger::Launch(language)) => {
                            Some(crate::PluginDebugger::Launch { language })
                        }
                        Some(wit_exec_launch::Debugger::AttachChild(a)) => Some(crate::PluginDebugger::AttachChild {
                            kind: a.kind,
                            command_contains: a.command_contains,
                        }),
                        Some(wit_exec_launch::Debugger::Other(e)) => decode_debugger_extension(&e.kind, &e.data),
                        None => None,
                    },
                    output_mode: match c.output_mode {
                        wit_run::OutputMode::Pipes => crate::PluginOutputMode::Pipes,
                        wit_run::OutputMode::Pty => crate::PluginOutputMode::Pty,
                    },
                })
                .collect()
        } else if self.exports.launch_configurations.is_some() {
            let items = self.call("run-configurations", invocation, timeout, |e, store| {
                e.launch_configurations.as_ref().unwrap().call_configurations(store, &root)
            })?;
            if items.len() > 1000 {
                return Err(CallError::Guest(GuestError::Invalid("too many run configurations".into())));
            }
            items
                .into_iter()
                .map(|c| crate::PluginRunConfiguration {
                    id: c.id,
                    name: c.name,
                    program: c.program,
                    args: c.args,
                    cwd: c.cwd,
                    test: c.test,
                    framework: c.framework,
                    env: c.env,
                    debugger: match c.debugger {
                        Some(wit_launch::Debugger::Launch(language)) => {
                            Some(crate::PluginDebugger::Launch { language })
                        }
                        Some(wit_launch::Debugger::AttachChild(a)) => Some(crate::PluginDebugger::AttachChild {
                            kind: a.kind,
                            command_contains: a.command_contains,
                        }),
                        Some(wit_launch::Debugger::Other(e)) => decode_debugger_extension(&e.kind, &e.data),
                        None => None,
                    },
                    output_mode: crate::PluginOutputMode::Pipes,
                })
                .collect()
        } else if self.exports.run_configurations.is_some() {
            let items = self.call("run-configurations", invocation, timeout, |e, store| {
                e.run_configurations.as_ref().unwrap().call_configurations(store, &root)
            })?;
            if items.len() > 1000 {
                return Err(CallError::Guest(GuestError::Invalid("too many run configurations".into())));
            }
            items
                .into_iter()
                .map(|c| crate::PluginRunConfiguration {
                    id: c.id,
                    name: c.name,
                    program: c.program,
                    args: c.args,
                    cwd: c.cwd,
                    test: c.test,
                    framework: c.framework,
                    ..Default::default()
                })
                .collect()
        } else {
            return Err(CallError::missing_export("run-configurations"));
        };
        Ok(items)
    }
    /// Selects tests under the same budget as the test parser.
    pub fn select_tests(
        &mut self,
        config: String,
        tests: Vec<Vec<String>>,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<Vec<String>>, CallError> {
        if self.exports.test_results.is_none() {
            return Err(CallError::missing_export("test-results"));
        }
        self.call("test-results.select", invocation, timeout, |e, store| {
            e.test_results.as_ref().unwrap().call_select_tests(store, &config, &tests)
        })
    }

    /// One editor-budget batch of a plugin test parser.
    pub fn parse_test_results(
        &mut self,
        config: String,
        chunk: String,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Vec<crate::PluginTestEvent>, CallError> {
        if self.exports.test_results.is_none() {
            return Err(CallError::missing_export("test-results"));
        }
        let items = self.call("test-results.parse", invocation, timeout, |e, store| {
            e.test_results.as_ref().unwrap().call_parse(store, &config, &chunk)
        })?;
        if items.len() > 10000 {
            return Err(CallError::Guest(GuestError::Invalid("too many test events".into())));
        }
        Ok(items.into_iter().map(test_event_from_wit).collect())
    }

    /// The component exports `syntax-provider`.
    pub fn has_syntax(&self) -> bool {
        self.exports.syntax.is_some()
    }

    pub fn syntax_highlights(
        &mut self,
        language: &str,
        text: &str,
        timeout: Duration,
    ) -> Result<Vec<SyntaxToken>, CallError> {
        let tokens =
            self.syntax_call("syntax.highlights", timeout, |s, store| s.call_highlights(store, language, text))?;
        Ok(tokens
            .into_iter()
            .take(MAX_SYNTAX_ITEMS)
            .map(|t| SyntaxToken { start: t.start, end: t.end, kind: clip(t.kind, 32) })
            .collect())
    }

    pub fn syntax_outline(
        &mut self,
        language: &str,
        text: &str,
        timeout: Duration,
    ) -> Result<Vec<SyntaxSymbol>, CallError> {
        let symbols = self.syntax_call("syntax.outline", timeout, |s, store| s.call_outline(store, language, text))?;
        Ok(symbols
            .into_iter()
            .take(MAX_SYNTAX_ITEMS)
            .map(|s| SyntaxSymbol {
                name: clip(s.name, MAX_TITLE),
                detail: s.detail.map(|d| clip(d, MAX_TITLE)),
                kind: clip(s.kind, 32),
                start: s.start,
                end: s.end,
                name_start: s.name_start,
                name_end: s.name_end,
                parent: s.parent,
            })
            .collect())
    }

    pub fn syntax_folding(
        &mut self,
        language: &str,
        text: &str,
        timeout: Duration,
    ) -> Result<Vec<SyntaxFold>, CallError> {
        let folds = self.syntax_call("syntax.folding", timeout, |s, store| s.call_folding(store, language, text))?;
        Ok(folds
            .into_iter()
            .take(MAX_SYNTAX_ITEMS)
            .map(|f| SyntaxFold { start_line: f.start_line, end_line: f.end_line, kind: clip(f.kind, 32) })
            .collect())
    }

    fn syntax_call<R>(
        &mut self,
        call: &'static str,
        timeout: Duration,
        f: impl FnOnce(&wit_syntax::Guest, &mut Store<StoreData>) -> wasmtime::Result<R>,
    ) -> Result<R, CallError> {
        if self.exports.syntax.is_none() {
            return Err(CallError::missing_export("syntax-provider"));
        }
        self.call(call, Invocation::default(), timeout, |exports, store| {
            f(exports.syntax.as_ref().expect("checked"), store)
        })
    }

    pub fn index_document(
        &mut self,
        path: &str,
        text: &str,
        symbols: &[crate::indexing::IndexSymbol],
        invocation: Invocation,
    ) -> Result<crate::indexing::Edges, CallError> {
        if self.exports.indexer.is_none() {
            return Err(CallError::missing_export("document-indexer"));
        }
        let doc = wit_index::Document {
            path: path.into(),
            text: text.into(),
            symbols: symbols
                .iter()
                .map(|s| wit_index::Symbol {
                    name: s.name.clone(),
                    kind: s.kind.clone(),
                    container: s.container.clone(),
                    range: range_to_wit(s.range),
                })
                .collect(),
        };
        let edges = self.call("index-document", invocation, self.limits.timeout, |e, store| {
            e.indexer.as_ref().expect("checked").call_index(store, &doc)
        })?;
        fn anchor(a: wit_index::Anchor) -> crate::indexing::Anchor {
            crate::indexing::Anchor { key: a.key, range: range_from_wit(a.range) }
        }
        Ok(crate::indexing::Edges {
            definitions: edges.definitions.into_iter().map(anchor).collect(),
            references: edges.references.into_iter().map(anchor).collect(),
            aliases: edges
                .aliases
                .into_iter()
                .map(|a| crate::indexing::Alias { prefix: a.prefix, target: a.target })
                .collect(),
            markers: edges.markers.into_iter().map(anchor).collect(),
        })
    }

    fn invocation_for_path(&self, path: &Path) -> Invocation {
        Invocation { workspace_root: self.store.data().host.project_of(path), ..Invocation::default() }
    }

    fn provider_call<R>(
        &mut self,
        call: &'static str,
        path: &Path,
        timeout: Duration,
        f: impl FnOnce(&wit_prov::Guest, &mut Store<StoreData>) -> wasmtime::Result<R>,
    ) -> Result<R, CallError> {
        if self.exports.providers.is_none() {
            return Err(CallError::missing_export("providers"));
        }
        let invocation = self.invocation_for_path(path);
        self.call(call, invocation, timeout, |e, store| f(e.providers.as_ref().expect("checked"), store))
    }

    pub fn provide_completion(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        trigger: Option<&str>,
        timeout: Duration,
    ) -> Result<Vec<CompletionItem>, CallError> {
        Ok(self.provide_completion_list(doc, at, trigger, timeout)?.0)
    }

    /// Completion items and whether the plugin marked them incomplete: from the
    /// `completion-list-provider` export (API 1.16) when the plugin has it, else
    /// from `providers.completion`, which is never incomplete.
    pub fn provide_completion_list(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        trigger: Option<&str>,
        timeout: Duration,
    ) -> Result<(Vec<CompletionItem>, bool), CallError> {
        macro_rules! item {
            ($i:expr) => {{
                let i = $i;
                CompletionItem {
                    label: clip(i.label, MAX_TITLE),
                    detail: i.detail.map(|d| clip(d, MAX_TITLE)),
                    kind: i.kind.map(|k| clip(k, 32)),
                    insert_text: i.insert_text,
                    snippet: i.snippet,
                    replace: i.replace.map(range_from_wit),
                    sort_text: i.sort_text.map(|t| clip(t, 64)),
                    filter_text: i.filter_text.map(|t| clip(t, MAX_TITLE)),
                    documentation: i.documentation.map(|d| clip(d, 16 << 10)),
                    additional_edits: i.additional_edits.into_iter().map(edit_from_wit).collect(),
                }
            }};
        }
        if self.exports.completion_list.is_some() {
            let d = wit_cl::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
                text: doc.text.clone(),
            };
            let invocation = self.invocation_for_path(&doc.path);
            let list = self.call("completion", invocation, timeout, |exports, store| {
                exports.completion_list.as_ref().expect("checked").call_completion(store, &d, pos_to_wit(at), trigger)
            })?;
            let items = list
                .items
                .into_iter()
                .take(MAX_PROVIDER_ITEMS)
                .filter(|i| completion_fits(&i.insert_text, &i.additional_edits))
                .map(|i| item!(i))
                .collect();
            return Ok((items, list.incomplete));
        }
        let d = doc_to_wit(doc);
        let items = self.provider_call("completion", &doc.path, timeout, |p, s| {
            p.call_completion(s, &d, pos_to_wit(at), trigger)
        })?;
        let items = items
            .into_iter()
            .take(MAX_PROVIDER_ITEMS)
            .filter(|i| completion_fits(&i.insert_text, &i.additional_edits))
            .map(|i| item!(i))
            .collect();
        Ok((items, false))
    }

    /// Completion items carrying opaque `resolve` tokens (`completion-resolve-provider`, API 1.21),
    /// falling back to `provide_completion_list` with `data: None`.
    pub fn provide_completion_resolve_list(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        trigger: Option<&str>,
        timeout: Duration,
    ) -> Result<PluginResolvableCompletionList, CallError> {
        if self.exports.completion_resolve.is_some() {
            let d = wit_cr::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
                text: doc.text.clone(),
            };
            let invocation = self.invocation_for_path(&doc.path);
            let list = self.call("completion", invocation, timeout, |exports, store| {
                exports.completion_resolve.as_ref().expect("checked").call_completion(
                    store,
                    &d,
                    pos_to_wit(at),
                    trigger,
                )
            })?;
            let items = list
                .items
                .into_iter()
                .take(MAX_PROVIDER_ITEMS)
                .filter(|r| completion_fits(&r.item.insert_text, &r.item.additional_edits))
                .map(|r| PluginCompletionItemRef {
                    item: CompletionItem {
                        label: clip(r.item.label, MAX_TITLE),
                        detail: r.item.detail.map(|d| clip(d, MAX_TITLE)),
                        kind: r.item.kind.map(|k| clip(k, 32)),
                        insert_text: r.item.insert_text,
                        snippet: r.item.snippet,
                        replace: r.item.replace.map(range_from_wit),
                        sort_text: r.item.sort_text.map(|t| clip(t, 64)),
                        filter_text: r.item.filter_text.map(|t| clip(t, MAX_TITLE)),
                        documentation: r.item.documentation.map(|d| clip(d, 16 << 10)),
                        additional_edits: r.item.additional_edits.into_iter().map(edit_from_wit).collect(),
                    },
                    data: r.data.map(|d| clip(d, 64 << 10)),
                })
                .collect();
            return Ok(PluginResolvableCompletionList { items, incomplete: list.incomplete });
        }
        let (items, incomplete) = self.provide_completion_list(doc, at, trigger, timeout)?;
        Ok(PluginResolvableCompletionList {
            items: items.into_iter().map(|item| PluginCompletionItemRef { item, data: None }).collect(),
            incomplete,
        })
    }

    /// Resolves details/edits of a completion item previously listed with `data` (API 1.21).
    /// More edits than the limit are all left out, so the item keeps the ones it was listed with.
    pub fn resolve_completion_item(
        &mut self,
        doc: &ProviderDocument,
        item_ref: &PluginCompletionItemRef,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<CompletionItem, CallError> {
        if self.exports.completion_resolve.is_none() {
            return Err(CallError::missing_export("completion-resolve-provider"));
        }
        let d = wit_cr::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let req = wit_cr::CompletionItemRef {
            item: wit_cr::CompletionItem {
                label: item_ref.item.label.clone(),
                detail: item_ref.item.detail.clone(),
                kind: item_ref.item.kind.clone(),
                insert_text: item_ref.item.insert_text.clone(),
                snippet: item_ref.item.snippet,
                replace: item_ref.item.replace.map(range_to_wit),
                sort_text: item_ref.item.sort_text.clone(),
                filter_text: item_ref.item.filter_text.clone(),
                documentation: item_ref.item.documentation.clone(),
                additional_edits: item_ref
                    .item
                    .additional_edits
                    .iter()
                    .map(|e| wit_types::TextEdit { range: range_to_wit(e.range), text: e.new_text.clone() })
                    .collect(),
            },
            data: item_ref.data.clone(),
        };
        let resolved = self.call("completion.resolve", invocation, timeout, |exports, store| {
            exports.completion_resolve.as_ref().expect("checked").call_resolve(store, &d, &req)
        })?;
        resolved
            .map(|i| CompletionItem {
                label: clip(i.label, MAX_TITLE),
                detail: i.detail.map(|d| clip(d, MAX_TITLE)),
                kind: i.kind.map(|k| clip(k, 32)),
                insert_text: clip(i.insert_text, MAX_INSERT_TEXT),
                snippet: i.snippet,
                replace: i.replace.map(range_from_wit),
                sort_text: i.sort_text.map(|t| clip(t, 64)),
                filter_text: i.filter_text.map(|t| clip(t, MAX_TITLE)),
                documentation: i.documentation.map(|d| clip(d, 16 << 10)),
                additional_edits: if i.additional_edits.len() <= MAX_ADDITIONAL_EDITS {
                    i.additional_edits.into_iter().map(edit_from_wit).collect()
                } else {
                    Vec::new()
                },
            })
            .map_err(|e| CallError::Guest(e.into()))
    }

    /// Ghost text variants, best first: `inline-suggestions-provider` (API 1.26) when
    /// exported, else `providers.inline-completion`'s one suggestion.
    pub fn provide_inline_completion(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<InlineSuggestion>, CallError> {
        let found: Vec<_> = if self.exports.inline_suggestions.is_some() {
            let d = wit_is::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
                text: doc.text.clone(),
            };
            let invocation = self.invocation_for_path(&doc.path);
            let list = self.call("inline-completion", invocation, timeout, |exports, store| {
                exports.inline_suggestions.as_ref().expect("checked").call_inline_completions(store, &d, pos_to_wit(at))
            })?;
            list.into_iter().map(|s| (s.insert_text, s.replace)).collect()
        } else {
            let d = doc_to_wit(doc);
            let s = self.provider_call("inline-completion", &doc.path, timeout, |p, s| {
                p.call_inline_completion(s, &d, pos_to_wit(at))
            })?;
            s.into_iter().map(|s| (s.insert_text, s.replace)).collect()
        };
        Ok(found
            .into_iter()
            .take(MAX_INLINE_SUGGESTIONS)
            .filter(|(text, _)| completion_fits(text, &[]))
            .map(|(insert_text, replace)| InlineSuggestion { insert_text, replace: replace.map(range_from_wit) })
            .collect())
    }

    pub fn provide_code_actions(
        &mut self,
        doc: &ProviderDocument,
        selection: ide_core::Range,
        timeout: Duration,
    ) -> Result<Vec<CodeAction>, CallError> {
        let mut out = Vec::new();
        if self.exports.providers.is_some() {
            let d = doc_to_wit(doc);
            let actions = self.provider_call("code-actions", &doc.path, timeout, |p, s| {
                p.call_code_actions(s, &d, range_to_wit(selection))
            })?;
            out.extend(actions.into_iter().take(MAX_PROVIDER_ITEMS).map(code_action_from_wit));
        }
        if self.exports.file_actions.is_some() {
            let d = file_action_doc(doc);
            let invocation = self.invocation_for_path(&doc.path);
            let actions = self.call("code-actions", invocation, timeout, |e, store| {
                e.file_actions.as_ref().expect("checked").call_code_actions(store, &d, range_to_wit(selection))
            })?;
            out.extend(actions.into_iter().take(MAX_PROVIDER_ITEMS).map(file_action_from_wit));
        }
        if out.is_empty() && self.exports.providers.is_none() {
            return Err(CallError::missing_export("providers"));
        }
        Ok(out)
    }

    /// The edits of an action `provide_code_actions` returned with `data`.
    pub fn resolve_code_action(
        &mut self,
        doc: &ProviderDocument,
        action: &CodeAction,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<CodeAction, CallError> {
        let prompt_client = invocation.client.clone();
        let call_invocation = Invocation {
            workspace_root: invocation.workspace_root.or_else(|| self.store.data().host.project_of(&doc.path)),
            ..Invocation::default()
        };
        if action.file_action {
            if self.exports.file_actions.is_none() {
                return Err(CallError::missing_export("file-actions"));
            }
            let d = file_action_doc(doc);
            let a = file_action_to_wit(action);
            let resolved = self.call("code-actions.resolve", call_invocation, timeout, |e, store| {
                store.data_mut().action_prompt_client = prompt_client;
                e.file_actions.as_ref().expect("checked").call_resolve(store, &d, &a)
            })?;
            return resolved.map(file_action_from_wit).map_err(|e| CallError::Guest(e.into()));
        }
        let d = doc_to_wit(doc);
        let a = code_action_to_wit(action);
        if self.exports.providers.is_none() {
            return Err(CallError::missing_export("providers"));
        }
        let resolved = self.call("code-actions.resolve", call_invocation, timeout, |e, store| {
            store.data_mut().action_prompt_client = prompt_client;
            e.providers.as_ref().expect("checked").call_resolve_code_action(store, &d, &a)
        })?;
        resolved.map(code_action_from_wit).map_err(|e| CallError::Guest(e.into()))
    }

    pub fn provide_definition(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<Location>, CallError> {
        Ok(self.provide_definition_with_origin(doc, at, timeout)?.0)
    }

    /// Definition targets and the optional source range. Uses
    /// `definition-origin-provider` when the plugin exports it, else
    /// `providers.definition` with no origin.
    pub fn provide_definition_with_origin(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<(Vec<Location>, Option<ide_core::Range>), CallError> {
        if self.exports.definition_origin.is_some() {
            let d = wit_dor::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
                text: doc.text.clone(),
            };
            let invocation = self.invocation_for_path(&doc.path);
            let found = self.call("definition", invocation, timeout, |exports, store| {
                exports.definition_origin.as_ref().expect("checked").call_definition(store, &d, pos_to_wit(at))
            })?;
            let locations = found.targets.into_iter().take(MAX_PROVIDER_ITEMS).map(location_from_wit).collect();
            return Ok((locations, found.origin.map(range_from_wit)));
        }
        let d = doc_to_wit(doc);
        let locations =
            self.provider_call("definition", &doc.path, timeout, |p, s| p.call_definition(s, &d, pos_to_wit(at)))?;
        Ok((locations.into_iter().take(MAX_PROVIDER_ITEMS).map(location_from_wit).collect(), None))
    }

    pub fn provide_line_markers(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<LineMarker>, CallError> {
        let d = doc_to_wit(doc);
        let markers = self.provider_call("line-markers", &doc.path, timeout, |p, s| p.call_line_markers(s, &d))?;
        Ok(markers
            .into_iter()
            .take(MAX_PROVIDER_ITEMS)
            .map(|m| LineMarker {
                line: m.line,
                icon: m.icon.map(|i| clip(i, 256)),
                tooltip: clip(m.tooltip, 1024),
                target: m.target.map(location_from_wit),
            })
            .collect())
    }

    pub fn provide_semantic_tokens(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<SemanticToken>, CallError> {
        if self.exports.semantic.is_none() {
            return Err(CallError::missing_export("semantic-tokens-provider"));
        }
        let d = wit_sem::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let invocation = self.invocation_for_path(&doc.path);
        let tokens = self.call("semantic-tokens", invocation, timeout, |e, store| {
            e.semantic.as_ref().expect("checked").call_semantic_tokens(store, &d)
        })?;
        Ok(tokens
            .into_iter()
            .take(MAX_SEMANTIC_TOKENS)
            .map(|t| SemanticToken {
                range: range_from_wit(t.range),
                kind: clip(t.kind, 32),
                modifiers: t.modifiers.into_iter().take(MAX_TOKEN_MODIFIERS).map(|m| clip(m, 32)).collect(),
            })
            .collect())
    }

    /// The separately exported policy may refuse a rename or validate its proposed name.
    pub fn check_rename_policy(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        new_name: Option<&str>,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<crate::RenamePolicyDecision, CallError> {
        if self.exports.rename_policy.is_none() {
            return Err(CallError::missing_export("rename-policy-provider"));
        }
        let d = wit_rename_policy::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let decision = self.call("rename.policy", invocation, timeout, |e, store| {
            e.rename_policy.as_ref().expect("checked").call_check(store, &d, pos_to_wit(at), new_name)
        })?;
        Ok(match decision {
            wit_rename_policy::Decision::NotApplicable => crate::RenamePolicyDecision::NotApplicable,
            wit_rename_policy::Decision::Allowed => crate::RenamePolicyDecision::Allowed,
            wit_rename_policy::Decision::Rejected(reason) => {
                crate::RenamePolicyDecision::Rejected(clip(reason, MAX_TITLE))
            }
        })
    }

    /// Checks whether `at` can be renamed by this plugin (`rename-provider`, API 1.21).
    pub fn provide_prepare_rename(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<PrepareRenameResult>, CallError> {
        if self.exports.rename.is_none() {
            return Err(CallError::missing_export("rename-provider"));
        }
        let d = wit_rename::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let res = self.call("rename.prepare", invocation, timeout, |exports, store| {
            exports.rename.as_ref().expect("checked").call_prepare_rename(store, &d, pos_to_wit(at))
        })?;
        Ok(res.map(|r| PrepareRenameResult {
            range: range_from_wit(r.range),
            placeholder: r.placeholder.map(|p| clip(p, MAX_TITLE)),
        }))
    }

    /// Computes workspace rename edits for the symbol at `at` (`rename-provider`, API 1.21).
    pub fn provide_rename(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        new_name: &str,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Vec<(PathBuf, Vec<ide_core::TextEdit>)>, CallError> {
        if self.exports.rename.is_none() {
            return Err(CallError::missing_export("rename-provider"));
        }
        let d = wit_rename::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let res = self.call("rename", invocation, timeout, |exports, store| {
            exports.rename.as_ref().expect("checked").call_rename(store, &d, pos_to_wit(at), new_name)
        })?;
        res.map(|files| {
            files
                .into_iter()
                .take(MAX_PROVIDER_ITEMS)
                .map(|f| (PathBuf::from(f.path), f.edits.into_iter().map(edit_from_wit).collect()))
                .collect()
        })
        .map_err(|e| CallError::Guest(e.into()))
    }

    pub fn provide_diagnostics(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<ide_core::Diagnostic>, CallError> {
        use crate::wit_host::diagnostics_bindings::exports::openidea::plugin::diagnostics_provider as w;
        if self.exports.diagnostics.is_none() {
            return Err(CallError::missing_export("diagnostics-provider"));
        }
        let d = w::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let invocation = self.invocation_for_path(&doc.path);
        let items = self.call("diagnostics", invocation, timeout, |e, store| {
            e.diagnostics.as_ref().expect("checked").call_diagnostics(store, &d)
        })?;
        Ok(crate::wit_host::diagnostics_from_wit(items, &self.store.data().plugin_id))
    }

    /// Slow-path augmentation of native documentation; never called on edit paths.
    pub fn provide_hover_append(
        &mut self,
        language: &str,
        kind: &str,
        value: &str,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<String>, CallError> {
        if !self.store.data().granted.iter().any(|grant| grant.covers(&Capability::CodeSemantics)) {
            return Ok(None);
        }
        if self.exports.hover_append.is_none() {
            return Err(CallError::missing_export("hover-append-provider"));
        }
        let d = wit_ha::Documentation { language: language.into(), kind: kind.into(), value: value.into() };
        self.call("hover-append", invocation, timeout, |e, store| {
            e.hover_append.as_ref().expect("checked").call_append(store, &d)
        })
        .map(|result| result.filter(|value| !value.trim().is_empty() && value.len() <= (16 << 10)))
    }

    /// A plain-text title and tooltip for a file's editor tab.
    pub fn provide_editor_tab_title(
        &mut self,
        project: &Path,
        path: &Path,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<crate::EditorTabPresentation>, CallError> {
        if !self.store.data().granted.iter().any(|grant| grant.covers(&Capability::ProjectRead)) {
            return Ok(None);
        }
        if self.exports.editor_tab_title.is_none() {
            return Err(CallError::missing_export("editor-tab-title-provider"));
        }
        let (project, path) = (to_ipc(project), to_ipc(path));
        self.call("editor-tab-title", invocation, timeout, |e, store| {
            e.editor_tab_title.as_ref().expect("checked").call_present(store, &project, &path)
        })
        .map(|answer| {
            answer.and_then(|p| {
                let title =
                    p.title.filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control) && s.len() <= 1024);
                let tooltip = p.tooltip.filter(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.contains('\0'));
                (title.is_some() || tooltip.is_some()).then_some(crate::EditorTabPresentation { title, tooltip })
            })
        })
    }

    /// Alternate HTML for one rendered doc comment, from memory (API 1.25).
    pub fn provide_rendered_doc(
        &mut self,
        doc: &crate::RenderedDoc,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<String>, CallError> {
        if !self.store.data().granted.iter().any(|grant| grant.covers(&Capability::EditorRead)) {
            return Ok(None);
        }
        if self.exports.rendered_doc.is_none() {
            return Err(CallError::missing_export("rendered-doc-provider"));
        }
        let d = wit_rd::RenderedDoc {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            style: doc.style.clone(),
            start: doc.start,
            end: doc.end,
            text: doc.text.clone(),
            html: doc.html.clone(),
        };
        self.call("rendered-doc", invocation, timeout, |e, store| {
            e.rendered_doc.as_ref().expect("checked").call_render(store, &d)
        })
        .map(|result| result.filter(|html| !html.trim().is_empty() && html.len() <= MAX_RENDERED_DOC_HTML))
    }

    /// What the plugin adds to the hover at `at`. Uses `hover-image-provider`
    /// when the plugin exports it, else `hover-provider`.
    pub fn provide_hover(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Option<PluginHover>, CallError> {
        if self.exports.hover_image.is_some() {
            let d = wit_hi::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
                text: doc.text.clone(),
            };
            let invocation = self.invocation_for_path(&doc.path);
            let hover = self.call("hover", invocation, timeout, |e, store| {
                e.hover_image.as_ref().expect("checked").call_hover(store, &d, pos_to_wit(at))
            })?;
            return Ok(hover.and_then(|h| plugin_hover(h.markdown, h.range, h.image)));
        }
        if self.exports.hover.is_none() {
            return Err(CallError::missing_export("hover-provider"));
        }
        let d = wit_hover::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let invocation = self.invocation_for_path(&doc.path);
        let hover = self.call("hover", invocation, timeout, |e, store| {
            e.hover.as_ref().expect("checked").call_hover(store, &d, pos_to_wit(at))
        })?;
        Ok(hover.and_then(|h| plugin_hover(h.markdown, h.range, None)))
    }

    pub fn provide_inlay_hints(
        &mut self,
        doc: &ProviderDocument,
        range: ide_core::Range,
        timeout: Duration,
    ) -> Result<Vec<PluginInlayHint>, CallError> {
        if self.exports.inlay.is_none() {
            return Err(CallError::missing_export("inlay-hints-provider"));
        }
        let d = wit_inlay::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let r = wit_types::Range { start: pos_to_wit(range.start), end: pos_to_wit(range.end) };
        let invocation = self.invocation_for_path(&doc.path);
        let hints = self.call("inlay-hints", invocation, timeout, |e, store| {
            e.inlay.as_ref().expect("checked").call_inlay_hints(store, &d, r)
        })?;
        Ok(hints
            .into_iter()
            .filter(|h| !h.label.trim().is_empty())
            .take(MAX_PROVIDER_ITEMS)
            .map(|h| PluginInlayHint {
                position: ide_core::Pos::new(h.position.line, h.position.character),
                label: clip(h.label, 256),
                kind: clip(h.kind, 32),
                tooltip: h.tooltip.map(|t| clip(t, 1024)),
                padding_left: h.padding_left,
                padding_right: h.padding_right,
            })
            .collect())
    }

    pub fn provide_syntax_decorations(
        &mut self,
        doc: &ProviderDocument,
        ranges: &[ide_core::Range],
        nodes: &[crate::SyntaxNodeSnapshot],
        timeout: Duration,
    ) -> Result<Vec<crate::PluginSyntaxMark>, CallError> {
        if self.exports.syntax_decorations.is_none() {
            return Err(CallError::missing_export("syntax-decorations-provider"));
        }
        let request = wit_syn::DecorationRequest {
            document: wit_syn::Document {
                path: to_ipc(&doc.path),
                language: doc.language.clone(),
                version: doc.version,
            },
            ranges: ranges.iter().copied().map(range_to_wit).collect(),
            nodes: nodes
                .iter()
                .map(|n| wit_syn::SyntaxNode { name: n.name.clone(), range: range_to_wit(n.range), parent: n.parent })
                .collect(),
        };
        let invocation = self.invocation_for_path(&doc.path);
        let marks = self.call("syntax-decorations", invocation, timeout, |e, store| {
            e.syntax_decorations.as_ref().expect("checked").call_syntax_decorations(store, &request)
        })?;
        Ok(marks
            .into_iter()
            .filter_map(|m| {
                let foreground = match &m.foreground {
                    Some(f) => Some(crate::syntax_foreground(&f.dark, &f.light)?),
                    None if crate::syntax_token_allowed(&m.token) => None,
                    None => return None,
                };
                Some(crate::PluginSyntaxMark { range: range_from_wit(m.range), token: m.token, foreground })
            })
            .take(MAX_PROVIDER_ITEMS)
            .collect())
    }

    /// Project pane providers reuse native model ids and have no interactive host context.
    pub fn modify_project_view_children(
        &mut self,
        view: &str,
        parent: &crate::ProjectViewNativeNode,
        children: &[crate::ProjectViewNativeNode],
        settings: &str,
        invocation: Invocation,
        timeout: Duration,
    ) -> Result<Option<Vec<crate::ProjectViewProjectionNode>>, CallError> {
        if !self.store.data().granted.iter().any(|grant| grant.covers(&Capability::ProjectRead)) {
            return Ok(None);
        }
        if self.exports.project_view.is_none() {
            return Err(CallError::missing_export("project-view-provider"));
        }
        let parent = project_view_node_to_wit(parent);
        let children: Vec<_> = children.iter().map(project_view_node_to_wit).collect();
        let result = self.call("project-view", invocation, timeout, |exports, store| {
            let ctx = store.data_mut().new_invocation()?;
            let provider = exports.project_view.as_ref().expect("checked");
            let nodes = provider.call_modify_children(
                &mut *store,
                view,
                &parent,
                &children,
                settings,
                Resource::new_borrow(ctx.rep()),
            );
            let inline = match &exports.project_view_inline {
                Some(provider) if nodes.is_ok() => provider.call_inline_folders(
                    &mut *store,
                    view,
                    &parent,
                    &children,
                    settings,
                    Resource::new_borrow(ctx.rep()),
                ),
                _ => Ok(Vec::new()),
            };
            store.data_mut().drop_invocation(ctx);
            Ok((nodes?, inline?))
        })?;
        let (nodes, inline) = result;
        let nodes = nodes.filter(|nodes| nodes.len() <= MAX_PROVIDER_ITEMS);
        let inline = Some(inline).filter(|paths| !paths.is_empty() && paths.len() <= MAX_PROVIDER_ITEMS);
        if nodes.is_none() && inline.is_none() {
            return Ok(None);
        }
        let inline = inline.into_iter().flatten().map(|path| crate::ProjectViewProjectionNode::InlineFolder { path });
        Ok(Some(nodes.into_iter().flatten().map(project_view_node_from_wit).chain(inline).collect()))
    }

    pub fn activate(&mut self) -> Result<(), CallError> {
        let data = self.store.data();
        let ctx = wit_types::Context {
            plugin_id: data.plugin_id.clone(),
            plugin_version: self.version.clone(),
            api_version: API_VERSION.into(),
            capabilities: data.granted.iter().map(|c| c.to_string()).collect(),
        };
        self.call("activate", Invocation::default(), self.limits.timeout, |e, store| {
            e.plugin.openidea_plugin_lifecycle().call_activate(store, &ctx)
        })
        .and_then(|r| r.map_err(|e| CallError::Guest(e.into())))
    }

    pub fn run_command(
        &mut self,
        id: &str,
        arg: Option<&str>,
        invocation: Invocation,
    ) -> Result<Option<String>, CallError> {
        let result = self.call("command", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            store.data_mut().interactive = true;
            store.data_mut().user_invoked = true;
            let r = e.plugin.openidea_plugin_commands().call_run(
                &mut *store,
                id,
                wasmtime::component::Resource::new_borrow(ctx.rep()),
                arg,
            );
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        result.map_err(|e| CallError::Guest(e.into()))
    }

    /// Content of a view or custom editor (`invocation.editor`: its document).
    pub fn render_view(
        &mut self,
        view: &str,
        viewport: Option<Viewport>,
        invocation: Invocation,
    ) -> Result<View, CallError> {
        if self.exports.views.is_none() {
            return Err(CallError::missing_export("view-provider"));
        }
        let viewport = viewport.map(|v| wit_vt::Viewport { first_row: v.first_row, rows: v.rows.min(MAX_TABLE_ROWS) });
        let result = self.call("render-view", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            let views = e.views.as_ref().expect("checked");
            let r =
                views.call_render(&mut *store, view, viewport, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        match result {
            Ok(v) => Ok(view_from_wit(v)),
            Err(e) => Err(CallError::Guest(e.into())),
        }
    }

    /// An on-demand category query, always non-interactive and bounded.
    pub fn search(
        &mut self,
        category: &str,
        query: &str,
        limit: u32,
        invocation: Invocation,
    ) -> Result<crate::search::SearchPage, CallError> {
        if self.exports.search.is_none() {
            return Err(CallError::missing_export("search-provider"));
        }
        let result = self.call("search", invocation, Duration::from_secs(2), |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            let r = e.search.as_ref().expect("checked").call_search(
                &mut *store,
                category,
                query,
                limit,
                wasmtime::component::Resource::new_borrow(ctx.rep()),
            );
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        let page = result.map_err(|e| CallError::Guest(e.into()))?;
        if page.items.len() > limit as usize {
            return Err(CallError::Guest(GuestError::Invalid("too many search results".into())));
        }
        Ok(crate::search::SearchPage {
            has_more: page.has_more,
            items: page
                .items
                .into_iter()
                .map(|i| crate::search::SearchItem {
                    id: i.id,
                    title: i.title,
                    description: i.description,
                    target: match i.target {
                        wit_search::SearchTarget::Location(l) => {
                            crate::search::SearchTarget::Location(location_from_wit(l))
                        }
                        wit_search::SearchTarget::Command(c) => {
                            crate::search::SearchTarget::Command { id: c.id, arg: c.arg }
                        }
                    },
                })
                .collect(),
        })
    }

    /// Project routes, with an explicit project invocation and background budget.
    pub fn endpoints(&mut self, invocation: Invocation, timeout: Duration) -> Result<Vec<crate::Endpoint>, CallError> {
        if self.exports.endpoints.is_none() {
            return Err(CallError::missing_export("endpoints-provider"));
        }
        let result = self.call("endpoints", invocation, timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            let r = e
                .endpoints
                .as_ref()
                .expect("checked")
                .call_endpoints(&mut *store, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        let entries = result.map_err(|e| CallError::Guest(e.into()))?;
        if entries.len() > MAX_PROVIDER_ITEMS {
            return Err(CallError::Guest(GuestError::Invalid("too many endpoints".into())));
        }
        Ok(entries
            .into_iter()
            .map(|e| crate::Endpoint {
                method: e.method,
                path: e.path,
                framework: e.framework,
                handler: e.handler,
                location: location_from_wit(e.location),
            })
            .collect())
    }

    /// The Services pane of node `key` of the plugin's services view `view`.
    pub fn service_detail(
        &mut self,
        view: &str,
        key: &str,
        invocation: Invocation,
    ) -> Result<Vec<ServiceTab>, CallError> {
        if self.exports.details.is_none() {
            return Err(CallError::missing_export("detail-provider"));
        }
        let result = self.call("service-detail", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            let details = e.details.as_ref().expect("checked");
            let r = details.call_detail(&mut *store, view, key, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        match result {
            Ok(tabs) => Ok(tabs.into_iter().take(MAX_SERVICE_TABS).map(service_tab_from_wit).collect()),
            Err(e) => Err(CallError::Guest(e.into())),
        }
    }

    /// Runs the plugin's before-commit check `check` on `draft`.
    pub fn commit_check(
        &mut self,
        check: &str,
        draft: CommitDraft,
        invocation: Invocation,
    ) -> Result<Vec<CommitProblem>, CallError> {
        if self.exports.commit_checks.is_none() {
            return Err(CallError::missing_export("commit-checker"));
        }
        let draft = crate::wit_host::commit_draft_to_wit(draft);
        let result = self.call("commit-check", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            let checks = e.commit_checks.as_ref().expect("checked");
            let r = checks.call_check(&mut *store, check, &draft, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        match result {
            Ok(problems) => Ok(problems.into_iter().take(MAX_COMMIT_PROBLEMS).map(commit_problem_from_wit).collect()),
            Err(e) => Err(CallError::Guest(e.into())),
        }
    }

    /// A user action in a view or custom editor.
    pub fn view_event(&mut self, view: &str, event: ViewEvent, invocation: Invocation) -> Result<(), CallError> {
        if self.exports.views.is_none() {
            return Err(CallError::missing_export("view-provider"));
        }
        let user_invoked = !matches!(&event, ViewEvent::Message { .. });
        let event = event_to_wit_view(event);
        let result = self.call("view-event", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            store.data_mut().interactive = true;
            store.data_mut().user_invoked = user_invoked;
            let views = e.views.as_ref().expect("checked");
            let r = views.call_handle(&mut *store, view, &event, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            r
        })?;
        result.map_err(|e| CallError::Guest(e.into()))
    }

    /// Delivers a batch of events (from the window in `invocation`).
    pub fn handle_events(&mut self, events: Vec<WorkbenchEvent>, invocation: Invocation) -> Result<(), CallError> {
        let events: Vec<wit_events::Event> = events
            .into_iter()
            .filter(|e| !matches!(e, WorkbenchEvent::EditorContextChanged(None)))
            .take(MAX_BATCH)
            .map(event_to_wit)
            .collect();
        self.deliver_events(&events, invocation)
    }

    /// A private notification from the owning window, never a broadcast workbench event.
    pub fn task_cancelled(&mut self, key: &str, invocation: Invocation) -> Result<(), CallError> {
        let event = wit_events::Event::Other(wit_types::Extension {
            kind: "task-cancelled".into(),
            data: serde_json::to_string(key).expect("task id serializes"),
        });
        self.deliver_events(&[event], invocation)
    }

    fn deliver_events(&mut self, events: &[wit_events::Event], invocation: Invocation) -> Result<(), CallError> {
        self.call("events", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            store.data_mut().interactive = true;
            let r = e.plugin.openidea_plugin_event_handler().call_handle(
                &mut *store,
                events,
                wasmtime::component::Resource::new_borrow(ctx.rep()),
            );
            store.data_mut().drop_invocation(ctx);
            r
        })
    }

    /// Best effort; errors are logged.
    pub fn deactivate(&mut self) {
        let data = self.store.data_mut();
        data.cancel.stop_writes();
        data.discard_write_sessions();
        if let Err(e) = self.call("deactivate", Invocation::default(), self.limits.timeout, |e, store| {
            e.plugin.openidea_plugin_lifecycle().call_deactivate(store)
        }) {
            tracing::warn!(plugin = %self.store.data().plugin_id, "deactivate failed: {e}");
        }
    }

    /// Interrupts the running call when cancelled (the instance is then
    /// poisoned, like after a timeout). Reset when the next call starts.
    pub fn cancel_handle(&self) -> Arc<CallCancel> {
        self.store.data().cancel.clone()
    }

    pub(crate) fn with_caller_deadline<R>(&mut self, deadline: CallerDeadline, run: impl FnOnce(&mut Self) -> R) -> R {
        {
            let data = self.store.data_mut();
            data.caller_deadline = deadline;
            data.job_call = None;
            data.job_started = None;
            data.job_host_calls = HostCallTrace::default();
        }
        let result = run(self);
        self.store.data_mut().caller_deadline = CallerDeadline::None;
        result
    }

    pub(crate) fn log_discarded_soft_answer(
        &self,
        hint: Option<&'static str>,
        queued_at: Instant,
        budget: Duration,
        done: Instant,
    ) {
        let data = self.store.data();
        let Some(call) = hint.or(data.job_call) else { return };
        let Some(suppressed) = data.soft_budget_log.allow(call, done) else { return };
        let started = data.job_started.unwrap_or(done);
        let elapsed = done.saturating_duration_since(started);
        let queued = started.saturating_duration_since(queued_at);
        let host_calls = data.job_host_calls;
        tracing::warn!(
            plugin = %data.plugin_id,
            call,
            budget_ms = budget.as_millis() as u64,
            elapsed_ms = elapsed.as_millis() as u64,
            queued_ms = queued.as_millis() as u64,
            host_calls = host_calls.count,
            host_ms = host_calls.total.as_millis() as u64,
            slowest_host = host_calls.slowest.map_or("none", |(op, _)| op),
            slowest_host_ms = host_calls.slowest.map_or(0, |(_, d)| d.as_millis() as u64),
            suppressed = (suppressed > 0).then_some(suppressed),
            "plugin provider answer discarded after exceeding soft budget"
        );
    }

    pub(crate) fn log_skipped_soft_call(
        &self,
        call: Option<&'static str>,
        queued_at: Instant,
        budget: Duration,
        now: Instant,
    ) {
        let data = self.store.data();
        let call = call.unwrap_or("provider");
        let Some(suppressed) = data.soft_budget_log.allow(call, now) else { return };
        tracing::warn!(
            plugin = %data.plugin_id,
            call,
            budget_ms = budget.as_millis() as u64,
            queued_ms = now.saturating_duration_since(queued_at).as_millis() as u64,
            behind = data.last_call,
            suppressed = (suppressed > 0).then_some(suppressed),
            "plugin provider call skipped after waiting in queue past soft budget"
        );
    }

    fn call<R>(
        &mut self,
        call: &'static str,
        invocation: Invocation,
        timeout: Duration,
        f: impl FnOnce(&Exports, &mut Store<StoreData>) -> wasmtime::Result<R>,
    ) -> Result<R, CallError> {
        arm(&mut self.store, &self.limits, timeout).map_err(|e| CallError::Trap(e.to_string()))?;
        {
            let data = self.store.data_mut();
            data.last_call = call;
            data.job_call.get_or_insert(call);
            data.job_started.get_or_insert(data.call_started);
            data.invocation = invocation;
        }
        let result = f(&self.exports, &mut self.store);
        let fuel_remaining = self.store.get_fuel().unwrap_or(0);
        let data = self.store.data_mut();
        data.invocation = Invocation::default();
        data.interactive = false;
        if result.is_err() || data.cancel.token().is_cancelled() {
            data.discard_write_sessions();
        }
        // A guest can trap or return without answering the last lookup.
        data.picker = None;
        data.lookup_cancel = None;
        data.can_present = false;
        data.in_mcp_call = false;
        data.user_invoked = false;
        data.action_prompt_client = None;
        for id in std::mem::take(&mut data.open_tasks) {
            data.host.task_end(id);
        }
        let stderr = data.drain_stderr();
        if !stderr.log.trim().is_empty() {
            tracing::info!(plugin = %data.plugin_id, "stderr: {}", clip(stderr.log, STDERR_CAPACITY).trim_end());
        }
        let active_fuel = data.active_fuel;
        let timed_out = data.timed_out;
        let elapsed = data.call_started.elapsed();
        let timeout_budget = data.timeout;
        let host_calls = data.host_calls;
        data.job_host_calls.merge(host_calls);
        let plugin_id = data.plugin_id.clone();
        match result {
            Ok(r) => Ok(r),
            Err(e) => {
                if timed_out {
                    let diag = TimeoutDiagnostics {
                        call,
                        timeout: timeout_budget,
                        elapsed,
                        host_calls: host_calls.count,
                        host_total: host_calls.total,
                        slowest_host: host_calls.slowest,
                        last_host: host_calls.last,
                        fuel_consumed: active_fuel.saturating_sub(fuel_remaining),
                        fuel_budget: active_fuel,
                    };
                    tracing::warn!(
                        plugin = %plugin_id,
                        call = diag.call,
                        timeout_ms = diag.timeout.as_millis() as u64,
                        elapsed_ms = diag.elapsed.as_millis() as u64,
                        host_calls = diag.host_calls,
                        host_ms = diag.host_total.as_millis() as u64,
                        slowest_host = diag.slowest_host.map_or("none", |(op, _)| op),
                        slowest_host_ms = diag.slowest_host.map_or(0, |(_, d)| d.as_millis() as u64),
                        last_host = diag.last_host.map_or("none", |(op, _)| op),
                        last_host_ms = diag.last_host.map_or(0, |(_, d)| d.as_millis() as u64),
                        fuel_consumed = diag.fuel_consumed,
                        fuel_budget = diag.fuel_budget,
                        "plugin call timed out"
                    );
                    self.last_timeout = Some(diag);
                }
                let mut msg = describe_trap(&e, &self.limits, active_fuel);
                // Typically the panic message: "panicked at src/lib.rs:1:2:\nboom".
                if !stderr.tail.is_empty() {
                    let tail = stderr.tail.join("\n");
                    msg = format!("{msg}\n{}", clip(tail, 2048));
                }
                Err(CallError::Trap(msg))
            }
        }
    }
}

/// Most items one provider call may return (more are dropped).
const MAX_PROVIDER_ITEMS: usize = 10_000;
const MAX_SEMANTIC_TOKENS: usize = 1 << 16;
const MAX_TOKEN_MODIFIERS: usize = 8;
const MAX_HOVER_BYTES: usize = 64 * 1024;

fn pos_to_wit(p: ide_core::Pos) -> wit_types::Position {
    wit_types::Position { line: p.line, character: p.col }
}

fn range_to_wit(r: ide_core::Range) -> wit_types::Range {
    wit_types::Range { start: pos_to_wit(r.start), end: pos_to_wit(r.end) }
}

fn range_from_wit(r: wit_types::Range) -> ide_core::Range {
    ide_core::Range::new(
        ide_core::Pos::new(r.start.line, r.start.character),
        ide_core::Pos::new(r.end.line, r.end.character),
    )
}

fn location_from_wit(l: wit_types::Location) -> Location {
    Location { path: std::path::PathBuf::from(l.path), range: range_from_wit(l.range) }
}

fn doc_to_wit(d: &ProviderDocument) -> wit_prov::Document {
    wit_prov::Document { path: to_ipc(&d.path), language: d.language.clone(), version: d.version, text: d.text.clone() }
}

fn project_view_node_to_wit(node: &crate::ProjectViewNativeNode) -> wit_pv::NativeNode {
    wit_pv::NativeNode {
        id: node.id.clone(),
        path: node.path.clone(),
        label: node.label.clone(),
        kind: match node.kind {
            crate::ProjectViewNodeKind::File => wit_pv::NodeKind::File,
            crate::ProjectViewNodeKind::Directory => wit_pv::NodeKind::Directory,
        },
    }
}

fn project_view_node_from_wit(node: wit_pv::ProjectionNode) -> crate::ProjectViewProjectionNode {
    use crate::ProjectViewProjectionNode::{ExistingNode, VirtualFolder};
    let wit_pv::ProjectionNode { id, parent, kind } = node;
    match kind {
        wit_pv::ProjectionKind::ExistingNode => ExistingNode { id, parent },
        wit_pv::ProjectionKind::VirtualFolder(folder) => {
            VirtualFolder { id, parent, label: folder.label, icon: folder.icon }
        }
    }
}

/// Resets the budgets for the next call: fuel, deadline, cancellation.
fn arm(store: &mut Store<StoreData>, limits: &Limits, timeout: Duration) -> wasmtime::Result<()> {
    store.set_fuel(limits.fuel)?;
    let data = store.data_mut();
    let now = Instant::now();
    data.call_started = now;
    data.deadline = now + timeout;
    data.timeout = timeout;
    data.timed_out = false;
    data.host_calls = HostCallTrace::default();
    data.last_report = None;
    data.host_io_grace_used = false;
    data.stall_allowance = MAX_HOST_STALL;
    data.seen_suspended_ms = data.suspended_ms.load(Ordering::Relaxed);
    data.active_fuel = limits.fuel;
    data.cancel.reset();
    // The callback above runs every tick and decides.
    store.set_epoch_deadline(1);
    Ok(())
}

fn bind_task_fuel_refill(linker: &mut Linker<StoreData>) -> wasmtime::Result<()> {
    use crate::wit_host::TaskRes;
    use crate::wit_host::bindings::openidea::plugin::tasks::{Host, HostTask};
    use wasmtime::StoreContextMut;
    use wasmtime::component::Resource;

    linker.allow_shadowing(true);
    let tasks_iface = format!("openidea:plugin/tasks@{}", ide_extension::ENGINE_VERSION);
    let mut inst = linker.instance(&tasks_iface)?;
    inst.func_wrap("begin", |mut caller: StoreContextMut<'_, StoreData>, (title, cancellable): (String, bool)| {
        let task = Host::begin(caller.data_mut(), title, cancellable)?;
        let fuel = caller.data().active_fuel;
        caller.set_fuel(fuel)?;
        Ok((task,))
    })?;
    inst.func_wrap(
        "[method]task.report",
        |mut caller: StoreContextMut<'_, StoreData>,
         (this, done, total, message): (Resource<TaskRes>, u32, Option<u32>, Option<String>)| {
            let refill = matches!(caller.data().table.get(&this)?, TaskRes::Call(_));
            HostTask::report(caller.data_mut(), this, done, total, message)?;
            if refill {
                let fuel = caller.data().active_fuel;
                caller.set_fuel(fuel)?;
            }
            Ok(())
        },
    )?;
    inst.func_wrap(
        "[method]task.is-cancelled",
        |mut caller: StoreContextMut<'_, StoreData>, (this,): (Resource<TaskRes>,)| {
            let refill = matches!(caller.data().table.get(&this)?, TaskRes::Call(_));
            let cancelled = HostTask::is_cancelled(caller.data_mut(), this)?;
            if refill {
                let fuel = caller.data().active_fuel;
                caller.set_fuel(fuel)?;
            }
            Ok((cancelled,))
        },
    )?;
    linker.allow_shadowing(false);
    Ok(())
}

fn describe_trap(e: &wasmtime::Error, limits: &Limits, active_fuel: u64) -> String {
    match e.downcast_ref::<wasmtime::Trap>() {
        Some(wasmtime::Trap::OutOfFuel) => format!("exceeded its CPU budget ({active_fuel} fuel per call)"),
        Some(wasmtime::Trap::Interrupt) => CANCELLED.to_owned(),
        Some(wasmtime::Trap::UnreachableCodeReached) => "crashed (panic / unreachable)".to_owned(),
        Some(trap) => format!("trapped: {trap}"),
        None => {
            let root = e.root_cause().to_string();
            if root.contains("table elements") {
                format!("{root} (table limit {} elements)", limits.table_elements)
            } else if root.contains("memory") {
                format!("{root} (memory limit {} MiB)", limits.memory_bytes >> 20)
            } else {
                root
            }
        }
    }
}

/// Most table rows one render returns (and a viewport asks for).
const MAX_TABLE_ROWS: u32 = 2_000;
/// Most tree / list items and form fields per view.
const MAX_VIEW_ITEMS: usize = 20_000;
const MAX_CELL: usize = 64 << 10;
const MAX_HTML: usize = 4 << 20;

/// Most additional edits of a completion item.
const MAX_ADDITIONAL_EDITS: usize = 100;
/// Longest text a completion item or inline suggestion inserts.
const MAX_INSERT_TEXT: usize = 64 << 10;
/// Longest text a run configuration field completion inserts.
const MAX_RUN_CONFIG_INSERT: usize = 4096;

/// Whether a completion is within the limits. One over them is left out rather than cut short:
/// the range it replaces would lose whatever the cut removed.
fn completion_fits(insert_text: &str, additional_edits: &[wit_types::TextEdit]) -> bool {
    insert_text.len() <= MAX_INSERT_TEXT && additional_edits.len() <= MAX_ADDITIONAL_EDITS
}

fn edit_from_wit(e: wit_types::TextEdit) -> ide_core::TextEdit {
    ide_core::TextEdit { range: range_from_wit(e.range), new_text: e.text }
}

fn code_action_from_wit(a: wit_prov::CodeAction) -> CodeAction {
    CodeAction {
        title: clip(a.title, MAX_TITLE),
        kind: a.kind.map(|k| clip(k, 64)),
        preferred: a.preferred,
        edits: a
            .edits
            .into_iter()
            .map(|f| (std::path::PathBuf::from(f.path), f.edits.into_iter().map(edit_from_wit).collect()))
            .collect(),
        operations: Vec::new(),
        open: None,
        data: a.data.map(|d| clip(d, 64 << 10)),
        file_action: false,
    }
}

fn code_action_to_wit(a: &CodeAction) -> wit_prov::CodeAction {
    wit_prov::CodeAction {
        title: a.title.clone(),
        kind: a.kind.clone(),
        preferred: a.preferred,
        edits: a
            .edits
            .iter()
            .map(|(path, edits)| wit_prov::FileEdit {
                path: to_ipc(path),
                edits: edits
                    .iter()
                    .map(|e| wit_types::TextEdit { range: range_to_wit(e.range), text: e.new_text.clone() })
                    .collect(),
            })
            .collect(),
        data: a.data.clone(),
    }
}

const MAX_FILE_OPERATIONS: usize = 1000;

fn file_action_doc(doc: &ProviderDocument) -> wit_fa::Document {
    wit_fa::Document {
        path: to_ipc(&doc.path),
        language: doc.language.clone(),
        version: doc.version,
        text: doc.text.clone(),
    }
}

fn file_action_from_wit(a: wit_fa::FileAction) -> CodeAction {
    CodeAction {
        title: clip(a.title, MAX_TITLE),
        kind: a.kind.map(|k| clip(k, 64)),
        preferred: a.preferred,
        edits: a
            .edits
            .into_iter()
            .map(|f| (std::path::PathBuf::from(f.path), f.edits.into_iter().map(edit_from_wit).collect()))
            .collect(),
        operations: a.operations.into_iter().take(MAX_FILE_OPERATIONS).map(operation_from_wit).collect(),
        open: a.open.map(std::path::PathBuf::from),
        data: a.data.map(|d| clip(d, 64 << 10)),
        file_action: true,
    }
}

fn file_action_to_wit(a: &CodeAction) -> wit_fa::FileAction {
    wit_fa::FileAction {
        title: a.title.clone(),
        kind: a.kind.clone(),
        preferred: a.preferred,
        operations: a
            .operations
            .iter()
            .map(|op| match op {
                FileOperation::Create { path, text, overwrite } => wit_fa::FileOperation::Create(wit_fa::CreateFile {
                    path: to_ipc(path),
                    text: text.clone(),
                    overwrite: *overwrite,
                }),
                FileOperation::Rename { from, to } => {
                    wit_fa::FileOperation::Rename(wit_fa::RenameFile { path: to_ipc(from), new_path: to_ipc(to) })
                }
                FileOperation::Delete { path } => {
                    wit_fa::FileOperation::Delete(wit_fa::DeleteFile { path: to_ipc(path) })
                }
            })
            .collect(),
        edits: a
            .edits
            .iter()
            .map(|(path, edits)| wit_fa::FileEdit {
                path: to_ipc(path),
                edits: edits
                    .iter()
                    .map(|e| wit_types::TextEdit { range: range_to_wit(e.range), text: e.new_text.clone() })
                    .collect(),
            })
            .collect(),
        open: a.open.as_deref().map(to_ipc),
        data: a.data.clone(),
    }
}

fn operation_from_wit(op: wit_fa::FileOperation) -> FileOperation {
    match op {
        wit_fa::FileOperation::Create(c) => {
            FileOperation::Create { path: c.path.into(), text: c.text, overwrite: c.overwrite }
        }
        wit_fa::FileOperation::Rename(r) => FileOperation::Rename { from: r.path.into(), to: r.new_path.into() },
        wit_fa::FileOperation::Delete(d) => FileOperation::Delete { path: d.path.into() },
    }
}

fn opt_clip(s: Option<String>, max: usize) -> Option<String> {
    s.map(|s| clip(s, max))
}

const MAX_COMMIT_PROBLEMS: usize = 50;

fn commit_problem_from_wit(p: wit_cc::CommitProblem) -> CommitProblem {
    let (path, range) = match p.location {
        Some(l) => (Some(clip(l.path, 4096)), Some(range_from_wit(l.range))),
        None => (None, None),
    };
    CommitProblem { message: clip(p.message, 4096), path, range }
}

const MAX_SERVICE_TABS: usize = 8;
const MAX_LOG_TOGGLES: usize = 8;
const MAX_LOG_ARGS: usize = 256;
const MAX_LOG_ARG: usize = 4096;

fn service_tab_from_wit(t: wit_dt::Tab) -> ServiceTab {
    let body = match t.body {
        wit_dt::Pane::Message(m) => ServicePane::Message(clip(m, 16 << 10)),
        wit_dt::Pane::Text(text) => ServicePane::Text(clip(text, MAX_TEXT)),
        wit_dt::Pane::Log(log) => {
            let args_fit = |args: &[String]| args.len() <= MAX_LOG_ARGS && args.iter().all(|a| a.len() <= MAX_LOG_ARG);
            if args_fit(&log.args)
                && log.toggles.len() <= MAX_LOG_TOGGLES
                && log.toggles.iter().all(|t| args_fit(&t.args))
            {
                ServicePane::Log(ServiceLog {
                    program: clip(log.program, 256),
                    args: log.args,
                    toggles: log
                        .toggles
                        .into_iter()
                        .map(|t| ServiceLogToggle { id: clip(t.id, 64), label: clip(t.label, MAX_TITLE), args: t.args })
                        .collect(),
                })
            } else {
                ServicePane::Message(format!(
                    "This log asks for more than {MAX_LOG_ARGS} arguments of {MAX_LOG_ARG} bytes or {MAX_LOG_TOGGLES} toggles."
                ))
            }
        }
    };
    ServiceTab { id: clip(t.id, 64), label: clip(t.label, MAX_TITLE), body }
}

/// A `table` body carried by the `other` case (the sortable variant, plugins/
/// README.md §10): the usual table fields as JSON plus `sort`, the column the
/// plugin orders by and the direction, or null. Anything unparsable degrades
/// like a body this host doesn't know.
fn sortable_table_from_json(data: &str) -> Option<ViewTable> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Json {
        #[serde(default)]
        columns: Vec<String>,
        #[serde(default)]
        total_rows: u32,
        #[serde(default)]
        first_row: u32,
        #[serde(default)]
        rows: Vec<Vec<String>>,
        #[serde(default)]
        editable: bool,
        #[serde(default)]
        sort: Option<TableSort>,
    }
    let json: Json = serde_json::from_str(data).ok()?;
    Some(ViewTable {
        columns: json.columns.into_iter().take(1000).map(|c| clip(c, MAX_TITLE)).collect(),
        total_rows: json.total_rows,
        first_row: json.first_row,
        rows: json
            .rows
            .into_iter()
            .take(MAX_TABLE_ROWS as usize)
            .map(|r| r.into_iter().take(1000).map(|c| clip(c, MAX_CELL)).collect())
            .collect(),
        editable: json.editable,
        sortable: true,
        sort: json.sort,
    })
}

fn view_from_wit(v: wit_vt::View) -> View {
    let body = match v.body {
        wit_vt::Body::Message(m) => ViewBody::Message(clip(m, 16 << 10)),
        wit_vt::Body::Other(e) => match e.kind.as_str() {
            "table" => match sortable_table_from_json(&e.data) {
                Some(t) => ViewBody::Table(t),
                None => ViewBody::Message("This view needs a newer version of OpenIDEA (table).".into()),
            },
            _ => ViewBody::Message(format!("This view needs a newer version of OpenIDEA ({}).", clip(e.kind, 64))),
        },
        wit_vt::Body::Tree(items) => ViewBody::Tree(
            items
                .into_iter()
                .take(MAX_VIEW_ITEMS)
                .map(|i| ViewTreeItem {
                    key: clip(i.key, 1024),
                    parent: opt_clip(i.parent, 1024),
                    label: clip(i.label, MAX_TITLE),
                    icon: opt_clip(i.icon, 64),
                    detail: opt_clip(i.detail, MAX_TITLE),
                    expandable: i.expandable,
                    expanded: i.expanded,
                })
                .collect(),
        ),
        wit_vt::Body::List(items) => ViewBody::List(
            items
                .into_iter()
                .take(MAX_VIEW_ITEMS)
                .map(|i| ViewListItem {
                    key: clip(i.key, 1024),
                    label: clip(i.label, MAX_TITLE),
                    icon: opt_clip(i.icon, 64),
                    detail: opt_clip(i.detail, MAX_TITLE),
                })
                .collect(),
        ),
        wit_vt::Body::Form(fields) => ViewBody::Form(
            fields
                .into_iter()
                .take(MAX_VIEW_ITEMS)
                .filter_map(|f| {
                    let value = match f.value {
                        wit_vt::FieldValue::Text(t) => FieldValue::Text(clip(t, MAX_CELL)),
                        wit_vt::FieldValue::Multiline(t) => FieldValue::Multiline(clip(t, 1 << 20)),
                        wit_vt::FieldValue::Checkbox(b) => FieldValue::Checkbox(b),
                        wit_vt::FieldValue::Choice((options, selected)) => FieldValue::Choice {
                            options: options.into_iter().take(1000).map(|o| clip(o, MAX_TITLE)).collect(),
                            selected: clip(selected, MAX_TITLE),
                        },
                        wit_vt::FieldValue::Other(e) => match e.kind.as_str() {
                            "label" => FieldValue::Label(clip(serde_json::from_str(&e.data).ok()?, MAX_CELL)),
                            "readonly-text" => {
                                #[derive(serde::Deserialize)]
                                struct ReadonlyText {
                                    text: String,
                                    #[serde(default)]
                                    multiline: bool,
                                }
                                let value: ReadonlyText = serde_json::from_str(&e.data).ok()?;
                                FieldValue::ReadonlyText {
                                    text: clip(value.text, if value.multiline { 1 << 20 } else { MAX_CELL }),
                                    multiline: value.multiline,
                                }
                            }
                            _ => return None,
                        },
                    };
                    Some(ViewField { key: clip(f.key, 128), label: clip(f.label, MAX_TITLE), value })
                })
                .collect(),
        ),
        wit_vt::Body::Table(t) => ViewBody::Table(ViewTable {
            columns: t.columns.into_iter().take(1000).map(|c| clip(c, MAX_TITLE)).collect(),
            total_rows: t.total_rows,
            first_row: t.first_row,
            rows: t
                .rows
                .into_iter()
                .take(MAX_TABLE_ROWS as usize)
                .map(|r| r.into_iter().take(1000).map(|c| clip(c, MAX_CELL)).collect())
                .collect(),
            editable: t.editable,
            // The plain body predates sortable headers; `other` kind `table` opts in.
            sortable: false,
            sort: None,
        }),
        wit_vt::Body::Html(h) => ViewBody::Html(clip(h, MAX_HTML)),
    };
    View {
        toolbar: v
            .toolbar
            .into_iter()
            .take(32)
            .map(|b| ViewButton {
                id: clip(b.id, 64),
                label: clip(b.label, MAX_TITLE),
                icon: opt_clip(b.icon, 64),
                enabled: b.enabled,
            })
            .collect(),
        body,
        status: opt_clip(v.status, 1024),
    }
}

fn event_to_wit_view(e: ViewEvent) -> wit_vt::ViewEvent {
    use wit_vt::ViewEvent as W;
    match e {
        ViewEvent::Button { id } => W::Button(id),
        ViewEvent::Activate { key } => W::Activate(key),
        ViewEvent::Select { key } => W::Select(key),
        ViewEvent::Expand { key } => W::Expand(key),
        ViewEvent::Collapse { key } => W::Collapse(key),
        ViewEvent::Field { key, value } => W::Field((key, value)),
        ViewEvent::Cell { row, column, value } => W::Cell(wit_vt::CellEdit { row, column, value }),
        ViewEvent::InsertRow { before } => W::InsertRow(before),
        ViewEvent::DeleteRows { rows } => W::DeleteRows(rows),
        ViewEvent::Message { text } => W::Message(text),
        ViewEvent::TableSelect { row } => {
            W::Other(wit_types::Extension { kind: "table-select".into(), data: format!(r#"{{"row":{row}}}"#) })
        }
        ViewEvent::TableActivate { row } => {
            W::Other(wit_types::Extension { kind: "table-activate".into(), data: format!(r#"{{"row":{row}}}"#) })
        }
        // A sortable table's header click, as an `other` view-event (plugins/
        // README.md §10): the SDKs decode the kinds they know.
        ViewEvent::Sort { column, descending } => W::Other(wit_types::Extension {
            kind: "sort".into(),
            data: format!(r#"{{"column":{column},"descending":{descending}}}"#),
        }),
        ViewEvent::Closed => W::Other(wit_types::Extension { kind: "closed".into(), data: "{}".into() }),
        ViewEvent::TabMessage { key, text } => W::Other(wit_types::Extension {
            kind: "tab-message".into(),
            data: serde_json::json!({ "key": key, "text": text }).to_string(),
        }),
        ViewEvent::TabVisibility { key, visible } => W::Other(wit_types::Extension {
            kind: "tab-visibility".into(),
            data: serde_json::json!({ "key": key, "visible": visible }).to_string(),
        }),
        ViewEvent::TabClosed { key } => W::Other(wit_types::Extension {
            kind: "tab-closed".into(),
            data: serde_json::json!({ "key": key }).to_string(),
        }),
    }
}

fn test_event_from_wit(event: wit_tests::TestEvent) -> crate::PluginTestEvent {
    use crate::{PluginTestEvent as E, TestFailed, TestOutput, TestPassed, TestSkipped, TestStart};
    let location = |l: wit_types::Location| crate::Location {
        path: l.path.into(),
        range: ide_core::Range::new(
            ide_core::Pos::new(l.range.start.line, l.range.start.character),
            ide_core::Pos::new(l.range.end.line, l.range.end.character),
        ),
    };
    let start = |v: wit_tests::TestStart| TestStart {
        id: v.id,
        parent: v.parent,
        name: v.name,
        location: v.location.map(location),
    };
    match event {
        wit_tests::TestEvent::SuiteStarted(v) => E::SuiteStarted(start(v)),
        wit_tests::TestEvent::TestStarted(v) => E::TestStarted(start(v)),
        wit_tests::TestEvent::Passed(v) => E::Passed(TestPassed { id: v.id, duration_ms: v.duration_ms }),
        wit_tests::TestEvent::Failed(v) => E::Failed(TestFailed {
            id: v.id,
            duration_ms: v.duration_ms,
            message: v.message,
            expected: v.expected,
            actual: v.actual,
            location: v.location.map(location),
        }),
        wit_tests::TestEvent::Skipped(v) => E::Skipped(TestSkipped { id: v.id, reason: v.reason }),
        wit_tests::TestEvent::Output(v) => E::Output(TestOutput { id: v.id, text: v.text }),
        wit_tests::TestEvent::Other(v) => E::Other { kind: v.kind, data: v.data },
    }
}

fn parameter_from(v: wit_lf::Parameter) -> crate::language_features::Parameter {
    crate::language_features::Parameter {
        label: parameter_label_from(v.label),
        documentation: v.documentation.map(|v| crate::runtime::clip(v, 65536)),
    }
}
fn signature_from(v: wit_lf::Signature) -> crate::language_features::Signature {
    crate::language_features::Signature {
        label: crate::runtime::clip(v.label, 65536),
        documentation: v.documentation.map(|v| crate::runtime::clip(v, 65536)),
        parameters: v.parameters.into_iter().take(10000).map(parameter_from).collect(),
    }
}
fn signature_help_from(v: wit_lf::SignatureHelpResult) -> crate::language_features::SignatureHelp {
    crate::language_features::SignatureHelp {
        signatures: v.signatures.into_iter().take(10000).map(signature_from).collect(),
        active_signature: v.active_signature,
        active_parameter: v.active_parameter,
    }
}
fn highlight_from(v: wit_lf::Highlight) -> crate::language_features::Highlight {
    crate::language_features::Highlight { range: range_from_wit(v.range), kind: crate::runtime::clip(v.kind, 65536) }
}
fn document_link_from(v: wit_lf::DocumentLink) -> crate::language_features::DocumentLink {
    crate::language_features::DocumentLink {
        range: range_from_wit(v.range),
        target: crate::runtime::clip(v.target, 65536),
    }
}
fn code_lens_from(v: wit_lf::CodeLens) -> crate::language_features::CodeLens {
    crate::language_features::CodeLens {
        range: range_from_wit(v.range),
        title: crate::runtime::clip(v.title, 65536),
        command: crate::runtime::clip(v.command, 65536),
        argument: v.argument.map(|v| crate::runtime::clip(v, 65536)),
    }
}
fn fold_range_from(v: wit_lf::FoldRange) -> crate::language_features::FoldRange {
    crate::language_features::FoldRange {
        start_line: v.start_line,
        end_line: v.end_line,
        kind: crate::runtime::clip(v.kind, 65536),
    }
}
fn color_info_from(v: wit_lf::ColorInfo) -> crate::language_features::ColorInfo {
    crate::language_features::ColorInfo {
        range: range_from_wit(v.range),
        red: v.red,
        green: v.green,
        blue: v.blue,
        alpha: v.alpha,
    }
}
fn document_symbol_from(v: wit_lf::DocumentSymbol) -> crate::language_features::DocumentSymbol {
    crate::language_features::DocumentSymbol {
        name: crate::runtime::clip(v.name, 65536),
        detail: crate::runtime::clip(v.detail, 65536),
        kind: crate::runtime::clip(v.kind, 65536),
        range: range_from_wit(v.range),
        selection_range: range_from_wit(v.selection_range),
        parent: v.parent,
    }
}
fn gutter_action_from(v: wit_lf::GutterAction) -> crate::language_features::GutterAction {
    crate::language_features::GutterAction {
        line: v.line,
        icon: v.icon.map(|v| crate::runtime::clip(v, 65536)),
        tooltip: crate::runtime::clip(v.tooltip, 65536),
        command: crate::runtime::clip(v.command, 65536),
        argument: v.argument.map(|v| crate::runtime::clip(v, 65536)),
    }
}

/// A plugin's hover, or `None` without text: a picture never shows alone.
fn plugin_hover(markdown: String, range: Option<wit_types::Range>, image: Option<String>) -> Option<PluginHover> {
    (!markdown.trim().is_empty()).then(|| PluginHover {
        markdown: clip(markdown, MAX_HOVER_BYTES),
        range: range.map(range_from_wit),
        image,
    })
}

fn hover_action_from(v: wit_hia::HoverAction) -> crate::language_features::HoverAction {
    crate::language_features::HoverAction {
        line: v.line,
        start_line: v.start_line,
        end_line: v.end_line,
        icon: v.icon.map(|v| crate::runtime::clip(v, 65536)),
        label: crate::runtime::clip(v.label, 65536),
        tooltip: v.tooltip.map(|v| crate::runtime::clip(v, 65536)),
        command: crate::runtime::clip(v.command, 65536),
        argument: v.argument.map(|v| crate::runtime::clip(v, 65536)),
    }
}

fn parameter_label_from(v: wit_lf::ParameterLabel) -> crate::language_features::ParameterLabel {
    use crate::language_features::ParameterLabel as P;
    match v {
        wit_lf::ParameterLabel::Text(t) => P::Text(clip(t, 4096)),
        wit_lf::ParameterLabel::Offsets(t) => P::Offsets(t),
    }
}
impl Runtime {
    fn language_feature_call<R>(
        &mut self,
        call: &'static str,
        timeout: Duration,
        f: impl FnOnce(&wit_lf::Guest, &mut Store<StoreData>) -> wasmtime::Result<R>,
    ) -> Result<R, CallError> {
        self.language_feature_call_in(call, None, timeout, f)
    }
    /// [`Self::language_feature_call`] for an editor of the project at `project`, which the
    /// call has as its invocation's project (`workspace.project-of` prefers it).
    fn language_feature_call_in<R>(
        &mut self,
        call: &'static str,
        project: Option<&Path>,
        timeout: Duration,
        f: impl FnOnce(&wit_lf::Guest, &mut Store<StoreData>) -> wasmtime::Result<R>,
    ) -> Result<R, CallError> {
        if self.exports.language_features.is_none() {
            return Err(CallError::missing_export("language-features"));
        }
        let invocation = Invocation { workspace_root: project.map(Path::to_path_buf), ..Default::default() };
        self.call(call, invocation, timeout, |e, s| f(e.language_features.as_ref().expect("checked"), s))
    }
    pub fn language_format(
        &mut self,
        project: Option<&Path>,
        doc: &ProviderDocument,
        range: Option<ide_core::Range>,
        options: crate::language_features::FormatOptions,
        timeout: Duration,
    ) -> Result<Vec<ide_core::TextEdit>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call_in("formatting", project, timeout, |p, s| {
            p.call_format(
                s,
                &d,
                range.map(range_to_wit),
                wit_lf::FormatOptions { tab_size: options.tab_size, insert_spaces: options.insert_spaces },
            )
        })?;
        let result = result.map_err(|e| CallError::Guest(e.into()))?;
        Ok(result.into_iter().take(10000).map(edit_from_wit).collect())
    }
    pub fn language_signature_help(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Option<crate::language_features::SignatureHelp>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result =
            self.language_feature_call("signature-help", timeout, |p, s| p.call_signature_help(s, &d, pos_to_wit(at)))?;
        Ok(result.map(signature_help_from))
    }
    pub fn language_document_highlights(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::Highlight>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("document-highlights", timeout, |p, s| {
            p.call_document_highlights(s, &d, pos_to_wit(at))
        })?;
        Ok(result.into_iter().take(10000).map(highlight_from).collect())
    }
    pub fn language_document_links(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::DocumentLink>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("document-links", timeout, |p, s| p.call_document_links(s, &d))?;
        Ok(result.into_iter().take(10000).map(document_link_from).collect())
    }
    pub fn language_code_lenses(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::CodeLens>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("code-lenses", timeout, |p, s| p.call_code_lenses(s, &d))?;
        Ok(result.into_iter().take(10000).map(code_lens_from).collect())
    }
    pub fn language_selection_ranges(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<ide_core::Range>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("selection-ranges", timeout, |p, s| {
            p.call_selection_ranges(s, &d, pos_to_wit(at))
        })?;
        Ok(result.into_iter().take(10000).map(range_from_wit).collect())
    }
    pub fn language_folding(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::FoldRange>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("folding", timeout, |p, s| p.call_folding(s, &d))?;
        Ok(result.into_iter().take(10000).map(fold_range_from).collect())
    }
    pub fn language_colors(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::ColorInfo>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("colors", timeout, |p, s| p.call_colors(s, &d))?;
        Ok(result.into_iter().take(10000).map(color_info_from).collect())
    }
    pub fn language_color_presentations(
        &mut self,
        doc: &ProviderDocument,
        color: crate::language_features::ColorInfo,
        timeout: Duration,
    ) -> Result<Vec<String>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("color-presentations", timeout, |p, s| {
            p.call_color_presentations(
                s,
                &d,
                wit_lf::ColorInfo {
                    range: range_to_wit(color.range),
                    red: color.red,
                    green: color.green,
                    blue: color.blue,
                    alpha: color.alpha,
                },
            )
        })?;
        Ok(result.into_iter().take(10000).map(|v| crate::runtime::clip(v, 65536)).collect())
    }
    pub fn language_document_symbols(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::DocumentSymbol>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.language_feature_call("document-symbols", timeout, |p, s| p.call_document_symbols(s, &d))?;
        Ok(result.into_iter().take(10000).map(document_symbol_from).collect())
    }
    pub fn language_implementation(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<crate::Location>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result =
            self.language_feature_call("implementation", timeout, |p, s| p.call_implementation(s, &d, pos_to_wit(at)))?;
        Ok(result.into_iter().take(10000).map(location_from_wit).collect())
    }
    pub fn language_type_definition(
        &mut self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        timeout: Duration,
    ) -> Result<Vec<crate::Location>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self
            .language_feature_call("type-definition", timeout, |p, s| p.call_type_definition(s, &d, pos_to_wit(at)))?;
        Ok(result.into_iter().take(10000).map(location_from_wit).collect())
    }
    /// Gutter actions of `doc`, open in an editor of the project at `project`.
    pub fn language_gutter_actions(
        &mut self,
        doc: &ProviderDocument,
        project: Option<&Path>,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::GutterAction>, CallError> {
        let d = wit_lf::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result =
            self.language_feature_call_in("gutter-actions", project, timeout, |p, s| p.call_gutter_actions(s, &d))?;
        Ok(result.into_iter().take(10000).map(gutter_action_from).collect())
    }

    /// Hover actions of `doc`, open in an editor of the project at `project`.
    pub fn language_hover_actions(
        &mut self,
        doc: &ProviderDocument,
        project: Option<&Path>,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::HoverAction>, CallError> {
        if self.exports.hover_actions.is_none() {
            return Err(CallError::missing_export("hover-actions"));
        }
        let d = wit_hia::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let invocation = Invocation { workspace_root: project.map(Path::to_path_buf), ..Default::default() };
        let result = self.call("hover-actions", invocation, timeout, |exports, store| {
            exports.hover_actions.as_ref().expect("checked").call_hover_actions(store, &d)
        })?;
        Ok(result.into_iter().take(10_000).map(hover_action_from).collect())
    }

    pub fn provide_injections(
        &mut self,
        doc: &ProviderDocument,
        timeout: Duration,
    ) -> Result<Vec<crate::language_features::Injection>, CallError> {
        if self.exports.injections.is_none() {
            return Err(CallError::missing_export("injections"));
        }
        let d = wit_inj::Document {
            path: to_ipc(&doc.path),
            language: doc.language.clone(),
            version: doc.version,
            text: doc.text.clone(),
        };
        let result = self.call("injections", Invocation::default(), timeout, |e, s| {
            e.injections.as_ref().expect("checked").call_injections(s, &d)
        })?;
        Ok(result
            .into_iter()
            .take(10000)
            .map(|i| crate::language_features::Injection {
                range: range_from_wit(i.range),
                language: clip(i.language, 64),
            })
            .collect())
    }
}

/// A call to one of the plugin's `[[exports]]`.
#[derive(Clone, Debug)]
pub struct ApiCall {
    /// The calling plugin's id.
    pub caller: String,
    pub root: PathBuf,
    pub api: String,
    pub method: String,
    /// JSON.
    pub params: Option<String>,
    /// All the plugin may use while it answers.
    pub granted: Vec<Capability>,
}

/// Most bytes an API's answer may have.
const MAX_API_ANSWER: usize = 4 << 20;

impl Runtime {
    /// The optional `api-provider` export (API 1.27). The inner error is the API's own answer.
    pub fn api_call(
        &mut self,
        call: &ApiCall,
        invocation: Invocation,
    ) -> Result<Result<String, GuestError>, CallError> {
        if self.exports.api_provider.is_none() {
            return Err(CallError::missing_export("api-provider"));
        }
        let data = self.store.data_mut();
        let granted = std::mem::replace(&mut data.granted, call.granted.clone());
        data.answering = true;
        let result = self.call("api", invocation, self.limits.timeout, |e, store| {
            let project = store.data_mut().new_project(call.root.clone())?;
            let result = e.api_provider.as_ref().expect("checked").call_call(
                &mut *store,
                wasmtime::component::Resource::new_borrow(project.rep()),
                &call.caller,
                &call.api,
                &call.method,
                call.params.as_deref(),
            );
            store.data_mut().drop_project(project);
            result
        });
        let data = self.store.data_mut();
        data.granted = granted;
        data.answering = false;
        let invalid = |what: &str| Ok(Err(GuestError::Failed(format!("{}: the answer {what}", call.api))));
        match result? {
            Ok(answer) if answer.len() > MAX_API_ANSWER => invalid("exceeds 4 MiB"),
            Ok(answer) if serde_json::from_str::<serde::de::IgnoredAny>(&answer).is_err() => invalid("is not JSON"),
            Ok(answer) => Ok(Ok(answer)),
            Err(e) => Ok(Err(e.into())),
        }
    }

    /// Query the optional visibility provider without granting interactive command privileges.
    pub fn exposed_tools(&mut self, invocation: Invocation) -> Result<Vec<crate::ToolVisibility>, CallError> {
        if self.exports.visibility.is_none() {
            return Err(CallError::missing_export("mcp-tool-visibility"));
        }
        let result = self.call("mcp-visibility", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            store.data_mut().in_mcp_call = true;
            let result = e
                .visibility
                .as_ref()
                .unwrap()
                .call_exposed_tools(&mut *store, wasmtime::component::Resource::new_borrow(ctx.rep()));
            store.data_mut().drop_invocation(ctx);
            result
        })?;
        result.map_err(|e| CallError::Guest(e.into()))
    }

    /// Optional MCP export, with the same wall-clock and fuel budgets as commands.
    pub fn mcp_call(&mut self, tool: &str, arguments: &str, invocation: Invocation) -> Result<String, CallError> {
        if self.exports.mcp.is_none() {
            return Err(CallError::missing_export("mcp-provider"));
        }
        let has_window = invocation.client.is_some();
        let result = self.call("mcp", invocation, self.limits.timeout, |e, store| {
            let ctx = store.data_mut().new_invocation()?;
            store.data_mut().can_present = has_window;
            store.data_mut().in_mcp_call = true;
            let result = e.mcp.as_ref().unwrap().call_call(
                &mut *store,
                tool,
                arguments,
                wasmtime::component::Resource::new_borrow(ctx.rep()),
            );
            store.data_mut().drop_invocation(ctx);
            result
        })?;
        let result = result.map_err(|e| CallError::Guest(e.into()))?;
        if result.len() > 4 << 20 {
            return Err(CallError::Guest(GuestError::Invalid("MCP result exceeds 4 MiB".into())));
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopping_writes_survives_call_reset_without_cancelling_other_work() {
        let cancel = CallCancel::default();
        cancel.cancel();
        cancel.reset();
        assert!(!cancel.writes_stopped(), "ordinary call cancellation must not stop future writes");

        let running = cancel.token();
        cancel.stop_writes();
        assert!(cancel.writes_stopped());
        assert!(!running.is_cancelled());
        cancel.reset();
        assert!(cancel.writes_stopped(), "queued calls and deactivate must not restore writes");
        assert!(!cancel.is_set() && !cancel.token().is_cancelled());
    }

    #[test]
    fn describe_trap_reports_plugin_limits() {
        use wasmtime::ResourceLimiter;

        let limits = Limits { memory_bytes: 32 << 20, table_elements: 100, ..Limits::default() };
        let mut limiter = PluginLimiter::new(&limits);
        let memory = limiter.memory_growing(0, limits.memory_bytes + 1, None).unwrap_err();
        let table = limiter.table_growing(0, limits.table_elements + 1, None).unwrap_err();
        assert!(describe_trap(&memory, &limits, limits.fuel).contains("(memory limit 32 MiB)"));
        assert!(describe_trap(&table, &limits, limits.fuel).contains("(table limit 100 elements)"));
    }

    #[test]
    fn the_revision_comparison_import_links() {
        let engine = PluginEngine::new().unwrap();
        let fixture = r#"(component
            (import "openidea:plugin/types@1.26.0" (instance $types
                (type $error (variant (case "denied" string) (case "stale")
                    (case "not-found" string) (case "invalid" string)
                    (case "cancelled") (case "failed" string)))
                (export "error" (type (eq $error)))))
            (alias export $types "error" (type $error))
            (import "openidea:plugin/views@1.26.0" (instance
                (export "error" (type $view-error (eq $error)))
                (type $comparison (record (field "repository" string)
                    (field "left" string) (field "right" string)
                    (field "left-label" (option string)) (field "right-label" (option string))))
                (export "revision-comparison" (type $view-comparison (eq $comparison)))
                (export "open-revision-comparison" (func (param "comparison" $view-comparison)
                    (result (result (error $view-error))))))))"#;
        let component = engine.compile_bytes(&wat::parse_str(fixture).unwrap()).unwrap();
        engine.linker.instantiate_pre(&component).unwrap();
    }

    /// The second compile of the same component loads the cached one instead of compiling and
    /// writing it again (a failed load deletes and rewrites the file).
    #[test]
    fn a_precompiled_component_is_loaded_from_the_cache() {
        let engine = PluginEngine::new().unwrap();
        let wasm = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/hello/dist/plugin.wasm");
        let cache = tempfile::tempdir().unwrap();
        engine.compile_cached(&wasm, cache.path()).unwrap();
        let cached = || {
            let entries: Vec<_> = std::fs::read_dir(cache.path()).unwrap().flatten().map(|e| e.path()).collect();
            assert_eq!(entries.len(), 1, "{entries:?}");
            let file = entries[0].clone();
            (std::fs::metadata(&file).unwrap().modified().unwrap(), file)
        };
        let before = cached();
        std::thread::sleep(std::time::Duration::from_millis(20));
        engine.compile_cached(&wasm, cache.path()).unwrap();
        assert_eq!(cached(), before, "loaded, not compiled and stored again");
    }

    #[test]
    fn readonly_field_extensions_are_parsed_and_unknown_or_malformed_fields_are_skipped() {
        let fields = [
            ("label", r#""Title \"quoted\"""#),
            ("readonly-text", r#"{"text":"one\ntwo","multiline":true}"#),
            ("readonly-text", r#"{"text":"author"}"#),
            ("label", "{}"),
            ("readonly-text", r#"{"text":false}"#),
            ("future", "null"),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (kind, data))| wit_vt::Field {
            key: i.to_string(),
            label: "Field".into(),
            value: wit_vt::FieldValue::Other(wit_types::Extension { kind: kind.into(), data: data.into() }),
        })
        .collect();
        let view = view_from_wit(wit_vt::View { toolbar: vec![], body: wit_vt::Body::Form(fields), status: None });
        let ViewBody::Form(fields) = view.body else { panic!("form") };
        assert_eq!(fields.len(), 3);
        assert_eq!(fields[0].value, FieldValue::Label("Title \"quoted\"".into()));
        assert_eq!(fields[1].value, FieldValue::ReadonlyText { text: "one\ntwo".into(), multiline: true });
        assert_eq!(fields[2].value, FieldValue::ReadonlyText { text: "author".into(), multiline: false });
    }

    #[test]
    fn a_closed_dialog_leaves_as_an_other_event() {
        let wit_vt::ViewEvent::Other(extension) = event_to_wit_view(ViewEvent::Closed) else { panic!("other") };
        assert_eq!((extension.kind.as_str(), extension.data.as_str()), ("closed", "{}"));
    }

    #[test]
    fn web_tab_events_leave_as_other_events() {
        let wit_vt::ViewEvent::Other(msg) =
            event_to_wit_view(ViewEvent::TabMessage { key: "ch:C123".into(), text: "hi \"there\"\n".into() })
        else {
            panic!("other");
        };
        assert_eq!(msg.kind, "tab-message");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&msg.data).unwrap(),
            serde_json::json!({ "key": "ch:C123", "text": "hi \"there\"\n" })
        );

        let wit_vt::ViewEvent::Other(vis) =
            event_to_wit_view(ViewEvent::TabVisibility { key: "ch:C123".into(), visible: true })
        else {
            panic!("other");
        };
        assert_eq!(vis.kind, "tab-visibility");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&vis.data).unwrap(),
            serde_json::json!({ "key": "ch:C123", "visible": true })
        );

        let wit_vt::ViewEvent::Other(closed) = event_to_wit_view(ViewEvent::TabClosed { key: "ch:C123".into() }) else {
            panic!("other");
        };
        assert_eq!(closed.kind, "tab-closed");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&closed.data).unwrap(),
            serde_json::json!({ "key": "ch:C123" })
        );

        // Validation guards on tab_id, key, title, icon, icon_data, and patch fields.
        let valid_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
        let valid_gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        let valid_webp = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
        let valid_jpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAALCAABAAEBAREA/8QAFAAAAQAAAAAAAAAAAAAAAAAAAP/EABQQAAEAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af//Z";

        let base_tab = || crate::WebTab {
            tab_id: "conv".into(),
            key: "ch:1".into(),
            title: "#a".into(),
            icon: None,
            icon_data: None,
            params: None,
            badge: None,
            badge_tooltip: None,
            focus: true,
            placement: crate::TabPlacement::Active,
        };
        let bad_id = crate::WebTab { tab_id: "x".repeat(65), ..base_tab() };
        assert!(crate::validate_web_tab(&bad_id).unwrap_err().contains("1–64"));
        assert!(crate::validate_web_tab_key("bad\nkey").is_err());
        assert!(
            crate::validate_web_tab_patch(&crate::WebTabPatch { title: Some("  ".into()), ..Default::default() })
                .is_err()
        );

        // Package SVG paths and built-in icon names are accepted on `icon`; unsafe paths/URLs/non-SVG are rejected.
        for ok in ["bell", "review-comment", "icons/slack.svg", "web/icons/brand.svg", "brand.svg"] {
            assert!(crate::validate_web_tab(&crate::WebTab { icon: Some(ok.into()), ..base_tab() }).is_ok(), "{ok}");
        }
        assert!(crate::is_web_tab_svg_path("web/icons/brand.svg"));
        assert!(!crate::is_web_tab_svg_path("bell"));
        for bad in [
            "",
            "  ",
            "../outside.svg",
            "/etc/passwd.svg",
            "./icons/a.svg",
            "icons\\slack.svg",
            "icons/slack.png",
            "icons/slack.SVG",
            "https://example.com/icon.svg",
            valid_png,
        ] {
            assert!(
                crate::validate_web_tab(&crate::WebTab { icon: Some(bad.into()), ..base_tab() }).is_err(),
                "icon should be rejected: {bad}"
            );
        }
        // Empty string clears `icon` and `icon_data` in patches, but is rejected in open.
        assert!(
            crate::validate_web_tab_patch(&crate::WebTabPatch {
                icon: Some(String::new()),
                icon_data: Some(String::new()),
                ..Default::default()
            })
            .is_ok()
        );
        assert!(crate::validate_web_tab(&crate::WebTab { icon_data: Some(String::new()), ..base_tab() }).is_err());

        // Real raster images in all four formats pass validation.
        for ok in [valid_png, valid_gif, valid_webp, valid_jpeg] {
            assert!(
                crate::validate_web_tab(&crate::WebTab { icon_data: Some(ok.into()), ..base_tab() }).is_ok(),
                "valid raster should pass: {ok}"
            );
        }

        // Mislabeled MIME types, SVG, URLs, paths, truncated headers, bad base64, oversized dimensions/bytes fail.
        let png_sig_only = "data:image/png;base64,iVBORw0KGgo="; // 8-byte PNG signature without IHDR/IDAT/IEND
        let mislabeled_jpeg_as_png = valid_jpeg.replacen("image/jpeg", "image/png", 1);
        let mislabeled_png_as_gif = valid_png.replacen("image/png", "image/gif", 1);
        let mislabeled_webp_as_png = valid_webp.replacen("image/webp", "image/png", 1);
        let mislabeled_gif_as_jpeg = valid_gif.replacen("image/gif", "image/jpeg", 1);
        // Helper to build PNG chunks with valid IEEE CRCs and base64-encode test payloads.
        fn b64(input: &[u8]) -> String {
            const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let mut out = String::new();
            for c in input.chunks(3) {
                let b0 = c[0] as u32;
                let b1 = *c.get(1).unwrap_or(&0) as u32;
                let b2 = *c.get(2).unwrap_or(&0) as u32;
                let n = (b0 << 16) | (b1 << 8) | b2;
                out.push(T[((n >> 18) & 63) as usize] as char);
                out.push(T[((n >> 12) & 63) as usize] as char);
                out.push(if c.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
                out.push(if c.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
            }
            out
        }
        fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut crc = 0xffff_ffffu32;
            for &b in kind.iter().chain(data) {
                crc ^= u32::from(b);
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xedb8_8320 & mask);
                }
            }
            let mut out = Vec::with_capacity(12 + data.len());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            out.extend_from_slice(&(!crc).to_be_bytes());
            out
        }
        let make_png = |w: u32, h: u32, idat: &[u8]| {
            let mut ihdr = Vec::with_capacity(13);
            ihdr.extend_from_slice(&w.to_be_bytes());
            ihdr.extend_from_slice(&h.to_be_bytes());
            ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
            let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
            png.extend(png_chunk(b"IHDR", &ihdr));
            png.extend(png_chunk(b"IDAT", idat));
            png.extend(png_chunk(b"IEND", &[]));
            format!("data:image/png;base64,{}", b64(&png))
        };

        // 257×1 PNG with valid CRCs and zlib payload (must hit the dimension cap error).
        let oversized_dim_png = make_png(257, 1, &[0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
        assert!(
            crate::validate_web_tab(&crate::WebTab { icon_data: Some(oversized_dim_png.clone()), ..base_tab() })
                .unwrap_err()
                .contains("256×256")
        );
        // 1×1 PNG with an empty IDAT chunk (valid CRCs) must be rejected.
        let empty_idat_png = make_png(1, 1, &[]);
        // 1×1 PNG with corrupt zlib bytes inside IDAT (valid CRCs) must be rejected.
        let corrupt_idat_png = make_png(1, 1, &[0x78, 0x9c, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00]);
        // GIF with valid header/trailer but an empty image descriptor LZW stream must be rejected.
        let empty_lzw_gif = format!(
            "data:image/gif;base64,{}",
            b64(b"GIF89a\x01\x00\x01\x00\x00\x00\x00\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x00\x3b")
        );
        // JPEG with valid SOI + DQT + SOF0 + SOS + EOI but zero scan entropy bytes must be rejected.
        let empty_scan_jpeg = {
            let mut j = vec![0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00];
            j.extend(std::iter::repeat_n(16u8, 64));
            j.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
            j.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0]);
            j.extend_from_slice(&[0xff, 0xd9]);
            format!("data:image/jpeg;base64,{}", b64(&j))
        };
        // WebP VP8L header-only (chunk_size == 5, zero image bitstream bytes) must be rejected.
        let header_only_webp = format!(
            "data:image/webp;base64,{}",
            b64(b"RIFF\x12\x00\x00\x00WEBPVP8L\x05\x00\x00\x00\x2f\x00\x00\x00\x00\x00")
        );
        let oversized_bytes = format!("data:image/png;base64,{}", "AAAA".repeat(11_000)); // 33,000 decoded bytes > 32 KiB
        for bad in [
            png_sig_only,
            &empty_idat_png,
            &corrupt_idat_png,
            &empty_lzw_gif,
            &empty_scan_jpeg,
            &header_only_webp,
            &mislabeled_jpeg_as_png,
            &mislabeled_png_as_gif,
            &mislabeled_webp_as_png,
            &mislabeled_gif_as_jpeg,
            &oversized_dim_png,
            &oversized_bytes,
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            "data:image/svg+xml,<svg/>",
            "https://example.com/avatar.png",
            "icons/avatar.png",
            "data:image/png;base64,not base64!",
            "data:image/png;base64,AB==", // non-zero trailing pad bits
        ] {
            assert!(
                crate::validate_web_tab(&crate::WebTab { icon_data: Some(bad.into()), ..base_tab() }).is_err(),
                "icon_data should be rejected: {bad}"
            );
        }
    }

    #[test]
    fn table_row_events_leave_through_released_extension_case() {
        for (event, kind) in [
            (ViewEvent::TableSelect { row: 51 }, "table-select"),
            (ViewEvent::TableActivate { row: 51 }, "table-activate"),
        ] {
            let wit_vt::ViewEvent::Other(extension) = event_to_wit_view(event) else { panic!("other") };
            assert_eq!(extension.kind, kind);
            assert_eq!(extension.data, r#"{"row":51}"#);
        }
    }

    #[test]
    fn a_java_classes_redefined_event_leaves_through_other() {
        let event = WorkbenchEvent::JavaClassesRedefined(crate::JavaClassesRedefined {
            session: "3".into(),
            config: Some("orders-service".into()),
            classes: vec!["com.x.App".into(), "com.x.App$Inner".into()],
            error: None,
        });
        let wit_events::Event::Other(extension) = event_to_wit(event) else { panic!("other") };
        assert_eq!(extension.kind, "java-classes-redefined");
        assert_eq!(
            extension.data,
            r#"{"session":"3","config":"orders-service","classes":["com.x.App","com.x.App$Inner"],"error":null}"#
        );
    }

    #[test]
    fn host_call_trace_tracks_slowest_and_last_calls() {
        let mut trace = HostCallTrace::default();
        assert_eq!(trace.count, 0);
        assert_eq!(trace.total, Duration::ZERO);
        assert_eq!(trace.slowest, None);
        assert_eq!(trace.last, None);

        trace.record("settings.get", Duration::from_millis(2));
        trace.record("storage.set", Duration::from_millis(4_900));
        trace.record("views.post-message", Duration::from_millis(15));

        assert_eq!(trace.count, 3);
        assert_eq!(trace.total, Duration::from_millis(4_917));
        assert_eq!(trace.slowest, Some(("storage.set", Duration::from_millis(4_900))));
        assert_eq!(trace.last, Some(("views.post-message", Duration::from_millis(15))));

        let mut second = HostCallTrace::default();
        second.record("project.read-file", Duration::from_millis(20));
        trace.merge(second);
        assert_eq!(trace.count, 4);
        assert_eq!(trace.total, Duration::from_millis(4_937));
        assert_eq!(trace.slowest, Some(("storage.set", Duration::from_millis(4_900))));
        assert_eq!(trace.last, Some(("project.read-file", Duration::from_millis(20))));
    }

    #[test]
    fn soft_budget_log_throttle_limits_per_call_kind_for_a_minute() {
        let throttle = SoftBudgetLogThrottle::default();
        let t0 = Instant::now();

        assert_eq!(throttle.allow("code-actions", t0), Some(0));
        assert_eq!(throttle.allow("code-actions", t0 + Duration::from_millis(20)), None);
        assert_eq!(throttle.allow("code-actions", t0 + Duration::from_millis(59_999)), None);

        // Other call kinds on the same plugin still log immediately.
        assert_eq!(throttle.allow("completion", t0 + Duration::from_millis(30)), Some(0));
        assert_eq!(throttle.allow("completion", t0 + Duration::from_secs(1)), None);

        // Once a minute has passed, the next drop logs again with the suppressed count.
        assert_eq!(throttle.allow("code-actions", t0 + Duration::from_secs(60)), Some(2));
        assert_eq!(throttle.allow("code-actions", t0 + Duration::from_secs(61)), None);
        assert_eq!(throttle.allow("code-actions", t0 + Duration::from_secs(120)), Some(1));
    }

    #[cfg(windows)]
    #[test]
    fn provider_and_resolved_action_paths_match_ipc_events() {
        for (path, expected) in [
            (r"C:\project\Example.java", "C:/project/Example.java"),
            (r"\\?\C:\project\Example.java", "C:/project/Example.java"),
            (r"\\server\share\Example.java", "//server/share/Example.java"),
        ] {
            let doc = ProviderDocument { path: path.into(), ..Default::default() };
            assert_eq!(doc_to_wit(&doc).path, expected);
            let action = CodeAction {
                title: "Fix".into(),
                kind: None,
                preferred: false,
                edits: vec![(path.into(), Vec::new())],
                operations: Vec::new(),
                open: None,
                data: None,
                file_action: false,
            };
            assert_eq!(code_action_to_wit(&action).edits[0].path, expected);
        }
    }

    fn ext(kind: &str) -> wit_types::Extension {
        wit_types::Extension { kind: kind.into(), data: "{}".into() }
    }

    #[test]
    fn bodies_and_fields_of_a_newer_api_degrade() {
        let view = |body| wit_vt::View { toolbar: Vec::new(), body, status: None };
        let shown = view_from_wit(view(wit_vt::Body::Other(ext("markdown"))));
        assert_eq!(shown.body, ViewBody::Message("This view needs a newer version of OpenIDEA (markdown).".into()));
        let field = |key: &str, value| wit_vt::Field { key: key.into(), label: key.into(), value };
        let form = view_from_wit(view(wit_vt::Body::Form(vec![
            field("color", wit_vt::FieldValue::Other(ext("color"))),
            field("name", wit_vt::FieldValue::Text("n".into())),
        ])));
        let ViewBody::Form(fields) = form.body else { panic!("a form") };
        assert_eq!(fields.iter().map(|f| f.key.as_str()).collect::<Vec<_>>(), ["name"], "unknown fields are left out");
    }

    #[test]
    fn a_sortable_table_arrives_through_other() {
        let view = |data: &str| wit_vt::View {
            toolbar: Vec::new(),
            body: wit_vt::Body::Other(wit_types::Extension { kind: "table".into(), data: data.into() }),
            status: None,
        };
        let shown = view_from_wit(view(
            r#"{"columns":["ext","files"],"totalRows":3,"firstRow":1,"rows":[["rs","2"],["md","1"]],
                "editable":false,"sort":{"column":1,"descending":true}}"#,
        ));
        let ViewBody::Table(t) = shown.body else { panic!("{shown:?}") };
        assert_eq!(t.columns, ["ext".to_owned(), "files".into()]);
        assert_eq!((t.total_rows, t.first_row, t.editable), (3, 1, false));
        assert!(t.sortable, "a `table` through `other` opts the headers in");
        assert_eq!(t.sort, Some(TableSort { column: 1, descending: true }));

        // No sort yet: still clickable headers, just no arrow.
        let fresh = view_from_wit(view(
            r#"{"columns":["a"],"totalRows":0,"firstRow":0,"rows":[],"editable":false,"sort":null}"#,
        ));
        let ViewBody::Table(t) = fresh.body else { panic!("{fresh:?}") };
        assert!(t.sortable);
        assert_eq!(t.sort, None);

        // Broken JSON degrades like any body the host doesn't know.
        let broken = view_from_wit(view("{not json"));
        assert!(matches!(broken.body, ViewBody::Message(_)), "{broken:?}");
    }

    #[test]
    fn a_sort_click_leaves_as_an_other_extension() {
        let wit = event_to_wit_view(ViewEvent::Sort { column: 2, descending: true });
        let wit_vt::ViewEvent::Other(e) = wit else { panic!("{wit:?}") };
        assert_eq!((e.kind.as_str(), e.data.as_str()), ("sort", r#"{"column":2,"descending":true}"#));
    }

    #[test]
    fn local_host_stalls_and_process_suspension_extend_deadline_without_double_counting() {
        let base = Instant::now();
        let mut deadline = base + Duration::from_secs(5);
        let mut allowance = MAX_HOST_STALL;
        let suspended = AtomicU64::new(0);
        let mut seen = 0u64;

        // A 10.2s local host stall (such as throttled storage.get / storage.set) refunds time past
        // PROMPT_LOOKUP without exhausting the 15s MAX_HOST_STALL cap.
        let credited = credit_local_host_stall(
            &mut deadline,
            &mut allowance,
            &suspended,
            &mut seen,
            Duration::from_millis(10_200),
        );
        assert_eq!(credited, Duration::from_millis(10_180));
        assert_eq!(deadline, base + Duration::from_millis(15_180));
        assert_eq!(allowance, MAX_HOST_STALL - Duration::from_millis(10_180));

        // Process-wide suspension advances the deadline once without consuming stall_allowance.
        let before_suspend = deadline;
        let allowance_before_suspend = allowance;
        suspended.fetch_add(3_500, Ordering::Relaxed);
        assert_eq!(advance_deadline_for_suspension(&mut deadline, &suspended, &mut seen), Duration::from_millis(3_500));
        assert_eq!(deadline, before_suspend + Duration::from_millis(3_500));
        assert_eq!(advance_deadline_for_suspension(&mut deadline, &suspended, &mut seen), Duration::ZERO);
        assert_eq!(allowance, allowance_before_suspend);

        // Simultaneous 3s suspension during a 4s local host call credits 3s suspension + 980ms I/O stall
        // rather than double-counting the 3s freeze against stall_allowance.
        let before_combined = deadline;
        let allowance_before_combined = allowance;
        suspended.fetch_add(3_000, Ordering::Relaxed);
        let credited =
            credit_local_host_stall(&mut deadline, &mut allowance, &suspended, &mut seen, Duration::from_millis(4_000));
        assert_eq!(credited, Duration::from_millis(3_980));
        assert_eq!(deadline, before_combined + Duration::from_millis(3_980));
        assert_eq!(allowance, allowance_before_combined - Duration::from_millis(980));
    }
}

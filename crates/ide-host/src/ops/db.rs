//! Database commands shared by the desktop shell's IPC commands and the
//! remote server ([`crate::rpc`]). `db_export_file` stays in the desktop
//! shell: its path comes from a local save dialog, so the export must land
//! on the user's machine, not the side the project runs on.
use super::{Channel, blocking};
use crate::Host;
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, RequestId};
use ide_db::split::SqlStatement;
use ide_db::workspace::WorkspaceJoinPlan;
use ide_db::{
    CompletionModel, ConsoleId, DataSource, Databases, DbObjectKind, DbRowEdit, DbSourceFolder, DbTransactionOutcome,
    DbVisibilityChange, HistoryEntry, PlanNode, QueryResult, SchemaObjects, ServerObjects, SortKey, TableDetails,
    TableElements, TableGrant, TableInfo, TablePage, TableSize,
};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeSet, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

#[command(trust = trusted)]
pub async fn db_workspace_join(
    host: &Host,
    window: &str,
    request: RequestId,
    driver: String,
    plan: WorkspaceJoinPlan,
) -> IdeResult<QueryResult> {
    let cancel = host.begin_project_request(window, request);
    let result = async {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let db = host.project(window)?.db.clone();
        db.workspace_join(&driver, plan, &cancel).await
    }
    .await;
    host.end_request(request);
    result
}

/// One statement of a console run.
#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbStatementOutcome")]
pub struct StatementOutcome {
    pub statement: SqlStatement,
    pub result: Option<QueryResult>,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ExecutionEvent {
    Prepared { total: u32 },
    Started { index: u32 },
    Completed { index: u32, outcome: StatementOutcome },
    Done { error: Option<IdeError> },
}

/// Maximum characters of a file-script statement echoed back over IPC for Output logging.
const FILE_STATEMENT_PREVIEW_CHARS: usize = 512;

fn truncate_statement_preview(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => format!("{}…", &text[..byte_idx]),
        None => text.to_owned(),
    }
}

fn cap_outcome_sql(outcome: &mut StatementOutcome) {
    outcome.statement.text = truncate_statement_preview(&outcome.statement.text, FILE_STATEMENT_PREVIEW_CHARS);
    if let Some(ref mut result) = outcome.result {
        result.statement = truncate_statement_preview(&result.statement, FILE_STATEMENT_PREVIEW_CHARS);
    }
}

#[command(trust = trusted)]
pub fn db_approve_ducklake_source(host: &Host, window: &str, source: DataSource) -> IdeResult<()> {
    host.project(window)?.db.approve_ducklake_source(&source)
}

#[command(trust = trusted)]
pub fn db_approve_jdbc_source(host: &Host, window: &str, source: DataSource) -> IdeResult<()> {
    host.project(window)?.db.approve_jdbc_source(&source)
}

#[command(trust = trusted)]
pub async fn db_jdbc_driver_classes(host: &Host, window: &str, jars: Vec<String>) -> IdeResult<Vec<String>> {
    host.project(window)?;
    tokio::task::spawn_blocking(move || ide_db::jdbc_driver_classes(&jars))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub fn db_jdbc_drivers(host: &Host, window: &str) -> IdeResult<Vec<ide_db::DbJdbcDriver>> {
    host.project(window)?.db.jdbc_drivers()
}

#[command(trust = trusted)]
pub fn db_save_jdbc_driver(host: &Host, window: &str, driver: ide_db::DbJdbcDriver) -> IdeResult<()> {
    host.project(window)?.db.save_jdbc_driver(driver)
}

#[command(trust = trusted)]
pub fn db_remove_jdbc_driver(host: &Host, window: &str, id: String) -> IdeResult<()> {
    host.project(window)?.db.remove_jdbc_driver(&id)
}

#[command(trust = trusted)]
pub fn db_sources(host: &Host, window: &str) -> IdeResult<Vec<DataSource>> {
    // The data sources configured for the project (the tree's roots).
    let sources = host.project(window)?.db.sources()?;
    schedule_jetbrains_console_import(host, &sources);
    Ok(sources)
}

#[command(trust = trusted)]
pub fn db_skipped_sources(host: &Host, window: &str) -> IdeResult<Vec<ide_db::source::DbSkippedSource>> {
    // Data sources in the files that this version has no driver for (`db_sources` leaves them out).
    Ok(host.project(window)?.db.skipped_sources())
}

#[command(trust = trusted)]
pub async fn db_save_sources(host: &Host, window: &str, sources: Vec<DataSource>) -> IdeResult<()> {
    // Replaces the project's data sources with `sources`.
    let db = host.project(window)?.db.clone();
    let ids: Vec<String> = sources.iter().map(|s| s.id.clone()).collect();
    db.save_sources(sources).await?;
    if ids.iter().any(|id| jetbrains_uuid(id).is_some()) {
        let data_dir = host.data_dir.clone();
        if let Ok(imported) = host.blocking(move || Ok(import_jetbrains_consoles_best_effort(&data_dir, &ids))).await {
            emit_imported_consoles(host, imported);
        }
    }
    sources_changed(host, window)
}

#[command(trust = trusted)]
pub async fn db_create_ducklake(host: &Host, window: &str, jdbc_driver: String, directory: String) -> IdeResult<()> {
    let db = host.project(window)?.db.clone();
    db.create_ducklake(&jdbc_driver, &directory).await
}

#[command(trust = trusted)]
pub fn db_source_folders(host: &Host, window: &str) -> IdeResult<Vec<DbSourceFolder>> {
    // The project's folders and the app-wide folders of global data sources.
    host.project(window)?.db.source_folders()
}

#[command(trust = trusted)]
pub fn db_save_source_folders(host: &Host, window: &str, folders: Vec<DbSourceFolder>) -> IdeResult<()> {
    // Replaces the folders; folders grouping global data sources are shared by every project.
    host.project(window)?.db.save_source_folders(&folders)?;
    for project in host.projects() {
        project.sink.emit(ide_core::IdeEvent::DbSourcesChanged);
    }
    Ok(())
}

#[command(trust = trusted)]
pub async fn db_save_source_visibility(
    host: &Host,
    window: &str,
    id: String,
    available: Vec<String>,
    change: DbVisibilityChange,
) -> IdeResult<()> {
    let db = host.project(window)?.db.clone();
    tokio::task::spawn_blocking(move || db.save_source_visibility(&id, &available, change))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
    sources_changed(host, window)
}

fn sources_changed(host: &Host, window: &str) -> IdeResult<()> {
    let root = host.project(window)?.root.clone();
    for project in host.projects().into_iter().filter(|p| p.root == root) {
        project.sink.emit(ide_core::IdeEvent::DbSourcesChanged);
    }
    Ok(())
}

#[command(trust = trusted)]
pub async fn db_set_password(
    host: &Host,
    window: &str,
    id: String,
    password: Option<String>,
    save: bool,
) -> IdeResult<()> {
    // Remembers the password of data source `id` for the session, and in the OS
    // saved passwords when `save` (`None` forgets it).
    let db = host.project(window)?.db.clone();
    db.set_password(&id, password, save).await
}

#[command(trust = trusted)]
pub async fn db_test(
    host: &Host,
    window: &str,
    source: DataSource,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> IdeResult<String> {
    // Test Connection: connects with unsaved settings and returns the server version.
    let db = host.project(window)?.db.clone();
    db.test(&source, password, ssh_secret).await
}

/// The names for the Database field, read with a login that Test Connection just accepted.
#[command(trust = trusted)]
pub async fn db_database_names(
    host: &Host,
    window: &str,
    request: RequestId,
    source: DataSource,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> IdeResult<Vec<String>> {
    let db = host.project(window)?.db.clone();
    let cancel = host.begin_project_request(window, request);
    let result = db.database_names(&source, password, ssh_secret, &cancel).await;
    host.end_request(request);
    result
}

/// Data Source › SSH/SSL › Test SSH Tunnel.
#[command(trust = trusted)]
pub async fn db_test_tunnel(
    host: &Host,
    window: &str,
    source: DataSource,
    ssh_secret: Option<String>,
) -> IdeResult<String> {
    // Checks the SSH tunnel of `source` alone: SSH login and the SSH host reaching the database.
    let db = host.project(window)?.db.clone();
    db.test_tunnel(&source, ssh_secret).await
}

#[command(trust = trusted)]
pub async fn db_set_ssh_secret(
    host: &Host,
    window: &str,
    id: String,
    secret: Option<String>,
    save: bool,
) -> IdeResult<()> {
    // Remembers the SSH password / key passphrase of a data source (see `db_set_password`).
    let db = host.project(window)?.db.clone();
    db.set_ssh_secret(&id, secret, save).await
}

#[command(trust = trusted)]
pub async fn db_trust_ssh_host(host: &Host, window: &str, id: String) -> IdeResult<()> {
    // Trusts the SSH host key that made the last connection of `id` fail with
    // "Unknown SSH host key" (records it in `~/.ssh/known_hosts`).
    let db = host.project(window)?.db.clone();
    db.trust_ssh_host(&id).await
}

/// Whether agents may query `source` though the IDE can't verify that its session is read-only.
#[command(trust = trusted)]
pub fn db_agent_queries(host: &Host, window: &str, source: DataSource) -> IdeResult<bool> {
    Ok(host.project(window)?.db.agent_queries_allowed(&source))
}

/// The user's choice in the data source dialog; kept on this machine, not in the data source.
#[command(trust = trusted)]
pub fn db_set_agent_queries(host: &Host, window: &str, source: DataSource, allow: bool) -> IdeResult<()> {
    host.project(window)?.db.allow_agent_queries(&source, allow)
}

#[command(trust = trusted)]
pub fn db_connected(host: &Host, window: &str) -> IdeResult<Vec<String>> {
    // The data sources with an open connection.
    Ok(host.project(window)?.db.connected())
}

#[command(trust = trusted)]
pub fn db_unencrypted(host: &Host, window: &str) -> IdeResult<Vec<String>> {
    // The connected data sources that SSL mode Prefer left without TLS, because its handshake failed.
    Ok(host.project(window)?.db.unencrypted())
}

#[command(trust = trusted)]
pub async fn db_connect(host: &Host, window: &str, id: String) -> IdeResult<()> {
    // Connects (fails with `permissionDenied` when the password is missing or wrong).
    let db = host.project(window)?.db.clone();
    db.pool(&id).await.map(|_| ())
}

#[command(trust = trusted)]
pub async fn db_set_manual_commit(host: &Host, window: &str, id: String, manual: bool) -> IdeResult<()> {
    // Switches a data source between auto-commit and manual commit (leaving
    // manual mode rolls back what was not committed).
    let db = host.project(window)?.db.clone();
    db.set_manual_commit(&id, manual).await
}

#[command(trust = trusted)]
pub async fn db_finish_transaction(
    host: &Host,
    window: &str,
    id: String,
    commit: bool,
) -> IdeResult<DbTransactionOutcome> {
    // Commits or rolls back the open transaction of a manual-commit data source.
    let db = host.project(window)?.db.clone();
    db.finish_transaction(&id, commit).await
}

#[command(trust = trusted)]
pub async fn db_set_console_manual_commit(
    host: &Host,
    window: &str,
    id: String,
    console: String,
    manual: bool,
) -> IdeResult<bool> {
    host.project(window)?.db.set_postgres_console_manual(&id, ConsoleId::new(window, &console), manual).await
}

#[command(trust = trusted)]
pub async fn db_finish_console_transaction(
    host: &Host,
    window: &str,
    id: String,
    console: String,
    commit: bool,
) -> IdeResult<DbTransactionOutcome> {
    host.project(window)?.db.finish_postgres_console_transaction(&id, ConsoleId::new(window, &console), commit).await
}

#[command(trust = trusted)]
pub async fn db_disconnect(host: &Host, window: &str, id: String, whole_source: Option<bool>) -> IdeResult<()> {
    // A source-level Deactivate includes databases still opening in the background.
    let db = host.project(window)?.db.clone();
    let (source, database) = ide_db::split_target(&id);
    if whole_source == Some(true) && database.is_none() {
        db.disconnect_source(source).await;
    } else {
        db.disconnect(&id).await;
    }
    Ok(())
}

#[command(trust = trusted)]
pub async fn db_create_database(
    host: &Host,
    window: &str,
    id: String,
    template: String,
    statement: String,
) -> IdeResult<()> {
    // Creates a database on the server of data source `id` with `statement`, copied from `template` (New › Database).
    let db = host.project(window)?.db.clone();
    db.create_database(&id, &template, &statement).await
}

#[command(trust = trusted)]
pub async fn db_drop_database(
    host: &Host,
    window: &str,
    id: String,
    database: String,
    statement: String,
) -> IdeResult<()> {
    // Drops `database` of the server of data source `id` with `statement` (Drop… on a database node).
    let db = host.project(window)?.db.clone();
    db.drop_database(&id, &database, &statement).await
}

#[command(trust = trusted)]
pub async fn db_databases(host: &Host, window: &str, id: String) -> IdeResult<Databases> {
    // Databases of the server of data source `id` (PostgreSQL); connect to one as `<id>:<database>`.
    let db = host.project(window)?.db.clone();
    db.databases(&id).await
}

#[command(trust = trusted)]
pub async fn db_database_catalog(
    host: &Host,
    window: &str,
    id: String,
    database: String,
) -> IdeResult<Vec<ide_db::CatalogSchema>> {
    // The schemas of `database` of Snowflake data source `id` with their tables and views.
    let db = host.project(window)?.db.clone();
    db.database_catalog(&id, &database).await
}

#[command(trust = trusted)]
pub async fn db_saved_catalog(host: &Host, window: &str, id: String) -> IdeResult<Option<ide_db::SourceCatalog>> {
    // What earlier introspection of data source `id` saved; the data source is not connected to.
    let db = host.project(window)?.db.clone();
    db.saved_catalog(&id).await
}

#[command(trust = trusted)]
pub async fn db_retain_catalog(host: &Host, window: &str, id: String, databases: Vec<String>) -> IdeResult<()> {
    // Drops the saved databases of data source `id` that are not in `databases` any more.
    let db = host.project(window)?.db.clone();
    db.retain_catalog(&id, databases).await
}

#[command(trust = trusted)]
pub async fn db_session_context(host: &Host, window: &str, id: String) -> IdeResult<ide_db::SessionContext> {
    // The warehouse and role of the Snowflake session of data source `id`, and what it may switch to.
    let db = host.project(window)?.db.clone();
    db.session_context(&id).await
}

#[command(trust = trusted)]
pub async fn db_schemas(host: &Host, window: &str, id: String) -> IdeResult<Vec<String>> {
    // The schemas of data source `id`.
    let db = host.project(window)?.db.clone();
    db.schemas(&id).await
}

#[command(trust = trusted)]
pub async fn db_tables(host: &Host, window: &str, id: String, schema: String) -> IdeResult<Vec<TableInfo>> {
    // The tables and views of `schema`.
    let db = host.project(window)?.db.clone();
    db.tables(&id, &schema).await
}

#[command(trust = trusted)]
pub async fn db_table_sizes(host: &Host, window: &str, id: String, schema: String) -> IdeResult<Vec<TableSize>> {
    let db = host.project(window)?.db.clone();
    db.connected_table_sizes(&id, &schema).await
}

#[command(trust = trusted)]
pub async fn db_table_details(
    host: &Host,
    window: &str,
    id: String,
    schema: String,
    table: String,
) -> IdeResult<TableDetails> {
    // Columns, keys and indexes of `table`.
    let db = host.project(window)?.db.clone();
    db.table_details(&id, &schema, &table).await
}

#[command(trust = trusted)]
pub async fn db_table_elements(host: &Host, window: &str, id: String, schema: String) -> IdeResult<Vec<TableElements>> {
    // The keys, indexes, checks and triggers of every table of `schema`.
    let db = host.project(window)?.db.clone();
    db.table_elements(&id, &schema).await
}

#[command(trust = trusted)]
pub async fn db_catalog_table_details(
    host: &Host,
    window: &str,
    id: String,
    catalog: String,
    schema: String,
    table: String,
) -> IdeResult<TableDetails> {
    // Columns and keys in an attached DuckDB catalog on the source session.
    let db = host.project(window)?.db.clone();
    db.catalog_table_details(&id, &catalog, &schema, &table).await
}

#[command(trust = trusted)]
pub async fn db_table_grants(
    host: &Host,
    window: &str,
    id: String,
    schema: String,
    table: String,
) -> IdeResult<Vec<TableGrant>> {
    // Who may read or change `table` (PostgreSQL and MySQL; empty elsewhere).
    let db = host.project(window)?.db.clone();
    db.table_grants(&id, &schema, &table).await
}

#[command(trust = trusted)]
pub async fn db_ddl(host: &Host, window: &str, id: String, schema: String, table: String) -> IdeResult<String> {
    // The DDL of table or view `table` (Go to DDL, Generate DDL).
    let db = host.project(window)?.db.clone();
    db.ddl(&id, &schema, &table).await
}

#[command(trust = trusted)]
pub async fn db_schema_objects(host: &Host, window: &str, id: String, schema: String) -> IdeResult<SchemaObjects> {
    // The routines and sequences of `schema` (the tree's `routines` / `sequences`).
    let db = host.project(window)?.db.clone();
    db.schema_objects(&id, &schema).await
}

#[command(trust = trusted)]
pub async fn db_server_objects(host: &Host, window: &str, id: String) -> IdeResult<ServerObjects> {
    // The roles, extensions and other objects of target `id` that belong to no schema.
    let db = host.project(window)?.db.clone();
    db.server_objects(&id).await
}

#[command(trust = trusted)]
pub async fn db_object_ddl(
    host: &Host,
    window: &str,
    id: String,
    schema: String,
    kind: DbObjectKind,
    name: String,
) -> IdeResult<String> {
    // The definition of a routine, trigger or sequence (Go to DDL, Quick Documentation).
    let db = host.project(window)?.db.clone();
    db.object_ddl(&id, &schema, kind, &name).await
}

fn console_request<'a>(
    host: &Host,
    window: &'a str,
    request: RequestId,
    path: Option<&'a str>,
    manual: Option<bool>,
) -> IdeResult<(CancellationToken, Option<ConsoleId<'a>>)> {
    match path {
        Some(path) => Ok((
            host.begin_project_request(window, request),
            Some(ConsoleId::new(window, path).expecting_manual(manual)),
        )),
        None if manual.is_some() => Err(IdeError::invalid("Console transaction mode requires a console")),
        None => Ok((host.begin_request(request), None)),
    }
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_explain(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    statement: String,
    schema: Option<String>,
    #[default] console: Option<String>,
    #[default] console_manual: Option<bool>,
) -> IdeResult<Vec<PlanNode>> {
    // Explain Plan: the execution plan of `statement` on `id`, without running it.
    let db = host.project(window)?.db.clone();
    let (cancel, console) = console_request(host, window, request, console.as_deref(), console_manual)?;
    let result = db.explain_in_console(&id, &statement, &cancel, schema.as_deref(), console).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn db_history(host: &Host, window: &str, id: String) -> IdeResult<Vec<HistoryEntry>> {
    // The statements data source `id` ran, newest first (Browse Query History).
    let db = host.project(window)?.db.clone();
    db.history(&id).await
}

#[command(trust = trusted)]
pub async fn db_remove_history(host: &Host, window: &str, id: String, texts: Option<Vec<String>>) -> IdeResult<()> {
    // Removes statements from the query history of `id` (`None`: all of them).
    let db = host.project(window)?.db.clone();
    db.remove_history(&id, texts).await
}

#[command(trust = trusted)]
pub async fn db_completion(host: &Host, window: &str, id: String) -> IdeResult<CompletionModel> {
    // Tables, columns and foreign keys for SQL completion.
    let db = host.project(window)?.db.clone();
    db.completion(&id).await
}

#[command(trust = trusted)]
pub async fn db_statements(
    host: &Host,
    window: &str,
    id: String,
    text: String,
    from: u32,
    to: u32,
    // Preview passes an id so a newer caret move can stop this split; a run may omit it.
    #[default] request: Option<RequestId>,
) -> IdeResult<Vec<SqlStatement>> {
    // Statements a console runs: the selection's (`from < to`) or the one at the caret (`from`).
    let source = host.project(window)?.db.source(&id)?;
    let driver = source.driver;
    let duckdb = ide_db::is_duckdb(&source);
    let cancel = request.map(|request| host.begin_project_read_request(window, request));
    let result = blocking(move || {
        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        Ok(if from < to {
            ide_db::split::statements_in_until_for(&text, from, to, driver, duckdb, cancel.as_ref())?
        } else {
            ide_db::split::statement_at_until_for(&text, from, driver, duckdb, cancel.as_ref())?.into_iter().collect()
        })
    })
    .await;
    if let Some(request) = request {
        host.end_request(request);
    }
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_execute(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    statements: Vec<SqlStatement>,
    // Clients before pagination send no `skip`.
    #[default] skip: u32,
    max_rows: u32,
    schema: Option<String>,
    // Cells longer than this many UTF-16 units come back cut (`truncated` lists them); none: whole.
    #[default] cell_limit: Option<u32>,
    #[default] console: Option<String>,
    #[default] console_manual: Option<bool>,
) -> IdeResult<Vec<StatementOutcome>> {
    let mut outcomes = Vec::new();
    let limits = Limits { skip, max_rows, cell_limit, cursor: false };
    execute_statements(
        host,
        window,
        request,
        &id,
        statements,
        limits,
        schema.as_deref(),
        console.as_deref(),
        console_manual,
        None,
        |event| {
            if let ExecutionEvent::Completed { outcome, .. } = event {
                outcomes.push(outcome);
            }
            Ok(())
        },
    )
    .await?;
    Ok(outcomes)
}

/// An All-rows page read in one cursor snapshot. The first chunk starts the cursor for `cursor`
/// (the load's first request id, unique within the window); later chunks continue it.
#[derive(Clone, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DbExecuteCursorRequest {
    pub request: RequestId,
    pub id: String,
    pub statements: Vec<SqlStatement>,
    #[serde(default)]
    pub skip: u32,
    pub max_rows: u32,
    pub schema: Option<String>,
    #[serde(default)]
    pub cell_limit: Option<u32>,
    #[serde(default)]
    pub console: Option<String>,
    #[serde(default)]
    pub console_manual: Option<bool>,
    pub cursor: String,
}

/// Executes one All-rows chunk, holding its read-only result in a cursor across chunks.
#[command(trust = trusted)]
pub async fn db_execute_cursor(
    host: &Host,
    window: &str,
    input: DbExecuteCursorRequest,
) -> IdeResult<Vec<StatementOutcome>> {
    let mut outcomes = Vec::new();
    let limits = Limits { skip: input.skip, max_rows: input.max_rows, cell_limit: input.cell_limit, cursor: true };
    let cursor_load = format!("{window}:{}", input.cursor);
    execute_statements(
        host,
        window,
        input.request,
        &input.id,
        input.statements,
        limits,
        input.schema.as_deref(),
        input.console.as_deref(),
        input.console_manual,
        Some(&cursor_load),
        |event| {
            if let ExecutionEvent::Completed { outcome, .. } = event {
                outcomes.push(outcome);
            }
            Ok(())
        },
    )
    .await?;
    Ok(outcomes)
}

/// Row `row` (from 0) of the result of `statement`, whole: what a page of a run with a
/// `cell_limit` shows cut short.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_result_row(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    statement: SqlStatement,
    row: u32,
    schema: Option<String>,
    #[default] console: Option<String>,
    #[default] console_manual: Option<bool>,
) -> IdeResult<QueryResult> {
    let db = host.project(window)?.db.clone();
    let (cancel, console) = console_request(host, window, request, console.as_deref(), console_manual)?;
    let result = db.read_console_row(&id, &statement.text, row as usize, &cancel, schema.as_deref(), console).await;
    host.end_request(request);
    result
}

/// Closes what the pages of a result keep open on the server (its result tab was closed).
#[command(trust = trusted)]
pub fn db_release_result(
    host: &Host,
    window: &str,
    id: String,
    statement: String,
    schema: Option<String>,
    #[default] console: Option<String>,
    #[default] cursor_load: Option<String>,
) -> IdeResult<()> {
    let console = console.as_deref().map(|path| ConsoleId::new(window, path));
    let cursor_load = cursor_load.map(|load| format!("{window}:{load}"));
    host.project(window)?.db.release_console_result(
        &id,
        &statement,
        schema.as_deref(),
        console,
        cursor_load.as_deref(),
    );
    Ok(())
}

/// Closes the cursor of one All-rows load (a cancelled/closed result or table view).
#[command(trust = trusted)]
pub fn db_release_cursor(host: &Host, window: &str, load: String) -> IdeResult<()> {
    let load = format!("{window}:{load}");
    host.project(window)?.db.release_load(&load);
    Ok(())
}

#[command(trust = trusted)]
pub async fn db_release_console(
    host: &Host,
    window: &str,
    console: String,
    #[default] id: Option<String>,
) -> IdeResult<()> {
    host.project(window)?.db.release_target_console(ConsoleId::new(window, &console), id.as_deref()).await
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_execute_stream(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    statements: Vec<SqlStatement>,
    max_rows: u32,
    schema: Option<String>,
    #[default] cell_limit: Option<u32>,
    on_progress: Channel<ExecutionEvent>,
    #[default] console: Option<String>,
    #[default] console_manual: Option<bool>,
) -> IdeResult<()> {
    let limits = Limits { skip: 0, max_rows, cell_limit, cursor: false };
    let result = execute_statements(
        host,
        window,
        request,
        &id,
        statements,
        limits,
        schema.as_deref(),
        console.as_deref(),
        console_manual,
        None,
        |event| on_progress.send(event),
    )
    .await;
    // The invocation reply can reach the viewer before a large result frame.
    on_progress.send(ExecutionEvent::Done { error: result.err() })
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_execute_file_stream(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    path: PathBuf,
    max_rows: u32,
    schema: Option<String>,
    #[default] cell_limit: Option<u32>,
    on_progress: Channel<ExecutionEvent>,
) -> IdeResult<()> {
    let cancel = host.begin_request(request);
    let limits = Limits { skip: 0, max_rows, cell_limit, cursor: false };
    let result = async {
        let project = host.project(window)?;
        let source = project.db.source(&id)?;
        let driver = source.driver;
        let duckdb = ide_db::is_duckdb(&source);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let statements = {
            let project = project.clone();
            let path = path.clone();
            host.blocking(move || {
                let text = project.text_of(&path)?;
                Ok(ide_db::split::split_for(&text, driver, duckdb))
            })
            .await?
        };
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        on_progress.send(ExecutionEvent::Prepared { total: statements.len() as u32 })?;
        let run = format!("\0script {request}");
        let script = script_console(window, &run, statements.len() > 1);
        execute_statements_with_cancel(
            &project.db,
            &cancel,
            &id,
            statements,
            limits,
            schema.as_deref(),
            None,
            script,
            None,
            |mut event| {
                if let ExecutionEvent::Completed { ref mut outcome, .. } = event {
                    cap_outcome_sql(outcome);
                }
                on_progress.send(event)
            },
        )
        .await
    }
    .await;
    host.end_request(request);
    on_progress.send(ExecutionEvent::Done { error: result.err() })
}

/// What a run of statements returns of each result.
#[derive(Clone, Copy)]
struct Limits {
    skip: u32,
    max_rows: u32,
    cell_limit: Option<u32>,
    cursor: bool,
}

fn script_console<'a>(window: &'a str, run: &'a str, active: bool) -> Option<ConsoleId<'a>> {
    active.then(|| ConsoleId::script(window, run))
}

/// Runs in order on one request and stops on cancellation or the first error.
#[allow(clippy::too_many_arguments)]
async fn execute_statements(
    host: &Host,
    window: &str,
    request: RequestId,
    id: &str,
    statements: Vec<SqlStatement>,
    limits: Limits,
    schema: Option<&str>,
    console: Option<&str>,
    console_manual: Option<bool>,
    cursor_load: Option<&str>,
    emit: impl FnMut(ExecutionEvent) -> IdeResult<()>,
) -> IdeResult<()> {
    let db = host.project(window)?.db.clone();
    let (cancel, console) = console_request(host, window, request, console, console_manual)?;
    // Without a console, several statements still share one connection and its session: what one
    // sets, locks or begins holds for the next, and none of it is left on the pool afterwards.
    let run = format!("\0script {request}");
    let script = script_console(window, &run, console.is_none() && statements.len() > 1);
    let result = execute_statements_with_cancel(
        &db,
        &cancel,
        id,
        statements,
        limits,
        schema,
        console,
        script,
        cursor_load,
        emit,
    )
    .await;
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
async fn execute_statements_with_cancel(
    db: &ide_db::DbManager,
    cancel: &CancellationToken,
    id: &str,
    statements: Vec<SqlStatement>,
    Limits { skip, max_rows, cell_limit, cursor }: Limits,
    schema: Option<&str>,
    console: Option<ConsoleId<'_>>,
    script: Option<ConsoleId<'_>>,
    cursor_load: Option<&str>,
    mut emit: impl FnMut(ExecutionEvent) -> IdeResult<()>,
) -> IdeResult<()> {
    let result = async {
        db.validate_console_script(id, &statements, console, cancel).await?;
        for (index, statement) in statements.into_iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            emit(ExecutionEvent::Started { index: index as u32 })?;
            let outcome = match db
                .execute_in_console_cursor(
                    id,
                    &statement.text,
                    skip as usize,
                    max_rows.max(1) as usize,
                    cancel,
                    schema,
                    console.or(script),
                    cursor,
                    cursor_load,
                )
                .await
            {
                Ok(mut result) => {
                    if let Some(limit) = cell_limit {
                        result.cap_cells(limit as usize);
                    }
                    StatementOutcome { statement, result: Some(result), error: None }
                }
                Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
                // The UI may retry a login failure only before any statement has completed.
                Err(e) if e.kind == ide_core::error::ErrorKind::PermissionDenied && index == 0 => return Err(e),
                Err(e) => StatementOutcome { statement, result: None, error: Some(e.message) },
            };
            let failed = outcome.error.is_some();
            emit(ExecutionEvent::Completed { index: index as u32, outcome })?;
            if failed {
                break;
            }
        }
        Ok(())
    }
    .await;
    // Rolls back what the script left open and closes its connection.
    if let Some(script) = script
        && let Err(error) = db.release_target_console(script, Some(id)).await
    {
        tracing::warn!("closing the connection of a script on {id}: {}", error.message);
    }
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_table_page(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    schema: String,
    table: String,
    filter: Option<String>,
    sort: Vec<SortKey>,
    offset: u32,
    limit: u32,
    // Read chunks from one cursor snapshot for this All-rows load id (first request id).
    #[default] cursor: Option<String>,
) -> IdeResult<TablePage> {
    // One page of the rows of `table` (the table editor).
    let db = host.project(window)?.db.clone();
    let cancel = host.begin_request(request);
    let cursor_load = cursor.map(|load| format!("{window}:{load}"));
    let result = if cursor_load.is_some() {
        db.table_cursor_page(
            &id,
            &schema,
            &table,
            filter.as_deref(),
            &sort,
            offset.into(),
            limit.max(1).into(),
            &cancel,
            cursor_load.as_deref(),
        )
        .await
    } else {
        db.table_page(&id, &schema, &table, filter.as_deref(), &sort, offset.into(), limit.max(1).into(), &cancel).await
    };
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn db_catalog_table_page(
    host: &Host,
    window: &str,
    request: RequestId,
    id: String,
    catalog: String,
    schema: String,
    table: String,
    filter: Option<String>,
    sort: Vec<SortKey>,
    offset: u32,
    limit: u32,
) -> IdeResult<TablePage> {
    // One read-only page from the explicit DuckDB catalog on the source session.
    let db = host.project(window)?.db.clone();
    let cancel = host.begin_request(request);
    let result = db
        .catalog_table_page(
            &id,
            &catalog,
            &schema,
            &table,
            filter.as_deref(),
            &sort,
            offset.into(),
            limit.max(1).into(),
            &cancel,
        )
        .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn db_apply_edits(
    host: &Host,
    window: &str,
    id: String,
    schema: String,
    table: String,
    edits: Vec<DbRowEdit>,
) -> IdeResult<f64> {
    // Submits the table editor's changes in one transaction; returns the rows changed.
    let db = host.project(window)?.db.clone();
    Ok(db.apply_edits(&id, &schema, &table, &edits).await? as f64)
}

#[command(trust = trusted)]
pub async fn db_edit_statements(
    host: &Host,
    window: &str,
    id: String,
    schema: String,
    table: String,
    edits: Vec<DbRowEdit>,
) -> IdeResult<Vec<String>> {
    // The statements `db_apply_edits` runs for `edits`, to show them; runs none.
    let db = host.project(window)?.db.clone();
    db.edit_statements(&id, &schema, &table, &edits).await
}

#[command(trust = always)]
pub async fn db_console_path(host: &Host, id: String) -> IdeResult<IpcPath> {
    // The query console file of data source `id` (`<dataDir>/consoles/db/<id>/console.sql`),
    // created on first use. Consoles are files of the project, so a remote
    // window resolves it on the host the project runs on.
    let data_dir = host.data_dir.clone();
    host.blocking(move || {
        let file = console_dir(&data_dir, &id)?.join("console.sql");
        create_empty(&file)?;
        Ok(file.into())
    })
    .await
}

/// The query consoles of data source `id`; `create` adds the next one first.
#[command(trust = always)]
pub async fn db_consoles(host: &Host, id: String, create: bool) -> IdeResult<Vec<IpcPath>> {
    // The default `console.sql`, then `console_1.sql`, `console_2.sql`… in order, followed by
    // any custom-named `.sql` files (renamed or imported from JetBrains).
    // (`create`: DataGrip's New › Query Console).
    let data_dir = host.data_dir.clone();
    host.blocking(move || {
        let dir = console_dir(&data_dir, &id)?;
        let default = dir.join("console.sql");
        let mut numbered: Vec<(u32, PathBuf)> = Vec::new();
        let mut named: Vec<(String, String, PathBuf)> = Vec::new();
        for entry in std::fs::read_dir(&dir)? {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
            if name.eq_ignore_ascii_case("console.sql") {
                continue;
            }
            if let Some(n) =
                name.strip_prefix("console_").and_then(|rest| rest.strip_suffix(".sql")).and_then(|s| s.parse().ok())
            {
                numbered.push((n, path));
            } else if path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("sql"))
                && std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())
            {
                named.push((name.to_ascii_lowercase(), name.to_owned(), path));
            }
        }
        numbered.sort();
        named.sort();
        // The default console comes first; once it exists, the next number.
        if create && !create_empty(&default)? {
            let mut n = numbered.last().map_or(1, |(n, _)| n + 1);
            loop {
                let file = dir.join(format!("console_{n}.sql"));
                // Another call may have taken the number since the directory was read.
                if create_empty(&file)? {
                    numbered.push((n, file));
                    break;
                }
                n += 1;
            }
        }
        let mut out: Vec<IpcPath> = Vec::new();
        if default.exists() {
            out.push(default.into());
        }
        out.extend(numbered.into_iter().map(|(_, p)| p.into()));
        out.extend(named.into_iter().map(|(_, _, p)| p.into()));
        Ok(out)
    })
    .await
}

const JETBRAINS_IMPORTED_FILE: &str = "jetbrains-imported.json";
const MAX_IMPORTED_CONSOLE_BYTES: u64 = 16 * 1024 * 1024;
static JETBRAINS_IMPORT_LOCK: LazyLock<parking_lot::Mutex<()>> = LazyLock::new(|| parking_lot::Mutex::new(()));
static CHECKED_JETBRAINS_CONSOLES: LazyLock<parking_lot::Mutex<HashSet<(PathBuf, String)>>> =
    LazyLock::new(|| parking_lot::Mutex::new(HashSet::new()));

/// Files created or populated while importing JetBrains database consoles.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct JetBrainsConsoleImport {
    pub created: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
}

fn jetbrains_uuid(id: &str) -> Option<String> {
    let raw = id.strip_prefix("jetbrains-")?;
    Some(uuid::Uuid::parse_str(raw).ok()?.hyphenated().to_string())
}

/// Copies existing `.sql` consoles from the user's most recently used JetBrains IDE config folder
/// for each `jetbrains-<uuid>` data source that has not yet been imported.
pub fn import_jetbrains_consoles(data_dir: &Path, ids: &[String]) -> IdeResult<JetBrainsConsoleImport> {
    if !ids.iter().any(|id| jetbrains_uuid(id).is_some()) {
        return Ok(JetBrainsConsoleImport::default());
    }
    let ide_dirs: Vec<PathBuf> =
        crate::plugins::intellij::installed_ide_settings().into_iter().map(|ide| ide.path.0).collect();
    import_jetbrains_consoles_from(data_dir, &ide_dirs, ids)
}

/// Best-effort wrapper around [`import_jetbrains_consoles`] that logs failures instead of blocking
/// data-source saves or loads.
pub fn import_jetbrains_consoles_best_effort(data_dir: &Path, ids: &[String]) -> JetBrainsConsoleImport {
    import_jetbrains_consoles(data_dir, ids).unwrap_or_else(|error| {
        tracing::warn!("JetBrains database console import failed: {error}");
        JetBrainsConsoleImport::default()
    })
}

/// Imports JetBrains database consoles for `ids` from `ide_dirs` (newest / most recently used first).
/// Each UUID is recorded in `<data_dir>/consoles/jetbrains-imported.json` once copied so deleted
/// files are never recreated; existing non-empty files are never overwritten.
pub fn import_jetbrains_consoles_from(
    data_dir: &Path,
    ide_dirs: &[PathBuf],
    ids: &[String],
) -> IdeResult<JetBrainsConsoleImport> {
    let mut uuids = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if let Some(uuid) = jetbrains_uuid(id)
            && seen.insert(uuid.clone())
        {
            uuids.push(uuid);
        }
    }
    if uuids.is_empty() || ide_dirs.is_empty() {
        return Ok(JetBrainsConsoleImport::default());
    }

    let _guard = JETBRAINS_IMPORT_LOCK.lock();
    let consoles_root = data_dir.join("consoles");
    let marker = consoles_root.join(JETBRAINS_IMPORTED_FILE);
    let mut imported: BTreeSet<String> =
        std::fs::read(&marker).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let mut imported_changed = false;
    let mut result = JetBrainsConsoleImport::default();

    for uuid in uuids {
        if imported.contains(&uuid) {
            continue;
        }
        for ide_dir in ide_dirs {
            let src_dir = ide_dir.join("consoles").join("db").join(&uuid);
            if !std::fs::symlink_metadata(&src_dir).is_ok_and(|m| m.is_dir()) {
                continue;
            }
            let mut files = Vec::new();
            let Ok(entries) = std::fs::read_dir(&src_dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("sql")) {
                    continue;
                }
                let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
                if !meta.is_file() || meta.len() > MAX_IMPORTED_CONSOLE_BYTES {
                    continue;
                }
                files.push((entry.file_name(), path, meta.len()));
            }
            if files.is_empty() {
                continue;
            }
            files.sort_by(|a, b| a.0.cmp(&b.0));

            let dest_dir = consoles_root.join("db").join(format!("jetbrains-{uuid}"));
            let dir_existed = match std::fs::symlink_metadata(&dest_dir) {
                Ok(meta) if meta.is_dir() => true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Ok(_) | Err(_) => break,
            };
            std::fs::create_dir_all(&dest_dir)?;

            let mut any_in_dir = false;
            for (file_name, src_path, src_len) in files {
                let dest = dest_dir.join(&file_name);
                match std::fs::symlink_metadata(&dest) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if let Ok(bytes) = std::fs::read(&src_path)
                            && let Ok(mut file) = std::fs::OpenOptions::new().write(true).create_new(true).open(&dest)
                            && file.write_all(&bytes).is_ok()
                        {
                            result.created.push(dest);
                            any_in_dir = true;
                        }
                    }
                    Ok(meta) if meta.is_file() && meta.len() == 0 && src_len > 0 => {
                        if let Ok(bytes) = std::fs::read(&src_path)
                            && std::fs::write(&dest, &bytes).is_ok()
                        {
                            result.modified.push(dest);
                            any_in_dir = true;
                        }
                    }
                    _ => {}
                }
            }
            if !dir_existed && any_in_dir {
                result.created.push(dest_dir);
            }
            imported.insert(uuid.clone());
            imported_changed = true;
            break;
        }
    }

    if imported_changed {
        std::fs::create_dir_all(&consoles_root)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&consoles_root)?;
        serde_json::to_writer(&mut tmp, &imported).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_core::replace::persist(tmp, &marker).map_err(|e| IdeError::internal(e.to_string()))?;
    }
    Ok(result)
}

/// Emits `FsChanged` events to open projects when JetBrains console files were copied.
pub fn emit_imported_consoles(host: &Host, imported: JetBrainsConsoleImport) {
    emit_imported_consoles_to(&host.projects().into_iter().map(|p| p.sink.clone()).collect::<Vec<_>>(), imported);
}

fn emit_imported_consoles_to(sinks: &[ide_core::SharedSink], imported: JetBrainsConsoleImport) {
    if imported.created.is_empty() && imported.modified.is_empty() {
        return;
    }
    let created: Vec<IpcPath> = imported.created.into_iter().map(Into::into).collect();
    let modified: Vec<IpcPath> = imported.modified.into_iter().map(Into::into).collect();
    for sink in sinks {
        sink.emit(ide_core::IdeEvent::FsChanged {
            created: created.clone(),
            modified: modified.clone(),
            removed: Vec::new(),
            ignore_rules: Vec::new(),
        });
    }
}

fn schedule_jetbrains_console_import(host: &Host, sources: &[DataSource]) {
    let mut ids = Vec::new();
    {
        let mut checked = CHECKED_JETBRAINS_CONSOLES.lock();
        for source in sources {
            if let Some(uuid) = jetbrains_uuid(&source.id)
                && checked.insert((host.data_dir.clone(), uuid))
            {
                ids.push(source.id.clone());
            }
        }
    }
    if ids.is_empty() {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
    let data_dir = host.data_dir.clone();
    let sinks: Vec<ide_core::SharedSink> = host.projects().into_iter().map(|p| p.sink.clone()).collect();
    handle.spawn_blocking(move || {
        let imported = import_jetbrains_consoles_best_effort(&data_dir, &ids);
        emit_imported_consoles_to(&sinks, imported);
    });
}

/// The project view root for every data source's query consoles (`<dataDir>/consoles/db`).
#[command(trust = always)]
pub async fn db_consoles_dir(host: &Host) -> IdeResult<IpcPath> {
    let dir = host.data_dir.join("consoles").join("db");
    host.blocking(move || {
        std::fs::create_dir_all(&dir)?;
        Ok(dir.into())
    })
    .await
}

/// `<dataDir>/consoles/db/<id>`: `<id>` for the default database,
/// `<id>.<database>` for the others.
fn console_dir(data_dir: &Path, id: &str) -> IdeResult<PathBuf> {
    let (source, database) = ide_db::split_target(id);
    if source.is_empty() || !source.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(IdeError::invalid("invalid data source id"));
    }
    let name = match database {
        Some(db) => {
            let safe: String =
                db.chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
            format!("{source}.{safe}")
        }
        None => source.to_owned(),
    };
    let dir = data_dir.join("consoles").join("db").join(&name);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Creates `path` empty unless it exists; whether it did. Two calls can run at once, and a
/// console that already has text must not be truncated.
fn create_empty(path: &Path) -> std::io::Result<bool> {
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}

/// Runs a client tool against target `id` until it exits or the request is cancelled.
/// Desktop only: the file paths come from local dialogs.
pub async fn run_tool(
    host: &Host,
    window: &str,
    request: RequestId,
    id: &str,
    executable: &std::path::Path,
    job: &ide_db::tools::DbToolJob,
    on_output: impl FnMut(Vec<ide_db::tools::ToolLine>),
) -> IdeResult<Option<i32>> {
    let db = host.project(window)?.db.clone();
    let cancel = host.begin_request(request);
    let result = db.run_tool(id, executable, job, &cancel, on_output).await;
    host.end_request(request);
    result
}

pub fn tool_preview(
    host: &Host,
    window: &str,
    id: &str,
    executable: &std::path::Path,
    job: &ide_db::tools::DbToolJob,
) -> IdeResult<String> {
    host.project(window)?.db.tool_preview(id, executable, job)
}

pub async fn server_version(host: &Host, window: &str, id: &str) -> IdeResult<u32> {
    host.project(window)?.db.server_version(id).await
}

ide_command::domain!(
    db:
    db_apply_edits,
    db_edit_statements,
    db_workspace_join,
    db_completion,
    db_connect,
    db_agent_queries,
    db_set_agent_queries,
    db_connected,
    db_unencrypted,
    db_console_path,
    db_consoles_dir,
    db_consoles,
    db_create_database,
    db_create_ducklake,
    db_database_catalog,
    db_catalog_table_details,
    db_catalog_table_page,
    db_database_names,
    db_databases,
    db_ddl,
    db_disconnect,
    db_drop_database,
    db_execute,
    db_execute_cursor,
    db_execute_file_stream,
    db_execute_stream,
    db_explain,
    db_finish_transaction,
    db_finish_console_transaction,
    db_history,
    db_jdbc_driver_classes,
    db_jdbc_drivers,
    db_approve_ducklake_source,
    db_approve_jdbc_source,
    db_save_jdbc_driver,
    db_remove_jdbc_driver,
    db_object_ddl,
    db_release_result,
    db_release_cursor,
    db_release_console,
    db_result_row,
    db_remove_history,
    db_retain_catalog,
    db_save_source_folders,
    db_save_source_visibility,
    db_save_sources,
    db_saved_catalog,
    db_schema_objects,
    db_schemas,
    db_server_objects,
    db_session_context,
    db_set_manual_commit,
    db_set_console_manual_commit,
    db_set_password,
    db_set_ssh_secret,
    db_source_folders,
    db_skipped_sources,
    db_sources,
    db_statements,
    db_table_details,
    db_table_elements,
    db_table_grants,
    db_table_page,
    db_table_sizes,
    db_tables,
    db_test,
    db_test_tunnel,
    db_trust_ssh_host,
);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_db::DbDriver;

    /// A trusted project with an empty SQLite data source `test`.
    async fn host_with_sqlite(temp: &tempfile::TempDir) -> Host {
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let window = "main";
        host.open_project(window, &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        let file = root.join("test.sqlite");
        std::fs::File::create(&file).unwrap();
        db_save_sources(
            &host,
            window,
            vec![DataSource { id: "test".into(), name: "test".into(), file: Some(file.into()), ..Default::default() }],
        )
        .await
        .unwrap();

        host
    }

    fn workspace_test_plan() -> WorkspaceJoinPlan {
        use ide_db::workspace::{WorkspaceJoinColumn, WorkspaceJoinCondition, WorkspaceJoinRelation};
        let relation = |id: &str| WorkspaceJoinRelation {
            source_id: id.into(),
            database: "default".into(),
            schema: "default".into(),
            table: "items".into(),
        };
        WorkspaceJoinPlan {
            tables: vec![relation("left"), relation("right")],
            joins: vec![WorkspaceJoinCondition {
                left: WorkspaceJoinColumn { relation: 0, column: "id".into() },
                right_column: "id".into(),
            }],
            projection: None,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn db_statements_respects_an_early_cancel() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let request = RequestId(1);
        host.cancel_request(request);
        let error =
            db_statements(&host, "main", "test".into(), "SELECT 1;".into(), 0, 0, Some(request)).await.unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_join_respects_an_early_cancel() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let request = RequestId(1);
        host.cancel_request(request);
        let error = db_workspace_join(&host, "main", request, "no driver installed".into(), workspace_test_plan())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_join_cannot_resolve_a_project_after_its_requests_are_drained() {
        use std::time::{Duration, Instant};

        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let window = "main";
        let active = host.begin_project_request(window, RequestId(1));
        std::thread::scope(|threads| {
            // Hold close at heap cleanup, which follows cancellation of registered requests.
            let heap = host.heap_windows.lock();
            let close = threads.spawn(|| host.close_project_detached(window));
            let deadline = Instant::now() + Duration::from_secs(3);
            while !active.is_cancelled() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            let drained = active.is_cancelled();
            let detached = host.project(window).is_err();
            drop(heap);
            close.join().unwrap();

            assert!(drained, "close did not reach the cancellation step");
            assert!(detached, "close drained its requests while the old project was still available");
        });
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires DUCKDB_JDBC_JAR and Java 17+"]
    async fn workspace_join_stops_when_its_project_closes() {
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let window = "main";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sources = ["left", "right"].map(|id| DataSource {
            id: id.into(),
            name: format!("ClickHouse fixture {id}"),
            driver: DbDriver::Clickhouse,
            host: "127.0.0.1".into(),
            port: Some(listener.local_addr().unwrap().port()),
            ..Default::default()
        });
        db_save_sources(&host, window, sources.into()).await.unwrap();
        host.project(window)
            .unwrap()
            .db
            .save_jdbc_driver(ide_db::DbJdbcDriver {
                id: "duck".into(),
                name: "DuckDB".into(),
                vendor: Some("duckdb".into()),
                jars: vec![std::env::var("DUCKDB_JDBC_JAR").expect("official JDBC fixture")],
                class_name: "org.duckdb.DuckDBDriver".into(),
                url_template: "jdbc:duckdb:".into(),
            })
            .unwrap();

        for (request, close_project) in [(RequestId(2), false), (RequestId(3), true)] {
            let join = db_workspace_join(&host, window, request, "duck".into(), workspace_test_plan());
            tokio::pin!(join);
            // Accept the source connection and leave it open without replying.
            let (socket, _) = tokio::select! {
                result = &mut join => panic!("workspace ended before reaching the source: {result:?}"),
                peer = tokio::time::timeout(Duration::from_secs(15), listener.accept()) => peer.unwrap().unwrap(),
            };
            if close_project {
                host.close_project_detached(window);
            } else {
                host.cancel_request(request);
            }
            let stopped = tokio::time::timeout(Duration::from_secs(3), &mut join).await;
            if stopped.is_err() {
                host.cancel_request(request);
                let _ = tokio::time::timeout(Duration::from_secs(5), &mut join).await;
            }
            let error = stopped.expect("workspace JOIN did not stop after cancellation").unwrap_err();
            assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(!host.project_requests.read().values().flatten().any(|entry| *entry == request));
            drop(socket);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires a disposable loopback PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT"]
    async fn postgres_console_commands_keep_commit_result_reads_and_release_scoped() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let window = "main";
        let id = "postgres";
        db_save_sources(
            &host,
            window,
            vec![DataSource {
                id: id.into(),
                name: "Local PostgreSQL".into(),
                driver: DbDriver::Postgres,
                host: "127.0.0.1".into(),
                port: Some(std::env::var("OPENIDEA_PG_CONSOLE_PORT").unwrap().parse().unwrap()),
                user: "console_fixture".into(),
                database: "console_fixture".into(),
                ..Default::default()
            }],
        )
        .await
        .unwrap();
        let run = async |request, sql: &str, console: Option<&str>| {
            let outcomes = db_execute(
                &host,
                window,
                RequestId(request),
                id.into(),
                ide_db::split::split(sql, DbDriver::Postgres),
                0,
                10,
                Some("public".into()),
                None,
                console.map(str::to_owned),
                console.map(|_| true),
            )
            .await
            .unwrap();
            assert!(outcomes[0].error.is_none(), "{:?}", outcomes[0].error);
            outcomes.into_iter().next().unwrap().result.unwrap()
        };
        run(1, "CREATE TABLE public.host_console_tx (id integer PRIMARY KEY)", None).await;
        for console in ["/a.sql", "/b.sql"] {
            assert!(db_set_console_manual_commit(&host, window, id.into(), console.into(), true).await.unwrap());
        }
        run(2, "INSERT INTO public.host_console_tx VALUES (1)", Some("/a.sql")).await;
        run(3, "INSERT INTO public.host_console_tx VALUES (2)", Some("/b.sql")).await;
        let outcome = db_finish_console_transaction(&host, window, id.into(), "/b.sql".into(), true).await.unwrap();
        assert_eq!(outcome, DbTransactionOutcome::Committed);
        let select = "SELECT id FROM public.host_console_tx ORDER BY id";
        assert_eq!(run(4, select, None).await.rows, [[Some("2".into())]]);
        let statement = ide_db::split::split(select, DbDriver::Postgres).pop().unwrap();
        let retained = db_result_row(
            &host,
            window,
            RequestId(5),
            id.into(),
            statement,
            0,
            Some("public".into()),
            Some("/a.sql".into()),
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(retained.rows, [[Some("1".into())]]);
        db_release_console(&host, window, "/a.sql".into(), Some(id.into())).await.unwrap();
        assert_eq!(run(6, select, None).await.rows, [[Some("2".into())]]);
        let error = db_finish_console_transaction(&host, window, id.into(), "/a.sql".into(), true).await.unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::OutOfSync);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reporting_error_stops_the_batch_and_releases_the_request() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let (window, id) = ("main", "test");
        let statements =
            ide_db::split::split("CREATE TABLE items (n INTEGER); INSERT INTO items VALUES (1);", DbDriver::Sqlite);
        let request = RequestId(1);
        let error = execute_statements(
            &host,
            window,
            request,
            id,
            statements,
            Limits { skip: 0, max_rows: 10, cell_limit: None, cursor: false },
            None,
            None,
            None,
            None,
            |event| match event {
                ExecutionEvent::Started { index: 0 } => Ok(()),
                ExecutionEvent::Completed { index: 0, outcome } => {
                    assert!(outcome.error.is_none(), "{:?}", outcome.error);
                    Err(IdeError::internal("cannot report result"))
                }
                _ => panic!("the failed callback must stop execution"),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.message, "cannot report result");

        // After cleanup, cancel is remembered for the next request with this id.
        host.cancel_request(request);
        assert!(host.begin_request(request).is_cancelled());

        let query = ide_db::split::split(
            "SELECT 99 AS n UNION ALL SELECT count(*) FROM items ORDER BY n DESC",
            DbDriver::Sqlite,
        );
        let outcomes =
            db_execute(&host, window, RequestId(2), id.into(), query, 1, 10, None, None, None, None).await.unwrap();
        assert_eq!(outcomes[0].result.as_ref().unwrap().rows, vec![vec![Some("0".into())]]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn db_execute_cursor_reads_one_snapshot_and_rejects_non_queries() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let setup = ide_db::split::split(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); \
             INSERT INTO items VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e'),(6,'f'),(7,'g');",
            DbDriver::Sqlite,
        );
        db_execute(&host, "main", RequestId(1), "test".into(), setup, 0, 10, None, None, None, None).await.unwrap();
        let query = || ide_db::split::split("SELECT id, name FROM items ORDER BY id", DbDriver::Sqlite);
        let first = db_execute_cursor(
            &host,
            "main",
            DbExecuteCursorRequest {
                request: RequestId(2),
                id: "test".into(),
                statements: query(),
                skip: 0,
                max_rows: 3,
                schema: None,
                cell_limit: None,
                console: None,
                console_manual: None,
                cursor: "host-all".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(first[0].result.as_ref().unwrap().rows[0][0].as_deref(), Some("1"));
        assert!(first[0].result.as_ref().unwrap().has_more);
        let second = db_execute_cursor(
            &host,
            "main",
            DbExecuteCursorRequest {
                request: RequestId(3),
                id: "test".into(),
                statements: query(),
                skip: 3,
                max_rows: 3,
                schema: None,
                cell_limit: None,
                console: None,
                console_manual: None,
                cursor: "host-all".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(second[0].result.as_ref().unwrap().rows[0][0].as_deref(), Some("4"));
        let write = ide_db::split::split("DELETE FROM items WHERE id = 7", DbDriver::Sqlite);
        let outcomes = db_execute_cursor(
            &host,
            "main",
            DbExecuteCursorRequest {
                request: RequestId(4),
                id: "test".into(),
                statements: write,
                skip: 0,
                max_rows: 10,
                schema: None,
                cell_limit: None,
                console: None,
                console_manual: None,
                cursor: "host-write".into(),
            },
        )
        .await
        .unwrap();
        assert!(outcomes[0].error.as_deref().is_some_and(|e| e.contains("All rows is only available")));
    }

    /// What Run SQL Script sends: every statement of `script` in one run, without a console.
    async fn run_script(host: &Host, request: u32, id: &str, driver: DbDriver, script: &str) -> Vec<StatementOutcome> {
        let statements = ide_db::split::split(script, driver);
        db_execute(host, "main", RequestId(request), id.into(), statements, 0, 10, None, None, None, None)
            .await
            .unwrap()
    }

    fn errors(outcomes: &[StatementOutcome]) -> Vec<String> {
        outcomes.iter().filter_map(|o| o.error.clone()).collect()
    }

    fn cell(outcome: &StatementOutcome) -> Option<String> {
        outcome.result.as_ref().and_then(|r| r.rows.first()?.first()?.clone())
    }

    /// Leaves `n` idle connections in `id`'s pool, as the database tree's loading does.
    async fn warm_pool(host: &Host, id: &str, n: usize) {
        let pool = host.project("main").unwrap().db.pool(id).await.unwrap();
        let mut held = Vec::new();
        for _ in 0..n {
            held.push(ide_db::Held::acquire(&pool).await.unwrap());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_script_runs_its_statements_on_one_connection() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let id = "test";
        run_script(&host, 1, id, DbDriver::Sqlite, "CREATE TABLE items (n INTEGER)").await;
        warm_pool(&host, id, 4).await;
        // A temporary table, a transaction and a setting belong to their connection.
        let outcomes = run_script(
            &host,
            2,
            id,
            DbDriver::Sqlite,
            "CREATE TEMP TABLE scratch (n INTEGER); INSERT INTO scratch VALUES (7); BEGIN; \
             INSERT INTO items SELECT n FROM scratch; COMMIT; PRAGMA cache_size = -1234; PRAGMA cache_size",
        )
        .await;
        assert_eq!(errors(&outcomes), Vec::<String>::new());
        assert_eq!(cell(outcomes.last().unwrap()).as_deref(), Some("-1234"));
        let items = run_script(&host, 3, id, DbDriver::Sqlite, "SELECT n FROM items").await;
        assert_eq!(cell(&items[0]).as_deref(), Some("7"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_script_leaves_no_session_state_on_the_pool() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let id = "test";
        warm_pool(&host, id, 4).await;
        let script = "PRAGMA cache_size = -1234; CREATE TEMP TABLE leftover (n INTEGER)";
        assert_eq!(errors(&run_script(&host, 1, id, DbDriver::Sqlite, script).await), Vec::<String>::new());
        // Each idle connection of the pool serves one of these in turn.
        for request in 2..12 {
            let probe = "PRAGMA cache_size; SELECT count(*) FROM sqlite_temp_master";
            let outcomes = run_script(&host, request, id, DbDriver::Sqlite, probe).await;
            assert_ne!(cell(&outcomes[0]).as_deref(), Some("-1234"), "request {request}");
            assert_eq!(cell(&outcomes[1]).as_deref(), Some("0"), "request {request}");
        }
    }

    /// A data source `id` on the server that `variable` (`host:port:user:password`) names.
    async fn server_source(host: &Host, variable: &str, id: &str, driver: DbDriver, database: &str) -> bool {
        let Ok(server) = std::env::var(variable) else { return false };
        let mut parts = server.splitn(4, ':');
        let source = DataSource {
            id: id.into(),
            name: id.into(),
            driver,
            host: parts.next().unwrap().into(),
            port: Some(parts.next().unwrap().parse().unwrap()),
            user: parts.next().unwrap().into(),
            database: database.into(),
            ..Default::default()
        };
        // The SQL Server test containers have no certificate the driver accepts.
        let source = if driver == DbDriver::SqlServer {
            DataSource { ssl: ide_db::DbSslMode::Disable, ..source }
        } else {
            source
        };
        let mut sources = host.project("main").unwrap().db.sources().unwrap();
        sources.push(source);
        db_save_sources(host, "main", sources).await.unwrap();
        db_set_password(host, "main", id.into(), parts.next().map(str::to_owned), false).await.unwrap();
        true
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn server_scripts_keep_their_settings_to_themselves() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let mut failures = Vec::new();
        for (variable, driver, database, set, show, value) in [
            ("OPENIDEA_TEST_POSTGRES", DbDriver::Postgres, "postgres", "SET work_mem = '7MB'", "SHOW work_mem", "7MB"),
            (
                "OPENIDEA_TEST_MYSQL",
                DbDriver::Mysql,
                "",
                "SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'",
                "SELECT @@SESSION.sql_mode",
                "NO_ENGINE_SUBSTITUTION",
            ),
            ("OPENIDEA_TEST_SQLSERVER", DbDriver::SqlServer, "tempdb", "SET DATEFIRST 3", "SELECT @@DATEFIRST", "3"),
        ] {
            let id = format!("{driver:?}");
            if !server_source(&host, variable, &id, driver, database).await {
                continue;
            }
            warm_pool(&host, &id, 4).await;
            let outcomes = run_script(&host, 1, &id, driver, &format!("{set};\n{show}")).await;
            assert_eq!(errors(&outcomes), Vec::<String>::new(), "{driver:?}");
            let next = cell(&outcomes[1]);
            // Each idle connection of the pool serves one of these in turn.
            let mut leaked = Vec::new();
            for request in 2..12 {
                if cell(&run_script(&host, request, &id, driver, show).await[0]).as_deref() == Some(value) {
                    leaked.push(request);
                }
            }
            if next.as_deref() != Some(value) || !leaked.is_empty() {
                failures.push(format!(
                    "{driver:?}: the script's next statement got {next:?}; requests {leaked:?} got {value}"
                ));
            }
        }
        assert_eq!(failures, Vec::<String>::new());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mysql_script_inserts_into_the_table_it_locked() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        if !server_source(&host, "OPENIDEA_TEST_MYSQL", "my", DbDriver::Mysql, "").await {
            return;
        }
        let setup = "DROP DATABASE IF EXISTS oi_script_lock; CREATE DATABASE oi_script_lock; \
                     CREATE TABLE oi_script_lock.t (n INT)";
        assert_eq!(errors(&run_script(&host, 1, "my", DbDriver::Mysql, setup).await), Vec::<String>::new());
        warm_pool(&host, "my", 4).await;
        // How mysqldump writes a table's rows.
        let rows = "LOCK TABLES oi_script_lock.t WRITE; INSERT INTO oi_script_lock.t VALUES (1); UNLOCK TABLES";
        let run = run_script(&host, 2, "my", DbDriver::Mysql, rows);
        let outcomes = tokio::time::timeout(std::time::Duration::from_secs(15), run)
            .await
            .expect("the INSERT waited for the LOCK TABLES of its own script");
        assert_eq!(errors(&outcomes), Vec::<String>::new());
        let counted = run_script(&host, 3, "my", DbDriver::Mysql, "SELECT count(*) FROM oi_script_lock.t").await;
        assert_eq!(cell(&counted[0]).as_deref(), Some("1"));
        run_script(&host, 4, "my", DbDriver::Mysql, "DROP DATABASE oi_script_lock").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_with_a_cell_limit_carries_prefixes_and_each_whole_value_is_read_on_demand() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let (window, id) = ("main", "test");
        let wide = "😀é".repeat(50_000);
        let setup = ide_db::split::split(
            &format!(
                "CREATE TABLE docs (n INTEGER, body TEXT); INSERT INTO docs VALUES (1, 'tiny'), (2, '{wide}'), (3, '{wide}');"
            ),
            DbDriver::Sqlite,
        );
        db_execute(&host, window, RequestId(1), id.into(), setup, 0, 10, None, None, None, None).await.unwrap();

        let query = || ide_db::split::split("SELECT n, body FROM docs ORDER BY n", DbDriver::Sqlite);
        let capped = db_execute(&host, window, RequestId(2), id.into(), query(), 0, 10, None, Some(100), None, None)
            .await
            .unwrap();
        let page = capped[0].result.as_ref().unwrap();
        // The page no longer carries more than the limit of each cell.
        let size: usize = page.rows.iter().flatten().flatten().map(String::len).sum();
        assert!(size < 1_000, "{size} bytes");
        assert_eq!(page.rows[0][1].as_deref(), Some("tiny"));
        let whole = 150_000;
        // What the client checks a value it reads again against: FNV-1a over its UTF-16 units.
        let hash =
            wide.encode_utf16().fold(0x811c_9dc5_u32, |hash, unit| (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193));
        assert_eq!(
            page.truncated,
            [
                ide_db::TruncatedCell { row: 1, column: 1, length: whole, hash },
                ide_db::TruncatedCell { row: 2, column: 1, length: whole, hash }
            ]
        );

        // The row of a cut cell, read alone and without a limit, is the whole value.
        for row in [1, 2] {
            let statement = query().remove(0);
            let one =
                db_result_row(&host, window, RequestId(3), id.into(), statement, row, None, None, None).await.unwrap();
            assert!(one.truncated.is_empty());
            let full = one.rows[0][1].clone().unwrap();
            assert_eq!(full.encode_utf16().count(), whole as usize);
            assert!(full.starts_with(page.rows[row as usize][1].as_deref().unwrap()));
        }

        // Without a limit nothing is cut or listed.
        let all =
            db_execute(&host, window, RequestId(4), id.into(), query(), 0, 10, None, None, None, None).await.unwrap();
        let all = all[0].result.as_ref().unwrap();
        assert!(all.truncated.is_empty());
        assert_eq!(all.rows[2][1].as_deref(), Some(wide.as_str()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn execute_file_stream_runs_large_sql_from_disk_and_caps_ipc_statement_previews() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let (window, id) = ("main", "test");
        let pad = "a".repeat(20_000);
        let script = temp.path().join("seed.sql");
        std::fs::write(
            &script,
            format!(
                "CREATE TABLE file_items (id INTEGER PRIMARY KEY, note TEXT);\n\
                 INSERT INTO file_items (id, note) VALUES (1, '{pad}');\n\
                 SELECT count(*), length(note) FROM file_items;"
            ),
        )
        .unwrap();

        let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink = events.clone();
        db_execute_file_stream(
            &host,
            window,
            RequestId(10),
            id.into(),
            script,
            10,
            None,
            None,
            Channel::new(move |event| sink.lock().push(event)),
        )
        .await
        .unwrap();

        let captured = std::mem::take(&mut *events.lock());
        assert!(matches!(captured.first(), Some(ExecutionEvent::Prepared { total: 3 })));
        assert!(matches!(captured.last(), Some(ExecutionEvent::Done { error: None })));
        let completed: Vec<_> = captured
            .into_iter()
            .filter_map(|e| match e {
                ExecutionEvent::Completed { outcome, .. } => Some(outcome),
                _ => None,
            })
            .collect();
        assert_eq!(completed.len(), 3);
        assert!(completed[1].statement.text.chars().count() <= FILE_STATEMENT_PREVIEW_CHARS + 1);
        assert!(completed[1].statement.text.ends_with('…'));
        assert_eq!(completed[2].result.as_ref().unwrap().rows, vec![vec![Some("1".into()), Some("20000".into())]]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn execute_file_stream_stops_on_error_honors_cancel_and_reports_missing_file() {
        let temp = tempfile::tempdir().unwrap();
        let host = host_with_sqlite(&temp).await;
        let (window, id) = ("main", "test");

        let failing_script = temp.path().join("failing.sql");
        std::fs::write(
            &failing_script,
            "BEGIN; CREATE TABLE rolled_back (n INTEGER); SELECT * FROM missing_tbl; INSERT INTO rolled_back VALUES (1);",
        )
        .unwrap();
        let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink = events.clone();
        db_execute_file_stream(
            &host,
            window,
            RequestId(20),
            id.into(),
            failing_script,
            10,
            None,
            None,
            Channel::new(move |event| sink.lock().push(event)),
        )
        .await
        .unwrap();
        let captured = std::mem::take(&mut *events.lock());
        assert!(matches!(captured.first(), Some(ExecutionEvent::Prepared { total: 4 })));
        let completed: Vec<_> = captured
            .iter()
            .filter_map(|e| match e {
                ExecutionEvent::Completed { index, outcome } => Some((*index, outcome.error.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(completed.len(), 3);
        assert!(completed[2].1.is_some());
        assert!(matches!(captured.last(), Some(ExecutionEvent::Done { error: None })));

        let ok_script = temp.path().join("ok.sql");
        std::fs::write(&ok_script, "SELECT 1;").unwrap();
        host.cancel_request(RequestId(21));
        let cancel_events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let cancel_sink = cancel_events.clone();
        db_execute_file_stream(
            &host,
            window,
            RequestId(21),
            id.into(),
            ok_script,
            10,
            None,
            None,
            Channel::new(move |event| cancel_sink.lock().push(event)),
        )
        .await
        .unwrap();
        assert!(matches!(
            cancel_events.lock().last(),
            Some(ExecutionEvent::Done { error: Some(e) }) if e.kind == ide_core::error::ErrorKind::Cancelled
        ));

        let missing_events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let missing_sink = missing_events.clone();
        db_execute_file_stream(
            &host,
            window,
            RequestId(22),
            id.into(),
            temp.path().join("missing.sql"),
            10,
            None,
            None,
            Channel::new(move |event| missing_sink.lock().push(event)),
        )
        .await
        .unwrap();
        assert!(matches!(missing_events.lock().last(), Some(ExecutionEvent::Done { error: Some(_) })));
    }
}

//! Database tools: the project's data sources, their schemas and objects, and read-only SQL.

use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_db::{DataSource, DbDriver, DbObjectKind, DbTableKind, SchemaObjects, split};
use serde::Serialize;
use serde_json::{Value, json};
use std::future::Future;
use std::time::Duration;

const DEFAULT_MAX_ROWS: usize = 100;
const MAX_ROWS: usize = 1000;
/// UTF-16 units a cell keeps; the rest is reported in `truncated`.
const MAX_CELL_UNITS: usize = 4096;
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
/// Catalog reads can be slower than a query on a big schema; they do not run the user's SQL.
const METADATA_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a cancelled or timed-out task gets to run its rollback / reset before the tool returns.
const STOP_GRACE: Duration = Duration::from_secs(5);

pub fn tools() -> Vec<Tool> {
    vec![
        list_database_connections(),
        list_database_schemas(),
        list_schema_objects(),
        get_database_object_description(),
        execute_sql_query(),
    ]
}

/// The data sources of the project the call names. The window connects those of its own project
/// and the global ones only: an attached project's own need it open in a window of its own.
fn sources(call: &Call) -> IdeResult<Vec<DataSource>> {
    let mut sources = call.project().db.sources()?;
    if call.is_attached() {
        sources.retain(|source| source.global);
    }
    Ok(sources)
}

/// The connection a tool may use. The id must be exactly one data source's id: `DbManager`
/// resolves `<id>:<database>` by prefix and takes the first matching entry, so a colon or a
/// duplicate id could reach an entry other than the one checked here (a plugin-owned source and
/// its credentials, for example). Plugin-owned sources stay out of these tools entirely.
fn connection(call: &Call, id: &str) -> IdeResult<DataSource> {
    if id.contains(':') {
        return Err(IdeError::invalid(
            "connectionId must be one id from list_database_connections, without a `:database` part",
        ));
    }
    let mut matches = sources(call)?.into_iter().filter(|source| source.id == id);
    let Some(source) = matches.next() else {
        return Err(IdeError::not_found(format!("no data source {id}")));
    };
    if matches.next().is_some() {
        return Err(IdeError::invalid(format!(
            "more than one data source has the id {id}; rename or remove one in the Database tool window"
        )));
    }
    if source.plugin_owner.is_some() {
        return Err(IdeError::not_found(format!("no data source {id}")));
    }
    source.resolved()
}

/// The `database` value a tool may show: an Oracle Database field can hold a TNS descriptor,
/// which embeds the host and port.
fn database_field(source: &DataSource) -> String {
    let database = source.database.trim();
    if source.driver == DbDriver::Oracle && (database.starts_with('(') || database.contains('=')) {
        return String::new();
    }
    source.database.clone()
}

/// The databases of `source` that its introspection scope shows, as the Database tool window
/// lists them: all, or those matching the Schemas tab's patterns plus the configured one.
fn databases_in_scope(source: &DataSource, databases: ide_db::Databases) -> Vec<String> {
    let scope = &source.introspection;
    if source.options.single_database || source.auth == ide_db::DbAuth::Pgpass {
        return vec![databases.current];
    }
    if scope.all_databases {
        return databases.names;
    }
    let patterns: Vec<&str> = scope.databases.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
    databases
        .names
        .into_iter()
        .filter(|name| *name == databases.current || patterns.iter().any(|p| name_matches(p, name)))
        .collect()
}

/// `*` and `?` wildcards; any other pattern is an exact name.
fn name_matches(pattern: &str, name: &str) -> bool {
    fn wildcard(p: &[char], s: &[char]) -> bool {
        match (p.first(), s.first()) {
            (None, None) => true,
            (Some('*'), _) => wildcard(&p[1..], s) || (!s.is_empty() && wildcard(p, &s[1..])),
            (Some('?'), Some(_)) => wildcard(&p[1..], &s[1..]),
            (Some(a), Some(b)) if a == b => wildcard(&p[1..], &s[1..]),
            _ => false,
        }
    }
    let (p, s): (Vec<char>, Vec<char>) = (pattern.chars().collect(), name.chars().collect());
    wildcard(&p, &s)
}

/// The target of a call: the data source itself, or with `database` one of the databases its
/// introspection scope shows (`<id>:<database>`), so PostgreSQL connects to that database.
async fn target(call: &Call, connection_id: &str, source: &DataSource) -> IdeResult<(String, Option<String>)> {
    let Some(database) = call.opt_str("database")?.filter(|d| !d.trim().is_empty()) else {
        return Ok((connection_id.to_owned(), None));
    };
    if database.contains(':') {
        return Err(IdeError::invalid("database must be a name from list_database_schemas' `databases`"));
    }
    if source.auth == ide_db::DbAuth::Pgpass && database != source.database {
        return Err(IdeError::invalid("Choose the approved PostgreSQL database"));
    }
    let databases = bounded(call, METADATA_TIMEOUT, call.project().db.databases(connection_id))
        .await
        .map_err(|e| redact_error(e, source))?;
    if !databases_in_scope(source, databases).contains(&database) {
        return Err(IdeError::invalid(format!(
            "database {database} is not in this data source's introspection scope; use one from list_database_schemas' `databases`"
        )));
    }
    Ok((format!("{connection_id}:{database}"), Some(database)))
}

/// Where a lookup searched, for its errors: `database.schema` with a database, else `schema`.
fn place(database: Option<&str>, schema: &str) -> String {
    database.map_or_else(|| schema.to_owned(), |d| format!("{d}.{schema}"))
}

const DATABASE_PARAM: &str = "A database from `list_database_schemas`' `databases` (PostgreSQL, SQL Server, Snowflake, DuckDB); default: the configured one";

/// Replaces every ASCII-case-insensitive occurrence of `needle` in `haystack`. ASCII case folding
/// keeps byte lengths, so an offset found in the lowered copy is a valid boundary of the original.
fn replace_ascii_case_insensitive(haystack: &mut String, needle: &str, replacement: &str) {
    let lowered = needle.to_ascii_lowercase();
    let mut from = 0;
    loop {
        let Some(at) = haystack[from..].to_ascii_lowercase().find(&lowered) else { return };
        let start = from + at;
        haystack.replace_range(start..start + needle.len(), replacement);
        from = start + replacement.len();
    }
}

/// Replaces the data source's URL, host and user in an error before it reaches the agent: driver
/// and tunnel errors quote them (auth failures name the user, tunnel failures the host), in
/// whatever case the server reports (Oracle upper-cases user names). Percent-encoded forms are
/// redacted too, and the plain forms are matched case-insensitively.
fn redact_error(mut error: IdeError, source: &DataSource) -> IdeError {
    let mut secrets = vec![source.url.trim().to_owned(), source.host.trim().to_owned(), source.user.trim().to_owned()];
    for value in [source.host.trim(), source.user.trim()] {
        if !value.is_empty() {
            secrets.push(percent_encode(value));
        }
    }
    for secret in secrets {
        // Every configured value, however short: the tool text promises the user and host never
        // appear, and a one- or two-character name is still a name.
        if !secret.is_empty() {
            replace_ascii_case_insensitive(&mut error.message, &secret, "<redacted>");
        }
    }
    error
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Runs a catalog read with the request's cancellation and a time limit. The `DbManager`
/// metadata methods take no token; dropping their future closes the connection they were using.
async fn bounded<T>(call: &Call, deadline: Duration, task: impl Future<Output = IdeResult<T>>) -> IdeResult<T> {
    tokio::select! {
        biased;
        () = call.cancel.cancelled() => Err(IdeError::cancelled()),
        result = tokio::time::timeout(deadline, task) => match result {
            Ok(result) => result,
            Err(_) => Err(IdeError::new(
                ErrorKind::TimedOut,
                format!("the database did not answer within {} seconds", deadline.as_secs()),
            )),
        },
    }
}

/// Runs a read-only query until it finishes, the request is cancelled, or `deadline` passes. On
/// either stop the driver's token is cancelled and its cleanup (rollback, reset, close) is
/// awaited, instead of dropping the future and leaving a driver's work running.
async fn until_stopped<T>(
    deadline: Duration,
    cancel: &CancellationToken,
    token: &CancellationToken,
    task: impl Future<Output = IdeResult<T>>,
) -> IdeResult<T> {
    tokio::pin!(task);
    tokio::select! {
        biased;
        result = &mut task => result,
        () = cancel.cancelled() => {
            token.cancel();
            let _ = tokio::time::timeout(STOP_GRACE, &mut task).await;
            Err(IdeError::cancelled())
        }
        () = tokio::time::sleep(deadline) => {
            token.cancel();
            let _ = tokio::time::timeout(STOP_GRACE, &mut task).await;
            Err(IdeError::new(
                ErrorKind::TimedOut,
                format!("the statement did not finish within {} seconds", deadline.as_secs()),
            ))
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionInfo {
    id: String,
    name: String,
    driver: DbDriver,
    database: String,
    read_only: bool,
    global: bool,
}

fn list_database_connections() -> Tool {
    Tool::new(
        "list_database_connections",
        "Lists the project's database connections (data sources): `id`, `name`, `driver`, `database`,
`readOnly` and `global`. Needs a trusted project; in Restricted Mode the call is refused.
Use a connection's `id` as `connectionId` in the other database tools.
`database` is the source's configured database; it is empty when none is configured, and a source
configured only by a URL is not read here, so its URL does not appear. Global data sources are
stored app-wide, are listed in every project and carry `\"global\": true`.
Never returns passwords, secrets, URLs, hosts or user names.",
        |call| async move {
            call.require_trust()?;
            let connections: Vec<_> = sources(&call)?
                .into_iter()
                .filter(|source| source.plugin_owner.is_none())
                .map(|source| {
                    let database = database_field(&source);
                    ConnectionInfo {
                        id: source.id,
                        name: source.name,
                        driver: source.driver,
                        database,
                        read_only: source.read_only,
                        global: source.global,
                    }
                })
                .collect();
            Output::json(json!({ "connections": connections }))
        },
    )
}

fn list_database_schemas() -> Tool {
    Tool::new(
        "list_database_schemas",
        "Lists the schemas a database connection exposes (its databases on MySQL and Oracle).
Returns `connectionId`, the `database` whose schemas are listed, `schemas`, and on servers with several
databases (PostgreSQL, SQL Server, Snowflake, DuckDB) `databases`: the ones in the data source's
introspection scope. Pass one of them as `database` here and to the other database tools to work in it.
Needs a trusted project; in Restricted Mode the call is refused.",
        |call| async move {
            call.require_trust()?;
            let connection_id = call.str("connectionId")?;
            let source = connection(&call, &connection_id)?;
            let (target, database) = target(&call, &connection_id, &source).await?;
            let db = &call.project().db;
            let schemas =
                bounded(&call, METADATA_TIMEOUT, db.schemas(&target)).await.map_err(|e| redact_error(e, &source))?;
            let mut out = json!({
                "connectionId": connection_id,
                "database": database.unwrap_or_else(|| database_field(&source)),
                "schemas": schemas,
            });
            // Servers without a list of databases (MySQL, Oracle, SQLite…) leave the field out.
            if let Ok(databases) = bounded(&call, METADATA_TIMEOUT, db.databases(&connection_id)).await {
                out["databases"] = json!(databases_in_scope(&source, databases));
            }
            Output::json(out)
        },
    )
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::optional("database", ParamType::String, DATABASE_PARAM))
}

fn list_schema_objects() -> Tool {
    Tool::new(
        "list_schema_objects",
        "Lists a schema's tables, foreign tables, views, materialized views, routines (functions and procedures),
packages, sequences and other objects, as `{ kind, name }`; table-like objects and routines also carry
`comment`, `arguments` and `returns` when the database has them.
Pass `kind` to filter (case-insensitive): `table`, `foreignTable`, `view`, `materializedView`, `function`,
`procedure`, `package`, `sequence`, `routine` (functions and procedures), or another object kind the database
reports. An unknown kind returns an empty list. Needs a trusted project; in Restricted Mode the call is refused.",
        |call| async move {
            call.require_trust()?;
            let connection_id = call.str("connectionId")?;
            let schema = call.str("schema")?;
            let kind = call.opt_str("kind")?;
            let source = connection(&call, &connection_id)?;
            let (target, database) = target(&call, &connection_id, &source).await?;
            let db = &call.project().db;
            let tables = bounded(&call, METADATA_TIMEOUT, db.tables(&target, &schema))
                .await
                .map_err(|e| redact_error(e, &source))?;
            let objects = bounded(&call, METADATA_TIMEOUT, db.schema_objects(&target, &schema))
                .await
                .map_err(|e| redact_error(e, &source))?;
            let objects = schema_objects(tables, objects, kind.as_deref());
            Output::json(json!({
                "connectionId": connection_id,
                "database": database.unwrap_or_else(|| database_field(&source)),
                "schema": schema,
                "objects": objects,
            }))
        },
    )
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::required("schema", ParamType::String, "Schema name from `list_database_schemas`"))
    .param(Param::optional(
        "kind",
        ParamType::String,
        "Only objects of this kind: table, foreignTable, view, materializedView, function, procedure, package, \
         sequence, routine",
    ))
    .param(Param::optional("database", ParamType::String, DATABASE_PARAM))
}

fn schema_objects(tables: Vec<ide_db::TableInfo>, objects: SchemaObjects, wanted: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    for table in tables {
        let kind = match table.kind {
            DbTableKind::Table => "table",
            DbTableKind::ForeignTable => "foreignTable",
            DbTableKind::View => "view",
            DbTableKind::MaterializedView => "materializedView",
        };
        if !kind_matches(wanted, kind) {
            continue;
        }
        let mut object = json!({ "kind": kind, "name": table.name });
        if let Some(comment) = table.comment {
            object["comment"] = json!(comment);
        }
        out.push(object);
    }
    for routine in objects.routines {
        let kind = if routine.kind == DbObjectKind::Procedure { "procedure" } else { "function" };
        if !kind_matches(wanted, kind) {
            continue;
        }
        let mut object = json!({ "kind": kind, "name": routine.name });
        if !routine.arguments.is_empty() {
            object["arguments"] = json!(routine.arguments);
        }
        if let Some(returns) = routine.returns {
            object["returns"] = json!(returns);
        }
        out.push(object);
    }
    for package in objects.packages {
        if kind_matches(wanted, "package") {
            out.push(json!({ "kind": "package", "name": package.name }));
        }
    }
    for sequence in objects.sequences {
        if kind_matches(wanted, "sequence") {
            out.push(json!({ "kind": "sequence", "name": sequence.name }));
        }
    }
    for object in objects.others {
        if kind_matches(wanted, &object.kind) {
            out.push(json!({ "kind": object.kind, "name": object.name }));
        }
    }
    out
}

fn kind_matches(wanted: Option<&str>, kind: &str) -> bool {
    wanted.is_none_or(|wanted| {
        wanted.eq_ignore_ascii_case(kind)
            || (wanted.eq_ignore_ascii_case("routine") && matches!(kind, "function" | "procedure"))
    })
}

fn get_database_object_description() -> Tool {
    Tool::new(
        "get_database_object_description",
        "Describes a table, foreign table, view or materialized view: columns (type, nullability, default, primary
key, comment and `generation`), indexes, foreign keys, triggers and the object's comment, plus the owner,
tablespace, access method, storage options and partitioning when the database reports them.
`generation` is `computed` (from `generationExpression`, null when it can't be read; takes no value) or
`generated` (filled when no value is given); `generationKind` tells stored from virtual and the kind of identity.
Describing routines, packages and sequences is not supported yet. Needs a trusted project; in
Restricted Mode the call is refused.",
        |call| async move {
            call.require_trust()?;
            let connection_id = call.str("connectionId")?;
            let schema = call.str("schema")?;
            let object_name = call.str("objectName")?;
            if let Some(kind) = call.opt_str("kind")?
                && !is_table_like_kind(&kind)
            {
                return Err(description_unsupported(&kind));
            }
            let source = connection(&call, &connection_id)?;
            let (target, database) = target(&call, &connection_id, &source).await?;
            let db = &call.project().db;
            let details = bounded(&call, METADATA_TIMEOUT, db.table_details(&target, &schema, &object_name))
                .await
                .map_err(|e| redact_error(e, &source))?;
            if details.columns.is_empty() {
                let objects = bounded(&call, METADATA_TIMEOUT, db.schema_objects(&target, &schema))
                    .await
                    .map_err(|e| redact_error(e, &source))?;
                if let Some(kind) = schema_object_kind(&objects, &object_name) {
                    return Err(description_unsupported(kind));
                }
                let configured = database_field(&source);
                let shown = database.as_deref().or((!configured.is_empty()).then_some(configured.as_str()));
                let searched = place(shown, &schema);
                return Err(IdeError::not_found(format!(
                    "no table, foreign table, view or materialized view {object_name} in {searched}"
                )));
            }
            Output::json(json!({
                "connectionId": connection_id,
                "database": database.unwrap_or_else(|| database_field(&source)),
                "schema": schema,
                "objectName": object_name,
                "details": details,
            }))
        },
    )
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::required("schema", ParamType::String, "Schema name from `list_database_schemas`"))
    .param(Param::required("objectName", ParamType::String, "Table, foreign table, view or materialized view name"))
    .param(Param::optional(
        "kind",
        ParamType::String,
        "Object kind from `list_schema_objects`; only table, foreignTable, view and materializedView are described",
    ))
    .param(Param::optional("database", ParamType::String, DATABASE_PARAM))
}

fn is_table_like_kind(kind: &str) -> bool {
    ["table", "foreignTable", "view", "materializedView"].iter().any(|known| kind.eq_ignore_ascii_case(known))
}

fn schema_object_kind<'a>(objects: &'a SchemaObjects, name: &str) -> Option<&'a str> {
    if objects.routines.iter().any(|routine| routine.name == name) {
        return Some("routine");
    }
    if objects.packages.iter().any(|package| package.name == name) {
        return Some("package");
    }
    if objects.sequences.iter().any(|sequence| sequence.name == name) {
        return Some("sequence");
    }
    objects.others.iter().find(|object| object.name == name).map(|object| object.kind.as_str())
}

fn description_unsupported(kind: &str) -> IdeError {
    IdeError::invalid(format!(
        "describing a {kind} is not supported yet; this tool describes tables, foreign tables, views and \
         materialized views only"
    ))
}

fn execute_sql_query() -> Tool {
    Tool::new(
        "execute_sql_query",
        "Runs one read-only SQL statement (SELECT, WITH or EXPLAIN) against a data source after the user confirms
the exact statement. It runs in a driver-enforced read-only session on SQLite, PostgreSQL, MySQL/MariaDB and
Oracle; other drivers are refused. For SQL Server, and for MySQL-compatible servers without such a session
(StarRocks), the user can allow queries in the data source's options (\"Let agents run queries without a verified
read-only session\"); you can't turn it on. Those run in an ordinary session, are always confirmed, and are
refused when they contain a keyword that can write (WITH … DELETE, SELECT … INTO). Multiple statements, writes and DDL are refused. On Oracle, EXPLAIN is
refused (EXPLAIN PLAN writes PLAN_TABLE). On MySQL/MariaDB, executable comments (`/*! … */`, `/*M! … */`) and
INTO OUTFILE/INTO DUMPFILE are refused, and the connection is pinned to utf8mb4 so the server reads the
statement exactly as the splitter did. MySQL/MariaDB and MySQL-compatible servers are supported only when
they accept `SET NAMES utf8mb4` and report a read-only transaction (`transaction_read_only` or
`tx_read_only`); otherwise this tool refuses. On PostgreSQL, the connection is pinned to `client_encoding`
UTF8 with `standard_conforming_strings = on`, and the server parses the statement as one command before it
runs, so a difference from the splitter's lexing is refused rather than executed. The metadata tools are
unaffected. \"Read-only\" means no
changes to tables, views and schema through the statement; functions with server-side side effects (for
example PostgreSQL lo_export, Oracle UTL_FILE, MySQL LOAD_FILE) are outside that guarantee. Use a database
account with read-only privileges for agent access: the IDE's read-only session is defense in depth, not a
full sandbox.
Returns at most `maxRows` rows (default 100, clamped to 1000), each cell cut to 4096 UTF-16 units. The query
is cancelled after 30 seconds, with up to 5 seconds more to roll back and close. The result and errors never
include the data source URL, host or user.",
        execute_query,
    )
    .write()
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::required(
        "sql",
        ParamType::String,
        "One read-only statement: SELECT, WITH or EXPLAIN; leading SQL comments are allowed",
    ))
    .param(Param::optional("maxRows", ParamType::Integer, "Rows to return at most (default 100, clamped to 1..=1000)"))
    .param(Param::optional("database", ParamType::String, DATABASE_PARAM))
}

const UNVERIFIED: &str = "The IDE has not verified that this session is read-only. Only the permissions of the \
     database account keep the statement from changing data.";

const ALLOW_HINT: &str = "The user can allow queries in the data source's options, with an account that can only read";

async fn execute_query(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let connection_id = call.str("connectionId")?;
    let sql = call.str("sql")?;
    let max_rows = match call.opt_i64("maxRows")? {
        Some(rows) => rows.clamp(1, MAX_ROWS as i64) as usize,
        None => DEFAULT_MAX_ROWS,
    };
    let source = connection(&call, &connection_id)?;
    let unverified = call.project().db.agent_queries_allowed(&source);
    if !unverified
        && !matches!(source.driver, DbDriver::Sqlite | DbDriver::Postgres | DbDriver::Mysql | DbDriver::Oracle)
    {
        let hint = match source.driver {
            DbDriver::SqlServer => format!(". {ALLOW_HINT}"),
            _ => String::new(),
        };
        return Err(IdeError::invalid(format!(
            "{} has no read-only session; execute_sql_query runs on SQLite, PostgreSQL, MySQL/MariaDB and Oracle only{hint}",
            source.driver.display_name()
        )));
    }
    if source.driver == DbDriver::Mysql {
        // The server executes these even though `split` reads them as comments or literals.
        split::mysql_guard(&sql)?;
    }
    let statements = split::split(&sql, source.driver);
    let statement = match statements.as_slice() {
        [] => return Err(IdeError::invalid("the SQL is empty")),
        [statement] => statement,
        _ => {
            return Err(IdeError::invalid(format!(
                "exactly one statement is allowed, but the SQL has {}",
                statements.len()
            )));
        }
    };
    match leading_keyword(&statement.text, source.driver) {
        Some(keyword) if matches!(keyword.as_str(), "SELECT" | "WITH" | "EXPLAIN") => {
            if source.driver == DbDriver::Oracle && keyword == "EXPLAIN" {
                return Err(IdeError::invalid("EXPLAIN is not allowed on Oracle: EXPLAIN PLAN writes PLAN_TABLE"));
            }
        }
        Some(keyword) => {
            return Err(IdeError::invalid(format!(
                "{keyword} is not allowed: execute_sql_query runs SELECT, WITH and EXPLAIN statements only"
            )));
        }
        None => {
            return Err(IdeError::invalid("execute_sql_query runs SELECT, WITH and EXPLAIN statements only"));
        }
    }
    if unverified {
        ide_db::validate_agent_query(&statement.text, source.driver)?;
    }
    let (target, chosen) = target(&call, &connection_id, &source).await?;
    let database = chosen.clone().unwrap_or_else(|| database_field(&source));
    let shown = if database.is_empty() { "(default)" } else { database.as_str() };
    let detail = format!("Driver: {}\nDatabase: {shown}\nSQL:\n{}", source.driver.display_name(), statement.text);
    let subject = format!("SQL on {}", source.name);
    let (db, token) = (&call.project().db, call.cancel.child_token());
    let result = if unverified {
        // Asked for each query, also with "Run tools without confirmation" on.
        call.confirm_always(&subject, Some(format!("{UNVERIFIED}\n\n{detail}"))).await?;
        let work = db.execute_agent_query(&target, &statement.text, max_rows, &token);
        until_stopped(QUERY_TIMEOUT, &call.cancel, &token, work).await
    } else {
        call.confirm(&subject, Some(detail)).await?;
        let work = db.execute_read_only_query(&target, &statement.text, max_rows, &token);
        until_stopped(QUERY_TIMEOUT, &call.cancel, &token, work).await
    };
    let mut result = result.map_err(|e| {
        let mut e = redact_error(e, &source);
        if source.driver == DbDriver::Mysql && e.message.contains("read-only session cannot be verified") {
            e.message = format!("{}. {ALLOW_HINT}", e.message);
        }
        e
    })?;
    result.cap_cells(MAX_CELL_UNITS);
    let row_count = result.rows.len();
    Output::json(json!({
        "connectionId": connection_id,
        "database": database,
        "statement": result.statement,
        "columns": result.columns,
        "rows": result.rows,
        "rowCount": row_count,
        "hasMore": result.has_more,
        "truncated": result.truncated,
        "elapsedMs": result.elapsed_ms,
        "affected": result.affected,
    }))
}

/// The first keyword of `sql`, past leading whitespace and SQL comments, uppercased.
fn leading_keyword(sql: &str, driver: DbDriver) -> Option<String> {
    let mut text = sql;
    loop {
        text = text.trim_start();
        if let Some(comment) = text.strip_prefix("--") {
            // PostgreSQL ends a line comment at `\r` as well as `\n` (`scan.l`), as `split` does;
            // the other drivers keep a bare `\r` in the comment.
            let end = comment
                .char_indices()
                .find(|&(_, c)| c == '\n' || (driver == DbDriver::Postgres && c == '\r'))
                .map_or(comment.len(), |(at, _)| at);
            text = &comment[end..];
        } else if let Some(comment) = text.strip_prefix('#') {
            text = comment.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(comment) = text.strip_prefix("/*") {
            text = after_block_comment(comment);
        } else {
            let end = text.find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$'))).unwrap_or(text.len());
            return (end > 0).then(|| text[..end].to_ascii_uppercase());
        }
    }
}

/// The text after a `/*` comment, past nested block comments (`/* /* */ */`).
fn after_block_comment(mut text: &str) -> &str {
    let mut depth = 1usize;
    while let Some(at) = text.find(['/', '*']) {
        text = &text[at..];
        if let Some(rest) = text.strip_prefix("/*") {
            depth += 1;
            text = rest;
        } else if let Some(rest) = text.strip_prefix("*/") {
            depth -= 1;
            text = rest;
            if depth == 0 {
                return text;
            }
        } else {
            text = &text[1..];
        }
    }
    ""
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_exactly_the_five_database_tools() {
        let names: Vec<_> = tools().into_iter().map(|tool| tool.metadata.name).collect();
        assert_eq!(
            names,
            [
                "list_database_connections",
                "list_database_schemas",
                "list_schema_objects",
                "get_database_object_description",
                "execute_sql_query",
            ]
        );
    }

    #[test]
    fn only_execute_sql_query_is_not_read_only() {
        for tool in tools() {
            assert_eq!(tool.metadata.read_only, tool.metadata.name != "execute_sql_query", "{}", tool.metadata.name);
        }
    }

    #[test]
    fn execute_sql_query_requires_a_connection_and_a_statement() {
        let tool = tools().into_iter().find(|tool| tool.metadata.name == "execute_sql_query").unwrap();
        let required = tool.metadata.input_schema["required"].as_array().unwrap();
        for name in ["connectionId", "sql"] {
            assert!(required.iter().any(|value| value == name), "{name}");
            assert_eq!(tool.metadata.input_schema["properties"][name]["type"], "string", "{name}");
        }
    }

    #[test]
    fn accepts_select_with_and_explain_past_comments() {
        for sql in [
            "SELECT 1",
            "-- note\nSELECT 1",
            "/* outer /* nested */ comment */ WITH x AS (SELECT 1) SELECT * FROM x",
            "  \n\t EXPLAIN SELECT 1",
        ] {
            assert!(
                matches!(leading_keyword(sql, DbDriver::Postgres).as_deref(), Some("SELECT" | "WITH" | "EXPLAIN")),
                "{sql}"
            );
        }
    }

    /// PostgreSQL ends a leading `--` comment at `\r` too, like the fixed splitter.
    #[test]
    fn a_carriage_return_ends_a_postgres_leading_comment() {
        assert_eq!(leading_keyword("-- note\rSELECT 1", DbDriver::Postgres).as_deref(), Some("SELECT"));
        for driver in [DbDriver::Mysql, DbDriver::Sqlite, DbDriver::Oracle, DbDriver::SqlServer] {
            assert_eq!(leading_keyword("-- note\rSELECT 1", driver), None, "{driver:?}");
        }
    }

    #[test]
    fn refuses_other_leading_keywords() {
        for sql in [
            "INSERT INTO t VALUES (1)",
            "UPDATE t SET x = 1",
            "DELETE FROM t",
            "CREATE TABLE t (x INT)",
            "CALL p()",
            "COPY t FROM stdin",
            "PRAGMA query_only = ON",
            "# comment\nUPDATE t SET x = 1",
        ] {
            let keyword = leading_keyword(sql, DbDriver::Postgres);
            assert!(!matches!(keyword.as_deref(), Some("SELECT" | "WITH" | "EXPLAIN")), "{sql}: {keyword:?}");
        }
    }

    #[test]
    fn errors_hide_the_url_host_and_user() {
        let source = DataSource {
            driver: DbDriver::Postgres,
            host: "db.example.invalid".into(),
            user: "alice@example.com".into(),
            url_only: true,
            url: "postgres://alice%40example.com:pw@db.example.invalid:5432/app".into(),
            ..Default::default()
        };
        for message in [
            "[28P01] password authentication failed for user \"alice@example.com\"".to_owned(),
            "connection to server at db.example.invalid (10.0.0.5), port 5432 failed".to_owned(),
            "user alice%40example.com cannot log in".to_owned(),
            "ALICE%40EXAMPLE.COM cannot log in".to_owned(),
            "Alice%40Example.com cannot log in".to_owned(),
            "DB.EXAMPLE.INVALID refused the connection".to_owned(),
            "could not open postgres://alice%40example.com:pw@db.example.invalid:5432/app".to_owned(),
        ] {
            let error = redact_error(IdeError::invalid(message.clone()), &source);
            let lower = error.message.to_ascii_lowercase();
            for secret in ["alice", "db.example.invalid", "pw@db"] {
                assert!(!lower.contains(secret), "{message} -> {}", error.message);
            }
        }
        // However short: a one- or two-character name is still a configured name.
        let short = DataSource { host: "q".into(), user: "ab".into(), ..Default::default() };
        let error =
            redact_error(IdeError::invalid("password authentication failed for user \"ab\" at q".to_owned()), &short);
        assert!(!error.message.to_ascii_lowercase().contains("ab"), "{}", error.message);
        assert!(!error.message.contains('q'), "{}", error.message);
        assert!(error.message.contains("<redacted>"), "{}", error.message);
    }

    #[test]
    fn an_oracle_tns_descriptor_is_not_shown_as_the_database() {
        let mut source = DataSource {
            driver: DbDriver::Oracle,
            database: "(DESCRIPTION=(HOST=db.local))".into(),
            ..Default::default()
        };
        assert_eq!(database_field(&source), "");
        source.database = "PROD=(DESCRIPTION=(HOST=db.local))".into();
        assert_eq!(database_field(&source), "");
        source.database = "ORCLPDB1".into();
        assert_eq!(database_field(&source), "ORCLPDB1");
    }

    #[tokio::test]
    async fn a_deadline_cancels_the_task_and_awaits_its_cleanup() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let cancel = CancellationToken::new();
        let token = cancel.child_token();
        let cleaned = Arc::new(AtomicBool::new(false));
        let task = {
            let (token, cleaned) = (token.clone(), cleaned.clone());
            async move {
                token.cancelled().await;
                cleaned.store(true, Ordering::SeqCst);
                Err::<(), _>(IdeError::cancelled())
            }
        };
        let error = until_stopped(Duration::from_millis(20), &cancel, &token, task).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::TimedOut);
        assert!(cleaned.load(Ordering::SeqCst), "the task's cleanup ran before the timeout returned");
    }

    #[tokio::test]
    async fn cancelling_the_request_cancels_the_task() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let cancel = CancellationToken::new();
        let token = cancel.child_token();
        let cleaned = Arc::new(AtomicBool::new(false));
        let task = {
            let (token, cleaned) = (token.clone(), cleaned.clone());
            async move {
                token.cancelled().await;
                cleaned.store(true, Ordering::SeqCst);
                Err::<(), _>(IdeError::cancelled())
            }
        };
        let canceller = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            canceller.cancel();
        });
        let error = until_stopped(Duration::from_secs(30), &cancel, &token, task).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert!(cleaned.load(Ordering::SeqCst), "the task's cleanup ran before the call returned");
    }

    #[test]
    fn database_scope_follows_the_schemas_tab() {
        let databases = || ide_db::Databases {
            current: "postgres".into(),
            names: ["postgres", "svc_a_dev", "svc_a_stage", "svc_b_dev"].map(String::from).to_vec(),
        };
        let mut source = DataSource::default();
        assert_eq!(databases_in_scope(&source, databases()).len(), 4);
        source.introspection.all_databases = false;
        source.introspection.databases = vec!["svc_a_*".into(), " ".into()];
        assert_eq!(databases_in_scope(&source, databases()), ["postgres", "svc_a_dev", "svc_a_stage"]);
        source.introspection.databases = vec!["svc_?_dev".into()];
        assert_eq!(databases_in_scope(&source, databases()), ["postgres", "svc_a_dev", "svc_b_dev"]);
        source.options.single_database = true;
        assert_eq!(databases_in_scope(&source, databases()), ["postgres"]);
        source.options.single_database = false;
        source.auth = ide_db::DbAuth::Pgpass;
        assert_eq!(databases_in_scope(&source, databases()), ["postgres"]);
    }

    #[test]
    fn kind_filter_is_case_insensitive_and_routine_covers_functions_and_procedures() {
        assert!(kind_matches(None, "table"));
        assert!(kind_matches(Some("materializedview"), "materializedView"));
        assert!(kind_matches(Some("ROUTINE"), "function"));
        assert!(kind_matches(Some("routine"), "procedure"));
        assert!(!kind_matches(Some("routine"), "table"));
        assert!(!kind_matches(Some("stage"), "table"));
    }
}

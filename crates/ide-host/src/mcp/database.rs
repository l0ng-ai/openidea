//! Database tools: the project's data sources, their schemas and objects, and read-only SQL.

use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::error::ErrorKind;
use ide_core::{IdeError, IdeResult};
use ide_db::{DataSource, DbDriver, DbObjectKind, DbTableKind, SchemaObjects, split};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;

const DEFAULT_MAX_ROWS: usize = 100;
const MAX_ROWS: usize = 1000;
/// UTF-16 units a cell keeps; the rest is reported in `truncated`.
const MAX_CELL_UNITS: usize = 4096;
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);

pub fn tools() -> Vec<Tool> {
    vec![
        list_database_connections(),
        list_database_schemas(),
        list_schema_objects(),
        get_database_object_description(),
        execute_sql_query(),
    ]
}

/// The connection a tool may use. Plugin-owned sources are left out of this first version, so
/// an agent cannot reach a plugin's connection without its grant.
fn connection(call: &Call, id: &str) -> IdeResult<DataSource> {
    call.project()
        .db
        .sources()?
        .into_iter()
        .find(|source| source.id == id && source.plugin_owner.is_none())
        .ok_or_else(|| IdeError::not_found(format!("no data source {id}")))
}

fn driver_name(driver: DbDriver) -> &'static str {
    match driver {
        DbDriver::Sqlite => "SQLite",
        DbDriver::Postgres => "PostgreSQL",
        DbDriver::Mysql => "MySQL",
        DbDriver::SqlServer => "SQL Server",
        DbDriver::Clickhouse => "ClickHouse",
        DbDriver::Oracle => "Oracle",
        DbDriver::Snowflake => "Snowflake",
        DbDriver::Jdbc => "JDBC",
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
}

fn list_database_connections() -> Tool {
    Tool::new(
        "list_database_connections",
        "Lists the project's database connections (data sources): `id`, `name`, `driver`, `database` and `readOnly`.
Use a connection's `id` as `connectionId` in the other database tools.
Never returns passwords, secrets, URLs, hosts or user names.",
        |call| async move {
            let connections: Vec<_> = call
                .project()
                .db
                .sources()?
                .into_iter()
                .filter(|source| source.plugin_owner.is_none())
                .map(|source| ConnectionInfo {
                    id: source.id,
                    name: source.name,
                    driver: source.driver,
                    database: source.database,
                    read_only: source.read_only,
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
Returns `connectionId`, the configured `database`, and `schemas`.",
        |call| async move {
            let connection_id = call.str("connectionId")?;
            let source = connection(&call, &connection_id)?;
            let schemas = call.project().db.schemas(&connection_id).await?;
            Output::json(json!({
                "connectionId": connection_id,
                "database": source.database,
                "schemas": schemas,
            }))
        },
    )
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
}

fn list_schema_objects() -> Tool {
    Tool::new(
        "list_schema_objects",
        "Lists a schema's tables, views, materialized views, routines (functions and procedures), packages, sequences
and other objects, as `{ kind, name }`; table-like objects and routines also carry `comment`, `arguments` and
`returns` when the database has them.
Pass `kind` to filter (case-insensitive): `table`, `view`, `materializedView`, `function`, `procedure`, `package`,
`sequence`, `routine` (functions and procedures), or another object kind the database reports. An unknown kind
returns an empty list.",
        |call| async move {
            let connection_id = call.str("connectionId")?;
            let schema = call.str("schema")?;
            let kind = call.opt_str("kind")?;
            connection(&call, &connection_id)?;
            let db = &call.project().db;
            let tables = db.tables(&connection_id, &schema).await?;
            let objects = db.schema_objects(&connection_id, &schema).await?;
            let objects = schema_objects(tables, objects, kind.as_deref());
            Output::json(json!({
                "connectionId": connection_id,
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
        "Only objects of this kind: table, view, materializedView, function, procedure, package, sequence, routine",
    ))
}

fn schema_objects(tables: Vec<ide_db::TableInfo>, objects: SchemaObjects, wanted: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    for table in tables {
        let kind = match table.kind {
            DbTableKind::Table => "table",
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
        "Describes a table, view or materialized view: columns (type, nullability, default, primary key and comment),
indexes, foreign keys, triggers and the object's comment.
Describing routines, packages and sequences is not supported yet.",
        |call| async move {
            let connection_id = call.str("connectionId")?;
            let schema = call.str("schema")?;
            let object_name = call.str("objectName")?;
            if let Some(kind) = call.opt_str("kind")?
                && !is_table_like_kind(&kind)
            {
                return Err(description_unsupported(&kind));
            }
            connection(&call, &connection_id)?;
            let db = &call.project().db;
            let details = db.table_details(&connection_id, &schema, &object_name).await?;
            if details.columns.is_empty() {
                if let Some(kind) = schema_object_kind(&db.schema_objects(&connection_id, &schema).await?, &object_name)
                {
                    return Err(description_unsupported(kind));
                }
                return Err(IdeError::not_found(format!("{schema}.{object_name}")));
            }
            Output::json(json!({
                "connectionId": connection_id,
                "schema": schema,
                "objectName": object_name,
                "details": details,
            }))
        },
    )
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::required("schema", ParamType::String, "Schema name from `list_database_schemas`"))
    .param(Param::required("objectName", ParamType::String, "Table, view or materialized view name"))
    .param(Param::optional(
        "kind",
        ParamType::String,
        "Object kind from `list_schema_objects`; only table, view and materializedView are described",
    ))
}

fn is_table_like_kind(kind: &str) -> bool {
    ["table", "view", "materializedView"].iter().any(|known| kind.eq_ignore_ascii_case(known))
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
        "describing a {kind} is not supported yet; this tool describes tables, views and materialized views only"
    ))
}

fn execute_sql_query() -> Tool {
    Tool::new(
        "execute_sql_query",
        "Runs one read-only SQL statement (SELECT, WITH or EXPLAIN) against a data source after the user confirms
the exact statement. It runs in a driver-enforced read-only session on SQLite, PostgreSQL, MySQL/MariaDB and
Oracle; other drivers are refused. Multiple statements, writes and DDL are refused.
Returns at most `maxRows` rows (default 100, clamped to 1000), each cell cut to 4096 characters, and gives up
after 30 seconds. The result never includes the data source URL, host or user.",
        execute_query,
    )
    .write()
    .param(Param::required("connectionId", ParamType::String, "Data source id from `list_database_connections`"))
    .param(Param::required(
        "sql",
        ParamType::String,
        "One read-only statement: SELECT, WITH or EXPLAIN; leading SQL comments are allowed",
    ))
    .param(Param::optional(
        "maxRows",
        ParamType::Integer,
        "Rows to return at most (default 100, clamped to 1..=1000)",
    ))
}

async fn execute_query(call: Call) -> IdeResult<Output> {
    let connection_id = call.str("connectionId")?;
    let sql = call.str("sql")?;
    let max_rows = match call.opt_i64("maxRows")? {
        Some(rows) => rows.clamp(1, MAX_ROWS as i64) as usize,
        None => DEFAULT_MAX_ROWS,
    };
    let source = connection(&call, &connection_id)?;
    if !matches!(source.driver, DbDriver::Sqlite | DbDriver::Postgres | DbDriver::Mysql | DbDriver::Oracle) {
        return Err(IdeError::invalid(format!(
            "{} has no read-only session; execute_sql_query runs on SQLite, PostgreSQL, MySQL/MariaDB and Oracle only",
            driver_name(source.driver)
        )));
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
    match leading_keyword(&statement.text) {
        Some(keyword) if matches!(keyword.as_str(), "SELECT" | "WITH" | "EXPLAIN") => {}
        Some(keyword) => {
            return Err(IdeError::invalid(format!(
                "{keyword} is not allowed: execute_sql_query runs SELECT, WITH and EXPLAIN statements only"
            )));
        }
        None => {
            return Err(IdeError::invalid("execute_sql_query runs SELECT, WITH and EXPLAIN statements only"));
        }
    }
    let database = if source.database.is_empty() { "(default)" } else { source.database.as_str() };
    let detail = format!("Driver: {}\nDatabase: {database}\nSQL:\n{}", driver_name(source.driver), statement.text);
    call.confirm(&format!("SQL on {}", source.name), Some(detail)).await?;

    let cancel = call.cancel.child_token();
    let outcome = tokio::time::timeout(
        QUERY_TIMEOUT,
        call.project().db.execute_read_only_query(&connection_id, &statement.text, max_rows, &cancel),
    )
    .await;
    let mut result = match outcome {
        Ok(Ok(result)) => result,
        Ok(Err(mut error)) => {
            if !source.url.is_empty() {
                error.message = error.message.replace(&source.url, "<url>");
            }
            return Err(error);
        }
        Err(_) => {
            cancel.cancel();
            return Err(IdeError::new(
                ErrorKind::TimedOut,
                format!("the statement did not finish within {} seconds", QUERY_TIMEOUT.as_secs()),
            ));
        }
    };
    result.cap_cells(MAX_CELL_UNITS);
    let row_count = result.rows.len();
    Output::json(json!({
        "connectionId": connection_id,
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
fn leading_keyword(sql: &str) -> Option<String> {
    let mut text = sql;
    loop {
        text = text.trim_start();
        if let Some(comment) = text.strip_prefix("--").or_else(|| text.strip_prefix('#')) {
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
            assert!(matches!(leading_keyword(sql).as_deref(), Some("SELECT" | "WITH" | "EXPLAIN")), "{sql}");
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
            let keyword = leading_keyword(sql);
            assert!(!matches!(keyword.as_deref(), Some("SELECT" | "WITH" | "EXPLAIN")), "{sql}: {keyword:?}");
        }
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

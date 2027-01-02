//! Database tools: data sources ([`source`]), connections and statement
//! execution ([`conn`]), introspection, table data paging / editing ([`sql`])
//! and statement splitting ([`split`]), for SQLite, PostgreSQL and MySQL/MariaDB.

mod agent_queries;
pub mod catalog;
mod clickhouse;
mod console_session;
mod external_tunnel;
pub use external_tunnel::stop_external_tunnels_on_exit;
mod jdbc;
mod local_settings;
mod manual_session;
mod pgpass;
mod route;
mod tunnel_approval;
pub use jdbc::{DbJdbcDriver, jdbc_driver_classes};
pub mod conn;
pub mod history;
mod mongo;
mod oracle;
pub mod plan;
pub mod plugin;
pub mod secrets;
mod snowflake;
pub mod source;
pub mod split;
pub mod sql;
pub mod tools;
mod watch;
pub use watch::SourcesWatch;
pub mod workspace;
pub mod workspace_input;

pub use agent_queries::validate_agent_query;
pub use catalog::{CatalogDatabase, CatalogSchema, SourceCatalog};
pub use conn::{Held, Pool, QueryResult, ResultColumn, TruncatedCell};
pub use history::HistoryEntry;
pub use manual_session::DbTransactionOutcome;
pub use plan::{PlanNode, PlanProperty};
pub use source::{
    DataSource, DbAuth, DbColor, DbDriver, DbDuckLake, DbDuckLakeKind, DbExternalTunnel, DbIntrospection, DbOptions,
    DbProperty, DbSchemaSelection, DbSnowflake, DbSnowflakeAuth, DbSourceFolder, DbSsh, DbSshAuth, DbSslMode, DbTxMode,
    DbVirtualForeignKey, DbVisibilityChange,
};
pub use sql::{CellValue, DbRowEdit, SortKey};

use history::HistoryStore;
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use ide_ssh::{SshManager, SshTarget, Tunnel};
use parking_lot::Mutex;
use secrets::SecretStore;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbTableKind {
    Table,
    ForeignTable,
    View,
    MaterializedView,
}

impl DbTableKind {
    fn from_catalog(kind: Option<&str>) -> Self {
        match kind {
            Some("foreign table") => Self::ForeignTable,
            Some("view") => Self::View,
            Some("materialized view") => Self::MaterializedView,
            _ => Self::Table,
        }
    }
}

/// Schema objects other than tables and columns (Go to DDL, Drop).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbObjectKind {
    Function,
    Procedure,
    Package,
    Trigger,
    Sequence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTriggerInfo")]
pub struct TriggerInfo {
    pub name: String,
    /// `before`, `after`, `instead of`.
    pub timing: String,
    /// `insert`, `update or delete`…
    pub events: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbCheckInfo")]
pub struct CheckInfo {
    pub name: String,
    /// The condition as the catalog prints it (`(qty > 0)`), with or without its parentheses.
    pub expression: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbRoutineInfo")]
pub struct RoutineInfo {
    pub name: String,
    /// `Function` or `Procedure`.
    pub kind: DbObjectKind,
    pub arguments: String,
    /// Result type of a function.
    pub returns: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbSequenceInfo")]
pub struct SequenceInfo {
    pub name: String,
    pub data_type: String,
}

/// An Oracle package (its procedures and functions are not listed separately).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbPackageInfo")]
pub struct PackageInfo {
    pub name: String,
}

/// A schema's routines (procedures and functions), packages and sequences.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbSchemaObjects")]
pub struct SchemaObjects {
    pub routines: Vec<RoutineInfo>,
    pub packages: Vec<PackageInfo>,
    pub sequences: Vec<SequenceInfo>,
    /// Objects of kinds only some databases have (Snowflake stages, streams, tasks…).
    #[serde(default)]
    pub others: Vec<SchemaObject>,
}

/// A schema object the tree lists by name under a folder of its kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbSchemaObject")]
pub struct SchemaObject {
    /// `stage`, `stream`, `task`, `pipe`, `fileFormat`.
    pub kind: String,
    pub name: String,
    /// What the list says about it (a stage's type, a stream's table, a task's schedule).
    pub detail: String,
}

/// The kinds of objects that belong to no schema.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbServerObjectKind {
    AccessMethod,
    Cast,
    Collation,
    EventTrigger,
    Extension,
    ForeignDataWrapper,
    ForeignServer,
    Language,
    LinkedServer,
    Login,
    Publication,
    Role,
    ServerRole,
    Tablespace,
    User,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbServerObject")]
pub struct ServerObject {
    pub name: String,
    /// An extension's version, a foreign server's wrapper, an event trigger's event.
    #[serde(default)]
    #[specta(optional)]
    pub detail: Option<String>,
}

/// The objects of one kind, by name; empty when there are none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbServerObjectGroup")]
pub struct ServerObjectGroup {
    pub kind: DbServerObjectKind,
    pub objects: Vec<ServerObject>,
}

/// The objects that belong to no schema. A kind the database doesn't have, or the login may not
/// read, is absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbServerObjects")]
pub struct ServerObjects {
    /// The server's: the same for each of its databases.
    pub server: Vec<ServerObjectGroup>,
    /// Those of the database the target connects to.
    pub database: Vec<ServerObjectGroup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTableInfo")]
pub struct TableInfo {
    pub name: String,
    pub kind: DbTableKind,
    /// The table's or view's comment; `None` when it has none, or the engine keeps no comments.
    #[serde(default)]
    #[specta(optional)]
    pub comment: Option<String>,
    /// For a PostgreSQL declarative partition, its parent partitioned table as `schema.name`.
    /// `None` for plain tables and views; the parent may live in another schema.
    #[serde(default)]
    #[specta(optional)]
    pub parent: Option<String>,
    /// Made by the database itself (Oracle): a materialized view's log or a table of a domain index.
    #[serde(default)]
    #[specta(optional)]
    pub generated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTableSize")]
pub struct TableSize {
    pub name: String,
    pub data_bytes: u64,
    /// Some MySQL-compatible engines report NULL for INDEX_LENGTH.
    pub index_bytes: Option<u64>,
    pub total_bytes: u64,
}

impl TableSize {
    fn from_row(driver: DbDriver, row: Vec<Option<String>>) -> Option<Self> {
        let mut items = row.into_iter();
        let name = items.next().flatten()?;
        let bytes: u64 = items.next().flatten()?.parse().ok()?;
        let index_bytes = items.next()?.map(|value| value.parse::<u64>()).transpose().ok()?;
        let (data_bytes, index_bytes, total_bytes) = match driver {
            DbDriver::Postgres => {
                // The server computes the figures separately while the relation may be changing.
                let indexes = index_bytes?.min(bytes);
                (bytes - indexes, Some(indexes), bytes)
            }
            _ => (bytes, index_bytes, bytes.checked_add(index_bytes.unwrap_or_default())?),
        };
        Some(Self { name, data_bytes, index_bytes, total_bytes })
    }
}

/// Non-secret identity of an already-connected data source target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectedSourceInfo {
    pub source_id: String,
    pub name: String,
    pub driver: DbDriver,
    pub database: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbColumnInfo")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary_key: bool,
    /// `None` when it has none, or the engine keeps no comments.
    #[serde(default)]
    #[specta(optional)]
    pub comment: Option<String>,
    /// The constraint that holds the default, which SQL Server drops by name. `None` on the other engines.
    #[serde(default)]
    #[specta(optional)]
    pub default_constraint: Option<String>,
    /// How the database fills the column by itself; `None` when it doesn't, and on engines that don't tell.
    #[serde(default)]
    #[specta(optional)]
    pub generation: Option<DbColumnGeneration>,
    /// How a computed column is kept, or which kind of identity it is; `None` for a sequence's default.
    #[serde(default)]
    #[specta(optional)]
    pub generation_kind: Option<DbGenerationKind>,
    /// A computed column's expression as the database prints it; `None` where it can't be read (SQLite).
    /// Oracle has it in `default` too.
    #[serde(default)]
    #[specta(optional)]
    pub generation_expression: Option<String>,
    /// Where an identity starts and its step, as SQL Server's `IDENTITY(…)` takes them (`1, 1`); `None` on
    /// the engines that don't tell (MySQL, SQLite).
    #[serde(default)]
    #[specta(optional)]
    pub identity_seed: Option<String>,
    /// MySQL: the column's collation, when it isn't the table's.
    #[serde(default)]
    #[specta(optional)]
    pub collation: Option<String>,
    /// MySQL: what else its definition says, as SQL (`on update CURRENT_TIMESTAMP`, `invisible`).
    #[serde(default)]
    #[specta(optional)]
    pub attributes: Option<String>,
}

/// The clauses of a MySQL column's `extra` that no other field has.
fn mysql_attributes(extra: &str) -> Option<String> {
    let words: Vec<_> = extra.split([' ', ',']).filter(|w| !w.is_empty()).collect();
    let is = |i: usize, word: &str| words.get(i).is_some_and(|w| w.eq_ignore_ascii_case(word));
    let mut out = Vec::new();
    if let Some(i) = (0..words.len()).find(|&i| is(i, "on") && is(i + 1, "update")) {
        out.extend(words.get(i + 2).map(|time| format!("on update {time}")));
    }
    if (0..words.len()).any(|i| is(i, "invisible")) {
        out.push("invisible".into());
    }
    (!out.is_empty()).then(|| out.join(" "))
}

impl ColumnInfo {
    /// A row of [`sql::columns`], or of the JDBC bridge's `columns`, which ends at the comment.
    fn from_row(row: Vec<Option<String>>) -> Option<Self> {
        let mut it = row.into_iter();
        let mut column = Self {
            name: it.next().flatten()?,
            data_type: it.next().flatten().unwrap_or_default(),
            nullable: flag(&it.next().flatten()),
            default: it.next().flatten(),
            primary_key: flag(&it.next().flatten()),
            comment: it.next().flatten().filter(|c| !c.is_empty()),
            ..Default::default()
        };
        (column.generation, column.generation_kind) = generation(it.next().flatten().as_deref());
        column.default_constraint = it.next().flatten();
        // PostgreSQL starts a `CASE` on a new line.
        column.generation_expression = it.next().flatten().map(|e| e.trim().to_owned());
        column.identity_seed = it.next().flatten();
        column.collation = it.next().flatten();
        column.attributes = it.next().flatten().and_then(|extra| mysql_attributes(&extra));
        Some(column)
    }
}

/// A column whose value the database makes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbColumnGeneration {
    /// Computed from an expression; the database refuses a written value.
    Computed,
    /// Filled when no value is given: an identity, an auto-increment or, on PostgreSQL only, a default
    /// of a sequence's next number (`nextval(`). Oracle's `seq.nextval` and SQL Server's
    /// `NEXT VALUE FOR` defaults are not marked.
    Generated,
}

/// More about a [`DbColumnGeneration`]: the first two are of a computed column, the last two of an identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbGenerationKind {
    /// The value is kept in the table.
    Stored,
    /// The value is computed when it is read.
    Virtual,
    /// The database refuses a written value.
    Always,
    /// A written value is kept: also MySQL's and SQLite's auto-increment.
    ByDefault,
}

/// What the mark of [`sql::columns`] tells.
fn generation(mark: Option<&str>) -> (Option<DbColumnGeneration>, Option<DbGenerationKind>) {
    use DbColumnGeneration::{Computed, Generated};
    match mark {
        Some("s") => (Some(Computed), Some(DbGenerationKind::Stored)),
        Some("v") => (Some(Computed), Some(DbGenerationKind::Virtual)),
        Some("a") => (Some(Generated), Some(DbGenerationKind::Always)),
        Some("d") => (Some(Generated), Some(DbGenerationKind::ByDefault)),
        Some("g") => (Some(Generated), None),
        _ => (None, None),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbIndexInfo")]
pub struct IndexInfo {
    pub name: String,
    pub unique: bool,
    pub columns: Vec<String>,
    /// The key this index enforces; such an index is dropped with its constraint, not `drop index`.
    /// `None` for a plain index, and on engines that don't tell.
    #[serde(default)]
    #[specta(optional)]
    pub key: Option<DbKeyKind>,
}

/// A table key backed by an index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbKeyKind {
    Primary,
    Unique,
}

impl DbKeyKind {
    /// The [`sql::indexes`] key column: `p` (primary key), `u` (unique constraint).
    fn from_catalog(v: Option<&str>) -> Option<Self> {
        match v {
            Some("p") => Some(Self::Primary),
            Some("u") => Some(Self::Unique),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTableDetails")]
pub struct TableDetails {
    /// Whether it is a [`DbTableKind::ForeignTable`], for a caller that has no table list.
    #[serde(default)]
    #[specta(optional)]
    pub foreign_table: bool,
    /// The table's comment; `None` when it has none, or the engine keeps no comments.
    #[serde(default)]
    #[specta(optional)]
    pub comment: Option<String>,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKey>,
    pub triggers: Vec<TriggerInfo>,
    /// The check constraints; empty on the engines [`sql::checks`] doesn't cover.
    #[serde(default)]
    #[specta(optional)]
    pub checks: Vec<CheckInfo>,
    /// The role owning the table (PostgreSQL); `None` where the schema owns its tables.
    #[serde(default)]
    #[specta(optional)]
    pub owner: Option<String>,
    /// The table's tablespace. When it names none: the database's default one (PostgreSQL), or
    /// empty (MySQL). On SQL Server the filegroup. `None` for a partitioned table on
    /// SQL Server and Oracle.
    #[serde(default)]
    #[specta(optional)]
    pub tablespace: Option<String>,
    /// The tablespaces to choose from (Oracle).
    #[serde(default)]
    #[specta(optional)]
    pub tablespaces: Option<Vec<String>>,
    /// The table access method (PostgreSQL's `heap`, …) or storage engine (MySQL's `InnoDB`, …);
    /// `None` for PostgreSQL's partitioned tables, and on the engines without one.
    #[serde(default)]
    #[specta(optional)]
    pub access_method: Option<String>,
    /// The storage engines the server offers for a table (MySQL).
    #[serde(default)]
    #[specta(optional)]
    pub engines: Option<Vec<String>>,
    /// The storage parameters set on the table, as `(name, value)`: PostgreSQL's reloptions,
    /// its TOAST table's prefixed `toast.`; MySQL's row format and create options; SQL Server's
    /// `data_compression`, `mixed` or `mixed columnstore` when the partitions differ; Oracle's
    /// `pctfree`, `initrans` and `data_compression`. `None` on the engines without any.
    #[serde(default)]
    #[specta(optional)]
    pub storage_options: Option<Vec<(String, String)>>,
    /// The partition key (`RANGE (created)`), or SQL Server's partition scheme and column
    /// (`by_year (created)`); `None` when the table isn't partitioned.
    #[serde(default)]
    #[specta(optional)]
    pub partitioning: Option<String>,
    /// Whether the table is logged, unlogged or temporary (PostgreSQL).
    #[serde(default)]
    #[specta(optional)]
    pub persistence: Option<DbPersistence>,
}

/// The keys, indexes, checks and triggers of one table or view, as in its [`TableDetails`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTableElements")]
pub struct TableElements {
    pub table: String,
    /// The primary key's columns, in key order; empty when there is none.
    pub primary_key: Vec<String>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKey>,
    pub triggers: Vec<TriggerInfo>,
    pub checks: Vec<CheckInfo>,
}

/// Whether a table's changes are written to the write-ahead log, and whether it outlives the session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbPersistence {
    Permanent,
    Unlogged,
    Temporary,
}

impl DbPersistence {
    /// PostgreSQL's `pg_class.relpersistence`.
    fn from_catalog(v: &str) -> Option<Self> {
        match v {
            "p" => Some(Self::Permanent),
            "u" => Some(Self::Unlogged),
            "t" => Some(Self::Temporary),
            _ => None,
        }
    }
}

/// One object privilege on a table: `grantee` may run `privilege` (`SELECT`, …), granted
/// by `grantor` (unknown on MySQL), and may grant it on when `grantable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTableGrant")]
pub struct TableGrant {
    pub grantee: String,
    pub grantor: Option<String>,
    pub privilege: String,
    pub grantable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbCompletionColumn")]
pub struct CompletionColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    /// Has a default (or is generated): optional in INSERT.
    pub has_default: bool,
    /// The column's comment; `None` when it has none, or the engine keeps no comments.
    #[serde(default)]
    #[specta(optional)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbCompletionTable")]
pub struct CompletionTable {
    pub schema: String,
    pub name: String,
    pub kind: DbTableKind,
    pub columns: Vec<CompletionColumn>,
}

/// `schema.table (columns) REFERENCES ref_schema.ref_table (ref_columns)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbForeignKey")]
pub struct ForeignKey {
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    /// The constraint's name. Only table details read it, and SQLite's keys have none.
    #[serde(default)]
    #[specta(optional)]
    pub name: Option<String>,
    /// Only table details read the actions; `None` there means the engine doesn't report one.
    #[serde(default)]
    #[specta(optional)]
    pub on_delete: Option<DbReferentialAction>,
    #[serde(default)]
    #[specta(optional)]
    pub on_update: Option<DbReferentialAction>,
}

/// What a foreign key does to the referencing rows when the referenced row is deleted or updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbReferentialAction {
    NoAction,
    Restrict,
    Cascade,
    SetNull,
    SetDefault,
}

impl DbReferentialAction {
    /// PostgreSQL's `pg_constraint` letters, and the rule names of the other catalogs
    /// (`SET NULL`, SQL Server's `SET_NULL`).
    fn from_catalog(v: Option<&str>) -> Option<Self> {
        match v?.trim().to_ascii_uppercase().replace('_', " ").as_str() {
            "A" | "NO ACTION" => Some(Self::NoAction),
            "R" | "RESTRICT" => Some(Self::Restrict),
            "C" | "CASCADE" => Some(Self::Cascade),
            "N" | "SET NULL" => Some(Self::SetNull),
            "D" | "SET DEFAULT" => Some(Self::SetDefault),
            _ => None,
        }
    }
}

/// The schema model SQL completion and resolution work from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbCompletion")]
pub struct CompletionModel {
    /// Schema unqualified names resolve to.
    pub default_schema: String,
    pub tables: Vec<CompletionTable>,
    pub foreign_keys: Vec<ForeignKey>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTablePage")]
pub struct TablePage {
    pub result: QueryResult,
    pub details: TableDetails,
    pub offset: f64,
}

/// What a Snowflake session computes with and acts as, and what it may switch to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbSessionContext")]
pub struct SessionContext {
    /// Empty: no warehouse is in use.
    pub warehouse: String,
    pub role: String,
    pub warehouses: Vec<String>,
    pub roles: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbDatabases")]
pub struct Databases {
    /// The database the data source connects to (its setting, or the server default).
    pub current: String,
    pub names: Vec<String>,
}

/// Limits of [`DbManager::database_names`]: a list to choose from, read in the background.
const MAX_NAMES: usize = 10_000;
const NAMES_TIMEOUT: Duration = Duration::from_secs(20);

/// Connections of one project's data sources, keyed by connection target (see [`split_target`]).
pub struct DbManager {
    root: PathBuf,
    pools: Mutex<HashMap<String, Arc<route::ConnectionSlot>>>,
    routes: route::Routes,
    project_trust: Arc<std::sync::atomic::AtomicBool>,
    local_external_tunnels: bool,
    /// App-wide SSH connections and host-key trust.
    ssh: Arc<SshManager>,
    /// JDKs for custom JDBC drivers, asked on every connect ([`DbManager::with_jdbc_jdks`]).
    jdbc_jdks: jdbc::JdkCandidates,
    saved_passwords: Arc<SecretStore>,
    /// Directory of the global data sources and their saved passwords ([`DbManager::with_global_sources`]).
    global: Option<(PathBuf, Arc<SecretStore>)>,
    history: Arc<HistoryStore>,
    /// What introspection read of each data source, kept between runs.
    catalogs: catalog::CatalogStore,
    /// Records executed statements in the history off the async threads, in order.
    recorder: std::sync::mpsc::Sender<(String, String, f64)>,
    /// Passwords entered this session (not saved, or not yet), by credential key.
    session_passwords: Mutex<HashMap<String, String>>,
    /// Manual-commit data sources, each with the connection of its open
    /// transaction (taken by the first statement after a commit / rollback).
    sessions: Mutex<HashMap<String, Session>>,
    /// Result pages read on from where the previous page stopped, not by running the statement again.
    cursors: conn::Cursors,
    workspace_run: tokio::sync::Mutex<()>,
    /// The data sources as last read from disk, for [`DbManager::reconcile_sources`]
    /// (`None` until [`DbManager::watch_sources`]).
    on_disk: Mutex<Option<Vec<DataSource>>>,
}

use manual_session::Session;

/// A SQL editor's connection identity within the owning project's lifetime.
#[derive(Clone, Copy)]
pub struct ConsoleId<'a> {
    pub window: &'a str,
    pub path: &'a str,
    expected_manual: Option<bool>,
    /// Keeps its connection from the first statement on, not from the first that needs one.
    script: bool,
}

impl<'a> ConsoleId<'a> {
    pub const fn new(window: &'a str, path: &'a str) -> Self {
        Self { window, path, expected_manual: None, script: false }
    }

    /// A run of statements outside any console, `run` naming it uniquely in `window`. It runs on one
    /// connection, as each database's own client runs a script, and releasing it with
    /// [`DbManager::release_target_console`] closes that connection instead of returning it to the
    /// pool with the session state the script left.
    pub const fn script(window: &'a str, run: &'a str) -> Self {
        Self { window, path: run, expected_manual: None, script: true }
    }

    pub fn expecting_manual(mut self, manual: Option<bool>) -> Self {
        self.expected_manual = manual;
        self
    }
}

fn postgres_console_mode_changed() -> IdeError {
    IdeError::new(
        ErrorKind::OutOfSync,
        "PostgreSQL console transaction mode changed. Set the mode again before running SQL.",
    )
}

const MAX_META_ROWS: usize = 100_000;
/// Completion columns of the default schema, which are read without the shared cap.
const MAX_SCHEMA_COMPLETION_ROWS: usize = 1_000_000;

/// Rows of catalog query `q`, run again as [`sql::postgres_legacy`] when a PostgreSQL server's
/// catalog lacks a column it reads (openGauss, PostgreSQL 9).
async fn catalog_rows(pool: &Pool, q: &str) -> IdeResult<Vec<Vec<Option<String>>>> {
    match pool.rows(q, MAX_META_ROWS).await {
        Err(e) if pool.driver() == DbDriver::Postgres => match sql::postgres_legacy(q) {
            Some(legacy) => pool.rows(&legacy, MAX_META_ROWS).await.map_err(|_| e),
            None => Err(e),
        },
        rows => rows,
    }
}

type Rows = Vec<Vec<Option<String>>>;

/// Rows of catalog query `q`; none without one, or, with `what` in the log, on a server that refuses it.
async fn optional_rows(pool: &Pool, what: &str, q: Option<&str>) -> Rows {
    let Some(q) = q else { return Vec::new() };
    pool.rows(q, MAX_META_ROWS).await.unwrap_or_else(|e| {
        tracing::warn!("{what}: {}", e.message);
        Vec::new()
    })
}

/// [`sql::indexes`] rows as `(table, index)`.
fn read_indexes(rows: Rows) -> Vec<(String, IndexInfo)> {
    let mut out: Vec<(String, IndexInfo)> = Vec::new();
    // Not only the row before: a catalog that sorts without case mixes the rows of `Orders` and `orders`.
    let mut known = HashMap::<(String, String), usize>::new();
    for r in rows {
        let mut it = r.into_iter();
        let mut next = || it.next().flatten();
        let (Some(name), unique, Some(column), key) = (next(), next(), next(), next()) else { continue };
        let table = next().unwrap_or_default();
        let at = *known.entry((table.clone(), name.clone())).or_insert(out.len());
        match out.get_mut(at) {
            Some((_, index)) => index.columns.push(column),
            None => out.push((
                table,
                IndexInfo {
                    name,
                    unique: flag(&unique),
                    columns: vec![column],
                    key: DbKeyKind::from_catalog(key.as_deref()),
                },
            )),
        }
    }
    out
}

/// [`sql::triggers`] rows as `(table, trigger)`.
fn read_triggers(driver: DbDriver, rows: Rows) -> Vec<(String, TriggerInfo)> {
    rows.into_iter()
        .filter_map(|r| {
            let mut it = r.into_iter();
            let name = it.next().flatten()?;
            let mut next = || it.next().flatten().unwrap_or_default();
            let (timing, events) = match driver {
                DbDriver::Sqlite => sql::sqlite_trigger_event(&next()),
                _ => (next(), next()),
            };
            Some((next(), TriggerInfo { name, timing, events }))
        })
        .collect()
}

/// [`sql::checks`] rows as `(table, check)`.
fn read_checks(driver: DbDriver, rows: Rows) -> Vec<(String, CheckInfo)> {
    rows.into_iter()
        .filter_map(|r| {
            let mut it = r.into_iter();
            let name = it.next().flatten()?;
            let expression = sql::check_expression(driver, &it.next().flatten()?)?;
            Some((it.next().flatten().unwrap_or_default(), CheckInfo { name, expression }))
        })
        .collect()
}

/// MySQL's [`sql::table_properties`] row and `SHOW CREATE TABLE` into `details`.
fn read_mysql_properties(details: &mut TableDetails, row: Vec<Option<String>>, ddl: Option<&str>) {
    let mut it = row.into_iter().map(|v| v.filter(|v| !v.is_empty()));
    let mut next = || it.next().flatten();
    details.access_method = next();
    details.engines = next().map(|engines| engines.split(',').map(str::to_owned).collect());
    // The format in use, which `create_options` has only when the table names one.
    let mut options: Vec<_> =
        next().map(|format| ("row_format".to_owned(), format.to_ascii_lowercase())).into_iter().collect();
    options.extend(
        sql::mysql_create_options(&next().unwrap_or_default()).into_iter().filter(|(name, _)| name != "row_format"),
    );
    details.storage_options = Some(options);
    let names_tablespace = next().is_some();
    details.comment = next();
    if let Some(ddl) = ddl {
        let (tablespace, partitioning) = sql::mysql_ddl_properties(ddl);
        details.tablespace = names_tablespace.then(|| tablespace.unwrap_or_default());
        details.partitioning = partitioning;
    }
}

/// Oracle's [`sql::table_properties`] row into `details`.
fn read_oracle_properties(details: &mut TableDetails, row: Vec<Option<String>>) {
    let mut it = row.into_iter().map(|v| v.filter(|v| !v.is_empty()));
    let mut next = || it.next().flatten();
    details.tablespace = next();
    details.partitioning = next();
    if next().as_deref() == Some("Y") {
        details.persistence = Some(DbPersistence::Temporary);
    }
    let options = [("pctfree", next()), ("initrans", next()), ("data_compression", next())];
    details.comment = next();
    // Only a table with a tablespace of its own can be moved: not a partitioned or temporary one.
    if details.tablespace.is_some() {
        details.storage_options =
            Some(options.into_iter().filter_map(|(name, value)| Some((name.to_owned(), value?))).collect());
    }
}

/// SQL Server's [`sql::table_properties`] row into `details`.
fn read_sqlserver_properties(details: &mut TableDetails, row: Vec<Option<String>>) {
    let mut it = row.into_iter();
    let mut next = || it.next().flatten();
    details.tablespace = next();
    details.partitioning = next();
    if let (Some(lowest), Some(highest)) = (next(), next()) {
        let compression = match (lowest == highest, lowest.starts_with("COLUMNSTORE")) {
            (true, _) => lowest.to_ascii_lowercase(),
            (false, true) => "mixed columnstore".to_owned(),
            (false, false) => "mixed".to_owned(),
        };
        details.storage_options = Some(vec![("data_compression".to_owned(), compression)]);
    }
}

/// PostgreSQL's [`sql::table_properties`] row into `details`.
fn read_table_properties(details: &mut TableDetails, row: Vec<Option<String>>) {
    let mut it = row.into_iter().map(|v| v.filter(|v| !v.is_empty()));
    let mut next = || it.next().flatten();
    details.owner = next();
    details.tablespace = next();
    details.access_method = next();
    details.storage_options = Some(
        next()
            .unwrap_or_default()
            .lines()
            .filter_map(|o| o.split_once('='))
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect(),
    );
    details.partitioning = next();
    details.persistence = next().as_deref().and_then(DbPersistence::from_catalog);
    // PostgreSQL's `table_properties` carries the comment as its last column, so reading it here
    // saves the separate query `table_comment` would make on the same `pg_class` row.
    if let Some(comment) = next() {
        // `table_comment` this replaces yielded `NULL` or empty for no comment, so an empty
        // comment must not become `Some("")` — the DDL would emit an empty `COMMENT ON`.
        if !comment.is_empty() {
            details.comment = Some(comment);
        }
    }
    // The rows of a foreign table are stored elsewhere, so PostgreSQL refuses to set these.
    details.foreign_table = next().is_some();
    if details.foreign_table {
        (details.tablespace, details.storage_options, details.persistence) = (None, None, None);
    }
}

fn flag(v: &Option<String>) -> bool {
    matches!(v.as_deref(), Some("1" | "t" | "true" | "YES"))
}

/// Groups [`sql::foreign_keys`] rows into keys; a missing ref column (SQLite's
/// implicit primary key reference) takes the referenced table's primary key.
/// [`sql::table_foreign_keys`] rows add the actions, and `named` keeps the constraint name.
fn group_foreign_keys(rows: Vec<Vec<Option<String>>>, tables: &[CompletionTable], named: bool) -> Vec<ForeignKey> {
    let mut out: Vec<(String, ForeignKey)> = Vec::new();
    for r in rows {
        let mut it = r.into_iter();
        let mut next = || it.next().flatten();
        let (Some(schema), Some(table), Some(constraint), Some(column), ref_schema, Some(ref_table), ref_column) =
            (next(), next(), next(), next(), next(), next(), next())
        else {
            continue;
        };
        let (on_delete, on_update) = (next(), next());
        let ref_schema = ref_schema.unwrap_or_else(|| schema.clone());
        let same = |(c, k): &(String, ForeignKey)| *c == constraint && k.schema == schema && k.table == table;
        if !out.last().is_some_and(same) {
            out.push((
                constraint.clone(),
                ForeignKey {
                    schema,
                    table,
                    columns: Vec::new(),
                    ref_schema,
                    ref_table,
                    ref_columns: Vec::new(),
                    name: named.then_some(constraint),
                    on_delete: DbReferentialAction::from_catalog(on_delete.as_deref()),
                    on_update: DbReferentialAction::from_catalog(on_update.as_deref()),
                },
            ));
        }
        let key = &mut out.last_mut().expect("pushed above").1;
        key.columns.push(column);
        key.ref_columns.extend(ref_column);
    }
    out.into_iter()
        .filter_map(|(_, mut k)| {
            if k.ref_columns.is_empty() {
                let Some(target) = tables.iter().find(|t| t.schema == k.ref_schema && t.name == k.ref_table) else {
                    // Resolved by the caller (or dropped) when there is no table list.
                    return tables.is_empty().then_some(k);
                };
                k.ref_columns = target.columns.iter().filter(|c| c.primary_key).map(|c| c.name.clone()).collect();
            }
            (k.ref_columns.len() == k.columns.len()).then_some(k)
        })
        .collect()
}

/// Connection target: a data source id (its configured database), or
/// `<id>:<database>` for another database of the same server. Data source ids
/// never contain `:`.
/// Snowflake is HTTPS to a named host: a tunnel's local end cannot pass its certificate check.
fn tunneled(driver: DbDriver) -> bool {
    !matches!(driver, DbDriver::Sqlite | DbDriver::Snowflake | DbDriver::Jdbc)
}

/// The database host and port the SSH host forwards to.
fn tunnel_target(source: &DataSource) -> (&str, u16) {
    let port = source.port.or(source.driver.default_port()).unwrap_or_default();
    (if source.host.trim().is_empty() { "localhost" } else { source.host.trim() }, port)
}

/// Whether the source is a DuckDB database: a `DbDriver::Jdbc` source whose vendor is `duckdb`
/// (or whose URL says so), since `DbDriver` has no variant of its own.
pub fn is_duckdb(source: &DataSource) -> bool {
    const PREFIX: &str = "jdbc:duckdb:";
    source.driver == DbDriver::Jdbc
        && (source.vendor == "duckdb"
            || source.url.trim().get(..PREFIX.len()).is_some_and(|url| url.eq_ignore_ascii_case(PREFIX)))
}

async fn duckdb_catalog(pool: &Pool, database: &str) -> IdeResult<Vec<CatalogSchema>> {
    // List empty schemas too and put all schema names before the bounded table rows.
    const MAX_CATALOG_ROWS: usize = 20_000;
    let name = sql::quote_literal(DbDriver::Jdbc, database);
    let query = format!(
        "SELECT schema_name AS schema, NULL::VARCHAR AS name, NULL::VARCHAR AS kind, NULL::VARCHAR AS comment \
         FROM system.main.duckdb_schemas() WHERE database_name = {name} \
         UNION ALL \
         SELECT table_schema, table_name, lower(table_type), table_comment \
         FROM system.information_schema.tables WHERE table_catalog = {name} \
         ORDER BY name NULLS FIRST, schema LIMIT {MAX_CATALOG_ROWS}"
    );
    let mut schemas = BTreeMap::<String, Vec<TableInfo>>::new();
    for row in pool.rows(&query, MAX_CATALOG_ROWS).await? {
        let mut values = row.into_iter();
        let Some(Some(schema)) = values.next() else { continue };
        let tables = schemas.entry(schema).or_default();
        if let Some(Some(name)) = values.next() {
            tables.push(TableInfo {
                name,
                kind: DbTableKind::from_catalog(values.next().flatten().as_deref()),
                comment: values.next().flatten().filter(|comment| !comment.is_empty()),
                parent: None,
                generated: false,
            });
        }
    }
    Ok(schemas.into_iter().map(|(name, tables)| CatalogSchema { name, tables }).collect())
}

pub fn split_target(target: &str) -> (&str, Option<&str>) {
    match target.split_once(':') {
        Some((id, db)) if !db.is_empty() => (id, Some(db)),
        Some((id, _)) => (id, None),
        None => (target, None),
    }
}

fn reject_duck_lake_password(password: Option<&str>) -> IdeResult<()> {
    if password.is_some_and(|p| !p.is_empty()) {
        return Err(IdeError::invalid("DuckLake uses a catalog file or named secret without a JDBC or SSH password"));
    }
    Ok(())
}

/// Says which leg failed when the database is unreachable from the SSH host.
fn through_tunnel(e: IdeError, source: &DataSource, via: Option<&str>) -> IdeError {
    let Some(via) = via.filter(|_| e.kind == ErrorKind::Io) else { return e };
    let port = source.port.or(source.driver.default_port()).unwrap_or_default();
    IdeError::new(
        ErrorKind::Io,
        format!("{} through the SSH tunnel ({}:{port} as seen from {via})", e.message, source.host),
    )
}

/// Options › Run keep-alive query: pings the pool until it is closed or dropped
/// (a dropped SSH tunnel or an idle-killing proxy stays alive meanwhile).
pub(crate) fn keep_alive(pool: &Arc<Pool>, every: Duration) {
    let pool = Arc::downgrade(pool);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            tick.tick().await;
            let Some(p) = pool.upgrade().filter(|p| !p.is_closed()) else { break };
            if let Err(e) = p.ping().await {
                tracing::info!("keep-alive: {}", e.message);
            }
        }
    });
}

/// Rolls back a session's transaction and releases its connection.
async fn end_session(session: &Session) {
    let _ = session.rollback_and_release().await;
}

impl DbSsh {
    fn target(&self) -> SshTarget {
        SshTarget {
            host: self.host.clone(),
            port: self.port,
            user: self.user.clone(),
            auth: self.auth,
            key_file: self.key_file.clone(),
            proxy: None,
        }
    }
}

impl DbManager {
    /// `passwords` / `history` are the app-wide files of saved passwords
    /// ([`SecretStore`]) and query history ([`HistoryStore`]).
    pub fn new(root: PathBuf, passwords: PathBuf, history: PathBuf, ssh: Arc<SshManager>) -> Self {
        // Beside the query history, in the app data directory.
        let catalogs = history.parent().unwrap_or(&root).join("db-catalogs");
        let catalogs = catalog::CatalogStore::new(catalogs, &root);
        let history = Arc::new(HistoryStore::new(history, &root));
        let (recorder, statements) = std::sync::mpsc::channel::<(String, String, f64)>();
        {
            let history = history.clone();
            let spawned = std::thread::Builder::new().name("openidea-db-history".into()).spawn(move || {
                for (source, text, time) in statements {
                    if let Err(e) = history.add(&source, &text, time) {
                        tracing::warn!("{}", e.message);
                    }
                }
            });
            if let Err(e) = spawned {
                tracing::warn!("query history recorder: {e}");
            }
        }
        Self {
            saved_passwords: Arc::new(SecretStore::new(passwords, &root)),
            global: None,
            history,
            catalogs,
            recorder,
            root,
            pools: Mutex::default(),
            routes: Mutex::default(),
            project_trust: Arc::default(),
            local_external_tunnels: false,
            ssh,
            jdbc_jdks: Arc::new(|| ide_sdk::java::installed_jdks().to_vec()),
            session_passwords: Mutex::default(),
            on_disk: Mutex::default(),
            sessions: Mutex::default(),
            cursors: conn::Cursors::default(),
            workspace_run: tokio::sync::Mutex::new(()),
        }
    }

    /// Which JDKs custom JDBC drivers try, best first; by default the installed ones.
    pub fn with_jdbc_jdks(mut self, candidates: impl Fn() -> Vec<ide_sdk::java::Jdk> + Send + Sync + 'static) -> Self {
        self.jdbc_jdks = Arc::new(candidates);
        self
    }

    pub(crate) fn jdk_candidates(&self) -> jdbc::JdkCandidates {
        self.jdbc_jdks.clone()
    }

    /// Also lists the global data sources stored in `dir` (the app data directory).
    pub fn with_global_sources(mut self, dir: PathBuf) -> Self {
        let passwords = self.saved_passwords.scoped(&dir);
        self.global = Some((dir, Arc::new(passwords)));
        self
    }

    /// The project's data sources, then the global ones (a project one wins on the same id).
    pub fn sources(&self) -> IdeResult<Vec<DataSource>> {
        self.sources_with(self.global_sources())
    }

    fn sources_with(&self, global: Vec<DataSource>) -> IdeResult<Vec<DataSource>> {
        let mut all = source::load(&self.root)?;
        let global: Vec<_> = global.into_iter().filter(|g| all.iter().all(|s| s.id != g.id)).collect();
        all.extend(global);
        Ok(all)
    }

    /// The project's data source folders and the app-wide folders of global data sources.
    pub fn source_folders(&self) -> IdeResult<Vec<source::DbSourceFolder>> {
        source::load_all_folders(&self.root, self.global.as_ref().map(|(dir, _)| dir.as_path()))
    }

    /// Replaces the data source folders; folders grouping global data sources are shared by all projects.
    pub fn save_source_folders(&self, folders: &[source::DbSourceFolder]) -> IdeResult<()> {
        source::save_all_folders(&self.root, self.global.as_ref().map(|(dir, _)| dir.as_path()), folders)
    }

    /// The data sources [`sources`](Self::sources) leaves out: their driver is unknown here.
    pub fn skipped_sources(&self) -> Vec<source::DbSkippedSource> {
        let mut all = source::skipped(&self.root);
        if let Some((dir, _)) = &self.global {
            all.extend(source::skipped_global(dir));
        }
        all
    }

    fn load_global_sources(&self) -> IdeResult<Vec<DataSource>> {
        let Some((dir, _)) = &self.global else { return Ok(Vec::new()) };
        source::load_global(dir)
    }

    fn global_sources(&self) -> Vec<DataSource> {
        self.load_global_sources().unwrap_or_else(|e| {
            tracing::warn!("global data sources: {}", e.message);
            Vec::new()
        })
    }

    /// Where the saved passwords of data source `id` live: app-wide for a global one.
    fn saved_for(&self, id: &str) -> &SecretStore {
        match &self.global {
            Some((_, store)) if self.sources().is_ok_and(|sources| sources.iter().any(|s| s.id == id && s.global)) => {
                store
            }
            _ => &self.saved_passwords,
        }
    }

    fn store_of(&self, source: &DataSource) -> &Arc<SecretStore> {
        match &self.global {
            Some((_, store)) if source.global => store,
            _ => &self.saved_passwords,
        }
    }

    fn non_password_snowflake(source: &DataSource) -> Option<DbSnowflake> {
        let settings = match source.driver {
            DbDriver::Snowflake => source.resolved().map(|source| source.snowflake()).unwrap_or_default(),
            DbDriver::Jdbc => source.snowflake.clone()?,
            _ => return None,
        };
        (settings.auth != DbSnowflakeAuth::Password).then_some(settings)
    }

    fn jdbc_password_isolated(&self, source: &DataSource) -> bool {
        source.driver == DbDriver::Jdbc
            && (Self::non_password_snowflake(source).is_some()
                || self
                    .sources()
                    .unwrap_or_default()
                    .iter()
                    .any(|stored| stored.id == source.id && Self::non_password_snowflake(stored).is_some()))
    }

    fn password_key(&self, source: &DataSource) -> String {
        if self.jdbc_password_isolated(source) { secrets::jdbc_key(&source.id) } else { source.id.clone() }
    }

    /// The connection settings of target `target` ([`DataSource::resolved`]), with
    /// its database for `<id>:<database>`.
    pub fn source(&self, target: &str) -> IdeResult<DataSource> {
        let (id, database) = split_target(target);
        let mut source = self
            .sources()?
            .into_iter()
            .find(|s| s.id == id)
            .ok_or_else(|| IdeError::not_found(format!("no data source {id}")))?
            .resolved()?;
        if source.auth == DbAuth::Pgpass && database.is_some_and(|db| db != source.database) {
            return Err(IdeError::invalid("Choose the approved PostgreSQL database"));
        }
        source.select_database(database);
        Ok(source)
    }

    /// Saves the data source list, preserving connections when only visibility rules or virtual foreign keys change.
    /// Global ones (`global`) go to the app-wide list, the others to the project's.
    pub async fn save_sources(&self, mut sources: Vec<DataSource>) -> IdeResult<()> {
        for source in &sources {
            source.validate_pgpass()?;
            source.validate_duck_lake()?;
        }
        if sources.iter().any(|s| s.global && s.plugin_owner.is_some()) {
            return Err(IdeError::invalid("plugin-owned data sources must stay project-scoped"));
        }
        let old = {
            let _guard = plugin::EDIT.lock();
            // Validate both files before replacing either list or cleaning up folder membership.
            let old = self.sources_with(self.load_global_sources()?)?;
            for source in sources.iter_mut().filter(|s| s.driver == DbDriver::Jdbc && s.duck_lake.is_none()) {
                // Retain the credential scope even when URL-only settings supplied the old authenticator.
                if let Some(settings) = old.iter().find(|s| s.id == source.id).and_then(Self::non_password_snowflake) {
                    source.snowflake = Some(settings);
                }
            }
            let (global, project): (Vec<_>, Vec<_>) = sources.iter().cloned().partition(|s| s.global);
            match &self.global {
                // Rewritten only when it changes: other projects' windows edit the same file.
                Some((dir, _)) => {
                    if global != old.iter().filter(|s| s.global).cloned().collect::<Vec<_>>() {
                        source::save_global(dir, &global)?;
                    }
                }
                None if !global.is_empty() => {
                    return Err(IdeError::invalid("global data sources are not available here"));
                }
                None => {}
            }
            source::save(&self.root, &project)?;
            let removed: std::collections::HashSet<String> = old
                .iter()
                .map(|source| source.id.clone())
                .filter(|id| sources.iter().all(|source| &source.id != id))
                .collect();
            if let Ok(mut folders) = source::load_folders(&self.root) {
                let skipped = self.skipped_sources();
                let known: std::collections::HashSet<&str> = sources
                    .iter()
                    .map(|source| source.id.as_str())
                    .chain(skipped.iter().map(|source| source.id.as_str()))
                    .collect();
                let mut changed = false;
                for folder in &mut folders {
                    let before = folder.sources.len();
                    folder.sources.retain(|id| known.contains(id.as_str()));
                    changed |= folder.sources.len() != before;
                }
                if changed {
                    source::save_folders(&self.root, &folders)?;
                }
            }
            if let Some((dir, _)) = &self.global
                && let Ok(mut folders) = source::load_global_folders(dir)
            {
                let mut changed = false;
                for folder in &mut folders {
                    let before = folder.sources.len();
                    // Only the deleted ones: a source that became this project's moves with the next save.
                    folder.sources.retain(|id| !removed.contains(id.as_str()));
                    changed |= folder.sources.len() != before;
                }
                if changed {
                    source::save_global_folders(dir, &folders)?;
                }
            }
            old
        };
        for o in old {
            match sources.iter().find(|s| s.id == o.id) {
                Some(n) if o.same_connection(n) => {}
                gone_or_changed => {
                    let keys =
                        [o.id.clone(), secrets::jdbc_key(&o.id), secrets::ssh_key(&o.id), Self::sso_credential(&o.id)];
                    match gone_or_changed {
                        None => {
                            self.catalogs.forget(&o.id);
                            for k in &keys {
                                self.session_passwords.lock().remove(k);
                                self.store_of(&o).delete(k);
                            }
                        }
                        // Made global or project-level: its saved passwords move along.
                        Some(n) if n.global != o.global && n.duck_lake.is_none() && o.duck_lake.is_none() => {
                            for k in &keys {
                                if let Some(p) = self.store_of(&o).get(k) {
                                    self.store_of(n).set(k, &p)?;
                                    self.store_of(&o).delete(k);
                                }
                            }
                        }
                        Some(_) => {}
                    }
                    self.disconnect_source(&o.id).await;
                }
            }
        }
        // Our own write is not reported as an edit on disk.
        if let Some(known) = self.on_disk.lock().as_mut() {
            *known = self.sources().unwrap_or(sources);
        }
        Ok(())
    }

    /// Atomically loads, mutates and persists either the project data sources (`global = false`)
    /// or the app-wide global data sources (`global = true`) under `plugin::EDIT`, preserving
    /// entries in the other scope (including global entries whose id is shadowed by a project
    /// entry). Disconnects and cleans up removed or changed connections afterwards.
    pub async fn mutate_scoped_sources<F, T>(&self, global: bool, mutate: F) -> IdeResult<T>
    where
        F: FnOnce(&mut Vec<DataSource>) -> IdeResult<T>,
    {
        let (out, old, updated) = {
            let _guard = plugin::EDIT.lock();
            let mut list = if global {
                let Some((dir, _)) = &self.global else {
                    return Err(IdeError::invalid("global data sources are not available here"));
                };
                source::load_global(dir)?
            } else {
                source::load(&self.root)?
            };
            let old = list.clone();
            let out = mutate(&mut list)?;
            for source in &list {
                source.validate_pgpass()?;
                source.validate_duck_lake()?;
                if source.global != global {
                    return Err(IdeError::invalid("data source scope mismatch"));
                }
                if source.global && source.plugin_owner.is_some() {
                    return Err(IdeError::invalid("plugin-owned data sources must stay project-scoped"));
                }
            }
            if global {
                let (dir, _) = self.global.as_ref().expect("checked above");
                source::save_global(dir, &list)?;
            } else {
                source::save(&self.root, &list)?;
            }
            let removed: std::collections::HashSet<String> = old
                .iter()
                .map(|source| source.id.clone())
                .filter(|id| list.iter().all(|source| &source.id != id))
                .collect();
            if !removed.is_empty() {
                if global {
                    if let Some((dir, _)) = &self.global
                        && let Ok(mut folders) = source::load_global_folders(dir)
                    {
                        let mut changed = false;
                        for folder in &mut folders {
                            let before = folder.sources.len();
                            folder.sources.retain(|id| !removed.contains(id.as_str()));
                            changed |= folder.sources.len() != before;
                        }
                        if changed {
                            source::save_global_folders(dir, &folders)?;
                        }
                    }
                } else if let Ok(mut folders) = source::load_folders(&self.root) {
                    let mut changed = false;
                    for folder in &mut folders {
                        let before = folder.sources.len();
                        folder.sources.retain(|id| !removed.contains(id.as_str()));
                        changed |= folder.sources.len() != before;
                    }
                    if changed {
                        source::save_folders(&self.root, &folders)?;
                    }
                }
            }
            (out, old, list)
        };
        for o in old {
            match updated.iter().find(|s| s.id == o.id) {
                Some(n) if o.same_connection(n) => {}
                gone_or_changed => {
                    if gone_or_changed.is_none() {
                        self.catalogs.forget(&o.id);
                        self.forget_credentials(&o.id, global).await;
                    } else {
                        self.disconnect_source(&o.id).await;
                    }
                }
            }
        }
        if let Some(known) = self.on_disk.lock().as_mut()
            && let Ok(current) = self.sources()
        {
            *known = current;
        }
        Ok(out)
    }

    fn store_for_scope(&self, global: bool) -> &SecretStore {
        if global && let Some((_, store)) = &self.global {
            return store;
        }
        &self.saved_passwords
    }

    /// Forgets every cached and persisted credential (password, JDBC password, SSH secret, SSO
    /// token) associated with data source `id` in `global`/project scope and closes open pools.
    pub async fn forget_credentials(&self, id: &str, global: bool) {
        let keys = [id.to_owned(), secrets::jdbc_key(id), secrets::ssh_key(id), Self::sso_credential(id)];
        let store = self.store_for_scope(global);
        {
            let mut session = self.session_passwords.lock();
            for k in &keys {
                session.remove(k);
                store.delete(k);
            }
        }
        self.disconnect_source(id).await;
    }

    /// Deletes only the persisted OS credential store copy for `id`, keeping any session password.
    pub fn forget_saved_password(&self, id: &str, global: bool) {
        self.store_for_scope(global).delete(id);
    }

    /// Drops in-memory session credentials for `id` and closes open pools on this manager without
    /// touching the OS credential store (used to invalidate other open windows after a global update).
    pub async fn clear_session_credentials(&self, id: &str) {
        let keys = [id.to_owned(), secrets::jdbc_key(id), secrets::ssh_key(id), Self::sso_credential(id)];
        {
            let mut session = self.session_passwords.lock();
            for k in &keys {
                session.remove(k);
            }
        }
        self.disconnect_source(id).await;
    }

    /// Sets the password for `id` in the explicit `global`/project scope and reports whether it
    /// was actually persisted in the OS credential store (`true`) or kept in session memory only
    /// (`false`, including when `save` was `true` and the OS store write failed).
    pub async fn set_password_checked(
        &self,
        id: &str,
        global: bool,
        password: Option<String>,
        save: bool,
    ) -> IdeResult<bool> {
        let key = id.to_owned();
        let store = self.store_for_scope(global);
        match &password {
            Some(p) => {
                self.session_passwords.lock().insert(key.clone(), p.clone());
            }
            None => {
                self.session_passwords.lock().remove(&key);
            }
        }
        match (password, save) {
            (Some(p), true) => match store.set(&key, &p) {
                Ok(()) => Ok(true),
                Err(e) => {
                    tracing::warn!("could not save the password: {}", e.message);
                    Ok(false)
                }
            },
            _ => {
                store.delete(&key);
                Ok(false)
            }
        }
    }

    /// Updates one scope of a source's visibility against its latest saved rules.
    pub fn save_source_visibility(&self, id: &str, available: &[String], change: DbVisibilityChange) -> IdeResult<()> {
        let _guard = plugin::EDIT.lock();
        let mut sources = source::load(&self.root)?;
        let scoped_global = self.global.as_ref().filter(|_| !sources.iter().any(|source| source.id == id));
        if let Some((dir, _)) = scoped_global {
            sources = source::load_global(dir)?;
        }
        let selected = sources
            .iter_mut()
            .find(|source| source.id == id)
            .ok_or_else(|| IdeError::not_found(format!("no data source {id}")))?;
        let previous = selected.introspection.clone();
        change.apply(&mut selected.introspection, available);
        if selected.introspection == previous {
            return Ok(());
        }
        if let Some((dir, _)) = scoped_global {
            source::save_global(dir, &sources)?;
        } else {
            source::save(&self.root, &sources)?;
        }
        Ok(())
    }

    /// Watches the data source files (the project's and the global one) for edits made
    /// outside the IDE; `on_change` runs on a background thread once they settle, and
    /// should call [`DbManager::reconcile_sources`]. Stops when the result is dropped.
    pub fn watch_sources(&self, on_change: Box<dyn Fn() + Send>) -> IdeResult<SourcesWatch> {
        *self.on_disk.lock() = Some(self.sources().unwrap_or_default());
        SourcesWatch::start(&self.root, self.global.as_ref().map(|(dir, _)| dir.as_path()), on_change)
    }

    /// Re-reads the data sources after their files changed on disk and closes affected
    /// connections as on [`DbManager::save_sources`] (saved passwords stay, the source
    /// may come back). Returns whether the list the tree
    /// shows changed, or the files no longer parse (the tree reports the error).
    pub async fn reconcile_sources(&self) -> bool {
        let now = match self.sources() {
            Ok(now) => now,
            Err(e) => {
                tracing::warn!("data sources: {}", e.message);
                return true;
            }
        };
        let before = self.on_disk.lock().replace(now.clone()).unwrap_or_default();
        if before == now {
            return false;
        }
        for o in &before {
            if now.iter().find(|s| s.id == o.id).is_none_or(|n| !o.same_connection(n)) {
                self.disconnect_source(&o.id).await;
            }
        }
        true
    }

    /// Remembers `password` for the session, and in the saved passwords when
    /// the data source saves passwords (`None` forgets it).
    pub async fn set_password(&self, id: &str, password: Option<String>, save: bool) -> IdeResult<()> {
        let source = self.sources()?.into_iter().find(|s| s.id == id);
        if source.as_ref().is_some_and(|s| s.duck_lake.is_some()) {
            return reject_duck_lake_password(password.as_deref());
        }
        if source.as_ref().is_some_and(|s| s.auth == DbAuth::Pgpass) && password.is_some() {
            return Err(IdeError::invalid("Enter passwords only with User & Password"));
        }
        let (store, key) = match source.as_ref() {
            Some(source) => (self.store_of(source), self.password_key(source)),
            None => (&self.saved_passwords, id.to_owned()),
        };
        self.remember(store, key, password, save).await
    }

    /// [`DbManager::set_password`] for the SSH password / key passphrase.
    /// A data source using an SSH configuration sets that configuration's secret.
    pub async fn set_ssh_secret(&self, id: &str, secret: Option<String>, save: bool) -> IdeResult<()> {
        let source = self.sources()?.into_iter().find(|s| s.id == id);
        if source.as_ref().is_some_and(|s| s.duck_lake.is_some()) {
            return reject_duck_lake_password(secret.as_deref());
        }
        let config = source.and_then(|s| s.ssh).map(|s| s.config);
        if let Some(c) = config.filter(|c| !c.trim().is_empty()) {
            let save = self.ssh.config(&c).map(|c| c.save_secret).unwrap_or(save);
            return self.ssh.set_secret(&c, secret, save);
        }
        self.remember(self.saved_for(id), secrets::ssh_key(id), secret, save).await
    }

    async fn remember(&self, store: &SecretStore, key: String, secret: Option<String>, save: bool) -> IdeResult<()> {
        match &secret {
            Some(p) => {
                self.session_passwords.lock().insert(key.clone(), p.clone());
            }
            None => {
                self.session_passwords.lock().remove(&key);
            }
        }
        let result = match (secret, save) {
            (Some(p), true) => store.set(&key, &p),
            _ => {
                store.delete(&key);
                Ok(())
            }
        };
        if let Err(e) = result {
            // The session copy still works; the user is asked again next time.
            tracing::warn!("could not save the password: {}", e.message);
        }
        Ok(())
    }

    async fn secret(&self, source: &DataSource, key: String, saved: bool) -> Option<String> {
        if let Some(p) = self.session_passwords.lock().get(&key) {
            return Some(p.clone());
        }
        if !saved {
            return None;
        }
        // The OS may wait for the user to unlock the credential store. A cancelled connection
        // must be able to stop waiting without starting its helper when the prompt is answered.
        let store = Arc::clone(self.store_of(source));
        tokio::task::spawn_blocking(ide_ssh::secrets::for_caller(move || store.get(&key))).await.ok().flatten()
    }

    async fn password(&self, source: &DataSource) -> Option<String> {
        if source.auth == DbAuth::Pgpass
            || source.duck_lake.is_some()
            || (source.driver == DbDriver::SqlServer && source.auth == DbAuth::Windows)
        {
            return None;
        }
        match self
            .secret(source, self.password_key(source), source.driver != DbDriver::Sqlite && source.save_password)
            .await
        {
            Some(p) => Some(p),
            None => source.url_password(),
        }
    }

    /// Trusts the host key that failed the last connection of `id` (adds it to `known_hosts`).
    pub async fn trust_ssh_host(&self, id: &str) -> IdeResult<()> {
        if self.ssh.trust_host(&self.host_key(id)).await.is_ok() {
            return Ok(());
        }
        let config = self.sources()?.into_iter().find(|s| s.id == id).and_then(|s| s.ssh).map(|s| s.config);
        match config.filter(|c| !c.trim().is_empty()) {
            Some(c) => self.ssh.trust_host(&c).await,
            None => Err(IdeError::not_found("no host key to trust")),
        }
    }

    /// Key of the unknown host keys of data source `id`'s own SSH settings.
    fn host_key(&self, id: &str) -> String {
        format!("db:{}:{id}", self.root.display())
    }

    /// How the SSH host of `ssh` is shown in errors.
    fn ssh_label(&self, ssh: &DbSsh) -> String {
        match self.ssh.config(ssh.config.trim()) {
            Ok(c) if !ssh.config.trim().is_empty() => c.label(),
            _ => ssh.host.clone(),
        }
    }

    /// The SSH session the tunnel of `source` goes through: its shared SSH configuration's, or one
    /// opened with the settings typed in the data source.
    async fn ssh_session(
        &self,
        source: &DataSource,
        ssh: &DbSsh,
        ssh_secret: Option<String>,
        login: Option<&pgpass::PgLogin>,
    ) -> IdeResult<Arc<ide_ssh::Session>> {
        let config = ssh.config.trim();
        Ok(if config.is_empty() {
            let secret = match ssh_secret {
                Some(s) => Some(s),
                None => self.secret(source, secrets::ssh_key(&source.id), ssh.save_secret).await,
            };
            Arc::new(
                self.ssh
                    .connect_to(
                        &self.host_key(&source.id),
                        &ssh.target(),
                        secret.as_deref(),
                        login.map(|l| l as &dyn ide_ssh::session::DestinationReview),
                    )
                    .await?,
            )
        } else {
            if let Some(s) = ssh_secret {
                let save = self.ssh.config(config)?.save_secret;
                if let Err(e) = self.ssh.set_secret(config, Some(s), save) {
                    tracing::warn!("could not save the SSH credential: {}", e.message);
                }
            }
            if let Some(review) = login {
                Arc::new(self.ssh.connect_reviewed_config(&self.ssh.config(config)?, review).await?)
            } else {
                self.ssh.session(config).await?
            }
        })
    }

    /// Data Source › SSH/SSL › Test SSH Tunnel: logs in to the SSH host and checks that it reaches
    /// the database host and port, without logging in to the database.
    pub async fn test_tunnel(&self, source: &DataSource, ssh_secret: Option<String>) -> IdeResult<String> {
        let source = &source.resolved()?;
        let login = self.authorized_pgpass(source, None).await?;
        let ssh = source
            .ssh
            .as_ref()
            .filter(|s| s.enabled && tunneled(source.driver))
            .ok_or_else(|| IdeError::invalid("This data source does not use an SSH tunnel"))?;
        let session = self.ssh_session(source, ssh, ssh_secret, login.as_deref()).await?;
        let (host, port) = tunnel_target(source);
        if let Some(login) = login {
            login.check().await?;
        }
        drop(Tunnel::open(session.clone(), host, port).await?);
        Ok(format!("{} reaches {host}:{port}", session.label()))
    }

    /// Connects with `source` as given (not necessarily saved): Test Connection.
    pub async fn test(
        &self,
        source: &DataSource,
        password: Option<String>,
        ssh_secret: Option<String>,
    ) -> IdeResult<String> {
        if source.external_tunnel.is_some() {
            return Err(IdeError::invalid("Review the external tunnel in the local Test Connection dialog"));
        }
        self.test_connection(source, password, ssh_secret, route::RouteUse::Test).await
    }

    /// Like [`Self::test`], for MCP tools: refuses JDBC, DuckLake and external tunnels, and
    /// redacts the effective password (whether supplied inline, held in session memory, saved in
    /// the OS credential store, or embedded in a legacy URL) from both the version text and any
    /// error before returning.
    pub async fn test_redacting_password(&self, source: &DataSource, password: Option<String>) -> IdeResult<String> {
        if source.external_tunnel.is_some() {
            return Err(IdeError::invalid("Review the external tunnel in the local Test Connection dialog"));
        }
        if source.driver == DbDriver::Jdbc || source.duck_lake.is_some() {
            return Err(IdeError::invalid(
                "JDBC and DuckLake data sources cannot be tested through MCP; test them in the Database tool window",
            ));
        }
        let resolved = source.resolved()?;
        let effective = match password {
            Some(p) => Some(p),
            None => self.password(&resolved).await,
        };
        let redact = |mut text: String| {
            let mut secrets = Vec::new();
            if let Some(pw) = effective.as_deref()
                && !pw.is_empty()
            {
                secrets.push(percent_encode_secret(pw));
                secrets.push(pw.to_owned());
            }
            if let Some(url_pw) = resolved.url_password()
                && !url_pw.is_empty()
            {
                secrets.push(percent_encode_secret(&url_pw));
                secrets.push(url_pw);
            }
            secrets.sort_by_key(|a| std::cmp::Reverse(a.len()));
            secrets.dedup();
            for secret in secrets {
                replace_secret_ascii_ci(&mut text, &secret);
            }
            text
        };
        match self.test_connection(&resolved, effective.clone(), None, route::RouteUse::Test).await {
            Ok(version) => Ok(redact(version)),
            Err(mut error) => {
                error.message = redact(error.message);
                Err(error)
            }
        }
    }

    pub async fn test_external_tunnel(&self, source: &DataSource, password: Option<String>) -> IdeResult<String> {
        self.external_config(source)?;
        self.test_connection(source, password, None, route::RouteUse::ReviewedExternalTest).await
    }

    /// The databases a draft's login sees, over a connection opened like [`test`](Self::test)'s.
    pub async fn database_names(
        &self,
        source: &DataSource,
        password: Option<String>,
        ssh_secret: Option<String>,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<String>> {
        let source = &source.resolved()?;
        let read = async {
            let password = match password {
                Some(p) => Some(p),
                None => self.password(source).await,
            };
            let (target, _tunnel) = self.endpoint(source, ssh_secret, route::RouteUse::Test, None).await?;
            let pool = self.open_pool(&target, password.as_deref(), true, None).await?;
            let mut names = match source.driver {
                DbDriver::Mysql => Self::schemas_on(&pool, source.introspection.show_system).await?,
                _ => Self::databases_on(&pool, source).await?.names,
            };
            pool.close().await;
            names.truncate(MAX_NAMES);
            Ok(names)
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(IdeError::cancelled()),
            () = tokio::time::sleep(NAMES_TIMEOUT) => {
                Err(IdeError::new(ErrorKind::TimedOut, "the database names took too long"))
            }
            names = Box::pin(read) => names,
        }
    }

    async fn test_connection(
        &self,
        source: &DataSource,
        password: Option<String>,
        ssh_secret: Option<String>,
        purpose: route::RouteUse,
    ) -> IdeResult<String> {
        let source = &source.resolved()?;
        let mut pgpass = self.authorized_pgpass(source, None).await?;
        if pgpass.is_some() && password.is_some() {
            return Err(IdeError::invalid("Enter passwords only with User & Password"));
        }
        if source.duck_lake.is_some() {
            reject_duck_lake_password(password.as_deref())?;
            reject_duck_lake_password(ssh_secret.as_deref())?;
        }
        let password = match password {
            Some(p) => Some(p),
            None => self.password(source).await,
        };
        let (target, tunnel) = self.endpoint(source, ssh_secret, purpose, pgpass.as_deref()).await?;
        pgpass::PgLogin::bind_route(&mut pgpass, &tunnel);
        self.restore_sso(source).await;
        let connected = self.open_pool(&target, password.as_deref(), true, pgpass).await;
        self.keep_sso(source).await;
        let pool = connected.map_err(|e| self.connection_error(e, source))?;
        if let Pool::Jdbc(p) = &pool {
            let version = p.version.clone();
            pool.close().await;
            return Ok(version);
        }
        if let Pool::Mongo(p) = &pool {
            let version = Box::pin(p.version()).await;
            pool.close().await;
            return version;
        }
        let version = match source.driver {
            DbDriver::Jdbc => unreachable!("JDBC uses driver metadata"),
            DbDriver::Mongodb => unreachable!("MongoDB answers a command"),
            DbDriver::Sqlite => "SELECT 'SQLite ' || sqlite_version()",
            DbDriver::Postgres | DbDriver::Clickhouse => "SELECT version()",
            DbDriver::Mysql => "SELECT CONCAT(@@version_comment, ' ', VERSION())",
            DbDriver::SqlServer => "SELECT @@VERSION",
            DbDriver::Oracle => "SELECT banner FROM v$version WHERE banner LIKE 'Oracle%' AND ROWNUM = 1",
            DbDriver::Snowflake => "SELECT 'Snowflake ' || CURRENT_VERSION()",
        };
        let result = match &pool {
            // On the session the login opened: metadata has its own, which would sign in again.
            Pool::Snowflake(p) => p.execute(version, 1, &CancellationToken::new()).await.map(|r| r.rows),
            _ => pool.rows(version, 1).await,
        };
        pool.close().await;
        let strict = pool.transaction_read_only()
            || source.external_tunnel.is_some()
            || matches!(source.driver, DbDriver::Clickhouse | DbDriver::Snowflake);
        let rows = if strict { result? } else { result.unwrap_or_default() };
        let v = rows.into_iter().next().and_then(|r| r.into_iter().next().flatten());
        let mut message = v.unwrap_or_else(|| "Connected".into());
        if pool.tls_dropped() {
            message.push_str("\nThe TLS handshake failed, so this connection is not encrypted.");
        }
        if pool.transaction_read_only() {
            message.push_str(
                "\nRead-only queries use BEGIN READ ONLY because this endpoint rejected the startup setting.",
            );
        }
        Ok(message)
    }

    /// Runs `job` with the client tool at `executable` against target `id`, connected like the
    /// data source (through its SSH tunnel, with its SSL settings and password), until it exits
    /// or `cancel` fires. Connects first, so a missing password fails the way it does for a
    /// console. Returns the exit code.
    pub async fn run_tool(
        &self,
        id: &str,
        executable: &std::path::Path,
        job: &tools::DbToolJob,
        cancel: &CancellationToken,
        on_output: impl FnMut(Vec<tools::ToolLine>),
    ) -> IdeResult<Option<i32>> {
        let tool = job.tool();
        if !tool.is_program(executable) {
            return Err(IdeError::invalid(format!("{} is not {}", executable.display(), tool.program())));
        }
        let source = self.source(id)?;
        if source.auth == DbAuth::Pgpass {
            if !matches!(tool, tools::DbTool::PgDump | tools::DbTool::Psql) {
                return Err(IdeError::invalid("Choose pg_dump or psql for PostgreSQL password file authentication"));
            }
            let reviewed = self
                .authorized_pgpass(&source, None)
                .await?
                .ok_or_else(|| IdeError::invalid("Review the data source"))?;
            if !executable.is_absolute() {
                return Err(IdeError::invalid("Choose an installed PostgreSQL client by absolute path"));
            }
            let program = tokio::fs::canonicalize(executable).await?;
            let project = tokio::fs::canonicalize(&self.root).await?;
            if !tool.is_program(&program) || program.starts_with(project) {
                return Err(IdeError::invalid("Choose a PostgreSQL client installed outside the project"));
            }
            let input = tools::pgpass_input(job).await?;
            reviewed.check().await?;
            let connection = self.connection(id).await?;
            let login =
                connection.pgpass.as_ref().ok_or_else(|| IdeError::invalid("Reconnect the edited data source"))?;
            // A watcher or a second window can replace the source while the pool opens.
            if !login.matches(&reviewed) {
                return Err(IdeError::invalid("Review the edited PostgreSQL data source"));
            }
            let target = connection.target(&source);
            let password = login.password().await?;
            login.check().await?;
            let prepared = tools::prepare(job, &program, &target, Some(&password))?;
            drop(password);
            return tools::run_pgpass(&program, prepared, input, cancel).await;
        }
        if source.driver != tool.driver() {
            return Err(IdeError::invalid(format!("{} cannot connect to {}", tool.program(), source.name)));
        }
        // Keep the same route as the connected pool for the entire tool invocation.
        let connection = self.connection(id).await?;
        let target = connection.target(&source);
        let password = self.password(&source).await;
        let mut prepared = tools::prepare(job, executable, &target, password.as_deref())?;
        if source.external_tunnel.is_some() {
            // libpq gives PGHOSTADDR precedence over --host when choosing the TCP peer.
            prepared.env.push(("PGHOSTADDR".into(), target.host.clone()));
        }
        tools::run(executable, &prepared.args, &prepared.env, prepared.input.as_deref(), cancel, on_output).await
    }

    /// The command [`DbManager::run_tool`] would run, for the dialogs' preview: the data source's
    /// own host and port (not a tunnel's local end), and no password.
    pub fn tool_preview(&self, id: &str, executable: &std::path::Path, job: &tools::DbToolJob) -> IdeResult<String> {
        let source = self.source(id)?;
        let prepared = tools::prepare(job, executable, &source, None)?;
        Ok(tools::command_line(executable, &prepared.args, prepared.input.as_deref().and_then(std::path::Path::to_str)))
    }

    /// The PostgreSQL server's `server_version_num` (`150013` for 15.13).
    pub async fn server_version(&self, id: &str) -> IdeResult<u32> {
        let pool = self.pool(id).await?;
        if pool.driver() != DbDriver::Postgres {
            return Err(IdeError::invalid("not a PostgreSQL data source"));
        }
        let rows = pool.rows("SHOW server_version_num", 1).await?;
        rows.into_iter()
            .next()
            .and_then(|r| r.into_iter().next().flatten())
            .and_then(|v| v.trim().parse().ok())
            .ok_or_else(|| IdeError::internal("no server version"))
    }

    /// Creates a database on the server of data source `id` by running `statement` on the data
    /// source's own database, after closing the IDE's connections to `template`, the database
    /// the server copies (PostgreSQL and SQL Server refuse to copy one that has sessions).
    pub async fn create_database(&self, id: &str, template: &str, statement: &str) -> IdeResult<()> {
        let id = split_target(id).0;
        if self.source(id)?.read_only {
            return Err(IdeError::new(ErrorKind::PermissionDenied, "the data source is read-only"));
        }
        self.disconnect(&format!("{id}:{template}")).await;
        self.pool(id).await?.execute(statement, 0, &CancellationToken::new()).await?;
        self.remember_statement(id, statement);
        Ok(())
    }

    /// Drops `database` of the server of data source `id` by running `statement` on the data
    /// source's own database, after closing the IDE's connections to `database`.
    /// Refuses the database the data source connects to and read-only data sources.
    pub async fn drop_database(&self, id: &str, database: &str, statement: &str) -> IdeResult<()> {
        let id = split_target(id).0;
        if self.source(id)?.read_only {
            return Err(IdeError::new(ErrorKind::PermissionDenied, "the data source is read-only"));
        }
        if self.databases(id).await?.current == database {
            return Err(IdeError::invalid(format!("the data source connects to {database}; it cannot drop it")));
        }
        self.disconnect(&format!("{id}:{database}")).await;
        self.pool(id).await?.execute(statement, 0, &CancellationToken::new()).await?;
        self.remember_statement(id, statement);
        Ok(())
    }

    /// What databases this data source can see, including DuckDB's live attachments.
    pub async fn databases(&self, id: &str) -> IdeResult<Databases> {
        let id = split_target(id).0;
        let source = self.source(id)?;
        let pool = self.pool(id).await?;
        Self::databases_on(&pool, &source).await
    }

    async fn databases_on(pool: &Pool, source: &DataSource) -> IdeResult<Databases> {
        let introspection = &source.introspection;
        let system = introspection.show_system;
        if let Pool::Jdbc(p) = pool
            && is_duckdb(source)
        {
            let mut current = String::new();
            let mut names = Vec::new();
            for mut row in p.metadata(&["catalogs"]).await? {
                if let [Some(name), active] = row.as_mut_slice() {
                    if active.as_deref() == Some("1") {
                        current = name.clone();
                        names.insert(0, std::mem::take(name));
                    } else if system || name != "system" {
                        names.push(std::mem::take(name));
                    }
                }
            }
            return Ok(Databases { current, names });
        }
        if pool.driver() == DbDriver::SqlServer {
            let first =
                |rows: Vec<Vec<Option<String>>>| rows.into_iter().filter_map(|r| r.into_iter().next().flatten());
            let current = first(pool.rows("SELECT DB_NAME()", 1).await?).next().unwrap_or_default();
            let names = first(pool.rows(sql::sqlserver_databases(), MAX_META_ROWS).await?).collect();
            return Ok(Databases { current, names });
        }
        if pool.driver() == DbDriver::Snowflake {
            let current = pool
                .rows("SELECT CURRENT_DATABASE()", 1)
                .await?
                .into_iter()
                .next()
                .and_then(|r| r.into_iter().next().flatten())
                .unwrap_or_default();
            // `SHOW` needs no running warehouse and lists what the role may see. Columns: created_on, name…
            let names = pool
                .rows("SHOW TERSE DATABASES", MAX_META_ROWS)
                .await?
                .into_iter()
                .filter_map(|r| r.into_iter().nth(1).flatten())
                .collect();
            return Ok(Databases { current, names });
        }
        if pool.driver() != DbDriver::Postgres {
            return Err(IdeError::invalid("this data source does not list databases"));
        }
        let first = |rows: Vec<Vec<Option<String>>>| rows.into_iter().filter_map(|r| r.into_iter().next().flatten());
        let current = first(pool.rows("SELECT current_database()", 1).await?).next().unwrap_or_default();
        let rows = pool.rows(sql::databases(introspection.show_templates), MAX_META_ROWS).await?;
        let mut names: Vec<String> =
            first(rows).filter(|n| system || *n == current || !sql::INTERNAL_DATABASES.contains(&n.as_str())).collect();
        if !names.contains(&current) {
            names.insert(0, current.clone());
        }
        Ok(Databases { current, names })
    }

    /// The schemas of `database` with their tables and views for qualified SQL completion.
    /// Snowflake's result is also saved ([`DbManager::saved_catalog`]) for the next run.
    pub async fn database_catalog(&self, id: &str, database: &str) -> IdeResult<Vec<CatalogSchema>> {
        let id = split_target(id).0;
        let pool = self.pool(id).await?;
        let schemas = match &*pool {
            Pool::Jdbc(_) if is_duckdb(&self.source(id)?) => return duckdb_catalog(&pool, database).await,
            Pool::Snowflake(p) => snowflake::meta::catalog(p, database).await?,
            _ => return Err(IdeError::invalid("this data source does not list other databases")),
        };
        if let Err(e) = self.catalogs.put(id, database, schemas.clone()).await {
            // Completion still has it for this run.
            tracing::warn!("could not save the catalog of {database}: {}", e.message);
        }
        Ok(schemas)
    }

    /// What earlier introspection of data source `id` saved (`None`: never introspected).
    /// Read from disk: the data source is not connected to.
    pub async fn saved_catalog(&self, id: &str) -> IdeResult<Option<SourceCatalog>> {
        self.catalogs.load(split_target(id).0).await
    }

    /// Drops the saved databases of data source `id` that are not in `databases` any more.
    pub async fn retain_catalog(&self, id: &str, databases: Vec<String>) -> IdeResult<()> {
        self.catalogs.retain(split_target(id).0, databases).await
    }

    /// Credential key of the single sign-on ID token of data source `id`.
    fn sso_credential(id: &str) -> String {
        format!("{id}#sso")
    }

    /// Hands the saved single sign-on token of `source` to the driver, so it signs in without the browser.
    async fn restore_sso(&self, source: &DataSource) {
        let Some(key) = snowflake::sso_key(source) else { return };
        if snowflake::sso_token(&key).is_none()
            && let Some(saved) = self.store_of(source).get(&Self::sso_credential(&source.id))
        {
            snowflake::sso_seed(&key, &saved);
        }
    }

    /// Keeps the token the last sign-in of `source` left in the credential store (or forgets a refused one).
    async fn keep_sso(&self, source: &DataSource) {
        let Some(key) = snowflake::sso_key(source) else { return };
        if source.id.is_empty() {
            return;
        }
        let credential = Self::sso_credential(&source.id);
        let store = self.store_of(source);
        let (now, saved) = (snowflake::sso_token(&key), store.get(&credential));
        if now == saved {
            return;
        }
        match now {
            Some(token) => {
                if let Err(e) = store.set(&credential, &token) {
                    tracing::warn!("could not save the single sign-on token: {}", e.message);
                }
            }
            None => store.delete(&credential),
        }
    }

    /// The warehouse and role of the session of data source `id` (Snowflake), and its choices.
    pub async fn session_context(&self, id: &str) -> IdeResult<SessionContext> {
        match &*self.pool(id).await? {
            Pool::Snowflake(p) => snowflake::meta::session(p).await,
            _ => Err(IdeError::invalid("this data source has no warehouse or role")),
        }
    }

    /// Lists non-secret metadata for every currently connected source target on this project/window.
    /// Never allocates a pool, connects a source, or reads credentials.
    pub fn connected_sources(&self) -> Vec<ConnectedSourceInfo> {
        let connected = self.connected();
        if connected.is_empty() {
            return Vec::new();
        }
        let sources: std::collections::HashMap<String, DataSource> =
            self.sources().unwrap_or_default().into_iter().map(|s| (s.id.clone(), s)).collect();
        let mut out: Vec<ConnectedSourceInfo> = connected
            .into_iter()
            .filter_map(|source_id| {
                let (base_id, db_suffix) = split_target(&source_id);
                let source = sources.get(base_id)?.resolved().ok()?;
                let database =
                    db_suffix.map(str::to_owned).or_else(|| (!source.database.is_empty()).then_some(source.database));
                Some(ConnectedSourceInfo { source_id, name: source.name, driver: source.driver, database })
            })
            .collect();
        out.sort_by(|a, b| a.source_id.cmp(&b.source_id));
        out
    }

    /// Every schema (the Schemas tab picks the ones the tree shows); system schemas
    /// only with [`DbIntrospection::show_system`].
    pub async fn schemas(&self, id: &str) -> IdeResult<Vec<String>> {
        let system = self.source(id)?.introspection.show_system;
        let pool = self.pool(id).await?;
        Self::schemas_on(&pool, system).await
    }

    /// Read schemas using an existing connection only. Never opens a connection or prompts for credentials.
    pub async fn connected_schemas(&self, id: &str) -> IdeResult<Vec<String>> {
        let system = self.source(id)?.introspection.show_system;
        let pool = self.connected_pool(id)?;
        Self::schemas_on(&pool, system).await
    }

    async fn schemas_on(pool: &Pool, system: bool) -> IdeResult<Vec<String>> {
        if let Pool::Snowflake(p) = pool {
            return snowflake::meta::schemas(p, system).await;
        }
        if let Pool::Mongo(p) = pool {
            return Box::pin(mongo::meta::databases(p, system)).await;
        }
        let rows = match pool {
            Pool::Jdbc(p) => p.metadata(&["schemas"]).await?,
            _ => pool.rows(sql::schemas(pool.driver(), system), MAX_META_ROWS).await?,
        };
        Ok(rows.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect())
    }

    pub async fn tables(&self, id: &str, schema: &str) -> IdeResult<Vec<TableInfo>> {
        let pool = self.pool(id).await?;
        Self::tables_on(&pool, schema).await
    }

    /// Read tables using an existing connection only. Never opens a connection or prompts for credentials.
    pub async fn connected_tables(&self, id: &str, schema: &str) -> IdeResult<Vec<TableInfo>> {
        let pool = self.connected_pool(id)?;
        Self::tables_on(&pool, schema).await
    }

    /// Reads size statistics only on an already-connected source.
    pub async fn connected_table_sizes(&self, id: &str, schema: &str) -> IdeResult<Vec<TableSize>> {
        let pool = self.connected_pool(id)?;
        let driver = pool.driver();
        let Some(query) = sql::table_sizes(driver, schema) else { return Ok(Vec::new()) };
        Ok(pool
            .rows(&query, MAX_META_ROWS)
            .await?
            .into_iter()
            .filter_map(|row| TableSize::from_row(driver, row))
            .collect())
    }

    async fn tables_on(pool: &Pool, schema: &str) -> IdeResult<Vec<TableInfo>> {
        if let Pool::Snowflake(p) = pool {
            return snowflake::meta::tables(p, schema).await;
        }
        if let Pool::Mongo(p) = pool {
            return Box::pin(mongo::meta::collections(p, schema)).await;
        }
        let rows = match pool {
            Pool::Jdbc(p) => p.metadata(&["tables", schema]).await?,
            _ => pool.rows(&sql::tables(pool.driver(), schema), MAX_META_ROWS).await?,
        };
        Ok(rows
            .into_iter()
            .filter_map(|r| {
                let mut it = r.into_iter();
                let name = it.next().flatten()?;
                Some(TableInfo {
                    name,
                    kind: DbTableKind::from_catalog(it.next().flatten().as_deref()),
                    comment: it.next().flatten().filter(|comment| !comment.is_empty()),
                    parent: it.next().flatten().filter(|parent| !parent.is_empty()),
                    generated: flag(&it.next().flatten()),
                })
            })
            .collect())
    }

    /// Executes a SQL statement using an existing connection only (used by extension hosts).
    /// Respects read-only connections and never opens a disconnected source or prompts for credentials.
    pub async fn connected_execute(
        &self,
        id: &str,
        statement: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        let pool = self.connected_pool(id)?;
        if pool.transaction_read_only() {
            conn::validate_pg_read_only(statement).map_err(IdeError::invalid)?;
        }
        if !conn::cursor_statement(statement) {
            self.cursors.release_target(id);
        }
        pool.execute_from(statement, 0, max_rows, cancel).await
    }

    async fn duckdb_catalog_pool(&self, id: &str) -> IdeResult<Arc<Pool>> {
        let source = self.source(id)?;
        if id != source.id || source.driver != DbDriver::Jdbc || source.vendor != "duckdb" {
            return Err(IdeError::invalid("Catalog browsing requires a DuckDB data source"));
        }
        self.pool(id).await
    }

    pub async fn catalog_table_details(
        &self,
        id: &str,
        catalog: &str,
        schema: &str,
        table: &str,
    ) -> IdeResult<TableDetails> {
        let pool = self.duckdb_catalog_pool(id).await?;
        Self::table_details_on(&pool, Some(catalog), schema, table).await
    }

    /// Read metadata using an existing connection only. A concurrent disconnect must not
    /// cause a read-only extension request to reopen a source or prompt for credentials.
    pub async fn connected_table_details(
        &self,
        id: &str,
        catalog: Option<&str>,
        schema: &str,
        table: &str,
    ) -> IdeResult<TableDetails> {
        if catalog.is_some() {
            let source = self.source(id)?;
            if id != source.id || source.driver != DbDriver::Jdbc || source.vendor != "duckdb" {
                return Err(IdeError::invalid("Catalog browsing requires a DuckDB data source"));
            }
        }
        let pool = self.connected_pool(id)?;
        Self::table_details_on(&pool, catalog, schema, table).await
    }

    pub async fn table_details(&self, id: &str, schema: &str, table: &str) -> IdeResult<TableDetails> {
        let pool = self.pool(id).await?;
        Self::table_details_on(&pool, None, schema, table).await
    }

    async fn table_details_on(
        pool: &Pool,
        catalog: Option<&str>,
        schema: &str,
        table: &str,
    ) -> IdeResult<TableDetails> {
        if let Pool::Snowflake(p) = pool {
            return snowflake::meta::table_details(p, schema, table).await;
        }
        if let Pool::Mongo(p) = pool {
            return Box::pin(mongo::meta::details(p, schema, table)).await;
        }
        let driver = pool.driver();
        let rows = match pool {
            Pool::Jdbc(p) => match catalog {
                Some(catalog) => p.metadata(&["columns", schema, table, catalog]).await?,
                None => p.metadata(&["columns", schema, table]).await?,
            },
            _ => pool.rows(&sql::columns(driver, schema, table), MAX_META_ROWS).await?,
        };
        let mut columns: Vec<ColumnInfo> = rows.into_iter().filter_map(ColumnInfo::from_row).collect();
        if driver == DbDriver::Jdbc {
            return Ok(TableDetails { columns, ..Default::default() });
        }
        // Everything below describes the same table and none of it feeds the next, so it goes
        // out together. Serialised, this is four round trips on the path that opens a table
        // (`table_page_on` calls this for the primary key), which is what makes opening a table
        // feel slow on a remote server. Five queries against a pool of four (`conn.rs`'s `MAX`),
        // so one waits — still one round trip rather than five.
        let keys = !matches!(driver, DbDriver::Clickhouse | DbDriver::Snowflake);
        let (index_q, fk_q, trigger_q, check_q) = (
            sql::indexes(driver, schema, Some(table)),
            keys.then(|| sql::table_foreign_keys(driver, schema, Some(table))),
            keys.then(|| sql::triggers(driver, schema, Some(table))),
            sql::checks(driver, schema, Some(table)),
        );
        let ddl_q =
            (driver == DbDriver::Mysql).then(|| format!("SHOW CREATE TABLE {}", sql::qualified(driver, schema, table)));
        let (index_rows, fk_rows, trigger_rows, check_rows, comment_rows, property_rows, ddl_rows) = futures::join!(
            pool.rows(&index_q, MAX_META_ROWS),
            optional_rows(pool, "foreign keys", fk_q.as_deref()),
            optional_rows(pool, "triggers", trigger_q.as_deref()),
            // MySQL has no `check_constraints` before 8.0.16.
            optional_rows(pool, "check constraints", check_q.as_deref()),
            async {
                // The engines with a `table_properties` query read it there.
                match sql::table_comment(driver, schema, table) {
                    Some(q) if sql::table_properties(driver, schema, table).is_none() => pool.rows(&q, 1).await,
                    _ => Ok::<Rows, IdeError>(Vec::new()),
                }
            },
            async {
                match sql::table_properties(driver, schema, table) {
                    Some(q) => catalog_rows(pool, &q).await,
                    None => Ok::<Rows, IdeError>(Vec::new()),
                }
            },
            async {
                match &ddl_q {
                    Some(q) => pool.rows(q, 1).await,
                    None => Ok::<Rows, IdeError>(Vec::new()),
                }
            },
        );
        let indexes = read_indexes(index_rows?).into_iter().map(|(_, index)| index).collect();
        let mut foreign_keys = group_foreign_keys(fk_rows, &[], driver != DbDriver::Sqlite);
        // SQLite keys that reference the primary key implicitly: look it up.
        for k in foreign_keys.iter_mut().filter(|k| k.ref_columns.is_empty()) {
            k.ref_columns = pool
                .rows(&sql::columns(driver, &k.ref_schema, &k.ref_table), MAX_META_ROWS)
                .await?
                .into_iter()
                .filter(|r| flag(&r.get(4).cloned().flatten()))
                .filter_map(|r| r.into_iter().next().flatten())
                .collect();
        }
        foreign_keys.retain(|k| k.columns.len() == k.ref_columns.len());
        let triggers = read_triggers(driver, trigger_rows).into_iter().map(|(_, trigger)| trigger).collect();
        let checks = read_checks(driver, check_rows).into_iter().map(|(_, check)| check).collect();
        let comment = comment_rows.map_or_else(
            |e| {
                tracing::warn!("table comment: {}", e.message);
                None
            },
            |rows| rows.into_iter().next().and_then(|r| r.into_iter().next().flatten()).filter(|c| !c.is_empty()),
        );
        let ddl = ddl_rows.unwrap_or_else(|e| {
            tracing::warn!("table definition: {}", e.message);
            Vec::new()
        });
        let ddl = ddl.first().and_then(|r| r.get(1)).and_then(|d| d.as_deref());
        for c in columns.iter_mut().filter(|c| c.generation == Some(DbColumnGeneration::Computed)) {
            match driver {
                DbDriver::Mysql => c.generation_expression = ddl.and_then(|d| sql::mysql_ddl_expression(d, &c.name)),
                DbDriver::Oracle => c.generation_expression = c.default.as_deref().map(|d| d.trim().to_owned()),
                _ => {}
            }
        }
        let mut details =
            TableDetails { comment, columns, indexes, foreign_keys, triggers, checks, ..Default::default() };
        match property_rows {
            Ok(rows) => {
                if let Some(row) = rows.into_iter().next() {
                    if driver == DbDriver::Oracle {
                        read_oracle_properties(&mut details, row);
                        if details.tablespace.is_some() {
                            match pool.rows(sql::ORACLE_TABLESPACES, MAX_META_ROWS).await {
                                Ok(rows) => {
                                    details.tablespaces =
                                        Some(rows.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect());
                                }
                                Err(e) => tracing::warn!("tablespaces: {}", e.message),
                            }
                        }
                    } else if driver == DbDriver::SqlServer {
                        read_sqlserver_properties(&mut details, row);
                    } else if driver == DbDriver::Mysql {
                        read_mysql_properties(&mut details, row, ddl);
                    } else {
                        read_table_properties(&mut details, row);
                    }
                }
            }
            Err(e) => tracing::warn!("table properties: {}", e.message),
        }
        Ok(details)
    }

    /// The keys, indexes, checks and triggers of every table of `schema` that has some, by table name.
    /// Empty on the engines whose catalog isn't read here: ClickHouse, Snowflake, MongoDB and JDBC.
    pub async fn table_elements(&self, id: &str, schema: &str) -> IdeResult<Vec<TableElements>> {
        let pool = self.pool(id).await?;
        let driver = pool.driver();
        if !matches!(
            driver,
            DbDriver::Postgres | DbDriver::Mysql | DbDriver::SqlServer | DbDriver::Oracle | DbDriver::Sqlite
        ) {
            return Ok(Vec::new());
        }
        let (index_q, key_q, fk_q, trigger_q, check_q) = (
            sql::indexes(driver, schema, None),
            sql::primary_keys(driver, schema),
            sql::table_foreign_keys(driver, schema, None),
            sql::triggers(driver, schema, None),
            sql::checks(driver, schema, None),
        );
        let (index_rows, key_rows, fk_rows, trigger_rows, check_rows) = futures::join!(
            pool.rows(&index_q, MAX_META_ROWS),
            optional_rows(&pool, "primary keys", key_q.as_deref()),
            optional_rows(&pool, "foreign keys", Some(&fk_q)),
            optional_rows(&pool, "triggers", Some(&trigger_q)),
            optional_rows(&pool, "check constraints", check_q.as_deref()),
        );
        let mut tables = BTreeMap::<String, TableElements>::new();
        for r in key_rows {
            if let [Some(table), Some(column)] = r.as_slice() {
                tables.entry(table.clone()).or_default().primary_key.push(column.clone());
            }
        }
        for (table, index) in read_indexes(index_rows?) {
            let elements = tables.entry(table).or_default();
            if key_q.is_none() && index.key == Some(DbKeyKind::Primary) {
                elements.primary_key = index.columns.clone();
            }
            elements.indexes.push(index);
        }
        for (table, trigger) in read_triggers(driver, trigger_rows) {
            tables.entry(table).or_default().triggers.push(trigger);
        }
        for (table, check) in read_checks(driver, check_rows) {
            tables.entry(table).or_default().checks.push(check);
        }
        for mut key in group_foreign_keys(fk_rows, &[], driver != DbDriver::Sqlite) {
            // A SQLite key that names no columns references the primary key.
            if key.ref_columns.is_empty()
                && let Some((_, target)) = tables.iter().find(|(name, _)| name.eq_ignore_ascii_case(&key.ref_table))
            {
                key.ref_columns = target.primary_key.clone();
            }
            if key.columns.len() == key.ref_columns.len() {
                tables.entry(key.table.clone()).or_default().foreign_keys.push(key);
            }
        }
        Ok(tables.into_iter().map(|(table, elements)| TableElements { table, ..elements }).collect())
    }

    /// The server's and the current database's objects that belong to no schema (roles, extensions…);
    /// both lists are empty on the engines [`sql::server_objects`] doesn't cover.
    pub async fn server_objects(&self, id: &str) -> IdeResult<ServerObjects> {
        let pool = self.pool(id).await?;
        let read = async |queries: &'static [(DbServerObjectKind, &'static str)]| {
            let groups = queries.iter().map(async |&(kind, q)| match pool.rows(q, MAX_META_ROWS).await {
                Ok(rows) => {
                    let objects = rows.into_iter().filter_map(|r| {
                        let mut it = r.into_iter();
                        Some(ServerObject { name: it.next().flatten()?, detail: it.next().flatten() })
                    });
                    Ok(Some(ServerObjectGroup { kind, objects: objects.collect() }))
                }
                // The server's answer: this login may not read the catalog, or this version has none.
                Err(e) if e.kind == ErrorKind::InvalidInput => {
                    tracing::warn!("{kind:?} objects: {}", e.message);
                    Ok(None)
                }
                Err(e) => Err(e),
            });
            let groups = futures::future::try_join_all(groups).await?;
            Ok::<_, IdeError>(groups.into_iter().flatten().collect())
        };
        let [server, database] = sql::server_objects(pool.driver());
        let (server, database) = futures::try_join!(read(server), read(database))?;
        Ok(ServerObjects { server, database })
    }

    /// The object privileges granted on `table`; empty, without a query, on the engines
    /// [`sql::table_grants`] doesn't cover.
    pub async fn table_grants(&self, id: &str, schema: &str, table: &str) -> IdeResult<Vec<TableGrant>> {
        let pool = self.pool(id).await?;
        let Some(q) = sql::table_grants(pool.driver(), schema, table) else {
            return Ok(Vec::new());
        };
        Ok(pool
            .rows(&q, MAX_META_ROWS)
            .await?
            .into_iter()
            .filter_map(|r| {
                let mut it = r.into_iter();
                let grantee = it.next().flatten()?;
                let grantor = it.next().flatten().filter(|g| !g.is_empty());
                let privilege = it.next().flatten()?.to_ascii_uppercase();
                let grantable = flag(&it.next().flatten());
                Some(TableGrant { grantee, grantor, privilege, grantable })
            })
            .collect())
    }

    /// The routines and sequences of `schema`.
    pub async fn schema_objects(&self, id: &str, schema: &str) -> IdeResult<SchemaObjects> {
        let pool = self.pool(id).await?;
        if let Pool::Snowflake(p) = &*pool {
            return snowflake::meta::schema_objects(p, schema).await;
        }
        if let Pool::Mongo(_) = &*pool {
            return Ok(SchemaObjects::default());
        }
        let driver = pool.driver();
        let mut out = SchemaObjects::default();
        if let Some(q) = sql::routines(driver, schema) {
            out.routines = catalog_rows(&pool, &q)
                .await?
                .into_iter()
                .filter_map(|r| {
                    let mut it = r.into_iter();
                    let name = it.next().flatten()?;
                    let kind = if it.next().flatten().as_deref() == Some("procedure") {
                        DbObjectKind::Procedure
                    } else {
                        DbObjectKind::Function
                    };
                    let arguments = it.next().flatten().unwrap_or_default();
                    let returns = it.next().flatten().filter(|r| !r.is_empty() && kind == DbObjectKind::Function);
                    Some(RoutineInfo { name, kind, arguments, returns })
                })
                .collect();
        }
        if let Some(q) = sql::packages(driver, schema) {
            out.packages = pool
                .rows(&q, MAX_META_ROWS)
                .await?
                .into_iter()
                .filter_map(|r| Some(PackageInfo { name: r.into_iter().next().flatten()? }))
                .collect();
        }
        if let Some(q) = sql::sequences(driver, schema) {
            out.sequences = pool
                .rows(&q, MAX_META_ROWS)
                .await?
                .into_iter()
                .filter_map(|r| {
                    let mut it = r.into_iter();
                    Some(SequenceInfo {
                        name: it.next().flatten()?,
                        data_type: it.next().flatten().unwrap_or_default(),
                    })
                })
                .collect();
        }
        Ok(out)
    }

    /// The definition of a routine (every overload), package (spec and body), trigger or sequence.
    pub async fn object_ddl(&self, id: &str, schema: &str, kind: DbObjectKind, name: &str) -> IdeResult<String> {
        let pool = self.pool(id).await?;
        if let Pool::Snowflake(p) = &*pool {
            let defs = snowflake::meta::object_ddl(p, schema, kind, name).await?;
            if defs.is_empty() {
                return Err(IdeError::not_found(format!("{schema}.{name}")));
            }
            let defs: Vec<String> = defs.iter().map(|d| format!("{};\n", d.trim_end().trim_end_matches(';'))).collect();
            return Ok(defs.join("\n"));
        }
        if kind == DbObjectKind::Package {
            let mut defs: Vec<String> = Vec::new();
            for body in [false, true] {
                let Some(q) = sql::package_ddl(pool.driver(), schema, name, body) else { continue };
                match pool.rows(&q, MAX_META_ROWS).await {
                    Ok(rows) => defs.extend(rows.into_iter().filter_map(|r| r.into_iter().next().flatten())),
                    // A spec-only package has no body: the spec alone still opens.
                    Err(e) if body => tracing::warn!("package body {schema}.{name}: {}", e.message),
                    Err(e) => return Err(e),
                }
            }
            if defs.is_empty() {
                return Err(IdeError::not_found(format!("{schema}.{name}")));
            }
            return Ok(defs
                .iter()
                .map(|d| format!("{};\n", d.trim_end().trim_end_matches(';')))
                .collect::<Vec<_>>()
                .join("\n"));
        }
        let (q, column) = sql::object_ddl(pool.driver(), schema, kind, name)
            .ok_or_else(|| IdeError::invalid(format!("no {kind:?} objects in this database")))?;
        let defs: Vec<String> = pool
            .rows(&q, MAX_META_ROWS)
            .await?
            .into_iter()
            .filter_map(|r| r.into_iter().nth(column).flatten())
            .map(|d| format!("{};\n", d.trim_end().trim_end_matches(';')))
            .collect();
        if defs.is_empty() {
            return Err(IdeError::not_found(format!("{schema}.{name}")));
        }
        Ok(defs.join("\n"))
    }

    /// The DDL of table or view `name`: SQLite's stored statements, MySQL's
    /// `SHOW CREATE`, PostgreSQL's generated from the catalog.
    pub async fn ddl(&self, id: &str, schema: &str, name: &str) -> IdeResult<String> {
        let pool = self.pool(id).await?;
        let driver = pool.driver();
        let missing = || IdeError::not_found(format!("{schema}.{name}"));
        if let Pool::Jdbc(jdbc) = &*pool {
            return jdbc
                .metadata(&["tableDdl", schema, name])
                .await?
                .into_iter()
                .find_map(|row| row.into_iter().next().flatten())
                .ok_or_else(missing);
        }
        let cells = |rows: Vec<Vec<Option<String>>>, i: usize| -> Vec<String> {
            rows.into_iter().filter_map(|r| r.into_iter().nth(i).flatten()).collect()
        };
        match driver {
            DbDriver::Jdbc => unreachable!("JDBC uses driver metadata"),
            DbDriver::Mongodb => Err(mongo::unsupported()),
            DbDriver::Sqlite => {
                let stmts = cells(pool.rows(&sql::sqlite_ddl(schema, name), MAX_META_ROWS).await?, 0);
                if stmts.is_empty() {
                    return Err(missing());
                }
                Ok(stmts
                    .iter()
                    .map(|s| format!("{};\n", s.trim_end().trim_end_matches(';')))
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            DbDriver::Mysql => {
                let q = format!("SHOW CREATE TABLE {}", sql::qualified(driver, schema, name));
                let ddl = cells(pool.rows(&q, 1).await?, 1).into_iter().next();
                ddl.map(|d| format!("{d};\n")).ok_or_else(missing)
            }
            DbDriver::Clickhouse => {
                let q = format!("SHOW CREATE TABLE {}", sql::qualified(driver, schema, name));
                let ddl = cells(pool.rows(&q, 1).await?, 0).into_iter().next();
                ddl.map(|d| format!("{};\n", d.trim_end().trim_end_matches(';'))).ok_or_else(missing)
            }
            DbDriver::SqlServer => {
                // A table has no OBJECT_DEFINITION: build its CREATE TABLE from the catalog.
                if let Some(object_id) = pool
                    .rows(&sql::sqlserver_table_object(schema, name), 1)
                    .await?
                    .into_iter()
                    .next()
                    .and_then(|row| row.into_iter().next().flatten())
                {
                    let oid = object_id.parse::<i64>().map_err(|e| IdeError::invalid(e.to_string()))?;
                    let (columns_query, keys_query, foreign_keys_query, checks_query, indexes_query) = (
                        sql::sqlserver_ddl_columns(oid),
                        sql::sqlserver_ddl_keys(oid),
                        sql::sqlserver_ddl_foreign_keys(oid),
                        sql::sqlserver_ddl_checks(oid),
                        sql::sqlserver_ddl_indexes(oid),
                    );
                    let (column_rows, key_rows, foreign_key_rows, check_rows, index_rows) = futures::join!(
                        pool.rows(&columns_query, MAX_META_ROWS),
                        pool.rows(&keys_query, MAX_META_ROWS),
                        pool.rows(&foreign_keys_query, MAX_META_ROWS),
                        pool.rows(&checks_query, MAX_META_ROWS),
                        pool.rows(&indexes_query, MAX_META_ROWS),
                    );
                    let columns = column_rows?
                        .into_iter()
                        .filter_map(|row| {
                            let mut it = row.into_iter();
                            let mut next = || it.next().flatten();
                            let name = next()?;
                            let data_type = next()?;
                            let not_null = !flag(&next());
                            let is_identity = flag(&next());
                            let seed = next();
                            let increment = next();
                            let computed = next().filter(|value| !value.is_empty());
                            let default = next().filter(|value| !value.is_empty());
                            let identity = is_identity
                                .then(|| (seed.unwrap_or_else(|| "1".into()), increment.unwrap_or_else(|| "1".into())));
                            Some(sql::SqlServerDdlColumn { name, data_type, not_null, identity, computed, default })
                        })
                        .collect::<Vec<_>>();
                    let mut constraints: Vec<(String, String)> = Vec::new();
                    // One row per key column; gather them by constraint.
                    let mut keys: Vec<(String, String, Vec<String>)> = Vec::new();
                    for row in key_rows? {
                        let mut it = row.into_iter();
                        let mut next = || it.next().flatten();
                        let (Some(key_name), Some(kind), Some(column)) = (next(), next(), next()) else { continue };
                        match keys.iter_mut().find(|(existing, ..)| existing == &key_name) {
                            Some(entry) => entry.2.push(column),
                            None => keys.push((key_name, kind, vec![column])),
                        }
                    }
                    for (key_name, kind, key_columns) in keys {
                        let list =
                            key_columns.iter().map(|c| sql::quote_ident(driver, c)).collect::<Vec<_>>().join(", ");
                        constraints.push((key_name, format!("{kind} ({list})")));
                    }
                    // One row per foreign key column.
                    struct ForeignKeyDdl {
                        name: String,
                        columns: Vec<String>,
                        referenced_schema: String,
                        referenced_table: String,
                        referenced_columns: Vec<String>,
                        on_delete: String,
                        on_update: String,
                    }
                    let mut foreign_keys: Vec<ForeignKeyDdl> = Vec::new();
                    for row in foreign_key_rows? {
                        let mut it = row.into_iter();
                        let mut next = || it.next().flatten();
                        let (
                            Some(fk_name),
                            Some(column),
                            Some(referenced_schema),
                            Some(referenced_table),
                            Some(referenced_column),
                            on_delete,
                            on_update,
                        ) = (next(), next(), next(), next(), next(), next(), next())
                        else {
                            continue;
                        };
                        match foreign_keys.iter_mut().find(|fk| fk.name == fk_name) {
                            Some(fk) => {
                                fk.columns.push(column);
                                fk.referenced_columns.push(referenced_column);
                            }
                            None => foreign_keys.push(ForeignKeyDdl {
                                name: fk_name,
                                columns: vec![column],
                                referenced_schema,
                                referenced_table,
                                referenced_columns: vec![referenced_column],
                                on_delete: on_delete.unwrap_or_default(),
                                on_update: on_update.unwrap_or_default(),
                            }),
                        }
                    }
                    let referential_action = |clause: &str, description: &str| match description {
                        "CASCADE" => Some(format!(" ON {clause} CASCADE")),
                        "SET_NULL" => Some(format!(" ON {clause} SET NULL")),
                        "SET_DEFAULT" => Some(format!(" ON {clause} SET DEFAULT")),
                        _ => None,
                    };
                    for fk in foreign_keys {
                        let columns =
                            fk.columns.iter().map(|c| sql::quote_ident(driver, c)).collect::<Vec<_>>().join(", ");
                        let referenced = fk
                            .referenced_columns
                            .iter()
                            .map(|c| sql::quote_ident(driver, c))
                            .collect::<Vec<_>>()
                            .join(", ");
                        let target = sql::qualified(driver, &fk.referenced_schema, &fk.referenced_table);
                        let mut definition = format!("FOREIGN KEY ({columns}) REFERENCES {target} ({referenced})");
                        if let Some(action) = referential_action("DELETE", &fk.on_delete) {
                            definition.push_str(&action);
                        }
                        if let Some(action) = referential_action("UPDATE", &fk.on_update) {
                            definition.push_str(&action);
                        }
                        constraints.push((fk.name, definition));
                    }
                    for row in check_rows? {
                        let mut it = row.into_iter();
                        let mut next = || it.next().flatten();
                        if let (Some(check_name), Some(definition)) = (next(), next()) {
                            constraints.push((check_name, format!("CHECK {definition}")));
                        }
                    }
                    // One row per index column, the included ones last.
                    struct IndexDdl {
                        name: String,
                        unique: bool,
                        kind: String,
                        filter: Option<String>,
                        key_columns: Vec<String>,
                        include_columns: Vec<String>,
                    }
                    let mut index_ddls: Vec<IndexDdl> = Vec::new();
                    for row in index_rows? {
                        let mut it = row.into_iter();
                        let mut next = || it.next().flatten();
                        let (Some(index_name), unique, Some(kind), filter, Some(column), included, descending) =
                            (next(), next(), next(), next(), next(), next(), next())
                        else {
                            continue;
                        };
                        let position = match index_ddls.iter().position(|index| index.name == index_name) {
                            Some(position) => position,
                            None => {
                                index_ddls.push(IndexDdl {
                                    name: index_name,
                                    unique: flag(&unique),
                                    kind,
                                    filter: filter.filter(|value| !value.is_empty()),
                                    key_columns: Vec::new(),
                                    include_columns: Vec::new(),
                                });
                                index_ddls.len() - 1
                            }
                        };
                        let index = &mut index_ddls[position];
                        let quoted = sql::quote_ident(driver, &column);
                        if flag(&included) {
                            index.include_columns.push(quoted);
                        } else if flag(&descending) {
                            index.key_columns.push(format!("{quoted} DESC"));
                        } else {
                            index.key_columns.push(quoted);
                        }
                    }
                    let target = sql::qualified(driver, schema, name);
                    let indexes = index_ddls
                        .into_iter()
                        .map(|index| {
                            let unique = if index.unique { "UNIQUE " } else { "" };
                            let kind = if index.kind == "CLUSTERED" { "CLUSTERED " } else { "NONCLUSTERED " };
                            let mut statement = format!(
                                "CREATE {unique}{kind}INDEX {} ON {target} ({})",
                                sql::quote_ident(driver, &index.name),
                                index.key_columns.join(", "),
                            );
                            if !index.include_columns.is_empty() {
                                statement.push_str(&format!(" INCLUDE ({})", index.include_columns.join(", ")));
                            }
                            if let Some(filter) = &index.filter {
                                statement.push_str(&format!(" WHERE {filter}"));
                            }
                            statement
                        })
                        .collect::<Vec<_>>();
                    return Ok(sql::sqlserver_table_ddl(schema, name, &columns, &constraints, &indexes));
                }
                let obj = format!("{}.{}", schema, name).replace('\'', "''");
                let ddl = cells(pool.rows(&format!("SELECT OBJECT_DEFINITION(OBJECT_ID('{}'))", obj), 1).await?, 0)
                    .into_iter()
                    .next();
                ddl.map(|d| format!("{d};\n")).ok_or_else(missing)
            }
            DbDriver::Oracle => {
                let (s, n) = (sql::quote_literal(driver, schema), sql::quote_literal(driver, name));
                // A materialized view comes first: the table that holds its rows has the same name.
                let kind = pool
                    .rows(
                        &format!(
                            "SELECT REPLACE(MIN(object_type), ' ', '_') FROM all_objects \
                             WHERE owner = {s} AND object_name = {n} \
                             AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')"
                        ),
                        1,
                    )
                    .await?
                    .into_iter()
                    .next()
                    .and_then(|r| r.into_iter().next().flatten())
                    .ok_or_else(missing)?;
                let ddl = cells(
                    pool.rows(
                        &format!("SELECT DBMS_METADATA.GET_DDL('{}', {n}, {s}) FROM DUAL", kind.replace('\'', "''")),
                        1,
                    )
                    .await?,
                    0,
                )
                .into_iter()
                .next();
                ddl.map(|d| format!("{};\n", d.trim_end().trim_end_matches(';'))).ok_or_else(missing)
            }
            DbDriver::Snowflake => {
                let path = match &*pool {
                    Pool::Snowflake(p) => p.database_ident().map(|db| format!("{db}.")).unwrap_or_default(),
                    _ => String::new(),
                };
                let target = sql::quote_literal(driver, &format!("{path}{}", sql::qualified(driver, schema, name)));
                let mut ddl = None;
                // Views answer to their own object type on some accounts.
                for kind in ["TABLE", "VIEW"] {
                    match pool.rows(&format!("SELECT GET_DDL('{kind}', {target})"), 1).await {
                        Ok(rows) => {
                            ddl = cells(rows, 0).into_iter().next();
                            break;
                        }
                        Err(_) if kind == "TABLE" => {}
                        Err(e) => return Err(e),
                    }
                }
                ddl.map(|d| format!("{};\n", d.trim_end().trim_end_matches(';'))).ok_or_else(missing)
            }
            DbDriver::Postgres => {
                // Everything the script needs depends on the relation oid, so read that first and
                // then the rest at once — five queries in flight (a foreign table adds one) against a
                // pool of four, so one waits, but that is still two round trips instead of six.
                let rel = catalog_rows(&pool, &sql::postgres_relation(schema, name)).await?.into_iter().next();
                let Some([Some(oid), Some(kind), owner, comment, persistence, partition_key, parent @ ..]) =
                    rel.as_deref()
                else {
                    return Err(missing());
                };
                let oid = oid.parse::<u32>().map_err(|e| IdeError::invalid(e.to_string()))?;
                if kind == "v" || kind == "m" {
                    let def = cells(pool.rows(&format!("SELECT pg_get_viewdef({oid}, true)"), 1).await?, 0);
                    let what = if kind == "m" { "materialized view" } else { "view" };
                    let body = def.into_iter().next().unwrap_or_default();
                    let target = sql::qualified(driver, schema, name);
                    return Ok(format!("create {what} {target} as\n{};\n", body.trim_end().trim_end_matches(';')));
                }
                let partition = match parent {
                    [Some(parent_schema), Some(parent_table), Some(bound)] => Some(sql::DdlPartition {
                        parent_schema: parent_schema.clone(),
                        parent_table: parent_table.clone(),
                        bound: bound.clone(),
                    }),
                    _ => None,
                };
                let is_partition = partition.is_some();
                let foreign_q = (kind == "f").then(|| sql::postgres_foreign_options(oid));
                let (cols_q, keys_q, grants_q, index_q, trigger_q, inherits_q) = (
                    sql::postgres_ddl_columns(oid, is_partition),
                    sql::postgres_ddl_constraints(oid, is_partition),
                    sql::postgres_ddl_grants(oid),
                    sql::postgres_ddl_indexes(oid, is_partition),
                    sql::postgres_ddl_triggers(oid, is_partition),
                    sql::postgres_ddl_inherits(oid),
                );
                let (col_rows, key_rows, grant_rows, index_rows, trigger_rows, inherits_rows, foreign_rows) = futures::join!(
                    catalog_rows(&pool, &cols_q),
                    pool.rows(&keys_q, MAX_META_ROWS),
                    pool.rows(&grants_q, MAX_META_ROWS),
                    pool.rows(&index_q, MAX_META_ROWS),
                    catalog_rows(&pool, &trigger_q),
                    catalog_rows(&pool, &inherits_q),
                    async {
                        match &foreign_q {
                            Some(q) => pool.rows(q, MAX_META_ROWS).await,
                            None => Ok(Vec::new()),
                        }
                    },
                );
                let columns = col_rows?
                    .into_iter()
                    .filter_map(|r| {
                        let mut it = r.into_iter();
                        let name = it.next().flatten()?;
                        let data_type = it.next().flatten()?;
                        let not_null = flag(&it.next().flatten());
                        let expression = it.next().flatten();
                        let comment = it.next().flatten().filter(|c| !c.is_empty());
                        let identity = it.next().flatten();
                        let generated = it.next().flatten();
                        let value =
                            sql::DdlColumnValue::from_catalog(identity.as_deref(), generated.as_deref(), expression);
                        let collation = it.next().flatten();
                        Some(sql::DdlColumn { name, data_type, collation, not_null, value, comment })
                    })
                    .collect::<Vec<_>>();
                let constraints = key_rows?
                    .into_iter()
                    .filter_map(|r| {
                        let mut it = r.into_iter();
                        Some((it.next().flatten()?, it.next().flatten()?))
                    })
                    .collect::<Vec<_>>();
                let indexes =
                    index_rows?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect::<Vec<_>>();
                let grants = grant_rows?
                    .into_iter()
                    .filter_map(|r| {
                        let mut it = r.into_iter();
                        Some(sql::DdlGrant {
                            grantee: it.next().flatten()?,
                            privileges: it.next().flatten()?,
                            grantable: flag(&it.next().flatten()),
                            column: it.next().flatten().filter(|c| !c.is_empty()),
                        })
                    })
                    .collect::<Vec<_>>();
                let triggers =
                    trigger_rows?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect::<Vec<_>>();
                let inherits = inherits_rows?
                    .into_iter()
                    .filter_map(|r| {
                        let mut it = r.into_iter();
                        Some((it.next().flatten()?, it.next().flatten()?))
                    })
                    .collect::<Vec<_>>();
                let foreign_rows = foreign_rows?;
                let foreign = foreign_q.map(|_| {
                    let mut foreign = sql::DdlForeign::default();
                    for row in foreign_rows {
                        let mut it = row.into_iter();
                        match (it.next().flatten(), it.next().flatten(), it.next().flatten()) {
                            (Some(column), _, Some(options)) => foreign.columns.push((column, options)),
                            (None, Some(server), options) => (foreign.server, foreign.options) = (server, options),
                            _ => {}
                        }
                    }
                    foreign
                });
                let options = sql::DdlTableOptions {
                    unlogged: persistence.as_deref() == Some("u"),
                    inherits,
                    partition_key: partition_key.clone(),
                    partition,
                    foreign,
                };
                let extras = sql::DdlExtras { comment: comment.clone(), owner: owner.clone(), grants, triggers };
                Ok(sql::postgres_table_ddl(schema, name, &columns, &constraints, &indexes, &options, &extras))
            }
        }
    }

    pub async fn completion(&self, id: &str) -> IdeResult<CompletionModel> {
        let pool = self.pool(id).await?;
        let driver = pool.driver();
        let mut tables: Vec<CompletionTable> = Vec::new();
        if let Pool::Jdbc(p) = &*pool {
            return self.jdbc_completion(id, p).await;
        }
        if let Pool::Mongo(_) = &*pool {
            return Err(mongo::unsupported());
        }
        let default_schema = match sql::current_schema(driver) {
            None => "main".to_owned(),
            Some(q) => pool
                .rows(q, 1)
                .await?
                .into_iter()
                .next()
                .and_then(|r| r.into_iter().next().flatten())
                .unwrap_or_default(),
        };
        // Resolve wildcard patterns against schema names before reading any columns.
        let mut selected = None;
        if driver == DbDriver::Mysql {
            let rules = self.source(id)?.introspection;
            if !rules.all_databases || !rules.all_schemas {
                let mut names = Self::schemas_on(&pool, false).await?;
                names.retain(|name| rules.shows_mysql_schema(name));
                if names.is_empty() {
                    return Ok(CompletionModel { default_schema, tables, foreign_keys: Vec::new() });
                }
                selected = Some(names);
            }
        }
        let mut rows = Vec::new();
        if let Pool::Snowflake(p) = &*pool {
            tables = snowflake::meta::completion(p).await?;
        } else {
            // Read the default schema in full when visible (#6118). Other schemas share the cap.
            if !default_schema.is_empty() && selected.as_ref().is_none_or(|names| names.contains(&default_schema)) {
                let only = sql::completion_columns(driver, sql::CompletionScope::Only(&default_schema));
                rows = pool.rows(&only, MAX_SCHEMA_COMPLETION_ROWS).await?;
            }
            let others: Vec<_>;
            let rest = match &selected {
                Some(names) => {
                    others = names.iter().map(String::as_str).filter(|name| *name != default_schema).collect();
                    (!others.is_empty()).then_some(sql::CompletionScope::Selected(&others))
                }
                None if default_schema.is_empty() => Some(sql::CompletionScope::All),
                None => Some(sql::CompletionScope::Except(&default_schema)),
            };
            if let Some(scope) = rest {
                rows.extend(pool.rows(&sql::completion_columns(driver, scope), MAX_META_ROWS).await?);
            }
        }
        for r in rows {
            let mut it = r.into_iter().map(Option::unwrap_or_default);
            let mut next = || it.next().unwrap_or_default();
            let (schema, name, kind) = (next(), next(), next());
            let column = CompletionColumn {
                name: next(),
                data_type: next(),
                nullable: flag(&Some(next())),
                primary_key: flag(&Some(next())),
                has_default: flag(&Some(next())),
                comment: Some(next()).filter(|c| !c.trim().is_empty()),
            };
            if name.is_empty() || column.name.is_empty() {
                continue;
            }
            match tables.last_mut() {
                Some(t) if t.schema == schema && t.name == name => t.columns.push(column),
                _ => tables.push(CompletionTable {
                    schema,
                    name,
                    kind: DbTableKind::from_catalog(Some(&kind)),
                    columns: vec![column],
                }),
            }
        }
        // Foreign keys are a nicety (JOIN completion): a server that refuses the catalog query still completes.
        let fk_rows = if matches!(driver, DbDriver::Clickhouse | DbDriver::Snowflake) {
            Vec::new()
        } else {
            let query = match &selected {
                Some(names) => {
                    sql::mysql_completion_foreign_keys(&names.iter().map(String::as_str).collect::<Vec<_>>())
                }
                None => sql::foreign_keys(driver).to_owned(),
            };
            pool.rows(&query, MAX_META_ROWS).await.unwrap_or_else(|e| {
                tracing::warn!("foreign keys: {}", e.message);
                Vec::new()
            })
        };
        let foreign_keys = group_foreign_keys(fk_rows, &tables, false);
        Ok(CompletionModel { default_schema, tables, foreign_keys })
    }

    /// Runs `statement` on `id` (in its open transaction in manual-commit mode),
    /// recording it in the data source's query history.
    pub async fn execute(
        &self,
        id: &str,
        statement: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        self.execute_from(id, statement, 0, max_rows, cancel, None).await
    }

    /// Runs `statement` in a driver-enforced read-only session (see [`Pool::execute_read_only`]).
    /// Exactly one statement is required: SQL that splits into several is refused at the
    /// connection layer, so a direct caller cannot smuggle in a second one. Not recorded in the
    /// query history: it runs outside the console, only after the caller confirmed the exact
    /// statement. `id` is one data source id; callers that expose this to agents must also require
    /// one unqualified id and a source that is not plugin-owned.
    pub async fn execute_read_only_query(
        &self,
        id: &str,
        statement: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        // Refuse a driver without a read-only session before opening (and connecting) its pool.
        let source = self.source(id)?;
        if !matches!(source.driver, DbDriver::Sqlite | DbDriver::Postgres | DbDriver::Mysql | DbDriver::Oracle) {
            return Err(conn::read_only_unsupported(source.driver));
        }
        self.connection_cancellable(id, cancel).await?.pool.execute_read_only(statement, max_rows, cancel).await
    }

    /// Refuses transaction control anywhere in a guarded console script before running its first statement.
    pub async fn validate_script(&self, id: &str, statements: &[split::SqlStatement]) -> IdeResult<()> {
        let cancel = CancellationToken::new();
        self.validate_console_script(id, statements, None, &cancel).await
    }

    pub async fn validate_console_script(
        &self,
        id: &str,
        statements: &[split::SqlStatement],
        console: Option<ConsoleId<'_>>,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        if statements.len() > 1
            && self.source(id).is_ok_and(|s| s.driver == DbDriver::Postgres && s.read_only)
            && self.connection_cancellable(id, cancel).await?.pool.transaction_read_only()
        {
            for statement in statements {
                if let Err(error) = conn::validate_pg_read_only(&statement.text) {
                    if let Some(console) = console {
                        self.finish_postgres_console_transaction(id, console, false).await?;
                    } else {
                        self.finish_transaction(id, false).await?;
                    }
                    return Err(IdeError::invalid(error));
                }
            }
        }
        Ok(())
    }

    /// [`execute`](Self::execute), reading past the first `skip` rows without keeping
    /// them: a later page of a result, where only that page is decoded and returned.
    /// `schema` is a query console's active context: the connection that runs the
    /// statement is put in it first, so unqualified names resolve there.
    pub async fn execute_from(
        &self,
        id: &str,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
    ) -> IdeResult<QueryResult> {
        self.execute_in_console(id, statement, skip, max_rows, cancel, schema, None).await
    }

    /// Executes in the originating editor's transaction or session when supported by the driver.
    #[allow(clippy::too_many_arguments)]
    pub async fn execute_in_console(
        &self,
        id: &str,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
    ) -> IdeResult<QueryResult> {
        self.execute_in_console_cursor(id, statement, skip, max_rows, cancel, schema, console, false, None).await
    }

    /// Like [`execute_in_console`](Self::execute_in_console), with `cursor` requesting that
    /// even its first page be held in one cursor so later chunks read the same snapshot.
    #[allow(clippy::too_many_arguments)]
    pub async fn execute_in_console_cursor(
        &self,
        id: &str,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
        cursor: bool,
        load: Option<&str>,
    ) -> IdeResult<QueryResult> {
        let r = self.run_paged(id, statement, skip, max_rows, cancel, schema, console, true, cursor, load).await;
        let ran = match &r {
            Ok(_) => true,
            Err(e) => !matches!(e.kind, ErrorKind::Cancelled | ErrorKind::PermissionDenied),
        };
        if ran {
            self.remember_statement(id, statement);
        }
        r
    }

    /// Row number `row` (from 0) of the result of `statement`, whole: what a page shows cut
    /// short. It leaves the cursor of the result's pages where it stands, and is not recorded
    /// in the history (the statement already was).
    pub async fn read_row(
        &self,
        id: &str,
        statement: &str,
        row: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
    ) -> IdeResult<QueryResult> {
        self.read_console_row(id, statement, row, cancel, schema, None).await
    }

    pub async fn read_console_row(
        &self,
        id: &str,
        statement: &str,
        row: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
    ) -> IdeResult<QueryResult> {
        self.run_paged(id, statement, row, 1, cancel, schema, console, false, false, None).await
    }

    /// Closes the cursor that reads the pages of `statement` on `id` (its result tab was closed).
    pub fn release_result(&self, id: &str, statement: &str, schema: Option<&str>) {
        self.release_console_result(id, statement, schema, None, None);
    }

    /// Closes the cursor of one All-rows load (by its window-scoped load id).
    pub fn release_load(&self, load: &str) {
        self.cursors.release_load(load);
    }

    pub fn release_console_result(
        &self,
        id: &str,
        statement: &str,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
        load: Option<&str>,
    ) {
        self.cursors.release(&conn::CursorKey::new(id, statement, schema).with_console(console).with_load(load));
    }

    fn remember_statement(&self, id: &str, statement: &str) {
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        let _ = self.recorder.send((split_target(id).0.to_owned(), statement.to_owned(), time));
    }

    /// The query history of data source `id`, newest first.
    pub async fn history(&self, id: &str) -> IdeResult<Vec<HistoryEntry>> {
        let (history, source) = (self.history.clone(), split_target(id).0.to_owned());
        tokio::task::spawn_blocking(move || history.list(&source)).await.map_err(|e| IdeError::internal(e.to_string()))
    }

    /// Forgets statements of the query history of `id` (all of them for `None`).
    pub async fn remove_history(&self, id: &str, texts: Option<Vec<String>>) -> IdeResult<()> {
        let (history, source) = (self.history.clone(), split_target(id).0.to_owned());
        tokio::task::spawn_blocking(move || history.remove(&source, texts.as_deref()))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
    }

    /// The execution plan of `statement` (explained, not run), in the console's
    /// active `schema` when it has one.
    pub async fn explain(
        &self,
        id: &str,
        statement: &str,
        cancel: &CancellationToken,
        schema: Option<&str>,
    ) -> IdeResult<Vec<PlanNode>> {
        self.explain_in_console(id, statement, cancel, schema, None).await
    }

    pub async fn explain_in_console(
        &self,
        id: &str,
        statement: &str,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
    ) -> IdeResult<Vec<PlanNode>> {
        let pool = self.pool(id).await?;
        let driver = pool.driver();
        if let Pool::Jdbc(jdbc) = &*pool {
            if self.source(id)?.vendor != "duckdb" || !jdbc.version.starts_with("DuckDB ") {
                return Err(IdeError::invalid("Custom JDBC execution plans are unsupported"));
            }
            let sql = statement.trim().trim_end_matches(';');
            if sql.contains(';') {
                // The driver can execute a whole script. Have DuckDB count its statements before prefixing EXPLAIN.
                let literal = sql::quote_literal(driver, sql);
                let check = format!("SELECT json_array_length(json_serialize_plan({literal}), '$.plans')");
                let result = self.run(id, &check, 0, 1, cancel, schema, console).await?;
                if result.rows.first().and_then(|r| r.first()).and_then(Option::as_deref) != Some("1") {
                    return Err(IdeError::invalid("Choose one statement to explain"));
                }
            }
            let result = self.run(id, &format!("EXPLAIN (FORMAT JSON) {sql}"), 0, 3, cancel, schema, console).await?;
            return plan::duckdb(&result);
        }
        if driver == DbDriver::Oracle {
            // EXPLAIN PLAN writes PLAN_TABLE; the plan is read (and cleaned up) separately.
            let plan_id = format!(
                "OPENIDEA{}",
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos())
            );
            self.run(
                id,
                &format!(
                    "EXPLAIN PLAN SET STATEMENT_ID = '{}' FOR {}",
                    plan_id,
                    statement.trim().trim_end_matches(';')
                ),
                0,
                MAX_META_ROWS,
                cancel,
                schema,
                None,
            )
            .await?;
            let result = self.run(id, &plan::oracle_plan_query(&plan_id), 0, MAX_META_ROWS, cancel, None, None).await?;
            let nodes = plan::parse(driver, &result);
            let _ = self.run(id, &plan::oracle_plan_cleanup(&plan_id), 0, 0, cancel, None, None).await;
            return nodes;
        }
        // SHOWPLAN is a setting of the connection that would stay on in the console's session.
        let console = console.filter(|_| driver != DbDriver::SqlServer);
        let result = self
            .run(id, &plan::explain_statement(driver, statement), 0, MAX_META_ROWS, cancel, schema, console)
            .await?;
        plan::parse(driver, &result)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run(
        &self,
        id: &str,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
    ) -> IdeResult<QueryResult> {
        self.run_paged(id, statement, skip, max_rows, cancel, schema, console, true, false, None).await
    }

    /// `paging`: whether the page may continue a cursor of `statement` (see `conn::cursor`).
    #[allow(clippy::too_many_arguments)]
    async fn run_paged(
        &self,
        id: &str,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        console: Option<ConsoleId<'_>>,
        paging: bool,
        force_cursor: bool,
        load: Option<&str>,
    ) -> IdeResult<QueryResult> {
        let connection = self.connection_cancellable(id, cancel).await?;
        let pool = connection.pool;
        let expected_manual = console.and_then(|console| console.expected_manual);
        if expected_manual.is_some() && !matches!(&*pool, Pool::Postgres(_)) {
            return Err(postgres_console_mode_changed());
        }
        if force_cursor && (!pool.keeps_cursors() || !conn::read_only_query(statement, pool.driver())) {
            return Err(IdeError::invalid(
                "All rows is only available for read-only queries on SQLite, PostgreSQL and MySQL.",
            ));
        }
        if let Pool::Jdbc(p) = &*pool {
            return p.query_in_console(statement, skip, max_rows, cancel, schema, console).await;
        }
        if let Pool::Clickhouse(p) = &*pool
            && console.is_some()
        {
            return p.execute_in_console(statement, skip, max_rows, cancel, console).await;
        }
        let editor = console.filter(|_| !matches!(&*pool, Pool::Snowflake(_)) && !pool.transaction_read_only());
        // A script has no console transaction: it runs in the data source's manual transaction, if any.
        let console = console.filter(|c| !c.script && matches!(&*pool, Pool::Postgres(_)));
        let session = match console {
            Some(console) => connection.console_transactions.session(console),
            None => self.sessions.lock().get(id).cloned(),
        };
        if expected_manual.is_some_and(|manual| manual != session.is_some()) {
            return Err(postgres_console_mode_changed());
        }
        let protected = pool.transaction_read_only();
        // The All-rows path already validated its statement and must hold its first page in a
        // cursor; ordinary finite paging keeps its original cursor_statement rule.
        let cursor = protected || force_cursor || conn::cursor_statement(statement);
        if force_cursor && session.is_some() {
            return Err(IdeError::invalid(
                "All rows cannot continue in an open console transaction. Commit or roll back, or use a finite page.",
            ));
        }
        if !cursor || (protected && skip == 0 && paging) {
            // A cursor's open statement could keep this one waiting (a lock), and would show data from before it.
            self.cursors.release_target(id);
        }
        if session.is_none()
            && let Some(editor) = editor
            && let Some(result) = connection
                .console_transactions
                .execute_auto(editor, &pool, statement, skip, max_rows, cancel, schema, force_cursor)
                .await?
        {
            if force_cursor {
                return Err(IdeError::invalid(
                    "All rows cannot continue in a console session. Use a finite page or close the session.",
                ));
            }
            return Ok(result);
        }
        if paging && session.is_none() && (skip > 0 || protected || force_cursor) && pool.keeps_cursors() && cursor {
            let key = conn::CursorKey::new(id, statement, schema).with_console(console).with_load(load);
            let started = std::time::Instant::now();
            let page = match self.cursors.resume(&key, skip, max_rows, cancel, protected).await {
                Some(page) => page,
                None => {
                    if (protected || force_cursor) && skip > 0 {
                        return Err(IdeError::invalid(
                            "This result is no longer open at this page. Run the query again.",
                        ));
                    }
                    let mut held = cancellable(cancel, Held::acquire(&pool)).await?;
                    held.apply_context(schema).await?;
                    self.cursors.start(held, pool.clone(), key, skip, max_rows, cancel).await
                }
            };
            return page.map(|fetched| conn::query_result(statement, fetched, started));
        }
        let Some(session) = session else {
            if schema.is_none() {
                return pool.execute_from(statement, skip, max_rows, cancel).await;
            }
            // Like `Pool::execute_from`, with the schema applied to the connection first.
            let mut conn = cancellable(cancel, Held::acquire(&pool)).await?;
            let r = match conn.apply_context(schema).await {
                Ok(()) => conn.execute_from(&pool, statement, skip, max_rows, cancel).await,
                Err(e) => Err(e),
            };
            if cancel.is_cancelled() {
                conn.discard().await;
                return Err(IdeError::cancelled());
            }
            conn.release_after(statement, pool.driver(), r.as_ref().is_ok_and(|result| result.has_more)).await;
            return r;
        };
        if pool.driver() == DbDriver::Clickhouse {
            return Err(IdeError::invalid("ClickHouse manual transactions are unsupported"));
        }
        session
            .execute(&pool, &connection.console_transactions.capacity, statement, skip, max_rows, cancel, schema)
            .await
    }

    /// Switches `id` between auto-commit and manual commit. Leaving manual
    /// mode rolls back what was not committed.
    pub async fn set_manual_commit(&self, id: &str, manual: bool) -> IdeResult<()> {
        if manual && self.source(id)?.driver == DbDriver::Jdbc {
            return Err(IdeError::invalid("Custom JDBC manual transactions are unsupported"));
        }
        if manual {
            if self.source(id)?.driver == DbDriver::Clickhouse {
                return Err(IdeError::invalid("ClickHouse manual transactions are unsupported"));
            }
            if self.source(id)?.driver == DbDriver::Mongodb {
                return Err(mongo::unsupported());
            }
            if self.source(id)?.driver != DbDriver::Postgres
                && let Some(connection) = self.opened_connection(id)
            {
                // Their statements now run in the transaction of the whole data source.
                connection.console_transactions.release_all_auto().await;
            }
            self.sessions.lock().entry(id.to_owned()).or_default();
        } else {
            let session = self.sessions.lock().remove(id);
            if let Some(s) = session {
                end_session(&s).await;
            }
        }
        Ok(())
    }

    /// Commits (or rolls back) the open transaction of a manual-commit data source.
    pub async fn finish_transaction(&self, id: &str, commit: bool) -> IdeResult<DbTransactionOutcome> {
        if self.source(id).is_ok_and(|s| s.driver == DbDriver::Clickhouse) {
            return Err(IdeError::invalid("ClickHouse manual transactions are unsupported"));
        }
        if self.source(id).is_ok_and(|s| s.driver == DbDriver::Jdbc) {
            return Err(IdeError::invalid("Custom JDBC manual transactions are unsupported"));
        }
        let session = self.sessions.lock().get(id).cloned();
        let Some(session) = session else { return Ok(DbTransactionOutcome::NoTransaction) };
        session.finish(commit).await
    }

    /// Changes manual-commit mode for one PostgreSQL console. Returns whether it opened a new mode entry.
    pub async fn set_postgres_console_manual(&self, id: &str, console: ConsoleId<'_>, manual: bool) -> IdeResult<bool> {
        if self.source(id)?.driver != DbDriver::Postgres {
            return Err(IdeError::invalid("Scoped manual transactions require a PostgreSQL data source"));
        }
        if manual {
            let connection = self.connection(id).await?;
            connection.console_transactions.release_auto(console).await;
            connection.console_transactions.enable(console)
        } else {
            if let Some(connection) = self.opened_connection(id) {
                connection.console_transactions.release(console).await?;
            }
            Ok(false)
        }
    }

    /// Commits or rolls back work held by this PostgreSQL console.
    pub async fn finish_postgres_console_transaction(
        &self,
        id: &str,
        console: ConsoleId<'_>,
        commit: bool,
    ) -> IdeResult<DbTransactionOutcome> {
        let session =
            self.opened_connection(id).and_then(|connection| connection.console_transactions.session(console));
        match session {
            Some(session) => session.finish(commit).await,
            None => Err(postgres_console_mode_changed()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn table_page(
        &self,
        id: &str,
        schema: &str,
        table: &str,
        filter: Option<&str>,
        sort: &[SortKey],
        offset: u64,
        limit: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<TablePage> {
        let pool = self.pool(id).await?;
        Self::table_page_on(&pool, None, schema, table, filter, sort, offset, limit, cancel).await
    }

    /// Reads one chunk of an All-rows table view from one cursor snapshot. Later
    /// chunks continue the same stream instead of re-running LIMIT/OFFSET.
    #[allow(clippy::too_many_arguments)]
    pub async fn table_cursor_page(
        &self,
        id: &str,
        schema: &str,
        table: &str,
        filter: Option<&str>,
        sort: &[SortKey],
        offset: u64,
        limit: u64,
        cancel: &CancellationToken,
        load: Option<&str>,
    ) -> IdeResult<TablePage> {
        let connection = self.connection_cancellable(id, cancel).await?;
        let pool = connection.pool;
        if !pool.keeps_cursors() {
            return Err(IdeError::invalid("All rows is only available for SQLite, PostgreSQL and MySQL tables."));
        }
        // Metadata belongs to the first chunk; later chunks reuse the page already shown.
        let details = if offset == 0 {
            Box::pin(Self::table_details_on(&pool, None, schema, table)).await?
        } else {
            TableDetails::default()
        };
        let qualified = sql::qualified(pool.driver(), schema, table);
        let sql = sql::table_select(&qualified, filter, sort, |name| sql::quote_ident(pool.driver(), name));
        if pool.driver() == DbDriver::Mysql {
            crate::split::mysql_guard(&sql)?;
        }
        let key = conn::CursorKey::new(id, &sql, Some(schema)).with_load(load);
        let started = std::time::Instant::now();
        let offset = offset as usize;
        let limit = limit as usize;
        let page = match self.cursors.resume(&key, offset, limit, cancel, false).await {
            Some(page) => page,
            None => {
                if offset > 0 {
                    return Err(IdeError::invalid(
                        "This All-rows table view is no longer open. Reload the page to start again.",
                    ));
                }
                let mut held = cancellable(cancel, Held::acquire(&pool)).await?;
                held.apply_context(Some(schema)).await?;
                self.cursors.start(held, pool.clone(), key, offset, limit, cancel).await
            }
        };
        let mut result = page.map(|fetched| conn::query_result(&sql, fetched, started))?;
        if result.columns.is_empty() {
            result.columns = details
                .columns
                .iter()
                .map(|c| ResultColumn { name: c.name.clone(), type_name: c.data_type.clone() })
                .collect();
        }
        Ok(TablePage { result, details, offset: offset as f64 })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn catalog_table_page(
        &self,
        id: &str,
        catalog: &str,
        schema: &str,
        table: &str,
        filter: Option<&str>,
        sort: &[SortKey],
        offset: u64,
        limit: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<TablePage> {
        let pool = self.duckdb_catalog_pool(id).await?;
        Self::table_page_on(&pool, Some(catalog), schema, table, filter, sort, offset, limit, cancel).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn table_page_on(
        pool: &Pool,
        catalog: Option<&str>,
        schema: &str,
        table: &str,
        filter: Option<&str>,
        sort: &[SortKey],
        offset: u64,
        limit: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<TablePage> {
        if let Pool::Mongo(_) = pool {
            return Err(mongo::unsupported());
        }
        let details = Self::table_details_on(pool, catalog, schema, table).await?;
        let mut result = if let Pool::Jdbc(p) = pool {
            let q = &p.identifier_quote;
            let names =
                catalog.into_iter().chain((catalog.is_some() || !schema.is_empty()).then_some(schema)).chain([table]);
            if q.is_empty()
                && names
                    .clone()
                    .chain(sort.iter().map(|k| k.column.as_str()))
                    .any(|name| !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
            {
                return Err(IdeError::invalid("This JDBC driver cannot quote the selected identifier"));
            }
            let quote = |s: &str| format!("{q}{}{q}", s.replace(q, &format!("{q}{q}")));
            let name = names.map(quote).collect::<Vec<_>>().join(".");
            let sql = sql::table_select(&name, filter, sort, quote);
            p.page(&sql, offset, limit, cancel).await?
        } else {
            let sql = sql::table_page(pool.driver(), schema, table, filter, sort, offset, limit);
            pool.execute(&sql, limit as usize, cancel).await?
        };
        if result.columns.is_empty() {
            result.columns = details
                .columns
                .iter()
                .map(|c| ResultColumn { name: c.name.clone(), type_name: c.data_type.clone() })
                .collect();
        }
        Ok(TablePage { result, details, offset: offset as f64 })
    }

    /// Applies the table editor's pending changes in one transaction.
    pub async fn apply_edits(&self, id: &str, schema: &str, table: &str, edits: &[DbRowEdit]) -> IdeResult<u64> {
        let statements = self.edit_statements(id, schema, table, edits).await?;
        let one_row = edits.iter().map(|e| !matches!(e, DbRowEdit::Insert { .. }));
        let statements: Vec<_> = statements.into_iter().zip(one_row).collect();
        self.pool(id).await?.transaction(&statements).await
    }

    /// The statements [`Self::apply_edits`] runs for `edits`, one per edit.
    pub async fn edit_statements(
        &self,
        id: &str,
        schema: &str,
        table: &str,
        edits: &[DbRowEdit],
    ) -> IdeResult<Vec<String>> {
        let source = self.source(id)?;
        if source.read_only {
            return Err(IdeError::new(ErrorKind::PermissionDenied, "the data source is read-only"));
        }
        if source.driver == DbDriver::Clickhouse {
            return Err(IdeError::invalid("ClickHouse table editing is unsupported"));
        }
        if source.driver == DbDriver::Mongodb {
            return Err(mongo::unsupported());
        }
        let pool = self.pool(id).await?;
        let driver = pool.driver();
        let binary = binary_columns(&pool, driver, schema, table, edits).await?;
        edits
            .iter()
            .map(|e| sql::edit_statement(driver, schema, table, e, &binary).map_err(IdeError::invalid))
            .collect()
    }

    async fn connection_cancellable(&self, id: &str, cancel: &CancellationToken) -> IdeResult<route::Connection> {
        if let Some(connection) = self.opened_connection(id).filter(|c| !c.is_closed()) {
            return Ok(connection);
        }
        cancellable(cancel, self.connection(id)).await
    }
}

/// The columns of `table` whose bytes the grid shows as `0x…` hex, looked up only when an edit
/// carries such a value.
async fn binary_columns(
    pool: &Pool,
    driver: DbDriver,
    schema: &str,
    table: &str,
    edits: &[DbRowEdit],
) -> IdeResult<Vec<String>> {
    let hex =
        |c: &CellValue| c.value.as_deref().is_some_and(|v| v.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x")));
    let carries_hex = edits.iter().any(|edit| match edit {
        DbRowEdit::Update { key, values } => key.iter().chain(values).any(hex),
        DbRowEdit::Insert { values: cells } | DbRowEdit::Delete { key: cells } => cells.iter().any(hex),
    });
    // The dialects `sql::binary_column` knows binary types of.
    if !carries_hex || !matches!(driver, DbDriver::Sqlite | DbDriver::Mysql | DbDriver::SqlServer) {
        return Ok(Vec::new());
    }
    let rows = pool.rows(&sql::columns(driver, schema, table), MAX_META_ROWS).await?;
    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let mut it = r.into_iter();
            let name = it.next().flatten()?;
            it.next().flatten().is_some_and(|t| sql::binary_column(driver, &t)).then_some(name)
        })
        .collect())
}

async fn cancellable<T>(
    cancel: &CancellationToken,
    fut: impl std::future::Future<Output = IdeResult<T>>,
) -> IdeResult<T> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(IdeError::cancelled()),
        result = fut => result,
    }
}

fn percent_encode_secret(value: &str) -> String {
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

fn replace_secret_ascii_ci(haystack: &mut String, needle: &str) {
    if needle.is_empty() {
        return;
    }
    let lowered = needle.to_ascii_lowercase();
    let mut from = 0;
    loop {
        let Some(at) = haystack[from..].to_ascii_lowercase().find(&lowered) else { return };
        let start = from + at;
        haystack.replace_range(start..start + needle.len(), "<redacted>");
        from = start + "<redacted>".len();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_ssh::secrets::testing::files_containing;
    use std::path::Path;

    fn size_row(index: Option<&str>) -> Vec<Option<String>> {
        vec![Some("orders".into()), Some("4096".into()), index.map(str::to_owned)]
    }

    #[test]
    fn mysql_table_size_keeps_unknown_indexes_distinct_from_zero() {
        let parse = |index| TableSize::from_row(DbDriver::Mysql, size_row(index));
        let size = parse(None).unwrap();
        assert_eq!(size.data_bytes, 4096);
        assert_eq!(size.index_bytes, None);
        assert_eq!(size.total_bytes, 4096);
        assert_eq!(parse(Some("0")).unwrap().index_bytes, Some(0));
        assert_eq!(parse(Some("1024")).unwrap().total_bytes, 5120);
        assert!(parse(Some("invalid")).is_none());
    }

    #[test]
    fn postgres_table_size_requires_indexes_to_derive_data_bytes() {
        let parse = |index| TableSize::from_row(DbDriver::Postgres, size_row(index));
        assert!(parse(None).is_none());
        let size = parse(Some("1024")).unwrap();
        assert_eq!(size.data_bytes, 3072);
        assert_eq!(size.index_bytes, Some(1024));
        assert_eq!(size.total_bytes, 4096);
    }

    #[test]
    fn a_column_row_tells_what_the_database_fills() {
        let column = |cells: &[Option<&str>]| {
            ColumnInfo::from_row(cells.iter().map(|c| c.map(str::to_owned)).collect()).unwrap()
        };
        let base = [Some("total"), Some("int"), Some("YES"), None, Some("0")];
        // Every driver's query ends in the same mark after the comment; SQL Server adds the constraint.
        let computed = column(&[base.as_slice(), &[Some("in cents"), Some("s"), None, Some("\nprice * 3")]].concat());
        assert_eq!(computed.comment.as_deref(), Some("in cents"));
        assert_eq!(computed.generation, Some(DbColumnGeneration::Computed));
        assert_eq!(computed.generation_kind, Some(DbGenerationKind::Stored));
        assert_eq!(computed.generation_expression.as_deref(), Some("price * 3"));
        assert_eq!(computed.default_constraint, None);
        let identity = column(&[base.as_slice(), &[None, Some("a"), None, None, Some("1000, 5")]].concat());
        assert_eq!(identity.generation, Some(DbColumnGeneration::Generated));
        assert_eq!(identity.generation_kind, Some(DbGenerationKind::Always));
        assert_eq!(identity.identity_seed.as_deref(), Some("1000, 5"));
        // A sequence's default is no identity.
        let serial = column(&[base.as_slice(), &[None, Some("g")]].concat());
        assert_eq!((serial.generation, serial.generation_kind), (Some(DbColumnGeneration::Generated), None));
        let plain = column(&[base.as_slice(), &[None, None, Some("df_total")]].concat());
        assert_eq!(plain.generation, None);
        assert_eq!(plain.default_constraint.as_deref(), Some("df_total"));
        // JDBC and ClickHouse rows end at the comment, Snowflake's at the key.
        assert_eq!(column(&base).generation, None);
    }

    fn manager(dir: &Path) -> DbManager {
        ide_ssh::secrets::testing::use_memory_store();
        let data = dir.join("data");
        let ssh = Arc::new(SshManager::new(data.join("ssh-passwords.json")));
        DbManager::new(dir.join("project"), data.join("db-passwords.json"), data.join("db-history.json"), ssh)
    }

    #[tokio::test]
    async fn external_tunnel_approval_binds_the_command_destination_and_local_scope() {
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let name = "forward.exe";
        #[cfg(not(windows))]
        let name = "forward";
        let program = tmp.path().join(name);
        std::fs::write(&program, b"fixture version 1").unwrap();
        let app = tmp.path().join("app");
        let desktop = |root: &Path| manager(root).with_global_sources(app.clone()).with_local_external_tunnels(true);
        let db = desktop(tmp.path());
        let other = desktop(&tmp.path().join("other"));
        let mut source = DataSource {
            id: "pg".into(),
            name: "Example PostgreSQL".into(),
            driver: DbDriver::Postgres,
            host: "db.example".into(),
            external_tunnel: Some(DbExternalTunnel {
                executable: program.to_str().unwrap().into(),
                arguments: vec!["--listen={localPort}".into(), "{host}:{port}".into()],
            }),
            ..Default::default()
        };
        assert!(db.check_external_approval(&source).await.is_err());
        db.approve_external_tunnel(&source).await.unwrap();
        db.save_sources(vec![source.clone()]).await.unwrap();
        db.check_external_approval(&db.source("pg").unwrap()).await.unwrap();
        db.check_external_approval(&source).await.unwrap();
        assert!(other.check_external_approval(&source).await.is_err());
        for changed in [
            DataSource { host: "other.example".into(), ..source.clone() },
            DataSource { user: "other".into(), ..source.clone() },
            DataSource { ssl: DbSslMode::Require, ..source.clone() },
        ] {
            assert!(db.check_external_approval(&changed).await.is_err());
        }
        let mut changed = source.clone();
        changed.external_tunnel.as_mut().unwrap().arguments.push("--changed".into());
        assert!(db.check_external_approval(&changed).await.is_err());
        source.global = true;
        assert!(db.check_external_approval(&source).await.is_err());
        db.approve_external_tunnel(&source).await.unwrap();
        db.save_sources(vec![source.clone()]).await.unwrap();
        db.check_external_approval(&db.source("pg").unwrap()).await.unwrap();
        other.check_external_approval(&source).await.unwrap();
        std::fs::write(&program, b"fixture version 2").unwrap();
        assert!(db.check_external_approval(&source).await.is_err());
    }

    #[tokio::test]
    async fn external_tunnel_rejects_incompatible_modes_and_implicit_test() {
        let tmp = tempfile::tempdir().unwrap();
        let source = DataSource {
            id: "pg".into(),
            driver: DbDriver::Postgres,
            external_tunnel: Some(DbExternalTunnel {
                executable: std::env::current_exe().unwrap().to_str().unwrap().into(),
                arguments: vec!["{localPort}".into()],
            }),
            ..Default::default()
        };
        let remote = manager(tmp.path()).with_global_sources(tmp.path().join("app"));
        assert!(remote.test_external_tunnel(&source, None).await.is_err());
        let db = remote.with_local_external_tunnels(true);
        assert!(db.test(&source, None, None).await.is_err());
        for bad in [
            DataSource { ssl: DbSslMode::VerifyFull, ..source.clone() },
            DataSource { url_only: true, ..source.clone() },
            DataSource { plugin_owner: Some("sample".into()), ..source.clone() },
            DataSource { driver: DbDriver::Jdbc, ..source.clone() },
            DataSource { driver: DbDriver::Sqlite, ..source.clone() },
            DataSource { driver: DbDriver::Snowflake, ..source.clone() },
            DataSource { ssh: Some(DbSsh { enabled: true, ..Default::default() }), ..source.clone() },
        ] {
            assert!(db.approve_external_tunnel(&bad).await.is_err());
        }
        // Every driver an SSH tunnel can carry can use a helper too (kubectl port-forward and the like).
        for driver in [DbDriver::Postgres, DbDriver::Mysql, DbDriver::SqlServer, DbDriver::Clickhouse, DbDriver::Oracle]
        {
            assert!(db.external_config(&DataSource { driver, ..source.clone() }).is_ok(), "{driver:?}");
        }
    }

    #[tokio::test]
    async fn saved_passwords_stay_off_disk() {
        let tmp = tempfile::tempdir().unwrap();
        manager(tmp.path()).set_password("s1", Some("hunter2-db".into()), true).await.unwrap();
        manager(tmp.path()).set_ssh_secret("s1", Some("hunter2-tunnel".into()), true).await.unwrap();
        assert_eq!(files_containing(tmp.path(), "hunter2-db"), Vec::<PathBuf>::new());
        assert_eq!(files_containing(tmp.path(), "hunter2-tunnel"), Vec::<PathBuf>::new());
        let reopened = manager(tmp.path());
        assert_eq!(reopened.secret(&DataSource::default(), "s1".into(), true).await.as_deref(), Some("hunter2-db"));
        assert_eq!(
            reopened.secret(&DataSource::default(), secrets::ssh_key("s1"), true).await.as_deref(),
            Some("hunter2-tunnel")
        );
    }

    #[tokio::test]
    async fn windows_auth_does_not_use_the_sql_login_password() -> IdeResult<()> {
        let tmp = tempfile::tempdir()?;
        let db = manager(tmp.path());
        let sql = DataSource { id: "sql".into(), driver: DbDriver::SqlServer, ..Default::default() };
        db.set_password(&sql.id, Some("draft".into()), false).await?;
        assert_eq!(db.password(&sql).await.as_deref(), Some("draft"));
        assert_eq!(db.password(&DataSource { auth: DbAuth::Windows, ..sql }).await, None);
        Ok(())
    }

    #[tokio::test]
    async fn switching_from_snowflake_key_pair_keeps_the_jdbc_password_separate() -> IdeResult<()> {
        let tmp = tempfile::tempdir()?;
        let db = manager(tmp.path()).with_global_sources(tmp.path().join("global"));
        let native = DataSource {
            id: "snowflake".into(),
            name: "Snowflake".into(),
            driver: DbDriver::Snowflake,
            save_password: true,
            url_only: true,
            url: "jdbc:snowflake://example.invalid/?authenticator=SNOWFLAKE_JWT".into(),
            ..Default::default()
        };
        db.save_sources(vec![native.clone()]).await?;
        db.set_password(&native.id, Some("native-passphrase".into()), true).await?;
        let jdbc = DataSource { driver: DbDriver::Jdbc, url: "jdbc:fixture:".into(), ..native.clone() };

        // Test Connection can use the JDBC draft before the user saves it.
        assert_eq!(db.password(&jdbc).await, None);
        assert_eq!(db.password(&native).await.as_deref(), Some("native-passphrase"));

        db.approve_jdbc_source(&jdbc)?;
        db.save_sources(vec![jdbc.clone()]).await?;
        assert_eq!(db.password(&db.source(&jdbc.id)?).await, None);
        db.set_password(&jdbc.id, Some("jdbc-password".into()), true).await?;
        let reopened = manager(tmp.path()).with_global_sources(tmp.path().join("global"));
        let saved = reopened.source(&jdbc.id)?;
        assert_eq!(reopened.password(&saved).await.as_deref(), Some("jdbc-password"));
        let err = reopened.pool(&jdbc.id).await.err().expect("no JDBC profile installed");
        assert!(err.message.contains("Select an installed JDBC driver profile"));

        source::save(&reopened.root, std::slice::from_ref(&jdbc))?;
        let err = reopened.pool(&jdbc.id).await.err().expect("edited settings need approval");
        assert!(err.message.contains("Review this project's JDBC URL and properties"));
        source::save(&reopened.root, std::slice::from_ref(&saved))?;

        let global = DataSource { global: true, ..saved };
        reopened.save_sources(vec![global.clone()]).await?;
        assert_eq!(reopened.password(&reopened.source(&jdbc.id)?).await.as_deref(), Some("jdbc-password"));

        let native = DataSource { global: true, ..native };
        reopened.save_sources(vec![native.clone()]).await?;
        assert_eq!(reopened.password(&native).await.as_deref(), Some("native-passphrase"));
        reopened.save_sources(Vec::new()).await?;
        assert_eq!(reopened.password(&native).await, None);
        assert_eq!(reopened.password(&global).await, None);
        Ok(())
    }

    #[tokio::test]
    async fn switching_from_snowflake_password_keeps_the_password() -> IdeResult<()> {
        let tmp = tempfile::tempdir()?;
        let db = manager(tmp.path());
        let native = DataSource {
            id: "snowflake".into(),
            name: "Snowflake".into(),
            driver: DbDriver::Snowflake,
            save_password: true,
            url_only: true,
            url: "jdbc:snowflake://example.invalid/?authenticator=snowflake".into(),
            ..Default::default()
        };
        db.save_sources(vec![native.clone()]).await?;
        db.set_password(&native.id, Some("existing-password".into()), true).await?;
        let jdbc = DataSource { driver: DbDriver::Jdbc, url: "jdbc:fixture:".into(), ..native };
        assert_eq!(db.password(&jdbc).await.as_deref(), Some("existing-password"));
        db.save_sources(vec![jdbc.clone()]).await?;
        let reopened = manager(tmp.path());
        assert_eq!(reopened.password(&reopened.source(&jdbc.id)?).await.as_deref(), Some("existing-password"));
        Ok(())
    }

    #[tokio::test]
    async fn moves_plaintext_passwords_of_older_versions_off_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project").to_string_lossy().into_owned();
        let legacy = serde_json::json!({ project: { "s1": "old-db-pw" }, "/other": { "s2": "other-pw" } });
        std::fs::create_dir_all(tmp.path().join("data")).unwrap();
        std::fs::write(tmp.path().join("data/db-passwords.json"), legacy.to_string()).unwrap();
        let m = manager(tmp.path());
        assert_eq!(m.secret(&DataSource::default(), "s1".into(), true).await.as_deref(), Some("old-db-pw"));
        assert_eq!(files_containing(tmp.path(), "old-db-pw"), Vec::<PathBuf>::new());
        assert_eq!(files_containing(tmp.path(), "other-pw"), Vec::<PathBuf>::new());
        let other = SecretStore::new(tmp.path().join("data/db-passwords.json"), Path::new("/other"));
        assert_eq!(other.get("s2").as_deref(), Some("other-pw"));
    }

    #[tokio::test]
    async fn invalid_data_source_file_blocks_saves_in_both_scopes() -> IdeResult<()> {
        let tmp = tempfile::tempdir()?;
        let app = tmp.path().join("app");
        let db = manager(tmp.path()).with_global_sources(app.clone());
        let local = db.root.join(".openidea").join(source::FILE);
        let global = app.join(source::FILE);
        let new_source = DataSource { id: "new".into(), name: "New".into(), global: true, ..Default::default() };
        std::fs::create_dir_all(local.parent().unwrap())?;
        std::fs::create_dir_all(&app)?;
        let valid = "[[data-source]]\nid = 'old'\nname = 'Old'\ndriver = 'postgres'\n";
        let broken = "<<<<<<< HEAD\n";
        for (project_text, global_text) in [(broken, valid), (valid, broken)] {
            std::fs::write(&local, project_text)?;
            std::fs::write(&global, global_text)?;
            let result = db.save_sources(vec![new_source.clone()]).await;
            assert_eq!(std::fs::read_to_string(&local)?, project_text);
            assert_eq!(std::fs::read_to_string(&global)?, global_text);
            assert!(result.unwrap_err().message.contains(source::FILE));
        }
        Ok(())
    }

    #[tokio::test]
    async fn global_data_sources_are_shared_by_projects_with_their_passwords() {
        ide_ssh::secrets::testing::use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let (app, one, two) = (tmp.path().join("app"), tmp.path().join("one"), tmp.path().join("two"));
        let manager = |root: &std::path::Path| {
            let ssh = Arc::new(SshManager::new(app.join("ssh-passwords.json")));
            DbManager::new(root.to_path_buf(), app.join("passwords.json"), app.join("history.json"), ssh)
                .with_global_sources(app.clone())
        };
        let (a, b) = (manager(&one), manager(&two));
        let source = |id: &str, global: bool| DataSource {
            id: id.into(),
            name: id.into(),
            driver: DbDriver::Postgres,
            save_password: true,
            global,
            ..Default::default()
        };
        a.save_sources(vec![source("local", false), source("shared", false)]).await.unwrap();
        a.set_password("shared", Some("pw".into()), true).await.unwrap();
        // Made global: listed in the other project too, with its saved password.
        a.save_sources(vec![source("local", false), source("shared", true)]).await.unwrap();
        let ids = |m: &DbManager| m.sources().unwrap().into_iter().map(|s| (s.id, s.global)).collect::<Vec<_>>();
        assert_eq!(ids(&a), [("local".into(), false), ("shared".into(), true)]);
        assert_eq!(ids(&b), [("shared".into(), true)]);
        assert_eq!(b.password(&b.source("shared").unwrap()).await.as_deref(), Some("pw"));
        let project_file = std::fs::read_to_string(one.join(".openidea/data-sources.toml")).unwrap();
        assert!(!project_file.contains("shared") && !project_file.contains("global"), "{project_file}");
        assert!(!std::fs::read_to_string(app.join("data-sources.toml")).unwrap().contains("global"));
        // Made project-level again: gone from the other project, the password stays with it.
        a.save_sources(vec![source("local", false), source("shared", false)]).await.unwrap();
        assert!(b.sources().unwrap().is_empty());
        assert_eq!(a.password(&a.source("shared").unwrap()).await.as_deref(), Some("pw"));
    }

    #[tokio::test]
    async fn folders_of_global_sources_are_shared_and_keep_each_projects_members() {
        let tmp = tempfile::tempdir().unwrap();
        let (app, one, two) = (tmp.path().join("app"), tmp.path().join("one"), tmp.path().join("two"));
        let manager = |root: &std::path::Path| {
            let ssh = Arc::new(SshManager::new(app.join("ssh-passwords.json")));
            DbManager::new(root.to_path_buf(), app.join("passwords.json"), app.join("history.json"), ssh)
                .with_global_sources(app.clone())
        };
        let (a, b) = (manager(&one), manager(&two));
        let source = |id: &str, global: bool| DataSource {
            id: id.into(),
            name: id.into(),
            driver: DbDriver::Postgres,
            global,
            ..Default::default()
        };
        a.save_sources(vec![source("local", false), source("shared", true)]).await.unwrap();
        let folders = vec![source::DbSourceFolder {
            id: "f".into(),
            name: "F".into(),
            order: 0,
            sources: vec!["shared".into(), "local".into()],
            ..Default::default()
        }];
        a.save_source_folders(&folders).unwrap();
        assert_eq!(a.source_folders().unwrap(), folders);
        let members = |manager: &DbManager| manager.source_folders().unwrap()[0].sources.clone();
        assert_eq!(members(&b), ["shared"]);
        // Another project's save keeps this project's members.
        b.save_sources(vec![source("shared", true), source("other", false)]).await.unwrap();
        b.save_source_folders(&b.source_folders().unwrap()).unwrap();
        assert_eq!(members(&a), ["shared", "local"]);
        // Removing the global source removes it from the shared folder.
        a.save_sources(vec![source("local", false)]).await.unwrap();
        assert_eq!(members(&a), ["local"]);
        assert!(members(&b).is_empty());
    }

    #[tokio::test]
    async fn clickhouse_rejects_manual_transactions_and_table_edits_without_connecting() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let ssh = Arc::new(SshManager::new(root.join("ssh-passwords.json")));
        let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
        db.save_sources(vec![DataSource {
            id: "clickhouse".into(),
            name: "clickhouse".into(),
            driver: DbDriver::Clickhouse,
            host: "127.0.0.1".into(),
            port: Some(1),
            ..Default::default()
        }])
        .await
        .unwrap();
        let error = db.set_manual_commit("clickhouse", true).await.unwrap_err();
        assert!(error.message.contains("manual transactions are unsupported"));
        assert!(db.sessions.lock().is_empty());
        for commit in [false, true] {
            let error = db.finish_transaction("clickhouse", commit).await.unwrap_err();
            assert!(error.message.contains("manual transactions are unsupported"));
        }
        let error = db.apply_edits("clickhouse", "default", "events", &[]).await.unwrap_err();
        assert!(error.message.contains("table editing is unsupported"));
        assert!(!db.is_connected("clickhouse"));
        db.set_manual_commit("clickhouse", false).await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_token_aborts_pending_connection_and_read_only_execution_immediately() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Accept sockets and never respond, simulating a stalled remote ClickHouse / Postgres handshake.
        let _server = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let ssh = Arc::new(SshManager::new(root.join("ssh-passwords.json")));
        let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
        db.save_sources(vec![DataSource {
            id: "ch".into(),
            name: "ch".into(),
            driver: DbDriver::Clickhouse,
            host: "127.0.0.1".into(),
            port: Some(port),
            ..Default::default()
        }])
        .await
        .unwrap();
        let cancel = CancellationToken::new();
        let stopper = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            stopper.cancel();
        });
        let started = std::time::Instant::now();
        let error = db.execute_in_console("ch", "SELECT 1", 0, 100, &cancel, None, None).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert!(started.elapsed() < std::time::Duration::from_secs(1));

        let pre_cancelled = CancellationToken::new();
        pre_cancelled.cancel();
        let started = std::time::Instant::now();
        let error = cancellable(&pre_cancelled, std::future::pending::<IdeResult<()>>()).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
    }
}

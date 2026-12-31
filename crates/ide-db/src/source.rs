//! Data sources: per-project connection settings in `.openidea/data-sources.toml`, and
//! global ones (IDEA's Make Global: listed in every project) in `data-sources.toml` of the
//! app data directory. Data source folders live in `.openidea/data-source-folders.toml`
//! and, for folders holding global data sources, in `data-source-folders.toml` of the app
//! data directory (shared by every project).
//! Passwords never go there: saved ones live in [`crate::secrets`],
//! the others only in memory for the session.

use ide_core::{IdeError, IdeResult, IpcPath, project_dir};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

pub(crate) const FILE: &str = "data-sources.toml";
pub(crate) const DUCKDB_URL: &str = "jdbc:duckdb:";
pub(crate) const FOLDERS_FILE: &str = "data-source-folders.toml";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbDriver {
    Sqlite,
    Postgres,
    /// MySQL and MariaDB.
    Mysql,
    /// Microsoft SQL Server.
    SqlServer,
    Clickhouse,
    /// Oracle Database (pure-Rust thin driver, no client library).
    Oracle,
    Snowflake,
    Mongodb,
    Jdbc,
}

impl DbDriver {
    /// The driver's name in messages and tool output.
    pub fn display_name(self) -> &'static str {
        match self {
            DbDriver::Sqlite => "SQLite",
            DbDriver::Postgres => "PostgreSQL",
            DbDriver::Mysql => "MySQL",
            DbDriver::SqlServer => "SQL Server",
            DbDriver::Clickhouse => "ClickHouse",
            DbDriver::Oracle => "Oracle",
            DbDriver::Snowflake => "Snowflake",
            DbDriver::Mongodb => "MongoDB",
            DbDriver::Jdbc => "JDBC",
        }
    }

    pub fn default_port(self) -> Option<u16> {
        match self {
            DbDriver::Sqlite | DbDriver::Jdbc => None,
            DbDriver::Postgres => Some(5432),
            DbDriver::Mysql => Some(3306),
            DbDriver::SqlServer => Some(1433),
            DbDriver::Clickhouse => Some(8123),
            DbDriver::Oracle => Some(1521),
            DbDriver::Snowflake => Some(443),
            DbDriver::Mongodb => Some(27017),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbSslMode {
    Disable,
    #[default]
    Prefer,
    Require,
    /// Require, and check the server certificate against the CA file.
    VerifyCa,
    /// [`DbSslMode::VerifyCa`], and check that the certificate names the host.
    VerifyFull,
}

/// How a data source signs in (DataGrip's Authentication choice).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbAuth {
    /// The user and password of the data source.
    #[default]
    UserPassword,
    /// The signed-in Windows account (SQL Server integrated security, Windows only).
    Windows,
    Pgpass,
}

fn is_default_auth(auth: &DbAuth) -> bool {
    *auth == DbAuth::default()
}

/// IDEA's data source colours (tree node and console tab tint), e.g. red for production.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbColor {
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
    Violet,
}

/// Transaction control of the data source's consoles.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbTxMode {
    #[default]
    Auto,
    Manual,
}

/// Options tab: session settings applied to every connection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbOptions {
    pub transaction: DbTxMode,
    /// PostgreSQL `search_path` (unqualified names resolve there).
    pub default_schema: String,
    /// Session time zone (`TimeZone` / `time_zone`); empty keeps the default.
    pub time_zone: String,
    /// Statements run on every new connection.
    pub startup_script: String,
    /// Run `SELECT 1` this often while connected.
    pub keep_alive_secs: Option<u32>,
    /// Disconnect after this long without statements (enforced by the UI, which sees the activity).
    pub auto_disconnect_secs: Option<u32>,
    /// PostgreSQL: show only the configured database, its schemas right under the data source.
    pub single_database: bool,
}

/// Schemas tab: the databases / schemas the tree shows. Names may use `*` and `?`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbIntrospection {
    pub all_databases: bool,
    pub databases: Vec<String>,
    pub all_schemas: bool,
    pub schemas: Vec<String>,
    /// A database can replace the source's schema rules with all schemas or a list of exact names.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub schemas_by_database: BTreeMap<String, DbSchemaSelection>,
    /// `pg_catalog`, `information_schema`, `mysql`…, and service databases (`rdsadmin`…).
    pub show_system: bool,
    /// PostgreSQL template databases (`template0`, `template1`).
    pub show_templates: bool,
    /// Object filter: the tree lists only tables, views, routines and sequences matching
    /// one of these patterns (`*`, `?`; separated by commas or spaces). Empty: all.
    pub object_filter: String,
}

impl Default for DbIntrospection {
    fn default() -> Self {
        Self {
            all_databases: true,
            databases: Vec::new(),
            all_schemas: true,
            schemas: Vec::new(),
            schemas_by_database: BTreeMap::new(),
            show_system: false,
            show_templates: false,
            object_filter: String::new(),
        }
    }
}

impl DbIntrospection {
    pub(crate) fn with_visibility_from(self, source: &Self) -> Self {
        Self {
            all_databases: source.all_databases,
            databases: source.databases.clone(),
            all_schemas: source.all_schemas,
            schemas: source.schemas.clone(),
            schemas_by_database: source.schemas_by_database.clone(),
            object_filter: source.object_filter.clone(),
            ..self
        }
    }

    /// Whether the tree shows this schema: every one with `all_schemas`, otherwise it has to
    /// match one of the `schemas` patterns. The completion model uses the same test, so it
    /// offers exactly the tables the tree lists (and does not read the ones it never shows).
    pub fn shows_schema(&self, name: &str) -> bool {
        self.all_schemas || matches_any(&self.schemas, name)
    }

    /// MySQL uses one namespace for databases and schemas. Both selections apply.
    pub(crate) fn shows_mysql_schema(&self, name: &str) -> bool {
        self.shows_schema(name) && (self.all_databases || matches_any(&self.databases, name))
    }
}

fn matches_any(patterns: &[String], name: &str) -> bool {
    patterns.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).any(|p| schema_matches(p, name))
}

/// `*` matches any run of characters, `?` a single one; a pattern without wildcards matches the
/// name as typed (the dialog fills names from the list the server returned, so case is settled).
fn schema_matches(pattern: &str, name: &str) -> bool {
    if !pattern.contains('*') && !pattern.contains('?') {
        return pattern == name;
    }
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    let (mut pi, mut ni) = (0, 0);
    // Position of the last `*` and how much of the name it has already swallowed.
    let mut star: Option<(usize, usize)> = None;
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ni));
            pi += 1;
        } else if let Some((at, taken)) = star {
            pi = at + 1;
            ni = taken + 1;
            star = Some((at, taken + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct DbSchemaSelection {
    pub all: bool,
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DbVisibilityChange {
    Databases { selection: DbSchemaSelection },
    Schemas { selection: DbSchemaSelection },
    DatabaseSchemas { database: String, selection: Option<DbSchemaSelection> },
}

impl DbVisibilityChange {
    pub(crate) fn apply(self, introspection: &mut DbIntrospection, available: &[String]) {
        let available: std::collections::HashSet<_> = available.iter().map(String::as_str).collect();
        let keep_names = |before: &mut Vec<String>, selection: DbSchemaSelection, exact: bool| {
            if selection.all || (!exact && before.iter().any(|name| name.contains(['*', '?']))) {
                return;
            }
            before.retain(|name| !available.contains(if exact { name.as_str() } else { name.trim() }));
            let mut seen: std::collections::HashSet<_> = before.iter().cloned().collect();
            before.extend(
                selection
                    .names
                    .into_iter()
                    .filter(|name| (exact || !name.contains(['*', '?'])) && seen.insert(name.clone())),
            );
        };
        match self {
            Self::Databases { selection } => {
                introspection.all_databases = selection.all;
                keep_names(&mut introspection.databases, selection, false);
            }
            Self::Schemas { selection } => {
                introspection.all_schemas = selection.all;
                keep_names(&mut introspection.schemas, selection, false);
            }
            Self::DatabaseSchemas { database, selection } => match selection {
                Some(selection) => {
                    let rule = introspection.schemas_by_database.entry(database).or_default();
                    rule.all = selection.all;
                    keep_names(&mut rule.names, selection, true);
                }
                None => {
                    introspection.schemas_by_database.remove(&database);
                }
            },
        }
    }
}

/// Advanced tab: a driver property. PostgreSQL: run-time parameters (and
/// `application_name`); MySQL: session variables (and `charset`, `collation`);
/// SQLite: pragmas. See [`crate::conn`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbProperty {
    pub name: String,
    pub value: String,
}

/// A foreign key the user declared: the database has none, so only the IDE follows it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbVirtualForeignKey {
    /// Database of the server both tables are in; empty: the one the data source connects to.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub database: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
}

/// How a Snowflake data source signs in. The data source's one saved secret is what the
/// method needs: the private key's passphrase, the password, or the token.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbSnowflakeAuth {
    /// RSA key pair: a JWT signed with the private key file.
    #[default]
    KeyPair,
    /// User name and password.
    Password,
    /// Programmatic access token.
    Token,
    /// OAuth access token.
    OAuth,
    /// Single sign-on in the web browser.
    Browser,
}

/// Snowflake connection settings beyond the shared ones: the account identifier is
/// [`DataSource::host`], the schema [`DbOptions::default_schema`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbSnowflake {
    pub warehouse: String,
    pub role: String,
    pub auth: DbSnowflakeAuth,
    /// PEM private key of [`DbSnowflakeAuth::KeyPair`]; `~/` is the home directory. Only the
    /// path is stored: the key is read from the file at each login.
    pub private_key_file: String,
}

/// How the SSH tunnel authenticates (shared with Settings › SSH Configurations).
pub use ide_core::remote_settings::SshAuth as DbSshAuth;

/// Connect through an SSH tunnel: the database host and port are reached from `host`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DbSsh {
    pub enabled: bool,
    /// A Settings › SSH Configurations id to connect with; empty = the fields below.
    pub config: String,
    /// Host name, or a `Host` alias of `~/.ssh/config` with [`DbSshAuth::OpenSsh`].
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub auth: DbSshAuth,
    /// Private key for [`DbSshAuth::KeyPair`]; `~/` is the home directory.
    pub key_file: String,
    /// Keep the SSH password / key passphrase in the saved passwords.
    pub save_secret: bool,
}

/// A foreground program that forwards an IDE-assigned loopback port to the database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DbExternalTunnel {
    pub executable: String,
    pub arguments: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbDuckLakeKind {
    File,
    Secret,
}

/// How to open an existing DuckLake catalog read-only through DuckDB.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DbDuckLake {
    pub kind: DbDuckLakeKind,
    /// A local catalog file or an existing DuckDB secret name.
    pub value: String,
    /// An existing local data directory overriding the catalog's data path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct DataSource {
    pub id: String,
    pub name: String,
    pub driver: DbDriver,
    /// An app-wide driver profile id; classpaths never come from a project.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub jdbc_driver: String,
    /// JDK home the JDBC driver process runs on, on the database host; empty: detect one.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub jdk_home: String,
    pub host: String,
    pub port: Option<u16>,
    pub database: String,
    pub user: String,
    #[serde(skip_serializing_if = "is_default_auth")]
    pub auth: DbAuth,
    /// SQLite database file (absolute, or relative to the project root).
    pub file: Option<IpcPath>,
    pub ssl: DbSslMode,
    /// Keep the password in the saved passwords.
    pub save_password: bool,
    /// Refuse statements other than queries (enforced by the database session where possible).
    pub read_only: bool,
    /// SSH tunnel settings (`None`: never configured; kept but unused when not `enabled`).
    pub ssh: Option<DbSsh>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_tunnel: Option<DbExternalTunnel>,
    /// Wire-compatible product preset (`cockroachdb`, `tidb`…; empty: the driver itself).
    pub vendor: String,
    pub color: Option<DbColor>,
    pub comment: String,
    /// Connect with [`DataSource::url`] instead of the host / port / database fields.
    pub url_only: bool,
    pub url: String,
    /// PEM files; `~/` is the home directory.
    pub ssl_ca_file: String,
    pub ssl_cert_file: String,
    pub ssl_key_file: String,
    pub options: DbOptions,
    pub introspection: DbIntrospection,
    pub properties: Vec<DbProperty>,
    /// Snowflake settings (`None`: not a Snowflake data source, or all defaults).
    pub snowflake: Option<DbSnowflake>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duck_lake: Option<DbDuckLake>,
    /// Kept as declared, even when a table or column they name is not there.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub virtual_foreign_keys: Vec<DbVirtualForeignKey>,
    /// Stored app-wide and listed in every project. Implied by the file it is read from,
    /// so not written to it.
    pub global: bool,
    /// Plugin id owning this source; absent for user-managed sources.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_owner: Option<String>,
    /// Id private to the owner, never used as a connection target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_source_id: Option<String>,
}

impl Default for DataSource {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            driver: DbDriver::Sqlite,
            jdbc_driver: String::new(),
            jdk_home: String::new(),
            host: "localhost".into(),
            port: None,
            database: String::new(),
            user: String::new(),
            auth: DbAuth::UserPassword,
            file: None,
            ssl: DbSslMode::Prefer,
            save_password: false,
            read_only: false,
            ssh: None,
            external_tunnel: None,
            vendor: String::new(),
            color: None,
            comment: String::new(),
            url_only: false,
            url: String::new(),
            ssl_ca_file: String::new(),
            ssl_cert_file: String::new(),
            ssl_key_file: String::new(),
            options: DbOptions::default(),
            introspection: DbIntrospection::default(),
            properties: Vec::new(),
            snowflake: None,
            duck_lake: None,
            virtual_foreign_keys: Vec::new(),
            global: false,
            plugin_owner: None,
            plugin_source_id: None,
        }
    }
}

/// The connection settings of a URL (`jdbc:` prefix allowed).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedUrl {
    pub driver: Option<DbDriver>,
    pub host: String,
    pub port: Option<u16>,
    pub database: String,
    pub user: String,
    pub password: Option<String>,
    /// Query parameters, in order.
    pub params: Vec<(String, String)>,
    /// SQLite file.
    pub file: Option<String>,
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    let hex = |i: usize| b.get(i).and_then(|&c| (c as char).to_digit(16));
    while i < b.len() {
        if b[i] == b'%'
            && let (Some(h), Some(l)) = (hex(i + 1), hex(i + 2))
        {
            out.push((h * 16 + l) as u8);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The driver speaking the protocol of URL scheme `scheme` (wire-compatible products included).
pub fn scheme_driver(scheme: &str) -> Option<DbDriver> {
    match scheme.to_ascii_lowercase().as_str() {
        "postgres" | "postgresql" | "pgsql" | "redshift" | "cockroachdb" | "cockroach" | "yugabytedb"
        | "timescaledb" | "greenplum" => Some(DbDriver::Postgres),
        "mysql" | "mariadb" | "tidb" | "singlestore" | "memsql" | "oceanbase" | "starrocks" => Some(DbDriver::Mysql),
        "sqlserver" | "mssql" | "mssqlserver" => Some(DbDriver::SqlServer),
        "sqlite" | "sqlite3" => Some(DbDriver::Sqlite),
        "clickhouse" | "http" | "https" => Some(DbDriver::Clickhouse),
        "oracle" | "oracledb" => Some(DbDriver::Oracle),
        "snowflake" => Some(DbDriver::Snowflake),
        "mongodb" | "mongodb+srv" => Some(DbDriver::Mongodb),
        _ => None,
    }
}

/// Parses `scheme://[user[:password]@]host[:port][/database][?k=v&…]`, `jdbc:` forms
/// included, and `sqlite:path`.
pub fn parse_url(raw: &str) -> IdeResult<ParsedUrl> {
    let bad = || IdeError::invalid("invalid database URL");
    let url = raw.trim();
    let url = url.strip_prefix("jdbc:").or_else(|| url.strip_prefix("JDBC:")).unwrap_or(url);
    let (scheme, rest) = url.split_once(':').ok_or_else(bad)?;
    let driver = scheme_driver(scheme).ok_or_else(bad)?;
    // JDBC thin URLs: `jdbc:oracle:thin:@//host:port/service` (after the `jdbc:` prefix).
    let rest = if driver == DbDriver::Oracle {
        rest.strip_prefix("thin:@").or_else(|| rest.strip_prefix("thin:/@")).unwrap_or(rest)
    } else {
        rest
    };
    if driver == DbDriver::Sqlite {
        let file = rest.strip_prefix("//").unwrap_or(rest);
        let file = file.split('?').next().unwrap_or_default();
        if file.is_empty() {
            return Err(bad());
        }
        return Ok(ParsedUrl { driver: Some(driver), file: Some(percent_decode(file)), ..Default::default() });
    }
    let rest = rest.strip_prefix("//").ok_or_else(bad)?;
    let (main, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (authority, database) = main.split_once('/').unwrap_or((main, ""));
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    // Several hosts (failover lists): the first.
    let hostport = hostport.split(',').next().unwrap_or_default();
    let (host, port) = if let Some(v6) = hostport.strip_prefix('[') {
        let (h, after) = v6.split_once(']').ok_or_else(bad)?;
        (h.to_owned(), after.strip_prefix(':'))
    } else {
        match hostport.rsplit_once(':') {
            Some((h, p)) => (h.to_owned(), Some(p)),
            None => (hostport.to_owned(), None),
        }
    };
    let port = match port.filter(|p| !p.is_empty()) {
        Some(p) => Some(p.parse::<u16>().map_err(|_| bad())?),
        None => None,
    };
    let mut parsed = ParsedUrl {
        driver: Some(driver),
        host,
        port,
        database: percent_decode(database.trim_end_matches('/')),
        ..Default::default()
    };
    if let Some(u) = userinfo {
        let (user, password) = match u.split_once(':') {
            Some((u, p)) => (u, Some(percent_decode(p))),
            None => (u, None),
        };
        parsed.user = percent_decode(user);
        parsed.password = password;
    }
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let (k, v) = (percent_decode(k), percent_decode(v));
        match k.as_str() {
            "user" if parsed.user.is_empty() => parsed.user = v,
            "password" if parsed.password.is_none() => parsed.password = Some(v),
            _ => parsed.params.push((k, v)),
        }
    }
    Ok(parsed)
}

pub(crate) fn duck_lake_path(value: &str, relative: bool) -> IdeResult<&Path> {
    let path = Path::new(value);
    if value.trim().is_empty()
        || value.contains(['\0', '\r', '\n'])
        || value.starts_with("//")
        || value.starts_with('\\')
        || (!path.is_absolute() && (!relative || value.starts_with('/') || value.contains(':')))
    {
        return Err(IdeError::invalid("Choose a local DuckLake path on the database host"));
    }
    Ok(path)
}

impl DataSource {
    pub(crate) fn validate_duck_lake(&self) -> IdeResult<()> {
        let Some(lake) = &self.duck_lake else { return Ok(()) };
        if self.driver != DbDriver::Jdbc
            || self.vendor != "duckdb"
            || self.url != DUCKDB_URL
            || self.url_only
            || !self.read_only
            || self.plugin_owner.is_some()
        {
            return Err(IdeError::invalid("Existing DuckLake catalogs require a read-only DuckDB JDBC data source"));
        }
        if !self.user.is_empty()
            || self.save_password
            || self.ssh.is_some()
            || self.external_tunnel.is_some()
            || !self.properties.is_empty()
        {
            return Err(IdeError::invalid(
                "DuckLake uses its catalog file or named secret without JDBC credentials, properties or tunnels",
            ));
        }
        if self.options.transaction != DbTxMode::Auto
            || !self.options.default_schema.is_empty()
            || !self.options.time_zone.is_empty()
            || !self.options.startup_script.is_empty()
        {
            return Err(IdeError::invalid("DuckLake does not use JDBC session overrides"));
        }
        match lake.kind {
            DbDuckLakeKind::File => {
                duck_lake_path(&lake.value, true)?;
            }
            DbDuckLakeKind::Secret => {
                let mut chars = lake.value.bytes();
                if !chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
                    || !chars.all(|c| c.is_ascii_alphanumeric() || c == b'_')
                {
                    return Err(IdeError::invalid(
                        "Enter an existing DuckLake secret name using letters, digits or underscores",
                    ));
                }
            }
        }
        if let Some(path) = lake.data_path.as_deref().filter(|path| !path.is_empty()) {
            duck_lake_path(path, false)?;
        }
        Ok(())
    }

    pub(crate) fn select_database(&mut self, database: Option<&str>) {
        if let Some(db) = database {
            // The configured schema belongs to the configured database.
            if self.driver == DbDriver::Snowflake && !self.database.eq_ignore_ascii_case(db) {
                self.options.default_schema.clear();
            }
            self.database = db.to_owned();
        }
    }

    /// Whether connections opened with `self` can stay open with `other`: only visibility rules
    /// and virtual foreign keys differ.
    pub(crate) fn same_connection(&self, other: &Self) -> bool {
        if self == other {
            return true;
        }
        let introspection = other.introspection.clone().with_visibility_from(&self.introspection);
        let virtual_foreign_keys = self.virtual_foreign_keys.clone();
        *self == Self { introspection, virtual_foreign_keys, ..other.clone() }
    }

    /// The settings to connect with: with [`DataSource::url_only`], host, port,
    /// database, user, SSL and driver properties come from the URL (properties
    /// of the Advanced tab still apply after the URL's).
    pub fn resolved(&self) -> IdeResult<DataSource> {
        self.validate_pgpass()?;
        self.validate_duck_lake()?;
        if self.driver == DbDriver::Jdbc {
            if !self.url.starts_with("jdbc:") {
                return Err(IdeError::invalid("Enter a JDBC URL starting with jdbc:"));
            }
            return Ok(self.clone());
        }
        if !self.url_only {
            return Ok(self.clone());
        }
        let u = parse_url(&self.url)?;
        let mut s = self.clone();
        if let Some(d) = u.driver
            && d != s.driver
        {
            return Err(IdeError::invalid(format!("the URL is not for the {:?} driver", s.driver)));
        }
        if s.driver == DbDriver::Sqlite {
            s.file = u.file.map(IpcPath::from);
            return Ok(s);
        }
        s.host = u.host;
        s.port = u.port;
        s.database = u.database;
        if !u.user.is_empty() {
            s.user = u.user;
        }
        if s.driver == DbDriver::Mongodb {
            // The driver reads the URL itself: every host, its options and what an SRV record adds.
            return Ok(s);
        }
        let jdbc = self.url.trim_start().get(..5).is_some_and(|p| p.eq_ignore_ascii_case("jdbc:"));
        let explicit_ssl =
            u.params.iter().any(|(k, _)| k.eq_ignore_ascii_case("sslmode") || k.eq_ignore_ascii_case("ssl-mode"));
        let mut properties = Vec::new();
        for (k, v) in u.params {
            if s.driver == DbDriver::Snowflake && s.snowflake_url_parameter(&k, &v) {
                continue;
            }
            match k.to_ascii_lowercase().as_str() {
                "sslmode" | "ssl-mode" => {
                    s.ssl = match v.to_ascii_lowercase().replace('-', "_").as_str() {
                        "disable" | "disabled" => DbSslMode::Disable,
                        "require" | "required" => DbSslMode::Require,
                        "verify_ca" => DbSslMode::VerifyCa,
                        "verify_full" | "verify_identity" => DbSslMode::VerifyFull,
                        _ => DbSslMode::Prefer,
                    }
                }
                "sslrootcert" | "ssl-ca" | "sslca" => s.ssl_ca_file = v,
                "sslcert" | "ssl-cert" => s.ssl_cert_file = v,
                "sslkey" | "ssl-key" => s.ssl_key_file = v,
                "usessl" if s.driver == DbDriver::Mysql => {
                    if !explicit_ssl {
                        match v.to_ascii_lowercase().as_str() {
                            "false" => s.ssl = DbSslMode::Disable,
                            "true" => s.ssl = DbSslMode::Require,
                            _ => {}
                        }
                    }
                }
                "ssl" if s.driver == DbDriver::Postgres => {
                    if !explicit_ssl && (v.is_empty() || v.eq_ignore_ascii_case("true")) {
                        s.ssl = DbSslMode::VerifyFull;
                    }
                }
                "servertimezone" if s.driver == DbDriver::Mysql => {
                    // sqlx interpolates the zone into its connection SET statement.
                    if s.options.time_zone.is_empty()
                        && v.bytes().all(|b| b.is_ascii_alphanumeric() || b"_/:+-".contains(&b))
                    {
                        s.options.time_zone = if v.eq_ignore_ascii_case("UTC") { "+00:00".into() } else { v };
                    }
                }
                "characterencoding" if s.driver == DbDriver::Mysql => {
                    let charset = match v.to_ascii_lowercase().as_str() {
                        "utf8" | "utf-8" | "utf8mb4" => "utf8mb4",
                        "iso-8859-1" | "latin1" | "windows-1252" => "latin1",
                        "us-ascii" | "ascii" => "ascii",
                        _ => continue,
                    };
                    properties.push(DbProperty { name: "charset".into(), value: charset.into() });
                }
                // JDBC client flags must not become SET SESSION, ALTER SESSION or server
                // startup parameters. Native URLs and explicit Advanced properties keep
                // accepting driver-specific settings.
                _ if jdbc => {
                    let name = match (s.driver, k.to_ascii_lowercase().as_str()) {
                        (_, "connect_timeout" | "statement_cache_capacity") => k,
                        (DbDriver::Mysql, "charset" | "collation") => k,
                        (DbDriver::Mysql, "connectioncollation") => "collation".into(),
                        (DbDriver::Postgres, "applicationname" | "application_name") => "application_name".into(),
                        (DbDriver::Postgres, "currentschema" | "search_path") => "search_path".into(),
                        (DbDriver::Postgres, "connecttimeout") => "connect_timeout".into(),
                        (DbDriver::Postgres, "statement_timeout" | "timezone") => k,
                        (
                            DbDriver::Clickhouse,
                            "use_http_session" | "http_read_timeout" | "max_threads" | "max_execution_time",
                        ) => k,
                        (DbDriver::Snowflake, "query_tag") => k,
                        _ => continue,
                    };
                    properties.push(DbProperty { name, value: v });
                }
                _ => properties.push(DbProperty { name: k, value: v }),
            }
        }
        properties.append(&mut s.properties);
        s.properties = properties;
        if s.driver == DbDriver::Clickhouse {
            let raw_url = self.url.trim().to_ascii_lowercase();
            let url = raw_url.strip_prefix("jdbc:").unwrap_or(&raw_url);
            if url.starts_with("https://") {
                s.ssl = DbSslMode::VerifyFull;
            } else if url.starts_with("http://") {
                s.ssl = DbSslMode::Disable;
            }
        }
        Ok(s)
    }

    /// Applies a parameter of a Snowflake JDBC URL that names a connection setting.
    fn snowflake_url_parameter(&mut self, name: &str, value: &str) -> bool {
        let settings = self.snowflake.get_or_insert_with(DbSnowflake::default);
        match name.to_ascii_lowercase().as_str() {
            "db" | "database" => self.database = value.to_owned(),
            "schema" => self.options.default_schema = value.to_owned(),
            "warehouse" => settings.warehouse = value.to_owned(),
            "role" => settings.role = value.to_owned(),
            "private_key_file" => settings.private_key_file = value.to_owned(),
            "authenticator" => {
                settings.auth = match value.to_ascii_lowercase().as_str() {
                    "snowflake_jwt" => DbSnowflakeAuth::KeyPair,
                    "externalbrowser" => DbSnowflakeAuth::Browser,
                    "oauth" => DbSnowflakeAuth::OAuth,
                    "programmatic_access_token" => DbSnowflakeAuth::Token,
                    "snowflake" => DbSnowflakeAuth::Password,
                    _ => return false,
                }
            }
            _ => return false,
        }
        true
    }

    /// The Snowflake settings (defaults when none were saved).
    pub fn snowflake(&self) -> DbSnowflake {
        self.snowflake.clone().unwrap_or_default()
    }

    /// The password written in the URL of a [`DataSource::url_only`] data source.
    pub fn url_password(&self) -> Option<String> {
        if self.driver == DbDriver::Jdbc || !self.url_only {
            return None;
        }
        parse_url(&self.url).ok()?.password
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SourcesFile {
    #[serde(default, rename = "data-source")]
    sources: Vec<DataSource>,
}

/// The project's data sources.
pub fn load(root: &Path) -> IdeResult<Vec<DataSource>> {
    let mut sources = read(&project_dir::path(root, FILE))?.known;
    for source in &mut sources {
        source.global = false;
    }
    Ok(sources)
}

/// Saves the project's data sources.
pub fn save(root: &Path, sources: &[DataSource]) -> IdeResult<()> {
    write(&project_dir::path(root, FILE), sources)
}

/// The global data sources stored in `dir` (the app data directory).
pub fn load_global(dir: &Path) -> IdeResult<Vec<DataSource>> {
    let mut sources = read(&dir.join(FILE))?.known;
    for s in &mut sources {
        s.global = true;
    }
    Ok(sources)
}

/// Saves the global data sources in `dir`.
pub fn save_global(dir: &Path, sources: &[DataSource]) -> IdeResult<()> {
    write(&dir.join(FILE), sources)
}

pub fn import_global(dir: &Path, imported: Vec<DataSource>) -> IdeResult<u32> {
    let _guard = crate::plugin::EDIT.lock();
    let mut sources = load_global(dir)?;
    let before = sources.len();
    let key = |source: &DataSource| {
        (
            source.name.clone(),
            source.driver,
            source.vendor.clone(),
            source.host.clone(),
            source.port,
            source.database.clone(),
            source.user.clone(),
            source.file.clone(),
            source.url_only.then(|| source.url.clone()),
        )
    };
    let mut known: HashSet<_> = sources.iter().map(key).collect();
    let mut ids: HashSet<_> = sources.iter().map(|source| source.id.clone()).collect();
    ids.extend(skipped_global(dir).into_iter().map(|source| source.id));
    for mut source in imported {
        if source.plugin_owner.is_some()
            || source.plugin_source_id.is_some()
            || source.external_tunnel.is_some()
            || source.ssh.is_some()
            || source.duck_lake.is_some()
        {
            return Err(IdeError::invalid("imported data sources cannot include plugins or tunnels"));
        }
        let jetbrains_id = source.id.strip_prefix("jetbrains-").and_then(|id| uuid::Uuid::parse_str(id).ok());
        source.id = jetbrains_id.map_or_else(|| uuid::Uuid::new_v4().to_string(), |id| format!("jetbrains-{id}"));
        let connection = key(&source);
        if ids.contains(&source.id) || (jetbrains_id.is_none() && known.contains(&connection)) {
            continue;
        }
        known.insert(connection);
        ids.insert(source.id.clone());
        source.global = true;
        source.save_password = false;
        sources.push(source);
    }
    let added = u32::try_from(sources.len() - before).map_err(|_| IdeError::invalid("too many data sources"))?;
    if added > 0 {
        save_global(dir, &sources)?;
    }
    Ok(added)
}

#[derive(Default)]
struct ParsedSources {
    known: Vec<DataSource>,
    skipped: Vec<(usize, toml::Value)>,
}

fn read(path: &Path) -> IdeResult<ParsedSources> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ParsedSources::default()),
        Err(e) => return Err(e.into()),
    };
    let invalid = |e: toml::de::Error| IdeError::invalid(format!("{}: {e}", path.display()));
    let error = match toml::from_str::<SourcesFile>(&text) {
        Ok(file) => return Ok(ParsedSources { known: file.sources, skipped: Vec::new() }),
        Err(e) => e,
    };
    let entries = entries(&text);
    if !entries.iter().any(is_skipped) {
        return Err(invalid(error));
    }
    let mut parsed = ParsedSources::default();
    for (index, entry) in entries.into_iter().enumerate() {
        if is_skipped(&entry) {
            parsed.skipped.push((index, entry));
        } else {
            parsed.known.push(entry.try_into().map_err(invalid)?);
        }
    }
    Ok(parsed)
}

/// A data source left out because this version has no driver for it: a newer one wrote it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DbSkippedSource {
    pub id: String,
    pub name: String,
    pub driver: String,
}

/// Whether this version has a driver called `name` in the data source files.
pub(crate) fn is_known_driver(name: &str) -> bool {
    DbDriver::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(name)).is_ok()
}

fn is_skipped(entry: &toml::Value) -> bool {
    entry.get("driver").and_then(toml::Value::as_str).is_some_and(|driver| !is_known_driver(driver))
}

/// The entries of a data source file as written; none when it is no TOML.
fn entries(text: &str) -> Vec<toml::Value> {
    match toml::from_str::<toml::Table>(text).ok().and_then(|mut file| file.remove("data-source")) {
        Some(toml::Value::Array(entries)) => entries,
        _ => Vec::new(),
    }
}

fn skipped_in(path: &Path) -> Vec<DbSkippedSource> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let field = |e: &toml::Value, name: &str| e.get(name).and_then(toml::Value::as_str).unwrap_or_default().to_owned();
    entries(&text)
        .iter()
        .filter(|e| is_skipped(e))
        .map(|e| DbSkippedSource { id: field(e, "id"), name: field(e, "name"), driver: field(e, "driver") })
        .collect()
}

/// The entries [`load`] left out of the project's data sources.
pub fn skipped(root: &Path) -> Vec<DbSkippedSource> {
    skipped_in(&project_dir::path(root, FILE))
}

/// The entries [`load_global`] left out of the global data sources in `dir`.
pub fn skipped_global(dir: &Path) -> Vec<DbSkippedSource> {
    skipped_in(&dir.join(FILE))
}

fn write(path: &Path, sources: &[DataSource]) -> IdeResult<()> {
    let skipped = read(path)?.skipped;
    let mut ids = HashSet::new();
    for s in sources {
        if s.id.is_empty() || s.name.trim().is_empty() {
            return Err(IdeError::invalid("every data source needs an id and a name"));
        }
        // A connection target resolves an id to the first source with it; duplicates make that
        // ambiguous (and a crafted file must not redirect a console or a tool to another entry).
        if !ids.insert(s.id.as_str()) {
            return Err(IdeError::invalid(format!("duplicate data source id '{}'", s.id)));
        }
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let internal = |e: &dyn std::fmt::Display| IdeError::internal(e.to_string());
    let mut value = toml::Value::try_from(SourcesFile { sources: sources.to_vec() }).map_err(|e| internal(&e))?;
    if let Some(list) = value.get_mut("data-source").and_then(toml::Value::as_array_mut) {
        for table in list.iter_mut().filter_map(toml::Value::as_table_mut) {
            table.remove("global");
        }
        // What this version can't read stays in the file, in its place.
        for (i, entry) in skipped {
            list.insert(i.min(list.len()), entry);
        }
    }
    crate::local_settings::persist_local(path, toml::to_string_pretty(&value).map_err(|e| internal(&e))?.as_bytes())
}

/// A user folder grouping data sources in one project's Database tree.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DbSourceFolder {
    pub id: String,
    pub name: String,
    /// Reserved for nested folders; the first UI version only creates root folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub order: i32,
    pub sources: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SourceFoldersFile {
    #[serde(default = "folders_version")]
    version: u32,
    #[serde(default, rename = "folder")]
    folders: Vec<DbSourceFolder>,
}

fn folders_version() -> u32 {
    1
}

fn read_folders(path: &Path) -> IdeResult<Vec<DbSourceFolder>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let file: SourceFoldersFile =
        toml::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
    if file.version > folders_version() {
        return Err(IdeError::invalid(format!(
            "{}: folder format version {} is newer than this OpenIDEA",
            path.display(),
            file.version
        )));
    }
    Ok(file.folders)
}

fn write_folders(path: &Path, folders: &[DbSourceFolder]) -> IdeResult<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = SourceFoldersFile { version: folders_version(), folders: folders.to_vec() };
    let text = toml::to_string_pretty(&file).map_err(|e| IdeError::internal(e.to_string()))?;
    let tmp = path.with_file_name(format!(".{FOLDERS_FILE}.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, text)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// The project's data source folders and their members.
pub fn load_folders(root: &Path) -> IdeResult<Vec<DbSourceFolder>> {
    read_folders(&project_dir::path(root, FOLDERS_FILE))
}

/// Replaces the project's data source folders after validating ids, parents and memberships.
pub fn save_folders(root: &Path, folders: &[DbSourceFolder]) -> IdeResult<()> {
    validate_folders(folders)?;
    write_folders(&project_dir::path(root, FOLDERS_FILE), folders)
}

/// The global data source folders stored in `dir` (the app data directory).
pub fn load_global_folders(dir: &Path) -> IdeResult<Vec<DbSourceFolder>> {
    read_folders(&dir.join(FOLDERS_FILE))
}

/// Saves the global data source folders in `dir`.
pub fn save_global_folders(dir: &Path, folders: &[DbSourceFolder]) -> IdeResult<()> {
    validate_folders(folders)?;
    write_folders(&dir.join(FOLDERS_FILE), folders)
}

/// The ids of the global data sources in `dir`, including the ones this version can't read.
fn global_source_ids(dir: &Path) -> IdeResult<HashSet<String>> {
    let sources = load_global(dir)?.into_iter().map(|source| source.id);
    Ok(sources.chain(skipped_global(dir).into_iter().map(|source| source.id)).collect())
}

/// Adds the parents of the folders in `ids`, and theirs, so that no folder is saved without its parent.
fn with_parents(folders: &[DbSourceFolder], mut ids: HashSet<String>) -> HashSet<String> {
    let mut next: Vec<String> = ids.iter().cloned().collect();
    while let Some(id) = next.pop() {
        let parent = folders.iter().find(|folder| folder.id == id).and_then(|folder| folder.parent.clone());
        if let Some(parent) = parent
            && ids.insert(parent.clone())
        {
            next.push(parent);
        }
    }
    ids
}

/// The folders of the project at `root` and the app-wide ones in `global`. A folder can be in both
/// files: each names the members of its own data sources. A project's file that puts a global data
/// source in a folder is from an older version, or a colleague's: the folder is added to the app-wide
/// file, and the project's, which may be under version control, stays as it is.
pub fn load_all_folders(root: &Path, global: Option<&Path>) -> IdeResult<Vec<DbSourceFolder>> {
    let project = load_folders(root)?;
    let Some(dir) = global else { return Ok(project) };
    let mut shared = load_global_folders(dir)?;
    let mut folders = shared.clone();
    // The app-wide file decides where a data source is when the two disagree.
    let mut placed: HashSet<String> = shared.iter().flat_map(|folder| folder.sources.iter().cloned()).collect();
    for mut folder in project {
        folder.sources.retain(|id| placed.insert(id.clone()));
        match folders.iter_mut().find(|existing| existing.id == folder.id) {
            Some(existing) => existing.sources.extend(folder.sources),
            None => folders.push(folder),
        }
    }
    match global_source_ids(dir) {
        Ok(ids) => {
            let holding = folders.iter().filter(|folder| folder.sources.iter().any(|id| ids.contains(id)));
            let holding = with_parents(&folders, holding.map(|folder| folder.id.clone()).collect());
            let mut changed = false;
            for folder in folders.iter().filter(|folder| holding.contains(&folder.id)) {
                let sources = folder.sources.iter().filter(|id| ids.contains(*id));
                match shared.iter_mut().find(|existing| existing.id == folder.id) {
                    Some(existing) => {
                        for id in sources {
                            if !existing.sources.contains(id) {
                                existing.sources.push(id.clone());
                                changed = true;
                            }
                        }
                    }
                    None => {
                        shared.push(DbSourceFolder { sources: sources.cloned().collect(), ..folder.clone() });
                        changed = true;
                    }
                }
            }
            if changed && let Err(e) = write_folders(&dir.join(FOLDERS_FILE), &shared) {
                tracing::warn!("saving global data source folders: {}", e.message);
            }
        }
        Err(e) => tracing::warn!("global data sources: {}", e.message),
    }
    Ok(folders)
}

/// Replaces the data source folders: the app-wide file gets the folders that hold a global data source
/// or were there before, with their global members; the project's file gets the others and those that
/// hold data sources of the project, with these.
pub fn save_all_folders(root: &Path, global: Option<&Path>, folders: &[DbSourceFolder]) -> IdeResult<()> {
    validate_folders(folders)?;
    let Some(dir) = global else { return save_folders(root, folders) };
    let existing: HashSet<String> = load_global_folders(dir)?.into_iter().map(|folder| folder.id).collect();
    let ids = global_source_ids(dir)?;
    let part = |chosen: &dyn Fn(&DbSourceFolder) -> bool, member: &dyn Fn(&String) -> bool| -> Vec<DbSourceFolder> {
        let chosen = folders.iter().filter(|folder| chosen(folder)).map(|folder| folder.id.clone()).collect();
        let chosen = with_parents(folders, chosen);
        folders
            .iter()
            .filter(|folder| chosen.contains(&folder.id))
            .map(|folder| DbSourceFolder {
                sources: folder.sources.iter().filter(|id| member(id)).cloned().collect(),
                ..folder.clone()
            })
            .collect()
    };
    let shared =
        part(&|f| existing.contains(&f.id) || f.sources.iter().any(|id| ids.contains(id)), &|id| ids.contains(id));
    let is_shared = |id: &str| shared.iter().any(|folder| folder.id == id);
    let own = part(&|f| !is_shared(&f.id) || f.sources.iter().any(|id| !ids.contains(id)), &|id| !ids.contains(id));
    write_folders(&dir.join(FOLDERS_FILE), &shared)?;
    let path = project_dir::path(root, FOLDERS_FILE);
    // A project that has no folders of its own gets no file for the shared ones.
    if own.is_empty() && !path.exists() { Ok(()) } else { write_folders(&path, &own) }
}

fn validate_folders(folders: &[DbSourceFolder]) -> IdeResult<()> {
    let mut ids = HashSet::new();
    let mut members = HashSet::new();
    for folder in folders {
        if folder.id.trim().is_empty() || folder.name.trim().is_empty() {
            return Err(IdeError::invalid("every data source folder needs an id and a name"));
        }
        if !ids.insert(folder.id.as_str()) {
            return Err(IdeError::invalid(format!("duplicate data source folder id '{}'", folder.id)));
        }
        for source in &folder.sources {
            if source.is_empty() {
                return Err(IdeError::invalid(format!("folder '{}' has an empty data source id", folder.name)));
            }
            if !members.insert(source.as_str()) {
                return Err(IdeError::invalid(format!("data source '{source}' belongs to more than one folder")));
            }
        }
    }
    for folder in folders {
        let mut seen = HashSet::new();
        let mut parent = folder.parent.as_deref();
        while let Some(id) = parent {
            if id == folder.id || !seen.insert(id) {
                return Err(IdeError::invalid(format!("data source folder '{}' has a parent cycle", folder.name)));
            }
            parent =
                folders.iter().find(|candidate| candidate.id == id).and_then(|candidate| candidate.parent.as_deref());
            if parent.is_none() && !folders.iter().any(|candidate| candidate.id == id) {
                return Err(IdeError::invalid(format!(
                    "data source folder '{}' has an unknown parent '{id}'",
                    folder.name
                )));
            }
        }
    }
    Ok(())
}

/// Credential store access. Blocking (may show an OS prompt): call off the async runtime.
/// Keys are data source ids; [`secrets::ssh_key`] names the SSH password / passphrase.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_without_passwords() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(load(tmp.path()).unwrap().is_empty());
        let s = DataSource {
            id: "a1".into(),
            name: "local".into(),
            driver: DbDriver::Postgres,
            port: Some(5433),
            database: "app".into(),
            user: "me".into(),
            save_password: true,
            ..Default::default()
        };
        save(tmp.path(), std::slice::from_ref(&s)).unwrap();
        let text = std::fs::read_to_string(tmp.path().join(".openidea/data-sources.toml")).unwrap();
        assert!(!text.contains("password ="), "{text}");
        assert_eq!(load(tmp.path()).unwrap(), vec![s]);
        assert!(save(tmp.path(), &[DataSource::default()]).is_err());
    }

    #[test]
    fn importing_global_sources_never_replaces_existing_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let db = |id: &str, database: &str| DataSource {
            id: id.into(),
            name: "Team".into(),
            driver: DbDriver::Postgres,
            host: "localhost".into(),
            database: database.into(),
            ..Default::default()
        };
        let existing = DataSource { global: true, ..db("existing", "one") };
        save_global(tmp.path(), std::slice::from_ref(&existing)).unwrap();
        let first = db("jetbrains-00000000-0000-0000-0000-000000000001", "two");
        let second = db("", "three");
        let batch = vec![first.clone(), second.clone(), first.clone(), second, db("", "one")];
        assert_eq!(import_global(tmp.path(), batch.clone()).unwrap(), 2);
        assert_eq!(import_global(tmp.path(), batch).unwrap(), 0);
        assert_eq!(import_global(tmp.path(), vec![db(&first.id, "renamed")]).unwrap(), 0);
        let stored = load_global(tmp.path()).unwrap();
        assert_eq!(stored[0], existing);
        assert_eq!(stored[1], DataSource { global: true, ..first });
        assert_eq!(stored[2].database, "three");
        assert!(stored[2].global);
    }

    #[test]
    fn source_folders_round_trip_and_reject_invalid_memberships() {
        let tmp = tempfile::tempdir().unwrap();
        let folders = vec![
            DbSourceFolder {
                id: "prod".into(),
                name: "Production".into(),
                parent: None,
                order: 0,
                sources: vec!["pg".into(), "mysql".into()],
            },
            DbSourceFolder { id: "empty".into(), name: "Empty".into(), parent: None, order: 1, sources: vec![] },
        ];
        save_folders(tmp.path(), &folders).unwrap();
        assert_eq!(load_folders(tmp.path()).unwrap(), folders);

        let duplicate = vec![
            DbSourceFolder { sources: vec!["pg".into()], ..folders[0].clone() },
            DbSourceFolder { id: "other".into(), sources: vec!["pg".into()], ..folders[1].clone() },
        ];
        assert!(save_folders(tmp.path(), &duplicate).is_err());

        let cycle = vec![
            DbSourceFolder { parent: Some("b".into()), ..folders[0].clone() },
            DbSourceFolder { id: "b".into(), parent: Some("prod".into()), ..folders[1].clone() },
        ];
        assert!(save_folders(tmp.path(), &cycle).is_err());

        let missing = vec![DbSourceFolder { parent: Some("missing".into()), ..folders[0].clone() }];
        assert!(save_folders(tmp.path(), &missing).is_err());
    }

    #[test]
    fn folders_of_global_sources_are_shared_and_the_project_file_keeps_its_own() {
        let tmp = tempfile::tempdir().unwrap();
        let (project, other, app) = (tmp.path().join("project"), tmp.path().join("other"), tmp.path().join("app"));
        for dir in [&project, &other, &app] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let shared = DataSource {
            id: "shared".into(),
            name: "Shared".into(),
            driver: DbDriver::Postgres,
            global: true,
            ..Default::default()
        };
        save_global(&app, &[shared]).unwrap();
        let folder = |id: &str, parent: Option<&str>, sources: &[&str]| DbSourceFolder {
            id: id.into(),
            name: id.to_uppercase(),
            parent: parent.map(Into::into),
            order: 0,
            sources: sources.iter().map(|id| (*id).into()).collect(),
        };
        let saved = [
            folder("local", None, &["one"]),
            folder("company", None, &[]),
            folder("team", Some("company"), &["shared", "two"]),
        ];
        save_folders(&project, &saved).unwrap();
        let file = project_dir::path(&project, FOLDERS_FILE);
        let text = std::fs::read_to_string(&file).unwrap();

        // Written by an older version: the folder is shared from now on, and loading leaves the project's file alone.
        assert_eq!(load_all_folders(&project, Some(&app)).unwrap(), saved);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        let everywhere = [folder("team", Some("company"), &["shared"]), folder("company", None, &[])];
        let mut elsewhere = load_all_folders(&other, Some(&app)).unwrap();
        elsewhere.sort_by(|a, b| b.id.cmp(&a.id));
        assert_eq!(elsewhere, everywhere, "without the first project's sources, and with the parent");

        // What another project changes keeps the first project's members, and leaves no file for a project without its own.
        elsewhere[0].name = "Renamed".into();
        save_all_folders(&other, Some(&app), &elsewhere).unwrap();
        assert!(!project_dir::path(&other, FOLDERS_FILE).exists());
        let merged = load_all_folders(&project, Some(&app)).unwrap();
        let team = merged.iter().find(|f| f.id == "team").unwrap();
        assert_eq!(
            (team.name.as_str(), team.sources.as_slice()),
            ("Renamed", &["shared".to_owned(), "two".into()][..])
        );

        // Saving splits the members; an emptied shared folder stays shared.
        let mut next = merged;
        next.iter_mut().find(|f| f.id == "team").unwrap().sources = vec!["two".into()];
        save_all_folders(&project, Some(&app), &next).unwrap();
        let team = |folders: Vec<DbSourceFolder>| folders.into_iter().find(|f| f.id == "team").map(|f| f.sources);
        assert_eq!(team(load_global_folders(&app).unwrap()), Some(vec![]));
        assert_eq!(team(load_folders(&project).unwrap()), Some(vec!["two".into()]));
        assert_eq!(load_folders(&project).unwrap().len(), 3, "with the parent");
    }

    #[test]
    fn reads_configs_written_before_the_new_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".openidea");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(FILE),
            "[[data-source]]\nid = \"a\"\nname = \"old\"\ndriver = \"postgres\"\nhost = \"db\"\nssl = \"require\"\n",
        )
        .unwrap();
        let s = load(tmp.path()).unwrap().remove(0);
        assert_eq!(s.ssl, DbSslMode::Require);
        assert!(s.introspection.all_databases && s.introspection.all_schemas);
        assert_eq!((s.color, s.url_only, s.options.transaction), (None, false, DbTxMode::Auto));
    }

    #[test]
    fn a_source_of_a_newer_version_is_skipped_and_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".openidea");
        std::fs::create_dir_all(&dir).unwrap();
        let newer = "[[data-source]]\nid = \"n\"\nname = \"New\"\ndriver = \"futuredb\"\nmode = \"x\"\n\n\
                     [data-source.futuredb]\nshards = [1, 2]\n";
        let known = |id: &str| format!("[[data-source]]\nid = \"{id}\"\nname = \"{id}\"\ndriver = \"postgres\"\n\n");
        std::fs::write(dir.join(FILE), format!("{}{newer}\n{}", known("a"), known("b"))).unwrap();

        let mut sources = load(tmp.path()).unwrap();
        assert_eq!(sources.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        let skipped_entry = DbSkippedSource { id: "n".into(), name: "New".into(), driver: "futuredb".into() };
        assert_eq!(skipped(tmp.path()), std::slice::from_ref(&skipped_entry));

        sources[1].name = "renamed".into();
        save(tmp.path(), &sources).unwrap();
        let text = std::fs::read_to_string(dir.join(FILE)).unwrap();
        let original: toml::Table = toml::from_str(newer).unwrap();
        assert_eq!(entries(&text)[1], original["data-source"][0]);
        assert_eq!(load(tmp.path()).unwrap()[1].name, "renamed");
        // Removing every source it can read leaves the one it can't.
        save(tmp.path(), &[]).unwrap();
        assert_eq!((load(tmp.path()).unwrap().len(), skipped(tmp.path())), (0, vec![skipped_entry]));
    }

    #[test]
    fn a_broken_entry_still_fails_next_to_a_skipped_one() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".openidea");
        std::fs::create_dir_all(&dir).unwrap();
        let text = "[[data-source]]\nid = \"n\"\nname = \"n\"\ndriver = \"futuredb\"\n\
                    [[data-source]]\nid = \"a\"\nname = \"a\"\nport = \"x\"\n";
        std::fs::write(dir.join(FILE), text).unwrap();
        assert!(load(tmp.path()).unwrap_err().message.contains(FILE));
        assert!(save(tmp.path(), &[]).unwrap_err().message.contains(FILE));
        assert_eq!(std::fs::read_to_string(dir.join(FILE)).unwrap(), text);
    }

    #[test]
    fn a_jdk_home_is_optional_and_a_new_one_reconnects() {
        let tmp = tempfile::tempdir().unwrap();
        let old = DataSource { id: "a".into(), name: "a".into(), driver: DbDriver::Jdbc, ..Default::default() };
        save(tmp.path(), std::slice::from_ref(&old)).unwrap();
        // Unset is not written, so the file is what the previous version wrote.
        let text = std::fs::read_to_string(project_dir::path(tmp.path(), FILE)).unwrap();
        assert!(!text.contains("jdkHome"), "{text}");
        assert_eq!(load(tmp.path()).unwrap(), vec![old.clone()]);

        let chosen = DataSource { jdk_home: "/opt/jdk-21".into(), ..old.clone() };
        assert!(!old.same_connection(&chosen));
        save(tmp.path(), std::slice::from_ref(&chosen)).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), vec![chosen]);
    }

    #[test]
    fn virtual_foreign_keys_are_optional_and_keep_the_connection() {
        let tmp = tempfile::tempdir().unwrap();
        let old = DataSource { id: "a".into(), name: "a".into(), driver: DbDriver::Postgres, ..Default::default() };
        save(tmp.path(), std::slice::from_ref(&old)).unwrap();
        let file = project_dir::path(tmp.path(), FILE);
        assert!(!std::fs::read_to_string(&file).unwrap().contains("virtualForeignKeys"));

        let key = DbVirtualForeignKey {
            schema: "shop".into(),
            table: "audit".into(),
            columns: vec!["actor".into()],
            ref_schema: "shop".into(),
            ref_table: "users".into(),
            ref_columns: vec!["id".into()],
            ..Default::default()
        };
        let elsewhere = DbVirtualForeignKey { database: "archive".into(), ..key.clone() };
        let declared = DataSource { virtual_foreign_keys: vec![key, elsewhere], ..old.clone() };
        save(tmp.path(), std::slice::from_ref(&declared)).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), vec![declared.clone()]);
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text.matches("[[data-source.virtualForeignKeys]]").count(), 2, "{text}");
        assert_eq!(text.matches("database = \"archive\"").count(), 1, "{text}");

        assert!(old.same_connection(&declared) && declared.same_connection(&old));
        assert!(!old.same_connection(&DataSource { read_only: true, ..declared }));
    }

    #[test]
    fn round_trips_the_new_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let s = DataSource {
            id: "b".into(),
            name: "prod".into(),
            driver: DbDriver::Mysql,
            vendor: "tidb".into(),
            color: Some(DbColor::Red),
            comment: "careful".into(),
            ssl: DbSslMode::VerifyFull,
            ssl_ca_file: "~/ca.pem".into(),
            options: DbOptions { time_zone: "UTC".into(), keep_alive_secs: Some(60), ..Default::default() },
            introspection: DbIntrospection { all_schemas: false, schemas: vec!["app*".into()], ..Default::default() },
            properties: vec![DbProperty { name: "sql_mode".into(), value: "ANSI".into() }],
            ..Default::default()
        };
        save(tmp.path(), std::slice::from_ref(&s)).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), vec![s]);
    }

    #[test]
    fn saving_refuses_duplicate_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let source = DataSource { id: "a".into(), name: "one".into(), ..Default::default() };
        let duplicate = vec![source.clone(), DataSource { name: "two".into(), ..source }];
        let error = save(tmp.path(), &duplicate).unwrap_err();
        assert!(error.message.contains("duplicate data source id 'a'"), "{}", error.message);
    }

    #[test]
    fn visibility_change_preserves_patterns_unavailable_names_and_other_scopes() {
        let mut introspection = DbIntrospection {
            schemas: vec!["app_*".into(), "unavailable_?".into()],
            databases: vec!["reporting".into(), "offline".into()],
            schemas_by_database: BTreeMap::from([
                ("reporting".into(), DbSchemaSelection { all: false, names: vec!["private".into()] }),
                ("sandbox".into(), DbSchemaSelection { all: false, names: vec!["experiments".into()] }),
            ]),
            show_system: true,
            ..Default::default()
        };
        DbVisibilityChange::Schemas { selection: DbSchemaSelection { all: false, names: vec!["demo".into()] } }
            .apply(&mut introspection, &["app_sales".into(), "demo".into()]);
        assert_eq!(introspection.schemas, ["app_*", "unavailable_?"]);
        DbVisibilityChange::Databases { selection: DbSchemaSelection { all: false, names: vec!["sandbox".into()] } }
            .apply(&mut introspection, &["reporting".into(), "sandbox".into()]);
        assert_eq!(introspection.databases, ["offline", "sandbox"]);
        DbVisibilityChange::DatabaseSchemas {
            database: "reporting".into(),
            selection: Some(DbSchemaSelection {
                all: false,
                names: vec!["finance".into(), "finance".into(), "private".into()],
            }),
        }
        .apply(&mut introspection, &["public".into(), "finance".into()]);
        assert_eq!(introspection.schemas_by_database["reporting"].names, ["private", "finance"]);
        assert_eq!(introspection.schemas_by_database["sandbox"].names, ["experiments"]);
        assert!(introspection.show_system);
    }

    #[test]
    fn schema_override_can_omit_default_fields() {
        let introspection: DbIntrospection = toml::from_str(
            r#"
            [schemasByDatabase.reporting]
            all = true

            [schemasByDatabase.sandbox]
            names = ["finance"]
            "#,
        )
        .unwrap();
        assert_eq!(
            introspection.schemas_by_database,
            BTreeMap::from([
                ("reporting".into(), DbSchemaSelection { all: true, names: vec![] }),
                ("sandbox".into(), DbSchemaSelection { all: false, names: vec!["finance".into()] }),
            ])
        );
    }

    #[test]
    fn round_trips_database_schema_overrides() {
        let tmp = tempfile::tempdir().unwrap();
        let source = DataSource {
            id: "postgres".into(),
            name: "PostgreSQL Demo".into(),
            driver: DbDriver::Postgres,
            introspection: DbIntrospection {
                all_schemas: false,
                schemas: vec!["app_*".into()],
                schemas_by_database: BTreeMap::from([
                    ("analytics".into(), DbSchemaSelection { all: true, names: vec![] }),
                    ("reporting.eu".into(), DbSchemaSelection { all: false, names: vec!["public".into()] }),
                    ("sandbox".into(), DbSchemaSelection { all: false, names: vec![] }),
                ]),
                ..Default::default()
            },
            ..Default::default()
        };
        save(tmp.path(), std::slice::from_ref(&source)).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), vec![source]);
    }

    #[test]
    fn sqlserver_defaults() {
        assert_eq!(DbDriver::SqlServer.default_port(), Some(1433));
        assert_eq!(scheme_driver("sqlserver"), Some(DbDriver::SqlServer));
        assert_eq!(scheme_driver("mssql"), Some(DbDriver::SqlServer));
        assert_eq!(scheme_driver("mssqlserver"), Some(DbDriver::SqlServer));
    }

    #[test]
    fn parses_urls() {
        let u = parse_url("jdbc:postgresql://ann:s%40cret@db.local:5433/shop?sslmode=require&search_path=app").unwrap();
        assert_eq!(u.driver, Some(DbDriver::Postgres));
        assert_eq!((u.host.as_str(), u.port, u.database.as_str()), ("db.local", Some(5433), "shop"));
        assert_eq!((u.user.as_str(), u.password.as_deref()), ("ann", Some("s@cret")));
        assert_eq!(u.params, vec![("sslmode".into(), "require".into()), ("search_path".into(), "app".into())]);
        let u = parse_url("mysql://[::1]/app?user=root").unwrap();
        assert_eq!((u.host.as_str(), u.port, u.user.as_str()), ("::1", None, "root"));
        assert_eq!(parse_url("jdbc:redshift://r:5439/dev").unwrap().driver, Some(DbDriver::Postgres));
        assert_eq!(parse_url("tidb://h:4000").unwrap().driver, Some(DbDriver::Mysql));
        assert_eq!(parse_url("starrocks://h:9030").unwrap().driver, Some(DbDriver::Mysql));
        assert_eq!(parse_url("sqlite:/tmp/a.db").unwrap().file.as_deref(), Some("/tmp/a.db"));
        let u = parse_url("oracle://scott:tiger@db.local:1521/ORCLPDB1").unwrap();
        assert_eq!(u.driver, Some(DbDriver::Oracle));
        assert_eq!((u.host.as_str(), u.port, u.database.as_str()), ("db.local", Some(1521), "ORCLPDB1"));
        assert_eq!((u.user.as_str(), u.password.as_deref()), ("scott", Some("tiger")));
        assert_eq!(parse_url("oracledb://hr@db.local/hrdb").unwrap().driver, Some(DbDriver::Oracle));
        assert!(parse_url("postgres://h:99999/db").is_err());
    }

    #[test]
    fn mysql_jdbc_options_are_not_session_variables() {
        let source = DataSource {
            driver: DbDriver::Mysql,
            url_only: true,
            url: "jdbc:mysql://localhost/shop?characterEncoding=utf8&useUnicode=true&useSSL=false\
                  &serverTimezone=UTC&allowPublicKeyRetrieval=true&zeroDateTimeBehavior=CONVERT_TO_NULL\
                  &autoReconnect=true&rewriteBatchedStatements=true&otherDriverFlag=x"
                .into(),
            properties: vec![DbProperty { name: "sql_mode".into(), value: "ANSI".into() }],
            ..Default::default()
        };
        let r = source.resolved().unwrap();
        assert_eq!(r.ssl, DbSslMode::Disable);
        assert_eq!(r.options.time_zone, "+00:00");
        assert_eq!(
            r.properties,
            [DbProperty { name: "charset".into(), value: "utf8mb4".into() }, source.properties[0].clone(),]
        );

        let r = DataSource {
            url: "jdbc:mysql://h/db?sslMode=VERIFY_IDENTITY&useSSL=false&characterEncoding=UTF-8\
                  &connectionCollation=utf8mb4_bin&serverTimezone=Asia%2FShanghai"
                .into(),
            ..source
        }
        .resolved()
        .unwrap();
        assert_eq!(r.ssl, DbSslMode::VerifyFull);
        assert_eq!(r.options.time_zone, "Asia/Shanghai");
        assert_eq!(r.properties[0].value, "utf8mb4");
        assert_eq!(r.properties[1], DbProperty { name: "collation".into(), value: "utf8mb4_bin".into() });
    }

    #[test]
    fn postgres_jdbc_options_do_not_become_server_parameters() {
        let source = DataSource {
            driver: DbDriver::Postgres,
            url_only: true,
            url: "jdbc:postgresql://h/db?ApplicationName=ide&currentSchema=shop&sslmode=require\
                  &prepareThreshold=0&reWriteBatchedInserts=true&socketTimeout=20"
                .into(),
            ..Default::default()
        };
        let r = source.resolved().unwrap();
        assert_eq!(r.ssl, DbSslMode::Require);
        assert_eq!(
            r.properties,
            [
                DbProperty { name: "application_name".into(), value: "ide".into() },
                DbProperty { name: "search_path".into(), value: "shop".into() },
            ]
        );
    }

    #[test]
    fn jdbc_options_are_only_forwarded_to_a_jdbc_driver() {
        for (driver, url) in [
            (DbDriver::Oracle, "jdbc:oracle:thin:@//host:1521/db?oracle.jdbc.ReadTimeout=5000"),
            (DbDriver::Clickhouse, "jdbc:clickhouse://host/db?socket_timeout=5000"),
            (DbDriver::Snowflake, "jdbc:snowflake://host/db?CLIENT_SESSION_KEEP_ALIVE=true"),
            (DbDriver::SqlServer, "jdbc:sqlserver://host/db?loginTimeout=30"),
        ] {
            let s = DataSource { driver, url_only: true, url: url.into(), ..Default::default() };
            assert!(s.resolved().unwrap().properties.is_empty());
            let jdbc = DataSource { driver: DbDriver::Jdbc, ..s };
            assert_eq!(jdbc.resolved().unwrap(), jdbc);
        }
    }

    #[test]
    fn url_only_sources_connect_with_the_url() {
        let s = DataSource {
            driver: DbDriver::Postgres,
            user: "fallback".into(),
            url_only: true,
            url: "postgres://ann:pw@h:6543/app?sslmode=verify-full&sslrootcert=/ca.pem&statement_timeout=5000".into(),
            properties: vec![DbProperty { name: "work_mem".into(), value: "64MB".into() }],
            ..Default::default()
        };
        let r = s.resolved().unwrap();
        assert_eq!((r.host.as_str(), r.port, r.database.as_str(), r.user.as_str()), ("h", Some(6543), "app", "ann"));
        assert_eq!((r.ssl, r.ssl_ca_file.as_str()), (DbSslMode::VerifyFull, "/ca.pem"));
        let names: Vec<_> = r.properties.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["statement_timeout", "work_mem"]);
        assert_eq!(s.url_password().as_deref(), Some("pw"));
        assert!(DataSource { url: "mysql://h/db".into(), ..s.clone() }.resolved().is_err());
        assert_eq!(DataSource { url_only: false, ..s }.resolved().unwrap().host, "localhost");
    }

    #[test]
    fn mongodb_urls_stay_whole_for_the_driver() {
        let url = "mongodb://ann:p%40ss@a:27018,b:27019/shop?replicaSet=rs0&tls=true";
        let source = DataSource { driver: DbDriver::Mongodb, url_only: true, url: url.into(), ..Default::default() };
        let resolved = source.resolved().unwrap();
        // The first host is what the tree shows and a tunnel would reach.
        assert_eq!((resolved.host.as_str(), resolved.port), ("a", Some(27018)));
        assert_eq!((resolved.database.as_str(), resolved.user.as_str()), ("shop", "ann"));
        assert_eq!((resolved.url.as_str(), resolved.properties.len()), (url, 0));
        assert_eq!(source.url_password().as_deref(), Some("p@ss"));
        assert_eq!(scheme_driver("mongodb+srv"), Some(DbDriver::Mongodb));
    }

    #[test]
    fn clickhouse_urls_resolve_http_https_and_credentials() {
        assert_eq!(DbDriver::Clickhouse.default_port(), Some(8123));
        let source = DataSource {
            driver: DbDriver::Clickhouse,
            url_only: true,
            url: "https://reader:s%40cret@db.example:8443/analytics?max_execution_time=30".into(),
            ..Default::default()
        };
        let resolved = source.resolved().unwrap();
        assert_eq!(resolved.host, "db.example");
        assert_eq!(resolved.port, Some(8443));
        assert_eq!(resolved.database, "analytics");
        assert_eq!(resolved.user, "reader");
        assert_eq!(resolved.ssl, DbSslMode::VerifyFull);
        assert_eq!(source.url_password().as_deref(), Some("s@cret"));
        assert_eq!(resolved.properties[0].name, "max_execution_time");
        let http = DataSource { url: "http://localhost/default".into(), ..source.clone() }.resolved().unwrap();
        assert_eq!(http.ssl, DbSslMode::Disable);
        let jdbc = DataSource { url: "jdbc:clickhouse://localhost/analytics".into(), ..source.clone() };
        assert_eq!(jdbc.resolved().unwrap().database, "analytics");
        let secure = DataSource { url: "https://db.example/default?sslmode=disable".into(), ..source };
        assert_eq!(secure.resolved().unwrap().ssl, DbSslMode::VerifyFull);
        let error = parse_url("clickhouse://reader:secret@db.example:invalid/default").unwrap_err();
        assert!(!error.message.contains("secret"));
    }

    #[test]
    fn snowflake_settings_round_trip_and_stay_out_of_other_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let snowflake = DataSource {
            id: "sf".into(),
            name: "warehouse".into(),
            driver: DbDriver::Snowflake,
            host: "myorg-myaccount".into(),
            user: "jane".into(),
            database: "ANALYTICS".into(),
            save_password: true,
            snowflake: Some(DbSnowflake {
                warehouse: "COMPUTE_WH".into(),
                role: "ANALYST".into(),
                auth: DbSnowflakeAuth::KeyPair,
                private_key_file: "~/.ssh/rsa_key.p8".into(),
            }),
            ..Default::default()
        };
        let other = DataSource { id: "pg".into(), name: "pg".into(), driver: DbDriver::Postgres, ..Default::default() };
        save(tmp.path(), &[snowflake.clone(), other.clone()]).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), vec![snowflake, other]);
        let text = std::fs::read_to_string(project_dir::path(tmp.path(), FILE)).unwrap();
        assert_eq!(text.matches("snowflake]").count(), 1, "{text}");
        assert!(text.contains("driver = \"snowflake\""), "{text}");
        assert!(text.contains("auth = \"keyPair\""), "{text}");
        assert!(text.contains("privateKeyFile = \"~/.ssh/rsa_key.p8\""), "{text}");
        assert_eq!(DbDriver::Snowflake.default_port(), Some(443));
        assert_eq!(DataSource::default().snowflake(), DbSnowflake::default());
    }

    #[test]
    fn sql_server_windows_credentials_round_trip_and_older_sources_use_user_and_password() {
        let tmp = tempfile::tempdir().unwrap();
        let windows = DataSource {
            id: "mssql".into(),
            name: "mssql".into(),
            driver: DbDriver::SqlServer,
            auth: DbAuth::Windows,
            ..Default::default()
        };
        let older = DataSource { id: "pg".into(), name: "pg".into(), driver: DbDriver::Postgres, ..Default::default() };
        save(tmp.path(), &[windows.clone(), older.clone()]).unwrap();
        let text = std::fs::read_to_string(project_dir::path(tmp.path(), FILE)).unwrap();
        assert_eq!(text.matches("auth = \"windows\"").count(), 1, "{text}");
        assert!(!text.contains("userPassword"), "the default is not written: {text}");
        let loaded = load(tmp.path()).unwrap();
        assert_eq!(loaded, vec![windows, older]);
        assert_eq!(loaded[1].auth, DbAuth::UserPassword);
    }

    #[test]
    fn snowflake_jdbc_urls_name_the_session_settings() {
        let s = DataSource {
            driver: DbDriver::Snowflake,
            url_only: true,
            url: "jdbc:snowflake://myorg-myaccount.snowflakecomputing.com:443/?warehouse=COMPUTE_WH&db=ANALYTICS\
                  &schema=PUBLIC&role=ANALYST&user=jane&authenticator=snowflake_jwt\
                  &private_key_file=%7E%2Fkeys%2Frsa_key.p8&QUERY_TAG=ide"
                .into(),
            ..Default::default()
        };
        let r = s.resolved().unwrap();
        assert_eq!(r.host, "myorg-myaccount.snowflakecomputing.com");
        assert_eq!(r.port, Some(443));
        assert_eq!(r.user, "jane");
        assert_eq!(r.database, "ANALYTICS");
        assert_eq!(r.options.default_schema, "PUBLIC");
        assert_eq!(
            r.snowflake(),
            DbSnowflake {
                warehouse: "COMPUTE_WH".into(),
                role: "ANALYST".into(),
                auth: DbSnowflakeAuth::KeyPair,
                private_key_file: "~/keys/rsa_key.p8".into(),
            }
        );
        assert_eq!(r.properties, vec![DbProperty { name: "QUERY_TAG".into(), value: "ide".into() }]);
        let browser = DataSource {
            url: "snowflake://xy12345.eu-central-1.snowflakecomputing.com/DB?authenticator=externalbrowser".into(),
            ..s
        };
        let r = browser.resolved().unwrap();
        assert_eq!(r.database, "DB");
        assert_eq!(r.snowflake().auth, DbSnowflakeAuth::Browser);
        assert_eq!(scheme_driver("snowflake"), Some(DbDriver::Snowflake));
    }

    #[test]
    fn mysql_completion_intersects_active_database_and_schema_rules() {
        let mut rules =
            DbIntrospection { all_databases: false, databases: vec!["claim-*".into()], ..Default::default() };
        assert!(rules.shows_mysql_schema("claim-core"));
        assert!(!rules.shows_mysql_schema("other"));
        rules.all_schemas = false;
        assert!(!rules.shows_mysql_schema("claim-core"));
        rules.schemas = vec!["claim-?pi".into(), "other".into()];
        assert!(rules.shows_mysql_schema("claim-api"));
        assert!(!rules.shows_mysql_schema("claim-core"));
        assert!(!rules.shows_mysql_schema("other"));
        rules.all_databases = true;
        assert!(rules.shows_mysql_schema("other"));
        assert!(!rules.shows_mysql_schema("claim-core"));
    }

    #[test]
    fn introspection_shows_only_the_picked_schemas() {
        let mut i = DbIntrospection::default();
        assert!(i.shows_schema("SYS"), "the default reads every schema");

        i.all_schemas = false;
        assert!(!i.shows_schema("SYS"), "nothing picked: the tree lists nothing either");

        i.schemas = vec!["XMCB".into(), " APP_* ".into()];
        assert!(i.shows_schema("XMCB"));
        assert!(i.shows_schema("APP_INFO"));
        assert!(!i.shows_schema("APP"), "`*` needs the text that follows it");
        assert!(!i.shows_schema("SYS"));
        assert!(!i.shows_schema("xmcb"), "patterns match the names the server returned");

        i.schemas = vec!["?".into()];
        assert!(i.shows_schema("A"));
        assert!(!i.shows_schema("AB"));
    }
}

//! Live connections (one small pool per data source) and statement execution.
//!
//! Statements run through `raw_sql` (PostgreSQL's simple query protocol,
//! MySQL's text protocol), so every value arrives as text and is shown as is,
//! whatever its type.

use crate::DbTransactionOutcome;
use crate::source::{DataSource, DbAuth, DbDriver, DbSslMode};
use bb8::ManageConnection;
use bb8::Pool as Bb8Pool;
use futures::StreamExt;
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use serde::{Deserialize, Serialize};
use specta::Type;
use sqlx::{
    Column, ColumnIndex, ConnectOptions, Connection, Decode, Executor, Row, SqlSafeStr, Sqlite, TypeInfo, ValueRef,
    mysql::{MySqlConnectOptions, MySqlConnection, MySqlSslMode},
    pool::PoolConnection,
    postgres::{PgConnectOptions, PgConnection, PgSslMode},
    sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions},
};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbResultColumn")]
pub struct ResultColumn {
    pub name: String,
    pub type_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbQueryResult")]
pub struct QueryResult {
    pub statement: String,
    pub columns: Vec<ResultColumn>,
    /// Cell text; `None` is SQL NULL. Binary values are `0x…` hex.
    pub rows: Vec<Vec<Option<String>>>,
    /// Rows changed by a DML statement (`None` for queries).
    pub affected: Option<f64>,
    /// More rows exist beyond the limit.
    pub has_more: bool,
    pub elapsed_ms: f64,
    /// Until the server's first answer; the rest of `elapsed_ms` is fetching.
    pub execution_ms: f64,
    /// Cells of `rows` cut short by [`QueryResult::cap_cells`], in row order.
    pub truncated: Vec<TruncatedCell>,
}

/// A cell of a [`QueryResult`] whose text was cut to a prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbTruncatedCell")]
pub struct TruncatedCell {
    pub row: u32,
    pub column: u32,
    /// Length of the whole value in UTF-16 code units (what a JavaScript string counts).
    pub length: u32,
    /// FNV-1a (32 bits) of the whole value's UTF-16 code units, each taken as one 16-bit step,
    /// so a client that reads the value again can tell whether it is the one that was cut.
    pub hash: u32,
}

/// FNV-1a over UTF-16 code units, one step per unit (the same on the client: see `cutCells.ts`).
fn fnv1a_utf16(text: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    let mut pair = [0u16; 2];
    for ch in text.chars() {
        for unit in ch.encode_utf16(&mut pair) {
            hash = (hash ^ u32::from(*unit)).wrapping_mul(0x0100_0193);
        }
    }
    hash
}

impl QueryResult {
    /// Cuts every cell longer than `limit` UTF-16 code units to its first `limit` (never inside a
    /// surrogate pair) and lists it in `truncated`, so a page's size no longer depends on how
    /// wide its values are. The full value is read again, one row at a time, when it is needed.
    pub fn cap_cells(&mut self, limit: usize) {
        for (r, row) in self.rows.iter_mut().enumerate() {
            for (c, cell) in row.iter_mut().enumerate() {
                let Some(text) = cell else { continue };
                // A UTF-16 length never exceeds the UTF-8 one.
                if text.len() <= limit {
                    continue;
                }
                let mut units = 0;
                let mut cut = text.len();
                for (at, ch) in text.char_indices() {
                    if units + ch.len_utf16() > limit && cut == text.len() {
                        cut = at;
                    }
                    units += ch.len_utf16();
                }
                if units <= limit {
                    continue;
                }
                let hash = fnv1a_utf16(text);
                text.truncate(cut);
                self.truncated.push(TruncatedCell { row: r as u32, column: c as u32, length: units as u32, hash });
            }
        }
    }
}

/// Session context belongs to the physical connection, including across pool checkouts.
#[derive(Debug, Clone)]
pub struct Context {
    default: Option<String>,
    current: Option<String>,
    known: bool,
}

impl Context {
    pub(crate) fn new(default: Option<String>) -> Self {
        Self { current: default.clone(), default, known: true }
    }

    pub(crate) fn set_current(&mut self, current: Option<String>) {
        self.current = current;
    }

    fn wanted(&self, driver: DbDriver, schema: Option<&str>) -> Option<String> {
        schema
            .filter(|s| !s.is_empty())
            .and_then(|s| crate::sql::use_schema(driver, s))
            .or_else(|| self.default.clone())
    }
}

macro_rules! sqlx_pool {
    ($manager:ident, $handle:ident, $options:ty, $connection:ty, $initialize:ident, $unfinished:expr) => {
        pub struct $manager {
            options: $options,
            init: Arc<Vec<String>>,
            timeout: Duration,
        }

        pub struct $handle {
            conn: Option<$connection>,
            context: Context,
            options: $options,
            init: Arc<Vec<String>>,
            timeout: Duration,
            in_transaction: bool,
        }

        impl std::ops::Deref for $handle {
            type Target = $connection;
            fn deref(&self) -> &Self::Target {
                self.conn.as_ref().expect("live connection")
            }
        }

        impl std::ops::DerefMut for $handle {
            fn deref_mut(&mut self) -> &mut Self::Target {
                self.conn.as_mut().expect("live connection")
            }
        }

        impl $manager {
            async fn initialize(&self, mut conn: $connection) -> Result<$handle, sqlx::Error> {
                let context = Context::new($initialize(&self.options, &mut conn, &self.init).await?);
                Ok($handle {
                    conn: Some(conn),
                    context,
                    options: self.options.clone(),
                    init: self.init.clone(),
                    timeout: self.timeout,
                    in_transaction: false,
                })
            }
        }

        impl ManageConnection for $manager {
            type Connection = $handle;
            type Error = sqlx::Error;

            async fn connect(&self) -> Result<Self::Connection, Self::Error> {
                tokio::time::timeout(self.timeout, async { self.initialize(self.options.connect().await?).await })
                    .await
                    .map_err(|_| sqlx::Error::PoolTimedOut)?
            }

            async fn is_valid(&self, conn: &mut Self::Connection) -> Result<(), Self::Error> {
                conn.ping().await
            }

            fn has_broken(&self, conn: &mut Self::Connection) -> bool {
                conn.conn.is_none() || ($unfinished)(conn)
            }
        }
    };
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PgReadOnly {
    Off,
    Session,
    Transaction,
}

#[derive(Clone)]
struct PostgresOptions {
    connection: PgConnectOptions,
    pgpass: Option<Arc<crate::pgpass::PgLogin>>,
    read_only: PgReadOnly,
    local_settings: Arc<[String]>,
}

const PG_READ_ONLY_HINT: &str = "Read-only requires the pooler to track default_transaction_read_only for each client. \
    For PgBouncer, check track_extra_parameters.";

impl PostgresOptions {
    async fn login(&self) -> Result<PgConnection, sqlx::Error> {
        let Some(login) = &self.pgpass else {
            return self.connection.connect().await;
        };
        let password = login.password().await.map_err(|e| sqlx::Error::Configuration(e.message.into()))?;
        login.check().await.map_err(|e| sqlx::Error::Configuration(e.message.into()))?;
        // Never keep a resolved password in pool options or return server-supplied login errors.
        self.connection
            .clone()
            .password(&password)
            .connect()
            .await
            .map_err(|_| sqlx::Error::Configuration("PostgreSQL password file login failed".into()))
    }

    async fn connect(&self) -> Result<PgConnection, sqlx::Error> {
        let mut conn = self.login().await?;
        // A pooler can silently discard startup options. Check before giving the startup script a connection.
        self.verify_read_only(&mut conn).await?;
        Ok(conn)
    }

    async fn verify_read_only(&self, conn: &mut PgConnection) -> Result<(), sqlx::Error> {
        if self.read_only == PgReadOnly::Session && !pg_setting_on(conn, "SHOW default_transaction_read_only").await? {
            return Err(sqlx::Error::Configuration(
                format!(
                    "PostgreSQL did not enable the requested default_transaction_read_only setting. \
                    Check the Advanced properties and startup script. {PG_READ_ONLY_HINT}"
                )
                .into(),
            ));
        }
        Ok(())
    }

    async fn verify_startup_script(&self, conn: &mut PgConnection) -> Result<(), sqlx::Error> {
        self.verify_read_only(conn).await?;
        if self.read_only == PgReadOnly::Session && !pg_setting_on(conn, "SHOW transaction_read_only").await? {
            return Err(sqlx::Error::Configuration(
                "The startup script left a writable transaction open on a read-only PostgreSQL source.".into(),
            ));
        }
        Ok(())
    }
}

async fn pg_setting_on(conn: &mut PgConnection, show: &'static str) -> Result<bool, sqlx::Error> {
    let row = sqlx::raw_sql(show).fetch_one(conn).await?;
    Ok(row.try_get::<&str, _>(0)? == "on")
}

fn postgres_read_only_hint(read_only: bool, code: Option<&str>, message: &str) -> Option<&'static str> {
    match (read_only, code, message) {
        (
            true,
            Some("08P01"),
            "unsupported startup parameter in options: default_transaction_read_only"
            | "unsupported startup parameter: default_transaction_read_only",
        ) => Some(PG_READ_ONLY_HINT),
        (true, Some("08P01"), "unsupported startup parameter: options") => Some(
            "This endpoint rejects PostgreSQL startup options. Use an endpoint that supports and tracks \
             default_transaction_read_only for each client.",
        ),
        _ => None,
    }
}

fn postgres_connect_error(error: sqlx::Error, read_only: bool, missing_password: bool) -> IdeError {
    if missing_password
        && error.as_database_error().is_some_and(|db| matches!(db.code().as_deref(), Some("28P01" | "28000")))
    {
        let mut error = db_err(error);
        error.message.push_str(". Enter a password or choose PostgreSQL password file in the data source.");
        return error;
    }
    let hint =
        error.as_database_error().and_then(|db| postgres_read_only_hint(read_only, db.code().as_deref(), db.message()));
    let mut error = db_err(error);
    if let Some(hint) = hint {
        error.message.push_str(". ");
        error.message.push_str(hint);
    }
    error
}

async fn initialize_postgres(
    options: &PostgresOptions,
    conn: &mut PgConnection,
    init: &[String],
) -> Result<Option<String>, sqlx::Error> {
    let guarded = options.read_only == PgReadOnly::Transaction;
    if guarded {
        sqlx::raw_sql(pg_read_only::BEGIN).execute(&mut *conn).await?;
    }
    for sql in init {
        if guarded {
            pg_read_only::check_single(conn, sql).await?;
        }
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql.clone())).execute(&mut *conn).await?;
    }
    if !guarded && !init.is_empty() {
        options.verify_startup_script(conn).await?;
    }
    let row = sqlx::raw_sql("SHOW search_path").fetch_one(&mut *conn).await?;
    let path: Option<String> = row.try_get(0)?;
    if guarded {
        sqlx::raw_sql("COMMIT").execute(conn).await?;
        return Ok(path);
    }
    Ok(path.map(|v| format!("SET search_path TO {v}")))
}

/// The character set statements and results are sent in, and the session's collation.
fn mysql_names(charset: Option<&str>, collation: Option<&str>) -> String {
    let names = format!("SET NAMES {}", charset.unwrap_or("utf8mb4"));
    collation.map_or(names.clone(), |collation| format!("{names} COLLATE {collation}"))
}

async fn initialize_mysql(
    _: &MySqlConnectOptions,
    conn: &mut MySqlConnection,
    init: &[String],
) -> Result<Option<String>, sqlx::Error> {
    for sql in init {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql.clone())).execute(&mut *conn).await?;
    }
    let row = sqlx::raw_sql("SELECT DATABASE()").fetch_one(conn).await?;
    Ok(row.try_get::<Option<String>, _>(0)?.and_then(|v| crate::sql::use_schema(DbDriver::Mysql, &v)))
}

sqlx_pool!(PgManager, PgHandle, PostgresOptions, PgConnection, initialize_postgres, |c: &PgHandle| c.options.read_only
    == PgReadOnly::Transaction
    && c.in_transaction);
sqlx_pool!(MysqlManager, MysqlHandle, MySqlConnectOptions, MySqlConnection, initialize_mysql, |_: &MysqlHandle| false);

pub struct ServerPool<M: ManageConnection> {
    inner: Bb8Pool<M>,
    transaction_read_only: bool,
    /// The TLS handshake failed and SSL mode Prefer went on without it.
    tls_dropped: bool,
    closed: AtomicBool,
}

impl<M: ManageConnection> ServerPool<M> {
    async fn get(&self) -> IdeResult<bb8::PooledConnection<'static, M>>
    where
        M::Error: std::fmt::Display,
    {
        if self.closed.load(Ordering::Relaxed) {
            return Err(IdeError::new(ErrorKind::Io, "database connection is closed"));
        }
        self.inner.get_owned().await.map_err(|e| match e {
            bb8::RunError::User(e) => IdeError::new(ErrorKind::Io, e.to_string()),
            bb8::RunError::TimedOut => IdeError::new(ErrorKind::Io, "timed out connecting to the database"),
        })
    }
}

// Keep an empty slot when a connection is discarded after cancellation or rollback failure.
pub struct MssqlConnectionManager(tiberius::Config);

type MssqlClient = tiberius::Client<tokio_util::compat::Compat<tokio::net::TcpStream>>;

pub struct MssqlConnection(Option<MssqlClient>, Context);

impl std::ops::Deref for MssqlConnection {
    type Target = MssqlClient;
    fn deref(&self) -> &Self::Target {
        self.0.as_ref().expect("live SQL Server connection")
    }
}

impl std::ops::DerefMut for MssqlConnection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().expect("live SQL Server connection")
    }
}

impl ManageConnection for MssqlConnectionManager {
    type Connection = MssqlConnection;
    type Error = tiberius::error::Error;

    async fn connect(&self) -> Result<Self::Connection, Self::Error> {
        use tokio_util::compat::TokioAsyncWriteCompatExt;

        let tcp = tokio::net::TcpStream::connect(self.0.get_addr()).await?;
        tcp.set_nodelay(true)?;
        let mut client = match MssqlClient::connect(self.0.clone(), tcp.compat_write()).await {
            // Preserve the single redirect supported by the previous pool adapter.
            Err(tiberius::error::Error::Routing { host, port }) => {
                let mut config = self.0.clone();
                config.host(host);
                config.port(port);
                let tcp = tokio::net::TcpStream::connect(config.get_addr()).await?;
                tcp.set_nodelay(true)?;
                MssqlClient::connect(config, tcp.compat_write()).await?
            }
            result => result?,
        };
        let row = client.simple_query("SELECT DB_NAME()").await?.into_row().await?;
        let default = row
            .and_then(|r| r.get::<&str, _>(0).map(str::to_owned))
            // Statements that `USE` another database must not move the pooled connection for good.
            .map(|db| format!("USE {}", crate::sql::quote_ident(DbDriver::SqlServer, &db)));
        Ok(MssqlConnection(Some(client), Context::new(default)))
    }

    async fn is_valid(&self, conn: &mut Self::Connection) -> Result<(), Self::Error> {
        conn.simple_query("SELECT 1").await?.into_results().await?;
        Ok(())
    }

    fn has_broken(&self, conn: &mut Self::Connection) -> bool {
        conn.0.is_none()
    }
}

pub enum Pool {
    Sqlite(SqlitePool),
    Postgres(ServerPool<PgManager>),
    Mysql(ServerPool<MysqlManager>),
    SqlServer(Bb8Pool<MssqlConnectionManager>),
    Clickhouse(crate::clickhouse::ClickhousePool),
    Jdbc(Box<crate::jdbc::JdbcPool>),
    Oracle(crate::oracle::OraclePool),
    Snowflake(crate::snowflake::SnowflakePool),
    Mongo(Arc<crate::mongo::MongoPool>),
}

/// Some servers and proxies (e.g. Aliyun RDS for MySQL 5.6) advertise `CLIENT_DEPRECATE_EOF` but
/// still end result sets with legacy EOF packets, which sqlx then fails to read as OK packets.
fn legacy_eof(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Protocol(msg) if msg.starts_with("OK_Packet too short"))
}

/// A TLS handshake that failed, e.g. with a server limited to TLS 1.0/1.1. SSL mode Prefer means
/// TLS when it works, else a plain connection, as libpq's `sslmode=prefer` and MySQL clients'
/// PREFERRED do; sqlx only goes plain when the server offers no TLS, so such errors are retried.
fn tls_failed(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Tls(_) => true,
        sqlx::Error::Io(io) => io.get_ref().is_some_and(|inner| inner.is::<rustls::Error>()),
        _ => false,
    }
}

pub(crate) fn db_err(e: sqlx::Error) -> IdeError {
    match &e {
        sqlx::Error::Database(d) => {
            let code = d.code().map(|c| c.into_owned());
            // Wrong password: PostgreSQL 28P01, MySQL 1045 (SQLSTATE 28000).
            let auth = matches!(code.as_deref(), Some("28P01" | "28000" | "1045"));
            let msg = match code {
                Some(c) => format!("[{c}] {}", d.message()),
                None => d.message().to_owned(),
            };
            IdeError::new(if auth { ErrorKind::PermissionDenied } else { ErrorKind::InvalidInput }, msg)
        }
        sqlx::Error::PoolTimedOut => IdeError::new(ErrorKind::Io, "timed out connecting to the database"),
        sqlx::Error::Io(_) | sqlx::Error::Tls(_) => IdeError::new(ErrorKind::Io, e.to_string()),
        _ => IdeError::new(ErrorKind::Protocol, e.to_string()),
    }
}

pub(crate) fn mssql_err(e: tiberius::error::Error) -> IdeError {
    match &e {
        tiberius::error::Error::Server(d) => {
            let code = d.code();
            // Wrong login: SQL Server 18456.
            let auth = matches!(code, 18452 | 18456 | 18470);
            IdeError::new(
                if auth { ErrorKind::PermissionDenied } else { ErrorKind::InvalidInput },
                format!("[{code}] {}", d.message()),
            )
        }
        tiberius::error::Error::Io { .. } | tiberius::error::Error::Tls(_) => {
            IdeError::new(ErrorKind::Io, e.to_string())
        }
        _ => IdeError::new(ErrorKind::Protocol, e.to_string()),
    }
}

fn mssql_pool_err(e: bb8::RunError<tiberius::error::Error>) -> IdeError {
    match e {
        bb8::RunError::User(e) => mssql_err(e),
        bb8::RunError::TimedOut => IdeError::new(ErrorKind::Io, "timed out connecting to the database"),
    }
}

/// Tiberius requires TLS when a TLS backend is enabled. `trust_cert` only skips
/// certificate checks, so Disable has to turn encryption off.
fn apply_sqlserver_ssl(config: &mut tiberius::Config, ssl: DbSslMode) {
    match ssl {
        DbSslMode::Disable => config.encryption(tiberius::EncryptionLevel::NotSupported),
        DbSslMode::Prefer => config.trust_cert(),
        DbSslMode::Require | DbSslMode::VerifyCa | DbSslMode::VerifyFull => {}
    }
}

const DAYS_1900_01_01: i64 = 693_595;

/// Formats a proleptic Gregorian date given days since `0001-01-01`.
fn format_date(days: i64) -> String {
    let z = days + 306;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

fn format_hms(secs: u64, frac: u64, scale: u8) -> String {
    let (h, m, s) = (secs / 3600, (secs / 60) % 60, secs % 60);
    if scale == 0 || frac == 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        let frac = format!("{frac:0width$}", width = usize::from(scale));
        format!("{h:02}:{m:02}:{s:02}.{}", frac.trim_end_matches('0'))
    }
}

fn format_time(t: tiberius::time::Time) -> String {
    let scale = t.scale().min(7);
    let div = 10u64.pow(u32::from(scale));
    format_hms(t.increments() / div, t.increments() % div, scale)
}

fn format_numeric(n: tiberius::numeric::Numeric) -> String {
    let scale = u32::from(n.scale());
    if scale == 0 {
        return n.value().to_string();
    }
    let sign = if n.value() < 0 { "-" } else { "" };
    let abs = n.value().unsigned_abs();
    let div = 10u128.pow(scale);
    format!("{sign}{}.{:0width$}", abs / div, abs % div, width = scale as usize)
}

fn tiberius_cell(cell: &tiberius::ColumnData<'_>, ty: tiberius::ColumnType) -> Option<String> {
    use tiberius::ColumnData as C;
    match cell {
        C::U8(v) => v.map(|v| v.to_string()),
        C::I16(v) => v.map(|v| v.to_string()),
        C::I32(v) => v.map(|v| v.to_string()),
        C::I64(v) => v.map(|v| v.to_string()),
        C::F32(v) => v.map(|v| v.to_string()),
        C::F64(v) if matches!(ty, tiberius::ColumnType::Money | tiberius::ColumnType::Money4) => {
            // Beyond ~9e11, money precision is limited by the driver's f64 decoding.
            v.map(|v| format!("{:.4}", v))
        }
        C::F64(v) => v.map(|v| v.to_string()),
        C::Bit(v) => v.map(|v| v.to_string()),
        C::String(v) => v.as_deref().map(str::to_owned),
        C::Guid(v) => v.map(|v| v.to_string()),
        C::Binary(v) => v.as_deref().map(hex),
        C::Numeric(v) => v.map(format_numeric),
        C::Xml(v) => v.as_deref().map(|x| x.as_ref().to_owned()),
        C::Date(v) => v.map(|d| format_date(i64::from(d.days()))),
        C::Time(v) => v.map(format_time),
        C::DateTime(v) => v.map(|dt| {
            let ms = (u64::from(dt.seconds_fragments()) * 1000 + 150) / 300;
            format!("{} {}", format_date(DAYS_1900_01_01 + i64::from(dt.days())), format_hms(ms / 1000, ms % 1000, 3))
        }),
        C::SmallDateTime(v) => v.map(|dt| {
            let secs = u64::from(dt.seconds_fragments()) * 60;
            format!("{} {}", format_date(DAYS_1900_01_01 + i64::from(dt.days())), format_hms(secs, 0, 0))
        }),
        C::DateTime2(v) => {
            v.map(|dt| format!("{} {}", format_date(i64::from(dt.date().days())), format_time(dt.time())))
        }
        C::DateTimeOffset(v) => v.map(|dto| {
            let dt = dto.datetime2();
            let t = dt.time();
            let scale = t.scale().min(7);
            let div = 10u64.pow(u32::from(scale));
            let utc_secs = i64::from(dt.date().days()) * 86_400 + (t.increments() / div) as i64;
            let local_secs = utc_secs + i64::from(dto.offset()) * 60;
            let days = local_secs.div_euclid(86_400);
            let secs = local_secs.rem_euclid(86_400) as u64;
            let sign = if dto.offset() < 0 { '-' } else { '+' };
            let off = dto.offset().unsigned_abs();
            format!(
                "{} {}{sign}{:02}:{:02}",
                format_date(days),
                format_hms(secs, t.increments() % div, scale),
                off / 60,
                off % 60
            )
        }),
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    // A table rather than `format!`: a page of blobs would allocate a string per byte.
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    let mut s = String::with_capacity(2 + bytes.len() * 2);
    s.push_str("0x");
    for &b in bytes {
        s.push(DIGITS[usize::from(b >> 4)] as char);
        s.push(DIGITS[usize::from(b & 0x0F)] as char);
    }
    s
}

/// How [`cell`] shows a value whose bytes are not text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cells {
    /// Result grids: binary values as `0x…` hex.
    Display,
    /// Catalog queries: names and definitions, so bytes are read as UTF-8 whatever the
    /// column's type (MySQL flags `utf8mb3_bin` catalog columns BINARY, and sends every
    /// column as binary under `character_set_results = binary`).
    Text,
}

/// Whether a value of type `ty` is binary data (see [`binary_type`]).
fn is_binary<DB: sqlx::Database>(ty: &DB::TypeInfo) -> bool
where
    String: sqlx::Type<DB>,
{
    binary_type(ty.name(), <String as sqlx::Type<DB>>::compatible(ty))
}

/// A BLOB / BINARY type that the driver does not read as text: MySQL flags text in a
/// binary collation (`utf8mb4_bin`) BINARY too, and only the `binary` collation is bytes.
fn binary_type(name: &str, text: bool) -> bool {
    let name = name.to_ascii_uppercase();
    (name.contains("BLOB") || name.contains("BINARY")) && !text
}

/// Bytes as text: UTF-8, else hex (grids) or with invalid sequences replaced (catalog names).
pub(crate) fn bytes_text(bytes: Vec<u8>, mode: Cells) -> String {
    match (String::from_utf8(bytes), mode) {
        (Ok(s), _) => s,
        (Err(e), Cells::Display) => hex(e.as_bytes()),
        (Err(e), Cells::Text) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

/// The text of column `i` of `row`.
fn cell<R: Row>(row: &R, i: usize, mode: Cells) -> Option<String>
where
    usize: ColumnIndex<R>,
    String: sqlx::Type<R::Database>,
    for<'r> String: Decode<'r, R::Database>,
    for<'r> Vec<u8>: Decode<'r, R::Database>,
{
    let raw = row.try_get_raw(i).ok()?;
    if raw.is_null() {
        return None;
    }
    if mode == Cells::Display && is_binary::<R::Database>(&raw.type_info()) {
        return <Vec<u8> as Decode<R::Database>>::decode(raw).ok().map(|b| hex(&b));
    }
    match <String as Decode<R::Database>>::decode(raw) {
        Ok(s) => Some(s),
        Err(_) => {
            let raw = row.try_get_raw(i).ok()?;
            <Vec<u8> as Decode<R::Database>>::decode(raw).ok().map(|b| bytes_text(b, mode))
        }
    }
}

fn result_columns<R: Row>(row: &R) -> Vec<ResultColumn> {
    row.columns()
        .iter()
        .map(|c| ResultColumn { name: c.name().to_owned(), type_name: c.type_info().name().to_owned() })
        .collect()
}

/// How far a statement's stream has been read: the columns seen so far, and the row that
/// showed more were coming, which the next read starts with.
pub(crate) struct Reader<R> {
    columns: Vec<ResultColumn>,
    carry: Option<R>,
}

impl<R> Default for Reader<R> {
    fn default() -> Self {
        Self { columns: Vec::new(), carry: None }
    }
}

#[cfg(test)]
thread_local! {
    /// Rows pulled from statement streams on this thread (tests count what paging reads).
    pub(crate) static ROWS_PULLED: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Reads on from `stream`: past the next `skip` rows without decoding them, then keeping at
/// most `max` rows with their cells read as `mode`. `rows_affected` reads a command's count.
async fn drain<S, D, R>(
    stream: &mut S,
    reader: &mut Reader<R>,
    skip: usize,
    max: usize,
    mode: Cells,
    rows_affected: impl Fn(&D) -> u64,
) -> IdeResult<Fetched>
where
    S: futures::Stream<Item = Result<sqlx::Either<D, R>, sqlx::Error>> + Unpin,
    R: Row,
    usize: ColumnIndex<R>,
    String: sqlx::Type<R::Database>,
    for<'r> String: Decode<'r, R::Database>,
    for<'r> Vec<u8>: Decode<'r, R::Database>,
{
    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut affected: Option<u64> = None;
    let mut has_more = false;
    let mut first: Option<Instant> = None;
    let mut to_skip = skip;
    loop {
        let item = match reader.carry.take() {
            Some(row) => Ok(sqlx::Either::Right(row)),
            None => match stream.next().await {
                Some(item) => {
                    #[cfg(test)]
                    if matches!(item, Ok(sqlx::Either::Right(_))) {
                        ROWS_PULLED.with(|n| n.set(n.get() + 1));
                    }
                    item
                }
                None => break,
            },
        };
        first.get_or_insert_with(Instant::now);
        match item {
            Ok(sqlx::Either::Left(done)) => affected = Some(affected.unwrap_or(0) + rows_affected(&done)),
            Ok(sqlx::Either::Right(row)) => {
                if reader.columns.is_empty() {
                    reader.columns = result_columns(&row);
                }
                if to_skip > 0 {
                    to_skip -= 1;
                    continue;
                }
                if rows.len() >= max {
                    reader.carry = Some(row);
                    has_more = true;
                    break;
                }
                rows.push((0..row.len()).map(|i| cell(&row, i, mode)).collect());
            }
            Err(e) => return Err(db_err(e)),
        }
    }
    Ok((reader.columns.clone(), rows, affected, has_more, first))
}

/// Streams the results of `$sql` on executor `$exec`, reading past the first `$skip`
/// rows without decoding them, then keeping at most `$max` rows with their cells read as `$mode`.
macro_rules! fetch {
    ($exec:expr, $sql:expr, $max:expr, $mode:expr) => {
        fetch!($exec, $sql, 0usize, $max, $mode)
    };
    ($exec:expr, $sql:expr, $skip:expr, $max:expr, $mode:expr) => {{
        let mut stream = sqlx::raw_sql(sqlx::AssertSqlSafe($sql.to_owned())).fetch_many($exec);
        drain(&mut stream, &mut Reader::default(), $skip, $max, $mode, |done| done.rows_affected()).await
    }};
}

/// Columns, rows, rows affected, more rows beyond the limit, time of the first answer.
pub(crate) type Fetched = (Vec<ResultColumn>, Vec<Vec<Option<String>>>, Option<u64>, bool, Option<Instant>);

async fn mssql_command(conn: &mut MssqlClient, sql: &str) -> IdeResult<()> {
    // Transaction control must be a batch: sp_executesql rejects a changed transaction count.
    conn.simple_query(sql).await.map_err(mssql_err)?.into_results().await.map_err(mssql_err)?;
    Ok(())
}

/// Like [`fetch!`] for SQL Server: the first `skip` rows are read past without decoding.
async fn mssql_fetch(conn: &mut MssqlClient, sql: &str, skip: usize, max: usize) -> IdeResult<Fetched> {
    let mut stream = conn.simple_query(sql).await.map_err(mssql_err)?;
    let first = Some(Instant::now());
    let columns = stream
        .columns()
        .await
        .map_err(mssql_err)?
        .unwrap_or_default()
        .iter()
        .map(|col| ResultColumn { name: col.name().to_owned(), type_name: format!("{:?}", col.column_type()) })
        .collect();
    let mut rows = Vec::new();
    let mut has_more = false;
    let mut to_skip = skip;
    while let Some(item) = stream.next().await {
        if let tiberius::QueryItem::Row(row) = item.map_err(mssql_err)? {
            if to_skip > 0 {
                to_skip -= 1;
                continue;
            }
            if rows.len() >= max {
                has_more = true;
                break;
            }
            rows.push(row.cells().map(|(col, cell)| tiberius_cell(cell, col.column_type())).collect());
        }
    }
    Ok((columns, rows, None, has_more, first))
}

/// The server-side id of a connection (to cancel its statement from another one).
macro_rules! backend_id {
    ($conn:expr, $sql:expr) => {{
        let fetched: IdeResult<Fetched> = fetch!($conn, $sql, 1, Cells::Text);
        fetched
            .ok()
            .and_then(|f| f.1.into_iter().next())
            .and_then(|r| r.into_iter().next().flatten())
            .filter(|id| id.chars().all(|c| c.is_ascii_digit()))
    }};
}

mod cursor;
mod mysql_edits;
#[cfg(test)]
mod mysql_table_tests;
mod pg_read_only;
pub(crate) use cursor::{Cursors, Key as CursorKey};
pub(crate) use pg_read_only::{leading_word, validate as validate_pg_read_only};

/// Whether the pages of `sql`'s result can be read by a cursor (see [`cursor`]): a query that
/// leaves the session as it was.
pub(crate) fn cursor_statement(sql: &str) -> bool {
    looks_like_query(sql) && !context_may_change(sql)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadOnly {
    Query,
    SqlitePragma,
}

/// Whether re-running `sql` only reads, using the same lexical rules as the client's
/// `isReadOnlyQuery` (comments, literals and quoted identifiers are skipped).
pub(crate) fn read_only_query(sql: &str, driver: DbDriver) -> bool {
    read_only_kind(sql, driver, &[]).is_some()
}

/// T-SQL words that start a statement, which needs no `;` before it, or send SQL to another server.
const SQLSERVER_STATEMENTS: &[&str] = &[
    "ALTER",
    "BACKUP",
    "BEGIN",
    "BULK",
    "CHECKPOINT",
    "COMMIT",
    "CREATE",
    "DBCC",
    "DECLARE",
    "DENY",
    "DROP",
    "GRANT",
    "KILL",
    "OPENDATASOURCE",
    "OPENQUERY",
    "OPENROWSET",
    "RECONFIGURE",
    "RESTORE",
    "REVERT",
    "REVOKE",
    "ROLLBACK",
    "SAVE",
    "SET",
    "SETUSER",
    "SHUTDOWN",
    "TRUNCATE",
    "UPDATETEXT",
    "USE",
    "WAITFOR",
    "WRITETEXT",
];

/// [`read_only_query`] for a session that wouldn't refuse a write.
pub(crate) fn agent_query(sql: &str, driver: DbDriver) -> bool {
    let words = if driver == DbDriver::SqlServer { SQLSERVER_STATEMENTS } else { &[] };
    read_only_kind(sql, driver, words) == Some(ReadOnly::Query)
}

/// Whether `sql` is a SQLite metadata PRAGMA from the read-only whitelist.
pub(crate) fn sqlite_read_only_pragma(sql: &str) -> bool {
    read_only_kind(sql, DbDriver::Sqlite, &[]) == Some(ReadOnly::SqlitePragma)
}

/// `also_forbidden`: words refused besides the ones that write everywhere.
fn read_only_kind(sql: &str, driver: DbDriver, also_forbidden: &[&str]) -> Option<ReadOnly> {
    if driver == DbDriver::Mysql && crate::split::mysql_guard(sql).is_err() {
        return None;
    }
    let statements = crate::split::split(sql, driver);
    if statements.len() != 1 {
        return None;
    }
    let chars: Vec<char> = statements[0].text.chars().collect();
    let mut i = 0;
    let mut first: Option<String> = None;
    let mut words: Vec<String> = Vec::new();
    let mut has_equals = false;
    let mut dots: Vec<usize> = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        let next = chars.get(i + 1).copied();
        if c == '-' && next == Some('-') && (driver != DbDriver::Mysql || mysql_dash_comment(chars.get(i + 2).copied()))
        {
            i = skip_line_comment(&chars, i + 2);
            continue;
        }
        if c == '#' && driver == DbDriver::Mysql {
            i = skip_line_comment(&chars, i + 1);
            continue;
        }
        if c == '/' && next == Some('/') && driver == DbDriver::Snowflake {
            i = skip_line_comment(&chars, i + 2);
            continue;
        }
        if c == '/' && next == Some('*') {
            i = skip_block_comment(&chars, i + 2, matches!(driver, DbDriver::Postgres | DbDriver::SqlServer));
            continue;
        }
        if c == '$'
            && driver == DbDriver::Postgres
            && let Some(end) = dollar_quote_end(&chars, i)
        {
            first.as_ref()?;
            i = end;
            continue;
        }
        if c == '$' && driver == DbDriver::Snowflake && next == Some('$') {
            first.as_ref()?;
            i = find_pair(&chars, i + 2, '$', '$').unwrap_or(chars.len());
            continue;
        }
        if (c == 'E' || c == 'e') && driver == DbDriver::Postgres && next == Some('\'') {
            first.as_ref()?;
            i = skip_quoted(&chars, i + 1, '\'', true);
            continue;
        }
        if c == '\'' || c == '"' {
            first.as_ref()?;
            let backslash = matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse)
                || (c == '\'' && driver == DbDriver::Snowflake);
            i = skip_quoted(&chars, i, c, backslash);
            continue;
        }
        if c == '`' && matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse | DbDriver::Sqlite) {
            first.as_ref()?;
            i = skip_quoted(&chars, i, '`', driver == DbDriver::Clickhouse);
            continue;
        }
        if c == '[' && matches!(driver, DbDriver::Sqlite | DbDriver::SqlServer) {
            first.as_ref()?;
            i = skip_bracket(&chars, i, driver == DbDriver::SqlServer);
            continue;
        }
        if c == '@' && driver == DbDriver::Snowflake && next.is_some_and(is_stage_start) {
            first.as_ref()?;
            i = skip_stage(&chars, i);
            continue;
        }
        if c == '(' {
            i += 1;
            continue;
        }
        if matches!(c, '?' | ':' | '@')
            && next.is_some_and(|n| n.is_alphabetic() || n == '_')
            && !(c == ':' && i.checked_sub(1).and_then(|p| chars.get(p)) == Some(&':'))
        {
            // A bound parameter's name is not a SQL word (the client lexer reads it as one token).
            first.as_ref()?;
            i += 1;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let start = i;
            i += 1;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            if driver == DbDriver::Snowflake && location_follows(&chars, i) {
                i = skip_stage(&chars, i);
                first.as_ref()?;
                continue;
            }
            let word: String = chars[start..i].iter().collect::<String>().to_ascii_uppercase();
            if first.is_none() {
                first = Some(word.clone());
            }
            words.push(word);
            continue;
        }
        first.as_ref()?;
        if c == '=' {
            has_equals = true;
        } else if c == '.' {
            dots.push(words.len());
        }
        i += 1;
    }
    let first = first?;
    let forbidden = words.iter().any(|word| {
        matches!(
            word.as_str(),
            "INSERT"
                | "UPDATE"
                | "DELETE"
                | "MERGE"
                | "INTO"
                | "NEXTVAL"
                | "SETVAL"
                | "SET_CONFIG"
                | "CALL"
                | "EXEC"
                | "EXECUTE"
        ) || also_forbidden.contains(&word.as_str())
            || (driver == DbDriver::Snowflake
                && (word.starts_with("SYSTEM$") || word == "LAST_QUERY_ID" || word == "RESULT_SCAN"))
    });
    if first == "PRAGMA" {
        if driver != DbDriver::Sqlite || has_equals || forbidden {
            return None;
        }
        let name = if dots.contains(&2) { words.get(2) } else { words.get(1) };
        return name.filter(|name| sqlite_pragma_is_read_only(name)).map(|_| ReadOnly::SqlitePragma);
    }
    let allowed =
        matches!(first.as_str(), "SELECT" | "WITH" | "VALUES" | "TABLE" | "SHOW" | "DESCRIBE" | "DESC" | "EXPLAIN")
            || (driver == DbDriver::Snowflake && matches!(first.as_str(), "LIST" | "LS"));
    (allowed && !forbidden).then_some(ReadOnly::Query)
}

/// SQLite pragmas that only inspect the database, never change settings or write.
fn sqlite_pragma_is_read_only(name: &str) -> bool {
    matches!(
        name,
        "TABLE_INFO"
            | "TABLE_XINFO"
            | "TABLE_LIST"
            | "INDEX_LIST"
            | "INDEX_INFO"
            | "INDEX_XINFO"
            | "FOREIGN_KEY_LIST"
            | "FOREIGN_KEY_CHECK"
            | "DATABASE_LIST"
            | "COLLATION_LIST"
            | "FUNCTION_LIST"
            | "MODULE_LIST"
            | "PRAGMA_LIST"
            | "COMPILE_OPTIONS"
            | "INTEGRITY_CHECK"
            | "QUICK_CHECK"
            | "STATS"
            | "PAGE_COUNT"
            | "FREELIST_COUNT"
    )
}

fn mysql_dash_comment(next: Option<char>) -> bool {
    next.is_none_or(|c| c == ' ' || c.is_ascii_control())
}

fn is_stage_start(c: char) -> bool {
    c.is_alphabetic() || matches!(c, '_' | '~' | '%' | '"')
}

fn skip_line_comment(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && chars[i] != '\n' {
        i += 1;
    }
    i
}

fn skip_block_comment(chars: &[char], mut i: usize, nested: bool) -> usize {
    let mut depth = 1usize;
    while i < chars.len() {
        if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            depth -= 1;
            if depth == 0 {
                return i;
            }
        } else if nested && chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
            depth += 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

fn skip_quoted(chars: &[char], start: usize, close: char, backslash: bool) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if backslash && chars[i] == '\\' {
            i += 2;
        } else if chars[i] == close {
            if chars.get(i + 1) == Some(&close) {
                i += 2;
            } else {
                return i + 1;
            }
        } else {
            i += 1;
        }
    }
    chars.len()
}

fn skip_bracket(chars: &[char], start: usize, doubled: bool) -> usize {
    let mut i = start + 1;
    while i < chars.len() {
        if chars[i] == ']' {
            if doubled && chars.get(i + 1) == Some(&']') {
                i += 2;
            } else {
                return i + 1;
            }
        } else {
            i += 1;
        }
    }
    chars.len()
}

fn dollar_quote_end(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start + 1;
    if chars.get(i) == Some(&'$') {
        return find_pair(chars, i + 1, '$', '$');
    }
    let first = *chars.get(i)?;
    if !(first.is_alphabetic() || first == '_') {
        return None;
    }
    i += 1;
    while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
        i += 1;
    }
    if chars.get(i) != Some(&'$') {
        return None;
    }
    let tag_len = i + 1 - start;
    let tag: Vec<char> = chars[start..start + tag_len].to_vec();
    let mut j = i + 1;
    while j + tag_len <= chars.len() {
        if chars[j..j + tag_len].iter().copied().eq(tag.iter().copied()) {
            return Some(j + tag_len);
        }
        j += 1;
    }
    Some(chars.len())
}

fn find_pair(chars: &[char], start: usize, first: char, second: char) -> Option<usize> {
    let mut i = start;
    while i + 1 < chars.len() {
        if chars[i] == first && chars[i + 1] == second {
            return Some(i + 2);
        }
        i += 1;
    }
    None
}

fn location_follows(chars: &[char], i: usize) -> bool {
    chars.get(i) == Some(&':') && chars.get(i + 1) == Some(&'/') && chars.get(i + 2) == Some(&'/')
}

fn skip_stage(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && !(chars[i].is_whitespace() || matches!(chars[i], '(' | ')' | ',' | ';' | '\'')) {
        i += 1;
    }
    i
}

/// A [`QueryResult`] of what `fetched` read of `sql`, run since `started`.
pub(crate) fn query_result(sql: &str, fetched: Fetched, started: Instant) -> QueryResult {
    let (columns, rows, affected, has_more, first) = fetched;
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    QueryResult {
        statement: sql.to_owned(),
        affected: if columns.is_empty() { Some(affected.unwrap_or(0) as f64) } else { None },
        columns,
        rows,
        has_more,
        elapsed_ms,
        execution_ms: first.map_or(elapsed_ms, |t| t.duration_since(started).as_secs_f64() * 1000.0),
        truncated: Vec::new(),
    }
}

// Session control, scripts and PostgreSQL set_config can invalidate the tracked context.
fn context_may_change(sql: &str) -> bool {
    let text = sql.trim().trim_end_matches(';');
    text.contains(';')
        || text.to_ascii_lowercase().contains("set_config")
        || !text.split_whitespace().next().is_some_and(|s| {
            matches!(
                s.to_ascii_uppercase().as_str(),
                "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "CREATE" | "DROP" | "TRUNCATE" | "SHOW" | "EXPLAIN"
            )
        })
}

fn looks_like_query(sql: &str) -> bool {
    let first = sql
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("--"))
        .and_then(|l| l.split_whitespace().next())
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        first.as_str(),
        "SELECT" | "WITH" | "VALUES" | "TABLE" | "SHOW" | "PRAGMA" | "EXPLAIN" | "DESCRIBE" | "DESC"
    )
}

pub(crate) fn file_setting(path: &str) -> Option<PathBuf> {
    let path = path.trim();
    (!path.is_empty()).then(|| ide_ssh::expand(path))
}

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}

/// A MySQL `SET` value: numbers and keywords as they are, anything else quoted.
/// sqlx sends `TimeZone=UTC` in the startup packet, which the server applies after the
/// `options` parameters, so a configured time zone is set once connected instead.
fn pg_set_time_zone(zone: &str) -> String {
    format!("SET TIME ZONE {}", crate::sql::quote_literal(DbDriver::Postgres, zone))
}

fn mysql_value(v: &str) -> String {
    let keyword = ["ON", "OFF", "TRUE", "FALSE", "DEFAULT"].iter().any(|k| k.eq_ignore_ascii_case(v));
    if keyword || v.parse::<f64>().is_ok() {
        v.to_owned()
    } else {
        format!("'{}'", v.replace('\\', "\\\\").replace('\'', "''"))
    }
}

/// How the Options and Advanced tabs reach a connection.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Setup {
    /// PostgreSQL run-time parameters (startup `options`), SQLite pragmas.
    pub params: Vec<(String, String)>,
    /// Run on every new connection: MySQL session settings, then the startup script.
    pub statements: Vec<String>,
    pub application_name: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    pub statement_cache: Option<usize>,
    pub connect_timeout: Option<Duration>,
}

impl Setup {
    pub fn of(source: &DataSource) -> IdeResult<Self> {
        let mut s = Setup::default();
        let o = &source.options;
        match source.driver {
            DbDriver::Postgres => {
                if source.read_only {
                    s.params.push(("default_transaction_read_only".into(), "on".into()));
                }
                if !o.default_schema.trim().is_empty() {
                    s.params.push(("search_path".into(), o.default_schema.trim().into()));
                }
                if !o.time_zone.trim().is_empty() {
                    s.statements.push(pg_set_time_zone(o.time_zone.trim()));
                }
            }
            DbDriver::Mysql if source.read_only => s.statements.push("SET SESSION TRANSACTION READ ONLY".into()),
            DbDriver::Oracle => {
                let schema = o.default_schema.trim();
                if !schema.is_empty() {
                    if !is_identifier(schema) {
                        return Err(IdeError::invalid(format!("invalid schema name: {schema}")));
                    }
                    s.statements.push(format!("ALTER SESSION SET CURRENT_SCHEMA = {schema}"));
                }
                if !o.time_zone.trim().is_empty() {
                    s.statements.push(format!("ALTER SESSION SET TIME_ZONE = {}", mysql_value(o.time_zone.trim())));
                }
            }
            _ => {}
        }
        for p in &source.properties {
            let value = p.value.trim();
            let name = p.name.trim().replace('-', "_");
            if name.is_empty() {
                continue;
            }
            if !is_identifier(&name) {
                return Err(IdeError::invalid(format!("invalid driver property name: {}", p.name.trim())));
            }
            let number = |what: &str| {
                value.parse::<u64>().map_err(|_| IdeError::invalid(format!("{what} must be a whole number: {value}")))
            };
            match (source.driver, name.to_ascii_lowercase().as_str()) {
                (DbDriver::Clickhouse, "statement_cache_capacity") => {
                    return Err(IdeError::invalid("ClickHouse HTTP does not support statement caching"));
                }
                (_, "statement_cache_capacity") => s.statement_cache = Some(number(&name)? as usize),
                (_, "connect_timeout") => {
                    let seconds = number(&name)?;
                    if seconds == 0 {
                        return Err(IdeError::invalid("connect_timeout must be greater than zero"));
                    }
                    s.connect_timeout = Some(Duration::from_secs(seconds));
                }
                (DbDriver::Postgres, "application_name") => s.application_name = Some(value.to_owned()),
                (DbDriver::Postgres, "timezone") => s.statements.push(pg_set_time_zone(value)),
                (DbDriver::Mysql, "charset") => s.charset = Some(value.to_owned()),
                (DbDriver::Mysql, "collation") => s.collation = Some(value.to_owned()),
                (DbDriver::Mysql, _) => s.statements.push(format!("SET SESSION {name} = {}", mysql_value(value))),
                (DbDriver::Oracle, _) => {
                    s.statements.push(format!("ALTER SESSION SET {name} = {}", mysql_value(value)))
                }
                _ => s.params.push((name, value.to_owned())),
            }
        }
        if source.driver == DbDriver::Clickhouse && !o.time_zone.trim().is_empty() {
            s.params.push(("session_timezone".into(), o.time_zone.trim().into()));
        }
        if source.driver == DbDriver::Snowflake && !o.time_zone.trim().is_empty() {
            s.params.push(("TIMEZONE".into(), o.time_zone.trim().into()));
        }
        let script = o.startup_script.trim();
        if !script.is_empty() {
            let duckdb = crate::is_duckdb(source);
            s.statements.extend(crate::split::split_for(script, source.driver, duckdb).into_iter().map(|st| st.text));
        }
        Ok(s)
    }
}

impl Pool {
    pub(crate) fn transaction_read_only(&self) -> bool {
        matches!(self, Pool::Postgres(p) if p.transaction_read_only)
    }

    pub(crate) fn tls_dropped(&self) -> bool {
        match self {
            Pool::Postgres(p) => p.tls_dropped,
            Pool::Mysql(p) => p.tls_dropped,
            _ => false,
        }
    }

    pub fn driver(&self) -> DbDriver {
        match self {
            Pool::Sqlite(_) => DbDriver::Sqlite,
            Pool::Postgres(_) => DbDriver::Postgres,
            Pool::Mysql(_) => DbDriver::Mysql,
            Pool::SqlServer(_) => DbDriver::SqlServer,
            Pool::Clickhouse(_) => DbDriver::Clickhouse,
            Pool::Jdbc(_) => DbDriver::Jdbc,
            Pool::Oracle(_) => DbDriver::Oracle,
            Pool::Snowflake(_) => DbDriver::Snowflake,
            Pool::Mongo(_) => DbDriver::Mongodb,
        }
    }

    /// The keep-alive ping (Oracle needs a FROM clause).
    /// Keep-alive: one cheap round trip on the session.
    pub async fn ping(&self) -> IdeResult<()> {
        match self {
            Pool::Jdbc(p) => p.ping().await,
            Pool::Clickhouse(p) => p.ping().await,
            Pool::Mongo(p) => Box::pin(p.ping()).await,
            _ => self.rows(self.ping_sql(), 1).await.map(|_| ()),
        }
    }

    pub fn ping_sql(&self) -> &'static str {
        match self {
            Pool::Oracle(_) => "SELECT 1 FROM DUAL",
            _ => "SELECT 1",
        }
    }

    /// Opens a pool and one connection (so bad settings fail here).
    pub async fn connect(source: &DataSource, password: Option<&str>, root: Option<&Path>) -> IdeResult<Self> {
        Self::connect_authorized(source, password, root, None).await
    }

    pub(crate) async fn connect_authorized(
        source: &DataSource,
        password: Option<&str>,
        root: Option<&Path>,
        pgpass: Option<Arc<crate::pgpass::PgLogin>>,
    ) -> IdeResult<Self> {
        if (source.auth == DbAuth::Pgpass) != pgpass.is_some() {
            return Err(IdeError::invalid("Review the PostgreSQL password file destination"));
        }
        const MAX: u32 = 4;
        if source.driver == DbDriver::Mongodb {
            // Boxed, here and in `lib.rs`: the driver's futures are large enough to overflow a debug build's stack.
            let pool = Box::pin(crate::mongo::MongoPool::connect(source, password)).await?;
            return Ok(Pool::Mongo(Arc::new(pool)));
        }
        let setup = Setup::of(source)?;
        if source.driver == DbDriver::Clickhouse {
            return crate::clickhouse::ClickhousePool::connect(source, password, setup).await.map(Pool::Clickhouse);
        }
        if source.driver == DbDriver::Oracle {
            return crate::oracle::OraclePool::connect(source, password, &setup).await.map(Pool::Oracle);
        }
        if source.driver == DbDriver::Snowflake {
            return crate::snowflake::SnowflakePool::connect(source, password, setup, root).await.map(Pool::Snowflake);
        }
        let timeout = setup.connect_timeout.unwrap_or(Duration::from_secs(30));
        let init = Arc::new(setup.statements);
        // Runs the session statements (startup script…) on every new connection.
        macro_rules! after_connect {
            () => {{
                let init = init.clone();
                move |conn, _| {
                    let init = init.clone();
                    Box::pin(async move {
                        for sql in init.iter() {
                            sqlx::raw_sql(sqlx::AssertSqlSafe(sql.clone())).execute(&mut *conn).await?;
                        }
                        Ok(())
                    })
                }
            }};
        }
        match source.driver {
            DbDriver::Sqlite => {
                let file = source.file.as_deref().ok_or_else(|| IdeError::invalid("no database file"))?;
                let file = match root {
                    Some(r) if file.is_relative() => r.join(file),
                    _ => file.to_path_buf(),
                };
                let mut opts =
                    SqliteConnectOptions::new().filename(&file).create_if_missing(false).read_only(source.read_only);
                for (k, v) in setup.params {
                    opts = opts.pragma(k, v);
                }
                if let Some(n) = setup.statement_cache {
                    opts = opts.statement_cache_capacity(n);
                }
                let pool = SqlitePoolOptions::new()
                    // sqlx opens connections for a pool only, so console sessions count here.
                    .max_connections(MAX + crate::console_session::MAX_SESSIONS)
                    .acquire_timeout(timeout)
                    .after_connect(after_connect!())
                    .connect_with(opts)
                    .await
                    .map_err(db_err)?;
                Ok(Pool::Sqlite(pool))
            }
            DbDriver::Postgres => {
                let mut opts = PgConnectOptions::new_without_pgpass()
                    .password(password.unwrap_or_default())
                    .host(&source.host)
                    .port(source.port.unwrap_or(5432))
                    .username(&source.user)
                    .application_name(setup.application_name.as_deref().unwrap_or("OpenIDEA"))
                    .ssl_mode(match source.ssl {
                        DbSslMode::Disable => PgSslMode::Disable,
                        DbSslMode::Prefer => PgSslMode::Prefer,
                        DbSslMode::Require => PgSslMode::Require,
                        DbSslMode::VerifyCa => PgSslMode::VerifyCa,
                        DbSslMode::VerifyFull => PgSslMode::VerifyFull,
                    });
                if let Some(f) = file_setting(&source.ssl_ca_file) {
                    opts = opts.ssl_root_cert(f);
                }
                if let Some(f) = file_setting(&source.ssl_cert_file) {
                    opts = opts.ssl_client_cert(f);
                }
                if let Some(f) = file_setting(&source.ssl_key_file) {
                    opts = opts.ssl_client_key(f);
                }
                if !source.database.is_empty() {
                    opts = opts.database(&source.database);
                }
                if let Some(n) = setup.statement_cache {
                    opts = opts.statement_cache_capacity(n);
                }
                // Remove only the option supplied by the Read-only checkbox on a retry.
                let fallback = source.read_only.then(|| {
                    let opts = opts.clone().statement_cache_capacity(0);
                    if setup.params.len() == 1 { opts } else { opts.options(setup.params.iter().skip(1).cloned()) }
                });
                if !setup.params.is_empty() {
                    opts = opts.options(setup.params);
                }
                let mode = if source.read_only { PgReadOnly::Session } else { PgReadOnly::Off };
                let mut manager = PgManager {
                    options: PostgresOptions {
                        connection: opts,
                        pgpass,
                        read_only: mode,
                        local_settings: Arc::default(),
                    },
                    init: init.clone(),
                    timeout,
                };
                let mut fallback = fallback;
                let mut try_plain = source.ssl == DbSslMode::Prefer;
                let mut tls_dropped = false;
                let first = loop {
                    let mut login_failed = false;
                    let result = tokio::time::timeout(timeout, async {
                        let mut conn = manager.options.login().await.inspect_err(|_| login_failed = true)?;
                        manager.options.verify_read_only(&mut conn).await?;
                        manager.initialize(conn).await
                    })
                    .await
                    .unwrap_or(Err(sqlx::Error::PoolTimedOut));
                    match result {
                        Err(e) if login_failed && try_plain && tls_failed(&e) => {
                            tracing::info!("TLS handshake failed, connecting without TLS (SSL mode Prefer): {e}");
                            try_plain = false;
                            tls_dropped = true;
                            manager.options.connection =
                                manager.options.connection.clone().ssl_mode(PgSslMode::Disable);
                            fallback = fallback.map(|opts| opts.ssl_mode(PgSslMode::Disable));
                        }
                        Err(e)
                            if login_failed
                                && fallback.is_some()
                                && e.as_database_error().is_some_and(|db| {
                                    postgres_read_only_hint(true, db.code().as_deref(), db.message()).is_some()
                                }) =>
                        {
                            manager.options.connection =
                                fallback.take().expect("read-only startup option was supplied");
                            manager.options.read_only = PgReadOnly::Transaction;
                            try_plain = false;
                            let (startup, settings) = pg_read_only::startup(&init).map_err(IdeError::invalid)?;
                            manager.init = Arc::new(startup);
                            manager.options.local_settings = settings.into();
                            tracing::info!(
                                "PostgreSQL endpoint rejected read-only startup; using read-only transactions"
                            );
                        }
                        result => {
                            break result.map_err(|e| {
                                postgres_connect_error(
                                    e,
                                    source.read_only,
                                    login_failed
                                        && source.auth == DbAuth::UserPassword
                                        && password.is_none_or(str::is_empty),
                                )
                            })?;
                        }
                    }
                };
                let transaction_read_only = manager.options.read_only == PgReadOnly::Transaction;
                let pool = Bb8Pool::builder().max_size(MAX).connection_timeout(timeout).build_unchecked(manager);
                let _ = pool.add(first);
                Ok(Pool::Postgres(ServerPool {
                    inner: pool,
                    transaction_read_only,
                    tls_dropped,
                    closed: AtomicBool::new(false),
                }))
            }
            DbDriver::Mysql => {
                let mut opts = MySqlConnectOptions::new()
                    .host(&source.host)
                    .port(source.port.unwrap_or(3306))
                    .username(&source.user)
                    .ssl_mode(match source.ssl {
                        DbSslMode::Disable => MySqlSslMode::Disabled,
                        DbSslMode::Prefer => MySqlSslMode::Preferred,
                        DbSslMode::Require => MySqlSslMode::Required,
                        DbSslMode::VerifyCa => MySqlSslMode::VerifyCa,
                        DbSslMode::VerifyFull => MySqlSslMode::VerifyIdentity,
                    });
                if let Some(f) = file_setting(&source.ssl_ca_file) {
                    opts = opts.ssl_ca(f);
                }
                if let Some(f) = file_setting(&source.ssl_cert_file) {
                    opts = opts.ssl_client_cert(f);
                }
                if let Some(f) = file_setting(&source.ssl_key_file) {
                    opts = opts.ssl_client_key(f);
                }
                if !source.database.is_empty() {
                    opts = opts.database(&source.database);
                }
                if let Some(p) = password {
                    opts = opts.password(p);
                }
                if let Some(c) = &setup.charset {
                    opts = opts.charset(c);
                }
                if let Some(c) = &setup.collation {
                    opts = opts.collation(c);
                }
                // The session keeps the server's `sql_mode`, as the MySQL JDBC driver leaves it. With
                // either flag on, sqlx's handshake sends `SET sql_mode=(SELECT CONCAT(...))`, a
                // subquery that MySQL-protocol servers such as StarRocks (#2452) and OceanBase (#9326)
                // reject whichever preset reaches them, and PIPES_AS_CONCAT would turn `||` into
                // concatenation in the user's own queries.
                opts = opts.pipes_as_concat(false).no_engine_substitution(false);
                if let Some(n) = setup.statement_cache {
                    opts = opts.statement_cache_capacity(n);
                }
                let tz = source.options.time_zone.trim();
                if !tz.is_empty() {
                    opts = opts.timezone(Some(tz.to_owned()));
                }
                // sqlx sends it in the same SET as the time zone, which OceanBase rejects.
                let names = mysql_names(setup.charset.as_deref(), setup.collation.as_deref());
                let init = Arc::new(std::iter::once(names).chain(init.iter().cloned()).collect::<Vec<_>>());
                let mut manager = MysqlManager { options: opts.set_names(false), init, timeout };
                // Open once directly so authentication failures retain their database error.
                let mut first = manager.connect().await;
                let tls_dropped = source.ssl == DbSslMode::Prefer && first.as_ref().is_err_and(tls_failed);
                if tls_dropped {
                    if let Err(e) = &first {
                        tracing::info!("TLS handshake failed, connecting without TLS (SSL mode Prefer): {e}");
                    }
                    manager.options = manager.options.clone().ssl_mode(MySqlSslMode::Disabled);
                    first = manager.connect().await;
                }
                if first.as_ref().is_err_and(legacy_eof) {
                    manager.options = manager.options.clone().deprecate_eof(false);
                    first = manager.connect().await;
                }
                let first = first.map_err(db_err)?;
                let pool = Bb8Pool::builder().max_size(MAX).connection_timeout(timeout).build_unchecked(manager);
                let _ = pool.add(first);
                Ok(Pool::Mysql(ServerPool {
                    inner: pool,
                    transaction_read_only: false,
                    tls_dropped,
                    closed: AtomicBool::new(false),
                }))
            }
            DbDriver::SqlServer => {
                use tiberius::Config;
                let mut config = Config::new();
                config.host(&source.host);
                config.port(source.port.unwrap_or(1433));
                if source.auth == DbAuth::Windows {
                    #[cfg(windows)]
                    config.authentication(tiberius::AuthMethod::Integrated);
                    #[cfg(not(windows))]
                    return Err(IdeError::invalid("Windows credentials can only be used on Windows"));
                } else if !source.user.is_empty() {
                    config.authentication(tiberius::AuthMethod::sql_server(
                        source.user.clone(),
                        password.unwrap_or_default().to_owned(),
                    ));
                }
                if !source.database.is_empty() {
                    config.database(&source.database);
                }
                apply_sqlserver_ssl(&mut config, source.ssl);
                let manager = MssqlConnectionManager(config);
                let pool = bb8::Pool::builder()
                    .max_size(MAX)
                    .connection_timeout(timeout)
                    .build(manager)
                    .await
                    .map_err(mssql_err)?;
                let mut conn = pool.get_owned().await.map_err(mssql_pool_err)?;
                conn.query("SELECT 1", &[]).await.map_err(mssql_err)?.into_results().await.map_err(mssql_err)?;
                Ok(Pool::SqlServer(pool))
            }
            DbDriver::Jdbc => Err(IdeError::invalid("An installed JDBC driver profile is required")),
            DbDriver::Clickhouse => unreachable!(),
            DbDriver::Oracle | DbDriver::Snowflake | DbDriver::Mongodb => unreachable!(),
        }
    }

    pub async fn close(&self) {
        match self {
            Pool::SqlServer(_) | Pool::Oracle(_) => {}
            Pool::Clickhouse(p) => p.close(),
            Pool::Jdbc(p) => p.close().await,
            Pool::Snowflake(p) => p.close().await,
            Pool::Mongo(p) => Box::pin(p.close()).await,
            Pool::Sqlite(p) => p.close().await,
            Pool::Postgres(p) => p.closed.store(true, Ordering::Relaxed),
            Pool::Mysql(p) => p.closed.store(true, Ordering::Relaxed),
        }
    }

    pub fn is_closed(&self) -> bool {
        match self {
            Pool::SqlServer(_) => false,
            Pool::Oracle(p) => p.is_closed(),
            Pool::Clickhouse(p) => p.is_closed(),
            Pool::Jdbc(p) => p.is_closed(),
            Pool::Snowflake(p) => p.is_closed(),
            Pool::Mongo(p) => p.is_closed(),
            Pool::Sqlite(p) => p.is_closed(),
            Pool::Postgres(p) => p.closed.load(Ordering::Relaxed),
            Pool::Mysql(p) => p.closed.load(Ordering::Relaxed),
        }
    }

    /// Whether a later page of a result can be read from a cursor instead of by running the statement
    /// again: the drivers whose rows stream from one connection that can wait for the next page.
    pub(crate) fn keeps_cursors(&self) -> bool {
        matches!(self, Pool::Sqlite(_) | Pool::Postgres(_) | Pool::Mysql(_))
    }

    async fn cancel_query(&self, sql: String) {
        const TIMEOUT: Duration = Duration::from_secs(2);
        // The target owns its backend until cancellation finishes; all regular pool slots may be busy.
        match self {
            Pool::Postgres(p) => {
                let transaction_read_only = p.transaction_read_only;
                let cancel = async move {
                    let mut c = p.inner.dedicated_connection().await.map_err(db_err)?;
                    if transaction_read_only {
                        c.start_read_only().await?;
                    }
                    let stmt = if transaction_read_only { format!("{sql}; ROLLBACK") } else { sql };
                    sqlx::raw_sql(sqlx::AssertSqlSafe(stmt)).execute(&mut *c).await.map_err(db_err)?;
                    Ok::<_, IdeError>(())
                };
                if tokio::time::timeout(TIMEOUT, cancel).await.is_err() {
                    tracing::debug!(
                        "No PostgreSQL backend available to signal cancellation; discarding the client connection"
                    );
                }
            }
            Pool::Mysql(p) => {
                let cancel = async move {
                    let mut c = p.inner.dedicated_connection().await.map_err(db_err)?;
                    sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(&mut *c).await.map_err(db_err)?;
                    Ok::<_, IdeError>(())
                };
                if tokio::time::timeout(TIMEOUT, cancel).await.is_err() {
                    tracing::debug!(
                        "No MySQL backend available to signal cancellation; discarding the client connection"
                    );
                }
            }
            _ => {
                let _ = self.rows(&sql, 1).await;
            }
        }
    }

    /// Runs `sql` (no row limit beyond `max`), for introspection: cells are text (see [`Cells::Text`]).
    pub async fn rows(&self, sql: &str, max: usize) -> IdeResult<Vec<Vec<Option<String>>>> {
        let cancel = CancellationToken::new();
        let result = match self {
            Pool::Jdbc(p) => p.query(sql, 0, max, &cancel).await.map(|r| (r.rows, r.has_more)),
            Pool::Clickhouse(p) => p.execute(sql, max, &cancel).await.map(|r| (r.rows, r.has_more)),
            Pool::Snowflake(p) => p.metadata().execute(sql, max, &cancel).await.map(|r| (r.rows, r.has_more)),
            _ => self.pooled_rows(sql, max).await,
        };
        let (rows, has_more) = result?;
        // A caller that asks for one row means only the first.
        if has_more && max > 1 {
            tracing::warn!("only the first {max} rows were read of: {sql}");
        }
        Ok(rows)
    }

    /// [`Pool::rows`] of the databases whose connections are held here, and whether there are more.
    async fn pooled_rows(&self, sql: &str, max: usize) -> IdeResult<(Vec<Vec<Option<String>>>, bool)> {
        let mut conn = Held::acquire(self).await?;
        conn.apply_context(None).await?;
        let owned = conn.begin_read_only().await?;
        let result = async {
            conn.check_protected_statement(sql).await?;
            conn.fetch_rows(sql, max).await
        }
        .await;
        let fetched = conn.finish_read_only(owned, result).await?;
        if fetched.3 && discards_undrained(self.driver()) {
            // Unread rows stay on the wire; the next borrower must not inherit them.
            conn.discard().await;
        }
        Ok((fetched.1, fetched.3))
    }

    pub(crate) async fn read_workspace_postgres(
        &self,
        request: &crate::workspace_input::WorkspaceInputRequest,
        selection: Option<&[&str]>,
        cancel: &CancellationToken,
    ) -> IdeResult<crate::workspace_input::WorkspaceInput> {
        let Pool::Postgres(pool) = self else {
            return Err(IdeError::internal("Expected a PostgreSQL workspace connection"));
        };
        let mut conn = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            result = pool.get() => result?,
        };
        let mut backend = None;
        let read = async {
            if conn.options.read_only == PgReadOnly::Transaction {
                conn.start_read_only().await?;
            } else {
                sqlx::raw_sql("BEGIN READ ONLY").execute(&mut **conn).await.map_err(db_err)?;
            }
            let row = sqlx::raw_sql(
                "SELECT pg_catalog.pg_backend_pid(), pg_catalog.current_setting('transaction_read_only') = 'on'",
            )
            .fetch_one(&mut **conn)
            .await
            .map_err(db_err)?;
            backend = Some(row.try_get::<i32, _>(0).map_err(db_err)?);
            if !row.try_get::<bool, _>(1).map_err(db_err)? {
                return Err(IdeError::new(
                    ErrorKind::PermissionDenied,
                    "Workspace PostgreSQL transaction is not read-only",
                ));
            }
            crate::workspace_input::read_postgres(&mut conn, request, selection).await
        };
        let result = tokio::select! {
            biased;
            () = cancel.cancelled() => Err(IdeError::cancelled()),
            () = tokio::time::sleep(Duration::from_secs(30)) =>
                Err(IdeError::new(ErrorKind::TimedOut, "Workspace PostgreSQL source read timed out")),
            result = read => result,
        };
        if result.is_ok() {
            // Do not send a PID-based cancel once a pooler may have released this backend.
            let rollback =
                tokio::time::timeout(Duration::from_secs(3), sqlx::raw_sql("ROLLBACK").execute(&mut **conn)).await;
            if matches!(rollback, Ok(Ok(_))) {
                conn.in_transaction = false;
            } else {
                conn.conn.take();
            }
        } else {
            if let Some(pid) = backend {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    self.cancel_query(format!("SELECT pg_catalog.pg_cancel_backend({pid})")),
                )
                .await;
            }
            conn.conn.take();
        }
        result
    }

    /// Runs one statement and keeps at most `max_rows` rows. Cancelling stops
    /// the statement on the server (PostgreSQL, MySQL) and drops the connection.
    pub async fn execute(&self, sql: &str, max_rows: usize, cancel: &CancellationToken) -> IdeResult<QueryResult> {
        self.execute_from(sql, 0, max_rows, cancel).await
    }

    /// [`execute`](Self::execute), reading past the first `skip` rows without keeping them
    /// (a later page of a result: only that page is decoded and returned).
    pub async fn execute_from(
        &self,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        if let Pool::Jdbc(p) = self {
            return p.query(sql, skip, max_rows, cancel).await;
        }
        if let Pool::Clickhouse(p) = self {
            return p.execute_from(sql, skip, max_rows, cancel).await;
        }
        if let Pool::Snowflake(p) = self {
            return p.execute_from(sql, skip, max_rows, cancel).await;
        }
        let mut conn = Held::acquire(self).await?;
        let r = match conn.apply_context(None).await {
            Ok(()) => conn.execute_from(self, sql, skip, max_rows, cancel).await,
            Err(e) => Err(e),
        };
        if cancel.is_cancelled() {
            conn.discard().await;
            return Err(IdeError::cancelled());
        }
        conn.release_after(sql, self.driver(), r.as_ref().is_ok_and(|result| result.has_more)).await;
        r
    }

    /// Runs exactly one statement in a driver-enforced read-only session: a write (including one
    /// in a `WITH` clause) fails in the database, whatever the statement text looks like. Drivers
    /// without such a session are refused rather than guarded by a keyword check. SQL that
    /// [`split`](crate::split::split) reads as more than one statement is refused here as well, so
    /// a direct caller cannot hand a MySQL/PostgreSQL multi-statement batch to the session.
    pub async fn execute_read_only(
        &self,
        sql: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        let driver = self.driver();
        let statements = crate::split::split(sql, driver);
        if statements.len() != 1 {
            return Err(IdeError::invalid(format!(
                "read-only execution runs exactly one statement, but this SQL has {}",
                statements.len()
            )));
        }
        if self.transaction_read_only() {
            // The pool runs every statement in a verified `BEGIN READ ONLY` transaction.
            return self.execute_from(sql, 0, max_rows, cancel).await;
        }
        if !matches!(self, Pool::Sqlite(_) | Pool::Postgres(_) | Pool::Mysql(_) | Pool::Oracle(_)) {
            return Err(read_only_unsupported(driver));
        }
        if driver == DbDriver::Mysql {
            // The server runs executable comments and further statements that `split` reads as
            // comments; the client cannot turn its multi-statement handling off.
            crate::split::mysql_guard(sql)?;
        }
        if let Pool::Oracle(_) = self {
            // Oracle commits a statement through `Held::command`, which would end the read-only
            // transaction before the user's statement runs. It has its own non-committing path.
            let started = Instant::now();
            let mut conn = Held::acquire_own(self).await?;
            let result = match &mut conn {
                Held::Oracle(c) => crate::oracle::execute_read_only(c, sql, max_rows, cancel).await,
                _ => unreachable!("acquired an Oracle connection"),
            };
            conn.discard().await;
            return result.map(|fetched| query_result(sql, fetched, started));
        }
        // A dedicated connection keeps the transaction or PRAGMA off every pooled connection.
        let mut conn = Held::acquire_own(self).await?;
        if let Held::Sqlite(c) = &mut conn {
            // A future dropped mid-session (a timeout, a shutdown) must close this connection
            // instead of returning one with `PRAGMA query_only` still on to the pool.
            c.close_on_drop();
        }
        if let Err(e) = open_read_only_session(&mut conn, driver, sql).await {
            conn.discard().await;
            return Err(e);
        }
        let result = match conn.execute_from(self, sql, 0, max_rows, cancel).await {
            Ok(result) => result,
            Err(e) => {
                // A failed or cancelled statement must not return an open transaction or query_only.
                conn.discard().await;
                return Err(e);
            }
        };
        match close_read_only_session(&mut conn, driver).await {
            Ok(()) => {
                if let Held::Sqlite(c) = &mut conn {
                    // The PRAGMA is off again: this connection may go back to the pool.
                    c.return_to_pool().await;
                }
                Ok(result)
            }
            Err(e) => {
                conn.discard().await;
                Err(e)
            }
        }
    }

    /// Runs `statements` in one transaction; each must change `expect_one`
    /// row when flagged (table editor submits).
    pub async fn transaction(&self, statements: &[(String, bool)]) -> IdeResult<u64> {
        if self.transaction_read_only() {
            return Err(IdeError::invalid("Cannot submit table changes on a read-only PostgreSQL source"));
        }
        match self {
            Pool::Jdbc(_) => Err(IdeError::invalid("Custom JDBC table editing is unsupported")),
            Pool::Clickhouse(_) => Err(crate::clickhouse::transaction_error()),
            Pool::Snowflake(p) => p.transaction(statements).await,
            Pool::SqlServer(_) => {
                let mut held = Held::acquire(self).await?;
                held.apply_context(None).await?;
                let Held::SqlServer(mut conn) = held else { unreachable!() };
                let result = async {
                    mssql_command(&mut conn, "BEGIN TRAN").await?;
                    let mut total = 0;
                    for (sql, expect_one) in statements {
                        let n = conn.execute(sql, &[]).await.map_err(mssql_err)?.total();
                        if *expect_one && n != 1 {
                            return Err(IdeError::invalid(format!(
                                "{sql}: expected to change 1 row, changed {n}; nothing was saved"
                            )));
                        }
                        total += n;
                    }
                    mssql_command(&mut conn, "COMMIT TRAN").await?;
                    Ok(total)
                }
                .await;
                if result.is_err() && mssql_command(&mut conn, "IF @@TRANCOUNT > 0 ROLLBACK TRAN").await.is_err() {
                    // A failed rollback must never return an open transaction to the pool.
                    conn.0.take();
                }
                result
            }
            Pool::Oracle(_) => {
                let mut held = Held::acquire(self).await?;
                held.apply_context(None).await?;
                let Held::Oracle(mut conn) = held else { unreachable!() };
                let result = crate::oracle::transaction(&mut conn, statements).await;
                if result.is_err() {
                    // An open transaction must never return to the pool with the connection.
                    conn.discard_inner();
                }
                result
            }
            _ => {
                let mut conn = Held::acquire(self).await?;
                conn.apply_context(None).await?;
                macro_rules! transaction {
                    ($c:expr) => {{
                        let mut tx = (&mut **$c).begin().await.map_err(db_err)?;
                        let mut total = 0;
                        let mut failed = None;
                        for (sql, expect_one) in statements {
                            let n = match sqlx::raw_sql(sqlx::AssertSqlSafe(sql.clone())).execute(&mut *tx).await {
                                Ok(done) => done.rows_affected(),
                                Err(e) => {
                                    failed = Some(db_err(e));
                                    break;
                                }
                            };
                            if *expect_one && n != 1 {
                                failed = Some(IdeError::invalid(format!(
                                    "{sql}: expected to change 1 row, changed {n}; nothing was saved"
                                )));
                                break;
                            }
                            total += n;
                        }
                        match failed {
                            None => (tx.commit().await.map(|()| total).map_err(db_err), true),
                            // Rolled back here: a dropped transaction rolls back only when its connection
                            // is next used, and keeps the table's locks in the pool until then.
                            Some(error) => (Err(error), tx.rollback().await.is_ok()),
                        }
                    }};
                }
                let (result, clean) = match &mut conn {
                    Held::Sqlite(c) => transaction!(c),
                    Held::Postgres(c) => transaction!(&mut ***c),
                    Held::Mysql(c) => return mysql_edits::submit(c, statements).await,
                    _ => unreachable!(),
                };
                if !clean {
                    // A failed rollback must never return an open transaction to the pool.
                    conn.discard().await;
                }
                result
            }
        }
    }
}

fn driver_name(driver: DbDriver) -> &'static str {
    driver.display_name()
}

/// PostgreSQL, MySQL and SQL Server keep unread result bytes on the connection. Returning that
/// connection to the pool makes the next borrower drain or flush the previous stream.
fn discards_undrained(driver: DbDriver) -> bool {
    matches!(driver, DbDriver::Postgres | DbDriver::Mysql | DbDriver::SqlServer)
}

pub(crate) fn read_only_unsupported(driver: DbDriver) -> IdeError {
    IdeError::invalid(format!(
        "{} has no read-only session: OpenIDEA refuses to run statements on it without one",
        driver_name(driver)
    ))
}

/// Opens the driver's read-only session, then checks that the server took it.
async fn open_read_only_session(conn: &mut Held, driver: DbDriver, sql: &str) -> IdeResult<()> {
    match driver {
        DbDriver::Sqlite => {
            conn.command("PRAGMA query_only = ON").await?;
            if read_only_setting(conn, "PRAGMA query_only").await?.as_deref() != Some("1") {
                return Err(IdeError::invalid("SQLite did not enter a read-only session: PRAGMA query_only is not 1"));
            }
        }
        DbDriver::Postgres => {
            conn.command("BEGIN READ ONLY").await?;
            if read_only_setting(conn, "SHOW transaction_read_only").await?.as_deref() != Some("on") {
                return Err(IdeError::invalid(
                    "PostgreSQL did not enter a read-only transaction: transaction_read_only is not on",
                ));
            }
            if let Held::Postgres(c) = conn {
                // sqlx sends the statement as the UTF-8 bytes of the Rust string and decodes text
                // results as UTF-8, but the server converts those bytes from `client_encoding`
                // before parsing them, and the source's startup script can change that (and
                // `standard_conforming_strings`) on every connection. Pin and verify both, as the
                // MySQL path pins utf8mb4.
                pg_read_only::pin_encoding(c).await.map_err(db_err)?;
                // No transaction guard checks this dedicated session's statement, so let the
                // server parse it as one command before the simple query protocol runs it.
                pg_read_only::check_single_always(c, sql).await.map_err(db_err)?;
            }
        }
        DbDriver::Mysql => {
            // sqlx sends a statement as the UTF-8 bytes of the Rust string and decodes text
            // results as UTF-8, but the server's parser reads those bytes as
            // `character_set_client`. Pin that connection to utf8mb4 (over the source's
            // `charset` and any startup script) and verify it: in an East-Asian multibyte
            // charset an ASCII backslash or quote can be swallowed as the second byte of a
            // character, so the server would split a statement differently than `split` does.
            conn.command("SET NAMES utf8mb4").await?;
            let (client, connection) = mysql_connection_charsets(conn).await?;
            for (name, value) in
                [("character_set_client", client.as_str()), ("character_set_connection", connection.as_str())]
            {
                if !mysql_charset_is_safe(value) {
                    return Err(IdeError::invalid(format!(
                        "this MySQL/MariaDB connection reads SQL as {value} ({name}): the server could read \
                         the statement's quotes or backslashes differently than the statement splitter, so \
                         a hidden second statement could run"
                    )));
                }
            }
            // MySQL has no per-transaction flag to read back (`transaction_read_only` is the
            // session default, which `START TRANSACTION READ ONLY` does not change). Set and
            // verify the session default first, so a vendor that ignores the clause is refused;
            // the statement boundary above is what keeps a second, overriding transaction out.
            conn.command("SET SESSION TRANSACTION READ ONLY").await?;
            if !mysql_session_read_only(conn).await? {
                return Err(IdeError::invalid(
                    "MySQL/MariaDB did not take the read-only session: its transaction_read_only setting is off",
                ));
            }
            let mode = read_only_setting(conn, "SELECT @@SESSION.sql_mode").await?.unwrap_or_default();
            if let Some(flag) = mysql_quote_mode_unsupported(&mode) {
                return Err(IdeError::invalid(format!(
                    "this MySQL/MariaDB session sets {flag}: its quotes no longer read like the statement splitter's, \
                     so a hidden second statement could run"
                )));
            }
            conn.command("START TRANSACTION READ ONLY").await?;
            if !mysql_session_read_only(conn).await? {
                return Err(IdeError::invalid(
                    "MySQL/MariaDB did not keep the read-only session: its transaction_read_only setting is off",
                ));
            }
        }
        DbDriver::Oracle => unreachable!("Oracle read-only sessions run in oracle::execute_read_only"),
        _ => return Err(read_only_unsupported(driver)),
    }
    Ok(())
}

/// The session's read-only default: `transaction_read_only` (MySQL 5.7+, MariaDB 11+), then
/// MariaDB's older `tx_read_only`. A server with neither has no read-only session to verify.
async fn mysql_session_read_only(conn: &mut Held) -> IdeResult<bool> {
    for name in ["transaction_read_only", "tx_read_only"] {
        let sql = format!("SELECT @@SESSION.{name}");
        match read_only_setting(conn, &sql).await {
            Ok(Some(value)) => {
                return match value.trim().to_ascii_lowercase().as_str() {
                    "1" | "on" => Ok(true),
                    "0" | "off" => Ok(false),
                    other => Err(IdeError::invalid(format!("MySQL/MariaDB reported {name} as {other}"))),
                };
            }
            Ok(None) => {}
            Err(error) if error.message.contains("Unknown system variable") => {}
            Err(error) => return Err(error),
        }
    }
    Err(IdeError::invalid(
        "this MySQL-compatible server has no transaction_read_only (or tx_read_only) setting, \
         so its read-only session cannot be verified",
    ))
}

/// Whether a MySQL connection charset decodes every ASCII byte as itself, so the server reads a
/// statement the way [`split`](crate::split::split) and `mysql_guard` do. UTF-8 charsets, ASCII,
/// latin1 and binary qualify; East-Asian multibyte charsets (GBK, Big5, SJIS, CP932, GB18030,
/// EUC-KR…) can consume an ASCII byte as part of a multibyte character.
fn mysql_charset_is_safe(name: &str) -> bool {
    matches!(name.trim().to_ascii_lowercase().as_str(), "utf8mb4" | "utf8mb3" | "utf8" | "ascii" | "latin1" | "binary")
}

/// The session's `character_set_client` and `character_set_connection`; `SET NAMES` sets both.
async fn mysql_connection_charsets(conn: &mut Held) -> IdeResult<(String, String)> {
    let (_, rows, _, _, _) =
        conn.fetch_rows("SELECT @@SESSION.character_set_client, @@SESSION.character_set_connection", 1).await?;
    let row = rows
        .into_iter()
        .next()
        .ok_or_else(|| IdeError::invalid("MySQL/MariaDB did not report its connection character set"))?;
    let mut columns = row.into_iter();
    Ok((columns.next().flatten().unwrap_or_default(), columns.next().flatten().unwrap_or_default()))
}

/// The sql_mode values that change how the server reads quotes; the statement splitter assumes
/// MySQL's defaults, so a session with either could split differently than the server parses.
fn mysql_quote_mode_unsupported(mode: &str) -> Option<&'static str> {
    ["NO_BACKSLASH_ESCAPES", "ANSI_QUOTES"]
        .into_iter()
        .find(|flag| mode.split(',').any(|value| value.trim().eq_ignore_ascii_case(flag)))
}

async fn read_only_setting(conn: &mut Held, sql: &str) -> IdeResult<Option<String>> {
    let (_, rows, _, _, _) = conn.fetch_rows(sql, 1).await?;
    Ok(rows.into_iter().next().and_then(|row| row.into_iter().next().flatten()))
}

/// Ends the read-only session a successful statement ran in.
async fn close_read_only_session(conn: &mut Held, driver: DbDriver) -> IdeResult<()> {
    match driver {
        DbDriver::Sqlite => conn.command("PRAGMA query_only = OFF").await,
        DbDriver::Postgres | DbDriver::Mysql | DbDriver::Oracle => conn.command("ROLLBACK").await,
        _ => Ok(()),
    }
}

/// A connection of a pool, or one opened beside it that closes when dropped.
pub enum Lease<M: ManageConnection> {
    Pooled(bb8::PooledConnection<'static, M>),
    Own(M::Connection),
}

impl<M: ManageConnection> std::ops::Deref for Lease<M> {
    type Target = M::Connection;
    fn deref(&self) -> &Self::Target {
        match self {
            Lease::Pooled(c) => c,
            Lease::Own(c) => c,
        }
    }
}

impl<M: ManageConnection> std::ops::DerefMut for Lease<M> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Lease::Pooled(c) => c,
            Lease::Own(c) => c,
        }
    }
}

/// A connection taken out of a pool: for one statement, or held by a console
/// across statements (its manual transaction or its session).
pub enum Held {
    Sqlite(PoolConnection<Sqlite>),
    Postgres(Box<Lease<PgManager>>),
    Mysql(Box<Lease<MysqlManager>>),
    SqlServer(Box<Lease<MssqlConnectionManager>>),
    Clickhouse(crate::clickhouse::ClickhousePool),
    Oracle(Box<crate::oracle::OracleConnection>),
    /// The shared session, and the schema this holder's statements run in.
    Snowflake(crate::snowflake::SnowflakePool, Option<String>),
}

impl Held {
    pub async fn acquire(pool: &Pool) -> IdeResult<Self> {
        Ok(match pool {
            Pool::Jdbc(_) => return Err(IdeError::invalid("Custom JDBC manual transactions are unsupported")),
            Pool::Mongo(_) => return Err(crate::mongo::unsupported()),
            Pool::Sqlite(p) => Held::Sqlite(p.acquire().await.map_err(db_err)?),
            Pool::Postgres(p) => Held::Postgres(Box::new(Lease::Pooled(p.get().await?))),
            Pool::Mysql(p) => Held::Mysql(Box::new(Lease::Pooled(p.get().await?))),
            Pool::SqlServer(p) => {
                Held::SqlServer(Box::new(Lease::Pooled(p.get_owned().await.map_err(mssql_pool_err)?)))
            }
            Pool::Clickhouse(p) => {
                if p.is_closed() {
                    return Err(IdeError::new(ErrorKind::Io, "ClickHouse connection is closed"));
                }
                Held::Clickhouse(p.clone())
            }
            Pool::Oracle(p) => Held::Oracle(Box::new(p.get().await?)),
            Pool::Snowflake(p) => {
                if p.is_closed() {
                    return Err(IdeError::new(ErrorKind::Io, "Snowflake connection is closed"));
                }
                Held::Snowflake(p.clone(), None)
            }
        })
    }

    /// A connection that takes none of the pool's; [`discard`](Self::discard) it when done.
    pub(crate) async fn acquire_own(pool: &Pool) -> IdeResult<Self> {
        Ok(match pool {
            Pool::Postgres(p) => {
                Held::Postgres(Box::new(Lease::Own(p.inner.dedicated_connection().await.map_err(db_err)?)))
            }
            Pool::Mysql(p) => Held::Mysql(Box::new(Lease::Own(p.inner.dedicated_connection().await.map_err(db_err)?))),
            Pool::SqlServer(p) => {
                Held::SqlServer(Box::new(Lease::Own(p.dedicated_connection().await.map_err(mssql_err)?)))
            }
            Pool::Oracle(p) => Held::Oracle(Box::new(p.open_own().await?)),
            _ => Self::acquire(pool).await?,
        })
    }

    /// Whether the server still answers, also inside a failed transaction.
    pub(crate) async fn is_alive(&mut self) -> bool {
        let ping = async {
            match self {
                Held::Sqlite(c) => c.ping().await.is_ok(),
                Held::Postgres(c) => c.conn.is_some() && c.ping().await.is_ok(),
                Held::Mysql(c) => c.conn.is_some() && c.ping().await.is_ok(),
                Held::SqlServer(c) => c.0.is_some() && mssql_command(c, "SELECT 1").await.is_ok(),
                Held::Oracle(c) => {
                    crate::oracle::run(c, "SELECT 1 FROM DUAL", 0, 1, Cells::Text, &CancellationToken::new())
                        .await
                        .is_ok()
                }
                Held::Clickhouse(_) | Held::Snowflake(..) => true,
            }
        };
        tokio::time::timeout(Duration::from_secs(5), ping).await.unwrap_or(false)
    }

    /// Returns the connection that ran `sql` to its pool, unless `sql` left a transaction open
    /// on it or `undrained` left unread rows of the result on the wire.
    pub(crate) async fn release_after(self, sql: &str, driver: DbDriver, undrained: bool) {
        if (undrained && discards_undrained(driver)) || crate::console_session::opens_transaction(sql, driver) {
            self.discard().await;
        }
    }

    fn context(&mut self) -> Option<&mut Context> {
        match self {
            Held::Postgres(c) => Some(&mut c.context),
            Held::Mysql(c) => Some(&mut c.context),
            Held::SqlServer(c) => Some(&mut c.1),
            Held::Oracle(c) => Some(c.context()),
            _ => None,
        }
    }

    fn invalidate_context(&mut self) {
        if let Some(context) = self.context() {
            context.known = false;
        }
    }

    fn before_statement(&mut self, sql: &str) {
        let control = sql.trim().trim_end_matches(';').trim().to_ascii_uppercase();
        if let Held::Mysql(c) = self {
            if control == "BEGIN" || control == "START TRANSACTION" || control.starts_with("START TRANSACTION ") {
                c.in_transaction = true;
                return;
            }
            if matches!(control.as_str(), "COMMIT" | "ROLLBACK") {
                return;
            }
        }
        if context_may_change(sql) {
            self.invalidate_context();
        }
    }

    fn after_statement(&mut self, sql: &str) {
        if let Held::Mysql(c) = self
            && crate::console_session::ends_transaction(sql, DbDriver::Mysql)
        {
            c.in_transaction = false;
        }
    }

    pub async fn apply_context(&mut self, schema: Option<&str>) -> IdeResult<()> {
        if let Held::Snowflake(_, wanted) = self {
            // Applied with each statement, while it holds the shared session.
            *wanted = schema.filter(|s| !s.is_empty()).map(str::to_owned);
            return Ok(());
        }
        let driver = match self {
            Held::Postgres(_) => DbDriver::Postgres,
            Held::Mysql(_) => DbDriver::Mysql,
            Held::SqlServer(_) => DbDriver::SqlServer,
            Held::Oracle(_) => DbDriver::Oracle,
            _ => return Ok(()),
        };
        if let Held::Postgres(c) = self
            && c.options.read_only == PgReadOnly::Transaction
        {
            let wanted = schema
                .filter(|s| !s.is_empty())
                .map(|s| crate::sql::quote_ident(driver, s))
                .or_else(|| c.context.default.clone());
            return c.select_path(wanted).await;
        }
        let context = self.context().expect("switchable connection");
        let wanted = context.wanted(driver, schema);
        if context.known && context.current == wanted {
            return Ok(());
        }
        context.known = false;
        if let Some(sql) = &wanted {
            self.raw_command(sql).await?;
        } else {
            // MySQL cannot USE an absent database. Re-open with the original options.
            macro_rules! reopen {
                ($c:expr, $manager:ident) => {{
                    let manager = $manager { options: $c.options.clone(), init: $c.init.clone(), timeout: $c.timeout };
                    if $c.in_transaction {
                        return Err(IdeError::invalid("commit or roll back before clearing the selected database"));
                    }
                    let fresh = manager.connect().await.map_err(db_err)?;
                    if let Some(raw) = $c.conn.take() {
                        let _ = raw.close().await;
                    }
                    ***$c = fresh;
                }};
            }
            match self {
                Held::Mysql(c) => reopen!(c, MysqlManager),
                Held::Postgres(c) => reopen!(c, PgManager),
                _ => unreachable!("server context has a default"),
            }
        }
        let context = self.context().expect("switchable connection");
        context.current = wanted;
        context.known = true;
        Ok(())
    }

    /// Restore before a manual session returns its physical connection to the pool.
    pub async fn restore_default(&mut self) -> IdeResult<()> {
        self.apply_context(None).await
    }

    async fn fetch_rows(&mut self, sql: &str, max: usize) -> IdeResult<Fetched> {
        self.require_read_only_transaction()?;
        self.before_statement(sql);
        let result = match self {
            Held::Sqlite(c) => fetch!(&mut **c, sql, max, Cells::Text),
            Held::Postgres(c) => fetch!(&mut ****c, sql, max, Cells::Text),
            Held::Mysql(c) => fetch!(&mut ****c, sql, max, Cells::Text),
            Held::SqlServer(c) => mssql_fetch(c, sql, 0, max).await,
            Held::Oracle(c) => crate::oracle::run(c, sql, 0, max, Cells::Text, &CancellationToken::new()).await,
            Held::Clickhouse(_) | Held::Snowflake(..) => unreachable!(),
        };
        if result.is_ok() {
            self.after_statement(sql);
        }
        result
    }

    /// Runs a statement without results (`BEGIN`, `COMMIT`, `ROLLBACK`).
    pub async fn command(&mut self, sql: &str) -> IdeResult<()> {
        let owned = self.begin_read_only().await?;
        let result = async {
            self.check_protected_statement(sql).await?;
            self.run_command(sql).await
        }
        .await;
        self.finish_read_only(owned, result).await
    }

    pub(crate) async fn begin_manual(&mut self, driver: DbDriver) -> IdeResult<()> {
        if matches!(self, Self::Postgres(c) if c.options.read_only == PgReadOnly::Transaction) {
            self.begin_read_only().await?;
            return Ok(());
        }
        self.run_command(begin_statement(driver)).await
    }

    pub(crate) async fn finish_manual(&mut self, mut commit: bool) -> IdeResult<DbTransactionOutcome> {
        if matches!(self, Self::Postgres(c) if c.options.read_only == PgReadOnly::Transaction) {
            self.end_read_only(commit).await?;
        } else {
            // PostgreSQL silently rolls back an aborted transaction on COMMIT, so check before sending it.
            if commit
                && let Self::Postgres(c) = self
                && let Err(error) = sqlx::raw_sql("SELECT 1").execute(&mut ****c).await
            {
                if error.as_database_error().and_then(|e| e.code()).as_deref() != Some("25P02") {
                    return Err(db_err(error));
                }
                commit = false;
            }
            self.run_command(if commit { "COMMIT" } else { "ROLLBACK" }).await?;
        }
        Ok(if commit { DbTransactionOutcome::Committed } else { DbTransactionOutcome::RolledBack })
    }

    /// A `COMMIT` in SQL Server ends only the innermost `BEGIN TRAN`. Unknown counts as open.
    pub(crate) async fn in_nested_transaction(&mut self) -> bool {
        let Held::SqlServer(c) = self else { return false };
        let count = mssql_fetch(c, "SELECT @@TRANCOUNT", 0, 1).await;
        !count.is_ok_and(|r| r.1.first().and_then(|row| row.first()).is_some_and(|n| n.as_deref() == Some("0")))
    }

    async fn run_command(&mut self, sql: &str) -> IdeResult<()> {
        self.before_statement(sql);
        let result = self.raw_command(sql).await;
        if result.is_ok() {
            self.after_statement(sql);
        }
        result
    }

    async fn raw_command(&mut self, sql: &str) -> IdeResult<()> {
        self.require_read_only_transaction()?;
        match self {
            Held::SqlServer(c) => mssql_command(c, sql).await,
            Held::Clickhouse(_) => Err(crate::clickhouse::transaction_error()),
            Held::Snowflake(c, schema) => {
                if sql.trim().is_empty() {
                    return Ok(());
                }
                c.execute_in(schema.as_deref(), sql, 0, 0, &CancellationToken::new()).await.map(drop)
            }
            Held::Oracle(c) => {
                let sql = sql.trim();
                if sql.is_empty() {
                    return Ok(()); // Oracle transactions open implicitly.
                }
                crate::oracle::run(c, sql, 0, 0, Cells::Text, &CancellationToken::new()).await.map(drop)
            }
            other => {
                let sql = sqlx::AssertSqlSafe(sql.to_owned());
                match other {
                    Held::Sqlite(c) => sqlx::raw_sql(sql).execute(&mut **c).await.map(drop),
                    Held::Postgres(c) => sqlx::raw_sql(sql).execute(&mut ****c).await.map(drop),
                    Held::Mysql(c) => sqlx::raw_sql(sql).execute(&mut ****c).await.map(drop),
                    Held::SqlServer(_) | Held::Clickhouse(_) | Held::Oracle(_) | Held::Snowflake(..) => {
                        unreachable!()
                    }
                }
                .map_err(db_err)
            }
        }
    }

    /// Closes the connection instead of returning it to the pool (its statement was
    /// interrupted; an open transaction is rolled back by the server).
    pub async fn discard(self) {
        match self {
            Held::Sqlite(c) => drop(c.detach()),
            Held::Postgres(mut c) => {
                if let Some(raw) = c.conn.take() {
                    let _ = raw.close().await;
                }
            }
            Held::Mysql(mut c) => {
                if let Some(raw) = c.conn.take() {
                    let _ = raw.close().await;
                }
            }
            Held::SqlServer(mut c) => {
                c.0.take();
            }
            Held::Clickhouse(_) | Held::Snowflake(..) => {}
            Held::Oracle(mut c) => c.discard_inner(),
        }
    }

    /// Runs one statement on this connection (see [`Pool::execute`]); after a
    /// cancellation the caller must [`discard`](Self::discard) it.
    pub async fn execute(
        &mut self,
        pool: &Pool,
        sql: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        self.execute_from(pool, sql, 0, max_rows, cancel).await
    }

    /// [`execute`](Self::execute), reading past the first `skip` rows without keeping them
    /// (see [`Pool::execute_from`]).
    pub async fn execute_from(
        &mut self,
        pool: &Pool,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        if let Held::Clickhouse(c) = self {
            return c.execute_from(sql, skip, max_rows, cancel).await;
        }
        if let Held::Snowflake(c, schema) = self {
            return c.execute_in(schema.as_deref(), sql, skip, max_rows, cancel).await;
        }
        let owned = self.begin_read_only().await?;
        let result = async {
            self.check_protected_statement(sql).await?;
            self.run_statement(pool, sql, skip, max_rows, cancel).await
        }
        .await;
        if cancel.is_cancelled()
            && let Held::Postgres(c) = self
            && c.options.read_only == PgReadOnly::Transaction
        {
            c.conn.take();
            return Err(IdeError::cancelled());
        }
        self.finish_read_only(owned, result).await
    }

    async fn run_statement(
        &mut self,
        pool: &Pool,
        sql: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        self.require_read_only_transaction()?;
        self.before_statement(sql);
        let started = Instant::now();
        // `$id`: the query naming the server process, `$kill`: how another connection stops it.
        macro_rules! run {
            ($conn:expr, $id:expr, $kill:expr) => {{
                let backend = match $id {
                    Some(q) => backend_id!(&mut **$conn, q),
                    None => None,
                };
                let r = tokio::select! {
                    r = async { fetch!(&mut **$conn, sql, skip, max_rows, Cells::Display) } => r,
                    () = cancel.cancelled() => Err(IdeError::cancelled()),
                };
                if cancel.is_cancelled() {
                    if let Some(b) = backend {
                        pool.cancel_query($kill(b)).await;
                    }
                    return Err(IdeError::cancelled());
                }
                let mut r = r?;
                if r.0.is_empty() && looks_like_query(sql) {
                    r.0 = (&mut **$conn)
                        .prepare(sqlx::AssertSqlSafe(sql.to_owned()).into_sql_str())
                        .await
                        .map(|s| statement_columns(&s))
                        .unwrap_or_default();
                }
                r
            }};
        }
        let fetched: Fetched = match self {
            Held::Sqlite(c) => run!(c, None::<&str>, |_: String| String::new()),
            Held::Postgres(c) => {
                run!(&mut ***c, Some("SELECT pg_backend_pid()"), |b: String| format!("SELECT pg_cancel_backend({b})"))
            }
            Held::Mysql(c) => run!(&mut ***c, Some("SELECT CONNECTION_ID()"), |b: String| format!("KILL QUERY {b}")),
            Held::SqlServer(c) => {
                // Tiberius has no attention/cancel API; stop reading and discard the connection.
                tokio::select! {
                    r = mssql_fetch(c, sql, skip, max_rows) => r?,
                    () = cancel.cancelled() => return Err(IdeError::cancelled()),
                }
            }
            Held::Oracle(c) => crate::oracle::run(c, sql, skip, max_rows, Cells::Display, cancel).await?,
            Held::Clickhouse(_) | Held::Snowflake(..) => unreachable!(),
        };
        self.after_statement(sql);
        Ok(query_result(sql, fetched, started))
    }
}

/// The statement opening a transaction.
pub fn begin_statement(driver: DbDriver) -> &'static str {
    match driver {
        DbDriver::Mysql => "START TRANSACTION",
        DbDriver::SqlServer => "BEGIN TRAN",
        DbDriver::Oracle => "", // opens implicitly with autocommit off
        DbDriver::Sqlite
        | DbDriver::Postgres
        | DbDriver::Clickhouse
        | DbDriver::Snowflake
        | DbDriver::Mongodb
        | DbDriver::Jdbc => "BEGIN",
    }
}

fn statement_columns<S: sqlx::Statement>(s: &S) -> Vec<ResultColumn> {
    s.columns()
        .iter()
        .map(|c| ResultColumn { name: c.name().to_owned(), type_name: c.type_info().name().to_owned() })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::{DbOptions, DbProperty};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn rows(cells: Vec<Vec<Option<String>>>) -> QueryResult {
        query_result("select", (Vec::new(), cells, None, false, None), Instant::now())
    }
    #[test]
    fn read_only_query_accepts_comments_ctes_and_pragmas_but_rejects_writes() {
        for (driver, text) in [
            (DbDriver::Postgres, "-- lead\nWITH x AS (SELECT 1) SELECT * FROM x"),
            (DbDriver::Postgres, "/* lead set_config */ SELECT 1"),
            (DbDriver::Postgres, "(SELECT 1) UNION (SELECT 2)"),
            (DbDriver::Postgres, "SELECT :delete"),
            (DbDriver::Sqlite, "PRAGMA table_info(items)"),
            (DbDriver::Sqlite, "PRAGMA /* c */ main.table_xinfo(items)"),
            (DbDriver::Sqlite, "PRAGMA index_list(items)"),
            (DbDriver::Sqlite, "PRAGMA foreign_key_list(items)"),
            (DbDriver::Sqlite, "PRAGMA database_list"),
            (DbDriver::Sqlite, "PRAGMA compile_options"),
            (DbDriver::Mysql, "# lead\nSELECT 1"),
            (DbDriver::Mysql, "WITH x AS (SELECT 1) SELECT * FROM x"),
            (DbDriver::Mysql, "SELECT '/*! DELETE FROM t */'"),
            (DbDriver::Mysql, "SELECT \"/*M! DELETE FROM t */\""),
            (DbDriver::Snowflake, "LIST @my_stage/delete"),
            (DbDriver::Snowflake, "SELECT src:a::string FROM t // delete"),
            (DbDriver::Snowflake, "SELECT 'DELETE' FROM t"),
        ] {
            assert!(read_only_query(text, driver), "{driver:?}: {text}");
        }
        for (driver, text) in [
            (DbDriver::Postgres, "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"),
            (DbDriver::Postgres, "SELECT set_config('x', 'y', true)"),
            (DbDriver::Postgres, "SELECT nextval('s')"),
            (DbDriver::Postgres, "SELECT * INTO t2 FROM t"),
            (DbDriver::Postgres, "UPDATE t SET a = 1"),
            (DbDriver::Postgres, "SELECT 1; SELECT 2"),
            (DbDriver::Postgres, "PRAGMA table_info(items)"),
            (DbDriver::Sqlite, "PRAGMA journal_mode = WAL"),
            (DbDriver::Sqlite, "PRAGMA journal_mode(WAL)"),
            (DbDriver::Sqlite, "PRAGMA foreign_keys = ON"),
            (DbDriver::Sqlite, "PRAGMA user_version = 5"),
            (DbDriver::Sqlite, "PRAGMA query_only = ON"),
            (DbDriver::Sqlite, "PRAGMA writable_schema = ON"),
            (DbDriver::Sqlite, "PRAGMA optimize"),
            (DbDriver::Sqlite, "PRAGMA wal_checkpoint(TRUNCATE)"),
            (DbDriver::Sqlite, "PRAGMA main.journal_mode = WAL"),
            (DbDriver::Sqlite, "PRAGMA journal_mode = WAL; DELETE FROM t"),
            (DbDriver::Mysql, "SELECT 1 /*! ; DELETE FROM t */"),
            (DbDriver::Mysql, "SELECT 1 /*M! DELETE FROM t */"),
            (DbDriver::Mysql, "SELECT /* comment /*! x */ 1 */"),
            (DbDriver::Mysql, "SELECT * FROM t FOR UPDATE"),
            (DbDriver::Snowflake, "select system$cancel_query('x')"),
            (DbDriver::Snowflake, "select * from table(result_scan(last_query_id()))"),
        ] {
            assert!(!read_only_query(text, driver), "{driver:?}: {text}");
        }
        // The legacy cursor path stays as it was for finite paging.
        assert!(cursor_statement("SELECT * FROM t"));
        assert!(!cursor_statement("-- lead\nWITH x AS (SELECT 1) SELECT * FROM x"));
    }

    #[test]
    fn capping_cells_bounds_a_page_and_reports_the_whole_length() {
        let wide = "x".repeat(1_000_000);
        let mut r = rows(vec![vec![Some("short".into()), Some(wide.clone()), None], vec![Some(wide), None, None]]);
        r.cap_cells(100);
        let size: usize = r.rows.iter().flatten().flatten().map(String::len).sum();
        assert_eq!(size, 5 + 100 + 100);
        assert_eq!(
            r.truncated,
            [
                TruncatedCell { row: 0, column: 1, length: 1_000_000, hash: fnv1a_utf16(&"x".repeat(1_000_000)) },
                TruncatedCell { row: 1, column: 0, length: 1_000_000, hash: fnv1a_utf16(&"x".repeat(1_000_000)) }
            ]
        );
        assert_eq!(r.rows[0][0].as_deref(), Some("short"));
        assert_eq!(r.rows[0][2], None);
    }

    #[test]
    fn a_cut_cell_is_hashed_by_its_utf16_units() {
        // Fixed values: the client (`cutCells.ts`) computes the same hash to recognise a value it reads again.
        assert_eq!(fnv1a_utf16(""), 2_166_136_261);
        assert_eq!(fnv1a_utf16("a"), 3_826_002_220);
        assert_eq!(fnv1a_utf16("a😀b"), 2_412_414_209);
        assert_eq!(fnv1a_utf16("日本語日本語"), 2_778_669_755);
        assert_ne!(fnv1a_utf16(&"x".repeat(100)), fnv1a_utf16(&format!("{}y", "x".repeat(99))));
        let mut r = rows(vec![vec![Some("a😀b".into())]]);
        r.cap_cells(2);
        assert_eq!(r.truncated[0].hash, 2_412_414_209);
    }

    #[test]
    fn capping_cells_keeps_values_at_or_under_the_limit_whole() {
        let mut r = rows(vec![vec![Some("abcd".into()), Some("😀😀".into()), Some("ééé".into())]]);
        // 4 units, 4 units (two pairs), 3 units in 6 bytes.
        r.cap_cells(4);
        assert!(r.truncated.is_empty());
        assert_eq!(r.rows[0][1].as_deref(), Some("😀😀"));
        r.cap_cells(3);
        assert_eq!(
            r.truncated,
            [
                TruncatedCell { row: 0, column: 0, length: 4, hash: fnv1a_utf16("abcd") },
                TruncatedCell { row: 0, column: 1, length: 4, hash: fnv1a_utf16("😀😀") }
            ]
        );
        assert_eq!(r.rows[0][2].as_deref(), Some("ééé"));
    }

    #[test]
    fn capping_cells_never_splits_a_character_or_a_surrogate_pair() {
        // "a😀b": units a=1, 😀=2, b=1. A cut inside the pair falls back to before it.
        let mut r = rows(vec![vec![Some("a😀b".into()), Some("日本語日本語".into())]]);
        r.cap_cells(2);
        assert_eq!(r.rows[0][0].as_deref(), Some("a"));
        assert_eq!(r.rows[0][1].as_deref(), Some("日本"));
        assert_eq!(r.truncated[0].length, 4);
        assert_eq!(r.truncated[1].length, 6);
        // What is kept is a prefix of the whole value, measured in UTF-16 units.
        for (cut, whole) in [(&r.rows[0][0], "a😀b"), (&r.rows[0][1], "日本語日本語")] {
            assert!(whole.starts_with(cut.as_deref().unwrap()));
            assert!(cut.as_deref().unwrap().encode_utf16().count() <= 2);
        }
    }

    #[test]
    fn postgres_read_only_guidance_identifies_what_the_pooler_rejected() {
        let rejected = "unsupported startup parameter in options: default_transaction_read_only";
        assert_eq!(postgres_read_only_hint(true, Some("08P01"), rejected), Some(PG_READ_ONLY_HINT));
        let direct = "unsupported startup parameter: default_transaction_read_only";
        assert_eq!(postgres_read_only_hint(true, Some("08P01"), direct), Some(PG_READ_ONLY_HINT));
        let options = postgres_read_only_hint(true, Some("08P01"), "unsupported startup parameter: options").unwrap();
        assert!(options.contains("rejects PostgreSQL startup options"));
        assert_eq!(postgres_read_only_hint(false, Some("08P01"), rejected), None);
        assert_eq!(postgres_read_only_hint(true, Some("28P01"), rejected), None);
        assert_eq!(
            postgres_read_only_hint(true, Some("08P01"), "unsupported startup parameter: extra_float_digits"),
            None
        );
    }

    #[test]
    fn prefer_retries_without_tls_only_after_a_failed_handshake() {
        use std::io;
        // What a server limited to old TLS versions gives: rustls's alert inside the I/O error.
        let alert = rustls::Error::AlertReceived(rustls::AlertDescription::HandshakeFailure);
        assert!(tls_failed(&sqlx::Error::Io(io::Error::new(io::ErrorKind::InvalidData, alert))));
        assert!(tls_failed(&sqlx::Error::Tls("bad config".into())));
        // Unreachable servers, protocol errors and wrong passwords keep their error.
        assert!(!tls_failed(&sqlx::Error::Io(io::ErrorKind::ConnectionRefused.into())));
        assert!(!tls_failed(&sqlx::Error::Io(io::Error::new(io::ErrorKind::InvalidData, "eof"))));
        assert!(!tls_failed(&sqlx::Error::Protocol("OK_Packet too short".into())));
    }

    fn sqlserver_debug(ssl: DbSslMode) -> String {
        let mut config = tiberius::Config::new();
        apply_sqlserver_ssl(&mut config, ssl);
        format!("{config:?}")
    }

    #[test]
    fn sqlserver_disable_does_not_require_tls() {
        let debug = sqlserver_debug(DbSslMode::Disable);
        assert!(debug.contains("encryption: NotSupported"), "{debug}");
        assert!(debug.contains("bypass: false"), "{debug}");
    }

    #[test]
    fn sqlserver_prefer_trusts_the_server_certificate() {
        let debug = sqlserver_debug(DbSslMode::Prefer);
        assert!(debug.contains("encryption: Required"), "{debug}");
        assert!(debug.contains("bypass: true"), "{debug}");
    }

    #[test]
    fn sqlserver_require_keeps_validated_tls() {
        let debug = sqlserver_debug(DbSslMode::Require);
        assert!(debug.contains("encryption: Required"), "{debug}");
        assert!(debug.contains("bypass: false"), "{debug}");
    }

    #[test]
    fn discarded_sqlserver_connections_are_broken() {
        let manager = MssqlConnectionManager(tiberius::Config::new());
        assert!(manager.has_broken(&mut MssqlConnection(None, Context::new(None))));
    }

    #[tokio::test]
    async fn sqlserver_connect_reports_io_errors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = tiberius::Config::new();
        config.host("127.0.0.1");
        config.port(listener.local_addr().unwrap().port());
        drop(listener);
        let result = MssqlConnectionManager(config).connect().await;
        assert!(matches!(result, Err(tiberius::error::Error::Io { .. })));
    }

    #[test]
    fn sqlserver_cells_preserve_values_and_nulls() {
        use std::borrow::Cow;
        use tiberius::time::{Date, DateTime, DateTime2, DateTimeOffset, SmallDateTime, Time};
        use tiberius::{ColumnData as C, ColumnType as T, Uuid, numeric::Numeric};
        let dt = DateTime2::new(Date::new(693_595), Time::new(1234567, 7));
        let cases = [
            (C::U8(Some(255)), "255"),
            (C::I16(Some(-123)), "-123"),
            (C::I32(Some(-456)), "-456"),
            (C::I64(Some(i64::MAX)), "9223372036854775807"),
            (C::F32(Some(1.25)), "1.25"),
            (C::F64(Some(1.25)), "1.25"),
            (C::Bit(Some(true)), "true"),
            (C::String(Some(Cow::Borrowed("hello"))), "hello"),
            (C::Binary(Some(Cow::Borrowed(&[0, 0xAB, 0xFF]))), "0x00ABFF"),
            (
                C::Guid(Some(Uuid::parse_str("ABCDEF01-2345-6789-ABCD-EF0123456789").unwrap())),
                "abcdef01-2345-6789-abcd-ef0123456789",
            ),
            (C::Numeric(Some(Numeric::new_with_scale(-123, 5))), "-0.00123"),
            (C::Numeric(Some(Numeric::new_with_scale(12300, 4))), "1.2300"),
            (
                C::Numeric(Some(Numeric::new_with_scale(10i128.pow(38) - 1, 0))),
                "99999999999999999999999999999999999999",
            ),
            (C::Xml(Some(Cow::Owned(tiberius::xml::XmlData::new("<a/>")))), "<a/>"),
            (C::Date(Some(Date::new(0))), "0001-01-01"),
            (C::Date(Some(Date::new(3_652_058))), "9999-12-31"),
            (C::Time(Some(Time::new(452961234567, 7))), "12:34:56.1234567"),
            (C::DateTime(Some(DateTime::new(-1, 1))), "1899-12-31 00:00:00.003"),
            (C::DateTime(Some(DateTime::new(0, 2))), "1900-01-01 00:00:00.007"),
            (C::SmallDateTime(Some(SmallDateTime::new(0, 754))), "1900-01-01 12:34:00"),
            (C::DateTime2(Some(dt)), "1900-01-01 00:00:00.1234567"),
            (C::DateTimeOffset(Some(DateTimeOffset::new(dt, -60))), "1899-12-31 23:00:00.1234567-01:00"),
            (C::DateTimeOffset(Some(DateTimeOffset::new(dt, 330))), "1900-01-01 05:30:00.1234567+05:30"),
        ];
        for (cell, expected) in cases {
            assert_eq!(tiberius_cell(&cell, T::Null).as_deref(), Some(expected), "{cell:?}");
        }
        for cell in [
            C::U8(None),
            C::I16(None),
            C::I32(None),
            C::I64(None),
            C::F32(None),
            C::F64(None),
            C::Bit(None),
            C::String(None),
            C::Guid(None),
            C::Binary(None),
            C::Numeric(None),
            C::Xml(None),
            C::Date(None),
            C::Time(None),
            C::DateTime(None),
            C::SmallDateTime(None),
            C::DateTime2(None),
            C::DateTimeOffset(None),
        ] {
            assert_eq!(tiberius_cell(&cell, T::Null), None);
        }
        for ty in [T::Money, T::Money4] {
            for (v, expected) in
                [(0.0, "0.0000"), (1.2, "1.2000"), (-123.4567, "-123.4567"), (214748.3647, "214748.3647")]
            {
                assert_eq!(tiberius_cell(&C::F64(Some(v)), ty).as_deref(), Some(expected));
            }
            assert_eq!(tiberius_cell(&C::F64(None), ty), None);
        }
    }

    fn prop(name: &str, value: &str) -> DbProperty {
        DbProperty { name: name.into(), value: value.into() }
    }

    #[test]
    fn postgres_options_become_runtime_parameters() {
        let s = DataSource {
            driver: DbDriver::Postgres,
            read_only: true,
            options: DbOptions {
                default_schema: "app, public".into(),
                time_zone: "Europe/Paris".into(),
                startup_script: "SET work_mem = '64MB'; select 1;".into(),
                ..Default::default()
            },
            properties: vec![prop("statement_timeout", "5s"), prop("application_name", "me"), prop("", "x")],
            ..Default::default()
        };
        let setup = Setup::of(&s).unwrap();
        let names: Vec<_> = setup.params.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["default_transaction_read_only", "search_path", "statement_timeout"]);
        assert_eq!(setup.application_name.as_deref(), Some("me"));
        // Set once connected: sqlx's startup `TimeZone=UTC` would override a startup option (#8792).
        assert_eq!(setup.statements, ["SET TIME ZONE 'Europe/Paris'", "SET work_mem = '64MB'", "select 1"]);
        let with_property = DataSource { properties: vec![prop("TimeZone", "Asia/Shanghai")], ..s };
        assert_eq!(
            Setup::of(&with_property).unwrap().statements,
            ["SET TIME ZONE 'Europe/Paris'", "SET TIME ZONE 'Asia/Shanghai'", "SET work_mem = '64MB'", "select 1"]
        );
    }

    #[test]
    fn mysql_properties_become_session_variables() {
        let s = DataSource {
            driver: DbDriver::Mysql,
            read_only: true,
            properties: vec![
                prop("sql_mode", "ANSI_QUOTES"),
                prop("max_execution_time", "1000"),
                prop("charset", "utf8mb4"),
                prop("connect-timeout", "5"),
            ],
            ..Default::default()
        };
        let setup = Setup::of(&s).unwrap();
        assert_eq!(
            setup.statements,
            [
                "SET SESSION TRANSACTION READ ONLY",
                "SET SESSION sql_mode = 'ANSI_QUOTES'",
                "SET SESSION max_execution_time = 1000"
            ]
        );
        assert_eq!(setup.charset.as_deref(), Some("utf8mb4"));
        assert_eq!(setup.connect_timeout, Some(Duration::from_secs(5)));
        assert!(Setup::of(&DataSource { properties: vec![prop("a; drop", "1")], ..s.clone() }).is_err());
        assert!(Setup::of(&DataSource { properties: vec![prop("connect_timeout", "0")], ..s.clone() }).is_err());
        assert!(Setup::of(&DataSource { properties: vec![prop("connect_timeout", "soon")], ..s }).is_err());
    }

    #[test]
    fn sqlite_properties_become_pragmas() {
        let s = DataSource { properties: vec![prop("cache_size", "-2000")], ..Default::default() };
        assert_eq!(Setup::of(&s).unwrap().params, [("cache_size".to_owned(), "-2000".to_owned())]);
    }

    #[test]
    fn only_bytes_typed_values_are_binary() {
        // (type name as the driver reports it, the driver reads it as text, binary)
        let cases = [
            ("VARBINARY", false, true),
            ("BLOB", false, true),
            ("LONGBLOB", false, true),
            ("BINARY", false, true),
            // MySQL catalog columns (`utf8mb3_bin`) and `utf8mb4_bin` text: flagged BINARY.
            ("VARBINARY", true, false),
            ("BLOB", true, false),
            ("VARCHAR", true, false),
            ("TEXT", true, false),
            ("BYTEA", false, false),
            ("INT", false, false),
        ];
        for (name, text, binary) in cases {
            assert_eq!(binary_type(name, text), binary, "{name} text={text}");
        }
    }

    #[test]
    fn catalog_bytes_are_names_and_grid_bytes_are_hex() {
        // `oi_数据` as MySQL sends it under `character_set_results = binary`.
        let name = "oi_数据".as_bytes().to_vec();
        assert_eq!(bytes_text(name.clone(), Cells::Text), "oi_数据");
        assert_eq!(bytes_text(name, Cells::Display), "oi_数据");
        assert_eq!(bytes_text(vec![0xCA, 0xFE], Cells::Display), "0xCAFE");
        assert_eq!(bytes_text(vec![b'a', 0xFF], Cells::Text), "a\u{FFFD}");
    }

    #[tokio::test]
    async fn read_only_execution_refuses_writes_and_leaves_the_pool_usable() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("read-only.db");
        std::fs::File::create(&file).unwrap();
        let source = DataSource { driver: DbDriver::Sqlite, file: Some(file.into()), ..Default::default() };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let cancel = CancellationToken::new();
        pool.execute("CREATE TABLE t (x INTEGER)", 1, &cancel).await.unwrap();

        let result = pool.execute_read_only("SELECT 1", 1, &cancel).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("1".into())]]);

        let refused = pool.execute_read_only("INSERT INTO t VALUES (1)", 10, &cancel).await.unwrap_err();
        assert_eq!(refused.kind, ErrorKind::InvalidInput);
        assert!(refused.message.to_lowercase().contains("readonly"), "{}", refused.message);

        // The guarded statement changed nothing, and the PRAGMA did not stay on the pool.
        pool.execute("INSERT INTO t VALUES (2)", 1, &cancel).await.unwrap();
        let rows = pool.execute("SELECT x FROM t", 10, &cancel).await.unwrap().rows;
        assert_eq!(rows, vec![vec![Some("2".into())]]);
    }

    #[test]
    fn mysql_quote_modes_that_change_lexing_are_named() {
        assert_eq!(mysql_quote_mode_unsupported("ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES"), None);
        assert_eq!(mysql_quote_mode_unsupported("ANSI_QUOTES,STRICT_TRANS_TABLES"), Some("ANSI_QUOTES"));
        assert_eq!(mysql_quote_mode_unsupported("no_backslash_escapes"), Some("NO_BACKSLASH_ESCAPES"));
        assert_eq!(mysql_quote_mode_unsupported(""), None);
    }

    #[test]
    fn mysql_connection_charsets_that_can_swallow_ascii_are_refused() {
        for safe in ["utf8mb4", "utf8mb3", "utf8", "ascii", "latin1", "binary", "UTF8MB4", " utf8mb4 "] {
            assert!(mysql_charset_is_safe(safe), "{safe}");
        }
        for unsafe_charset in ["gbk", "big5", "sjis", "cp932", "gb18030", "euckr", "ujis", ""] {
            assert!(!mysql_charset_is_safe(unsafe_charset), "{unsafe_charset}");
        }
    }

    #[tokio::test]
    async fn read_only_execution_refuses_a_second_statement() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("read-only-statements.db");
        std::fs::File::create(&file).unwrap();
        let source = DataSource { driver: DbDriver::Sqlite, file: Some(file.into()), ..Default::default() };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let cancel = CancellationToken::new();
        for sql in
            ["SELECT 1; SELECT 2", "SELECT 1; START TRANSACTION READ WRITE; DELETE FROM t", "SELECT 1; DELETE FROM t"]
        {
            let refused = pool.execute_read_only(sql, 1, &cancel).await.unwrap_err();
            assert_eq!(refused.kind, ErrorKind::InvalidInput, "{sql}");
            assert!(refused.message.contains("exactly one statement"), "{sql}: {}", refused.message);
        }
        // One statement with a trailing `;` (and comments) is still one statement.
        let result = pool.execute_read_only("SELECT 1; -- done", 1, &cancel).await.unwrap();
        assert_eq!(result.rows, vec![vec![Some("1".into())]]);
    }

    #[test]
    fn drivers_without_a_read_only_session_are_refused() {
        for driver in [DbDriver::SqlServer, DbDriver::Clickhouse, DbDriver::Snowflake, DbDriver::Jdbc] {
            let error = read_only_unsupported(driver);
            assert_eq!(error.kind, ErrorKind::InvalidInput);
            assert!(error.message.contains(driver_name(driver)), "{}", error.message);
            assert!(error.message.contains("no read-only session"), "{}", error.message);
        }
    }

    fn hex_by_format(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(2 + bytes.len() * 2);
        s.push_str("0x");
        for b in bytes {
            s.push_str(&format!("{b:02X}"));
        }
        s
    }

    #[test]
    fn hex_writes_two_upper_case_digits_per_byte() {
        assert_eq!(hex(&[]), "0x");
        assert_eq!(hex(&[0x00, 0x0A, 0xFF]), "0x000AFF");
        let every: Vec<u8> = (0..=255).collect();
        assert_eq!(hex(&every), hex_by_format(&every));
    }

    #[tokio::test]
    #[ignore = "run for before/after measurements"]
    async fn hex_benchmark() {
        use std::hint::black_box;

        fn median(mut times: Vec<std::time::Duration>) -> f64 {
            times.sort();
            let mid = times.len() / 2;
            (times[(times.len() - 1) / 2] + times[mid]).as_secs_f64() * 500.0
        }

        let data: Vec<u8> = (0..=255).cycle().take(1 << 20).collect();
        for (name, encode) in [("hex_by_format", hex_by_format as fn(&[u8]) -> String), ("hex", hex)] {
            let times = (0..20)
                .map(|_| {
                    let start = Instant::now();
                    black_box(encode(black_box(&data)));
                    start.elapsed()
                })
                .collect();
            println!("1 MiB {name}: {:.2} ms", median(times));
        }

        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("blobs.db");
        std::fs::File::create(&file).unwrap();
        let source = DataSource { driver: DbDriver::Sqlite, file: Some(file.into()), ..Default::default() };
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let cancel = CancellationToken::new();
        pool.execute("CREATE TABLE t (b BLOB)", 1, &cancel).await.unwrap();
        pool.execute(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) \
             INSERT INTO t SELECT randomblob(100000) FROM n",
            1,
            &cancel,
        )
        .await
        .unwrap();
        let mut times = Vec::new();
        for _ in 0..5 {
            let start = Instant::now();
            let page = pool.execute("SELECT b FROM t", 500, &cancel).await.unwrap();
            times.push(start.elapsed());
            assert_eq!(page.rows.len(), 500);
            assert_eq!(page.rows[0][0].as_ref().map(String::len), Some(200_002));
        }
        println!("page 500 x 100 KB: {:.2} ms", median(times));
    }

    /// Speaks enough of the PostgreSQL wire protocol for a checkout (`SHOW search_path`, ping) and
    /// for the cancel statement. No real server: the point is pool slots, not query results.
    async fn fake_postgres(
        mut socket: tokio::net::TcpStream,
        cancel_statements: Arc<AtomicUsize>,
        expected: Option<&[u8]>,
    ) -> std::io::Result<()> {
        socket.set_nodelay(true)?;
        let mut len_buf = [0u8; 4];
        socket.read_exact(&mut len_buf).await?;
        let startup_len = u32::from_be_bytes(len_buf) as usize;
        if !(8..=4096).contains(&startup_len) {
            return Ok(());
        }
        let mut startup = vec![0u8; startup_len - 4];
        socket.read_exact(&mut startup).await?;
        if let Some(expected) = expected {
            socket.write_all(&pg_msg(b'R', &3i32.to_be_bytes())).await?;
            let mut response = vec![0; expected.len() + 6];
            socket.read_exact(&mut response).await?;
            if response != pg_msg(b'p', &[expected, &[0]].concat()) {
                return Err(std::io::Error::other("unexpected mock login"));
            }
        }
        socket.write_all(&pg_startup_ok()).await?;
        socket.flush().await?;
        loop {
            let mut header = [0u8; 5];
            if socket.read_exact(&mut header).await.is_err() {
                return Ok(());
            }
            let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
            if len < 4 {
                return Ok(());
            }
            let mut body = vec![0u8; len - 4];
            if socket.read_exact(&mut body).await.is_err() {
                return Ok(());
            }
            match header[0] {
                b'Q' => {
                    let sql = String::from_utf8_lossy(body.strip_suffix(&[0u8]).unwrap_or(&body));
                    if sql.contains("pg_cancel_backend") {
                        cancel_statements.fetch_add(1, Ordering::SeqCst);
                    }
                    socket.write_all(&pg_text_row("public")).await?;
                    socket.flush().await?;
                }
                b'S' => {
                    socket.write_all(&pg_msg(b'Z', b"I")).await?;
                    socket.flush().await?;
                }
                b'X' => return Ok(()),
                _ => return Ok(()),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn pgpass_logins() {
        // Never mutate the test runner's environment or discover a developer's password file.
        let tmp = tempfile::tempdir().unwrap();
        for custom in [false, true] {
            let home = tmp.path().join(if custom { "custom" } else { "default" });
            std::fs::create_dir(&home).unwrap();
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .env_clear()
                .env("HOME", &home)
                .env("TMPDIR", &home)
                .env("PGHOSTADDR", "192.0.2.1")
                .env("PGSERVICE", "untrusted")
                .env("PGSERVICEFILE", home.join("not-a-service"))
                .env("MOCK_PG_HOME", &home);
            if custom {
                command.env("PGPASSFILE", home.join("fixture"));
            }
            assert!(
                command.args(["--exact", "conn::tests::pgpass_login_child", "--ignored"]).status().unwrap().success()
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "only via pgpass_logins with a private environment"]
    async fn pgpass_login_child() {
        use crate::{DbManager, DbSsh, DbSshAuth};
        use std::os::unix::fs::PermissionsExt;
        let root = PathBuf::from(std::env::var_os("MOCK_PG_HOME").expect("isolated child"));
        assert_eq!(std::env::home_dir().as_deref(), Some(root.as_path()));
        let default = root.join(".pgpass");
        let file = std::env::var_os("PGPASSFILE").map(PathBuf::from).unwrap_or_else(|| default.clone());
        assert_eq!(file.parent(), Some(root.as_path()));
        std::fs::File::create_new(&default).unwrap();
        if file != default {
            std::fs::File::create_new(&file).unwrap();
        }
        let write = |path: &Path, text: &str| {
            std::fs::write(path, text).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
        };
        write(&default, "*:*:*:*:fallback");
        ide_ssh::secrets::testing::use_memory_store();
        let trusted = Arc::new(AtomicBool::new(false));
        let manager = |project: &str| {
            DbManager::new(
                root.join(project),
                root.join("unused"),
                root.join("history"),
                Arc::new(ide_ssh::SshManager::with_files(
                    root.join("ssh"),
                    ide_ssh::SshFiles {
                        config: Some(root.join("alias-fixture")),
                        known_hosts: root.join("unused-hosts"),
                    },
                )),
            )
            .with_project_trust(trusted.clone())
            .with_global_sources(root.join("app"))
            .with_local_external_tunnels(true)
        };
        let db = manager("project");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut source = DataSource {
            id: "pg".into(),
            name: "sample".into(),
            driver: DbDriver::Postgres,
            auth: DbAuth::Pgpass,
            user: "reader".into(),
            database: "a:b".into(),
            host: "127.0.0.1".into(),
            port: Some(port),
            ssl: DbSslMode::Disable,
            ..Default::default()
        };
        assert!(db.approve_pgpass(&source, None).await.is_err());
        trusted.store(true, Ordering::Release);
        assert!(db.test(&source, None, None).await.is_err());
        db.approve_pgpass(&source, None).await.unwrap();
        db.save_sources(vec![source.clone()]).await.unwrap();
        assert_eq!(db.source("pg").unwrap().auth, DbAuth::Pgpass);
        assert!(db.pool("pg:other").await.is_err());
        assert!(manager("other").test(&source, None, None).await.is_err());
        let mut edited = source.clone();
        edited.user.push('x');
        assert!(db.test(&edited, None, None).await.is_err());
        edited = source.clone();
        edited.port = Some(port.wrapping_add(1));
        assert!(db.authorized_pgpass(&edited, None).await.is_err());
        edited = source.clone();
        edited.host = "other.invalid".into();
        assert!(db.authorized_pgpass(&edited, None).await.is_err());
        edited = source.clone();
        edited.properties.push(DbProperty { name: "passfile".into(), value: "ignored".into() });
        assert!(db.approve_pgpass(&edited, None).await.is_err());
        edited = source.clone();
        edited.url_only = true;
        edited.url = "postgres://127.0.0.1/other?host=other.invalid".into();
        assert!(db.approve_pgpass(&edited, None).await.is_err());
        edited = source.clone();
        edited.host = "*".into();
        assert!(db.approve_pgpass(&edited, None).await.is_err());
        edited = source.clone();
        edited.ssh = Some(DbSsh {
            enabled: true,
            host: "jump.invalid".into(),
            user: "proxy".into(),
            auth: DbSshAuth::Password,
            ..Default::default()
        });
        assert!(db.test_tunnel(&edited, None).await.is_err());
        let mut ssh = edited.clone();
        ssh.id = "routed".into();
        ssh.host = "db.invalid".into();
        ssh.port = None;
        db.approve_pgpass(&ssh, Some("jump.invalid")).await.unwrap();
        write(&file, r"db.invalid:5432:a\:b:reader:routed");
        let login = db.authorized_pgpass(&ssh, None).await.unwrap().unwrap();
        assert!(login.password().await.is_ok_and(|value| value.as_str() == "routed"));
        let mut changed = ssh.clone();
        let hop = changed.ssh.as_mut().unwrap();
        hop.auth = DbSshAuth::KeyPair;
        hop.port = Some(2222);
        hop.user = "updated".into();
        changed.options.startup_script = "SELECT 1".into();
        changed.read_only = true;
        changed.ssl = DbSslMode::VerifyCa;
        assert!(db.authorized_pgpass(&changed, None).await.is_ok());
        changed.ssl_ca_file = root.join("fixture-ca").display().to_string();
        changed.ssl_cert_file = root.join("fixture-cert").display().to_string();
        changed.ssl_key_file = root.join("fixture-key").display().to_string();
        changed.ssh.as_mut().unwrap().key_file = root.join("fixture-identity").display().to_string();
        assert!(db.authorized_pgpass(&changed, None).await.is_err());
        db.approve_pgpass(&changed, Some("jump.invalid")).await.unwrap();
        assert!(db.authorized_pgpass(&changed, None).await.is_ok());
        changed.ssl_key_file.push_str("-other");
        assert!(db.authorized_pgpass(&changed, None).await.is_err());
        let mut config = ide_core::remote_settings::SshConfiguration {
            id: "shared-hop".into(),
            host: "jump.invalid".into(),
            auth: DbSshAuth::KeyPair,
            ..Default::default()
        };
        db.ssh.set_configs(vec![config.clone()]);
        let mut saved = ssh.clone();
        saved.ssh.as_mut().unwrap().config = config.id.clone();
        saved.ssh.as_mut().unwrap().host = "unused.invalid".into();
        assert!(db.authorized_pgpass(&saved, None).await.is_ok());
        let aliases = root.join("alias-fixture");
        write(&aliases, "Host fixture\n  HostName jump.invalid\n");
        config.host = "fixture".into();
        config.auth = DbSshAuth::OpenSsh;
        db.ssh.set_configs(vec![config.clone()]);
        assert_eq!(db.pgpass_review(&saved).await.unwrap(), (Some("jump.invalid".into()), true, true));
        write(&aliases, "Host fixture\n  HostName 127.0.0.1\n");
        assert!(db.approve_pgpass(&saved, Some("jump.invalid")).await.is_err());
        let target = ide_ssh::SshTarget { port: Some(port), ..ide_ssh::SshTarget::from(&config) };
        let denied = db.ssh.connect_to("fixture", &target, None, Some(login.as_ref())).await.err().unwrap();
        assert!(denied.message.contains("changed SSH destination"));
        trusted.store(false, Ordering::Release);
        let revoked = ide_ssh::session::DestinationReview::check_host(login.as_ref(), "jump.invalid").await;
        assert!(revoked.is_err());
        trusted.store(true, Ordering::Release);
        config.host = "other.invalid".into();
        db.ssh.set_configs(vec![config]);
        assert!(db.authorized_pgpass(&saved, None).await.is_err());
        assert!(db.test_tunnel(&saved, None).await.is_err());
        saved.ssh.as_mut().unwrap().config = "missing".into();
        assert!(db.authorized_pgpass(&saved, None).await.is_err());
        ssh.ssh.as_mut().unwrap().host = "changed.invalid".into();
        assert!(db.authorized_pgpass(&ssh, None).await.is_err());
        let mut shared = source.clone();
        shared.id = "shared".into();
        shared.global = true;
        db.approve_pgpass(&shared, None).await.unwrap();
        db.save_sources(vec![source.clone(), shared.clone()]).await.unwrap();
        let other = manager("other");
        assert!(other.authorized_pgpass(&other.source("shared").unwrap(), None).await.is_ok());
        shared.global = false;
        assert!(other.authorized_pgpass(&shared, None).await.is_err());
        write(&file, "*:*:other:*:decoy");
        let error = db.test(&source, None, None).await.unwrap_err();
        assert!(!error.message.contains("decoy") && !error.message.contains("fallback"));
        assert!(!serde_json::to_string(&db.sources().unwrap()).unwrap().contains("decoy"));
        write(&file, &format!("# ignored\nmalformed\n127.0.0.1:{port}:a\\:b:reader:first\\:part\\\\end\n*:*:*:*:last"));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(db.pool("pg").await.is_err());
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), listener.accept()).await.is_err());
        let server = tokio::spawn(async move {
            for expected in [b"first:part\\end".as_slice(), b"second", b"third", b"manual"] {
                let (socket, _) = listener.accept().await.unwrap();
                tokio::spawn(fake_postgres(socket, Arc::default(), Some(expected)));
            }
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let len = socket.read_u32().await.unwrap();
                socket.read_exact(&mut vec![0; len as usize - 4]).await.unwrap();
                socket.write_all(&pg_msg(b'E', b"SFATAL\0C28P01\0Mauthentication failed\0\0")).await.unwrap();
            }
        });
        source.options.startup_script = "SELECT 1".into();
        assert!(db.test(&source, None, None).await.is_ok());
        write(&file, "*:*:*:reader:second");
        let pool = db.pool("pg").await.unwrap();
        let mut changed = source.clone();
        changed.host = "other.invalid".into();
        crate::source::save(&root.join("project"), &[changed]).unwrap();
        assert!(db.pool("pg").await.is_err());
        crate::source::save(&root.join("project"), std::slice::from_ref(&source)).unwrap();
        use crate::tools::{DbDumpContent, DbDumpFormat, DbDumpStatements, DbPgDumpOptions, DbPsqlOptions, DbToolJob};
        let script = root.join("fixture.sql");
        let dump = "--\n-- PostgreSQL database dump\n--\n\n\\restrict DumpKey\n\n\
                    COPY public.items (id) FROM stdin;\n42\n\\.\n\
                    --\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict DumpKey\n\n";
        std::fs::write(&script, dump).unwrap();
        let jobs = [
            DbToolJob::PgDump {
                file: root.join("out.sql").display().to_string(),
                options: DbPgDumpOptions {
                    format: DbDumpFormat::Plain,
                    statements: DbDumpStatements::Copy,
                    content: DbDumpContent::All,
                    schemas: vec![],
                    tables: vec![],
                    exclude_tables: vec![],
                    clean: false,
                    if_exists: false,
                    create: false,
                    no_owner: false,
                    no_privileges: false,
                    jobs: 1,
                },
            },
            DbToolJob::Psql {
                file: script.display().to_string(),
                options: DbPsqlOptions { single_transaction: false, stop_on_error: false },
            },
        ];
        for (i, job) in jobs.iter().enumerate() {
            let program = root.join(job.tool().program());
            // Only status codes cross the mock process boundary.
            write(
                &program,
                r#"#!/bin/sh
[ -z "$PGHOSTADDR$PGSERVICE$PGSERVICEFILE$PGPASSFILE" ] || exit 10
case "$*" in *"$PGPASSWORD"*) exit 11;; esac
case "$*" in *--host=127.0.0.1*--username=reader*--dbname=a:b*) ;; *) exit 12;; esac
case "$0" in
  */pg_dump) [ "$PGPASSWORD" = tool0 ] || exit 13 ;;
  */psql) [ "$PGPASSWORD" = tool1 ] || exit 14
          case "$*" in *--command=*restrict*--no-psqlrc*--file=-*) ;; *) exit 15;; esac
          while IFS= read -r line; do
            case "$line" in
              *restrict*|*connect*) exit 16 ;;
              42) row=1 ;;
              '\.') end=1 ;;
            esac
          done
          [ "$row$end" = 11 ] || exit 17 ;;
esac
echo finished
"#,
            );
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
            let cancel = CancellationToken::new();
            write(&file, &format!("127.0.0.1:{port}:a\\:b:reader:tool{i}"));
            assert!(!db.tool_preview("pg", &program, job).unwrap().contains(&format!("tool{i}")));
            let mut output = Vec::new();
            let code = db.run_tool("pg", &program, job, &cancel, |lines| output.extend(lines)).await.unwrap();
            assert_eq!(code, Some(0));
            assert!(output.is_empty());
            let local = root.join("project").join(job.tool().program());
            std::fs::copy(&program, &local).unwrap();
            assert!(db.run_tool("pg", &local, job, &cancel, |_| {}).await.is_err());
            assert!(db.run_tool("pg", Path::new(job.tool().program()), job, &cancel, |_| {}).await.is_err());
            let alias = root.join("links").join(job.tool().program());
            std::fs::create_dir_all(alias.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&local, &alias).unwrap();
            assert!(db.run_tool("pg", &alias, job, &cancel, |_| {}).await.is_err());
            let mut redirected = source.clone();
            redirected.host = "unreviewed.invalid".into();
            crate::source::save(&root.join("project"), &[redirected]).unwrap();
            assert!(db.run_tool("pg", &program, job, &cancel, |_| {}).await.is_err());
            crate::source::save(&root.join("project"), std::slice::from_ref(&source)).unwrap();
            write(&file, "*:*:other:*:decoy");
            assert!(db.run_tool("pg", &program, job, &cancel, |_| {}).await.is_err());
            assert!(db.run_tool("pg:other", &program, job, &cancel, |_| {}).await.is_err());
            write(&file, "*:*:*:*:unused");
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(db.run_tool("pg", &program, job, &cancel, |_| {}).await.is_err());
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
            trusted.store(false, Ordering::Release);
            assert!(db.run_tool("pg", &program, job, &cancel, |_| {}).await.is_err());
            trusted.store(true, Ordering::Release);
        }
        write(&file, "*:*:*:*:third");
        let Pool::Postgres(pg) = pool.as_ref() else { unreachable!() };
        assert!(pg.inner.dedicated_connection().await.is_ok());
        assert!(!serde_json::to_string(&db.sources().unwrap()).unwrap().contains("third"));
        trusted.store(false, Ordering::Release);
        assert!(db.pool("pg").await.is_err());
        assert!(pg.inner.dedicated_connection().await.is_err());
        trusted.store(true, Ordering::Release);
        db.disconnect("pg").await;
        source.auth = DbAuth::UserPassword;
        assert!(db.test(&source, Some("manual".into()), None).await.is_ok());
        let rejected = db.test(&source, Some("manual".into()), None).await.unwrap_err();
        assert!(!rejected.message.contains("PostgreSQL password file"));
        let missing = db.test(&source, None, None).await.unwrap_err();
        assert!(missing.message.contains("PostgreSQL password file"));
        server.await.unwrap();
    }

    fn pg_msg(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(5 + body.len());
        out.push(tag);
        out.extend_from_slice(&(body.len() as u32 + 4).to_be_bytes());
        out.extend_from_slice(body);
        out
    }

    fn pg_startup_ok() -> Vec<u8> {
        let mut key = [0u8; 8];
        key[..4].copy_from_slice(&1u32.to_be_bytes());
        key[4..].copy_from_slice(&1u32.to_be_bytes());
        let mut out = pg_msg(b'R', &0i32.to_be_bytes());
        out.extend(pg_msg(b'K', &key));
        out.extend(pg_msg(b'Z', b"I"));
        out
    }

    fn pg_text_row(value: &str) -> Vec<u8> {
        pg_text_rows(&[value])
    }

    fn pg_text_rows(values: &[&str]) -> Vec<u8> {
        let mut desc = Vec::new();
        desc.extend_from_slice(&1u16.to_be_bytes());
        desc.extend_from_slice(b"result\0");
        desc.extend_from_slice(&0u32.to_be_bytes());
        desc.extend_from_slice(&0i16.to_be_bytes());
        desc.extend_from_slice(&25u32.to_be_bytes());
        desc.extend_from_slice(&(-1i16).to_be_bytes());
        desc.extend_from_slice(&(-1i32).to_be_bytes());
        desc.extend_from_slice(&0i16.to_be_bytes());
        let mut out = pg_msg(b'T', &desc);
        for value in values {
            let mut row = Vec::new();
            row.extend_from_slice(&1u16.to_be_bytes());
            row.extend_from_slice(&(value.len() as i32).to_be_bytes());
            row.extend_from_slice(value.as_bytes());
            out.extend(pg_msg(b'D', &row));
        }
        out.extend(pg_msg(b'C', b"SELECT 1\0"));
        out.extend(pg_msg(b'Z', b"I"));
        out
    }

    fn pg_command_ok() -> Vec<u8> {
        let mut out = pg_msg(b'C', b"SET\0");
        out.extend(pg_msg(b'Z', b"I"));
        out
    }

    /// A MySQL server that accepts any login and answers every query, passing its text on.
    /// With `broken_tls` it offers TLS and fails the handshake.
    async fn fake_mysql(
        mut socket: tokio::net::TcpStream,
        queries: tokio::sync::mpsc::UnboundedSender<String>,
        broken_tls: bool,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        fn packet(sequence: u8, body: &[u8]) -> Vec<u8> {
            let mut out = (body.len() as u32).to_le_bytes()[..3].to_vec();
            out.push(sequence);
            out.extend_from_slice(body);
            out
        }
        async fn read(socket: &mut tokio::net::TcpStream) -> std::io::Result<Vec<u8>> {
            let len = socket.read_u32_le().await? & 0xff_ffff;
            let mut body = vec![0; len as usize];
            socket.read_exact(&mut body).await?;
            Ok(body)
        }
        const OK: &[u8] = &[0, 0, 0, 2, 0, 0, 0];
        const EOF: &[u8] = &[0xfe, 0, 0, 2, 0];

        // PROTOCOL_41, SECURE_CONNECTION and PLUGIN_AUTH.
        let mut hello = b"\x0a5.7.25-OceanBase-v3.2.4.7\0\x01\0\0\x0012345678\0\x00\x82\x2d\x02\0\x08\0\x15".to_vec();
        hello[b"\x0a5.7.25-OceanBase-v3.2.4.7\0\x01\0\0\x0012345678\0\x00".len()] |= if broken_tls { 0x08 } else { 0 };
        hello.extend([0; 10]);
        hello.extend(b"123456789012\0mysql_native_password\0");
        socket.write_all(&packet(0, &hello)).await.unwrap();
        // The request for TLS is the login packet without its user name.
        if read(&mut socket).await.unwrap().len() == 32 {
            let _ = socket.write_all(b"no TLS here").await;
            // Closed with the ClientHello unread, Windows resets the connection and the answer is lost.
            let _ = socket.read_to_end(&mut Vec::new()).await;
            return;
        }
        socket.write_all(&packet(2, OK)).await.unwrap();
        while let Ok(command) = read(&mut socket).await {
            let query = String::from_utf8_lossy(&command[1..]).into_owned();
            let reply = if query == "SELECT DATABASE()" {
                let column = b"\x03def\0\0\0\x0aDATABASE()\0\x0c\x2d\0\0\x01\0\0\xfd\0\0\0\0\0";
                let null_row: &[u8] = &[0xfb];
                [&[1][..], column, EOF, null_row, EOF]
                    .iter()
                    .enumerate()
                    .flat_map(|(i, body)| packet(i as u8 + 1, body))
                    .collect()
            } else {
                packet(1, OK)
            };
            let _ = queries.send(query);
            if socket.write_all(&reply).await.is_err() {
                return;
            }
        }
    }

    #[tokio::test]
    async fn a_connection_that_lost_tls_says_so() {
        let port = |broken_tls| async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    tokio::spawn(fake_mysql(socket, tokio::sync::mpsc::unbounded_channel().0, broken_tls));
                }
            });
            port
        };
        let connect = |port, ssl| async move {
            let source = DataSource {
                driver: DbDriver::Mysql,
                host: "127.0.0.1".into(),
                port: Some(port),
                user: "root".into(),
                ssl,
                ..Default::default()
            };
            Pool::connect(&source, None, None).await
        };
        let broken = port(true).await;
        assert!(connect(broken, DbSslMode::Prefer).await.unwrap().tls_dropped());
        assert!(!connect(broken, DbSslMode::Disable).await.unwrap().tls_dropped());
        assert!(connect(broken, DbSslMode::Require).await.is_err());
        assert!(!connect(port(false).await, DbSslMode::Prefer).await.unwrap().tls_dropped());
    }

    // OceanBase has no `SET a = b, NAMES c` (#14428).
    #[tokio::test]
    async fn mysql_names_are_a_statement_of_their_own() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (sender, mut queries) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(fake_mysql(socket, sender.clone(), false));
            }
        });
        let source = DataSource {
            driver: DbDriver::Mysql,
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "root".into(),
            ssl: DbSslMode::Disable,
            ..Default::default()
        };
        let _pool = Pool::connect(&source, None, None).await.unwrap();
        let mut sent = Vec::new();
        while let Ok(query) = queries.try_recv() {
            sent.push(query);
        }
        assert_eq!(sent, ["SET time_zone='+00:00';", "SET NAMES utf8mb4", "SELECT DATABASE()"]);
        assert_eq!(mysql_names(Some("latin1"), Some("latin1_bin")), "SET NAMES latin1 COLLATE latin1_bin");
    }

    /// Every pool slot is checked out. Cancel must open its own connection (`dedicated_connection`)
    /// and return without waiting out `connection_timeout` on `Pool::get` / `Held::acquire`.
    #[tokio::test]
    async fn cancel_query_does_not_take_a_pool_slot_when_every_slot_is_held() {
        use tokio::net::TcpListener;

        const SLOTS: u32 = 2;
        // Long enough that a checkout blocked on a full pool fails the bound below.
        let blocked_for = Duration::from_secs(3);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let opened = Arc::new(AtomicUsize::new(0));
        let cancel_statements = Arc::new(AtomicUsize::new(0));
        let opened_task = Arc::clone(&opened);
        let cancel_task = Arc::clone(&cancel_statements);
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else { return };
                opened_task.fetch_add(1, Ordering::SeqCst);
                let cancel_statements = Arc::clone(&cancel_task);
                tokio::spawn(async move {
                    let _ = fake_postgres(socket, cancel_statements, None).await;
                });
            }
        });
        tokio::task::yield_now().await;

        let manager = PgManager {
            options: PostgresOptions {
                pgpass: None,
                connection: PgConnectOptions::new_without_pgpass()
                    .host("127.0.0.1")
                    .port(port)
                    .username("postgres")
                    .database("postgres")
                    .ssl_mode(PgSslMode::Disable),
                read_only: PgReadOnly::Off,
                local_settings: Arc::<[String]>::from([]),
            },
            init: Arc::new(Vec::new()),
            timeout: blocked_for,
        };
        let inner = Bb8Pool::builder()
            .max_size(SLOTS)
            .connection_timeout(blocked_for)
            .retry_connection(false)
            .build_unchecked(manager);
        let pool = Pool::Postgres(ServerPool {
            inner,
            transaction_read_only: false,
            tls_dropped: false,
            closed: AtomicBool::new(false),
        });
        let mut held = Vec::with_capacity(SLOTS as usize);
        for _ in 0..SLOTS {
            held.push(Held::acquire(&pool).await.unwrap_or_else(|e| panic!("checkout: {e}")));
        }
        assert_eq!(opened.load(Ordering::SeqCst), SLOTS as usize, "filling the pool opened one connection per slot");

        let started = Instant::now();
        pool.cancel_query("SELECT pg_cancel_backend(1)".into()).await;
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(1),
            "cancel waited {elapsed:?}; checking out a pooled connection blocks until the {blocked_for:?} timeout"
        );
        assert_eq!(
            opened.load(Ordering::SeqCst),
            SLOTS as usize + 1,
            "cancel must open a dedicated connection and not a pooled one"
        );
        assert_eq!(
            cancel_statements.load(Ordering::SeqCst),
            1,
            "the cancel statement never reached a connection outside the pool"
        );
        let Pool::Postgres(server) = &pool else { unreachable!("postgres pool") };
        let state = server.inner.state();
        assert_eq!(state.connections, SLOTS, "the dedicated connection took a pool slot");
        assert_eq!(state.idle_connections, 0, "a held slot was returned while cancel ran");
        drop(held);
    }

    /// Fake PostgreSQL that can leave a first page unread: a query tagged `undrained_page`
    /// returns more rows than the page, and every accepted socket is counted.
    async fn fake_postgres_pages(
        mut socket: tokio::net::TcpStream,
        fail_restore: Option<Arc<AtomicBool>>,
    ) -> std::io::Result<()> {
        let mut committed = false;
        socket.set_nodelay(true)?;
        let mut len_buf = [0u8; 4];
        socket.read_exact(&mut len_buf).await?;
        let startup_len = u32::from_be_bytes(len_buf) as usize;
        if !(8..=4096).contains(&startup_len) {
            return Ok(());
        }
        let mut startup = vec![0u8; startup_len - 4];
        socket.read_exact(&mut startup).await?;
        socket.write_all(&pg_startup_ok()).await?;
        socket.flush().await?;
        loop {
            let mut header = [0u8; 5];
            if socket.read_exact(&mut header).await.is_err() {
                return Ok(());
            }
            let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
            if len < 4 {
                return Ok(());
            }
            let mut body = vec![0u8; len - 4];
            if socket.read_exact(&mut body).await.is_err() {
                return Ok(());
            }
            match header[0] {
                b'Q' => {
                    let sql = String::from_utf8_lossy(body.strip_suffix(&[0u8]).unwrap_or(&body));
                    let reply = if sql.contains("undrained_page") {
                        pg_text_rows(&["keep", "leftover-a", "leftover-b", "leftover-c"])
                    } else if sql == "COMMIT" {
                        committed = true;
                        let mut reply = pg_msg(b'C', b"COMMIT\0");
                        reply.extend(pg_msg(b'Z', b"I"));
                        reply
                    } else if committed
                        && sql.starts_with("SET search_path")
                        && let Some(failed) = &fail_restore
                    {
                        failed.store(true, Ordering::SeqCst);
                        committed = false;
                        let mut reply = pg_msg(b'E', b"SERROR\0C42501\0Mcannot restore search_path\0\0");
                        reply.extend(pg_msg(b'Z', b"I"));
                        reply
                    } else if sql.to_ascii_uppercase().contains("SHOW SEARCH_PATH") {
                        pg_text_row("public")
                    } else if sql.to_ascii_uppercase().starts_with("SET ") {
                        pg_command_ok()
                    } else {
                        pg_text_row("1")
                    };
                    socket.write_all(&reply).await?;
                    socket.flush().await?;
                }
                b'S' => {
                    socket.write_all(&pg_msg(b'Z', b"I")).await?;
                    socket.flush().await?;
                }
                b'X' => return Ok(()),
                _ => return Ok(()),
            }
        }
    }

    async fn postgres_page_pool(fail_restore: Option<Arc<AtomicBool>>) -> (Pool, Arc<AtomicUsize>, u16) {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let opened = Arc::new(AtomicUsize::new(0));
        let opened_task = Arc::clone(&opened);
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else { return };
                opened_task.fetch_add(1, Ordering::SeqCst);
                let fail_restore = fail_restore.clone();
                tokio::spawn(async move {
                    let _ = fake_postgres_pages(socket, fail_restore).await;
                });
            }
        });
        tokio::task::yield_now().await;

        let manager = PgManager {
            options: PostgresOptions {
                pgpass: None,
                connection: PgConnectOptions::new_without_pgpass()
                    .host("127.0.0.1")
                    .port(port)
                    .username("postgres")
                    .database("postgres")
                    .ssl_mode(PgSslMode::Disable),
                read_only: PgReadOnly::Off,
                local_settings: Arc::<[String]>::from([]),
            },
            init: Arc::new(Vec::new()),
            timeout: Duration::from_secs(5),
        };
        let inner = Bb8Pool::builder().max_size(1).connection_timeout(Duration::from_secs(5)).build_unchecked(manager);
        (
            Pool::Postgres(ServerPool {
                inner,
                transaction_read_only: false,
                tls_dropped: false,
                closed: AtomicBool::new(false),
            }),
            opened,
            port,
        )
    }

    #[tokio::test]
    async fn commit_survives_search_path_restore_failure_and_discards_the_connection() -> IdeResult<()> {
        let failed = Arc::new(AtomicBool::new(false));
        let (pool, opened, _) = postgres_page_pool(Some(failed.clone())).await;
        let session = crate::manual_session::ManualSession::default();
        let capacity = Arc::new(tokio::sync::Semaphore::new(1));
        let cancel = CancellationToken::new();
        session.execute(&pool, &capacity, "SELECT 1", 0, 1, &cancel, None).await?;
        assert_eq!(opened.load(Ordering::SeqCst), 1);
        let outcome = session.finish(true).await;
        assert!(failed.load(Ordering::SeqCst), "expected SET search_path after COMMIT");
        let next = pool.execute("SELECT 1", 1, &cancel).await?;
        assert_eq!(next.rows, [[Some("1".into())]]);
        assert_eq!(opened.load(Ordering::SeqCst), 2);
        assert_eq!(outcome?, DbTransactionOutcome::Committed);
        Ok(())
    }

    /// After a first page is left unread, the ordinary pool must not hand that connection
    /// to the next borrower (leftover rows or a protocol error from the previous stream).
    #[tokio::test]
    async fn undrained_first_page_is_not_reused_by_the_ordinary_pool() {
        let (pool, opened, port) = postgres_page_pool(None).await;
        let cancel = CancellationToken::new();
        let first = pool.execute_from("SELECT 'undrained_page'", 0, 1, &cancel).await.expect("first page");
        assert_eq!(first.rows, vec![vec![Some("keep".into())]]);
        assert!(first.has_more);
        assert_eq!(opened.load(Ordering::SeqCst), 1, "the first page opened one connection");

        let next = pool.execute("SELECT 1", 1, &cancel).await.expect("next query");
        assert_eq!(next.rows, vec![vec![Some("1".into())]], "next query saw leftover rows: {:?}", next.rows);
        assert_eq!(opened.load(Ordering::SeqCst), 2, "the undrained connection was returned to the pool and reused");

        // Selected-schema path in `DbManager::run_paged`: schema applied, then the same pool release.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
        let db = crate::DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
        db.save_sources(vec![DataSource {
            id: "p".into(),
            name: "postgres".into(),
            driver: DbDriver::Postgres,
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "postgres".into(),
            ssl: DbSslMode::Disable,
            ..Default::default()
        }])
        .await
        .unwrap();
        db.set_password("p", Some(String::new()), false).await.unwrap();
        let page =
            db.execute_from("p", "SELECT 'undrained_page'", 0, 1, &cancel, Some("app")).await.expect("schema page");
        assert_eq!(page.rows, vec![vec![Some("keep".into())]]);
        assert!(page.has_more);
        let opened_after_page = opened.load(Ordering::SeqCst);
        let after_schema = db.execute("p", "SELECT 1", 1, &cancel).await.expect("query after schema page");
        assert_eq!(
            after_schema.rows,
            vec![vec![Some("1".into())]],
            "schema path saw leftover rows: {:?}",
            after_schema.rows
        );
        assert_eq!(
            opened.load(Ordering::SeqCst),
            opened_after_page + 1,
            "the selected-schema path returned an undrained connection to the pool"
        );
    }
}

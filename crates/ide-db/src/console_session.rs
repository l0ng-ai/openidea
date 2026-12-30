//! The connection a SQL console keeps in auto-commit mode.
//!
//! Plain queries and changes run on any connection of the pool. The first statement that leaves
//! something on its connection (a transaction, a temporary table, a setting) opens the console's
//! own one, which then runs everything the console runs until the console is released.

use crate::conn::{Held, Pool, leading_word};
use crate::source::DbDriver;
use crate::{QueryResult, split};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

/// Consoles of one target that can keep a connection, beside those of the pool.
pub(crate) const MAX_SESSIONS: u32 = 4;

/// The words `sql` starts with, up to the first other token. Comments are skipped.
fn words(sql: &str, driver: DbDriver) -> impl Iterator<Item = &str> {
    let mut at = 0;
    std::iter::from_fn(move || {
        at = split::skip_ws_and_comments(sql, at, driver);
        let rest = &sql[at..];
        let word = &rest[..rest.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(rest.len())];
        at += word.len();
        (!word.is_empty()).then_some(word)
    })
}

/// `Some(true)`: `sql` opens a transaction, `Some(false)`: it ends the open one.
fn transaction_control(sql: &str, driver: DbDriver) -> Option<bool> {
    let mut rest = sql;
    let first = leading_word(&mut rest).to_ascii_uppercase();
    let options = rest;
    let second = leading_word(&mut rest).to_ascii_uppercase();
    match first.as_str() {
        // A block, not a transaction.
        "BEGIN" if driver == DbDriver::Oracle => None,
        "BEGIN" if driver == DbDriver::SqlServer => second.starts_with("TRAN").then_some(true),
        "BEGIN" | "SAVEPOINT" => Some(true),
        "START" if second == "TRANSACTION" => Some(true),
        "SET" if matches!(second.as_str(), "AUTOCOMMIT" | "IMPLICIT_TRANSACTIONS") => Some(true),
        "COMMIT" | "END" | "ABORT" => Some(false),
        "ROLLBACK" if !words(options, driver).any(|word| word.eq_ignore_ascii_case("TO")) => Some(false),
        _ => None,
    }
}

fn statements(sql: &str, driver: DbDriver) -> Vec<String> {
    // The `;` in the body of a routine or trigger ends none of its creator's statements.
    if sql.contains(';') && !leading_word(&mut &*sql).eq_ignore_ascii_case("CREATE") {
        split::split(sql, driver).into_iter().map(|s| s.text).collect()
    } else {
        vec![sql.to_owned()]
    }
}

pub(crate) fn opens_transaction(sql: &str, driver: DbDriver) -> bool {
    statements(sql, driver).iter().any(|sql| transaction_control(sql, driver) == Some(true))
}

/// Whether `sql` leaves no transaction open. `AND CHAIN` opens the next one at once.
pub(crate) fn ends_transaction(sql: &str, driver: DbDriver) -> bool {
    let chained = |sql: &str| {
        let mut options = sql;
        leading_word(&mut options);
        let words: Vec<_> = words(options, driver).collect();
        words.windows(2).any(|pair| pair[0].eq_ignore_ascii_case("AND") && pair[1].eq_ignore_ascii_case("CHAIN"))
    };
    statements(sql, driver)
        .iter()
        .filter_map(|sql| transaction_control(sql, driver).map(|opens| opens || chained(sql)))
        .next_back()
        == Some(false)
}

/// Whether `sql` ends a transaction somewhere, also when it then fails.
pub(crate) fn may_end_transaction(sql: &str, driver: DbDriver) -> bool {
    statements(sql, driver).iter().any(|sql| transaction_control(sql, driver) == Some(false))
}

/// Whether a later statement of the console depends on `sql` having run on its connection.
/// Unknown statements do.
fn needs_session(sql: &str, driver: DbDriver) -> bool {
    statements(sql, driver).iter().any(|sql| {
        let mut rest = sql.as_str();
        let mut first = leading_word(&mut rest);
        while first.is_empty()
            && let Some(inner) = rest.strip_prefix('(')
        {
            rest = inner;
            first = leading_word(&mut rest);
        }
        let first = first.to_ascii_uppercase();
        let words = || rest.split_whitespace().map(str::to_ascii_uppercase);
        match first.as_str() {
            "SELECT" | "WITH" | "VALUES" | "TABLE" | "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "MERGE" => {
                let text = rest.to_ascii_uppercase();
                let into = words().any(|word| word == "INTO");
                ["SET_CONFIG", "ADVISORY_LOCK", "GET_LOCK", ":="].iter().any(|state| text.contains(state))
                    || (into && words().any(|word| is_temporary(&word, driver)))
            }
            "CREATE" => words().take(4).any(|word| is_temporary(&word, driver)),
            "ALTER" => words().next().is_some_and(|word| word == "SESSION"),
            "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC" | "DROP" | "TRUNCATE" | "RENAME" | "COMMENT" | "GRANT"
            | "REVOKE" | "ANALYZE" | "VACUUM" | "REINDEX" | "OPTIMIZE" | "COMMIT" | "END" | "ABORT" | "ROLLBACK" => {
                false
            }
            _ => true,
        }
    })
}

fn is_temporary(word: &str, driver: DbDriver) -> bool {
    matches!(word, "TEMP" | "TEMPORARY")
        || (driver == DbDriver::SqlServer
            && word.starts_with(['#', '['])
            && word.trim_start_matches('[').starts_with('#'))
}

struct Open {
    connection: Held,
    _permit: OwnedSemaphorePermit,
    /// The console's schema the connection was last put in. Reapplied only when the console picks
    /// another one, so a `USE` or `SET search_path` of the user stays.
    schema: Option<String>,
    transaction: bool,
    /// The schema was set inside the open transaction, whose rollback may restore the one before.
    schema_in_transaction: bool,
}

impl Open {
    async fn new(pool: &Pool, capacity: &Arc<Semaphore>, schema: Option<&str>) -> IdeResult<Self> {
        let permit = capacity.clone().try_acquire_owned().map_err(|_| {
            IdeError::unavailable(format!(
                "{MAX_SESSIONS} consoles already keep a session on this data source. Close one of them and its results, then run the statement again."
            ))
        })?;
        let mut connection = Held::acquire_own(pool).await?;
        connection.apply_context(schema).await?;
        Ok(Self {
            connection,
            _permit: permit,
            schema: schema.map(str::to_owned),
            transaction: false,
            schema_in_transaction: false,
        })
    }

    async fn run(
        &mut self,
        pool: &Pool,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
    ) -> IdeResult<QueryResult> {
        let driver = pool.driver();
        // A failed transaction refuses everything but its end, switching the schema included.
        if self.schema.as_deref() != schema && transaction_control(statement, driver) != Some(false) {
            self.connection.apply_context(schema).await?;
            self.schema = schema.map(str::to_owned);
            self.schema_in_transaction = self.transaction;
        }
        let result = self.connection.execute_from(pool, statement, skip, max_rows, cancel).await?;
        for control in statements(statement, driver).iter().filter_map(|sql| transaction_control(sql, driver)) {
            self.transaction = control;
        }
        if !self.transaction && std::mem::take(&mut self.schema_in_transaction) {
            self.connection.apply_context(self.schema.as_deref()).await?;
        }
        Ok(result)
    }

    async fn close(mut self) {
        if self.transaction {
            let _ = tokio::time::timeout(Duration::from_secs(5), self.connection.finish_manual(false)).await;
        }
        self.connection.discard().await;
    }
}

#[derive(Default)]
struct Slot {
    open: Option<Open>,
    /// The connection ended inside a transaction, so the statements that follow must not commit on their own.
    lost_transaction: bool,
}

#[derive(Default)]
pub(super) struct ConsoleSession {
    slot: AsyncMutex<Slot>,
    retired: CancellationToken,
}

impl ConsoleSession {
    /// Runs `statement` on the console's connection; `None` when it has none and needs none.
    /// `pinned`: a script's, which every statement needs.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute(
        &self,
        pool: &Pool,
        capacity: &Arc<Semaphore>,
        statement: &str,
        skip: usize,
        max_rows: usize,
        request: &CancellationToken,
        schema: Option<&str>,
        pinned: bool,
        force_cursor: bool,
    ) -> IdeResult<Option<QueryResult>> {
        let cancel = self.retired.child_token();
        let mut slot = tokio::select! {
            biased;
            () = request.cancelled() => return Err(IdeError::cancelled()),
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            slot = self.slot.lock() => slot,
        };
        if std::mem::take(&mut slot.lost_transaction) {
            return Err(IdeError::new(
                ErrorKind::OutOfSync,
                "The console's connection was closed and its open transaction rolled back. Run the statement again to start over in a new session.",
            ));
        }
        let schema = schema.filter(|s| !s.is_empty());
        let driver = pool.driver();
        // A verified SQLite metadata PRAGMA reads on a pooled cursor while the console holds no
        // session. The finite-paging path keeps opening a session for PRAGMA as before.
        let pooled_pragma = force_cursor && crate::conn::sqlite_read_only_pragma(statement);
        // All-rows chunks need the pooled cursor path; never run the statement on a console
        // session first and only then discover it cannot continue there.
        if force_cursor && (pinned || slot.open.is_some() || (needs_session(statement, driver) && !pooled_pragma)) {
            return Err(IdeError::invalid(
                "All rows cannot continue in a console session. Use a finite page or close the session.",
            ));
        }
        if slot.open.is_none() {
            if !pinned && (!needs_session(statement, driver) || pooled_pragma) {
                return Ok(None);
            }
            slot.open = Some(tokio::select! {
                biased;
                () = request.cancelled() => return Err(IdeError::cancelled()),
                () = cancel.cancelled() => return Err(IdeError::cancelled()),
                open = Open::new(pool, capacity, schema) => open?,
            });
        }
        let open = slot.open.as_mut().expect("opened above");
        let result = {
            let execute = open.run(pool, statement, skip, max_rows, &cancel, schema);
            tokio::pin!(execute);
            tokio::select! {
                biased;
                () = request.cancelled() => {
                    cancel.cancel();
                    execute.await
                }
                result = &mut execute => result,
            }
        };
        let cancelled = cancel.is_cancelled();
        if cancelled || (result.is_err() && !open.connection.is_alive().await) {
            let open = slot.open.take().expect("opened above");
            slot.lost_transaction = open.transaction;
            open.connection.discard().await;
        }
        if cancelled {
            return Err(IdeError::cancelled());
        }
        result.map(Some)
    }

    /// Stops a running statement, rolls back and closes the connection.
    pub(super) async fn retire(&self) {
        self.retired.cancel();
        let open = self.slot.lock().await.open.take();
        if let Some(open) = open {
            open.close().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statements_that_leave_something_on_their_connection_need_a_session() {
        use DbDriver::{Mysql, Oracle, Postgres, SqlServer, Sqlite};
        for (driver, sql) in [
            (Sqlite, "/* note */ BEGIN"),
            (Sqlite, "PRAGMA foreign_keys = ON"),
            (Sqlite, "ATTACH 'other.db' AS other"),
            (Postgres, "SET work_mem = '64MB'"),
            (Postgres, "CREATE TEMP TABLE t (id int)"),
            (Postgres, "create local temporary table t (id int)"),
            (Postgres, "SELECT * INTO TEMP t FROM u"),
            (Postgres, "SELECT pg_advisory_lock(1)"),
            (Postgres, "INSERT INTO t VALUES (1); BEGIN"),
            (Mysql, "USE shop"),
            (Mysql, "SELECT @n := 1"),
            (Mysql, "LOCK TABLES t WRITE"),
            (SqlServer, "BEGIN TRAN"),
            (SqlServer, "CREATE TABLE #work (id int)"),
            (SqlServer, "SELECT * INTO #work FROM t"),
            (Oracle, "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'"),
        ] {
            assert!(needs_session(sql, driver), "{sql}");
        }
        for (driver, sql) in [
            (Postgres, "SELECT temp FROM weather"),
            (Postgres, "-- all\n(SELECT 1) UNION (SELECT 2)"),
            (Postgres, "WITH x AS (SELECT 1) SELECT * FROM x"),
            (Postgres, "INSERT INTO t VALUES ('a;b')"),
            (Postgres, "CREATE TABLE t (temp int)"),
            (Postgres, "ALTER TABLE t ADD c int"),
            (Postgres, "ROLLBACK"),
            (Sqlite, "DELETE FROM t; DELETE FROM u"),
            (Mysql, "SHOW TABLES"),
        ] {
            assert!(!needs_session(sql, driver), "{sql}");
        }
    }

    #[test]
    fn a_transaction_ends_unless_another_follows() {
        for sql in [
            "rollback;",
            "COMMIT",
            "END",
            "commit and no chain",
            "INSERT INTO t VALUES (1); COMMIT;",
            "-- back to the start\nROLLBACK",
            "rollback -- back to start",
            "/* commit and chain */ COMMIT",
        ] {
            assert!(ends_transaction(sql, DbDriver::Postgres), "{sql}");
        }
        for sql in [
            "ROLLBACK TO s",
            "ROLLBACK /* only */ TO s",
            "COMMIT AND CHAIN;",
            "COMMIT AND -- again\n CHAIN",
            "ROLLBACK; BEGIN",
            "SELECT 'rollback'",
            "INSERT INTO t VALUES (1)",
        ] {
            assert!(!ends_transaction(sql, DbDriver::Postgres), "{sql}");
        }
    }

    #[test]
    fn blocks_and_partial_rollbacks_do_not_change_the_transaction() {
        assert_eq!(transaction_control("BEGIN NULL; END;", DbDriver::Oracle), None);
        assert_eq!(transaction_control("BEGIN TRY SELECT 1 END TRY", DbDriver::SqlServer), None);
        assert_eq!(transaction_control("rollback to savepoint s", DbDriver::Postgres), None);
        assert_eq!(transaction_control("-- done\nROLLBACK", DbDriver::Mysql), Some(false));
        assert_eq!(transaction_control("START TRANSACTION", DbDriver::Mysql), Some(true));
        assert!(opens_transaction("DELETE FROM t; BEGIN", DbDriver::Sqlite));
        assert!(!opens_transaction("SELECT 'BEGIN; x'", DbDriver::Sqlite));
    }
}

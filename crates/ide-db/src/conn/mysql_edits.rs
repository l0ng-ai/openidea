//! One transaction per table-editor submission, including MySQL-compatible
//! endpoints that acknowledge START TRANSACTION without SERVER_STATUS_IN_TRANS.
use super::{DbDriver, IdeError, IdeResult, MySqlConnection, MysqlHandle, begin_statement, db_err};

pub(super) async fn submit(handle: &mut MysqlHandle, statements: &[(String, bool)]) -> IdeResult<u64> {
    if statements.is_empty() {
        return Ok(0);
    }
    // Only return a socket to the pool after a confirmed commit. Cancellation
    // or loss of a response drops it without replaying any part of the batch.
    let mut conn = handle.conn.take().expect("live connection");

    // As in the manual console, require the server to acknowledge START on
    // this socket. A proxy can defer routing (and IN_TRANS) until the first DML.
    // A SAVEPOINT or session probe here can abort such a connection.
    sqlx::raw_sql(begin_statement(DbDriver::Mysql)).execute(&mut conn).await.map_err(db_err)?;
    let total = match apply(&mut conn, statements).await {
        Ok(n) => n,
        Err((mut error, mismatch)) => {
            match sqlx::raw_sql("ROLLBACK").execute(&mut conn).await {
                Ok(_) if mismatch => error.message.push_str("; nothing was saved"),
                Ok(_) => {}
                Err(rollback) => {
                    error.message = format!(
                        "{}. MySQL ROLLBACK was not confirmed. Refresh the table before retrying. {}",
                        error.message,
                        db_err(rollback).message
                    );
                }
            }
            return Err(error);
        }
    };
    sqlx::raw_sql("COMMIT").execute(&mut conn).await.map_err(|error| {
        let mut e = db_err(error);
        e.message = format!("MySQL COMMIT was not confirmed. Refresh the table before retrying. {}", e.message);
        e
    })?;
    handle.conn = Some(conn);
    Ok(total)
}

/// The rows the batch changed, or its error and whether a row count did not match.
async fn apply(conn: &mut MySqlConnection, statements: &[(String, bool)]) -> Result<u64, (IdeError, bool)> {
    let mut total = 0;
    for (sql, expect_one) in statements {
        // sqlx negotiates CLIENT_FOUND_ROWS, so a matched row with unchanged values counts.
        let n = sqlx::raw_sql(sqlx::AssertSqlSafe(sql.clone()))
            .execute(&mut *conn)
            .await
            .map_err(|e| (db_err(e), false))?
            .rows_affected();
        if *expect_one && n != 1 {
            return Err((IdeError::invalid(format!("{sql}: expected to change 1 row, changed {n}")), true));
        }
        total += n;
    }
    Ok(total)
}

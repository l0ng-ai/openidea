use crate::console_session::{ConsoleSession, MAX_SESSIONS, ends_transaction, may_end_transaction};
use crate::source::DbDriver;
use crate::{ConsoleId, Held, Pool, QueryResult};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DbTransactionOutcome {
    Committed,
    RolledBack,
    NoTransaction,
}

pub(super) type Session = Arc<ManualSession>;
type ConsoleKey = (String, String);

struct Transaction {
    connection: Held,
    /// False after a typed `COMMIT` or `ROLLBACK`, until the next statement. The connection stays
    /// for its temporary tables and settings.
    open: bool,
    _permit: Option<OwnedSemaphorePermit>,
}

impl Transaction {
    async fn acquire(pool: &Pool, capacity: &Arc<Semaphore>) -> IdeResult<Self> {
        let permit = if matches!(pool, Pool::Postgres(_)) {
            Some(capacity.clone().try_acquire_owned().map_err(|_| {
                IdeError::unavailable("PostgreSQL manual transactions are using the available slots. Commit or roll back an open transaction.")
            })?)
        } else {
            None
        };
        Ok(Self { connection: Held::acquire(pool).await?, open: false, _permit: permit })
    }

    async fn begin(&mut self, driver: DbDriver) -> IdeResult<()> {
        self.connection.begin_manual(driver).await?;
        self.open = true;
        Ok(())
    }

    async fn finish(&mut self, commit: bool) -> IdeResult<DbTransactionOutcome> {
        if self.open {
            let outcome = self.connection.finish_manual(commit).await?;
            self.open = false;
            Ok(outcome)
        } else {
            Ok(DbTransactionOutcome::NoTransaction)
        }
    }

    /// Whether `statement`, which ran, ended the transaction.
    async fn ended_by(&mut self, statement: &str, driver: DbDriver) -> bool {
        ends_transaction(statement, driver) && !self.connection.in_nested_transaction().await
    }

    /// Returns the connection, whose transaction is over, to the pool.
    async fn release(mut self) -> IdeResult<()> {
        let restored = self.connection.restore_default().await;
        if restored.is_err() {
            self.connection.discard().await;
        }
        restored
    }
}

#[derive(Default)]
pub(super) struct ManualSession {
    transaction: AsyncMutex<Option<Transaction>>,
    retired: CancellationToken,
}

impl ManualSession {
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
    ) -> IdeResult<QueryResult> {
        let cancel = self.retired.child_token();
        let mut held = tokio::select! {
            biased;
            () = request.cancelled() => return Err(IdeError::cancelled()),
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            held = self.transaction.lock() => held,
        };
        let execute = async {
            if pool.transaction_read_only() {
                // Own the connection while applying the guard so a dropped call cannot return an open transaction.
                let mut tx = match held.take() {
                    Some(tx) => tx,
                    None => {
                        let mut tx = Transaction::acquire(pool, capacity).await?;
                        tx.begin(pool.driver()).await?;
                        tx
                    }
                };
                let result = async {
                    tx.connection.apply_context(schema).await?;
                    tx.connection.execute_from(pool, statement, skip, max_rows, &cancel).await
                }
                .await;
                if result.is_ok() {
                    *held = Some(tx);
                } else if cancel.is_cancelled() || tx.finish(false).await.is_err() {
                    tx.connection.discard().await;
                }
                return result;
            }
            if held.is_none() {
                *held = Some(Transaction::acquire(pool, capacity).await?);
            }
            let tx = held.as_mut().expect("acquired above");
            if !tx.open {
                let begun = async {
                    tx.connection.apply_context(schema).await?;
                    tx.begin(pool.driver()).await
                }
                .await;
                if let Err(error) = begun {
                    held.take().expect("acquired above").connection.discard().await;
                    return Err(error);
                }
            }
            let tx = held.as_mut().expect("acquired above");
            let conn = &mut tx.connection;
            // A failed PostgreSQL transaction refuses the schema too, but it still takes the
            // `ROLLBACK TO SAVEPOINT` that recovers it. The next statement sets the schema again.
            if let Err(error) = conn.apply_context(schema).await
                && !error.message.starts_with("[25P02]")
            {
                return Err(error);
            }
            let result = conn.execute_from(pool, statement, skip, max_rows, &cancel).await;
            if cancel.is_cancelled() {
                held.take().expect("opened above").connection.discard().await;
                return Err(IdeError::cancelled());
            }
            if result.is_ok() {
                tx.open = !tx.ended_by(statement, pool.driver()).await;
            } else if pool.driver() == DbDriver::Postgres
                && may_end_transaction(statement, pool.driver())
                // PostgreSQL ends the transaction of a COMMIT that fails (a deferred constraint), and
                // one that failed otherwise can only be rolled back.
                && tx.finish(false).await.is_err()
            {
                held.take().expect("opened above").connection.discard().await;
            }
            result
        };
        tokio::pin!(execute);
        tokio::select! {
            biased;
            () = request.cancelled() => {
                cancel.cancel();
                execute.await
            }
            result = &mut execute => result,
        }
    }

    pub(super) async fn finish(&self, commit: bool) -> IdeResult<DbTransactionOutcome> {
        let mut held = self.transaction.lock().await;
        if commit && self.retired.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Some(mut tx) = held.take() else { return Ok(DbTransactionOutcome::NoTransaction) };
        let outcome = tx.finish(commit).await;
        if let Err(error) = outcome {
            // Snowflake targets share the same server session, so keep the failed transaction to be ended again.
            if matches!(tx.connection, Held::Snowflake(..)) {
                *held = Some(tx);
            } else {
                tx.connection.discard().await;
            }
            return Err(error);
        }
        if let Err(error) = tx.connection.restore_default().await {
            tx.connection.discard().await;
            if !commit {
                return Err(error);
            }
            tracing::warn!("could not restore the default schema after transaction completion: {}", error.message);
        }
        outcome
    }

    pub(super) async fn rollback_and_release(&self) -> IdeResult<()> {
        let transaction = self.transaction.lock().await.take();
        let Some(mut tx) = transaction else { return Ok(()) };
        if let Err(error) = tx.finish(false).await {
            tx.connection.discard().await;
            return Err(error);
        }
        tx.release().await
    }

    async fn retire(&self) -> IdeResult<()> {
        self.retired.cancel();
        self.rollback_and_release().await
    }
}

pub(super) struct ConsoleTransactions {
    sessions: Mutex<HashMap<ConsoleKey, Session>>,
    /// Consoles in auto-commit mode.
    auto: Mutex<HashMap<ConsoleKey, Arc<ConsoleSession>>>,
    closed: CancellationToken,
    /// The four-slot pool also serves ordinary work and one retained result cursor.
    pub(super) capacity: Arc<Semaphore>,
    auto_capacity: Arc<Semaphore>,
}

impl Default for ConsoleTransactions {
    fn default() -> Self {
        Self {
            sessions: Mutex::default(),
            auto: Mutex::default(),
            closed: CancellationToken::new(),
            capacity: Arc::new(Semaphore::new(2)),
            auto_capacity: Arc::new(Semaphore::new(MAX_SESSIONS as usize)),
        }
    }
}

fn key(console: ConsoleId<'_>) -> ConsoleKey {
    (console.window.to_owned(), console.path.to_owned())
}

impl ConsoleTransactions {
    pub(super) fn session(&self, console: ConsoleId<'_>) -> Option<Session> {
        self.sessions.lock().get(&key(console)).cloned()
    }

    pub(super) fn enable(&self, console: ConsoleId<'_>) -> IdeResult<bool> {
        let mut sessions = self.sessions.lock();
        if self.closed.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match sessions.entry(key(console)) {
            std::collections::hash_map::Entry::Occupied(_) => Ok(false),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Session::default());
                Ok(true)
            }
        }
    }

    /// Runs `statement` in the console's session; `None` when it has none and needs none.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_auto(
        &self,
        console: ConsoleId<'_>,
        pool: &Pool,
        statement: &str,
        skip: usize,
        max_rows: usize,
        cancel: &CancellationToken,
        schema: Option<&str>,
        force_cursor: bool,
    ) -> IdeResult<Option<QueryResult>> {
        let session = {
            let mut auto = self.auto.lock();
            if self.closed.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            auto.entry(key(console)).or_default().clone()
        };
        // Boxed: the connect inside would double the size of every statement's future.
        Box::pin(session.execute(
            pool,
            &self.auto_capacity,
            statement,
            skip,
            max_rows,
            cancel,
            schema,
            console.script,
            force_cursor,
        ))
        .await
    }

    pub(super) async fn release_auto(&self, console: ConsoleId<'_>) {
        let session = self.auto.lock().remove(&key(console));
        if let Some(session) = session {
            session.retire().await;
        }
    }

    pub(super) async fn release_all_auto(&self) {
        let sessions = std::mem::take(&mut *self.auto.lock());
        futures::future::join_all(sessions.values().map(|session| session.retire())).await;
    }

    pub(super) async fn release(&self, console: ConsoleId<'_>) -> IdeResult<()> {
        self.release_auto(console).await;
        let session = self.sessions.lock().remove(&key(console));
        if let Some(session) = session {
            session.retire().await?;
        }
        Ok(())
    }

    pub(super) async fn close(&self) {
        let sessions = {
            let mut sessions = self.sessions.lock();
            self.closed.cancel();
            std::mem::take(&mut *sessions)
        };
        for session in sessions.values() {
            session.retired.cancel();
        }
        for session in sessions.into_values() {
            let _ = session.rollback_and_release().await;
        }
        self.release_all_auto().await;
    }
}

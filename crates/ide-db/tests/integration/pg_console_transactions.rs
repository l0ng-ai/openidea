use ide_core::{CancellationToken, IdeResult, error::ErrorKind};
use ide_db::{ConsoleId, DataSource, DbDriver, DbManager, DbTransactionOutcome, QueryResult};
use std::sync::Arc;
use std::time::Duration;

const TARGET: &str = "fixture";
const A: ConsoleId<'static> = ConsoleId::new("main", "a.sql");
const B: ConsoleId<'static> = ConsoleId::new("main", "b.sql");
const C: ConsoleId<'static> = ConsoleId::new("other", "a.sql");

async fn run(db: &DbManager, console: ConsoleId<'_>, sql: &str, token: &CancellationToken) -> IdeResult<QueryResult> {
    // Boxed: a long test with every query's future inline overflows its thread's stack in debug builds.
    Box::pin(db.execute_in_console(TARGET, sql, 0, 10, token, Some("public"), Some(console))).await
}

async fn fixture() -> IdeResult<(tempfile::TempDir, DbManager)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let ssh = Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.into(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: TARGET.into(),
        name: "Local PostgreSQL".into(),
        driver: DbDriver::Postgres,
        host: "127.0.0.1".into(),
        port: Some(std::env::var("OPENIDEA_PG_CONSOLE_PORT").expect("disposable fixture port").parse().unwrap()),
        user: "console_fixture".into(),
        database: "console_fixture".into(),
        ..Default::default()
    }])
    .await?;
    Ok((dir, db))
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_transactions_have_independent_commit_stop_and_release() -> IdeResult<()> {
    let (_dir, db) = fixture().await?;
    let cancel = CancellationToken::new();
    let observer = db.pool(TARGET).await?;
    db.execute(TARGET, "CREATE TABLE public.console_tx (id int PRIMARY KEY)", 0, &cancel).await?;
    for console in [A, B, C] {
        assert!(db.set_postgres_console_manual(TARGET, console, true).await?);
        assert!(!db.set_postgres_console_manual(TARGET, console, true).await?);
    }
    run(&db, A, "INSERT INTO public.console_tx VALUES (1)", &cancel).await?;
    let status = "SELECT pg_backend_pid(), txid_current(), count(*) FROM public.console_tx";
    let a = run(&db, A, status, &cancel).await?.rows;
    let b = run(&db, B, status, &cancel).await?.rows;
    assert_ne!(a[0][0], b[0][0]);
    assert_ne!(a[0][1], b[0][1]);
    assert_eq!(a[0][2].as_deref(), Some("1"));
    assert_eq!(b[0][2].as_deref(), Some("0"));
    let error = run(&db, C, "SELECT 1", &cancel).await.unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unavailable);
    assert!(error.message.contains("Commit or roll back"));
    let rows = "SELECT id FROM public.console_tx ORDER BY id";
    assert!(observer.rows(rows, 10).await?.is_empty());
    run(&db, B, "INSERT INTO public.console_tx VALUES (2)", &cancel).await?;
    db.finish_postgres_console_transaction(TARGET, B, true).await?;
    assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())]]);
    db.release_target_console(A, Some("other-target")).await?;
    let retained =
        db.read_console_row(TARGET, rows, 0, &cancel, Some("public"), Some(A.expecting_manual(Some(true)))).await?;
    assert_eq!(retained.rows, [[Some("1".into())]]);
    let a_after_b = run(&db, A, status, &cancel).await?.rows;
    assert_eq!(&a_after_b[0][..2], &a[0][..2]);
    assert_eq!(a_after_b[0][2].as_deref(), Some("2"));
    println!("Separate backend/transaction IDs: A {:?}, B {:?}; observer sees only B's committed row", a[0], b[0]);

    run(&db, B, "INSERT INTO public.console_tx VALUES (3)", &cancel).await?;
    let stop = CancellationToken::new();
    let slow = "SELECT pg_sleep(8) AS scoped_manual_a";
    let mut a_slow = std::pin::pin!(run(&db, A, slow, &stop));
    let active = async {
        loop {
            let rows = observer.rows(
                "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query = 'SELECT pg_sleep(8) AS scoped_manual_a'",
                1,
            ).await?;
            if !rows.is_empty() {
                return IdeResult::Ok(());
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    };
    tokio::select! {
        result = &mut a_slow => panic!("A ended before observer saw it: {result:?}"),
        observed = tokio::time::timeout(Duration::from_secs(3), active) => observed.expect("A reached PostgreSQL")?,
    }
    let waiting = CancellationToken::new();
    let still_running = async {
        let (waited, ()) = tokio::join!(run(&db, A, "SELECT 1", &waiting), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            waiting.cancel();
        });
        assert_eq!(waited.unwrap_err().kind, ErrorKind::Cancelled);
        let b = run(&db, B, rows, &cancel).await?;
        assert_eq!(b.rows, [[Some("2".into())], [Some("3".into())]]);
        IdeResult::Ok(())
    };
    tokio::select! {
        result = &mut a_slow => panic!("A ended before B finished: {result:?}"),
        result = tokio::time::timeout(Duration::from_secs(2), still_running) => result.expect("B did not wait for A")?,
    }
    stop.cancel();
    let error = tokio::time::timeout(Duration::from_secs(4), &mut a_slow).await.expect("A stopped").unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);
    assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())]]);
    db.finish_postgres_console_transaction(TARGET, B, true).await?;
    assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())], [Some("3".into())]]);

    run(&db, A, "INSERT INTO public.console_tx VALUES (4)", &cancel).await?;
    db.release_console(A).await?;
    let stale = run(&db, A.expecting_manual(Some(true)), "INSERT INTO public.console_tx VALUES (5)", &cancel)
        .await
        .unwrap_err();
    assert_eq!(stale.kind, ErrorKind::OutOfSync);
    let stale_commit = db.finish_postgres_console_transaction(TARGET, A, true).await.unwrap_err();
    assert_eq!(stale_commit.kind, ErrorKind::OutOfSync);
    assert_eq!(run(&db, C, rows, &cancel).await?.rows, [[Some("2".into())], [Some("3".into())]]);
    db.finish_postgres_console_transaction(TARGET, C, false).await?;

    // A typed end, also of a failed transaction: what follows still waits for Commit.
    for end in ["rollback;", "COMMIT", "-- back to the start\nROLLBACK"] {
        run(&db, C, "SELECT * FROM public.no_such_table", &cancel).await.unwrap_err();
        run(&db, C, end, &cancel).await?;
        run(&db, C, "INSERT INTO public.console_tx VALUES (100)", &cancel).await?;
        assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())], [Some("3".into())]], "{end}");
        db.finish_postgres_console_transaction(TARGET, C, false).await?;
        assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())], [Some("3".into())]], "{end}");
    }
    // A failed statement that may change the schema has it set again, which a failed transaction refuses.
    let ddl = "ALTER TABLE public.no_such_table ADD c int";
    run(&db, C, "SAVEPOINT s", &cancel).await?;
    let error = run(&db, C, ddl, &cancel).await.unwrap_err();
    assert!(error.message.starts_with("[42P01]"), "{error:?}");
    let error = run(&db, C, "SELECT 1", &cancel).await.unwrap_err();
    assert!(error.message.starts_with("[25P02]"), "{error:?}");
    run(&db, C, "ROLLBACK TO SAVEPOINT s", &cancel).await?;
    assert_eq!(run(&db, C, "SELECT current_schema()", &cancel).await?.rows, [[Some("public".into())]]);
    run(&db, C, ddl, &cancel).await.unwrap_err();
    run(&db, C, "ROLLBACK", &cancel).await?;
    // The connection stays, with its temporary tables.
    run(&db, C, "CREATE TEMP TABLE kept (id int)", &cancel).await?;
    run(&db, C, "COMMIT", &cancel).await?;
    run(&db, C, "INSERT INTO kept VALUES (1)", &cancel).await?;
    // A COMMIT that fails ends it too.
    let deferred =
        "ALTER TABLE public.console_tx ADD ref int REFERENCES public.console_tx DEFERRABLE INITIALLY DEFERRED";
    db.finish_postgres_console_transaction(TARGET, C, false).await?;
    observer.rows(deferred, 1).await?;
    run(&db, C, "INSERT INTO public.console_tx VALUES (100, 999)", &cancel).await?;
    run(&db, C, "COMMIT", &cancel).await.unwrap_err();
    run(&db, C, "INSERT INTO public.console_tx VALUES (100)", &cancel).await?;
    assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())], [Some("3".into())]]);
    db.finish_postgres_console_transaction(TARGET, C, false).await?;
    assert_eq!(observer.rows(rows, 10).await?, [[Some("2".into())], [Some("3".into())]]);
    db.disconnect(TARGET).await;
    println!(
        "Stop A rolled back only A. B committed afterward, and releasing A rolled back its next transaction and freed a slot."
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_commit_after_failed_commit_reports_no_transaction() -> IdeResult<()> {
    let (_dir, db) = fixture().await?;
    let cancel = CancellationToken::new();
    let observer = db.pool(TARGET).await?;
    db.execute(
        TARGET,
        "CREATE TABLE public.console_deferred (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)",
        0,
        &cancel,
    )
    .await?;
    db.set_postgres_console_manual(TARGET, A, true).await?;
    run(&db, A, "INSERT INTO public.console_deferred VALUES (1), (1)", &cancel).await?;
    let first = db.finish_postgres_console_transaction(TARGET, A, true).await.unwrap_err();
    assert!(first.message.contains("[23505]"), "{first:?}");
    let second = db.finish_postgres_console_transaction(TARGET, A, true).await?;
    assert!(observer.rows("SELECT id FROM public.console_deferred", 10).await?.is_empty());
    db.execute(TARGET, "DROP TABLE public.console_deferred", 0, &cancel).await?;
    db.disconnect(TARGET).await;
    assert_eq!(second, DbTransactionOutcome::NoTransaction);
    Ok(())
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_commit_rolls_back_an_aborted_transaction() -> IdeResult<()> {
    let (_dir, db) = fixture().await?;
    let cancel = CancellationToken::new();
    let observer = db.pool(TARGET).await?;
    db.execute(TARGET, "CREATE TABLE public.console_aborted (id int)", 0, &cancel).await?;
    db.set_postgres_console_manual(TARGET, A, true).await?;
    run(&db, A, "DROP TABLE public.console_aborted", &cancel).await?;
    let error = run(&db, A, "SELECT * FROM missing", &cancel).await.unwrap_err();
    assert!(error.message.contains("[42P01]"), "{error:?}");
    let outcome = db.finish_postgres_console_transaction(TARGET, A, true).await?;
    let rows = "SELECT id FROM public.console_aborted";
    assert!(observer.rows(rows, 10).await?.is_empty());
    run(&db, A, "INSERT INTO public.console_aborted VALUES (1)", &cancel).await?;
    assert!(observer.rows(rows, 10).await?.is_empty());
    db.finish_postgres_console_transaction(TARGET, A, false).await?;
    db.execute(TARGET, "DROP TABLE public.console_aborted", 0, &cancel).await?;
    db.disconnect(TARGET).await;
    assert_eq!(outcome, DbTransactionOutcome::RolledBack);
    Ok(())
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_commit_after_rollback_to_savepoint_preserves_the_insert() -> IdeResult<()> {
    let (_dir, db) = fixture().await?;
    let cancel = CancellationToken::new();
    let observer = db.pool(TARGET).await?;
    db.execute(TARGET, "CREATE TABLE public.console_savepoint (id int)", 0, &cancel).await?;
    db.set_postgres_console_manual(TARGET, A, true).await?;
    run(&db, A, "INSERT INTO public.console_savepoint VALUES (1)", &cancel).await?;
    run(&db, A, "SAVEPOINT s", &cancel).await?;
    let error = run(&db, A, "SELECT * FROM missing", &cancel).await.unwrap_err();
    assert!(error.message.contains("[42P01]"), "{error:?}");
    run(&db, A, "ROLLBACK TO SAVEPOINT s", &cancel).await?;
    let outcome = db.finish_postgres_console_transaction(TARGET, A, true).await?;
    assert_eq!(outcome, DbTransactionOutcome::Committed);
    assert_eq!(observer.rows("SELECT id FROM public.console_savepoint", 10).await?, [[Some("1".into())]]);
    db.execute(TARGET, "DROP TABLE public.console_savepoint", 0, &cancel).await?;
    db.disconnect(TARGET).await;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_commit_reports_division_by_zero_beyond_the_page_limit() -> IdeResult<()> {
    let (_dir, db) = fixture().await?;
    let cancel = CancellationToken::new();
    db.set_postgres_console_manual(TARGET, A, true).await?;
    let page = run(&db, A, "SELECT 1/(20-n) FROM generate_series(1,20) n", &cancel).await?;
    assert_eq!(page.rows.len(), 10);
    assert!(page.has_more);
    let error = db.finish_postgres_console_transaction(TARGET, A, true).await.unwrap_err();
    assert!(error.message.contains("[22012]"), "{error:?}");
    db.disconnect(TARGET).await;
    Ok(())
}

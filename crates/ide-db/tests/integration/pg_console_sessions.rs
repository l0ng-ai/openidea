use ide_core::{CancellationToken, IdeResult, error::ErrorKind};
use ide_db::{ConsoleId, DataSource, DbDriver, DbManager, QueryResult};
use std::sync::Arc;
use std::time::Duration;

const TARGET: &str = "fixture";
const A: ConsoleId<'static> = ConsoleId::new("main", "a.sql");
const B: ConsoleId<'static> = ConsoleId::new("main", "b.sql");
const ROWS: &str = "SELECT id FROM public.console_session ORDER BY id";

async fn run_in(db: &DbManager, console: ConsoleId<'_>, sql: &str, schema: &str) -> IdeResult<QueryResult> {
    let cancel = CancellationToken::new();
    // Boxed: one test awaiting this many statements inline overflows a debug build's stack.
    Box::pin(db.execute_in_console(TARGET, sql, 0, 10, &cancel, Some(schema), Some(console))).await
}

async fn run(db: &DbManager, console: ConsoleId<'_>, sql: &str) -> IdeResult<QueryResult> {
    run_in(db, console, sql, "public").await
}

async fn value(db: &DbManager, console: ConsoleId<'_>, sql: &str) -> IdeResult<String> {
    Ok(run(db, console, sql).await?.rows[0][0].clone().unwrap())
}

#[tokio::test]
#[ignore = "requires a disposable local PostgreSQL fixture with OPENIDEA_PG_CONSOLE_PORT and console_fixture db/user"]
async fn console_sessions_keep_transactions_settings_and_temporary_tables() -> IdeResult<()> {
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
    let cancel = CancellationToken::new();
    for sql in [
        "DROP TABLE IF EXISTS public.console_session",
        "CREATE TABLE public.console_session (id int PRIMARY KEY)",
        "CREATE SCHEMA IF NOT EXISTS console_other",
    ] {
        db.execute(TARGET, sql, 0, &cancel).await?;
    }
    let observer = db.pool(TARGET).await?;

    run(&db, A, "BEGIN").await?;
    run(&db, A, "INSERT INTO console_session VALUES (1)").await?;
    let pid = value(&db, A, "SELECT pg_backend_pid()").await?;
    assert!(run(&db, B, ROWS).await?.rows.is_empty());
    assert!(observer.rows(ROWS, 10).await?.is_empty());
    run(&db, A, "ROLLBACK").await?;
    assert!(run(&db, A, ROWS).await?.rows.is_empty());
    assert_eq!(value(&db, A, "SELECT pg_backend_pid()").await?, pid);

    run(&db, A, "SET work_mem = '77MB'").await?;
    run(&db, A, "CREATE TEMP TABLE work AS SELECT 7 AS n").await?;
    assert_eq!(value(&db, A, "SHOW work_mem").await?, "77MB");
    assert_eq!(value(&db, A, "SELECT n FROM work").await?, "7");
    assert!(run(&db, B, "SELECT n FROM work").await.is_err());
    assert_ne!(value(&db, B, "SHOW work_mem").await?, "77MB");

    // The picker's schema is applied when it changes and leaves the user's own SET alone otherwise.
    run(&db, A, "SET search_path TO console_other").await?;
    assert_eq!(value(&db, A, "SELECT current_schema()").await?, "console_other");
    run(&db, A, "BEGIN").await?;
    assert_eq!(run_in(&db, A, "SELECT current_schema()", "pg_catalog").await?.rows, [[Some("pg_catalog".into())]]);
    assert!(run_in(&db, A, "SELECT 1/0", "pg_catalog").await.is_err());
    run(&db, A, "ROLLBACK").await?;
    assert_eq!(value(&db, A, "SELECT current_schema()").await?, "public");
    assert_eq!(value(&db, A, "SELECT pg_backend_pid()").await?, pid, "errors keep the session");

    // Every session slot taken, both manual slots and a result cursor leave ordinary work running.
    let paths: Vec<_> = (0..4).map(|n| format!("{n}.sql")).collect();
    for path in &paths[..3] {
        run(&db, ConsoleId::new("main", path), "SET work_mem = '5MB'").await?;
    }
    let full = run(&db, ConsoleId::new("main", &paths[3]), "BEGIN").await.unwrap_err();
    assert_eq!(full.kind, ErrorKind::Unavailable);
    for path in ["m.sql", "n.sql"] {
        let console = ConsoleId::new("main", path);
        db.set_postgres_console_manual(TARGET, console, true).await?;
        run(&db, console, ROWS).await?;
    }
    let page = db
        .execute_in_console(TARGET, "SELECT generate_series(1, 1000)", 10, 10, &cancel, Some("public"), Some(B))
        .await?;
    assert!(page.has_more);
    tokio::time::timeout(Duration::from_secs(5), db.completion(TARGET)).await.expect("completion does not wait")?;
    assert_eq!(value(&db, A, "SELECT n FROM work").await?, "7");
    for path in paths[..3].iter().map(String::as_str).chain(["m.sql", "n.sql"]) {
        db.release_console(ConsoleId::new("main", path)).await?;
    }

    // A session that ends inside a transaction is reported before anything else commits on its own.
    run(&db, A, "BEGIN").await?;
    run(&db, A, "INSERT INTO console_session VALUES (2)").await?;
    observer.rows(&format!("SELECT pg_terminate_backend({pid})"), 1).await?;
    assert!(run(&db, A, "INSERT INTO console_session VALUES (3)").await.is_err());
    assert_eq!(run(&db, A, "INSERT INTO console_session VALUES (3)").await.unwrap_err().kind, ErrorKind::OutOfSync);
    assert!(run(&db, A, ROWS).await?.rows.is_empty());

    run(&db, A, "BEGIN").await?;
    run(&db, A, "INSERT INTO console_session VALUES (4)").await?;
    let stop = CancellationToken::new();
    let (stopped, ()) = tokio::join!(
        db.execute_in_console(TARGET, "SELECT pg_sleep(8)", 0, 10, &stop, Some("public"), Some(A)),
        async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            stop.cancel();
        }
    );
    assert_eq!(stopped.unwrap_err().kind, ErrorKind::Cancelled);
    assert_eq!(run(&db, A, "SELECT 1").await.unwrap_err().kind, ErrorKind::OutOfSync);
    assert!(observer.rows(ROWS, 10).await?.is_empty());

    run(&db, A, "BEGIN").await?;
    run(&db, A, "INSERT INTO console_session VALUES (5)").await?;
    db.release_console(A).await?;
    run(&db, A, "BEGIN").await?;
    run(&db, A, "INSERT INTO console_session VALUES (5)").await?;
    assert!(db.set_postgres_console_manual(TARGET, A, true).await?);
    assert!(run(&db, A, ROWS).await?.rows.is_empty(), "manual mode starts its own transaction");
    db.release_console(A).await?;

    db.execute(TARGET, "BEGIN", 0, &cancel).await?;
    db.execute_from(TARGET, "START TRANSACTION", 0, 0, &cancel, Some("public")).await?;
    let open = "SELECT count(*) FROM pg_stat_activity WHERE state LIKE 'idle in transaction%'";
    assert_eq!(observer.rows(open, 1).await?, [[Some("0".into())]]);

    run(&db, A, "BEGIN").await?;
    tokio::time::timeout(Duration::from_secs(5), db.disconnect(TARGET)).await.expect("disconnects");
    let observer = db.pool(TARGET).await?;
    assert_eq!(observer.rows(open, 1).await?, [[Some("0".into())]]);
    Ok(())
}

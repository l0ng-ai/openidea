//! The active schema context against a real PostgreSQL server, skipped unless
//! `OPENIDEA_TEST_POSTGRES=host:port:user:password` names a throwaway server.

use ide_core::{CancellationToken, IdeResult};
use ide_db::{
    ConsoleId, DataSource, DbDriver, DbManager, DbPersistence, DbReferentialAction, DbTableKind, DbTransactionOutcome,
    QueryResult,
};

fn server() -> Option<(String, u16, String, String)> {
    endpoint("OPENIDEA_TEST_POSTGRES")
}

fn endpoint(variable: &str) -> Option<(String, u16, String, String)> {
    let v = std::env::var(variable).ok()?;
    let mut it = v.splitn(4, ':');
    Some((it.next()?.into(), it.next()?.parse().ok()?, it.next()?.into(), it.next().unwrap_or("").into()))
}

/// A disposable PgBouncer transaction pool which rejects default_transaction_read_only at startup
/// (`OPENIDEA_TEST_PGBOUNCER`, same format). PgBouncer 1.24 rejects it; 1.26 tracks it per client,
/// which keeps the startup option in use and fails the fallback assertion below.
#[tokio::test]
async fn transaction_pooler_runs_read_only_work_on_the_assigned_backend() -> IdeResult<()> {
    let Some((host, port, user, password)) = endpoint("OPENIDEA_TEST_PGBOUNCER") else { return Ok(()) };
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.into(), root.join("passwords.json"), root.join("history.json"), ssh);
    let mut source = DataSource {
        id: "ro".into(),
        name: "Pooler".into(),
        driver: DbDriver::Postgres,
        host,
        port: Some(port),
        user,
        read_only: true,
        ..Default::default()
    };
    let normal = DataSource { id: "rw".into(), read_only: false, ..source.clone() };
    source.options.startup_script =
        "SET search_path = pg_catalog, public; SET statement_timeout = '17s'; SELECT 1".into();
    db.save_sources(vec![source.clone(), normal]).await?;
    for id in ["rw", "ro"] {
        db.set_password(id, Some(password.clone()), false).await?;
    }
    let message = db.test(&source, Some(password.clone()), None).await?;
    assert!(message.contains("PostgreSQL") && message.contains("BEGIN READ ONLY"), "{message}");
    let c = CancellationToken::new();
    let table = format!("public.oi_pooler_{}", uuid::Uuid::new_v4().simple());
    let write = format!("INSERT INTO {table} VALUES (1)");
    pooler_modes(&db, &table, &write, &c).await?;
    pooler_rotation(&db, &c).await?;
    pooler_manual(&db, &write, &c).await?;
    pooler_paging(&db, &c).await?;
    pooler_cancellation(&db, &c).await?;
    source.options.time_zone = "Europe/Paris".into();
    source.options.startup_script = "SELECT 'read;only'".into();
    let configured = ide_db::Pool::connect(&source, Some(&password), None).await?;
    assert_eq!(configured.rows("SHOW TimeZone", 1).await?, [[Some("Europe/Paris".into())]]);
    configured.close().await;
    source.options.startup_script = "SELECT 1/0; COMMIT".into();
    let error = db.test(&source, Some(password), None).await.unwrap_err();
    assert!(error.message.contains("COMMIT"), "{}", error.message);
    db.execute("rw", &format!("DROP TABLE {table}"), 1, &c).await?;
    Ok(())
}

async fn pooler_modes(db: &DbManager, table: &str, write: &str, c: &CancellationToken) -> IdeResult<()> {
    let mode = "SHOW transaction_read_only";
    assert_eq!(db.execute("ro", mode, 1, c).await?.rows, [[Some("on".into())]]);
    assert_eq!(db.execute("rw", mode, 1, c).await?.rows, [[Some("off".into())]]);
    db.execute("rw", &format!("CREATE TABLE {table} (n int)"), 1, c).await?;
    assert!(db.execute("ro", write, 1, c).await.unwrap_err().message.contains("25006"));
    assert_eq!(db.pool("ro").await?.rows(mode, 1).await?, [[Some("on".into())]]);
    Ok(())
}

async fn pooler_rotation(db: &DbManager, c: &CancellationToken) -> IdeResult<()> {
    let status = "SELECT pg_backend_pid(), current_setting('transaction_read_only'), current_setting('search_path'), current_setting('statement_timeout')";
    let pool = db.pool("ro").await?;
    let mut client = ide_db::Held::acquire(&pool).await?;
    let first_pid = client.execute(&pool, status, 1, c).await?.rows[0][0].clone();
    let writable = db.pool("rw").await?;
    let mut blockers = Vec::new();
    let mut previous_backend = loop {
        let mut other = ide_db::Held::acquire(&writable).await?;
        other.command("BEGIN").await?;
        let pid = other.execute(&writable, status, 1, c).await?.rows[0][0].clone();
        if pid == first_pid {
            break other;
        }
        blockers.push(other);
        assert!(blockers.len() < 4, "the fixture must offer the original backend");
    };
    for mut other in blockers {
        other.command("ROLLBACK").await?;
    }
    let rerouted = client.execute(&pool, status, 1, c).await?;
    assert_ne!(rerouted.rows[0][0], first_pid);
    assert_eq!(rerouted.rows[0][1..], [Some("on".into()), Some("pg_catalog, public".into()), Some("17s".into())]);
    let ordinary = previous_backend.execute(&writable, status, 1, c).await?;
    assert_ne!(ordinary.rows[0][2].as_deref(), Some("pg_catalog, public"));
    assert_ne!(ordinary.rows[0][3].as_deref(), Some("17s"));
    previous_backend.command("ROLLBACK").await?;
    drop(client);
    Ok(())
}

async fn pooler_manual(db: &DbManager, write: &str, c: &CancellationToken) -> IdeResult<()> {
    let mode = "SHOW transaction_read_only";
    db.set_manual_commit("ro", true).await?;
    for (commit, expected) in [(true, DbTransactionOutcome::Committed), (false, DbTransactionOutcome::RolledBack)] {
        assert_eq!(db.execute("ro", mode, 1, c).await?.rows, [[Some("on".into())]]);
        assert_eq!(db.finish_transaction("ro", commit).await?, expected);
    }
    db.execute("ro", write, 1, c).await.unwrap_err();
    assert_eq!(db.finish_transaction("ro", true).await?, DbTransactionOutcome::NoTransaction);
    assert_eq!(db.execute("ro", mode, 1, c).await?.rows, [[Some("on".into())]]);
    let timestamp = "SELECT transaction_timestamp()";
    for batch in [false, true] {
        let before = db.execute("ro", timestamp, 1, c).await?.rows;
        let error = if batch {
            let script = ide_db::split::split("SELECT 1/0; COMMIT", DbDriver::Postgres);
            db.validate_script("ro", &script).await.unwrap_err()
        } else {
            db.execute("ro", "COMMIT", 1, c).await.unwrap_err()
        };
        assert!(error.message.contains("COMMIT"), "{}", error.message);
        assert_ne!(db.execute("ro", timestamp, 1, c).await?.rows, before);
    }
    db.set_manual_commit("ro", false).await?;
    Ok(())
}

async fn pooler_paging(db: &DbManager, c: &CancellationToken) -> IdeResult<()> {
    let query = "SELECT current_setting('transaction_read_only'), pg_backend_pid(), transaction_timestamp(), n FROM generate_series(1, 12) n";
    let first = db.execute_from("ro", query, 0, 2, c, None).await?;
    let page = db.execute_from("ro", query, 2, 2, c, None).await?;
    let next = db.execute_from("ro", query, 4, 2, c, None).await?;
    assert_eq!(page.rows[0][0].as_deref(), Some("on"));
    assert_eq!(page.rows[0][..3], first.rows[0][..3]);
    assert_eq!(next.rows[0][..3], page.rows[0][..3]);
    assert_eq!(next.rows[0][3].as_deref(), Some("5"));
    db.release_result("ro", query, None);
    let expired = db.execute_from("ro", query, 6, 2, c, None).await.unwrap_err();
    assert!(expired.message.contains("Run the query again"), "{}", expired.message);
    let chosen = db.execute_from("ro", "SELECT current_schema()", 0, 1, c, Some("public")).await?;
    assert_eq!(chosen.rows, [[Some("public".into())]]);
    assert_eq!(db.execute("ro", "SELECT current_schema()", 1, c).await?.rows, [[Some("pg_catalog".into())]]);

    Ok(())
}

async fn pooler_cancellation(db: &DbManager, c: &CancellationToken) -> IdeResult<()> {
    let writable = db.pool("rw").await?;
    let mode = "SHOW transaction_read_only";
    let stop = CancellationToken::new();
    let slow = "SELECT pg_sleep(10) AS oi_pooler_cancel";
    let (outcome, observed) = tokio::join!(db.execute("ro", slow, 1, &stop), async {
        for _ in 0..40 {
            let live = writable.rows("SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query = 'SELECT pg_sleep(10) AS oi_pooler_cancel'", 1).await.unwrap();
            if live[0][0].as_deref() == Some("1") {
                stop.cancel();
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        stop.cancel();
        false
    });
    assert!(observed, "the slow statement reached PostgreSQL before cancellation");
    assert_eq!(outcome.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    assert_eq!(db.execute("ro", mode, 1, c).await?.rows, [[Some("on".into())]]);
    let active = writable.rows("SELECT count(*) FROM pg_stat_activity WHERE state <> 'idle' AND query = 'SELECT pg_sleep(10) AS oi_pooler_cancel'", 1).await?;
    assert_eq!(active, [[Some("0".into())]]);
    Ok(())
}

async fn manager(tmp: &tempfile::TempDir) -> Option<DbManager> {
    let (host, port, user, password) = server()?;
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "p".into(),
        name: "postgres".into(),
        driver: DbDriver::Postgres,
        host,
        port: Some(port),
        user,
        ..Default::default()
    }])
    .await
    .unwrap();
    db.set_password("p", Some(password), false).await.unwrap();
    Some(db)
}

#[tokio::test]
async fn table_sizes_report_postgres_data_and_indexes() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let schema = format!("oi_sizes_{}'pg", uuid::Uuid::new_v4().simple());
    let qualified = format!("\"{schema}\"");
    let c = CancellationToken::new();
    assert!(db.connected_table_sizes("p", &schema).await.is_err());
    for sql in [
        format!("CREATE SCHEMA {qualified}"),
        format!("CREATE TABLE {qualified}.orders (id integer PRIMARY KEY, note text)"),
        format!("INSERT INTO {qualified}.orders SELECT i, repeat('note', 64) FROM generate_series(1, 100) AS i"),
        format!("CREATE INDEX ON {qualified}.orders (note)"),
        format!("CREATE VIEW {qualified}.orders_view AS SELECT * FROM {qualified}.orders"),
        format!("CREATE TABLE {qualified}.partitioned (id integer) PARTITION BY RANGE (id)"),
    ] {
        db.execute("p", &sql, 1, &c).await?;
    }
    let sizes = db.connected_table_sizes("p", &schema).await?;
    assert_eq!(sizes.len(), 1, "{sizes:?}");
    let size = &sizes[0];
    assert_eq!(size.name, "orders");
    let index_bytes = size.index_bytes.expect("orders has a known index size");
    assert!(size.data_bytes > 0 && index_bytes > 0);
    assert_eq!(size.total_bytes, size.data_bytes + index_bytes);
    let relation = format!("{qualified}.orders").replace('\'', "''");
    let expected = db.execute("p", &format!("SELECT pg_total_relation_size('{relation}')"), 1, &c).await?;
    assert_eq!(expected.rows[0][0].as_deref(), Some(size.total_bytes.to_string().as_str()));
    db.execute("p", &format!("DROP SCHEMA {qualified} CASCADE"), 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn tables_name_the_parent_of_a_declarative_partition() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let schema = format!("oi_parts_{}'pg", uuid::Uuid::new_v4().simple());
    let qualified = format!("\"{schema}\"");
    let c = CancellationToken::new();
    for sql in [
        format!("CREATE SCHEMA {qualified}"),
        format!("CREATE TABLE {qualified}.orders (id integer) PARTITION BY RANGE (id)"),
        format!("CREATE TABLE {qualified}.orders_2024 PARTITION OF {qualified}.orders FOR VALUES FROM (1) TO (2)"),
        format!("CREATE TABLE {qualified}.plain (id integer)"),
        format!("CREATE TABLE {qualified}.inherited () INHERITS ({qualified}.plain)"),
    ] {
        db.execute("p", &sql, 1, &c).await?;
    }
    let tables = db.connected_tables("p", &schema).await?;
    let parent = |name: &str| tables.iter().find(|t| t.name == name).and_then(|t| t.parent.clone());
    assert_eq!(parent("orders_2024").as_deref(), Some(format!("{schema}.orders").as_str()));
    assert_eq!(parent("orders").as_deref(), None);
    assert_eq!(parent("plain").as_deref(), None);
    // A plain INHERITS child is not a declarative partition.
    assert_eq!(parent("inherited").as_deref(), None);
    db.execute("p", &format!("DROP SCHEMA {qualified} CASCADE"), 1, &c).await?;
    Ok(())
}

/// Foreign tables are listed as their own kind, and their DDL creates the same foreign table again.
#[tokio::test]
async fn foreign_tables_have_their_own_kind_and_runnable_ddl() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for sql in [
        "DROP SCHEMA IF EXISTS oi_foreign CASCADE",
        "DROP SERVER IF EXISTS oi_foreign CASCADE",
        "CREATE EXTENSION IF NOT EXISTS postgres_fdw",
        "CREATE SERVER oi_foreign FOREIGN DATA WRAPPER postgres_fdw",
        "CREATE SCHEMA oi_foreign",
        "CREATE TABLE oi_foreign.orders (id integer, note text) PARTITION BY RANGE (id)",
        "CREATE FOREIGN TABLE oi_foreign.orders_2024 PARTITION OF oi_foreign.orders FOR VALUES FROM (1) TO (9) \
         SERVER oi_foreign OPTIONS (table_name 'orders')",
        "ALTER FOREIGN TABLE oi_foreign.orders_2024 ALTER COLUMN note OPTIONS (column_name 'order note')",
        "CREATE FOREIGN TABLE oi_foreign.customers (id integer OPTIONS (column_name 'customer''s \\ id'), \
         name varchar(40) DEFAULT 'x', CONSTRAINT positive CHECK (id > 0)) \
         SERVER oi_foreign OPTIONS (table_name 'customers', schema_name 'public')",
        "COMMENT ON FOREIGN TABLE oi_foreign.customers IS 'Shared customers'",
    ] {
        db.execute("p", sql, 1, &c).await?;
    }
    let tables = db.tables("p", "oi_foreign").await?;
    let listed: Vec<_> = tables.iter().map(|t| (t.name.as_str(), t.kind, t.parent.as_deref())).collect();
    assert_eq!(
        listed,
        [
            ("customers", DbTableKind::ForeignTable, None),
            ("orders", DbTableKind::Table, None),
            ("orders_2024", DbTableKind::ForeignTable, Some("oi_foreign.orders")),
        ]
    );
    let model = db.completion("p").await?;
    let completed = |name: &str| model.tables.iter().find(|t| t.schema == "oi_foreign" && t.name == name).unwrap().kind;
    assert_eq!((completed("customers"), completed("orders")), (DbTableKind::ForeignTable, DbTableKind::Table));

    let owner = db.execute("p", "SELECT current_user", 1, &c).await?.rows[0][0].clone().unwrap();
    // It has an owner and a comment, and none of a table's storage.
    let details = db.table_details("p", "oi_foreign", "customers").await?;
    assert!(details.foreign_table);
    assert!(!db.table_details("p", "oi_foreign", "orders").await?.foreign_table);
    assert_eq!(
        (details.owner.as_deref(), details.comment.as_deref()),
        (Some(owner.as_str()), Some("Shared customers"))
    );
    assert_eq!((details.tablespace, details.storage_options, details.persistence), (None, None, None));

    let customers = format!(
        r#"create foreign table "oi_foreign"."customers"
(
    "id" integer options (column_name E'customer''s \\ id'),
    "name" character varying(40) default 'x'::character varying,
    constraint "positive" CHECK (id > 0)
)
    server "oi_foreign"
    options (schema_name 'public', table_name 'customers');

comment on foreign table "oi_foreign"."customers" is 'Shared customers';

alter foreign table "oi_foreign"."customers"
    owner to "{owner}";
"#
    );
    let partition = format!(
        r#"create foreign table "oi_foreign"."orders_2024" partition of "oi_foreign"."orders"
    for values from (1) to (9)
    server "oi_foreign"
    options (table_name 'orders');

alter foreign table "oi_foreign"."orders_2024"
    alter column "note" options (column_name 'order note');

alter foreign table "oi_foreign"."orders_2024"
    owner to "{owner}";
"#
    );
    for (name, expected) in [("customers", customers), ("orders_2024", partition)] {
        assert_eq!(db.ddl("p", "oi_foreign", name).await?, expected);
        db.execute("p", &format!("drop foreign table oi_foreign.{name}"), 1, &c).await?;
        for statement in ide_db::split::split(&expected, DbDriver::Postgres) {
            db.execute("p", &statement.text, 1, &c).await?;
        }
        assert_eq!(db.ddl("p", "oi_foreign", name).await?, expected);
    }
    for sql in ["DROP SCHEMA oi_foreign CASCADE", "DROP SERVER oi_foreign"] {
        db.execute("p", sql, 1, &c).await?;
    }
    Ok(())
}

/// The DDL of an inheriting table keeps its column collation, its parent, the column privilege
/// and a virtual generated column, so running the script rebuilds the same table.
#[tokio::test]
async fn postgres_ddl_keeps_collation_inheritance_column_grants_and_virtual_columns() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let schema = format!("oi_ddl_{}", uuid::Uuid::new_v4().simple());
    let qualified = format!("\"{schema}\"");
    let role = format!("oi_ddl_reader_{}", uuid::Uuid::new_v4().simple());
    let c = CancellationToken::new();
    let owner = db.execute("p", "SELECT current_user", 1, &c).await?.rows[0][0].clone().unwrap();
    for sql in [
        format!("CREATE ROLE {role}"),
        format!("CREATE SCHEMA {qualified}"),
        format!("CREATE TABLE {qualified}.base (id integer)"),
        format!(
            "CREATE TABLE {qualified}.orders (\
             code text COLLATE \"C\", price numeric, \
             total numeric GENERATED ALWAYS AS (price * 2) VIRTUAL) INHERITS ({qualified}.base)"
        ),
        format!("GRANT SELECT ON {qualified}.orders TO {role}"),
        format!("GRANT SELECT (code) ON {qualified}.orders TO {role}"),
    ] {
        db.execute("p", &sql, 1, &c).await?;
    }
    let expected = format!(
        r#"create table "{schema}"."orders"
(
    "code" text collate "C",
    "price" numeric,
    "total" numeric generated always as (price * 2::numeric) virtual
)
    inherits ("{schema}"."base");

alter table "{schema}"."orders"
    owner to "{owner}";

grant select on "{schema}"."orders" to "{role}";
grant select ("code") on "{schema}"."orders" to "{role}";
"#
    );
    let ddl = db.ddl("p", &schema, "orders").await?;
    assert_eq!(ddl, expected);
    db.execute("p", &format!("DROP TABLE {qualified}.orders"), 1, &c).await?;
    for statement in ide_db::split::split(&expected, DbDriver::Postgres) {
        db.execute("p", &statement.text, 1, &c).await?;
    }
    assert_eq!(db.ddl("p", &schema, "orders").await?, expected);
    for sql in [format!("DROP SCHEMA {qualified} CASCADE"), format!("DROP ROLE {role}")] {
        db.execute("p", &sql, 1, &c).await?;
    }
    Ok(())
}

async fn create_schemas(db: &DbManager) {
    let c = CancellationToken::new();
    for (schema, tag) in [("oi_a", "from a"), ("oi_b", "from b")] {
        for stmt in [
            format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"),
            format!("CREATE SCHEMA \"{schema}\""),
            format!("CREATE TABLE \"{schema}\".items (id INT PRIMARY KEY, tag TEXT)"),
            format!("INSERT INTO \"{schema}\".items VALUES (1, '{tag}')"),
        ] {
            db.execute("p", &stmt, 10, &c).await.unwrap();
        }
    }
}

#[tokio::test]
async fn postgres_read_only_is_checked_before_and_after_startup_sql() -> IdeResult<()> {
    use ide_db::{DbProperty, Pool};
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let mut source =
        DataSource { driver: DbDriver::Postgres, host, port: Some(port), user, read_only: true, ..Default::default() };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    assert_eq!(pool.rows("SHOW transaction_read_only", 1).await?, [[Some("on".into())]]);
    pool.close().await;

    // Exercise the same server response as a pooler that ignored the startup option.
    source.properties.push(DbProperty { name: "default_transaction_read_only".into(), value: "off".into() });
    source.options.startup_script = "SELECT 1/0".into();
    let err = Pool::connect(&source, Some(&password), None).await.err().expect("writable connection");
    assert!(err.message.contains("did not enable the requested default_transaction_read_only"), "{}", err.message);
    source.properties.clear();
    source.options.startup_script = "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE".into();
    let err = Pool::connect(&source, Some(&password), None).await.err().expect("startup script disabled read-only");
    assert!(err.message.contains("did not enable the requested default_transaction_read_only"), "{}", err.message);
    source.options.startup_script = "BEGIN READ WRITE".into();
    let err = Pool::connect(&source, Some(&password), None).await.err().expect("writable startup transaction");
    assert!(err.message.contains("writable transaction"), "{}", err.message);
    source.options.startup_script = "BEGIN READ ONLY".into();
    Pool::connect(&source, Some(&password), None).await?.close().await;
    Ok(())
}

/// sqlx's startup packet carries `TimeZone=UTC`, which the server applies after the `options`
/// parameter: the configured time zone must hold anyway, read-only or not (#8792).
#[tokio::test]
async fn the_configured_time_zone_holds_on_every_connection() -> IdeResult<()> {
    use ide_db::{DbProperty, Pool};
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let mut source = DataSource { driver: DbDriver::Postgres, host, port: Some(port), user, ..Default::default() };
    source.options.time_zone = "Asia/Shanghai".into();
    for read_only in [false, true] {
        source.read_only = read_only;
        let pool = Pool::connect(&source, Some(&password), None).await?;
        assert_eq!(pool.rows("SHOW TimeZone", 1).await?, [[Some("Asia/Shanghai".into())]]);
        let offset = pool.rows("SELECT to_char(TIMESTAMPTZ '2026-01-01 00:00:00+00', 'HH24 TZH')", 1).await?;
        assert_eq!(offset, [[Some("08 +08".into())]]);
        pool.close().await;
    }
    source.properties.push(DbProperty { name: "TimeZone".into(), value: "Europe/Paris".into() });
    let pool = Pool::connect(&source, Some(&password), None).await?;
    assert_eq!(pool.rows("SHOW TimeZone", 1).await?, [[Some("Europe/Paris".into())]]);
    pool.close().await;
    Ok(())
}

/// A data-changing statement hidden in a CTE is not a query: the read-only session refuses it
/// in the database, whatever the statement text looks like, and the table keeps its rows.
#[tokio::test]
async fn a_write_hidden_in_a_cte_is_refused_by_the_read_only_session() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let table = format!("public.oi_cte_{}", uuid::Uuid::new_v4().simple());
    for stmt in [
        format!("CREATE TABLE {table} (id INT PRIMARY KEY, name TEXT)"),
        format!("INSERT INTO {table} VALUES (1, 'kept')"),
    ] {
        db.execute("p", &stmt, 10, &c).await?;
    }
    let statement = format!("WITH d AS (DELETE FROM {table} RETURNING *) SELECT * FROM d");
    let error = db
        .execute_read_only_query("p", &statement, 10, &c)
        .await
        .expect_err("the read-only transaction must refuse a DELETE in a CTE");
    assert!(error.message.contains("25006"), "{}", error.message);
    let rows = db.execute("p", &format!("SELECT id, name FROM {table} ORDER BY id"), 10, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into()), Some("kept".into())]]);
    db.execute("p", &format!("DROP TABLE {table}"), 10, &c).await?;
    Ok(())
}

/// PostgreSQL's scanner ends a `--` comment at `\r` as well as `\n`; the splitter must agree, so
/// a bare CR cannot hide `COMMIT; DELETE …` from the one-statement check. The hidden statements
/// would otherwise run on the dedicated `BEGIN READ ONLY` connection.
#[tokio::test]
async fn a_carriage_return_cannot_hide_a_second_statement() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let table = format!("public.oi_cr_{}", uuid::Uuid::new_v4().simple());
    for stmt in [format!("CREATE TABLE {table} (id INT PRIMARY KEY)"), format!("INSERT INTO {table} VALUES (1)")] {
        db.execute("p", &stmt, 10, &c).await?;
    }
    let payload = format!("SELECT 1 --\r; COMMIT; DELETE FROM {table}; --");
    let error = db.execute_read_only_query("p", &payload, 10, &c).await.expect_err("the hidden DELETE must not run");
    assert!(error.message.contains("exactly one statement"), "{}", error.message);
    let rows = db.execute("p", &format!("SELECT count(*) FROM {table}"), 10, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into())]]);
    db.execute("p", &format!("DROP TABLE {table}"), 10, &c).await?;
    Ok(())
}

/// A startup script can change the connection's `client_encoding`; the read-only session pins it
/// to UTF-8 anyway, so the server reads the statement's bytes exactly as the splitter did.
#[tokio::test]
async fn a_startup_script_cannot_change_the_read_only_sessions_encoding() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let table = format!("public.oi_gbk_{}", uuid::Uuid::new_v4().simple());
    for stmt in [
        format!("CREATE TABLE {table} (id INT PRIMARY KEY, name TEXT)"),
        format!("INSERT INTO {table} VALUES (1, 'kept')"),
    ] {
        db.execute("p", &stmt, 10, &c).await?;
    }
    let mut sources = db.sources()?;
    let mut source = sources[0].clone();
    source.id = "gbk".into();
    source.name = "GBK startup".into();
    source.read_only = true;
    source.options.startup_script = "SET client_encoding TO 'GBK'".into();
    sources.push(source);
    db.save_sources(sources).await?;
    db.set_password("gbk", server().map(|(.., password)| password), false).await?;

    let encoding = db.execute_read_only_query("gbk", "SELECT current_setting('client_encoding')", 1, &c).await?;
    assert_eq!(encoding.rows, vec![vec![Some("UTF8".into())]]);
    // In GBK the backslash before the quote is a trail byte of the preceding character, so the
    // server would end the E-string early and run the hidden `COMMIT; DELETE …`.
    let payload = format!("SELECT E'中\\' ; COMMIT; DELETE FROM {table}; -- '");
    let result = db.execute_read_only_query("gbk", &payload, 1, &c).await?;
    assert_eq!(result.rows.len(), 1, "{:?}", result.rows);
    let rows = db.execute("p", &format!("SELECT id, name FROM {table}"), 10, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into()), Some("kept".into())]]);
    db.execute("p", &format!("DROP TABLE {table}"), 10, &c).await?;
    Ok(())
}

#[tokio::test]
async fn active_schema_context_drives_the_executing_connection() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    create_schemas(&db).await;
    let c = CancellationToken::new();

    // The connection default stays untouched before any console picks a schema.
    let r = db.execute("p", "SHOW search_path", 1, &c).await?;
    assert!(r.rows[0][0].as_deref().unwrap_or("").contains("public"), "{:?}", r.rows);

    // Both schemas hold `items`; the context resolves the unqualified name in its own,
    // on every pooled connection the autocommit statements may land on.
    for _ in 0..6 {
        for (schema, tag) in [("oi_a", "from a"), ("oi_b", "from b")] {
            let r = db.execute_from("p", "SELECT tag FROM items", 0, 1, &c, Some(schema)).await?;
            assert_eq!(r.rows, vec![vec![Some(tag.into())]], "of {schema}");
            let r = db.execute_from("p", "SHOW search_path", 0, 1, &c, Some("")).await?;
            assert_eq!(r.rows, vec![vec![Some("\"$user\", public".into())]]);
            assert_eq!(db.completion("p").await?.default_schema, "public");
        }
    }

    // A manual-commit console switches schemas on its session connection.
    db.set_manual_commit("p", true).await?;
    let r = db.execute_from("p", "SELECT tag FROM items", 0, 1, &c, Some("oi_a")).await?;
    assert_eq!(r.rows, vec![vec![Some("from a".into())]]);
    let r = db.execute_from("p", "SELECT tag FROM items", 0, 1, &c, Some("oi_b")).await?;
    assert_eq!(r.rows, vec![vec![Some("from b".into())]]);
    db.finish_transaction("p", true).await?;
    for commit in [false, true] {
        db.execute_from("p", "SELECT 1", 0, 1, &c, Some("oi_a")).await?;
        db.finish_transaction("p", commit).await?;
        let r = db.execute("p", "SHOW search_path", 1, &c).await?;
        assert_eq!(r.rows, vec![vec![Some("\"$user\", public".into())]]);
    }
    db.set_manual_commit("p", false).await?;
    db.execute("p", "SET search_path TO oi_b", 1, &c).await?;
    let r = db.execute("p", "SHOW search_path", 1, &c).await?;
    assert_eq!(r.rows, vec![vec![Some("\"$user\", public".into())]]);

    // An unknown schema never resolves the statement's tables (`SET search_path`
    // itself does not validate names; resolution against it does).
    let error = db.execute_from("p", "SELECT tag FROM items", 0, 1, &c, Some("oi_missing")).await.unwrap_err();
    assert!(error.message.to_lowercase().contains("does not exist"), "{}", error.message);
    Ok(())
}

#[tokio::test]
async fn a_reused_physical_connection_restores_the_full_default_path() -> IdeResult<()> {
    use ide_db::{DbOptions, Held, Pool};
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let source = DataSource {
        driver: DbDriver::Postgres,
        host,
        port: Some(port),
        user,
        options: DbOptions { default_schema: "public, pg_catalog".into(), ..Default::default() },
        ..Default::default()
    };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    let c = CancellationToken::new();
    // Occupy the other three slots: every operation below must reuse the fourth.
    let _other = [Held::acquire(&pool).await?, Held::acquire(&pool).await?, Held::acquire(&pool).await?];
    let mut conn = Held::acquire(&pool).await?;
    let backend = conn.execute(&pool, "SELECT pg_backend_pid()", 1, &c).await?.rows;
    for schema in ["pg_catalog", "public", "pg_catalog"] {
        conn.apply_context(Some(schema)).await?;
        let r = conn.execute(&pool, "SELECT current_schema()", 1, &c).await?;
        assert_eq!(r.rows, vec![vec![Some(schema.into())]]);
    }
    conn.apply_context(Some("public")).await?;
    conn.execute(&pool, "SELECT set_config('search_path', 'pg_catalog', false)", 1, &c).await?;
    conn.apply_context(Some("public")).await?;
    assert_eq!(conn.execute(&pool, "SELECT current_schema()", 1, &c).await?.rows, vec![vec![Some("public".into())]]);
    drop(conn);
    assert_eq!(pool.rows("SHOW search_path", 1).await?, vec![vec![Some("public, pg_catalog".into())]]);
    assert_eq!(pool.execute("SELECT pg_backend_pid()", 1, &c).await?.rows, backend);
    let mut conn = Held::acquire(&pool).await?;
    conn.command("BEGIN").await?;
    conn.apply_context(Some("pg_catalog")).await?;
    conn.command("ROLLBACK").await?;
    conn.restore_default().await?;
    assert_eq!(
        conn.execute(&pool, "SHOW search_path", 1, &c).await?.rows,
        vec![vec![Some("public, pg_catalog".into())]]
    );
    Ok(())
}

/// Indexes, foreign keys, routines and completion read the catalog with queries every
/// PostgreSQL-protocol server answers, back to the 9.2 core of openGauss / GaussDB (#3637).
#[tokio::test]
async fn table_details_routines_and_completion_on_older_catalogs() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_meta CASCADE",
        "CREATE SCHEMA oi_meta",
        "CREATE TABLE oi_meta.orders (region INT, id INT, note TEXT DEFAULT 'x', PRIMARY KEY (region, id))",
        "CREATE TABLE oi_meta.lines (n INT PRIMARY KEY, o_region INT, o_id INT, \
         FOREIGN KEY (o_region, o_id) REFERENCES oi_meta.orders (region, id))",
        "CREATE INDEX lines_order ON oi_meta.lines (o_id, o_region)",
        "COMMENT ON TABLE oi_meta.orders IS 'Customer''s orders'",
        "COMMENT ON COLUMN oi_meta.orders.note IS 'Free text'",
        "CREATE FUNCTION oi_meta.twice(v INT) RETURNS INT AS 'SELECT v * 2' LANGUAGE sql",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let details = db.table_details("p", "oi_meta", "lines").await?;
    let index = details.indexes.iter().find(|i| i.name == "lines_order").expect("lines_order");
    assert_eq!(index.columns, ["o_id", "o_region"]);
    assert!(!index.unique);
    assert_eq!(details.foreign_keys.len(), 1, "{:?}", details.foreign_keys);
    assert_eq!(details.foreign_keys[0].columns, ["o_region", "o_id"]);
    assert_eq!(details.foreign_keys[0].ref_columns, ["region", "id"]);
    let orders = db.table_details("p", "oi_meta", "orders").await?;
    assert_eq!(orders.comment.as_deref(), Some("Customer's orders"));
    let listed = db.tables("p", "oi_meta").await?;
    let listed_orders = listed.iter().find(|table| table.name == "orders").expect("orders in the table list");
    assert_eq!(listed_orders.comment.as_deref(), Some("Customer's orders"));
    let comments: Vec<_> = orders.columns.iter().map(|c| c.comment.as_deref()).collect();
    assert_eq!(comments, [None, None, Some("Free text")]);
    assert_eq!(details.comment, None);
    let key = orders.indexes.iter().find(|i| i.unique).expect("primary key index");
    assert_eq!(key.columns, ["region", "id"]);

    let objects = db.schema_objects("p", "oi_meta").await?;
    assert!(objects.routines.iter().any(|r| r.name == "twice"), "{:?}", objects.routines);
    let completion = db.completion("p").await?;
    assert!(completion.tables.iter().any(|t| t.schema == "oi_meta" && t.name == "orders"));
    db.execute("p", "DROP SCHEMA oi_meta CASCADE", 10, &c).await?;
    Ok(())
}

/// Opening a table pairs the columns of composite keys in order, also when a foreign key lists
/// them in another order than the key it references; its data page and DDL read the same catalog,
/// and completion tells identity columns apart in one query (#3637).
#[tokio::test]
async fn opening_a_table_reads_multi_column_keys_in_order() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_keys CASCADE",
        "CREATE SCHEMA oi_keys",
        "CREATE TABLE oi_keys.pairs (a INT, b INT, PRIMARY KEY (b, a))",
        "CREATE TABLE oi_keys.refs (id INT PRIMARY KEY, x INT, y INT, FOREIGN KEY (y, x) REFERENCES oi_keys.pairs (b, a))",
        "CREATE UNIQUE INDEX refs_yx ON oi_keys.refs (y, x)",
        "INSERT INTO oi_keys.pairs VALUES (1, 2)",
        "INSERT INTO oi_keys.refs VALUES (7, 1, 2)",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }

    let details = db.table_details("p", "oi_keys", "refs").await?;
    let indexes: Vec<_> = details.indexes.iter().map(|i| (i.name.as_str(), i.unique, i.columns.join(","))).collect();
    assert_eq!(indexes, [("refs_pkey", true, "id".into()), ("refs_yx", true, "y,x".into())]);
    let keys: Vec<_> = details.indexes.iter().map(|i| i.key).collect();
    assert_eq!(keys, [Some(ide_db::DbKeyKind::Primary), None]);
    let key = |k: &ide_db::ForeignKey| (k.columns.join(","), k.ref_table.clone(), k.ref_columns.join(","));
    assert_eq!(
        details.foreign_keys.iter().map(key).collect::<Vec<_>>(),
        [("y,x".into(), "pairs".into(), "b,a".into())]
    );
    let pairs = db.table_details("p", "oi_keys", "pairs").await?;
    assert_eq!(pairs.indexes[0].columns, ["b", "a"]);

    let page = db.table_page("p", "oi_keys", "refs", None, &[], 0, 10, &c).await?;
    assert_eq!(page.result.rows.len(), 1);
    // Identity columns (PostgreSQL 10+; openGauss has none) are optional in INSERT.
    let identity =
        db.execute("p", "CREATE TABLE oi_keys.ids (n INT GENERATED ALWAYS AS IDENTITY, v INT)", 10, &c).await;
    let completion = db.completion("p").await?;
    if identity.is_ok() {
        let ids = completion.tables.iter().find(|t| t.schema == "oi_keys" && t.name == "ids").expect("ids");
        let defaults: Vec<_> = ids.columns.iter().map(|c| (c.name.as_str(), c.has_default)).collect();
        assert_eq!(defaults, [("n", true), ("v", false)]);
    }
    assert!(
        completion.foreign_keys.iter().any(|k| k.table == "refs" && key(k).2 == "b,a"),
        "{:?}",
        completion.foreign_keys
    );
    // The other catalog reads of the tree and its DDL actions, on the same server.
    assert!(db.schemas("p").await?.iter().any(|s| s == "oi_keys"));
    assert_eq!(db.tables("p", "oi_keys").await?.len(), if identity.is_ok() { 3 } else { 2 });
    db.execute("p", "CREATE SEQUENCE oi_keys.seq", 10, &c).await?;
    let objects = db.schema_objects("p", "oi_keys").await?;
    assert_eq!(objects.sequences.len(), 1);
    let plain = db.ddl("p", "oi_keys", "refs").await?;
    assert!(plain.contains("FOREIGN KEY"), "{plain}");
    assert!(plain.contains("\n    owner to "), "{plain}");
    assert!(!plain.contains("comment on") && !plain.contains("grant ") && !plain.contains("TRIGGER"), "{plain}");
    // Comments, privileges and triggers come back too, so the script rebuilds the table.
    for statement in [
        "COMMENT ON TABLE oi_keys.refs IS 'Refs'",
        "COMMENT ON COLUMN oi_keys.refs.x IS 'it''s x'",
        "GRANT SELECT, INSERT ON oi_keys.refs TO PUBLIC",
        "CREATE FUNCTION oi_keys.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
        "CREATE TRIGGER refs_touch BEFORE UPDATE ON oi_keys.refs FOR EACH ROW EXECUTE FUNCTION oi_keys.touch()",
    ] {
        db.execute("p", statement, 10, &c).await?;
    }
    let full = db.ddl("p", "oi_keys", "refs").await?;
    for part in [
        "comment on table \"oi_keys\".\"refs\" is 'Refs';",
        "comment on column \"oi_keys\".\"refs\".\"x\" is 'it''s x';",
        "grant insert, select on \"oi_keys\".\"refs\" to public;",
        "CREATE TRIGGER refs_touch BEFORE UPDATE ON oi_keys.refs FOR EACH ROW EXECUTE FUNCTION oi_keys.touch();",
    ] {
        assert!(full.contains(part), "{part}\n{full}");
    }
    db.execute("p", "DROP SCHEMA oi_keys CASCADE", 10, &c).await?;
    Ok(())
}

/// Runs `job` with the newest installed copy of its tool, the way the dialogs do.
#[tokio::test]
async fn drops_a_database_the_ide_holds_connections_to() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    db.execute("p", "DROP DATABASE IF EXISTS oi_drop_me", 0, &c).await?;
    db.execute("p", "CREATE DATABASE oi_drop_me TEMPLATE template0", 0, &c).await?;

    // What the tree and a manual-commit console leave open on the database.
    db.schemas("p:oi_drop_me").await?;
    db.set_manual_commit("p:oi_drop_me", true).await?;
    db.execute("p:oi_drop_me", "SELECT 1", 1, &c).await?;

    db.drop_database("p", "oi_drop_me", "drop database oi_drop_me").await?;
    assert!(!db.is_connected("p:oi_drop_me"));
    assert!(!db.databases("p").await?.names.iter().any(|n| n == "oi_drop_me"));

    let current = db.databases("p").await?.current;
    let refused = db.drop_database("p", &current, &format!("drop database \"{current}\"")).await;
    assert!(refused.is_err());
    Ok(())
}

#[tokio::test]
async fn creates_a_database_from_a_template_the_ide_holds_connections_to() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    db.execute("p", "DROP DATABASE IF EXISTS oi_from_template", 0, &c).await?;
    db.schemas("p:template1").await?;

    db.create_database("p", "template1", "create database oi_from_template").await?;
    assert!(!db.is_connected("p:template1"));
    assert!(db.databases("p").await?.names.iter().any(|n| n == "oi_from_template"));
    db.execute("p", "DROP DATABASE oi_from_template", 0, &c).await?;
    Ok(())
}

async fn run_tool(db: &DbManager, target: &str, job: ide_db::tools::DbToolJob) -> IdeResult<()> {
    let install = ide_db::tools::find_installs(job.tool()).into_iter().next().expect("installed");
    let mut lines = Vec::new();
    let code = db.run_tool(target, install.path.as_ref(), &job, &CancellationToken::new(), |b| lines.extend(b)).await?;
    assert_eq!(code, Some(0), "{} failed: {lines:?}", job.tool().program());
    Ok(())
}

#[tokio::test]
async fn dumps_and_restores_with_the_client_tools() -> IdeResult<()> {
    use ide_db::tools::{
        DbDumpContent, DbDumpFormat, DbDumpStatements, DbPgDumpOptions, DbPgRestoreOptions, DbPsqlOptions, DbTool,
        DbToolJob, find_installs,
    };
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let server = db.server_version("p").await? / 10000;
    let major = |t: DbTool| {
        find_installs(t).first().and_then(|i| i.version.split(' ').nth(2)?.split('.').next()?.parse::<u32>().ok())
    };
    // Other major versions write or refuse what this server needs; the dialogs warn about that instead.
    if [DbTool::PgDump, DbTool::PgRestore, DbTool::Psql].into_iter().any(|t| major(t) != Some(server)) {
        return Ok(());
    }
    create_schemas(&db).await;
    let c = CancellationToken::new();
    db.execute("p", "DROP DATABASE IF EXISTS oi_restore", 1, &c).await?;
    db.execute("p", "CREATE DATABASE oi_restore", 1, &c).await?;
    let file = |name: &str| tmp.path().join(name).to_string_lossy().into_owned();

    let dump = |format, file: String, schema: &str| DbToolJob::PgDump {
        file,
        options: DbPgDumpOptions {
            format,
            statements: DbDumpStatements::Copy,
            content: DbDumpContent::All,
            schemas: vec![schema.into()],
            tables: vec![],
            exclude_tables: vec![],
            clean: false,
            if_exists: false,
            create: false,
            no_owner: false,
            no_privileges: false,
            jobs: 1,
        },
    };
    let archive = file("a.dump");
    run_tool(&db, "p", dump(DbDumpFormat::Custom, archive.clone(), "oi_a")).await?;
    let restore = DbPgRestoreOptions {
        content: DbDumpContent::All,
        schemas: vec![],
        create: false,
        clean: false,
        if_exists: false,
        no_owner: false,
        no_privileges: false,
        single_transaction: false,
        exit_on_error: true,
        jobs: 1,
    };
    run_tool(&db, "p:oi_restore", DbToolJob::PgRestore { file: archive, options: restore }).await?;

    let script = file("b.sql");
    run_tool(&db, "p", dump(DbDumpFormat::Plain, script.clone(), "oi_b")).await?;
    let psql = DbPsqlOptions { single_transaction: true, stop_on_error: true };
    run_tool(&db, "p:oi_restore", DbToolJob::Psql { file: script, options: psql }).await?;

    let r = db.execute("p:oi_restore", "SELECT a.tag || ', ' || b.tag FROM oi_a.items a, oi_b.items b", 1, &c).await?;
    assert_eq!(r.rows[0][0].as_deref(), Some("from a, from b"));
    db.disconnect("p:oi_restore").await;
    db.execute("p", "DROP DATABASE oi_restore", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn a_script_keeps_begin_atomic_bodies_whole() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for cleanup in ["DROP PROCEDURE IF EXISTS oi_split_insert", "DROP TABLE IF EXISTS oi_split"] {
        db.execute("p", cleanup, 1, &c).await?;
    }
    // The example of the CREATE PROCEDURE manual page, run statement by statement as the console does.
    let script = "CREATE TABLE oi_split (n integer);\nCREATE PROCEDURE oi_split_insert(a integer, b integer)\n\
                  LANGUAGE SQL\nBEGIN ATOMIC\n  INSERT INTO oi_split VALUES (a);\n  INSERT INTO oi_split VALUES (b);\nEND;\n\
                  CALL oi_split_insert(1, 2);";
    for statement in ide_db::split::split(script, DbDriver::Postgres) {
        db.execute("p", &statement.text, 10, &c).await?;
    }
    assert_eq!(db.execute("p", "SELECT count(*) FROM oi_split", 1, &c).await?.rows, [[Some("2".into())]]);
    for cleanup in ["DROP PROCEDURE oi_split_insert", "DROP TABLE oi_split"] {
        db.execute("p", cleanup, 1, &c).await?;
    }
    Ok(())
}

#[tokio::test]
async fn later_pages_continue_the_result_where_the_previous_page_stopped() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let query = "SELECT g AS id, repeat('x', 10) AS pad FROM generate_series(1, 1000) g ORDER BY g";
    // Forward, back, and jumping: every page holds its own rows whichever cursor served it.
    for page in [0, 1, 2, 3, 1, 7, 8, 9, 4, 0] {
        let r = db.execute_from("p", query, page * 100, 100, &c, None).await?;
        let ids: Vec<_> = r.rows.iter().map(|row| row[0].clone().unwrap()).collect();
        let want: Vec<_> = (page * 100 + 1..=page * 100 + 100).map(|n| n.to_string()).collect();
        assert_eq!(ids, want, "page {page}");
        assert_eq!(r.has_more, page < 9, "page {page}");
    }
    // A pool of 4 connections: cursors that were left open must not exhaust it.
    for _ in 0..8 {
        db.execute_from("p", query, 100, 100, &c, None).await?;
        db.release_result("p", query, None);
        assert_eq!(db.execute("p", "SELECT 1", 1, &c).await?.rows[0][0].as_deref(), Some("1"));
    }
    Ok(())
}

#[tokio::test]
async fn all_rows_cursor_smoke_reads_chunks_limit_release_and_rejects_writes() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let path = format!("all-rows-pg-{}.sql", uuid::Uuid::new_v4().simple());
    let console = ConsoleId::new("test", &path);
    let ids = |r: &QueryResult| r.rows.iter().map(|row| row[0].clone().unwrap()).collect::<Vec<_>>();

    // A read-only query continues one cursor across chunks.
    let query = "SELECT g AS id, repeat('x', 8) AS pad FROM generate_series(1, 12) AS g ORDER BY g";
    let load = format!("all-{}", uuid::Uuid::new_v4().simple());
    let first = db.execute_in_console_cursor("p", query, 0, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&first), vec!["1", "2", "3", "4", "5"]);
    assert!(first.has_more);
    assert_eq!(first.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "pad"]);
    let second = db.execute_in_console_cursor("p", query, 5, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&second), vec!["6", "7", "8", "9", "10"]);
    assert!(second.has_more);
    let third = db.execute_in_console_cursor("p", query, 10, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&third), vec!["11", "12"]);
    assert!(!third.has_more);

    // The query's LIMIT is preserved across chunks.
    let limited = "SELECT g AS id FROM generate_series(1, 20) AS g ORDER BY g LIMIT 7";
    let load_limit = format!("limit-{}", uuid::Uuid::new_v4().simple());
    let first =
        db.execute_in_console_cursor("p", limited, 0, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&first), vec!["1", "2", "3"]);
    assert!(first.has_more);
    let second =
        db.execute_in_console_cursor("p", limited, 3, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&second), vec!["4", "5", "6"]);
    assert!(second.has_more);
    let third =
        db.execute_in_console_cursor("p", limited, 6, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&third), vec!["7"]);
    assert!(!third.has_more);

    // Releasing the load closes its cursor; a later chunk fails instead of re-running.
    let release_query = "SELECT g AS id FROM generate_series(1, 12) AS g ORDER BY g";
    let load_release = format!("release-{}", uuid::Uuid::new_v4().simple());
    let first = db
        .execute_in_console_cursor("p", release_query, 0, 4, &c, None, Some(console), true, Some(&load_release))
        .await?;
    assert_eq!(ids(&first), vec!["1", "2", "3", "4"]);
    assert!(first.has_more);
    db.release_console_result("p", release_query, None, Some(console), Some(&load_release));
    let error = db
        .execute_in_console_cursor("p", release_query, 4, 4, &c, None, Some(console), true, Some(&load_release))
        .await
        .unwrap_err();
    assert!(error.message.contains("no longer open"), "{}", error.message);

    // Writes and data-modifying CTEs are rejected before they reach the server.
    for write in [
        "INSERT INTO oi_all_rows_write_guard VALUES (1)",
        "DELETE FROM oi_all_rows_write_guard WHERE 1 = 0",
        "UPDATE oi_all_rows_write_guard SET id = 2",
        "WITH gone AS (DELETE FROM oi_all_rows_write_guard RETURNING *) SELECT * FROM gone",
    ] {
        let error = db
            .execute_in_console_cursor("p", write, 0, 4, &c, None, Some(console), true, Some("all-write"))
            .await
            .unwrap_err();
        assert!(error.message.contains("only available for read-only queries"), "{write}: {}", error.message);
    }
    Ok(())
}

/// With every pool slot checked out, cancel must not wait for another slot (see `Pool::cancel_query`).
#[tokio::test]
async fn cancelling_with_every_pool_slot_held_returns_promptly() -> IdeResult<()> {
    use ide_core::error::ErrorKind;
    use ide_db::{Held, Pool};
    use std::time::{Duration, Instant};

    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let source = DataSource { driver: DbDriver::Postgres, host, port: Some(port), user, ..Default::default() };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    let monitor = Pool::connect(&source, Some(&password), None).await?;
    let _blockers = [Held::acquire(&pool).await?, Held::acquire(&pool).await?, Held::acquire(&pool).await?];
    let mut runner = Held::acquire(&pool).await?;
    let stop = CancellationToken::new();
    let marker = "oi_full_pool_cancel";
    let slow = format!("SELECT pg_sleep(60) AS {marker}");
    let activity = format!(
        "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%{marker}%' \
         AND query NOT LIKE '%pg_stat_activity%'"
    );
    let (outcome, cancel_at) = tokio::join!(runner.execute(&pool, &slow, 1, &stop), async {
        for _ in 0..40 {
            let live = monitor.rows(&activity, 1).await.unwrap();
            if live[0][0].as_deref() == Some("1") {
                let at = Instant::now();
                stop.cancel();
                return Some(at);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        stop.cancel();
        None
    });
    let cancel_at = cancel_at.expect("the slow statement reached PostgreSQL before cancellation");
    assert!(cancel_at.elapsed() < Duration::from_secs(4), "cancel waited {:?} for a pool slot", cancel_at.elapsed());
    assert_eq!(outcome.unwrap_err().kind, ErrorKind::Cancelled);
    let active = monitor.rows(&activity, 1).await?;
    assert_eq!(active, [[Some("0".into())]]);
    Ok(())
}

#[tokio::test]
async fn cancelling_a_later_page_stops_its_statement_on_the_server() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let marker = "oi_cursor_cancel_marker";
    let slow = format!("SELECT g, pg_sleep(0.05) AS {marker} FROM generate_series(1, 100000) g");
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        stop.cancel();
    });
    let started = std::time::Instant::now();
    let e = db.execute_from("p", &slow, 5, 10, &cancel, None).await.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    let c = CancellationToken::new();
    let active = format!(
        "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%{marker}%' \
         AND query NOT LIKE '%pg_stat_activity%'"
    );
    let mut running = 1;
    for _ in 0..20 {
        running = db.execute("p", &active, 1, &c).await?.rows[0][0].as_deref().unwrap().parse().unwrap();
        if running == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(running, 0, "the cancelled statement still runs on the server");
    Ok(())
}

// The same test executable serves as a foreground TCP forwarder for the managed-route test.
#[test]
fn postgres_tunnel_fixture() {
    use std::io::{Write, copy};
    use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
    let flag = |prefix: &str| std::env::args().find_map(|s| s.strip_prefix(prefix).map(String::from));
    let Some(port) = flag("listen=") else { return };
    if let Some(file) = flag("waiting=") {
        std::fs::write(file, port.as_bytes()).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(60));
        return;
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port.parse::<u16>().unwrap())).unwrap();
    let log = flag("start-log=").unwrap();
    let mut file = std::fs::OpenOptions::new().append(true).create(true).open(log).unwrap();
    writeln!(file, "{port}").unwrap();
    let destination = flag("forward=").unwrap();
    for stream in listener.incoming() {
        let mut client = stream.unwrap();
        let dest = destination.clone();
        std::thread::spawn(move || {
            let mut remote = TcpStream::connect(dest).unwrap();
            let mut input = client.try_clone().unwrap();
            let mut output = remote.try_clone().unwrap();
            std::thread::spawn(move || {
                let _ = copy(&mut input, &mut output);
                let _ = output.shutdown(Shutdown::Write);
            });
            let _ = copy(&mut remote, &mut client);
            let _ = client.shutdown(Shutdown::Write);
        });
    }
}

#[tokio::test]
async fn managed_tunnel_shares_the_forwarder_and_closes_it_after_the_last_target() -> IdeResult<()> {
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let log = root.join("starts");
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-secrets")));
    let db = DbManager::new(root.into(), root.join("passwords.json"), root.join("history.json"), ssh)
        .with_global_sources(root.join("app"))
        .with_local_external_tunnels(true);
    let source = DataSource {
        id: "tunnel".into(),
        name: "Tunnel fixture".into(),
        driver: DbDriver::Postgres,
        host,
        port: Some(port),
        user,
        database: "postgres".into(),
        read_only: true,
        external_tunnel: Some(ide_db::DbExternalTunnel {
            executable: std::env::current_exe()?.to_string_lossy().into_owned(),
            arguments: vec![
                "--exact".into(),
                "postgres::postgres_tunnel_fixture".into(),
                "--skip".into(),
                "listen={localPort}".into(),
                "--skip".into(),
                "forward={host}:{port}".into(),
                "--skip".into(),
                format!("start-log={}", log.display()),
            ],
        }),
        ..Default::default()
    };
    db.save_sources(vec![source.clone()]).await?;
    db.set_password("tunnel", Some(password), false).await?;
    assert!(db.pool("tunnel").await.is_err());
    assert!(!log.exists());
    assert!(db.test_external_tunnel(&source, None).await?.contains("PostgreSQL"));
    assert!(db.pool("tunnel").await.is_err(), "Test must not persist launch approval");
    db.approve_external_tunnel(&source).await?;
    let (a, b) = tokio::try_join!(db.pool("tunnel"), db.pool("tunnel:postgres"))?;
    assert_eq!(std::fs::read_to_string(&log)?.lines().count(), 2, "one test helper and one pooled helper");
    assert!(db.is_connected("tunnel") && db.is_connected("tunnel:postgres"));
    drop((a, b));
    db.disconnect("tunnel").await;
    let result = db.execute("tunnel:postgres", "SELECT 1", 1, &CancellationToken::new()).await?;
    assert_eq!(result.rows, vec![vec![Some("1".to_owned())]]);
    db.disconnect_source("tunnel").await;
    let ports: Vec<u16> = std::fs::read_to_string(log)?.lines().map(|p| p.parse().unwrap()).collect();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        for port in ports {
            while tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }
    })
    .await
    .expect("both helpers must stop");
    Ok(())
}

#[tokio::test]
async fn external_startup_does_not_block_another_source_and_disconnect_cancels_it() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(dir.join("ssh-secrets")));
    let db = DbManager::new(dir.into(), dir.join("passwords.json"), dir.join("history.json"), ssh)
        .with_global_sources(dir.join("app"))
        .with_local_external_tunnels(true);
    let waiting = dir.join("starting");
    let pending = DataSource {
        id: "pending".into(),
        name: "Starting helper".into(),
        driver: DbDriver::Postgres,
        host: "db.example".into(),
        external_tunnel: Some(ide_db::DbExternalTunnel {
            executable: std::env::current_exe()?.to_string_lossy().into_owned(),
            arguments: vec![
                "--exact".into(),
                "postgres::postgres_tunnel_fixture".into(),
                "--skip".into(),
                "listen={localPort}".into(),
                "--skip".into(),
                format!("waiting={}", waiting.display()),
            ],
        }),
        ..Default::default()
    };
    let file = dir.join("local.db");
    std::fs::File::create(&file)?;
    let sqlite =
        DataSource { id: "local".into(), name: "SQLite fixture".into(), file: Some(file.into()), ..Default::default() };
    db.approve_external_tunnel(&pending).await?;
    db.save_sources(vec![pending, sqlite]).await?;
    let connect = db.pool("pending");
    let edit = async {
        while !waiting.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        db.pool("local").await?;
        assert!(db.is_connected("local"));
        db.disconnect_source("pending").await;
        Ok::<_, ide_core::IdeError>(())
    };
    let (result, edit) = tokio::time::timeout(std::time::Duration::from_secs(8), async { tokio::join!(connect, edit) })
        .await
        .expect("the pending PostgreSQL helper must not block SQLite or disconnect");
    edit?;
    assert!(matches!(result, Err(error) if error.kind == ide_core::error::ErrorKind::Cancelled));
    Ok(())
}

#[tokio::test]
async fn table_grants_expand_the_acl_per_grantee() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_grants CASCADE",
        "DROP ROLE IF EXISTS oi_grant_reader",
        "DROP ROLE IF EXISTS oi_grant_writer",
        "CREATE ROLE oi_grant_reader",
        "CREATE ROLE oi_grant_writer",
        "CREATE SCHEMA oi_grants",
        "CREATE TABLE oi_grants.shared (id INT)",
        "CREATE TABLE oi_grants.private (id INT)",
        "GRANT SELECT ON oi_grants.shared TO oi_grant_reader, PUBLIC",
        "GRANT INSERT, UPDATE ON oi_grants.shared TO oi_grant_writer WITH GRANT OPTION",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let owner = db.execute("p", "SELECT current_user", 1, &c).await?.rows[0][0].clone().unwrap();
    let grants = db.table_grants("p", "oi_grants", "shared").await?;
    let of = |grantee: &str| {
        let mut v: Vec<_> = grants
            .iter()
            .filter(|g| g.grantee == grantee)
            .map(|g| (g.privilege.as_str(), g.grantable, g.grantor.as_deref() == Some(owner.as_str())))
            .collect();
        v.sort();
        v
    };
    assert_eq!(of("oi_grant_reader"), [("SELECT", false, true)], "{grants:?}");
    assert_eq!(of("PUBLIC"), [("SELECT", false, true)], "{grants:?}");
    assert_eq!(of("oi_grant_writer"), [("INSERT", true, true), ("UPDATE", true, true)], "{grants:?}");
    assert!(of(&owner).contains(&("TRUNCATE", false, true)), "{grants:?}");
    // No ACL yet: the owner's implicit privileges.
    let private = db.table_grants("p", "oi_grants", "private").await?;
    assert!(private.iter().all(|g| g.grantee == owner), "{private:?}");
    assert!(private.iter().any(|g| g.privilege == "SELECT"), "{private:?}");
    for stmt in ["DROP SCHEMA oi_grants CASCADE", "DROP ROLE oi_grant_reader", "DROP ROLE oi_grant_writer"] {
        db.execute("p", stmt, 10, &c).await?;
    }
    Ok(())
}

/// Modify Table's properties: owner, tablespace, access method, storage options (the TOAST
/// table's too), partition key and persistence, read again after the statements it runs.
#[tokio::test]
async fn table_details_read_the_storage_properties() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_props CASCADE",
        "DROP ROLE IF EXISTS oi_props_owner",
        "CREATE ROLE oi_props_owner",
        "CREATE SCHEMA oi_props",
        "CREATE UNLOGGED TABLE oi_props.bulk (id INT, v TEXT) WITH (fillfactor = 70, toast.autovacuum_enabled = false)",
        "CREATE TABLE oi_props.events (id INT, at DATE) PARTITION BY RANGE (at)",
        "CREATE VIEW oi_props.recent AS SELECT 1 AS n",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let owner = db.execute("p", "SELECT current_user", 1, &c).await?.rows[0][0].clone().unwrap();
    let default_tablespace = db
        .execute(
            "p",
            "SELECT t.spcname FROM pg_database d JOIN pg_tablespace t ON t.oid = d.dattablespace \
             WHERE d.datname = current_database()",
            1,
            &c,
        )
        .await?
        .rows[0][0]
        .clone();
    let options = |pairs: &[(&str, &str)]| Some(pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect());

    let bulk = db.table_details("p", "oi_props", "bulk").await?;
    assert_eq!(bulk.owner.as_deref(), Some(owner.as_str()));
    assert_eq!(bulk.tablespace, default_tablespace);
    assert_eq!(bulk.access_method.as_deref(), Some("heap"));
    assert_eq!(bulk.storage_options, options(&[("fillfactor", "70"), ("toast.autovacuum_enabled", "false")]));
    assert_eq!(bulk.partitioning, None);
    assert_eq!(bulk.persistence, Some(DbPersistence::Unlogged));

    let events = db.table_details("p", "oi_props", "events").await?;
    assert_eq!(events.partitioning.as_deref(), Some("RANGE (at)"));
    assert_eq!(events.storage_options, options(&[]));
    assert_eq!(events.persistence, Some(DbPersistence::Permanent));
    // A view has none of a table's storage.
    let recent = db.table_details("p", "oi_props", "recent").await?;
    assert_eq!((recent.owner, recent.storage_options, recent.persistence), (None, None, None));

    // The statements Modify Table generates (objects.ts `tablePropertiesSql`).
    for stmt in [
        "alter table oi_props.bulk set logged;",
        "alter table oi_props.bulk reset (toast.autovacuum_enabled);",
        "alter table oi_props.bulk set (fillfactor = 50, autovacuum_enabled = false);",
        "alter table oi_props.bulk set tablespace pg_default;",
        "alter table oi_props.bulk owner to oi_props_owner;",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let bulk = db.table_details("p", "oi_props", "bulk").await?;
    assert_eq!(bulk.owner.as_deref(), Some("oi_props_owner"));
    assert_eq!(bulk.tablespace.as_deref(), Some("pg_default"));
    assert_eq!(bulk.storage_options, options(&[("fillfactor", "50"), ("autovacuum_enabled", "false")]));
    assert_eq!(bulk.persistence, Some(DbPersistence::Permanent));
    for stmt in ["DROP SCHEMA oi_props CASCADE", "DROP ROLE oi_props_owner"] {
        db.execute("p", stmt, 10, &c).await?;
    }
    Ok(())
}

/// Completion reads the default schema in full: 52,000 columns there passed the cap shared with
/// the other schemas, and the tables sorting last lost theirs (#6118).
#[tokio::test]
async fn completion_reads_every_column_of_a_wide_default_schema() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let schema = format!("oi_wide_{}", uuid::Uuid::new_v4().simple());
    let mut sources = db.sources()?;
    let mut source = sources[0].clone();
    source.id = "wide".into();
    source.options.startup_script = format!("SET search_path = {schema}");
    sources.push(source);
    let password = server().map(|(.., password)| password);
    db.save_sources(sources).await?;
    db.set_password("wide", password, false).await?;
    db.execute("p", &format!("CREATE SCHEMA {schema}"), 1, &c).await?;
    let fill = format!(
        "DO $$ DECLARE cols text; BEGIN \
         SELECT string_agg('c' || g || ' int', ', ') INTO cols FROM generate_series(1, 200) g; \
         FOR i IN 1..260 LOOP EXECUTE format('CREATE TABLE {schema}.t%s (%s)', lpad(i::text, 3, '0'), cols); \
         END LOOP; END $$"
    );
    let result = async {
        db.execute("p", &fill, 1, &c).await?;
        let completion = db.completion("wide").await?;
        assert_eq!(completion.default_schema, schema);
        let wide: Vec<_> = completion.tables.iter().filter(|t| t.schema == schema).collect();
        assert_eq!(wide.len(), 260);
        assert!(wide.iter().all(|t| t.columns.len() == 200), "a table lost columns");
        Ok(())
    }
    .await;
    db.execute("p", &format!("DROP SCHEMA {schema} CASCADE"), 1, &c).await?;
    result
}

/// Modify Table reads a foreign key's name and actions, and the statements it generates drop the
/// key by that name and add one with its actions.
#[tokio::test]
async fn foreign_keys_carry_their_name_and_actions() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_fk CASCADE",
        "CREATE SCHEMA oi_fk",
        "CREATE TABLE oi_fk.customers (id INT PRIMARY KEY, region INT, UNIQUE (region, id))",
        "CREATE TABLE oi_fk.orders (id INT PRIMARY KEY, customer_id INT, region INT, \
         CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES oi_fk.customers (id) \
         ON DELETE CASCADE ON UPDATE SET NULL)",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let key = |k: &ide_db::ForeignKey| {
        (k.name.clone(), k.columns.join(","), k.ref_table.clone(), k.ref_columns.join(","), k.on_delete, k.on_update)
    };
    let details = db.table_details("p", "oi_fk", "orders").await?;
    assert_eq!(
        details.foreign_keys.iter().map(key).collect::<Vec<_>>(),
        [(
            Some("orders_customer_fk".into()),
            "customer_id".into(),
            "customers".into(),
            "id".into(),
            Some(DbReferentialAction::Cascade),
            Some(DbReferentialAction::SetNull)
        )]
    );
    for stmt in [
        "alter table oi_fk.orders drop constraint orders_customer_fk;",
        "alter table oi_fk.orders add constraint orders_customers_fk foreign key (region, customer_id) \
         references oi_fk.customers (region, id) on delete restrict;",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let details = db.table_details("p", "oi_fk", "orders").await?;
    assert_eq!(
        details.foreign_keys.iter().map(key).collect::<Vec<_>>(),
        [(
            Some("orders_customers_fk".into()),
            "region,customer_id".into(),
            "customers".into(),
            "region,id".into(),
            Some(DbReferentialAction::Restrict),
            Some(DbReferentialAction::NoAction)
        )]
    );
    db.execute("p", "DROP SCHEMA oi_fk CASCADE", 10, &c).await?;
    Ok(())
}

/// Modify Table lists a table's own check constraints, and the statements it generates drop one
/// by its name and add another.
#[tokio::test]
async fn check_constraints_are_listed_dropped_and_added() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_check CASCADE",
        "CREATE SCHEMA oi_check",
        "CREATE TABLE oi_check.lines (id INT PRIMARY KEY, qty INT NOT NULL, state VARCHAR(10), \
         CONSTRAINT lines_qty_check CHECK (qty > 0), CONSTRAINT lines_state_check CHECK (state IN ('new', 'paid')))",
        "CREATE TABLE oi_check.other (id INT PRIMARY KEY, CONSTRAINT other_check CHECK (id > 5))",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let checks = |d: ide_db::TableDetails| d.checks.into_iter().map(|c| (c.name, c.expression)).collect::<Vec<_>>();
    let listed = checks(db.table_details("p", "oi_check", "lines").await?);
    let expected = [
        ("lines_qty_check".to_owned(), "(qty > 0)".to_owned()),
        (
            "lines_state_check".to_owned(),
            "((state)::text = ANY ((ARRAY['new'::character varying, 'paid'::character varying])::text[]))".to_owned(),
        ),
    ];
    assert_eq!(listed, expected);
    for stmt in [
        "alter table oi_check.lines drop constraint lines_qty_check;",
        "alter table oi_check.lines add constraint lines_check check (qty < id);",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let listed = checks(db.table_details("p", "oi_check", "lines").await?);
    assert_eq!(listed, [("lines_check".to_owned(), "(qty < id)".to_owned()), expected[1].clone()]);
    db.execute("p", "DROP SCHEMA oi_check CASCADE", 10, &c).await?;
    Ok(())
}

#[tokio::test]
async fn lists_the_elements_of_every_table_of_a_schema() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_elements CASCADE",
        "DROP SCHEMA IF EXISTS oi_elements_other CASCADE",
        "CREATE SCHEMA oi_elements",
        "CREATE SCHEMA oi_elements_other",
        "CREATE TABLE oi_elements_other.orders (id int PRIMARY KEY)",
        "CREATE TABLE oi_elements.customers (id int, email text CONSTRAINT customers_email UNIQUE, \
         PRIMARY KEY (id) INCLUDE (email))",
        "CREATE TABLE oi_elements.order_items (line int, order_id int, customer int, \
         PRIMARY KEY (order_id, line), CONSTRAINT items_line CHECK (line > 0), \
         CONSTRAINT items_customer FOREIGN KEY (customer) REFERENCES oi_elements.customers ON DELETE CASCADE)",
        "CREATE INDEX items_by_line ON oi_elements.order_items (line, customer)",
        "CREATE FUNCTION oi_elements.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
        "CREATE TRIGGER items_touch BEFORE INSERT OR UPDATE ON oi_elements.order_items \
         FOR EACH ROW EXECUTE FUNCTION oi_elements.touch()",
    ] {
        db.execute("p", stmt, 1, &c).await?;
    }
    assert_eq!(
        crate::common::element_lines(&db.table_elements("p", "oi_elements").await?),
        [
            "customers key (id)",
            "customers index customers_email (email) unique true Some(Unique)",
            // The index has a column that is not in the key.
            "customers index customers_pkey (id, email) unique true Some(Primary)",
            "order_items key (order_id, line)",
            "order_items index items_by_line (line, customer) unique false None",
            "order_items index order_items_pkey (order_id, line) unique true Some(Primary)",
            "order_items foreign key items_customer (customer) to customers (id) Some(Cascade)",
            "order_items check items_line (line > 0)",
            "order_items trigger items_touch before insert or update",
        ]
    );
    for schema in ["oi_elements", "oi_elements_other"] {
        db.execute("p", &format!("DROP SCHEMA {schema} CASCADE"), 1, &c).await?;
    }
    Ok(())
}

/// In a database of its own, because `REVOKE` on a catalog and an event trigger concern all of it.
#[tokio::test]
async fn lists_server_and_database_objects_the_login_may_read() -> IdeResult<()> {
    use crate::common::{kinds, objects};
    use ide_db::DbServerObjectKind as Kind;
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let name = format!("oi_objects_{}", uuid::Uuid::new_v4().simple());
    let target = format!("p:{name}");
    db.execute("p", &format!("CREATE DATABASE {name}"), 1, &c).await?;
    for stmt in [
        format!("CREATE ROLE {name} LOGIN PASSWORD 'oi'"),
        "CREATE FOREIGN DATA WRAPPER oi_files".to_owned(),
        "CREATE SERVER reporting FOREIGN DATA WRAPPER oi_files OPTIONS (password 'hidden')".to_owned(),
        "CREATE PUBLICATION orders_changes".to_owned(),
        "CREATE FUNCTION oi_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$".to_owned(),
        "CREATE EVENT TRIGGER oi_on_ddl ON ddl_command_end EXECUTE FUNCTION oi_ddl()".to_owned(),
        "REVOKE SELECT ON pg_publication FROM PUBLIC".to_owned(),
    ] {
        db.execute(&target, &stmt, 1, &c).await?;
    }
    let all = db.server_objects(&target).await?;
    assert_eq!(kinds(&all.server), "Role Tablespace");
    assert!(objects(&all.server, Kind::Role).contains(&name));
    assert_eq!(objects(&all.server, Kind::Tablespace), ["pg_default", "pg_global"]);
    assert_eq!(
        kinds(&all.database),
        "AccessMethod Cast Extension ForeignDataWrapper ForeignServer Language EventTrigger Publication"
    );
    assert!(objects(&all.database, Kind::AccessMethod).contains(&"btree".to_owned()));
    assert!(objects(&all.database, Kind::Cast).contains(&"bigint as integer".to_owned()));
    assert_eq!(objects(&all.database, Kind::Extension), ["plpgsql [1.0]"]);
    assert_eq!(objects(&all.database, Kind::ForeignDataWrapper), ["oi_files"]);
    assert_eq!(objects(&all.database, Kind::ForeignServer), ["reporting [oi_files]"]);
    assert_eq!(objects(&all.database, Kind::Language), ["c", "internal", "plpgsql", "sql"]);
    assert_eq!(objects(&all.database, Kind::EventTrigger), ["oi_on_ddl [ddl_command_end]"]);
    assert_eq!(objects(&all.database, Kind::Publication), ["orders_changes"]);

    let mut reader = db.source("p")?;
    (reader.id, reader.name, reader.user, reader.database) = ("r".into(), "reader".into(), name.clone(), name.clone());
    db.save_sources(vec![db.source("p")?, reader]).await?;
    db.set_password("r", Some("oi".into()), false).await?;
    let readable = db.server_objects("r").await?;
    assert_eq!(
        kinds(&readable.database),
        "AccessMethod Cast Extension ForeignDataWrapper ForeignServer Language EventTrigger"
    );
    db.disconnect("r").await;
    db.drop_database("p", &name, &format!("DROP DATABASE {name} WITH (FORCE)")).await?;
    db.execute("p", &format!("DROP ROLE {name}"), 1, &c).await?;
    Ok(())
}

/// `information_schema` lists no constraints of a table the login can only read.
#[tokio::test]
async fn a_login_that_can_only_read_sees_the_primary_key() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let name = format!("oi_reader_{}", uuid::Uuid::new_v4().simple());
    for stmt in [
        format!("CREATE ROLE {name} LOGIN PASSWORD 'oi'"),
        format!("CREATE SCHEMA {name}"),
        format!("CREATE TABLE {name}.orders (gone INT, region INT, note TEXT, id INT, PRIMARY KEY (id, region))"),
        format!("ALTER TABLE {name}.orders DROP COLUMN gone"),
        format!("GRANT USAGE ON SCHEMA {name} TO {name}"),
        format!("GRANT SELECT ON {name}.orders TO {name}"),
    ] {
        db.execute("p", &stmt, 1, &c).await?;
    }
    let mut reader = db.source("p")?;
    (reader.id, reader.name, reader.user, reader.database) =
        ("r".into(), "reader".into(), name.clone(), "postgres".into());
    db.save_sources(vec![db.source("p")?, reader]).await?;
    db.set_password("r", Some("oi".into()), false).await?;
    for id in ["p", "r"] {
        let columns = db.table_details(id, &name, "orders").await?.columns;
        let keys: Vec<_> = columns.iter().map(|c| (c.name.as_str(), c.primary_key)).collect();
        assert_eq!(keys, [("region", true), ("note", false), ("id", true)], "{id}");
    }
    db.disconnect("r").await;
    db.execute("p", &format!("DROP SCHEMA {name} CASCADE"), 1, &c).await?;
    db.execute("p", &format!("DROP ROLE {name}"), 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn tells_computed_and_generated_columns() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_generated CASCADE",
        "CREATE SCHEMA oi_generated",
        // Virtual columns need PostgreSQL 18.
        "CREATE TABLE oi_generated.orders (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
         number INT GENERATED BY DEFAULT AS IDENTITY, line SERIAL, price INT, \
         total INT GENERATED ALWAYS AS (price * 3) STORED, doubled INT GENERATED ALWAYS AS (price * 2) VIRTUAL, \
         note TEXT DEFAULT 'new')",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let orders = db.table_details("p", "oi_generated", "orders").await?;
    assert_eq!(
        crate::common::computed_and_generated(&orders),
        (vec!["total", "doubled"], vec!["id", "number", "line"])
    );
    Ok(())
}

#[tokio::test]
async fn tells_expressions_and_identity_kinds() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP SCHEMA IF EXISTS oi_expression CASCADE",
        "CREATE SCHEMA oi_expression",
        // Virtual columns need PostgreSQL 18.
        "CREATE TABLE oi_expression.orders (id INT GENERATED ALWAYS AS IDENTITY (START WITH 1000 INCREMENT BY 5), \
         number INT GENERATED BY DEFAULT AS IDENTITY, line SERIAL, price INT, \
         total INT GENERATED ALWAYS AS (price*3) STORED, \
         size TEXT GENERATED ALWAYS AS (CASE WHEN price > 5 THEN 'it''s big' END) VIRTUAL)",
    ] {
        db.execute("p", stmt, 10, &c).await?;
    }
    let orders = db.table_details("p", "oi_expression", "orders").await?;
    assert_eq!(
        crate::common::filled_columns(&orders),
        [
            "id Always 1000, 5",
            "number ByDefault 1, 1",
            "total Stored price * 3",
            "size Virtual CASE\n    WHEN price > 5 THEN 'it''s big'::text\n    ELSE NULL::text\nEND"
        ]
    );
    db.execute("p", "DROP SCHEMA oi_expression CASCADE", 1, &c).await?;
    Ok(())
}

/// A column's type is what a `CREATE TABLE` takes: one written with the types of another has the same ones.
#[tokio::test]
async fn column_types_are_complete() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp).await else { return Ok(()) };
    let c = CancellationToken::new();
    let schema = format!("oi_types_{}", uuid::Uuid::new_v4().simple());
    let types = [
        "character varying(20)",
        "numeric(8,2)",
        "text[]",
        "timestamp(3) without time zone",
        "character(2)",
        "bigint",
        &format!("{schema}.\"Mood\""),
        &format!("{schema}.amount"),
    ];
    for stmt in [
        format!("CREATE SCHEMA {schema}"),
        format!("CREATE TYPE {schema}.\"Mood\" AS ENUM ('ok')"),
        format!("CREATE DOMAIN {schema}.amount AS numeric(6,1)"),
        format!("CREATE TABLE {schema}.\"Types\" (gone int, {})", {
            let columns: Vec<_> = types.iter().enumerate().map(|(i, t)| format!("\"C{i}\" {t}")).collect();
            columns.join(", ")
        }),
        // Later columns keep their number.
        format!("ALTER TABLE {schema}.\"Types\" DROP COLUMN gone"),
    ] {
        db.execute("p", &stmt, 1, &c).await?;
    }
    let details = db.table_details("p", &schema, "Types").await?;
    assert_eq!(details.columns.iter().map(|c| c.data_type.as_str()).collect::<Vec<_>>(), types);
    db.execute("p", &format!("DROP SCHEMA {schema} CASCADE"), 1, &c).await?;
    Ok(())
}

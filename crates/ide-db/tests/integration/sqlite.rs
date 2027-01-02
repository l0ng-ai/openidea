//! Introspection, queries and table edits against a real SQLite file.

use ide_core::{CancellationToken, IdeResult, error::ErrorKind};
use ide_db::{
    CellValue, DataSource, DbDriver, DbKeyKind, DbManager, DbOptions, DbProperty, DbRowEdit, DbSchemaSelection,
    DbTableKind, DbTransactionOutcome, DbVirtualForeignKey, DbVisibilityChange, QueryResult, SortKey,
};
use sqlx::{ConnectOptions as _, Connection as _};
use std::time::Duration;

async fn setup() -> (tempfile::TempDir, DbManager) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    std::fs::File::create(root.join("app.db")).unwrap();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "s1".into(),
        name: "app".into(),
        driver: DbDriver::Sqlite,
        file: Some("app.db".into()),
        ..Default::default()
    }])
    .await
    .unwrap();
    let c = CancellationToken::new();
    for stmt in [
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT, avatar BLOB)",
        "CREATE UNIQUE INDEX users_name ON users (name)",
        "CREATE VIEW named AS SELECT name FROM users",
        "INSERT INTO users (name, note, avatar) VALUES ('ann', NULL, x'CAFE'), ('bob', 'hi', NULL), ('cy', 'x', NULL)",
    ] {
        db.execute("s1", stmt, 100, &c).await.unwrap();
    }
    (tmp, db)
}

#[tokio::test]
async fn introspects_schemas_tables_columns_and_indexes() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    assert_eq!(db.schemas("s1").await?, vec!["main"]);
    let tables = db.tables("s1", "main").await?;
    let names: Vec<_> = tables.iter().map(|t| (t.name.as_str(), t.kind)).collect();
    assert_eq!(names, vec![("named", DbTableKind::View), ("users", DbTableKind::Table)]);
    let d = db.table_details("s1", "main", "users").await?;
    let cols: Vec<_> = d.columns.iter().map(|c| (c.name.as_str(), c.primary_key, c.nullable)).collect();
    assert_eq!(cols, vec![("id", true, true), ("name", false, false), ("note", false, true), ("avatar", false, true)]);
    assert_eq!(d.indexes.len(), 1);
    assert_eq!(d.indexes[0].name, "users_name");
    assert!(d.indexes[0].unique);
    assert_eq!(d.indexes[0].columns, vec!["name"]);
    assert_eq!(d.indexes[0].key, None, "a unique index is not a constraint");
    let completion = db.completion("s1").await?;
    assert_eq!(completion.default_schema, "main");
    let users = completion.tables.iter().find(|t| t.name == "users").unwrap();
    let cols: Vec<_> = users.columns.iter().map(|c| (c.name.as_str(), c.data_type.as_str(), c.primary_key)).collect();
    assert_eq!(
        cols,
        vec![("id", "INTEGER", true), ("name", "TEXT", false), ("note", "TEXT", false), ("avatar", "BLOB", false)]
    );
    assert!(!users.columns[1].nullable);
    // `INTEGER PRIMARY KEY` is the rowid: SQLite assigns it.
    let defaults: Vec<_> = users.columns.iter().map(|c| c.has_default).collect();
    assert_eq!(defaults, vec![true, false, false, false]);
    let named = completion.tables.iter().find(|t| t.name == "named").unwrap();
    assert_eq!(named.kind, DbTableKind::View);
    Ok(())
}

/// The indexes SQLite makes for a non-rowid primary key and a UNIQUE constraint say which
/// key they enforce: Modify Table cannot drop those with `drop index`.
#[tokio::test]
async fn tells_key_indexes_from_plain_ones() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    for stmt in [
        "CREATE TABLE codes (region TEXT, code TEXT, label TEXT, PRIMARY KEY (region, code), UNIQUE (label))",
        "CREATE INDEX codes_label ON codes (label, code)",
    ] {
        db.execute("s1", stmt, 1, &c).await?;
    }
    let d = db.table_details("s1", "main", "codes").await?;
    let mut keys: Vec<_> = d.indexes.iter().map(|i| (i.columns.join(","), i.unique, i.key)).collect();
    keys.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        keys,
        vec![
            ("label".into(), true, Some(DbKeyKind::Unique)),
            ("label,code".into(), false, None),
            ("region,code".into(), true, Some(DbKeyKind::Primary)),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn completion_model_has_foreign_keys() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    for stmt in [
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), status TEXT DEFAULT 'new')",
        // Implicit reference to the primary key; composite key.
        "CREATE TABLE notes (user_id INTEGER REFERENCES users ON DELETE CASCADE, a INT, b INT, \
         FOREIGN KEY (a, b) REFERENCES pairs (x, y) ON UPDATE SET NULL)",
        "CREATE TABLE pairs (x INT, y INT, PRIMARY KEY (x, y))",
    ] {
        db.execute("s1", stmt, 1, &c).await?;
    }
    let m = db.completion("s1").await?;
    let orders = m.tables.iter().find(|t| t.name == "orders").unwrap();
    let defaults: Vec<_> = orders.columns.iter().map(|c| (c.name.as_str(), c.has_default)).collect();
    assert_eq!(defaults, vec![("id", true), ("user_id", false), ("status", true)]);
    let pairs = m.tables.iter().find(|t| t.name == "pairs").unwrap();
    assert!(pairs.columns.iter().all(|c| !c.has_default));
    let keys: Vec<_> = m
        .foreign_keys
        .iter()
        .map(|k| (k.table.as_str(), k.columns.join(","), k.ref_table.as_str(), k.ref_columns.join(",")))
        .collect();
    assert_eq!(
        keys,
        vec![
            ("notes", "a,b".into(), "pairs", "x,y".into()),
            ("notes", "user_id".into(), "users", "id".into()),
            ("orders", "user_id".into(), "users", "id".into()),
        ]
    );
    let d = db.table_details("s1", "main", "notes").await?;
    let keys: Vec<_> =
        d.foreign_keys.iter().map(|k| (k.columns.join(","), k.ref_table.as_str(), k.ref_columns.join(","))).collect();
    assert_eq!(keys, vec![("a,b".into(), "pairs", "x,y".into()), ("user_id".into(), "users", "id".into())]);
    // SQLite's keys have no name; their actions are read.
    use ide_db::DbReferentialAction::{Cascade, NoAction, SetNull};
    let actions: Vec<_> = d.foreign_keys.iter().map(|k| (k.name.as_deref(), k.on_delete, k.on_update)).collect();
    assert_eq!(actions, vec![(None, Some(NoAction), Some(SetNull)), (None, Some(Cascade), Some(NoAction))]);
    assert!(m.foreign_keys.iter().all(|k| k.name.is_none() && k.on_delete.is_none()));
    Ok(())
}

#[tokio::test]
async fn lists_and_completes_generated_columns() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.execute(
        "s1",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, price REAL, quantity INTEGER, \
         total REAL GENERATED ALWAYS AS (price * quantity) STORED, \
         label TEXT GENERATED ALWAYS AS (quantity || ' items') VIRTUAL)",
        1,
        &c,
    )
    .await?;
    let d = db.table_details("s1", "main", "orders").await?;
    let columns: Vec<_> = d.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(columns, vec!["id", "price", "quantity", "total", "label"]);
    let completion = db.completion("s1").await?;
    let orders = completion.tables.iter().find(|t| t.name == "orders").unwrap();
    let columns: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(columns, vec!["id", "price", "quantity", "total", "label"]);
    Ok(())
}

#[tokio::test]
async fn queries_with_limits_nulls_and_blobs() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    let r = db.execute("s1", "SELECT id, name, note, avatar FROM users ORDER BY id", 2, &c).await?;
    assert_eq!(r.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "name", "note", "avatar"]);
    assert_eq!(r.rows.len(), 2);
    assert!(r.has_more);
    assert_eq!(r.rows[0], vec![Some("1".into()), Some("ann".into()), None, Some("0xCAFE".into())]);
    assert_eq!(r.affected, None);

    let empty = db.execute("s1", "SELECT name FROM users WHERE id < 0", 10, &c).await?;
    assert!(empty.rows.is_empty());
    assert_eq!(empty.columns.len(), 1, "columns of an empty result come from the prepared statement");

    let upd = db.execute("s1", "UPDATE users SET note = 'n' WHERE id > 1", 10, &c).await?;
    assert_eq!(upd.affected, Some(2.0));

    let err = db.execute("s1", "SELECT nope FROM users", 10, &c).await.unwrap_err();
    assert!(err.message.contains("nope"), "{}", err.message);
    Ok(())
}

#[tokio::test]
async fn a_later_page_returns_only_its_rows() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    let sql = "SELECT id FROM users ORDER BY id";
    let ids = |r: &QueryResult| r.rows.iter().map(|row| row[0].clone().unwrap()).collect::<Vec<_>>();

    let second = db.execute_from("s1", sql, 1, 1, &c, None).await?;
    assert_eq!(ids(&second), vec!["2"]);
    assert!(second.has_more);
    assert_eq!(second.columns.len(), 1);

    let last = db.execute_from("s1", sql, 2, 5, &c, None).await?;
    assert_eq!(ids(&last), vec!["3"]);
    assert!(!last.has_more);

    let past = db.execute_from("s1", sql, 9, 5, &c, None).await?;
    assert!(past.rows.is_empty() && !past.has_more);
    assert_eq!(past.columns.len(), 1, "columns of a page past the end come from the prepared statement");
    Ok(())
}

#[tokio::test]
async fn pages_sorts_filters_and_edits_in_a_transaction() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    let sort = [SortKey { column: "name".into(), descending: true }];
    let page = db.table_page("s1", "main", "users", Some("id > 0"), &sort, 0, 2, &c).await?;
    assert_eq!(page.result.rows.len(), 2);
    assert!(page.result.has_more);
    assert_eq!(page.result.rows[0][1].as_deref(), Some("cy"));
    let last = db.table_page("s1", "main", "users", None, &sort, 2, 2, &c).await?;
    assert_eq!(last.result.rows.len(), 1);
    assert!(!last.result.has_more);

    let key = |id: &str| vec![CellValue { column: "id".into(), value: Some(id.into()) }];
    let n = db
        .apply_edits(
            "s1",
            "main",
            "users",
            &[
                DbRowEdit::Update {
                    key: key("1"),
                    values: vec![CellValue { column: "note".into(), value: Some("it's".into()) }],
                },
                DbRowEdit::Delete { key: key("2") },
                DbRowEdit::Insert { values: vec![CellValue { column: "name".into(), value: Some("dee".into()) }] },
            ],
        )
        .await?;
    assert_eq!(n, 3);
    let r = db.execute("s1", "SELECT name, note FROM users ORDER BY id", 10, &c).await?;
    let rows: Vec<_> = r.rows.iter().map(|r| (r[0].clone().unwrap(), r[1].clone())).collect();
    assert_eq!(rows, vec![("ann".into(), Some("it's".into())), ("cy".into(), Some("x".into())), ("dee".into(), None)]);

    // A failing edit rolls back the whole batch.
    let err = db
        .apply_edits(
            "s1",
            "main",
            "users",
            &[
                DbRowEdit::Delete { key: key("1") },
                DbRowEdit::Insert { values: vec![CellValue { column: "name".into(), value: Some("cy".into()) }] },
            ],
        )
        .await;
    assert!(err.is_err());
    let count = db.execute("s1", "SELECT count(*) FROM users", 10, &c).await?;
    assert_eq!(count.rows[0][0].as_deref(), Some("3"));
    Ok(())
}

/// Edits made from what the grid shows: a binary cell is `0x…` hex.
#[tokio::test]
async fn submits_binary_keys_and_values_as_bytes() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    for sql in [
        "CREATE TABLE files (id BLOB PRIMARY KEY, name TEXT, data BLOB)",
        "INSERT INTO files VALUES (x'0102', 'a', x'CAFE'), (x'0304', 'b', NULL)",
    ] {
        db.execute("s1", sql, 1, &c).await?;
    }
    let page = db.table_page("s1", "main", "files", None, &[], 0, 10, &c).await?;
    let shown: Vec<_> = page.result.rows.iter().map(|r| r[0].clone().unwrap()).collect();
    assert_eq!(shown, ["0x0102", "0x0304"]);
    let cell = |column: &str, value: &str| CellValue { column: column.into(), value: Some(value.into()) };
    let edits = [
        DbRowEdit::Update {
            key: vec![cell("id", "0x0102")],
            values: vec![cell("name", "renamed"), cell("data", "0xCAFF")],
        },
        DbRowEdit::Delete { key: vec![cell("id", "0x0304")] },
        DbRowEdit::Insert { values: vec![cell("id", "0x05"), cell("name", "0x0A"), cell("data", "0x")] },
    ];
    assert_eq!(db.apply_edits("s1", "main", "files", &edits).await?, 3);
    let r = db.execute("s1", "SELECT hex(id), name, typeof(data), hex(data) FROM files ORDER BY id", 10, &c).await?;
    let cells = |row: &[&str]| row.iter().map(|v| Some(v.to_string())).collect::<Vec<_>>();
    // A hex-looking value of a text column stays text.
    assert_eq!(r.rows, [cells(&["0102", "renamed", "blob", "CAFF"]), cells(&["05", "0x0A", "blob", ""])]);
    Ok(())
}

#[tokio::test]
async fn test_connection_and_disconnect() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let source = db.source("s1")?;
    assert!(db.test(&source, None, None).await?.starts_with("SQLite "));
    assert!(db.is_connected("s1"));
    db.disconnect("s1").await;
    assert!(!db.is_connected("s1"));
    let missing = DataSource { file: Some("missing/nope.db".into()), ..source };
    assert!(db.test(&missing, None, None).await.is_err());
    Ok(())
}

async fn count(db: &DbManager) -> String {
    let r = db.execute("s1", "SELECT count(*) FROM users", 1, &CancellationToken::new()).await.unwrap();
    r.rows[0][0].clone().unwrap()
}

#[tokio::test]
async fn commit_without_an_open_manual_transaction_reports_no_transaction() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    db.set_manual_commit("s1", true).await?;
    assert_eq!(db.finish_transaction("s1", true).await?, DbTransactionOutcome::NoTransaction);
    Ok(())
}

#[tokio::test]
async fn commit_in_auto_mode_reports_no_transaction() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    assert_eq!(db.finish_transaction("s1", true).await?, DbTransactionOutcome::NoTransaction);
    Ok(())
}

#[tokio::test]
async fn commit_after_insert_reports_committed() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    db.set_manual_commit("s1", true).await?;
    db.execute("s1", "INSERT INTO users (name) VALUES ('dee')", 1, &CancellationToken::new()).await?;
    assert_eq!(db.finish_transaction("s1", true).await?, DbTransactionOutcome::Committed);
    db.set_manual_commit("s1", false).await?;
    assert_eq!(count(&db).await, "4");
    Ok(())
}

#[tokio::test]
async fn manual_commit_keeps_a_transaction_until_commit_or_rollback() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.set_manual_commit("s1", true).await.unwrap();
    db.execute("s1", "INSERT INTO users (name) VALUES ('dee')", 1, &c).await?;
    // The session sees its own change.
    assert_eq!(count(&db).await, "4");
    db.finish_transaction("s1", false).await?;
    assert_eq!(count(&db).await, "3");

    db.execute("s1", "INSERT INTO users (name) VALUES ('eve')", 1, &c).await?;
    db.finish_transaction("s1", true).await?;
    // Leaving manual mode rolls back what is still open.
    db.execute("s1", "DELETE FROM users", 1, &c).await?;
    db.set_manual_commit("s1", false).await.unwrap();
    assert_eq!(count(&db).await, "4");
    // Disconnecting with an open transaction does not hang.
    db.set_manual_commit("s1", true).await.unwrap();
    db.execute("s1", "DELETE FROM users", 1, &c).await?;
    db.disconnect("s1").await;
    assert_eq!(count(&db).await, "4");
    Ok(())
}

/// A typed `ROLLBACK` or `COMMIT` ends the transaction, and manual mode goes on with a new one.
#[tokio::test]
async fn a_typed_end_of_a_manual_transaction_begins_another() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    for (end, kept) in [("rollback;", "3"), ("COMMIT", "4")] {
        db.set_manual_commit("s1", true).await?;
        db.execute("s1", "INSERT INTO users (name) VALUES ('dee')", 1, &c).await?;
        db.execute("s1", end, 1, &c).await?;
        db.execute("s1", "DELETE FROM users", 1, &c).await?;
        assert_eq!(count(&db).await, "0");
        db.finish_transaction("s1", false).await?;
        assert_eq!(count(&db).await, kept, "{end}: the statement after it was not committed");
        // Nothing is open right after a typed end: the buttons have nothing to do.
        db.execute("s1", end, 1, &c).await.unwrap();
        db.finish_transaction("s1", true).await?;
        db.set_manual_commit("s1", false).await?;
    }
    Ok(())
}

#[tokio::test]
async fn a_typed_commit_keeps_the_temporary_tables_of_a_manual_console() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.set_manual_commit("s1", true).await?;
    for sql in ["CREATE TEMP TABLE kept (id INTEGER)", "COMMIT", "INSERT INTO kept VALUES (1)"] {
        db.execute("s1", sql, 1, &c).await?;
    }
    Ok(())
}

#[tokio::test]
async fn visibility_edits_preserve_the_held_transaction() -> IdeResult<()> {
    let (tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.set_manual_commit("s1", true).await?;
    db.execute("s1", "INSERT INTO users (name) VALUES ('dee')", 1, &c).await?;
    assert_eq!(count(&db).await, "4");

    let mut source = db.source("s1")?;
    source.introspection.all_schemas = false;
    source.introspection.schemas.clear();
    db.save_sources(vec![source.clone()]).await?;
    assert!(db.is_connected("s1"), "saving rules must keep the active connection");
    assert_eq!(count(&db).await, "4", "the held transaction must still see its uncommitted row");
    db.save_source_visibility(
        "s1",
        &["main".into()],
        DbVisibilityChange::Schemas { selection: DbSchemaSelection { all: true, names: vec![] } },
    )?;
    assert!(db.source("s1")?.introspection.all_schemas);
    assert_eq!(count(&db).await, "4", "the scoped save must keep the live transaction");
    source = db.source("s1")?;
    source.virtual_foreign_keys = vec![DbVirtualForeignKey { table: "users".into(), ..Default::default() }];
    db.save_sources(vec![source.clone()]).await?;
    assert_eq!(db.source("s1")?.virtual_foreign_keys, source.virtual_foreign_keys);
    assert_eq!(count(&db).await, "4", "declaring a virtual foreign key must keep the live transaction");

    db.reconcile_sources().await;
    let root = tmp.path();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let other = DbManager::new(root.to_path_buf(), root.join("passwords.json"), root.join("history.json"), ssh);
    source = db.source("s1")?;
    source.introspection.object_filter = "user*".into();
    other.save_sources(vec![source.clone()]).await?;
    assert!(db.reconcile_sources().await);
    assert_eq!(count(&db).await, "4", "a visibility edit from another window must keep the transaction");
    db.finish_transaction("s1", true).await?;
    assert_eq!(count(&db).await, "4");

    source.introspection.show_system = true;
    db.save_sources(vec![source]).await?;
    assert!(!db.is_connected("s1"), "raw metadata option changes keep their invalidation path");
    Ok(())
}

#[tokio::test]
async fn visibility_save_does_not_mask_an_unreconciled_connection_edit() -> IdeResult<()> {
    let (tmp, db) = setup().await;
    let first = db.source("s1")?;
    let second = DataSource { id: "s2".into(), name: "Another source".into(), ..first.clone() };
    db.save_sources(vec![first.clone(), second.clone()]).await?;
    db.reconcile_sources().await;
    assert!(db.is_connected("s1"));

    let root = tmp.path();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let external = DbManager::new(root.to_path_buf(), root.join("passwords.json"), root.join("history.json"), ssh);
    external.save_sources(vec![DataSource { read_only: true, ..first }, second]).await?;
    db.save_source_visibility(
        "s2",
        &["main".into()],
        DbVisibilityChange::Schemas { selection: DbSchemaSelection { all: false, names: vec![] } },
    )?;

    assert!(db.is_connected("s1"));
    assert!(db.reconcile_sources().await);
    assert!(!db.is_connected("s1"));
    assert!(!db.source("s2")?.introspection.all_schemas);
    Ok(())
}

#[tokio::test]
async fn targets_name_a_database_of_a_data_source() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    assert_eq!(ide_db::split_target("s1"), ("s1", None));
    assert_eq!(ide_db::split_target("s1:app_dev"), ("s1", Some("app_dev")));
    assert_eq!(ide_db::split_target("s1:a:b"), ("s1", Some("a:b")));
    assert_eq!(ide_db::split_target("s1:"), ("s1", None));
    assert_eq!(db.source("s1:other")?.database, "other");
    assert_eq!(db.source("s1:other")?.id, "s1");
    assert!(db.source("nope:other").is_err());
    // Only PostgreSQL lists databases.
    assert!(db.databases("s1").await.is_err());
    db.disconnect_source("s1").await;
    assert!(db.connected().is_empty());
    Ok(())
}

#[tokio::test]
async fn ddl_of_tables_and_views() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    assert_eq!(
        db.ddl("s1", "main", "users").await?,
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT, avatar BLOB);\n\n\
         CREATE UNIQUE INDEX users_name ON users (name);\n"
    );
    assert_eq!(db.ddl("s1", "main", "named").await?, "CREATE VIEW named AS SELECT name FROM users;\n");
    assert!(db.ddl("s1", "main", "nope").await.is_err());
    Ok(())
}

#[tokio::test]
async fn explains_queries_without_running_them() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    let plan = db.explain("s1", "SELECT * FROM users WHERE id > 1 ORDER BY note;", &c, None).await?;
    let ops: Vec<_> = plan.iter().map(|n| n.operation.as_str()).collect();
    assert_eq!(ops, vec!["Index Scan", "Order By"]);
    assert!(plan[0].params.starts_with("table: users;"), "{}", plan[0].params);
    db.explain("s1", "DELETE FROM users", &c, None).await?;
    assert_eq!(count(&db).await, "3");
    Ok(())
}

#[tokio::test]
async fn records_executed_statements_in_the_query_history() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.execute("s1", "SELECT 1", 1, &c).await?;
    assert!(db.execute("s1", "SELECT nope", 1, &c).await.is_err());
    // Recorded off the async threads.
    let mut texts = Vec::new();
    for _ in 0..50 {
        texts = db.history("s1").await?.into_iter().map(|e| e.text).collect::<Vec<_>>();
        if texts.first().map(String::as_str) == Some("SELECT nope") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(texts[..2], ["SELECT nope", "SELECT 1"]);
    db.remove_history("s1", Some(vec!["SELECT 1".into()])).await?;
    assert!(!db.history("s1").await?.iter().any(|e| e.text == "SELECT 1"));
    db.remove_history("s1", None).await?;
    assert!(db.history("s1").await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn lists_triggers_and_their_ddl() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    db.execute("s1", "CREATE TRIGGER users_touch AFTER UPDATE ON users BEGIN SELECT 1; END", 1, &c).await?;
    let d = db.table_details("s1", "main", "users").await?;
    let triggers: Vec<_> = d.triggers.iter().map(|t| (t.name.as_str(), t.timing.as_str(), t.events.as_str())).collect();
    assert_eq!(triggers, vec![("users_touch", "after", "update")]);
    let ddl = db.object_ddl("s1", "main", ide_db::DbObjectKind::Trigger, "users_touch").await?;
    assert!(ddl.starts_with("CREATE TRIGGER users_touch"), "{ddl}");
    // SQLite has neither routines nor sequences.
    assert_eq!(db.schema_objects("s1", "main").await?, ide_db::SchemaObjects::default());
    Ok(())
}

#[tokio::test]
async fn scripts_and_execute_at_the_caret_keep_trigger_bodies_whole() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    // A script runs its statements one by one, as the console and Run SQL Script do.
    let script = "CREATE TABLE log (msg TEXT);\nCREATE TRIGGER users_added AFTER INSERT ON users BEGIN\n  \
                  INSERT INTO log VALUES ('added ' || NEW.name);\n  UPDATE users SET note = 'logged' WHERE id = NEW.id;\nEND;\n\
                  INSERT INTO users (name) VALUES ('dee');";
    for statement in ide_db::split::split(script, DbDriver::Sqlite) {
        db.execute("s1", &statement.text, 10, &c).await?;
    }
    let r = db
        .execute("s1", "SELECT (SELECT group_concat(msg) FROM log), (SELECT note FROM users WHERE name = 'dee')", 1, &c)
        .await?;
    assert_eq!(r.rows, [[Some("added dee".into()), Some("logged".into())]]);
    // Execute with the caret on the body's DELETE creates the trigger and deletes nothing.
    let console = "CREATE TRIGGER users_gone AFTER DELETE ON users BEGIN\n  DELETE FROM log;\nEND;";
    let caret = console.find("FROM log").unwrap() as u32;
    let statement = ide_db::split::statement_at(console, caret, DbDriver::Sqlite).unwrap();
    db.execute("s1", &statement.text, 10, &c).await?;
    let r = db
        .execute(
            "s1",
            "SELECT (SELECT count(*) FROM log), (SELECT count(*) FROM sqlite_master WHERE type = 'trigger')",
            1,
            &c,
        )
        .await?;
    assert_eq!(r.rows, [[Some("1".into()), Some("2".into())]]);
    Ok(())
}

#[tokio::test]
async fn applies_driver_properties_and_the_startup_script_on_connect() -> IdeResult<()> {
    let (tmp, db) = setup().await;
    let mut s = db.sources()?.remove(0);
    s.properties = vec![DbProperty { name: "cache_size".into(), value: "-1234".into() }];
    s.options = DbOptions {
        startup_script: "CREATE TEMP TABLE boot (x); INSERT INTO boot VALUES (7);".into(),
        ..Default::default()
    };
    db.save_sources(vec![s.clone()]).await?;
    let c = CancellationToken::new();
    let r = db.execute("s1", "SELECT (SELECT x FROM boot), (SELECT cache_size FROM pragma_cache_size)", 10, &c).await?;
    assert_eq!(r.rows, vec![vec![Some("7".into()), Some("-1234".into())]]);
    // URL only: the file comes from the URL.
    let url = format!("jdbc:sqlite:{}", tmp.path().join("app.db").display());
    db.save_sources(vec![DataSource { url_only: true, url, file: None, ..s }]).await?;
    assert_eq!(db.schemas("s1").await?, vec!["main"]);
    Ok(())
}

#[tokio::test]
async fn data_sources_edited_on_disk_close_their_connections() -> IdeResult<()> {
    let (tmp, db) = setup().await;
    std::fs::File::create(tmp.path().join("other.db")).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let _watch = db.watch_sources(Box::new(move || _ = tx.send(())))?;
    db.pool("s1").await?;
    assert_eq!(db.connected(), vec!["s1"]);

    // Our own save is no edit on disk.
    let mut sources = db.sources()?;
    sources[0].name = "renamed".into();
    db.save_sources(sources.clone()).await?;
    assert!(!db.reconcile_sources().await);

    // Edited outside the IDE (by hand, by an agent): the watcher reports it, and the
    // connection made with the old settings closes.
    db.pool("s1").await?;
    sources[0].file = Some("other.db".into());
    ide_db::source::save(tmp.path(), &sources)?;
    rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the watcher reports the edit");
    assert!(db.reconcile_sources().await);
    assert!(db.connected().is_empty());
    assert_eq!(db.sources()?[0].file.as_ref().map(|f| f.0.clone()), Some("other.db".into()));
    assert!(!db.reconcile_sources().await);
    Ok(())
}

/// A read-only query whose future is dropped or cancelled mid-flight must not leave
/// `PRAGMA query_only` on a pooled connection: a later write through the pool still works.
#[tokio::test]
async fn a_dropped_or_cancelled_read_only_query_leaves_the_pool_writable() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let pool = db.pool("s1").await?;
    // CPU-bound and touches no table, so it holds no file lock while it runs. Large enough that
    // it cannot finish within the 50 ms before the abort, even on a fast machine.
    let slow = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5000000) \
                SELECT count(*) FROM c";
    let spawn = |cancel: CancellationToken| {
        let pool = pool.clone();
        tokio::spawn(async move { pool.execute_read_only(slow, 1, &cancel).await })
    };

    // Dropped mid-query, as a timeout used to drop it.
    let handle = spawn(CancellationToken::new());
    tokio::time::sleep(Duration::from_millis(50)).await;
    handle.abort();
    let _ = handle.await;

    // Cancelled mid-query, as a cancelled MCP request does.
    let cancel = CancellationToken::new();
    let handle = spawn(cancel.clone());
    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel.cancel();
    let error = handle.await.unwrap().expect_err("the cancelled query returns an error");
    assert_eq!(error.kind, ErrorKind::Cancelled);

    // Let either worker finish: a dropped session's connection must close, not return with
    // query_only still on. Take every connection the pool has (4 pool + 4 console sessions) and
    // read the PRAGMA, so a poisoned slot cannot hide in the unchecked rest.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let c = CancellationToken::new();
    let mut held = Vec::new();
    for _ in 0..8 {
        let mut conn = ide_db::Held::acquire(&pool).await?;
        let rows = conn.execute(&pool, "PRAGMA query_only", 1, &c).await?.rows;
        assert_eq!(rows, vec![vec![Some("0".into())]], "a pooled connection kept query_only");
        held.push(conn);
    }
    drop(held);

    // A pool slot that kept query_only would answer SQLITE_READONLY, intermittently.
    for n in 0..20 {
        let sql = format!("INSERT INTO users (name) VALUES ('after{n}')");
        pool.execute(&sql, 1, &c).await?;
    }
    let rows = pool.execute("SELECT count(*) FROM users WHERE name LIKE 'after%'", 1, &c).await?.rows;
    assert_eq!(rows, vec![vec![Some("20".into())]]);
    Ok(())
}

#[tokio::test]
async fn lists_the_elements_of_every_table_of_a_schema() -> IdeResult<()> {
    let (tmp, db) = setup().await;
    let c = CancellationToken::new();
    for stmt in [
        "CREATE TABLE order_items (line INT, order_id INT, user INT REFERENCES Users ON DELETE CASCADE, \
         PRIMARY KEY (order_id, line))",
        "CREATE TRIGGER items_added AFTER INSERT ON order_items BEGIN SELECT 1; END",
    ] {
        db.execute("s1", stmt, 1, &c).await?;
    }
    // A virtual table whose extension isn't loaded here, as sqlite-vec makes them. The new schema version
    // makes the open connections read the schema again.
    let raw = sqlx::sqlite::SqliteConnectOptions::new().filename(tmp.path().join("app.db"));
    let mut raw = raw.pragma("writable_schema", "ON").connect().await.unwrap();
    let vectors = "INSERT INTO sqlite_master \
                   VALUES ('table', 'vectors', 'vectors', 0, 'CREATE VIRTUAL TABLE vectors USING vec0(item)'); \
                   PRAGMA schema_version = 1000";
    sqlx::raw_sql(vectors).execute(&mut raw).await.unwrap();
    raw.close().await.unwrap();
    assert_eq!(
        crate::common::element_lines(&db.table_elements("s1", "main").await?),
        [
            "order_items key (order_id, line)",
            "order_items index sqlite_autoindex_order_items_1 (order_id, line) unique true Some(Primary)",
            "order_items foreign key - (user) to Users (id) Some(Cascade)",
            "order_items trigger items_added after insert",
            // A rowid key has no index.
            "users key (id)",
            "users index users_name (name) unique true None",
        ]
    );
    Ok(())
}

#[tokio::test]
async fn sqlite_has_no_server_or_database_objects() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let objects = db.server_objects("s1").await?;
    assert_eq!((objects.server, objects.database), (vec![], vec![]));
    Ok(())
}

#[tokio::test]
async fn tells_computed_and_generated_columns() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    // On the heap: in a debug build the states of this many calls overflow the test thread's stack.
    let execute = |sql: &'static str| Box::pin(db.execute("s1", sql, 10, &c));
    let details = |table: &'static str| Box::pin(db.table_details("s1", "main", table));
    let create = "CREATE TABLE Orders (id INTEGER PRIMARY KEY AUTOINCREMENT, price INT, \
                  doubled INT AS (price * 2), total INT GENERATED ALWAYS AS (price * 3) STORED, note TEXT DEFAULT 'new')";
    execute(create).await?;
    // SQLite compares table names without case.
    let orders = details("orders").await?;
    let names: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["id", "price", "doubled", "total", "note"]);
    assert_eq!(crate::common::computed_and_generated(&orders), (vec!["doubled", "total"], vec!["id"]));
    // A plain INTEGER PRIMARY KEY is not declared AUTOINCREMENT.
    let users = details("users").await?;
    assert_eq!(crate::common::computed_and_generated(&users), (vec![], vec![]));
    // Tables that only name the word: SQLite fills neither key.
    let line = "CREATE TABLE line (order_id INTEGER, product_id INTEGER, autoincrement_from INT, \
                PRIMARY KEY (order_id, product_id))";
    let code = "CREATE TABLE code (id INTEGER PRIMARY KEY, autoincrement_from INT) WITHOUT ROWID";
    for (table, create) in [("line", line), ("code", code)] {
        execute(create).await?;
        let found = details(table).await?;
        assert_eq!(crate::common::computed_and_generated(&found), (vec![], vec![]), "{table}");
    }
    // A virtual table's hidden columns, here `note_search` and `rank`, are not in `SELECT *`.
    execute("CREATE VIRTUAL TABLE note_search USING fts5(title, body)").await?;
    let notes = details("note_search").await?;
    assert_eq!(notes.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["title", "body"]);
    Ok(())
}

#[tokio::test]
async fn tells_generated_columns_without_their_expression() -> IdeResult<()> {
    let (_tmp, db) = setup().await;
    let c = CancellationToken::new();
    let create = "CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, price INT, \
                  doubled INT AS (price * 2), total INT GENERATED ALWAYS AS (price * 3) STORED)";
    Box::pin(db.execute("s1", create, 10, &c)).await?;
    let orders = Box::pin(db.table_details("s1", "main", "orders")).await?;
    // SQLite has the expression only in the table's text.
    assert_eq!(crate::common::filled_columns(&orders), ["id ByDefault", "doubled Virtual", "total Stored"]);
    Ok(())
}

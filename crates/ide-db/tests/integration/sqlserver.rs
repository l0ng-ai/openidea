//! Live SQL Server checks, skipped unless OPENIDEA_TEST_SQLSERVER=host:port:user:password
//! names a throwaway server.

use ide_core::CancellationToken;
use ide_db::{DataSource, DbDriver, DbManager, DbSslMode, Held, Pool};
use std::time::Duration;

#[tokio::test]
async fn sqlserver_values_paging_transactions_and_cancellation() {
    let Ok(server) = std::env::var("OPENIDEA_TEST_SQLSERVER") else { return };
    let mut parts = server.splitn(4, ':');
    let source = DataSource {
        driver: DbDriver::SqlServer,
        host: parts.next().unwrap().into(),
        port: Some(parts.next().unwrap().parse().unwrap()),
        user: parts.next().unwrap().into(),
        database: "tempdb".into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    let pool = Pool::connect(&source, parts.next(), None).await.unwrap();
    let cancel = CancellationToken::new();
    let mut held = Held::acquire(&pool).await.unwrap();
    let table = format!("tempdb.dbo.oi_pr276_values_{}", std::process::id());
    held.command(&format!("CREATE TABLE {table} (id int PRIMARY KEY, d decimal(38, 7), dt datetime2(7), guid uniqueidentifier, m money, tiny tinyint, x xml)")).await.unwrap();
    held.command(&format!("INSERT INTO {table} VALUES (1, 12345678901234567890.1234567, '2024-02-29T12:34:56.1234567', 'abcdef01-2345-6789-abcd-ef0123456789', 12.3400, 255, '<a/>'), (2, NULL, NULL, NULL, NULL, NULL, NULL)")).await.unwrap();
    let r = held.execute(&pool, &format!("SELECT * FROM {table} ORDER BY id"), 1, &cancel).await.unwrap();
    assert!(r.has_more);
    assert_eq!(
        r.rows[0],
        [
            "1",
            "12345678901234567890.1234567",
            "2024-02-29 12:34:56.1234567",
            "abcdef01-2345-6789-abcd-ef0123456789",
            "12.3400",
            "255",
            "<a/>"
        ]
        .map(|s| Some(s.to_owned()))
    );
    let r = held.execute(&pool, &format!("SELECT * FROM {table} WHERE id = 2"), 5, &cancel).await.unwrap();
    assert!(!r.has_more);
    assert!(r.rows[0][1..].iter().all(Option::is_none));
    let r = held.execute(&pool, &format!("SELECT * FROM {table} WHERE id = 3"), 5, &cancel).await.unwrap();
    assert_eq!(r.columns.len(), 7);
    assert!(r.rows.is_empty());
    let r = held.execute(&pool,
        "SELECT CAST('2024-02-29T00:15:00.1234567+05:30' AS datetimeoffset(7)), CAST('2024-02-29' AS date), CAST('12:34:56.1234567' AS time(7)), CAST('2024-02-29T12:34:56.007' AS datetime), CAST('2024-02-29T12:34:00' AS smalldatetime), CAST(-12.3400 AS smallmoney)",
        1, &cancel).await.unwrap();
    assert_eq!(
        r.rows[0],
        [
            "2024-02-29 00:15:00.1234567+05:30",
            "2024-02-29",
            "12:34:56.1234567",
            "2024-02-29 12:34:56.007",
            "2024-02-29 12:34:00",
            "-12.3400"
        ]
        .map(|s| Some(s.to_owned()))
    );
    held.command(&format!("DROP TABLE {table}")).await.unwrap();
    drop(held);

    // A unique permanent table lets transaction calls acquire any pooled connection.
    let table = format!("tempdb.dbo.oi_pr276_{}", std::process::id());
    pool.execute(&format!("CREATE TABLE {table} (id int PRIMARY KEY, v int)"), 1, &cancel).await.unwrap();
    pool.transaction(&[(format!("INSERT INTO {table} VALUES (1, 10)"), true)]).await.unwrap();
    for failing in [format!("INSERT INTO {table} VALUES (1, 20)"), format!("UPDATE {table} SET v = 30 WHERE id = 999")]
    {
        assert!(
            pool.transaction(&[(format!("UPDATE {table} SET v = 99 WHERE id = 1"), true), (failing, true)])
                .await
                .is_err()
        );
        assert_eq!(pool.rows(&format!("SELECT v FROM {table}"), 1).await.unwrap()[0][0].as_deref(), Some("10"));
        assert_eq!(pool.rows("SELECT @@TRANCOUNT", 1).await.unwrap()[0][0].as_deref(), Some("0"));
    }
    assert_eq!(pool.transaction(&[(format!("UPDATE {table} SET v = 11 WHERE id = 1"), true)]).await.unwrap(), 1);
    pool.execute(&format!("DROP TABLE {table}"), 1, &cancel).await.unwrap();

    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    let task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        stop.cancel();
    });
    assert!(
        tokio::time::timeout(Duration::from_secs(2), pool.execute("WAITFOR DELAY '00:00:10'; SELECT 1", 1, &cancel))
            .await
            .unwrap()
            .is_err()
    );
    task.await.unwrap();
    assert_eq!(pool.rows("SELECT 1", 1).await.unwrap()[0][0].as_deref(), Some("1"));
}

/// Edits made from what the grid shows: a binary cell is `0x…` hex.
#[tokio::test]
async fn sqlserver_submits_binary_keys_and_values_as_bytes() {
    let Ok(server) = std::env::var("OPENIDEA_TEST_SQLSERVER") else { return };
    let mut parts = server.splitn(4, ':');
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = ide_db::DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "s".into(),
        name: "sqlserver".into(),
        driver: DbDriver::SqlServer,
        host: parts.next().unwrap().into(),
        port: Some(parts.next().unwrap().parse().unwrap()),
        user: parts.next().unwrap().into(),
        database: "tempdb".into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    }])
    .await
    .unwrap();
    db.set_password("s", parts.next().map(str::to_owned), false).await.unwrap();
    let c = CancellationToken::new();
    let table = format!("oi_binary_{}", std::process::id());
    db.execute(
        "s",
        &format!("CREATE TABLE dbo.{table} (id varbinary(16) PRIMARY KEY, name nvarchar(20), data varbinary(8))"),
        1,
        &c,
    )
    .await
    .unwrap();
    db.execute("s", &format!("INSERT INTO dbo.{table} VALUES (0x0102, 'a', 0xCAFE), (0x0304, 'b', NULL)"), 1, &c)
        .await
        .unwrap();
    let page = db.table_page("s", "dbo", &table, None, &[], 0, 10, &c).await.unwrap();
    let mut ids: Vec<_> = page.result.rows.iter().map(|r| r[0].clone().unwrap()).collect();
    ids.sort();
    assert_eq!(ids, ["0x0102", "0x0304"]);
    let cell = |column: &str, value: &str| ide_db::CellValue { column: column.into(), value: Some(value.into()) };
    let edits = [
        ide_db::DbRowEdit::Update {
            key: vec![cell("id", "0x0102")],
            values: vec![cell("name", "O'林"), cell("data", "0xCAFF")],
        },
        ide_db::DbRowEdit::Delete { key: vec![cell("id", "0x0304")] },
    ];
    assert_eq!(db.apply_edits("s", "dbo", &table, &edits).await.unwrap(), 2);
    let r = db
        .execute(
            "s",
            &format!("SELECT CONVERT(varchar(40), id, 1), name, CONVERT(varchar(40), data, 1) FROM dbo.{table}"),
            10,
            &c,
        )
        .await
        .unwrap();
    assert_eq!(r.rows, [["0x0102", "O'林", "0xCAFF"].map(|v| Some(v.to_owned()))]);
    db.execute("s", &format!("DROP TABLE dbo.{table}"), 1, &c).await.unwrap();
}

#[tokio::test]
async fn sqlserver_scripts_keep_go_batches_and_routine_bodies_whole() {
    let Ok(server) = std::env::var("OPENIDEA_TEST_SQLSERVER") else { return };
    let mut parts = server.splitn(4, ':');
    let source = DataSource {
        driver: DbDriver::SqlServer,
        host: parts.next().unwrap().into(),
        port: Some(parts.next().unwrap().parse().unwrap()),
        user: parts.next().unwrap().into(),
        database: "tempdb".into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    let pool = Pool::connect(&source, parts.next(), None).await.unwrap();
    let cancel = CancellationToken::new();
    let (table, proc) =
        (format!("dbo.oi_split_{}", std::process::id()), format!("dbo.oi_split_p_{}", std::process::id()));
    // An SSMS-style script, run statement by statement as the console does.
    let script = format!(
        "CREATE TABLE {table} (a int)\nGO\nCREATE PROCEDURE {proc} AS\nBEGIN\n  SET NOCOUNT ON;\n  \
         INSERT INTO {table} VALUES (1);\n  INSERT INTO {table} VALUES (2);\nEND\nGO\nEXEC {proc}"
    );
    for statement in ide_db::split::split(&script, DbDriver::SqlServer) {
        pool.execute(&statement.text, 10, &cancel).await.unwrap();
    }
    assert_eq!(pool.rows(&format!("SELECT count(*) FROM {table}"), 1).await.unwrap(), [[Some("2".into())]]);
    // Without GO, SQL Server reads the rest of the batch as the body.
    let body = format!("CREATE PROCEDURE {proc}_q AS SELECT 1 AS one; SELECT 2 AS two;");
    for statement in ide_db::split::split(&body, DbDriver::SqlServer) {
        pool.execute(&statement.text, 10, &cancel).await.unwrap();
    }
    let definition = pool.rows(&format!("SELECT OBJECT_DEFINITION(OBJECT_ID('{proc}_q'))"), 1).await.unwrap();
    assert_eq!(definition, [[Some(body)]]);
    pool.execute(&format!("DROP PROCEDURE {proc}; DROP PROCEDURE {proc}_q; DROP TABLE {table}"), 1, &cancel)
        .await
        .unwrap();
}

#[tokio::test]
async fn sqlserver_creates_from_a_held_model_and_force_drops_a_held_database() {
    let Ok(server) = std::env::var("OPENIDEA_TEST_SQLSERVER") else { return };
    let mut parts = server.splitn(4, ':');
    let (host, port, user, password) = (
        parts.next().unwrap(),
        parts.next().unwrap().parse().unwrap(),
        parts.next().unwrap(),
        parts.next().unwrap_or(""),
    );
    let source = |database: &str| DataSource {
        id: "s".into(),
        name: "sqlserver".into(),
        driver: DbDriver::SqlServer,
        host: host.into(),
        port: Some(port),
        user: user.into(),
        database: database.into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = ide_db::DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![source("master")]).await.unwrap();
    db.set_password("s", Some(password.into()), false).await.unwrap();
    let name = format!("oi_force_drop_{}", std::process::id());
    // The tree's connection to `model` would keep SQL Server from copying it.
    db.schemas("s:model").await.unwrap();
    db.create_database("s", "model", &format!("create database {name};")).await.unwrap();
    assert!(!db.is_connected("s:model"));

    let other = Pool::connect(&source(&name), Some(password), None).await.unwrap();
    let held = Held::acquire(&other).await.unwrap();
    let force = format!("alter database {name} set single_user with rollback immediate;\ndrop database {name};");
    db.drop_database("s", &name, &force).await.unwrap();
    assert!(!db.databases("s").await.unwrap().names.contains(&name));
    drop(held);
}

/// #5772: a case-sensitive collation resolves catalog names only in their declared case.
#[tokio::test]
async fn sqlserver_introspection_works_under_a_case_sensitive_collation() {
    use ide_db::sql;
    let Ok(server) = std::env::var("OPENIDEA_TEST_SQLSERVER") else { return };
    let parts = server.splitn(4, ':');
    let source = |database: &str| DataSource {
        driver: DbDriver::SqlServer,
        host: parts.clone().next().unwrap().into(),
        port: Some(parts.clone().nth(1).unwrap().parse().unwrap()),
        user: parts.clone().nth(2).unwrap().into(),
        database: database.into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    let password = parts.clone().nth(3);
    let name = format!("oi_cs_catalog_{}", std::process::id());
    let master = Pool::connect(&source("master"), password, None).await.unwrap();
    master.rows(&format!("CREATE DATABASE {name} COLLATE Latin1_General_CS_AS"), 1).await.unwrap();
    let pool = Pool::connect(&source(&name), password, None).await.unwrap();
    pool.rows("CREATE TABLE dbo.Parent (Id int PRIMARY KEY)", 1).await.unwrap();
    pool.rows("CREATE TABLE dbo.Child (Id int PRIMARY KEY, ParentId int CONSTRAINT FK_Child_Parent REFERENCES dbo.Parent (Id))", 1)
        .await
        .unwrap();
    pool.rows("CREATE VIEW dbo.Kids AS SELECT Id FROM dbo.Child", 1).await.unwrap();
    pool.rows("CREATE PROCEDURE dbo.Touch AS SELECT 1", 1).await.unwrap();
    let d = DbDriver::SqlServer;
    let cells = |rows: Vec<Vec<Option<String>>>| -> Vec<Vec<String>> {
        rows.into_iter().map(|r| r.into_iter().map(Option::unwrap_or_default).collect()).collect()
    };
    let schemas = cells(pool.rows(sql::schemas(d, false), 100).await.unwrap());
    assert!(schemas.contains(&vec!["dbo".to_owned()]));
    assert!(!schemas.iter().any(|s| s[0] == "INFORMATION_SCHEMA" || s[0] == "sys"));
    assert!(
        cells(pool.rows(sql::schemas(d, true), 100).await.unwrap()).contains(&vec!["INFORMATION_SCHEMA".to_owned()])
    );
    assert_eq!(
        cells(pool.rows(&sql::tables(d, "dbo"), 100).await.unwrap()),
        [["Child", "table", ""], ["Kids", "view", ""], ["Parent", "table", ""]]
    );
    assert_eq!(
        cells(pool.rows(&sql::columns(d, "dbo", "Child"), 100).await.unwrap())
            .iter()
            .map(|c| (c[0].as_str(), c[4].as_str()))
            .collect::<Vec<_>>(),
        [("Id", "1"), ("ParentId", "0")]
    );
    let fk = ["dbo", "Child", "FK_Child_Parent", "ParentId", "dbo", "Parent", "Id"];
    let own = cells(pool.rows(&sql::table_foreign_keys(d, "dbo", Some("Child")), 100).await.unwrap());
    assert_eq!(
        (&own[0][..7], &own[0][7..]),
        (&fk.map(String::from)[..], &["NO_ACTION", "NO_ACTION"].map(String::from)[..])
    );
    assert_eq!(cells(pool.rows(sql::foreign_keys(d), 100).await.unwrap()), [fk]);
    let mut whole_schema = vec![sql::indexes(d, "dbo", None), sql::triggers(d, "dbo", None)];
    whole_schema.extend(sql::checks(d, "dbo", None));
    whole_schema.extend(sql::server_objects(d).into_iter().flatten().map(|(_, q)| (*q).to_owned()));
    for q in whole_schema {
        pool.rows(&q, 100).await.unwrap_or_else(|e| panic!("{q}: {}", e.message));
    }
    assert_eq!(cells(pool.rows(&sql::completion_columns(d, sql::CompletionScope::All), 100).await.unwrap()).len(), 4);
    assert_eq!(cells(pool.rows(&sql::routines(d, "dbo").unwrap(), 100).await.unwrap())[0][..2], ["Touch", "procedure"]);
    let properties = cells(pool.rows(&sql::table_properties(d, "dbo", "Child").unwrap(), 100).await.unwrap());
    assert_eq!(properties, [["PRIMARY", "", "NONE", "NONE"]]);
    assert!(pool.rows(&sql::table_properties(d, "dbo", "Kids").unwrap(), 100).await.unwrap().is_empty());
    drop(pool);
    master
        .rows(&format!("ALTER DATABASE {name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {name}"), 1)
        .await
        .unwrap();
}

async fn manager(tmp: &tempfile::TempDir) -> Option<DbManager> {
    let server = std::env::var("OPENIDEA_TEST_SQLSERVER").ok()?;
    let mut parts = server.splitn(4, ':');
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "s".into(),
        name: "sqlserver".into(),
        driver: DbDriver::SqlServer,
        host: parts.next().unwrap().into(),
        port: Some(parts.next().unwrap().parse().unwrap()),
        user: parts.next().unwrap().into(),
        database: "tempdb".into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    }])
    .await
    .unwrap();
    db.set_password("s", parts.next().map(Into::into), false).await.unwrap();
    Some(db)
}

/// Modify Table lists a table's foreign keys with their actions and its check constraints, and the
/// statements it generates drop and add them.
#[tokio::test]
async fn sqlserver_foreign_keys_and_checks_are_listed_dropped_and_added() {
    use ide_db::DbReferentialAction as Action;
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_keys_{}", std::process::id());
    let run = async |statements: &[&str]| {
        for s in statements {
            db.execute("s", &s.replace("oi_keys", &schema), 10, &c).await.unwrap();
        }
    };
    let listed = async || {
        let d = db.table_details("s", &schema, "orders").await.unwrap();
        let keys: Vec<_> = d
            .foreign_keys
            .into_iter()
            .map(|k| (k.name.unwrap_or_default(), k.columns, k.ref_table, k.ref_columns, k.on_delete, k.on_update))
            .collect();
        (keys, d.checks.into_iter().map(|c| (c.name, c.expression)).collect::<Vec<_>>())
    };
    let s = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    run(&[
        "CREATE SCHEMA oi_keys",
        "CREATE TABLE oi_keys.pairs (a int, b int, PRIMARY KEY (a, b))",
        "CREATE TABLE oi_keys.orders (id int PRIMARY KEY, a int, b int, state varchar(10), \
         CONSTRAINT [odd]]check] CHECK (state IN ('new', 'it''s')), \
         CONSTRAINT [odd]]fk] FOREIGN KEY (b, a) REFERENCES oi_keys.pairs (a, b) ON DELETE CASCADE ON UPDATE SET NULL)",
    ])
    .await;
    let (keys, checks) = listed().await;
    assert_eq!(
        keys,
        [(
            "odd]fk".to_owned(),
            s(&["b", "a"]),
            "pairs".to_owned(),
            s(&["a", "b"]),
            Some(Action::Cascade),
            Some(Action::SetNull)
        )]
    );
    assert_eq!(checks, [("odd]check".to_owned(), "([state]='it''s' OR [state]='new')".to_owned())]);
    run(&[
        "alter table oi_keys.orders drop constraint [odd]]fk];",
        "alter table oi_keys.orders drop constraint [odd]]check];",
        "alter table oi_keys.orders add constraint orders_check check (a > 0);",
        "alter table oi_keys.orders add constraint orders_fk foreign key (a, b) references oi_keys.pairs (a, b) on delete set default;",
    ])
    .await;
    let (keys, checks) = listed().await;
    assert_eq!(
        keys,
        [(
            "orders_fk".to_owned(),
            s(&["a", "b"]),
            "pairs".to_owned(),
            s(&["a", "b"]),
            Some(Action::SetDefault),
            Some(Action::NoAction)
        )]
    );
    assert_eq!(checks, [("orders_check".to_owned(), "([a]>(0))".to_owned())]);
    run(&["DROP TABLE oi_keys.orders", "DROP TABLE oi_keys.pairs", "DROP SCHEMA oi_keys"]).await;
}

/// A table's triggers are listed with when they fire and on which statements, and Go to DDL reads
/// the definition of a trigger, a procedure and a function.
#[tokio::test]
async fn sqlserver_triggers_are_listed_and_definitions_are_read() {
    use ide_db::DbObjectKind as Kind;
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_triggers_{}", std::process::id());
    let run = async |statements: &[&str]| {
        for s in statements {
            db.execute("s", &s.replace("oi_triggers", &schema), 10, &c).await.unwrap();
        }
    };
    run(&[
        "CREATE SCHEMA oi_triggers",
        "CREATE TABLE oi_triggers.orders (id int PRIMARY KEY)",
        "CREATE TRIGGER oi_triggers.log_change ON oi_triggers.orders AFTER DELETE, INSERT, UPDATE AS RETURN",
        "CREATE TRIGGER oi_triggers.no_delete ON oi_triggers.orders INSTEAD OF DELETE AS RETURN",
        "CREATE PROCEDURE oi_triggers.[close]]order's] AS SELECT 1",
        "CREATE FUNCTION oi_triggers.one() RETURNS int AS BEGIN RETURN 1 END",
    ])
    .await;
    let details = db.table_details("s", &schema, "orders").await.unwrap();
    let triggers: Vec<_> =
        details.triggers.iter().map(|t| (t.name.as_str(), t.timing.as_str(), t.events.as_str())).collect();
    assert_eq!(
        triggers,
        [("log_change", "after", "insert or update or delete"), ("no_delete", "instead of", "delete")]
    );
    for (kind, name, ddl) in [
        (
            Kind::Trigger,
            "no_delete",
            "CREATE TRIGGER oi_triggers.no_delete ON oi_triggers.orders INSTEAD OF DELETE AS RETURN;\n",
        ),
        (Kind::Procedure, "close]order's", "CREATE PROCEDURE oi_triggers.[close]]order's] AS SELECT 1;\n"),
        (Kind::Function, "one", "CREATE FUNCTION oi_triggers.one() RETURNS int AS BEGIN RETURN 1 END;\n"),
    ] {
        let read = db.object_ddl("s", &schema, kind, name).await.unwrap();
        assert_eq!(read, ddl.replace("oi_triggers", &schema));
    }
    run(&[
        "DROP TABLE oi_triggers.orders",
        "DROP PROCEDURE oi_triggers.[close]]order's]",
        "DROP FUNCTION oi_triggers.one",
        "DROP SCHEMA oi_triggers",
    ])
    .await;
}

/// Modify Table's column changes: the type is read as `alter column` needs it back, and the
/// statements the dialog generates keep the length, collation and default.
#[tokio::test]
async fn sqlserver_columns_are_read_with_their_full_type_and_changed() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_columns_{}", std::process::id());
    let run = async |statements: &[&str]| {
        for s in statements {
            db.execute("s", &s.replace("oi_columns", &schema), 10, &c).await.unwrap();
        }
    };
    let listed = async |table: &str| -> Vec<_> {
        let d = db.table_details("s", &schema, table).await.unwrap();
        d.columns.into_iter().map(|c| (c.name, c.data_type, c.nullable, c.default, c.default_constraint)).collect()
    };
    run(&[
        "CREATE SCHEMA oi_columns",
        "CREATE TABLE oi_columns.types (a varchar(10), b nvarchar(max), c nchar(3), d varbinary(16), e decimal(10, 2), \
         f datetime2(3), g time(0), h datetime, i float, j int, k varchar(5) COLLATE Latin1_General_BIN2, l xml, m text)",
        "CREATE TABLE oi_columns.orders (id int NOT NULL, state varchar(10) CONSTRAINT [odd]]df] DEFAULT 'new', \
         code varchar(5) COLLATE Latin1_General_BIN2, qty int DEFAULT 1)",
        "INSERT INTO oi_columns.orders (id, code) VALUES (1, 'abc')",
    ])
    .await;
    let types: Vec<_> = listed("types").await.into_iter().map(|c| c.1).collect();
    assert_eq!(
        types,
        [
            "varchar(10)",
            "nvarchar(max)",
            "nchar(3)",
            "varbinary(16)",
            "decimal(10,2)",
            "datetime2(3)",
            "time(0)",
            "datetime",
            "float",
            "int",
            "varchar(5) collate Latin1_General_BIN2",
            "xml",
            "text"
        ]
    );
    let orders = listed("orders").await;
    assert_eq!((orders[1].3.as_deref(), orders[1].4.as_deref()), (Some("('new')"), Some("odd]df")));
    assert_eq!(orders[0].4, None);
    let qty_default = orders[3].4.clone().unwrap();
    run(&[
        "exec sp_rename N'oi_columns.orders.state', N'the state', N'COLUMN';",
        "alter table oi_columns.orders drop constraint [odd]]df];",
        "alter table oi_columns.orders alter column [the state] nvarchar(20) not null;",
        "alter table oi_columns.orders add constraint [odd]]df] default ('new') for [the state];",
        "alter table oi_columns.orders alter column code varchar(5) collate Latin1_General_BIN2 not null;",
        &format!("alter table oi_columns.orders drop constraint {qty_default};"),
        "alter table oi_columns.orders drop column qty;",
        "alter table oi_columns.orders add note varchar(20) default 'x' not null;",
        "alter table oi_columns.orders add extra int constraint [extra]]df] default 0;",
        "alter table oi_columns.orders drop constraint [extra]]df], column extra;",
        "exec sp_rename N'oi_columns.orders', N'sales';",
    ])
    .await;
    let sales = listed("sales").await;
    let s = |s: &str| s.to_owned();
    assert_eq!(sales[1], (s("the state"), s("nvarchar(20)"), false, Some(s("('new')")), Some(s("odd]df"))));
    assert_eq!(sales[2], (s("code"), s("varchar(5) collate Latin1_General_BIN2"), false, None, None));
    assert_eq!((sales[3].0.as_str(), sales[3].1.as_str(), sales[3].2), ("note", "varchar(20)", false));
    assert_eq!(sales.len(), 4);
    run(&["DROP TABLE oi_columns.sales", "DROP TABLE oi_columns.types", "DROP SCHEMA oi_columns"]).await;
}

/// Modify Table's properties: filegroup, partition scheme and data compression are read, and the
/// statement the dialog generates changes the compression of every partition and keeps the rows.
#[tokio::test]
async fn sqlserver_table_properties_are_read_and_the_compression_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("oi_props_{}", std::process::id());
    let run = async |statement: String| {
        db.execute("s", &statement, 10, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message))
    };
    // Filegroup, partitioning and data compression.
    let read = async |table: &str| {
        let d = db.table_details("s", &name, table).await.unwrap();
        let options = d.storage_options.map(|o| o.into_iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>());
        (d.tablespace, d.partitioning, options.map(|o| o.join(",")))
    };
    let some = |v: &str| Some(v.to_owned());
    for statement in [
        format!("create schema {name}"),
        format!("create partition function {name}_f (int) as range right for values (10, 20)"),
        format!("create partition scheme {name}_s as partition {name}_f all to ([primary])"),
        format!("create table {name}.heap (id int)"),
        format!("create table {name}.split (id int not null primary key, at int) on {name}_s (id)"),
        format!("create table {name}.packed (id int, index packed_cs clustered columnstore) on {name}_s (id)"),
        format!("create view {name}.seen as select id from {name}.heap"),
        format!("insert into {name}.split values (1, 1), (15, 1), (25, 1)"),
        format!("alter table {name}.split rebuild partition = 2 with (data_compression = page)"),
        format!("alter table {name}.packed rebuild partition = 2 with (data_compression = columnstore_archive)"),
    ] {
        run(statement).await;
    }
    let scheme = some(&format!("{name}_s (id)"));
    assert_eq!(read("heap").await, (some("PRIMARY"), None, some("data_compression=none")));
    assert_eq!(read("split").await, (None, scheme.clone(), some("data_compression=mixed")));
    assert_eq!(read("packed").await, (None, scheme.clone(), some("data_compression=mixed columnstore")));
    assert_eq!(read("seen").await, (None, None, None));
    for (table, compression) in [("heap", "page"), ("split", "row"), ("packed", "columnstore")] {
        run(format!("alter table {name}.{table} rebuild with (data_compression = {compression});")).await;
        assert_eq!(read(table).await.2, Some(format!("data_compression={compression}")));
    }
    assert_eq!(run(format!("select count(*) from {name}.split")).await.rows[0][0], some("3"));
    for statement in [
        format!("drop view {name}.seen"),
        format!("drop table {name}.heap, {name}.split, {name}.packed"),
        format!("drop partition scheme {name}_s"),
        format!("drop partition function {name}_f"),
        format!("drop schema {name}"),
    ] {
        run(statement).await;
    }
}

#[tokio::test]
async fn sqlserver_lists_the_elements_of_every_table_of_a_schema() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_elements_{}", std::process::id());
    let run = async |statements: &[&str]| {
        for s in statements {
            db.execute("s", &s.replace("oi_elements", &schema), 1, &c).await.unwrap();
        }
    };
    run(&[
        "CREATE SCHEMA oi_elements",
        "CREATE TABLE oi_elements.customers (id int CONSTRAINT customers_key PRIMARY KEY, \
         email varchar(40) CONSTRAINT customers_email UNIQUE)",
        "CREATE TABLE oi_elements.order_items (line int, order_id int, customer int, \
         CONSTRAINT items_key PRIMARY KEY (order_id, line), CONSTRAINT items_line CHECK (line > 0), \
         CONSTRAINT items_customer FOREIGN KEY (customer) REFERENCES oi_elements.customers (id) ON DELETE CASCADE)",
        "CREATE INDEX items_by_line ON oi_elements.order_items (line, customer)",
        "CREATE TRIGGER oi_elements.items_touch ON oi_elements.order_items AFTER INSERT, DELETE AS SET NOCOUNT ON",
    ])
    .await;
    assert_eq!(
        crate::common::element_lines(&db.table_elements("s", &schema).await.unwrap()),
        [
            "customers key (id)",
            "customers index customers_email (email) unique true Some(Unique)",
            "customers index customers_key (id) unique true Some(Primary)",
            "order_items key (order_id, line)",
            "order_items index items_by_line (line, customer) unique false None",
            "order_items index items_key (order_id, line) unique true Some(Primary)",
            "order_items foreign key items_customer (customer) to customers (id) Some(Cascade)",
            "order_items check items_line ([line]>(0))",
            "order_items trigger items_touch after insert or delete",
        ]
    );
    run(&["DROP TABLE oi_elements.order_items", "DROP TABLE oi_elements.customers", "DROP SCHEMA oi_elements"]).await;
}

#[tokio::test]
async fn sqlserver_lists_server_and_database_objects() {
    use crate::common::{kinds, objects};
    use ide_db::DbServerObjectKind as Kind;
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("oi_objects_{}", std::process::id());
    db.execute("s", &format!("CREATE DATABASE {name}"), 1, &c).await.unwrap();
    let target = format!("s:{name}");
    for stmt in [
        format!("CREATE LOGIN {name} WITH PASSWORD = 'Oi_objects_1'"),
        format!("CREATE USER shopkeeper FOR LOGIN {name}"),
        "CREATE ROLE readers".to_owned(),
        format!("EXEC sp_addlinkedserver @server = '{name}', @srvproduct = 'SQL Server'"),
    ] {
        db.execute(&target, &stmt, 1, &c).await.unwrap();
    }
    let all = db.server_objects(&target).await.unwrap();
    assert_eq!(kinds(&all.server), "Login ServerRole LinkedServer");
    let logins = objects(&all.server, Kind::Login);
    assert!(logins.contains(&"sa".to_owned()) && logins.contains(&name), "{logins:?}");
    assert!(objects(&all.server, Kind::ServerRole).contains(&"sysadmin".to_owned()));
    assert_eq!(objects(&all.server, Kind::LinkedServer), [name.as_str()]);
    assert_eq!(kinds(&all.database), "User Role");
    assert_eq!(objects(&all.database, Kind::User), ["dbo", "guest", "INFORMATION_SCHEMA", "shopkeeper", "sys"]);
    let roles = objects(&all.database, Kind::Role);
    assert!(roles.contains(&"db_owner".to_owned()) && roles.contains(&"readers".to_owned()), "{roles:?}");
    db.disconnect(&target).await;
    for stmt in [
        format!("EXEC sp_dropserver '{name}'"),
        format!("ALTER DATABASE {name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {name}"),
        format!("DROP LOGIN {name}"),
    ] {
        db.execute("s", &stmt, 1, &c).await.unwrap();
    }
}

#[tokio::test]
async fn sqlserver_tells_computed_and_generated_columns() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_generated_{}", std::process::id());
    for stmt in [
        format!("CREATE SCHEMA {schema}"),
        format!(
            "CREATE TABLE {schema}.orders (id int IDENTITY PRIMARY KEY, price int, doubled AS price * 2, \
             total AS price * 3 PERSISTED, note varchar(10) CONSTRAINT {schema}_note DEFAULT 'new')"
        ),
    ] {
        db.execute("s", &stmt, 10, &c).await.unwrap();
    }
    let orders = db.table_details("s", &schema, "orders").await.unwrap();
    assert_eq!(crate::common::computed_and_generated(&orders), (vec!["doubled", "total"], vec!["id"]));
    assert_eq!(orders.columns[4].default_constraint, Some(format!("{schema}_note")));
    for stmt in [format!("DROP TABLE {schema}.orders"), format!("DROP SCHEMA {schema}")] {
        db.execute("s", &stmt, 10, &c).await.unwrap();
    }
}

#[tokio::test]
async fn sqlserver_tells_expressions_and_identity_seeds() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let schema = format!("oi_expression_{}", std::process::id());
    for stmt in [
        format!("CREATE SCHEMA {schema}"),
        format!(
            "CREATE TABLE {schema}.orders (id int IDENTITY(1000, 5), price int, doubled AS price * 2, \
             total AS price * 3 PERSISTED)"
        ),
    ] {
        db.execute("s", &stmt, 10, &c).await.unwrap();
    }
    let orders = db.table_details("s", &schema, "orders").await.unwrap();
    assert_eq!(
        crate::common::filled_columns(&orders),
        ["id Always 1000, 5", "doubled Virtual ([price]*(2))", "total Stored ([price]*(3))"]
    );
    for stmt in [format!("DROP TABLE {schema}.orders"), format!("DROP SCHEMA {schema}")] {
        db.execute("s", &stmt, 10, &c).await.unwrap();
    }
}

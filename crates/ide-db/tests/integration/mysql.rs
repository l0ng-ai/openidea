//! Introspection against a real MySQL / MariaDB server, skipped unless
//! `OPENIDEA_TEST_MYSQL=host:port:user:password` names a throwaway server.

use ide_core::{CancellationToken, IdeResult};
use ide_db::{
    CellValue, ConsoleId, DataSource, DbDriver, DbManager, DbOptions, DbProperty, DbReferentialAction, DbRowEdit,
    QueryResult,
};

const SCHEMAS: [&str; 2] = ["oi_bin_meta", "oi_数据"];

fn server() -> Option<(String, u16, String, String)> {
    let v = std::env::var("OPENIDEA_TEST_MYSQL").ok()?;
    let mut it = v.splitn(4, ':');
    Some((it.next()?.into(), it.next()?.parse().ok()?, it.next()?.into(), it.next().unwrap_or("").into()))
}

async fn manager(tmp: &tempfile::TempDir, startup_script: &str) -> Option<DbManager> {
    manager_with_properties(tmp, startup_script, Vec::new()).await
}

#[tokio::test]
async fn table_sizes_report_mysql_data_and_indexes() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let schema = format!("oi_sizes_{}", uuid::Uuid::new_v4().simple());
    let c = CancellationToken::new();
    assert!(db.connected_table_sizes("m", &schema).await.is_err());
    for sql in [
        format!("CREATE DATABASE `{schema}`"),
        format!(
            "CREATE TABLE `{schema}`.orders (id integer PRIMARY KEY, label varchar(40), INDEX(label)) ENGINE=InnoDB"
        ),
        format!("INSERT INTO `{schema}`.orders VALUES (1, 'paid'), (2, 'shipped')"),
        format!("CREATE VIEW `{schema}`.orders_view AS SELECT * FROM `{schema}`.orders"),
    ] {
        db.execute("m", &sql, 1, &c).await?;
    }
    let sizes = db.connected_table_sizes("m", &schema).await?;
    assert_eq!(sizes.len(), 1, "{sizes:?}");
    let size = &sizes[0];
    assert_eq!(size.name, "orders");
    let index_bytes = size.index_bytes.expect("orders has a known index size");
    assert!(size.data_bytes > 0 && index_bytes > 0);
    assert_eq!(size.total_bytes, size.data_bytes + index_bytes);
    let expected = db
        .execute(
            "m",
            &format!("SELECT data_length, index_length FROM information_schema.tables WHERE table_schema = '{schema}' AND table_name = 'orders'"),
            1,
            &c,
        )
        .await?;
    assert_eq!(expected.rows[0], [Some(size.data_bytes.to_string()), Some(index_bytes.to_string())]);
    db.execute("m", &format!("DROP DATABASE `{schema}`"), 1, &c).await?;
    Ok(())
}

async fn manager_with_properties(
    tmp: &tempfile::TempDir,
    startup_script: &str,
    properties: Vec<DbProperty>,
) -> Option<DbManager> {
    let (host, port, user, password) = server()?;
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "m".into(),
        name: "mysql".into(),
        driver: DbDriver::Mysql,
        host,
        port: Some(port),
        user,
        properties,
        options: DbOptions { startup_script: startup_script.into(), ..Default::default() },
        ..Default::default()
    }])
    .await
    .unwrap();
    db.set_password("m", Some(password), false).await.unwrap();
    Some(db)
}

async fn create_schemas(db: &DbManager) {
    let c = CancellationToken::new();
    for s in SCHEMAS {
        for stmt in [
            format!("DROP DATABASE IF EXISTS `{s}`"),
            format!("CREATE DATABASE `{s}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"),
            format!(
                "CREATE TABLE `{s}`.`用户` (id INT PRIMARY KEY, name VARCHAR(20) COLLATE utf8mb4_bin COMMENT '名字', \
                 raw VARBINARY(4)) COMMENT = '用户表'"
            ),
            format!("CREATE INDEX `名字` ON `{s}`.`用户` (name)"),
            format!("INSERT INTO `{s}`.`用户` VALUES (1, 'ann', 0xCAFE)"),
        ] {
            db.execute("m", &stmt, 10, &c).await.unwrap();
        }
    }
}

async fn assert_metadata_is_text(db: &DbManager) -> IdeResult<()> {
    let schemas = db.schemas("m").await?;
    for s in SCHEMAS {
        assert!(schemas.iter().any(|n| n == s), "{s} missing from {schemas:?}");
        let tables = db.tables("m", s).await?;
        assert_eq!(tables.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["用户"], "tables of {s}");
        assert_eq!(tables[0].comment.as_deref(), Some("用户表"));
        let d = db.table_details("m", s, "用户").await?;
        let cols: Vec<_> = d.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(cols, ["id", "name", "raw"]);
        assert_eq!(d.comment.as_deref(), Some("用户表"));
        let comments: Vec<_> = d.columns.iter().map(|c| c.comment.as_deref()).collect();
        assert_eq!(comments, [None, Some("名字"), None]);
        assert!(d.indexes.iter().any(|i| i.name == "名字"), "{:?}", d.indexes);
        assert!(db.ddl("m", s, "用户").await?.contains("CREATE TABLE `用户`"));
    }
    let completion = db.completion("m").await?;
    let json = serde_json::to_string(&completion).unwrap();
    assert!(json.contains("oi_数据") && json.contains("用户"), "{json}");
    Ok(())
}

// One test: both phases share the schemas they create.
#[tokio::test]
async fn metadata_names_are_text_whatever_the_column_collation() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    create_schemas(&db).await;
    // MySQL 8 sends `utf8mb3_bin` catalog names flagged BINARY (lower_case_table_names = 0).
    assert_metadata_is_text(&db).await?;
    // `_bin` text is text in the grid; true binary stays hex.
    let r = db.execute("m", "SELECT name, raw FROM `oi_数据`.`用户`", 10, &CancellationToken::new()).await?;
    assert_eq!(r.rows, vec![vec![Some("ann".to_owned()), Some("0xCAFE".to_owned())]]);

    // Every text column arrives with the `binary` collation.
    let tmp = tempfile::tempdir().unwrap();
    let raw = manager(&tmp, "SET character_set_results = binary").await.unwrap();
    assert_metadata_is_text(&raw).await
}

// A console's active schema: the connection that runs each autocommit statement
// is put in it first, so unqualified names resolve there (and not elsewhere).
// Its own schema names: tests of this file share one server but run in parallel.
#[tokio::test]
async fn active_schema_context_drives_the_executing_connection() -> IdeResult<()> {
    const A: &str = "oi_ctx_meta";
    const B: &str = "oi_ctx_data";
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for s in [A, B] {
        for stmt in [
            format!("DROP DATABASE IF EXISTS `{s}`"),
            format!("CREATE DATABASE `{s}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"),
            format!("CREATE TABLE `{s}`.`用户` (id INT PRIMARY KEY, name VARCHAR(20))"),
            format!("INSERT INTO `{s}`.`用户` VALUES (1, '{s}')"),
        ] {
            db.execute("m", &stmt, 10, &c).await.unwrap();
        }
    }

    // The source connects with no default database; the console's pick decides.
    let r = db.execute_from("m", "SELECT DATABASE()", 0, 1, &c, Some(A)).await?;
    assert_eq!(r.rows, vec![vec![Some(A.into())]]);
    // Both schemas hold `用户`; the context resolves the unqualified name in its own,
    // on every pooled connection the autocommit statements may land on.
    for _ in 0..6 {
        for (schema, name) in [(A, A), (B, B)] {
            let r = db.execute_from("m", "SELECT name FROM 用户", 0, 1, &c, Some(schema)).await?;
            assert_eq!(r.rows, vec![vec![Some(name.into())]], "of {schema}");
            let r = db.execute_from("m", "SELECT DATABASE()", 0, 1, &c, Some("")).await?;
            assert_eq!(r.rows, vec![vec![None]]);
            assert_eq!(db.completion("m").await?.default_schema, "");
        }
    }
    // A statement without a selection returns to the source's absent default.
    let r = db.execute_from("m", "SELECT DATABASE()", 0, 1, &c, None).await?;
    assert_eq!(r.rows, vec![vec![None]]);

    // A manual-commit console switches schemas on its session connection.
    db.set_manual_commit("m", true).await?;
    // Starting a no-database manual session must keep its transaction open.
    db.execute("m", &format!("INSERT INTO `{A}`.`用户` VALUES (2, 'rollback')"), 1, &c).await?;
    db.finish_transaction("m", false).await?;
    assert!(db.execute("m", &format!("SELECT name FROM `{A}`.`用户` WHERE id = 2"), 1, &c).await?.rows.is_empty());
    let r = db.execute_from("m", "SELECT name FROM 用户", 0, 1, &c, Some(A)).await?;
    assert_eq!(r.rows, vec![vec![Some(A.into())]]);
    let r = db.execute_from("m", "SELECT DATABASE()", 0, 1, &c, Some(B)).await?;
    assert_eq!(r.rows, vec![vec![Some(B.into())]]);
    assert!(db.execute("m", "SELECT DATABASE()", 1, &c).await.is_err());
    // The rejected clear keeps the transaction and selection intact.
    assert_eq!(db.execute_from("m", "SELECT DATABASE()", 0, 1, &c, Some(B)).await?.rows, vec![vec![Some(B.into())]]);
    db.finish_transaction("m", true).await?;
    for commit in [false, true] {
        db.execute_from("m", "SELECT 1", 0, 1, &c, Some(A)).await?;
        db.finish_transaction("m", commit).await?;
        let r = db.execute("m", "SELECT DATABASE()", 1, &c).await?;
        assert_eq!(r.rows, vec![vec![None]]);
    }
    db.execute_from("m", "SELECT 1", 0, 1, &c, Some(A)).await?;
    db.set_manual_commit("m", false).await?;
    db.execute("m", &format!("USE `{B}`"), 1, &c).await?;
    let r = db.execute("m", "SELECT DATABASE()", 1, &c).await?;
    assert_eq!(r.rows, vec![vec![None]]);

    // An unknown schema fails the statement instead of running it somewhere else.
    let error = db.execute_from("m", "SELECT 1", 0, 1, &c, Some("oi_missing")).await.unwrap_err();
    assert!(error.message.contains("oi_missing"), "{}", error.message);
    Ok(())
}

#[tokio::test]
async fn a_reused_physical_connection_restores_the_configured_database() -> IdeResult<()> {
    use ide_db::{Held, Pool};
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let source = DataSource {
        driver: DbDriver::Mysql,
        host,
        port: Some(port),
        user,
        database: "mysql".into(),
        ..Default::default()
    };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    let c = CancellationToken::new();
    let _other = [Held::acquire(&pool).await?, Held::acquire(&pool).await?, Held::acquire(&pool).await?];
    let mut conn = Held::acquire(&pool).await?;
    let backend = conn.execute(&pool, "SELECT CONNECTION_ID()", 1, &c).await?.rows;
    for schema in ["information_schema", "mysql", "information_schema"] {
        conn.apply_context(Some(schema)).await?;
        assert_eq!(conn.execute(&pool, "SELECT DATABASE()", 1, &c).await?.rows, vec![vec![Some(schema.into())]]);
    }
    drop(conn);
    assert_eq!(pool.rows("SELECT DATABASE()", 1).await?, vec![vec![Some("mysql".into())]]);
    assert_eq!(pool.execute("SELECT CONNECTION_ID()", 1, &c).await?.rows, backend);
    Ok(())
}

/// Forwards to the test server, adding `CLIENT_DEPRECATE_EOF` to the capabilities its greeting
/// advertises, like proxies that set the flag but leave a 5.x server sending legacy EOF packets.
async fn deprecate_eof_proxy(host: String, port: u16) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let mut server = tokio::net::TcpStream::connect((host.as_str(), port)).await.unwrap();
            tokio::spawn(async move {
                let mut header = [0u8; 4];
                server.read_exact(&mut header).await.unwrap();
                let len = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
                let mut greeting = vec![0u8; len];
                server.read_exact(&mut greeting).await.unwrap();
                // protocol version, NUL-terminated server version, connection id, 8 bytes of
                // auth data, filler, lower capabilities, charset, status, upper capabilities.
                let version_end = 1 + greeting[1..].iter().position(|&b| b == 0).unwrap();
                let upper = version_end + 1 + 4 + 8 + 1 + 2 + 1 + 2;
                greeting[upper + 1] |= 0x01; // bit 24 of the capability flags
                client.write_all(&header).await.unwrap();
                client.write_all(&greeting).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
            });
        }
    });
    local
}

#[tokio::test]
async fn servers_that_advertise_deprecate_eof_but_send_legacy_eof_packets() -> IdeResult<()> {
    use ide_db::Pool;
    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let source = DataSource {
        driver: DbDriver::Mysql,
        host: "127.0.0.1".into(),
        port: Some(deprecate_eof_proxy(host, port).await),
        user,
        ..Default::default()
    };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    assert_eq!(pool.rows("SELECT 1 + 1", 1).await?, vec![vec![Some("2".into())]]);
    let c = CancellationToken::new();
    let r = pool.execute("SELECT 'a' UNION ALL SELECT 'b'", 10, &c).await?;
    assert_eq!(r.rows, vec![vec![Some("a".into())], vec![Some("b".into())]]);
    Ok(())
}

/// `mysqldump` into a file and `mysql` reading it back, with the data source's password.
#[tokio::test]
async fn dumps_and_restores_with_the_client_tools() -> IdeResult<()> {
    use ide_db::tools::{DbMysqlOptions, DbMysqldumpOptions, DbTool, DbToolJob, find_installs};
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let (Some(dump), Some(client)) =
        (find_installs(DbTool::Mysqldump).into_iter().next(), find_installs(DbTool::Mysql).into_iter().next())
    else {
        return Ok(());
    };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_dump_src",
        "DROP DATABASE IF EXISTS oi_dump_dst",
        "CREATE DATABASE oi_dump_src",
        "CREATE DATABASE oi_dump_dst",
        "CREATE TABLE oi_dump_src.items (id INT PRIMARY KEY, tag VARCHAR(20))",
        "INSERT INTO oi_dump_src.items VALUES (1, 'dumped')",
    ] {
        db.execute("m", stmt, 1, &c).await?;
    }
    let file = tmp.path().join("src.sql").to_string_lossy().into_owned();
    let run = |executable: String, job: DbToolJob| {
        let db = &db;
        async move {
            let mut lines = Vec::new();
            let code =
                db.run_tool("m", executable.as_ref(), &job, &CancellationToken::new(), |b| lines.extend(b)).await?;
            assert_eq!(code, Some(0), "{} failed: {lines:?}", job.tool().program());
            IdeResult::Ok(())
        }
    };
    let masking = ide_db::tools::options_of(dump.path.as_ref())?.iter().any(|o| o == "masking-policies");
    let options = DbMysqldumpOptions {
        databases: vec!["oi_dump_src".into()],
        tables: vec![],
        add_drop_table: true,
        disable_keys: true,
        add_locks: true,
        add_drop_trigger: false,
        no_data: false,
        complete_insert: false,
        create_options: true,
        routines: false,
        events: false,
        single_transaction: true,
        lock_all_tables: false,
        masking_policies: masking.then_some(false),
    };
    run(dump.path.clone(), DbToolJob::Mysqldump { file: file.clone(), options: options.clone() }).await?;
    assert!(!ide_db::tools::dump_info(file.as_ref())?.creates_database, "one database: restored into a chosen one");
    let both = tmp.path().join("both.sql").to_string_lossy().into_owned();
    let two = DbMysqldumpOptions { databases: vec!["oi_dump_src".into(), "oi_dump_dst".into()], ..options };
    run(dump.path, DbToolJob::Mysqldump { file: both.clone(), options: two }).await?;
    assert!(ide_db::tools::dump_info(both.as_ref())?.creates_database, "several databases: created by the dump");
    let restore = DbMysqlOptions { database: "oi_dump_dst".into(), force: false };
    run(client.path, DbToolJob::Mysql { file, options: restore }).await?;

    let r = db.execute("m", "SELECT tag FROM oi_dump_dst.items", 1, &c).await?;
    assert_eq!(r.rows[0][0].as_deref(), Some("dumped"));
    for stmt in ["DROP DATABASE oi_dump_src", "DROP DATABASE oi_dump_dst"] {
        db.execute("m", stmt, 1, &c).await?;
    }
    Ok(())
}

/// Edits made from what the grid shows: a binary cell is `0x…` hex.
#[tokio::test]
async fn submits_binary_keys_and_values_as_bytes_and_a_missed_key_fails() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for sql in [
        "DROP DATABASE IF EXISTS oi_binary",
        "CREATE DATABASE oi_binary",
        "CREATE TABLE oi_binary.files (id BINARY(16) PRIMARY KEY, name VARCHAR(20) COLLATE utf8mb4_bin, data VARBINARY(8))",
        "INSERT INTO oi_binary.files VALUES (UUID_TO_BIN('3f06af63-a93c-11e4-9797-00505690773f'), 'a', 0xCAFE), \
         (0x01, 'b', NULL)",
    ] {
        db.execute("m", sql, 1, &c).await?;
    }
    let page = db.table_page("m", "oi_binary", "files", None, &[], 0, 10, &c).await?;
    let mut ids: Vec<String> = page.result.rows.iter().map(|r| r[0].clone().unwrap()).collect();
    ids.sort();
    assert_eq!(ids, ["0x01000000000000000000000000000000", "0x3F06AF63A93C11E4979700505690773F"]);
    let cell = |column: &str, value: &str| CellValue { column: column.into(), value: Some(value.into()) };
    let edits = [
        DbRowEdit::Update {
            key: vec![cell("id", &ids[1])],
            values: vec![cell("name", "0xAB"), cell("data", "0xCAFF")],
        },
        DbRowEdit::Delete { key: vec![cell("id", &ids[0])] },
    ];
    // Text in a binary collation has the result type of bytes; the declared type tells them apart.
    assert_eq!(
        db.edit_statements("m", "oi_binary", "files", &edits).await?,
        [
            "UPDATE `oi_binary`.`files` SET `name` = '0xAB', `data` = X'CAFF' \
             WHERE `id` = X'3F06AF63A93C11E4979700505690773F'",
            "DELETE FROM `oi_binary`.`files` WHERE `id` = X'01000000000000000000000000000000'",
        ]
    );
    assert_eq!(db.apply_edits("m", "oi_binary", "files", &edits).await?, 2);
    let r = db.execute("m", "SELECT HEX(id), name, HEX(data), LENGTH(data) FROM oi_binary.files", 10, &c).await?;
    let row = ["3F06AF63A93C11E4979700505690773F", "0xAB", "CAFF", "2"].map(|v| Some(v.to_owned()));
    assert_eq!(r.rows, [row]);
    // The connection counts matched rows: an edit that leaves the row as it is counts it, and a
    // key that matches no row fails instead of reporting 0 rows changed.
    let same = DbRowEdit::Update { key: vec![cell("id", &ids[1])], values: vec![cell("name", "0xAB")] };
    assert_eq!(db.apply_edits("m", "oi_binary", "files", &[same]).await?, 1);
    let missed = DbRowEdit::Update { key: vec![cell("id", "0x02")], values: vec![cell("name", "lost")] };
    let error = db.apply_edits("m", "oi_binary", "files", &[missed]).await.unwrap_err();
    assert!(error.message.contains("expected to change 1 row, changed 0"), "{}", error.message);
    db.execute("m", "DROP DATABASE oi_binary", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn a_script_keeps_routine_bodies_and_delimiter_blocks_whole() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in ["DROP DATABASE IF EXISTS oi_split", "CREATE DATABASE oi_split"] {
        db.execute("m", stmt, 1, &c).await?;
    }
    // A trigger written without DELIMITER, one as mysqldump writes it (in executable comments), then
    // a procedure in the mysql client's DELIMITER form.
    let script = "CREATE TABLE oi_split.t (id INT PRIMARY KEY, a INT, b INT);\n\
                  CREATE TABLE oi_split.log (id INT);\n\
                  CREATE TRIGGER oi_split.t_bi BEFORE INSERT ON oi_split.t FOR EACH ROW BEGIN\n  \
                  SET NEW.a = 1;\n  SET NEW.b = 2;\nEND;\nDELIMITER ;;\n\
                  /*!50003 CREATE*/ /*!50017 DEFINER=CURRENT_USER*/ /*!50003 TRIGGER oi_split.t_ai AFTER INSERT ON \
                  oi_split.t FOR EACH ROW BEGIN\n  INSERT INTO oi_split.log VALUES (NEW.id);\nEND */;;\n\
                  DELIMITER //\nCREATE PROCEDURE oi_split.p()\nBEGIN\n  \
                  INSERT INTO oi_split.t (id) VALUES (1);\n  INSERT INTO oi_split.t (id) VALUES (2);\nEND //\n\
                  DELIMITER ;\nCALL oi_split.p();";
    for statement in ide_db::split::split(script, DbDriver::Mysql) {
        db.execute("m", &statement.text, 10, &c).await?;
    }
    let r = db
        .execute("m", "SELECT count(*), sum(a), sum(b), (SELECT count(*) FROM oi_split.log) FROM oi_split.t", 1, &c)
        .await?;
    assert_eq!(r.rows, [[Some("2".into()), Some("2".into()), Some("4".into()), Some("2".into())]]);
    db.execute("m", "DROP DATABASE oi_split", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn later_pages_continue_the_result_where_the_previous_page_stopped() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    let query = "WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 1000) \
                 SELECT id, REPEAT('x', 10) AS pad FROM n ORDER BY id";
    // Forward, back, and jumping: every page holds its own rows whichever cursor served it.
    for page in [0, 1, 2, 3, 1, 7, 8, 9, 4, 0] {
        let r = db.execute_from("m", query, page * 100, 100, &c, None).await?;
        let ids: Vec<_> = r.rows.iter().map(|row| row[0].clone().unwrap()).collect();
        let want: Vec<_> = (page * 100 + 1..=page * 100 + 100).map(|n| n.to_string()).collect();
        assert_eq!(ids, want, "page {page}");
        assert_eq!(r.has_more, page < 9, "page {page}");
    }
    // A pool of 4 connections: cursors that were left open must not exhaust it.
    for _ in 0..8 {
        db.execute_from("m", query, 100, 100, &c, None).await?;
        db.release_result("m", query, None);
        assert_eq!(db.execute("m", "SELECT 1", 1, &c).await?.rows[0][0].as_deref(), Some("1"));
    }
    Ok(())
}

#[tokio::test]
async fn all_rows_cursor_smoke_reads_chunks_limit_release_and_rejects_writes() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    let path = format!("all-rows-mysql-{}.sql", uuid::Uuid::new_v4().simple());
    let console = ConsoleId::new("test", &path);
    let ids = |r: &QueryResult| r.rows.iter().map(|row| row[0].clone().unwrap()).collect::<Vec<_>>();

    // A read-only query continues one cursor across chunks.
    let query = "WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 12) \
                 SELECT id, REPEAT('x', 8) AS pad FROM n ORDER BY id";
    let load = format!("all-{}", uuid::Uuid::new_v4().simple());
    let first = db.execute_in_console_cursor("m", query, 0, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&first), vec!["1", "2", "3", "4", "5"]);
    assert!(first.has_more);
    assert_eq!(first.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "pad"]);
    let second = db.execute_in_console_cursor("m", query, 5, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&second), vec!["6", "7", "8", "9", "10"]);
    assert!(second.has_more);
    let third = db.execute_in_console_cursor("m", query, 10, 5, &c, None, Some(console), true, Some(&load)).await?;
    assert_eq!(ids(&third), vec!["11", "12"]);
    assert!(!third.has_more);

    // The query's LIMIT is preserved across chunks.
    let limited = "WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 20) \
                   SELECT id FROM n ORDER BY id LIMIT 7";
    let load_limit = format!("limit-{}", uuid::Uuid::new_v4().simple());
    let first =
        db.execute_in_console_cursor("m", limited, 0, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&first), vec!["1", "2", "3"]);
    assert!(first.has_more);
    let second =
        db.execute_in_console_cursor("m", limited, 3, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&second), vec!["4", "5", "6"]);
    assert!(second.has_more);
    let third =
        db.execute_in_console_cursor("m", limited, 6, 3, &c, None, Some(console), true, Some(&load_limit)).await?;
    assert_eq!(ids(&third), vec!["7"]);
    assert!(!third.has_more);

    // Releasing the load closes its cursor; a later chunk fails instead of re-running.
    let release_query = "WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 12) \
                         SELECT id FROM n ORDER BY id";
    let load_release = format!("release-{}", uuid::Uuid::new_v4().simple());
    let first = db
        .execute_in_console_cursor("m", release_query, 0, 4, &c, None, Some(console), true, Some(&load_release))
        .await?;
    assert_eq!(ids(&first), vec!["1", "2", "3", "4"]);
    assert!(first.has_more);
    db.release_console_result("m", release_query, None, None, Some(&load_release));
    let error = db
        .execute_in_console_cursor("m", release_query, 4, 4, &c, None, Some(console), true, Some(&load_release))
        .await
        .unwrap_err();
    assert!(error.message.contains("no longer open"), "{}", error.message);

    // Writes are rejected before they reach the server.
    for write in [
        "INSERT INTO oi_all_rows_write_guard VALUES (1)",
        "DELETE FROM oi_all_rows_write_guard WHERE 1 = 0",
        "UPDATE oi_all_rows_write_guard SET id = 2",
    ] {
        let error = db
            .execute_in_console_cursor("m", write, 0, 4, &c, None, Some(console), true, Some("all-write"))
            .await
            .unwrap_err();
        assert!(error.message.contains("only available for read-only queries"), "{write}: {}", error.message);
    }
    Ok(())
}

#[tokio::test]
async fn table_grants_list_table_privileges() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_grants",
        "DROP USER IF EXISTS 'oi_grant_reader'@'%', 'oi_grant_writer'@'%'",
        "CREATE USER 'oi_grant_reader'@'%', 'oi_grant_writer'@'%'",
        "CREATE DATABASE oi_grants",
        "CREATE TABLE oi_grants.shared (id INT)",
        "CREATE TABLE oi_grants.private (id INT)",
        "GRANT SELECT ON oi_grants.shared TO 'oi_grant_reader'@'%'",
        "GRANT INSERT, UPDATE ON oi_grants.shared TO 'oi_grant_writer'@'%' WITH GRANT OPTION",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let grants = db.table_grants("m", "oi_grants", "shared").await?;
    let mut rows: Vec<_> =
        grants.iter().map(|g| (g.grantee.as_str(), g.privilege.as_str(), g.grantable, g.grantor.clone())).collect();
    rows.sort();
    assert_eq!(
        rows,
        [
            ("'oi_grant_reader'@'%'", "SELECT", false, None),
            ("'oi_grant_writer'@'%'", "INSERT", true, None),
            ("'oi_grant_writer'@'%'", "UPDATE", true, None),
        ]
    );
    assert!(db.table_grants("m", "oi_grants", "private").await?.is_empty());
    for stmt in ["DROP DATABASE oi_grants", "DROP USER 'oi_grant_reader'@'%', 'oi_grant_writer'@'%'"] {
        db.execute("m", stmt, 10, &c).await?;
    }
    Ok(())
}

/// Any spelling of a typed COMMIT ends a manual transaction: the toolbar's Commit after it has
/// nothing to do, also without a default database. Skipped without `OPENIDEA_TEST_MYSQL`.
#[tokio::test]
async fn a_typed_commit_ends_a_manual_transaction() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    let schema = format!("oi_typed_{}", uuid::Uuid::new_v4().simple());
    for sql in [format!("CREATE DATABASE `{schema}`"), format!("CREATE TABLE `{schema}`.t (id int)")] {
        db.execute("m", &sql, 1, &c).await?;
    }
    for end in ["COMMIT", "COMMIT WORK", "-- done\nCOMMIT"] {
        db.set_manual_commit("m", true).await?;
        for sql in ["INSERT INTO t VALUES (1)", end] {
            db.execute_from("m", sql, 0, 1, &c, Some(&schema)).await?;
        }
        db.finish_transaction("m", true).await?;
        for sql in ["INSERT INTO t VALUES (2)", end, "INSERT INTO t VALUES (3)"] {
            db.execute_from("m", sql, 0, 1, &c, Some(&schema)).await?;
        }
        db.finish_transaction("m", false).await?;
        db.set_manual_commit("m", false).await?;
    }
    let rows =
        db.execute("m", &format!("SELECT id, count(*) FROM `{schema}`.t GROUP BY id ORDER BY id"), 9, &c).await?;
    db.execute("m", &format!("DROP DATABASE `{schema}`"), 1, &c).await?;
    assert_eq!(rows.rows, [[Some("1".into()), Some("3".into())], [Some("2".into()), Some("3".into())]]);
    Ok(())
}

/// The MySQL/MariaDB read-only session: a query runs; writes, executable comments and
/// `INTO OUTFILE` are refused. Skipped without `OPENIDEA_TEST_MYSQL`.
#[tokio::test]
async fn the_read_only_session_refuses_writes_and_server_side_escapes() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    let schema = format!("openidea_ro_{}", uuid::Uuid::new_v4().simple());
    let table = format!("{schema}.orders");
    for stmt in [
        format!("CREATE DATABASE {schema}"),
        format!("CREATE TABLE {table} (id INT PRIMARY KEY)"),
        format!("INSERT INTO {table} VALUES (1)"),
    ] {
        db.execute("m", &stmt, 1, &c).await?;
    }

    let rows = db.execute_read_only_query("m", &format!("SELECT count(*) FROM {table}"), 1, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into())]]);

    let write = db
        .execute_read_only_query("m", &format!("INSERT INTO {table} VALUES (2)"), 1, &c)
        .await
        .expect_err("the read-only transaction refuses a write");
    assert!(
        write.message.to_ascii_lowercase().contains("read only") || write.message.contains("1792"),
        "{}",
        write.message
    );
    let comment = db
        .execute_read_only_query("m", "SELECT 1 /*! , 2 */", 1, &c)
        .await
        .expect_err("an executable comment is refused before the server runs it");
    assert!(comment.message.contains("executable comment"), "{}", comment.message);
    let outfile = db
        .execute_read_only_query("m", &format!("SELECT * FROM {table} INTO OUTFILE '/tmp/openidea-ro'"), 1, &c)
        .await
        .expect_err("INTO OUTFILE is refused");
    assert!(outfile.message.contains("INTO OUTFILE"), "{}", outfile.message);
    // `--` followed by a non-ASCII space is two minus signs to the server, not a comment; the
    // guard must read it the same way instead of hiding the executable comment behind it.
    for payload in [
        "SELECT 1 --\u{00a0}/*! x */".to_owned(),
        format!(
            "SELECT 1 --\u{00a0}/*! FROM (SELECT 1 AS \u{00a0}) d; START TRANSACTION READ WRITE; \
             DELETE FROM {table}; */"
        ),
        "SELECT 1 --\u{00a0}/*! FROM (SELECT 1 AS \u{00a0}) d INTO OUTFILE '/tmp/openidea-ro' */".to_owned(),
    ] {
        let error = db
            .execute_read_only_query("m", &payload, 1, &c)
            .await
            .expect_err("the executable comment is refused before the server runs it");
        assert!(error.message.contains("executable comment"), "{payload}: {}", error.message);
    }

    let rows = db.execute("m", &format!("SELECT count(*) FROM {table}"), 1, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into())]], "nothing else was written");
    db.execute("m", &format!("DROP DATABASE {schema}"), 1, &c).await?;
    Ok(())
}

/// A source configured with an unsafe connection charset (`charset=gbk`) cannot make the server
/// read a statement differently than the client: the read-only connection is pinned to utf8mb4,
/// so an ASCII backslash is never swallowed as the second byte of a GBK character. Skipped
/// without `OPENIDEA_TEST_MYSQL`.
#[tokio::test]
async fn the_read_only_connection_is_pinned_to_utf8mb4_whatever_the_source_charset() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) =
        manager_with_properties(&tmp, "", vec![DbProperty { name: "charset".into(), value: "gbk".into() }]).await
    else {
        return Ok(());
    };
    let c = CancellationToken::new();
    let charsets = db
        .execute_read_only_query(
            "m",
            "SELECT @@SESSION.character_set_client, @@SESSION.character_set_connection",
            1,
            &c,
        )
        .await?;
    assert_eq!(charsets.rows, vec![vec![Some("utf8mb4".into()), Some("utf8mb4".into())]]);

    let schema = format!("openidea_charset_{}", uuid::Uuid::new_v4().simple());
    let table = format!("{schema}.orders");
    for stmt in [
        format!("CREATE DATABASE {schema}"),
        format!("CREATE TABLE {table} (id INT)"),
        format!("INSERT INTO {table} VALUES (1)"),
    ] {
        db.execute("m", &stmt, 1, &c).await?;
    }
    // Read as GBK, the `\` would be consumed as the second byte of a character, the string would
    // end early and the tail would run as two more statements.
    let payload = format!("SELECT '中\\' ; START TRANSACTION READ WRITE; DELETE FROM {table}; -- '");
    db.execute_read_only_query("m", &payload, 1, &c).await?;
    let rows = db.execute("m", &format!("SELECT count(*) FROM {table}"), 1, &c).await?;
    assert_eq!(rows.rows, vec![vec![Some("1".into())]], "no hidden statement ran");
    db.execute("m", &format!("DROP DATABASE {schema}"), 1, &c).await?;
    Ok(())
}

/// With every pool slot checked out, cancel must not wait for another slot (see `Pool::cancel_query`).
#[tokio::test]
async fn cancelling_with_every_pool_slot_held_returns_promptly() -> IdeResult<()> {
    use ide_core::error::ErrorKind;
    use ide_db::{Held, Pool};
    use std::time::{Duration, Instant};

    let Some((host, port, user, password)) = server() else { return Ok(()) };
    let source = DataSource {
        driver: DbDriver::Mysql,
        host,
        port: Some(port),
        user,
        database: "mysql".into(),
        ..Default::default()
    };
    let pool = Pool::connect(&source, Some(&password), None).await?;
    let monitor = Pool::connect(&source, Some(&password), None).await?;
    let _blockers = [Held::acquire(&pool).await?, Held::acquire(&pool).await?, Held::acquire(&pool).await?];
    let mut runner = Held::acquire(&pool).await?;
    let stop = CancellationToken::new();
    let marker = "oi_full_pool_cancel";
    let slow = format!("SELECT SLEEP(60) AS {marker}");
    let activity = format!(
        "SELECT count(*) FROM information_schema.processlist WHERE INFO LIKE '%{marker}%' \
         AND INFO NOT LIKE '%information_schema.processlist%'"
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
    let cancel_at = cancel_at.expect("the slow statement reached MySQL before cancellation");
    assert!(cancel_at.elapsed() < Duration::from_secs(4), "cancel waited {:?} for a pool slot", cancel_at.elapsed());
    assert_eq!(outcome.unwrap_err().kind, ErrorKind::Cancelled);
    let active = monitor.rows(&activity, 1).await?;
    assert_eq!(active, [[Some("0".into())]]);
    Ok(())
}

// #9326: the handshake sends no `SET sql_mode=(SELECT …)`, which OceanBase and StarRocks reject,
// so `||` keeps the server's meaning (logical OR by default), as with the MySQL JDBC driver.
#[tokio::test]
async fn the_session_does_not_add_pipes_as_concat() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let sql =
        "SELECT FIND_IN_SET('PIPES_AS_CONCAT', @@SESSION.sql_mode) = FIND_IN_SET('PIPES_AS_CONCAT', @@GLOBAL.sql_mode)";
    let r = db.execute("m", sql, 10, &CancellationToken::new()).await?;
    assert_eq!(r.rows, vec![vec![Some("1".to_owned())]]);
    Ok(())
}

/// Modify Table reads a foreign key's name and actions, and the statements it generates drop the
/// key by that name and add one with its actions.
#[tokio::test]
async fn foreign_keys_carry_their_name_and_actions() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_fk",
        "CREATE DATABASE oi_fk",
        "CREATE TABLE oi_fk.customers (id INT PRIMARY KEY, region INT, UNIQUE KEY (region, id))",
        "CREATE TABLE oi_fk.orders (id INT PRIMARY KEY, customer_id INT, region INT, \
         CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES oi_fk.customers (id) \
         ON DELETE CASCADE ON UPDATE SET NULL)",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let key = |k: &ide_db::ForeignKey| {
        (k.name.clone(), k.columns.join(","), k.ref_table.clone(), k.ref_columns.join(","), k.on_delete, k.on_update)
    };
    let details = db.table_details("m", "oi_fk", "orders").await?;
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
        "alter table oi_fk.orders drop foreign key orders_customer_fk;",
        "alter table oi_fk.orders add constraint orders_customers_fk foreign key (region, customer_id) \
         references oi_fk.customers (region, id) on delete restrict;",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let details = db.table_details("m", "oi_fk", "orders").await?;
    assert_eq!(
        details
            .foreign_keys
            .iter()
            .map(|k| (k.name.clone(), k.columns.join(","), k.ref_columns.join(","), k.on_delete))
            .collect::<Vec<_>>(),
        [(
            Some("orders_customers_fk".into()),
            "region,customer_id".into(),
            "region,id".into(),
            Some(DbReferentialAction::Restrict)
        )]
    );
    db.execute("m", "DROP DATABASE oi_fk", 10, &c).await?;
    Ok(())
}

/// Modify Table lists a table's own check constraints, and the statements it generates drop one
/// by its name and add another.
#[tokio::test]
async fn check_constraints_are_listed_dropped_and_added() -> IdeResult<()> {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_check",
        "CREATE DATABASE oi_check",
        "CREATE TABLE oi_check.lines (id INT PRIMARY KEY, qty INT NOT NULL, state VARCHAR(10), \
         CONSTRAINT lines_qty_check CHECK (qty > 0), CONSTRAINT lines_state_check CHECK (state IN ('new', 'paid')))",
        "CREATE TABLE oi_check.other (id INT PRIMARY KEY, CONSTRAINT other_check CHECK (id > 5))",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let checks = |d: ide_db::TableDetails| d.checks.into_iter().map(|c| (c.name, c.expression)).collect::<Vec<_>>();
    let listed = checks(db.table_details("m", "oi_check", "lines").await?);
    let expected = [
        ("lines_qty_check".to_owned(), "(`qty` > 0)".to_owned()),
        ("lines_state_check".to_owned(), "(`state` in (_utf8mb4'new',_utf8mb4'paid'))".to_owned()),
    ];
    assert_eq!(listed, expected);
    for stmt in [
        "alter table oi_check.lines drop constraint lines_qty_check;",
        "alter table oi_check.lines add constraint lines_check check (qty < id);",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let listed = checks(db.table_details("m", "oi_check", "lines").await?);
    assert_eq!(listed, [("lines_check".to_owned(), "(`qty` < `id`)".to_owned()), expected[1].clone()]);
    db.execute("m", "DROP DATABASE oi_check", 10, &c).await?;
    Ok(())
}

/// Modify Table's properties: engine, row format, options, tablespace and partition key are read,
/// and the statements the dialog generates change them.
#[tokio::test]
async fn table_details_read_the_storage_properties() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    let version = db.execute("m", "SELECT version()", 1, &c).await?.rows[0][0].clone().unwrap_or_default();
    let mariadb = version.contains("MariaDB");
    for stmt in [
        "DROP DATABASE IF EXISTS oi_table_props",
        "CREATE DATABASE oi_table_props",
        "CREATE TABLE oi_table_props.packed (id INT PRIMARY KEY) ENGINE=InnoDB ROW_FORMAT=COMPRESSED \
         KEY_BLOCK_SIZE=8 STATS_PERSISTENT=1 COMMENT='Packed'",
        "CREATE TABLE oi_table_props.events (id INT, at DATE) ENGINE=InnoDB \
         PARTITION BY RANGE (year(at)) (PARTITION p0 VALUES LESS THAN MAXVALUE)",
        "CREATE VIEW oi_table_props.recent AS SELECT id FROM oi_table_props.events",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let sorted = |options: &Option<Vec<(String, String)>>| {
        let mut all: Vec<_> = options.iter().flatten().map(|(name, value)| format!("{name}={value}")).collect();
        all.sort();
        all
    };
    let packed = db.table_details("m", "oi_table_props", "packed").await?;
    assert_eq!(packed.comment.as_deref(), Some("Packed"));
    assert_eq!(packed.access_method.as_deref(), Some("InnoDB"));
    let engines = packed.engines.unwrap_or_default();
    assert!(engines.iter().any(|e| e == "InnoDB") && engines.iter().any(|e| e == "MyISAM"), "{engines:?}");
    let left_out = ["BLACKHOLE", "MRG_MYISAM", "PERFORMANCE_SCHEMA", "SEQUENCE"];
    assert!(!engines.iter().any(|e| left_out.contains(&e.to_uppercase().as_str())), "{engines:?}");
    assert_eq!(sorted(&packed.storage_options), ["key_block_size=8", "row_format=compressed", "stats_persistent=1"]);
    // Empty: none named. MariaDB has no tablespaces to name.
    assert_eq!(packed.tablespace.as_deref(), (!mariadb).then_some(""));
    assert_eq!((packed.partitioning, packed.owner, packed.persistence), (None, None, None));

    let events = db.table_details("m", "oi_table_props", "events").await?;
    assert_eq!(events.partitioning.as_deref(), Some("RANGE (year(`at`))"));
    assert_eq!(sorted(&events.storage_options), ["row_format=dynamic"]);
    assert_eq!(events.comment, None);

    let recent = db.table_details("m", "oi_table_props", "recent").await?;
    assert_eq!((recent.access_method, recent.storage_options, recent.comment), (None, None, None));

    db.execute(
        "m",
        "alter table oi_table_props.packed row_format = default, key_block_size = 0, stats_persistent = default, \
         stats_sample_pages = 40;",
        10,
        &c,
    )
    .await?;
    if !mariadb {
        db.execute("m", "alter table oi_table_props.packed tablespace innodb_file_per_table;", 10, &c).await?;
    }
    let packed = db.table_details("m", "oi_table_props", "packed").await?;
    assert_eq!(sorted(&packed.storage_options), ["row_format=dynamic", "stats_sample_pages=40"]);
    assert_eq!(packed.tablespace.as_deref(), (!mariadb).then_some("innodb_file_per_table"));

    db.execute("m", "alter table oi_table_props.events remove partitioning", 10, &c).await?;
    db.execute("m", "alter table oi_table_props.events engine = MyISAM;", 10, &c).await?;
    let events = db.table_details("m", "oi_table_props", "events").await?;
    assert_eq!(events.access_method.as_deref(), Some("MyISAM"));
    assert_eq!((events.tablespace, events.partitioning), (None, None));
    db.execute("m", "DROP DATABASE oi_table_props", 10, &c).await?;
    Ok(())
}

#[tokio::test]
async fn lists_the_elements_of_every_table_of_a_schema() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_elements",
        "CREATE DATABASE oi_elements",
        "CREATE TABLE oi_elements.customers (id INT PRIMARY KEY, email VARCHAR(40), UNIQUE customers_email (email))",
        "CREATE TABLE oi_elements.order_items (line INT, order_id INT, customer INT, \
         PRIMARY KEY (order_id, line), CONSTRAINT items_line CHECK (line > 0), \
         CONSTRAINT items_customer FOREIGN KEY (customer) REFERENCES oi_elements.customers (id) ON DELETE CASCADE)",
        "CREATE TRIGGER oi_elements.items_touch BEFORE INSERT ON oi_elements.order_items FOR EACH ROW SET @oi = 1",
        // Its only index has the name of the one listed before it.
        "CREATE TABLE oi_elements.suppliers (code INT PRIMARY KEY)",
    ] {
        db.execute("m", stmt, 1, &c).await?;
    }
    // MariaDB prints the condition without the parentheses.
    let lines: Vec<_> = crate::common::element_lines(&db.table_elements("m", "oi_elements").await?)
        .into_iter()
        .map(|line| line.replace("(`line` > 0)", "`line` > 0"))
        .collect();
    assert_eq!(
        lines,
        [
            "customers key (id)",
            "customers index customers_email (email) unique true Some(Unique)",
            "customers index PRIMARY (id) unique true Some(Primary)",
            "order_items key (order_id, line)",
            "order_items index items_customer (customer) unique false None",
            "order_items index PRIMARY (order_id, line) unique true Some(Primary)",
            "order_items foreign key items_customer (customer) to customers (id) Some(Cascade)",
            "order_items check items_line `line` > 0",
            "order_items trigger items_touch before insert",
            "suppliers key (code)",
            "suppliers index PRIMARY (code) unique true Some(Primary)",
        ]
    );
    db.execute("m", "DROP DATABASE oi_elements", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn lists_the_users_and_collations_the_login_may_read() -> IdeResult<()> {
    use crate::common::{kinds, objects};
    use ide_db::DbServerObjectKind as Kind;
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in ["DROP USER IF EXISTS oi_reader", "CREATE USER oi_reader IDENTIFIED BY 'oi'"] {
        db.execute("m", stmt, 1, &c).await?;
    }
    let all = db.server_objects("m").await?;
    assert_eq!((kinds(&all.server).as_str(), all.database.len()), ("User Collation", 0));
    let users = objects(&all.server, Kind::User);
    assert!(users.contains(&"root@%".to_owned()) && users.contains(&"oi_reader@%".to_owned()), "{users:?}");
    assert!(objects(&all.server, Kind::Collation).contains(&"utf8mb4_bin".to_owned()));

    let mut reader = db.source("m")?;
    (reader.id, reader.name, reader.user) = ("r".into(), "reader".into(), "oi_reader".into());
    db.save_sources(vec![db.source("m")?, reader]).await?;
    db.set_password("r", Some("oi".into()), false).await?;
    assert_eq!(objects(&db.server_objects("r").await?.server, Kind::User), ["oi_reader@%"]);
    db.execute("m", "DROP USER oi_reader", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn tells_computed_and_generated_columns() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_generated",
        "CREATE DATABASE oi_generated",
        // MySQL calls a default that is an expression `DEFAULT_GENERATED`: a value can be written there.
        "CREATE TABLE oi_generated.orders (id INT AUTO_INCREMENT PRIMARY KEY, price INT, \
         doubled INT AS (price * 2) VIRTUAL, total INT AS (price * 3) STORED, code VARCHAR(40) DEFAULT (uuid()), \
         changed TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let orders = db.table_details("m", "oi_generated", "orders").await?;
    assert_eq!(crate::common::computed_and_generated(&orders), (vec!["doubled", "total"], vec!["id"]));
    Ok(())
}

#[tokio::test]
async fn tells_expressions_and_identity_kinds() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_expression",
        "CREATE DATABASE oi_expression",
        "CREATE TABLE oi_expression.orders (id INT AUTO_INCREMENT PRIMARY KEY, price INT, \
         total INT AS (price * 3) STORED, label VARCHAR(40) AS (CONCAT('it''s é ', price)) VIRTUAL)",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let orders = db.table_details("m", "oi_expression", "orders").await?;
    let filled = crate::common::filled_columns(&orders);
    let expected = match orders.columns[2].generation_expression.as_deref() {
        // MariaDB has neither the parentheses nor the character set.
        Some("`price` * 3") => {
            ["id ByDefault", "total Stored `price` * 3", r"label Virtual concat('it\'s é ',`price`)"]
        }
        _ => ["id ByDefault", "total Stored (`price` * 3)", r"label Virtual concat(_utf8mb4'it\'s é ',`price`)"],
    };
    assert_eq!(filled, expected);
    db.execute("m", "DROP DATABASE oi_expression", 1, &c).await?;
    Ok(())
}

/// A default is what `DEFAULT` takes: a table written with the defaults of another has the same ones.
#[tokio::test]
async fn columns_tell_what_a_new_definition_has_to_repeat() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_kept",
        "CREATE DATABASE oi_kept CHARACTER SET utf8mb4",
        "CREATE TABLE oi_kept.t (plain VARCHAR(10), own VARCHAR(10) COLLATE latin1_bin, \
         saved DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), hidden INT INVISIBLE)",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let columns = db.table_details("m", "oi_kept", "t").await?.columns;
    let kept: Vec<_> = columns
        .iter()
        .map(|c| (c.collation.as_deref(), c.attributes.as_deref().map(str::to_ascii_lowercase)))
        .collect();
    let saved = Some("on update current_timestamp(3)".to_owned());
    assert_eq!(kept, [(None, None), (Some("latin1_bin"), None), (None, saved), (None, Some("invisible".into()))]);
    db.execute("m", "DROP DATABASE oi_kept", 1, &c).await?;
    Ok(())
}

#[tokio::test]
async fn column_defaults_are_written_back_as_they_were() -> IdeResult<()> {
    let tmp = tempfile::tempdir()?;
    let Some(db) = manager(&tmp, "").await else { return Ok(()) };
    let c = CancellationToken::new();
    for stmt in [
        "DROP DATABASE IF EXISTS oi_defaults",
        "CREATE DATABASE oi_defaults",
        r"CREATE TABLE oi_defaults.source (plain VARCHAR(20) DEFAULT 'new', bracket VARCHAR(20) DEFAULT '(none)',
          quote VARCHAR(20) DEFAULT '''q', backslash VARCHAR(20) DEFAULT 'a\\b', blank VARCHAR(20) DEFAULT '',
          word VARCHAR(20) DEFAULT 'current_timestamp', day DATE DEFAULT '2020-01-02', clock TIME DEFAULT '10:00',
          made DATETIME DEFAULT CURRENT_TIMESTAMP, state ENUM('x', 'y') DEFAULT 'x', raw BINARY(2) DEFAULT 'ab',
          bits BIT(2) DEFAULT b'10', price DECIMAL(4, 1) DEFAULT 1.5, missing INT, added INT DEFAULT (1 + 2),
          id CHAR(36) DEFAULT (UUID()), joined VARCHAR(40) DEFAULT (CONCAT('it''s', '\\')))",
    ] {
        db.execute("m", stmt, 10, &c).await?;
    }
    let source = db.table_details("m", "oi_defaults", "source").await?.columns;
    let default = |name: &str| source.iter().find(|c| c.name == name).unwrap().default.as_deref();
    assert_eq!((default("plain"), default("day")), (Some("'new'"), Some("'2020-01-02'")));
    assert_eq!((default("bracket"), default("missing").filter(|d| *d != "NULL")), (Some("'(none)'"), None));
    let columns: Vec<_> = source
        .iter()
        .map(|c| match &c.default {
            Some(default) => format!("`{}` {} DEFAULT {default}", c.name, c.data_type),
            None => format!("`{}` {}", c.name, c.data_type),
        })
        .collect();
    db.execute("m", &format!("CREATE TABLE oi_defaults.copy ({})", columns.join(", ")), 10, &c).await?;
    assert_eq!(db.table_details("m", "oi_defaults", "copy").await?.columns, source);
    db.execute("m", "DROP DATABASE oi_defaults", 1, &c).await?;
    Ok(())
}

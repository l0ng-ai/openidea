//! Live Oracle checks, skipped unless OPENIDEA_ORACLE_TEST=user/password@host:port/service names a
//! throwaway server; the user needs the DBA role.

use ide_core::CancellationToken;
use ide_db::{DataSource, DbDriver, DbManager, DbPersistence, DbTableKind, TableDetails};

async fn manager(tmp: &tempfile::TempDir) -> Option<DbManager> {
    let spec = std::env::var("OPENIDEA_ORACLE_TEST").ok().filter(|s| !s.is_empty())?;
    let (auth, addr) = spec.split_once('@').expect("user/password@host:port/service");
    let (user, password) = auth.split_once('/').expect("user/password");
    let (host, service) = addr.split_once('/').expect("host:port/service");
    let (host, port) = host.split_once(':').expect("host:port");
    let root = tmp.path().to_path_buf();
    let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    let db = DbManager::new(root.clone(), root.join("passwords.json"), root.join("history.json"), ssh);
    db.save_sources(vec![DataSource {
        id: "o".into(),
        name: "oracle".into(),
        driver: DbDriver::Oracle,
        host: host.into(),
        port: Some(port.parse().unwrap()),
        database: service.into(),
        user: user.into(),
        ..Default::default()
    }])
    .await
    .unwrap();
    db.set_password("o", Some(password.into()), false).await.unwrap();
    Some(db)
}

/// Modify Table's properties: tablespace, partition key, attributes and compression are read, and the
/// statements the dialog generates change them, keep the rows and leave the indexes usable.
#[tokio::test]
async fn oracle_table_properties_are_read_and_changed() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("OI_PROPS_{}", std::process::id());
    let run = async |statement: String| {
        db.execute("o", &statement, 10, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message))
    };
    let read = async |table: &str| db.table_details("o", &name, table).await.unwrap();
    let options = |d: &TableDetails| {
        let all: Vec<_> = d.storage_options.iter().flatten().map(|(name, value)| format!("{name}={value}")).collect();
        all.join(",")
    };
    for statement in [
        format!(
            "create user {name} no authentication default tablespace users quota unlimited on users quota unlimited on sysaux"
        ),
        format!("create table {name}.orders (id number primary key, state varchar2(10)) pctfree 20"),
        format!("comment on table {name}.orders is 'Orders'"),
        format!("create index {name}.orders_state on {name}.orders (state)"),
        format!("insert into {name}.orders values (1, 'new')"),
        format!(
            "create table {name}.events (id number, y number, z number) \
             partition by list (y, z) (partition p values (default))"
        ),
        format!("create global temporary table {name}.scratch (id number)"),
        format!("create table {name}.lookup (id number primary key) organization index"),
        format!("comment on table {name}.lookup is 'Lookup'"),
        format!("create view {name}.seen as select id from {name}.orders"),
        format!("comment on table {name}.seen is 'Seen'"),
    ] {
        run(statement).await;
    }

    let orders = read("ORDERS").await;
    assert_eq!((orders.tablespace.as_deref(), orders.comment.as_deref()), (Some("USERS"), Some("Orders")));
    assert_eq!(options(&orders), "pctfree=20,initrans=1,data_compression=none");
    let tablespaces = orders.tablespaces.unwrap();
    assert!(tablespaces.iter().any(|t| t == "USERS") && !tablespaces.iter().any(|t| t == "TEMP"), "{tablespaces:?}");
    let events = read("EVENTS").await;
    assert_eq!((events.tablespace, events.partitioning.as_deref()), (None, Some("LIST (Y, Z)")));
    assert_eq!(events.storage_options, None);
    let scratch = read("SCRATCH").await;
    assert_eq!((scratch.persistence, scratch.storage_options), (Some(DbPersistence::Temporary), None));
    // Neither can be moved, but their comments are read.
    for (table, comment) in [("LOOKUP", "Lookup"), ("SEEN", "Seen")] {
        let d = read(table).await;
        assert_eq!((d.comment.as_deref(), d.tablespace, d.storage_options), (Some(comment), None, None));
    }

    for (change, tablespace, expected) in [
        ("pctfree 5 initrans 2", "USERS", "pctfree=5,initrans=2,data_compression=none"),
        (
            "move tablespace SYSAUX pctfree 5 row store compress basic update indexes",
            "SYSAUX",
            "pctfree=5,initrans=2,data_compression=basic",
        ),
        ("move row store compress advanced update indexes", "SYSAUX", "pctfree=5,initrans=2,data_compression=advanced"),
        ("move tablespace USERS nocompress update indexes", "USERS", "pctfree=5,initrans=2,data_compression=none"),
    ] {
        run(format!("alter table {name}.ORDERS {change}")).await;
        let d = read("ORDERS").await;
        assert_eq!(options(&d), expected);
        assert_eq!(d.tablespace.as_deref(), Some(tablespace));
    }
    let unusable = format!("select count(*) from all_indexes where owner = '{name}' and status = 'UNUSABLE'");
    assert_eq!(run(unusable).await.rows[0][0].as_deref(), Some("0"));
    assert_eq!(run(format!("select count(*) from {name}.orders")).await.rows[0][0].as_deref(), Some("1"));
    run(format!("drop user {name} cascade")).await;
}

/// Materialized views are listed as such and once, their logs as generated, and the elements of all
/// tables without those of dropped ones.
#[tokio::test]
async fn oracle_marks_generated_tables_and_lists_elements() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("OI_ELEMENTS_{}", std::process::id());
    for statement in [
        format!("create user {name} no authentication default tablespace users quota unlimited on users"),
        format!("grant create table, create materialized view to {name}"),
        format!("create table {name}.customers (id number constraint customers_key primary key, email varchar2(40))"),
        format!(
            "create table {name}.order_items (line number, order_id number, customer number not null, \
             constraint items_key primary key (order_id, line), constraint items_line check (line > 0), \
             constraint items_customer foreign key (customer) references {name}.customers (id) on delete cascade)"
        ),
        format!("create index {name}.items_by_line on {name}.order_items (line, customer)"),
        format!(
            "create trigger {name}.items_touch before insert or update on {name}.order_items for each row begin null; end;"
        ),
        format!("create table {name}.dropped (id number primary key)"),
        format!("drop table {name}.dropped"),
    ] {
        db.execute("o", &statement, 1, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message));
    }
    assert_eq!(
        crate::common::element_lines(&db.table_elements("o", &name).await.unwrap()),
        [
            "CUSTOMERS key (ID)",
            "CUSTOMERS index CUSTOMERS_KEY (ID) unique true Some(Primary)",
            "ORDER_ITEMS key (ORDER_ID, LINE)",
            "ORDER_ITEMS index ITEMS_BY_LINE (LINE, CUSTOMER) unique false None",
            "ORDER_ITEMS index ITEMS_KEY (ORDER_ID, LINE) unique true Some(Primary)",
            "ORDER_ITEMS foreign key ITEMS_CUSTOMER (CUSTOMER) to CUSTOMERS (ID) Some(Cascade)",
            "ORDER_ITEMS check ITEMS_LINE line > 0",
            "ORDER_ITEMS trigger ITEMS_TOUCH before insert,update",
        ]
    );

    for statement in [
        format!("create materialized view log on {name}.customers with primary key"),
        format!("create materialized view {name}.customer_emails as select id, email from {name}.customers"),
        format!("create table {name}.order_totals (id number primary key, email varchar2(40))"),
        format!(
            "create materialized view {name}.order_totals on prebuilt table as select id, email from {name}.customers"
        ),
        format!("comment on materialized view {name}.order_totals is 'Paid orders'"),
        format!(
            "create materialized view {name}.price_list refresh fast for update as select id, email from {name}.customers"
        ),
    ] {
        db.execute("o", &statement, 1, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message));
    }
    let tables = db.tables("o", &name).await.unwrap();
    assert_eq!(
        tables.iter().map(|t| (t.name.as_str(), t.kind, t.generated)).collect::<Vec<_>>(),
        [
            ("CUSTOMERS", DbTableKind::Table, false),
            ("CUSTOMER_EMAILS", DbTableKind::MaterializedView, false),
            ("MLOG$_CUSTOMERS", DbTableKind::Table, true),
            ("ORDER_ITEMS", DbTableKind::Table, false),
            ("ORDER_TOTALS", DbTableKind::MaterializedView, false),
            ("PRICE_LIST", DbTableKind::MaterializedView, false),
            ("USLOG$_PRICE_LIST", DbTableKind::Table, true),
        ]
    );
    let totals = tables.iter().find(|t| t.name == "ORDER_TOTALS").unwrap();
    assert_eq!(totals.comment.as_deref(), Some("Paid orders"));
    let ddl = db.ddl("o", &name, "ORDER_TOTALS").await.unwrap();
    assert!(ddl.trim_start().starts_with("CREATE MATERIALIZED VIEW"), "{ddl}");
    db.execute("o", &format!("drop user {name} cascade"), 1, &c).await.unwrap();
}

#[tokio::test]
async fn oracle_lists_the_users_roles_and_tablespaces() {
    use crate::common::{kinds, objects};
    use ide_db::DbServerObjectKind as Kind;
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("OI_OBJECTS_{}", std::process::id());
    for statement in [format!("create user {name} identified by oi"), format!("grant create session to {name}")] {
        db.execute("o", &statement, 1, &c).await.unwrap();
    }
    let all = db.server_objects("o").await.unwrap();
    assert_eq!((kinds(&all.server).as_str(), all.database.len()), ("User Role Tablespace", 0));
    assert!(objects(&all.server, Kind::User).contains(&name));
    assert!(objects(&all.server, Kind::Role).contains(&"DBA".to_owned()));
    assert!(objects(&all.server, Kind::Tablespace).contains(&"USERS".to_owned()));

    // Only an administrator may read the roles.
    let mut reader = db.source("o").unwrap();
    (reader.id, reader.name, reader.user) = ("r".into(), "reader".into(), name.clone());
    db.save_sources(vec![db.source("o").unwrap(), reader]).await.unwrap();
    db.set_password("r", Some("oi".into()), false).await.unwrap();
    assert_eq!(kinds(&db.server_objects("r").await.unwrap().server), "User Tablespace");
    db.disconnect("r").await;
    // The server ends the reader's session a moment later, and refuses to drop its user until then.
    let mut dropped = db.execute("o", &format!("drop user {name} cascade"), 1, &c).await;
    for _ in 0..50 {
        if dropped.is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        dropped = db.execute("o", &format!("drop user {name} cascade"), 1, &c).await;
    }
    dropped.unwrap();
}

#[tokio::test]
async fn oracle_tells_computed_and_generated_columns() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("OI_GENERATED_{}", std::process::id());
    for statement in [
        format!("create user {name} no authentication default tablespace users quota unlimited on users"),
        format!(
            "create table {name}.orders (id number generated always as identity primary key, price number, \
             total number generated always as (price * 3) virtual, note varchar2(10) default 'new')"
        ),
    ] {
        db.execute("o", &statement, 10, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message));
    }
    let orders = db.table_details("o", &name, "ORDERS").await.unwrap();
    assert_eq!(crate::common::computed_and_generated(&orders), (vec!["TOTAL"], vec!["ID"]));
    db.execute("o", &format!("drop user {name} cascade"), 10, &c).await.unwrap();
}

#[tokio::test]
async fn oracle_tells_expressions_and_identity_kinds() {
    let tmp = tempfile::tempdir().unwrap();
    let Some(db) = manager(&tmp).await else { return };
    let c = CancellationToken::new();
    let name = format!("OI_EXPRESSION_{}", std::process::id());
    for statement in [
        format!("create user {name} no authentication default tablespace users quota unlimited on users"),
        format!(
            "create table {name}.orders (id number generated always as identity (start with 1000 increment by 5), price number, \
             total number generated always as (price * 3) virtual)"
        ),
        format!("create table {name}.customers (id number generated by default as identity)"),
    ] {
        db.execute("o", &statement, 10, &c).await.unwrap_or_else(|e| panic!("{statement}: {}", e.message));
    }
    let orders = db.table_details("o", &name, "ORDERS").await.unwrap();
    assert_eq!(crate::common::filled_columns(&orders), ["ID Always 1000, 5", "TOTAL Virtual \"PRICE\"*3"]);
    let customers = db.table_details("o", &name, "CUSTOMERS").await.unwrap();
    assert_eq!(crate::common::filled_columns(&customers), ["ID ByDefault 1, 1"]);
    db.execute("o", &format!("drop user {name} cascade"), 10, &c).await.unwrap();
}

//! Against a real server:
//! `docker run --rm -p 27017:27017 -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD='p@ss/1' mongo:8`
//! with `MONGODB_TEST_URL=mongodb://root:p%40ss%2F1@localhost:27017/` (or a replica set's URL).
use ::mongodb::{
    Client, IndexModel,
    bson::{Bson, Document, doc},
    options::IndexOptions,
};
use ide_core::{CancellationToken, error::ErrorKind};
use ide_db::{DataSource, DbDriver, DbKeyKind, DbManager, DbSslMode, DbTableKind};
use std::{path::Path, sync::Arc};

fn manager(root: &Path) -> DbManager {
    let ssh = Arc::new(ide_ssh::SshManager::new(root.join("ssh-passwords.json")));
    DbManager::new(root.to_path_buf(), root.join("passwords.json"), root.join("history.json"), ssh)
}

#[tokio::test]
#[ignore = "requires MONGODB_TEST_URL"]
async fn mongodb_browses_databases_collections_indexes_and_fields() {
    let url = std::env::var("MONGODB_TEST_URL").expect("set MONGODB_TEST_URL");
    let client = Client::with_uri_str(&url).await.unwrap();
    let name = format!("ide_test_{}", std::process::id());
    let server = client.database(&name);
    let users = server.collection::<Document>("users");
    users
        .insert_many([
            doc! { "_id": 1, "name": "Ann", "address": { "city": "Oslo" } },
            doc! { "_id": 2, "name": Bson::Null },
        ])
        .await
        .unwrap();
    let unique = IndexOptions::builder().name("by_name".to_owned()).unique(true).build();
    users
        .create_index(IndexModel::builder().keys(doc! { "name": 1, "age": -1 }).options(unique).build())
        .await
        .unwrap();
    server.create_collection("adults").view_on("users".to_owned()).await.unwrap();

    let tmp = tempfile::tempdir().unwrap();
    let db = manager(tmp.path());
    let source = DataSource {
        id: "mongo".into(),
        name: "mongo".into(),
        driver: DbDriver::Mongodb,
        url_only: true,
        url: url.clone(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    assert!(db.test(&source, None, None).await.unwrap().starts_with("MongoDB "));
    db.save_sources(vec![source.clone()]).await.unwrap();

    let schemas = db.schemas("mongo").await.unwrap();
    assert!(schemas.contains(&name) && !schemas.contains(&"admin".to_owned()), "{schemas:?}");
    let tables: Vec<_> = db.tables("mongo", &name).await.unwrap().into_iter().map(|t| (t.name, t.kind)).collect();
    assert_eq!(tables, [("adults".to_owned(), DbTableKind::View), ("users".to_owned(), DbTableKind::Table)]);

    let details = db.table_details("mongo", &name, "users").await.unwrap();
    let mut columns: Vec<_> =
        details.columns.iter().map(|c| (c.name.as_str(), c.data_type.as_str(), c.nullable)).collect();
    columns.sort_unstable();
    assert_eq!(columns, [("_id", "int", false), ("address", "object", true), ("name", "string", true)]);
    let id = details.indexes.iter().find(|i| i.name == "_id_").unwrap();
    assert_eq!((id.key, id.unique), (Some(DbKeyKind::Primary), true));
    let by_name = details.indexes.iter().find(|i| i.name == "by_name").unwrap();
    assert_eq!((by_name.unique, by_name.columns.as_slice()), (true, &["name".to_owned(), "age".to_owned()][..]));
    let view = db.table_details("mongo", &name, "adults").await.unwrap();
    assert_eq!((view.columns.len(), view.indexes.len()), (3, 0));

    // Everything that would run SQL says so instead of panicking.
    let cancel = CancellationToken::new();
    for error in [
        db.execute("mongo", "SELECT 1", 1, &cancel).await.unwrap_err(),
        db.table_page("mongo", &name, "users", None, &[], 0, 10, &cancel).await.unwrap_err(),
        db.ddl("mongo", &name, "users").await.unwrap_err(),
        db.completion("mongo").await.unwrap_err(),
        db.apply_edits("mongo", &name, "users", &[]).await.unwrap_err(),
        db.set_manual_commit("mongo", true).await.unwrap_err(),
    ] {
        assert!(error.message.contains("not supported yet"), "{}", error.message);
    }
    assert_eq!(db.schema_objects("mongo", &name).await.unwrap(), Default::default());

    db.disconnect_source("mongo").await;
    assert!(!db.is_connected("mongo"));
    assert!(db.schemas("mongo").await.unwrap().contains(&name), "reconnects");

    if url.contains('@') {
        let wrong = db.test(&source, Some("wrong".into()), None).await.unwrap_err();
        assert_eq!(wrong.kind, ErrorKind::PermissionDenied, "{}", wrong.message);
        assert!(!wrong.message.contains("wrong"), "{}", wrong.message);
    }
    server.drop().await.unwrap();
}

/// The `read` role on one database is enough to browse it. Needs a `MONGODB_TEST_URL` that signs in
/// as an administrator.
#[tokio::test]
#[ignore = "requires MONGODB_TEST_URL with a login"]
async fn mongodb_user_who_can_only_read_sees_the_whole_database() {
    let url = std::env::var("MONGODB_TEST_URL").expect("set MONGODB_TEST_URL");
    let name = format!("ide_test_reader_{}", std::process::id());
    let server = Client::with_uri_str(&url).await.unwrap().database(&name);
    server.collection::<Document>("users").insert_one(doc! { "_id": 1, "name": "Ann" }).await.unwrap();
    server.create_collection("adults").view_on("users".to_owned()).await.unwrap();
    let role = doc! { "role": "read", "db": &name };
    server.run_command(doc! { "createUser": "reader", "pwd": "r", "roles": [role] }).await.unwrap();

    let tmp = tempfile::tempdir().unwrap();
    let db = manager(tmp.path());
    let host = url.rsplit_once('@').expect("a URL with a login").1.split('/').next().unwrap();
    let source = DataSource {
        id: "reader".into(),
        name: "reader".into(),
        driver: DbDriver::Mongodb,
        url_only: true,
        url: format!("mongodb://reader:r@{host}/{name}"),
        ssl: DbSslMode::Disable,
        read_only: true,
        ..Default::default()
    };
    db.test(&source, None, None).await.unwrap();
    db.save_sources(vec![source]).await.unwrap();
    assert_eq!(db.schemas("reader").await.unwrap(), std::slice::from_ref(&name));
    assert_eq!(db.tables("reader", &name).await.unwrap().len(), 2);
    let users = db.table_details("reader", &name, "users").await.unwrap();
    assert_eq!((users.columns.len(), users.indexes.len()), (2, 1));
    assert_eq!(db.table_details("reader", &name, "adults").await.unwrap().columns.len(), 2);
    server.run_command(doc! { "dropUser": "reader" }).await.unwrap();
    server.drop().await.unwrap();
}

/// A `mongod --tlsMode requireTLS` on localhost whose certificate names `localhost`:
/// `MONGODB_TLS_TEST_PORT`, and its CA's PEM file in `MONGODB_TLS_TEST_CA`.
#[tokio::test]
#[ignore = "requires MONGODB_TLS_TEST_PORT and MONGODB_TLS_TEST_CA"]
async fn mongodb_ssl_modes_check_what_they_say() {
    let port = std::env::var("MONGODB_TLS_TEST_PORT").expect("set MONGODB_TLS_TEST_PORT").parse().unwrap();
    let ca = std::env::var("MONGODB_TLS_TEST_CA").expect("set MONGODB_TLS_TEST_CA");
    let tmp = tempfile::tempdir().unwrap();
    let db = manager(tmp.path());
    let connects = async |host: &str, ssl, ca: &str| {
        let source = DataSource {
            id: "tls".into(),
            name: "tls".into(),
            driver: DbDriver::Mongodb,
            host: host.into(),
            port: Some(port),
            ssl,
            ssl_ca_file: ca.into(),
            properties: vec![ide_db::source::DbProperty { name: "connect_timeout".into(), value: "2".into() }],
            ..Default::default()
        };
        db.test(&source, None, None).await.is_ok()
    };
    assert!(connects("localhost", DbSslMode::VerifyFull, &ca).await);
    assert!(connects("localhost", DbSslMode::Require, "").await);
    assert!(!connects("localhost", DbSslMode::VerifyFull, "").await, "an unknown CA");
    assert!(!connects("127.0.0.1", DbSslMode::VerifyFull, &ca).await, "another host name");
    assert!(!connects("localhost", DbSslMode::Disable, "").await, "a server that requires TLS");
}

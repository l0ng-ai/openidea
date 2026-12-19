use super::*;
use crate::{DbDriver, DbProperty};

fn source() -> DataSource {
    DataSource {
        id: "r".into(),
        name: "Redis".into(),
        driver: DbDriver::Redis,
        ssl: DbSslMode::Disable,
        ..DataSource::default()
    }
}

#[test]
fn defaults_acl_tls_and_url_credentials() {
    let (info, _) = connection_info(&source(), None).unwrap();
    assert_eq!(info.addr(), &redis::ConnectionAddr::Tcp("localhost".into(), 6379));
    assert_eq!(info.redis_settings().db(), 0);
    assert_eq!(info.redis_settings().protocol(), redis::ProtocolVersion::RESP2);
    let s = DataSource {
        url_only: true,
        url: "rediss://alice:p%40ss@example.test:6380/3?sslmode=disable&protocol=3".into(),
        ..source()
    }
    .resolved()
    .unwrap();
    let (info, _) = connection_info(&s, s.url_password().as_deref()).unwrap();
    assert!(
        matches!(info.addr(),redis::ConnectionAddr::TcpTls{host,port:6380,insecure:false,..} if host=="example.test")
    );
    assert_eq!(info.redis_settings().username(), Some("alice"));
    assert_eq!(info.redis_settings().password(), Some("p@ss"));
    assert_eq!(info.redis_settings().db(), 3);
    assert_eq!(info.redis_settings().protocol(), redis::ProtocolVersion::RESP3);
    for invalid in ["-1", "1/2", "4294967296"] {
        assert!(connection_info(&DataSource { database: invalid.into(), ..source() }, None).is_err());
    }
    assert!(
        connection_info(
            &DataSource { properties: vec![DbProperty { name: "protocol".into(), value: "4".into() }], ..source() },
            None
        )
        .is_err()
    );
}

#[tokio::test]
async fn redis_rejects_other_sources_without_opening_them() {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::tests::manager(dir.path());
    db.save_sources(vec![DataSource { driver: DbDriver::Sqlite, ..source() }]).await.unwrap();
    assert!(db.redis_scan("r", "0", None, 10, None, &CancellationToken::new()).await.is_err());
    assert!(!db.is_connected("r"));
}

#[tokio::test]
#[ignore = "Set OPENIDEA_TEST_REDIS_URL to an isolated, disposable local Redis server"]
async fn live_redis() {
    let url = std::env::var("OPENIDEA_TEST_REDIS_URL").unwrap();
    let s = DataSource { url_only: true, url, ..source() };
    let resolved = s.resolved().unwrap();
    assert_eq!(resolved.host, "127.0.0.1");
    let dir = tempfile::tempdir().unwrap();
    let db = crate::tests::manager(dir.path());
    let cancel = CancellationToken::new();
    let version = db.test(&s, None, None).await.unwrap();
    println!("Connected to {version}");
    assert!(version.starts_with("Redis "));
    db.save_sources(vec![s.clone()]).await.unwrap();
    db.connect("r").await.unwrap();
    assert!(db.schemas("r").await.is_err());
    assert!(db.connected_schemas("r").await.is_err());
    assert!(db.execute("r", "SELECT 1", 1, &cancel).await.is_err());
    let prefix = uuid::Uuid::new_v4().simple().to_string();
    let key = |suffix: &str| RedisKey { text: format!("{prefix}:{suffix}"), hex: false };
    let k = key("test");
    let create = RedisEdit::Create { value: "one".into() };
    db.redis_edit("r", &k, create.clone(), &cancel).await.unwrap();
    assert!(db.redis_edit("r", &k, create.clone(), &cancel).await.is_err());
    assert_eq!(db.redis_ttl("r", &k, &cancel).await.unwrap(), -1);
    assert_eq!(db.redis_ttl("r:0", &k, &cancel).await.unwrap(), -2);
    db.redis_edit("r", &k, RedisEdit::Expire { milliseconds: 60000 }, &cancel).await.unwrap();
    let update = RedisEdit::Update { original: "one".into(), value: "two".into() };
    db.redis_edit("r", &k, update.clone(), &cancel).await.unwrap();
    assert!(db.redis_edit("r", &k, update, &cancel).await.is_err());
    assert!((1..=60000).contains(&db.redis_ttl("r", &k, &cancel).await.unwrap()));
    db.redis_edit("r", &k, RedisEdit::Persist, &cancel).await.unwrap();
    let renamed = key("new");
    db.redis_edit("r", &k, RedisEdit::Rename { name: renamed.text.clone() }, &cancel).await.unwrap();
    assert!(
        matches!(db.redis_value("r",&renamed,"0",None,&cancel).await.unwrap(),RedisValue::String{value,..} if value=="two")
    );
    let set = format!("SET {} 'hello world'", k.text);
    assert!(matches!(db.redis_command("r", &set, false, &cancel).await.unwrap(), RedisReply::Confirm));
    assert_eq!(db.redis_ttl("r", &k, &cancel).await.unwrap(), -2);
    db.redis_command("r", &set, true, &cancel).await.unwrap();
    assert!(db.redis_edit("r", &k, RedisEdit::Rename { name: renamed.text.clone() }, &cancel).await.is_err());
    for (kind, command, args) in [
        ("list", "RPUSH", "a b c"),
        ("hash", "HSET", "x 1 y 2"),
        ("set", "SADD", "a b c"),
        ("zset", "ZADD", "1 a 2 b"),
        ("stream", "XADD", "* name one"),
    ] {
        let collection = key(kind);
        let line = format!("{command} {} {args}", collection.text);
        db.redis_command("r", &line, true, &cancel).await.unwrap();
        let RedisValue::Collection { items, total, datatype, .. } =
            db.redis_value("r", &collection, "0", Some(1), &cancel).await.unwrap()
        else {
            panic!("missing collection")
        };
        assert_eq!(datatype, kind);
        assert!(total > 0 && !items.is_empty());
    }
    let page = db.redis_scan("r", "0", Some(&format!("{prefix}:*")), 500, Some("string"), &cancel).await.unwrap();
    assert_eq!(page.keys.len(), 2);
    assert!(page.keys.iter().all(|info| info.kind == "string"));
    let raw = RedisKey { text: "ff00fe".into(), hex: true };
    db.redis_edit("r", &raw, create, &cancel).await.unwrap();
    assert!(db.redis_scan("r", "0", None, 500, None, &cancel).await.unwrap().keys.iter().any(|i| i.key == raw));
    db.redis_edit("r", &raw, RedisEdit::Delete, &cancel).await.unwrap();
    let token = CancellationToken::new();
    token.cancel();
    assert!(db.redis_edit("r", &k, RedisEdit::Delete, &token).await.is_err());
    assert_eq!(db.redis_ttl("r", &k, &cancel).await.unwrap(), -1);
    for suffix in ["test", "new", "list", "hash", "set", "zset", "stream"] {
        db.redis_edit("r", &key(suffix), RedisEdit::Delete, &cancel).await.unwrap();
    }
    db.disconnect_source("r").await;
    assert!(!db.is_connected("r"));
    db.save_sources(vec![DataSource { read_only: true, ..s }]).await.unwrap();
    assert!(db.redis_edit("r", &k, RedisEdit::Delete, &cancel).await.is_err());
    assert!(db.redis_command("r", &set, true, &cancel).await.is_err());
    assert!(db.redis_command("r", "PING", false, &cancel).await.is_ok());
}

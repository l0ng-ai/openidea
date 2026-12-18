//! Exercise sqlx and the real table-edit pool against a loopback MySQL endpoint.
//! Replies can omit SERVER_STATUS_IN_TRANS even on a successful BEGIN.
use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn packet(socket: &mut TcpStream, seq: u8, body: &[u8]) {
    socket.write_all(&[body.len() as u8, 0, 0, seq]).await.unwrap();
    socket.write_all(body).await.unwrap();
}

async fn read(socket: &mut TcpStream) -> Option<Vec<u8>> {
    let len = socket.read_u32_le().await.ok()? & 0xffffff;
    let mut body = vec![0; len as usize];
    socket.read_exact(&mut body).await.ok()?;
    Some(body)
}

async fn scalar(socket: &mut TcpStream, value: u8) {
    let eof = &[0xfe, 0, 0, 2, 0];
    packet(socket, 1, &[1]).await;
    packet(socket, 2, b"\x03def\0\0\0\x01v\0\x0c\x21\0\x10\0\0\0\xfd\0\0\0\0\0").await;
    packet(socket, 3, eof).await;
    packet(socket, 4, &[1, value]).await;
    packet(socket, 5, eof).await;
}

#[derive(Clone, Copy)]
enum Mode {
    Normal,
    Proxy,
    Rejected,
    LostStart,
    FailedWrite,
    LostWrite,
    LostRollback,
    MultipleMatches,
    LostCommit,
}

async fn handshake(s: &mut TcpStream) {
    s.set_nodelay(true).unwrap();
    // Protocol 4.1 with text result sets and legacy EOF.
    packet(s,0,b"\x0a8.0.33\0\x01\0\0\x0012345678\0\xff\xf7\x21\x02\0\x0f\0\x15\0\0\0\0\0\0\0\0\0\0abcdefghijkl\0mysql_native_password\0").await;
    read(s).await.unwrap();
    let ok = &[0, 0, 0, 2, 0, 0, 0];
    packet(s, 2, ok).await;
}

async fn submit(mode: Mode, edits: &[(&str, bool)]) -> (IdeResult<u64>, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let source = DataSource {
        driver: DbDriver::Mysql,
        host: "127.0.0.1".into(),
        port: Some(listener.local_addr().unwrap().port()),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    let server = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        handshake(&mut s).await;
        let ok = &[0, 0, 0, 2, 0, 0, 0];
        let mut log = Vec::new();
        while let Some(cmd) = read(&mut s).await {
            match cmd[0] {
                1 => break,
                14 => {
                    packet(&mut s, 1, ok).await;
                    continue;
                }
                3 => (),
                _ => panic!("unexpected command {}", cmd[0]),
            }
            let sql = String::from_utf8(cmd[1..].to_vec()).unwrap();
            if sql == "SELECT DATABASE()" {
                scalar(&mut s, b'd').await;
                continue;
            }
            if log.is_empty() && sql.starts_with("SET ") {
                packet(&mut s, 1, ok).await;
                continue;
            }
            log.push(sql.clone());
            match sql.as_str() {
                "BEGIN" | "START TRANSACTION" if matches!(mode, Mode::Normal) => {
                    packet(&mut s, 1, &[0, 0, 0, 3, 0, 0, 0]).await
                }
                "BEGIN" | "START TRANSACTION" if matches!(mode, Mode::Rejected) => {
                    packet(&mut s, 1, b"\xff\x76\x04#42000denied").await
                }
                "START TRANSACTION" if matches!(mode, Mode::LostStart) => break,
                x if x.contains("SAVEPOINT") => {
                    packet(&mut s, 1, b"\xff\x51\x04#HY000Write required before savepoint").await;
                    break;
                }
                "ROLLBACK" if matches!(mode, Mode::LostRollback) => break,
                "COMMIT" if matches!(mode, Mode::LostCommit) => break,
                "UPDATE demo SET n=1" if matches!(mode, Mode::LostWrite) => break,
                "UPDATE demo SET n=1" if matches!(mode, Mode::FailedWrite) => {
                    packet(&mut s, 1, b"\xff\x76\x04#42000write denied").await
                }
                "UPDATE demo SET n=1" if matches!(mode, Mode::MultipleMatches) => {
                    packet(&mut s, 1, &[0, 2, 0, 2, 0, 0, 0]).await
                }
                "UPDATE demo SET n=1" | "DELETE FROM demo WHERE id=1" | "INSERT INTO demo(n) VALUES(1)" => {
                    packet(&mut s, 1, &[0, 1, 0, 2, 0, 0, 0]).await
                }
                _ => packet(&mut s, 1, ok).await,
            }
        }
        log
    });
    let pool = Pool::connect(&source, None, None).await.unwrap();
    let result =
        pool.transaction(&edits.iter().map(|(sql, check)| (sql.to_string(), *check)).collect::<Vec<_>>()).await;
    drop(pool);
    let log = tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
    (result, log)
}
const CHANGE: (&str, bool) = ("UPDATE demo SET n=1", true);

#[tokio::test]
async fn normal_and_delayed_transactions_write_immediately_after_start() {
    for mode in [Mode::Normal, Mode::Proxy] {
        let (result, log) = submit(mode, &[CHANGE]).await;
        assert_eq!(result.unwrap(), 1);
        assert_eq!(log, ["START TRANSACTION", CHANGE.0, "COMMIT"]);
    }
}

#[tokio::test]
async fn proxy_insert_update_delete_share_one_transaction() {
    let insert = "INSERT INTO demo(n) VALUES(1)";
    let remove = "DELETE FROM demo WHERE id=1";
    let (result, log) = submit(Mode::Proxy, &[(insert, false), CHANGE, (remove, true)]).await;
    assert_eq!(result.unwrap(), 3);
    assert_eq!(log, ["START TRANSACTION", insert, CHANGE.0, remove, "COMMIT"]);
}

#[tokio::test]
async fn missing_row_rolls_back_the_batch() {
    let missing = "DELETE FROM demo WHERE id=0";
    let (result, log) = submit(Mode::Proxy, &[CHANGE, (missing, true)]).await;
    assert!(result.unwrap_err().message.ends_with("changed 0; nothing was saved"));
    assert_eq!(log, ["START TRANSACTION", CHANGE.0, missing, "ROLLBACK"]);
}

#[tokio::test]
async fn start_must_be_acknowledged_before_writing() {
    for mode in [Mode::Rejected, Mode::LostStart] {
        let (result, log) = submit(mode, &[CHANGE]).await;
        assert!(result.is_err());
        assert_eq!(log, ["START TRANSACTION"]);
    }
}

#[tokio::test]
async fn write_errors_or_multiple_matches_stop_the_batch() {
    for mode in [Mode::FailedWrite, Mode::MultipleMatches] {
        let (result, log) = submit(mode, &[CHANGE, CHANGE]).await;
        assert!(result.is_err());
        assert_eq!(log, ["START TRANSACTION", CHANGE.0, "ROLLBACK"]);
    }
}

#[tokio::test]
async fn unknown_outcome_is_never_retried() {
    for mode in [Mode::LostCommit, Mode::LostWrite] {
        let (result, log) = submit(mode, &[CHANGE]).await;
        let error = result.unwrap_err();
        assert_eq!(log.iter().filter(|s| s.starts_with("UPDATE")).count(), 1);
        if matches!(mode, Mode::LostCommit) {
            assert!(error.message.contains("COMMIT was not confirmed"));
            assert_eq!(log.last().unwrap(), "COMMIT");
        } else {
            assert!(!log.iter().any(|s| s == "COMMIT"));
        }
    }
}

#[tokio::test]
async fn unconfirmed_rollback_does_not_claim_nothing_was_saved() {
    let (result, log) = submit(Mode::LostRollback, &[CHANGE, ("DELETE FROM demo WHERE id=0", true)]).await;
    let error = result.unwrap_err();
    assert!(error.message.contains("ROLLBACK was not confirmed"));
    assert!(!error.message.contains("nothing was saved"));
    assert_eq!(log.last().unwrap(), "ROLLBACK");
}

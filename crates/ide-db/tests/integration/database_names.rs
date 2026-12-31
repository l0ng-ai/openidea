//! The names for the Database field, against a small made-up PostgreSQL server.

use ide_core::{CancellationToken, IdeResult, error::ErrorKind};
use ide_db::{DataSource, DbDriver, DbManager, DbSslMode};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Copy, PartialEq)]
enum Server {
    Lists,
    RefusesLogin,
    NeverLists,
}

fn message(tag: u8, body: &[u8]) -> Vec<u8> {
    [&[tag][..], &(body.len() as u32 + 4).to_be_bytes(), body].concat()
}

async fn serve(mut socket: TcpStream, kind: Server, queries: Arc<Mutex<Vec<String>>>) -> std::io::Result<()> {
    let ready = message(b'Z', b"I");
    let mut startup = vec![0; socket.read_u32().await? as usize - 4];
    socket.read_exact(&mut startup).await?;
    queries.lock().unwrap().push("login".into());
    if kind == Server::RefusesLogin {
        return socket.write_all(&message(b'E', b"SFATAL\0VFATAL\0C08P01\0MSASL authentication failed\0\0")).await;
    }
    socket.write_all(&[message(b'R', &[0; 4]), message(b'K', &[0; 8]), ready.clone()].concat()).await?;
    loop {
        let tag = socket.read_u8().await?;
        let mut body = vec![0; socket.read_u32().await? as usize - 4];
        socket.read_exact(&mut body).await?;
        if tag == b'Q' {
            let query = String::from_utf8_lossy(&body[..body.len() - 1]).into_owned();
            let rows = if query.contains("pg_database") { &["billing", "rdsadmin", "sales"][..] } else { &["sales"] };
            queries.lock().unwrap().push(query);
            if rows.len() > 1 && kind == Server::NeverLists {
                return std::future::pending().await;
            }
            let column = [&b"\0\x01datname\0"[..], &[0; 6], &25u32.to_be_bytes(), &[0xff; 6], &[0; 2]].concat();
            let mut reply = message(b'T', &column);
            for row in rows {
                let row = [&[0, 1][..], &(row.len() as u32).to_be_bytes(), row.as_bytes()].concat();
                reply.extend(message(b'D', &row));
            }
            reply.extend(message(b'C', b"SELECT 1\0"));
            socket.write_all(&reply).await?;
        }
        socket.write_all(&ready).await?;
    }
}

async fn names(kind: Server, cancel: CancellationToken) -> (IdeResult<Vec<String>>, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let queries = Arc::new(Mutex::new(Vec::new()));
    let seen = queries.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(serve(socket, kind, seen.clone()));
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ssh = Arc::new(ide_ssh::SshManager::new(root.join("ssh.json")));
    let db = DbManager::new(root.into(), root.join("passwords.json"), root.join("history.json"), ssh);
    let mut draft = DataSource {
        driver: DbDriver::Postgres,
        host: "127.0.0.1".into(),
        port: Some(port),
        user: "reader".into(),
        database: "sales".into(),
        ssl: DbSslMode::Disable,
        ..Default::default()
    };
    draft.options.startup_script = "SET ROLE analyst".into();
    let result = db.database_names(&draft, Some("pw".into()), None, &cancel).await;
    let seen = queries.lock().unwrap().clone();
    (result, seen)
}

#[tokio::test]
async fn a_draft_reads_the_names_with_one_login_like_the_tested_one() {
    let (result, seen) = names(Server::Lists, CancellationToken::new()).await;
    assert_eq!(result.unwrap(), ["billing", "sales"]);
    assert_eq!(seen.iter().filter(|s| *s == "login").count(), 1);
    assert!(seen.iter().any(|s| s == "SET ROLE analyst"), "{seen:?}");
}

#[tokio::test]
async fn a_refused_login_is_not_repeated() {
    let (result, seen) = names(Server::RefusesLogin, CancellationToken::new()).await;
    assert_eq!(result.unwrap_err().message, "[08P01] SASL authentication failed");
    assert_eq!(seen, ["login"]);
}

#[tokio::test]
async fn cancelling_ends_a_read_that_never_answers() {
    let cancel = CancellationToken::new();
    let later = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        later.cancel();
    });
    let (result, _) = names(Server::NeverLists, cancel).await;
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
}

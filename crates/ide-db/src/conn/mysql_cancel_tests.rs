//! Check cancellation against a loopback MySQL server that stops responding.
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

async fn handshake(s: &mut TcpStream) {
    s.set_nodelay(true).unwrap();
    // Protocol 4.1 with text result sets and legacy EOF.
    packet(s,0,b"\x0a8.0.33\0\x01\0\0\x0012345678\0\xff\xf7\x21\x02\0\x0f\0\x15\0\0\0\0\0\0\0\0\0\0abcdefghijkl\0mysql_native_password\0").await;
    read(s).await.unwrap();
    let ok = &[0, 0, 0, 2, 0, 0, 0];
    packet(s, 2, ok).await;
}

#[tokio::test]
async fn stop_interrupts_mysql_id_lookup_and_unresponsive_cancel_connection() {
    for stall_id in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source = DataSource {
            driver: DbDriver::Mysql,
            host: "127.0.0.1".into(),
            port: Some(listener.local_addr().unwrap().port()),
            ssl: DbSslMode::Disable,
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            handshake(&mut s).await;
            let ok = &[0, 0, 0, 2, 0, 0, 0];
            loop {
                let cmd = read(&mut s).await.unwrap();
                match &cmd[1..] {
                    b"SELECT DATABASE()" => scalar(&mut s, b'd').await,
                    b"SELECT CONNECTION_ID()" if !stall_id => scalar(&mut s, b'7').await,
                    b"SELECT CONNECTION_ID()" | b"SELECT 42" => {
                        assert_eq!(stall_id, &cmd[1..] == b"SELECT CONNECTION_ID()");
                        break;
                    }
                    _ => packet(&mut s, 1, ok).await,
                }
            }
            stop.cancel();
            if !stall_id {
                let (mut control, _) = listener.accept().await.unwrap();
                handshake(&mut control).await;
                loop {
                    let cmd = read(&mut control).await.unwrap();
                    match &cmd[1..] {
                        b"SELECT DATABASE()" => scalar(&mut control, b'd').await,
                        b"KILL QUERY 7" => break,
                        _ => packet(&mut control, 1, ok).await,
                    }
                }
                // Neither the statement nor the control command receives a reply.
                assert!(read(&mut control).await.is_none());
            }
            if let Some(cmd) = read(&mut s).await {
                assert_eq!(cmd, [1], "only QUIT can follow cancellation");
            }
        });
        let pool = Pool::connect(&source, None, None).await.unwrap();
        let err = tokio::time::timeout(Duration::from_secs(3), pool.execute("SELECT 42", 500, &cancel))
            .await
            .expect("Stop hung")
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        tokio::time::timeout(Duration::from_secs(1), server).await.unwrap().unwrap();
    }
}

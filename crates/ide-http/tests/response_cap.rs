//! Reading a response past the 16 MiB viewer cap, stopping at the 256 MiB history cap, and
//! keeping a partial body when the request is cancelled after headers.

use ide_core::CancellationToken;
use ide_http::exec::{MAX_BODY, MAX_RAW_HISTORY_BODY};
use ide_http::{History, RunInput};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const CHUNK: usize = 64 * 1024;

async fn read_request_head(socket: &mut tokio::net::TcpStream) {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await.unwrap());
    }
}

fn chunk_frame(data: &[u8]) -> Vec<u8> {
    let mut frame = format!("{:x}\r\n", data.len()).into_bytes();
    frame.extend_from_slice(data);
    frame.extend_from_slice(b"\r\n");
    frame
}

/// Streams `total` bytes of `b'a'` as a chunked body, then closes.
async fn serve_chunked_bytes(total: usize) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n")
            .await
            .unwrap();
        let buf = vec![b'a'; CHUNK];
        let mut sent = 0;
        while sent < total {
            let n = (total - sent).min(CHUNK);
            if socket.write_all(&chunk_frame(&buf[..n])).await.is_err() {
                return;
            }
            sent += n;
        }
        let _ = socket.write_all(b"0\r\n\r\n").await;
    });
    addr
}

/// `Content-Length` of `declared`, then body bytes until the client hangs up. Returns how many
/// body bytes were written.
async fn serve_declared_length(declared: usize) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let written = Arc::new(AtomicUsize::new(0));
    let written_server = written.clone();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {declared}\r\nConnection: close\r\n\r\n"
        );
        if socket.write_all(head.as_bytes()).await.is_err() {
            return;
        }
        let buf = vec![b'a'; CHUNK];
        while socket.write_all(&buf).await.is_ok() {
            written_server.fetch_add(CHUNK, Ordering::SeqCst);
        }
    });
    (addr, written)
}

async fn serve_endless_chunked() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        if socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n")
            .await
            .is_err()
        {
            return;
        }
        let frame = chunk_frame(&vec![b'a'; CHUNK]);
        while socket.write_all(&frame).await.is_ok() {}
    });
    addr
}

async fn run_get(url: &str) -> ide_http::HttpExchange {
    let text = format!("GET {url}\n");
    let input = RunInput::new(&text, 0, None, None, None);
    tokio::time::timeout(Duration::from_secs(60), ide_http::run(input, &HashMap::new(), &CancellationToken::new()))
        .await
        .expect("execute returned")
        .unwrap()
        .0
}

#[tokio::test]
async fn reads_past_the_viewer_cap_when_the_body_fits_in_history() {
    let total = MAX_BODY + 1024 * 1024;
    let addr = serve_chunked_bytes(total).await;
    let exchange = run_get(&format!("http://{addr}/mid")).await;
    let response = exchange.response.unwrap();
    assert_eq!(response.size as usize, total);
    assert!(!response.size_at_least);
    assert!(response.truncated);
    assert_eq!(response.body.as_ref().map(String::len), Some(MAX_BODY));
}

#[tokio::test]
async fn stops_an_endless_chunked_body_at_the_history_cap() {
    let addr = serve_endless_chunked().await;
    let exchange = run_get(&format!("http://{addr}/endless")).await;
    let response = exchange.response.unwrap();
    assert!(response.size_at_least, "size {}", response.size);
    assert!(response.size as usize > MAX_RAW_HISTORY_BODY);
    assert!(response.truncated);
    assert_eq!(response.body.as_ref().map(String::len), Some(MAX_BODY));
    assert!(!response.raw_body_saved);
}

#[tokio::test]
async fn reports_content_length_when_reading_stops_at_the_history_cap() {
    let declared = 1024 * 1024 * 1024;
    let (addr, written) = serve_declared_length(declared).await;
    let exchange = run_get(&format!("http://{addr}/big")).await;
    let response = exchange.response.unwrap();
    assert_eq!(response.size as usize, declared);
    assert!(!response.size_at_least);
    assert!(response.truncated);
    tokio::time::sleep(Duration::from_millis(50)).await;
    // Stopped at the history cap: the server did not have to send the declared gigabyte.
    let sent = written.load(Ordering::SeqCst);
    assert!(sent > MAX_RAW_HISTORY_BODY, "sent {sent}");
    assert!(sent < MAX_RAW_HISTORY_BODY + 16 * 1024 * 1024, "sent {sent}");
}

#[tokio::test]
async fn redirect_still_reads_past_the_history_cap() {
    let total = MAX_RAW_HISTORY_BODY + 64 * 1024;
    let addr = serve_chunked_bytes(total).await;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let http_file = root.join("big.http");
    let text = format!("GET http://{addr}/big.txt\n>>! ./big.txt\n");
    let exchange = tokio::time::timeout(
        Duration::from_secs(90),
        ide_http::run(
            RunInput::new(&text, 0, Some(&http_file), Some(&root), None),
            &HashMap::new(),
            &CancellationToken::new(),
        ),
    )
    .await
    .expect("redirect read returned")
    .unwrap()
    .0;
    let response = exchange.response.unwrap();
    assert_eq!(response.size as usize, total);
    assert!(!response.size_at_least);
    let saved = response.saved_to.unwrap().0;
    assert_eq!(std::fs::metadata(&saved).unwrap().len() as usize, total);
}

#[tokio::test]
async fn history_keeps_a_truncated_body_that_fits_under_the_cap() {
    let total = MAX_BODY + 64 * 1024;
    let addr = serve_chunked_bytes(total).await;
    let tmp = tempfile::tempdir().unwrap();
    let history_dir = tmp.path().join("history");
    let text = format!("GET http://{addr}/save\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let (exchange, _) =
        ide_http::execute_prepared_with_history(prepared, None, &HashMap::new(), None, &history_dir, &cancel)
            .await
            .unwrap();
    let response = exchange.response.as_ref().unwrap();
    assert_eq!(response.size as usize, total);
    assert!(response.truncated);
    assert!(response.raw_body_saved);
    let history = History::new(history_dir);
    history.add(&exchange).unwrap();
    let out = tmp.path().join("saved.txt");
    assert_eq!(history.save_response(&exchange.entry.id, &out).unwrap() as usize, total);
}

#[tokio::test]
async fn cancelling_after_headers_keeps_the_partial_body() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (ready_tx, ready_rx) = oneshot::channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nhello")
            .await
            .unwrap();
        let _ = ready_tx.send(());
        tokio::time::sleep(Duration::from_secs(30)).await;
    });

    let text = format!("GET http://{addr}/partial\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let stop = cancel.clone();
    tokio::spawn(async move {
        ready_rx.await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        stop.cancel();
    });
    let (exchange, _) = tokio::time::timeout(
        Duration::from_secs(5),
        ide_http::execute_prepared(prepared, None, &HashMap::new(), None, &cancel),
    )
    .await
    .expect("cancel returned")
    .unwrap();
    let response = exchange.response.unwrap();
    assert!(response.stopped);
    assert_eq!(response.body.as_deref(), Some("hello"));
}

//! Streaming HTTP responses: SSE / chunked delivery, split UTF-8 decoding, partial response
//! preservation on cancel or mid-body error, and binary progress.

use ide_core::CancellationToken;
use ide_http::{HttpStreamEvent, RunInput};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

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

#[tokio::test]
async fn streams_sse_chunks_before_response_ends_and_decodes_split_utf8() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_first = Arc::new(Notify::new());
    let seen_second = Arc::new(Notify::new());
    let server_first = seen_first.clone();
    let server_second = seen_second.clone();

    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n",
            )
            .await
            .unwrap();
        // Split a 3-byte UTF-8 character (`你` = E4 BD A0) across chunks 1 and 2.
        socket.write_all(&chunk_frame(b"data: one\n\ndata: \xe4\xbd")).await.unwrap();
        // Wait until the client has observed chunk 1 before sending chunk 2.
        tokio::time::timeout(Duration::from_secs(5), server_first.notified()).await.unwrap();
        socket.write_all(&chunk_frame(b"\xa0\xe5\xa5\xbd\n\n")).await.unwrap();
        // Wait until the client has observed chunk 2 (including rapid burst flush) before closing.
        tokio::time::timeout(Duration::from_secs(5), server_second.notified()).await.unwrap();
        socket.write_all(b"0\r\n\r\n").await.unwrap();
    });

    let text = format!("GET http://{addr}/events\nAccept: text/event-stream\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let events = Arc::new(Mutex::new(Vec::<HttpStreamEvent>::new()));
    let collected = Arc::new(Mutex::new(String::new()));
    let events_cb = events.clone();
    let collected_cb = collected.clone();

    let (exchange, _) =
        ide_http::execute_prepared_stream(prepared, None, &HashMap::new(), None, None, &cancel, move |event| {
            if let HttpStreamEvent::Chunk { text: Some(part), .. } = &event {
                let mut acc = collected_cb.lock();
                acc.push_str(part);
                if acc.contains("data: one") {
                    seen_first.notify_one();
                }
                if acc.contains("你好") {
                    seen_second.notify_one();
                }
            }
            events_cb.lock().push(event);
        })
        .await
        .unwrap();

    server.await.unwrap();
    let events = events.lock();
    assert!(matches!(events.first(), Some(HttpStreamEvent::Head { status: 200, binary: false, .. })));
    assert_eq!(collected.lock().as_str(), "data: one\n\ndata: 你好\n\n");
    let response = exchange.response.unwrap();
    assert!(!response.stopped);
    assert_eq!(response.body.as_deref(), Some("data: one\n\ndata: 你好\n\n"));
}

#[tokio::test]
async fn cancelling_after_headers_keeps_partial_response_and_skips_handlers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
            .await
            .unwrap();
        socket.write_all(&chunk_frame(b"data: first\n\n")).await.unwrap();
        // Keep the stream open indefinitely until the client cancels.
        tokio::time::sleep(Duration::from_secs(30)).await;
    });

    let text = format!("GET http://{addr}/live\n\n> {{%\nclient.global.set(\"ran\", \"1\");\n%}}\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let cancel_on_chunk = cancel.clone();

    let (exchange, delta) =
        ide_http::execute_prepared_stream(prepared, None, &HashMap::new(), None, None, &cancel, move |event| {
            if matches!(event, HttpStreamEvent::Chunk { text: Some(ref t), .. } if t.contains("data: first")) {
                cancel_on_chunk.cancel();
            }
        })
        .await
        .unwrap();

    assert_eq!(exchange.entry.error, None);
    let response = exchange.response.unwrap();
    assert!(response.stopped);
    assert_eq!(response.body.as_deref(), Some("data: first\n\n"));
    assert!(exchange.script.is_none());
    assert!(delta.is_empty());
}

#[tokio::test]
async fn cancelling_before_headers_returns_cancelled_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (_socket, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
    });

    let text = format!("GET http://{addr}/hang\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        trigger.cancel();
    });

    let error = ide_http::execute_prepared_stream(prepared, None, &HashMap::new(), None, None, &cancel, |_| {})
        .await
        .unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
}

#[tokio::test]
async fn mid_body_timeout_keeps_partial_response_and_records_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 10\r\n\r\nhello")
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
    });

    let text = format!("# @timeout 200 ms\nGET http://{addr}/stalled\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();

    let (exchange, _) =
        ide_http::execute_prepared_stream(prepared, None, &HashMap::new(), None, None, &cancel, |_| {}).await.unwrap();

    let error = exchange.entry.error.as_deref().unwrap_or("");
    assert!(error.contains("@timeout"), "{error}");
    let response = exchange.response.unwrap();
    assert!(!response.stopped);
    assert_eq!(response.body.as_deref(), Some("hello"));
}

#[tokio::test]
async fn binary_stream_reports_byte_progress_without_text() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 6\r\n\r\n\x00\x01\x02\x03\xff\xfe",
            )
            .await
            .unwrap();
    });

    let text = format!("GET http://{addr}/file.bin\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let events = Arc::new(Mutex::new(Vec::<HttpStreamEvent>::new()));
    let events_cb = events.clone();

    let (exchange, _) =
        ide_http::execute_prepared_stream(prepared, None, &HashMap::new(), None, None, &cancel, move |event| {
            events_cb.lock().push(event)
        })
        .await
        .unwrap();

    let events = events.lock();
    assert!(matches!(events.first(), Some(HttpStreamEvent::Head { binary: true, .. })));
    assert!(events.iter().any(|e| matches!(e, HttpStreamEvent::Chunk { text: None, size, .. } if *size == 6.0)));
    let response = exchange.response.unwrap();
    assert!(response.body.is_none());
    assert_eq!(response.size, 6.0);
}

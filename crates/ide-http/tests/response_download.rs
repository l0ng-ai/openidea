//! Response saving with `>>` / `>>!` and raw binary persistence alongside history.

use ide_core::CancellationToken;
use ide_http::{History, RunInput};
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

async fn read_request_head(socket: &mut tokio::net::TcpStream) {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await.unwrap());
    }
}

async fn serve_bytes(content_type: &'static str, extra_headers: &'static str, body: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { break };
            let payload = body.clone();
            tokio::spawn(async move {
                read_request_head(&mut socket).await;
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&payload).await;
            });
        }
    });
    addr
}

#[tokio::test]
async fn redirect_creates_numbered_copies_and_bang_overwrites() {
    let payload_v1 = b"\x89PNG\r\n\x1a\n\x00\x01v1".to_vec();
    let payload_v2 = b"\x89PNG\r\n\x1a\n\x00\x02v2".to_vec();
    let addr1 = serve_bytes("image/png", "", payload_v1.clone()).await;
    let addr2 = serve_bytes("image/png", "", payload_v2.clone()).await;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let http_file = root.join("api.http");

    // First `>>` creates parent folders and writes the exact binary bytes.
    let text1 = format!("@dir = downloads\nGET http://{addr1}/img\n\n>> ./{{{{dir}}}}/logo.png\n");
    let ex1 = ide_http::run(
        RunInput::new(&text1, 0, Some(&http_file), Some(&root), None),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap()
    .0;
    let first_path = ex1.response.as_ref().unwrap().saved_to.as_ref().unwrap().0.clone();
    assert!(first_path.ends_with("downloads/logo.png"), "{}", first_path.display());
    assert_eq!(std::fs::read(&first_path).unwrap(), payload_v1);
    assert!(ex1.response.as_ref().unwrap().body.is_none());

    // Second `>>` to the same path does not overwrite; it writes `logo-1.png`.
    let text2 = format!("GET http://{addr2}/img\n>> ./downloads/logo.png\n");
    let ex2 = ide_http::run(
        RunInput::new(&text2, 0, Some(&http_file), Some(&root), None),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap()
    .0;
    let second_path = ex2.response.as_ref().unwrap().saved_to.as_ref().unwrap().0.clone();
    assert!(second_path.ends_with("downloads/logo-1.png"), "{}", second_path.display());
    assert_eq!(std::fs::read(&second_path).unwrap(), payload_v2);
    assert_eq!(std::fs::read(&first_path).unwrap(), payload_v1);

    // `>>!` overwrites `logo.png` atomically.
    let text3 = format!("GET http://{addr2}/img\n>>! ./downloads/logo.png\n");
    let ex3 = ide_http::run(
        RunInput::new(&text3, 0, Some(&http_file), Some(&root), None),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap()
    .0;
    let third_path = ex3.response.as_ref().unwrap().saved_to.as_ref().unwrap().0.clone();
    assert_eq!(third_path, first_path);
    assert_eq!(std::fs::read(&first_path).unwrap(), payload_v2);
}

#[test]
fn redirect_rejects_paths_outside_project_and_symlink_escapes() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let http_file = root.join("req.http");

    for target in ["../outside/evil.txt", &outside.join("abs.txt").display().to_string(), "./dir/"] {
        let text = format!("GET http://127.0.0.1:9/\n>> {target}\n");
        let err = ide_http::prepare_run(
            &RunInput::new(&text, 0, Some(&http_file), Some(&root), None),
            &HashMap::new(),
            &CancellationToken::new(),
        )
        .err()
        .expect("should reject redirect");
        assert!(
            err.message.contains("outside the project") || err.message.contains("invalid response redirect"),
            "{target}: {}",
            err.message
        );
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let text = "GET http://127.0.0.1:9/\n>> ./link/escaped.txt\n";
        let err = ide_http::prepare_run(
            &RunInput::new(text, 0, Some(&http_file), Some(&root), None),
            &HashMap::new(),
            &CancellationToken::new(),
        )
        .err()
        .expect("should reject symlink escape");
        assert!(err.message.contains("outside the project"), "{}", err.message);
    }
}

#[tokio::test]
async fn redirect_writes_full_body_past_in_memory_cap_without_truncation() {
    let payload = vec![b'a'; ide_http::exec::MAX_BODY + 64 * 1024];
    let addr = serve_bytes("text/plain", "", payload.clone()).await;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let http_file = root.join("big.http");
    let text = format!("GET http://{addr}/big.txt\n>>! ./big.txt\n");

    let ex = ide_http::run(
        RunInput::new(&text, 0, Some(&http_file), Some(&root), None),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap()
    .0;
    let resp = ex.response.unwrap();
    assert!(resp.truncated);
    assert_eq!(resp.size as usize, payload.len());
    let saved = resp.saved_to.unwrap().0;
    assert_eq!(std::fs::metadata(&saved).unwrap().len() as usize, payload.len());
}

#[tokio::test]
async fn redirect_cleans_up_incomplete_file_on_mid_body_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 100\r\n\r\npart")
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
    });

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let existing = root.join("keep.bin");
    std::fs::write(&existing, b"original").unwrap();
    let http_file = root.join("fail.http");

    let text = format!("# @timeout 150 ms\nGET http://{addr}/cut\n>>! ./keep.bin\n");
    let ex = ide_http::run(
        RunInput::new(&text, 0, Some(&http_file), Some(&root), None),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap()
    .0;
    assert!(ex.entry.error.is_some());
    assert!(ex.response.is_none());
    // Original file stays untouched and no `.openidea-http-*.tmp` remains.
    assert_eq!(std::fs::read(&existing).unwrap(), b"original");
    let leftovers: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[tokio::test]
async fn binary_response_without_redirect_persists_raw_bytes_in_history() {
    let pdf = b"%PDF-1.7\n\x00\xfe\xffbinary-body".to_vec();
    let addr =
        serve_bytes("application/pdf", "Content-Disposition: attachment; filename=\"report.pdf\"\r\n", pdf.clone())
            .await;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let history_dir = tmp.path().join("history");
    std::fs::create_dir_all(&root).unwrap();
    let http_file = root.join("download.http");
    let text = format!("GET http://{addr}/report\n");

    let cancel = CancellationToken::new();
    let prepared =
        ide_http::prepare_run(&RunInput::new(&text, 0, Some(&http_file), Some(&root), None), &HashMap::new(), &cancel)
            .unwrap();
    let (exchange, _) = ide_http::execute_prepared_with_history(
        prepared,
        Some(&http_file),
        &HashMap::new(),
        None,
        &history_dir,
        &cancel,
    )
    .await
    .unwrap();

    let resp = exchange.response.as_ref().unwrap();
    assert!(resp.body.is_none());
    assert!(resp.raw_body_saved);
    assert!(resp.saved_to.is_none());

    let history = History::new(history_dir);
    history.add(&exchange).unwrap();
    let out = tmp.path().join("saved/report.pdf");
    let written = history.save_response(&exchange.entry.id, &out).unwrap();
    assert_eq!(written as usize, pdf.len());
    assert_eq!(std::fs::read(&out).unwrap(), pdf);
}

#[tokio::test]
async fn streamed_binary_response_reports_progress_and_persists_raw_bytes() {
    let bytes = b"\x00\x01\xfe\xffbinary".to_vec();
    let addr = serve_bytes("application/octet-stream", "", bytes.clone()).await;
    let tmp = tempfile::tempdir().unwrap();
    let history_dir = tmp.path().join("history");
    let text = format!("GET http://{addr}/file.bin\n");
    let cancel = CancellationToken::new();
    let prepared = ide_http::prepare_run(&RunInput::new(&text, 0, None, None, None), &HashMap::new(), &cancel).unwrap();
    let received = std::sync::Arc::new(std::sync::Mutex::new(0.0));
    let seen = received.clone();
    let (exchange, _) = ide_http::execute_prepared_stream(
        prepared,
        None,
        &HashMap::new(),
        None,
        Some(&history_dir),
        &cancel,
        move |event| {
            if let ide_http::HttpStreamEvent::Chunk { size, truncated, .. } = event {
                assert!(!truncated);
                *seen.lock().unwrap() = size;
            }
        },
    )
    .await
    .unwrap();

    assert_eq!(*received.lock().unwrap(), bytes.len() as f64);
    assert!(exchange.response.as_ref().unwrap().raw_body_saved);
    let raw = History::new(history_dir).raw_body_file(&exchange.entry.id).unwrap();
    assert_eq!(std::fs::read(raw).unwrap(), bytes);
}

#[tokio::test]
async fn stopping_a_streamed_redirect_keeps_the_text_but_no_partial_file() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = socket.read(&mut buf).await;
        let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nfirst";
        socket.write_all(head).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    });
    let tmp = tempfile::tempdir().unwrap();
    let http_file = tmp.path().join("live.http");
    let text = format!("GET http://{addr}/live\n\n>> out.txt\n");
    let cancel = CancellationToken::new();
    let input = RunInput::new(&text, 0, Some(&http_file), Some(tmp.path()), None);
    let prepared = ide_http::prepare_run(&input, &HashMap::new(), &cancel).unwrap();
    let stop = cancel.clone();
    let (exchange, _) = ide_http::execute_prepared_stream(
        prepared,
        Some(&http_file),
        &HashMap::new(),
        None,
        None,
        &cancel,
        move |event| {
            if matches!(event, ide_http::HttpStreamEvent::Chunk { .. }) {
                stop.cancel();
            }
        },
    )
    .await
    .unwrap();

    let response = exchange.response.unwrap();
    assert!(response.stopped);
    assert_eq!(response.body.as_deref(), Some("first"));
    assert!(response.saved_to.is_none());
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
}

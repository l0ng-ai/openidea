//! JSON request body validation and Content-Type inference (#11256).

use ide_core::CancellationToken;
use ide_http::RunInput;
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

async fn capture_one(listener: TcpListener) -> (String, Vec<u8>) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    let mut buffer = [0u8; 4096];
    let (head, body) = loop {
        let read = socket.read(&mut buffer).await.unwrap();
        assert!(read > 0, "request ended before its body");
        request.extend_from_slice(&buffer[..read]);
        let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
        let head = String::from_utf8_lossy(&request[..end]).into_owned();
        let length: usize = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
            })
            .unwrap_or(0);
        if request.len() >= end + 4 + length {
            break (head, request[end + 4..end + 4 + length].to_vec());
        }
    };
    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
    (head, body)
}

async fn expect_no_send(text: &str) -> ide_core::IdeError {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = received.clone();
    let server = tokio::spawn(async move {
        if let Ok(Ok((mut socket, _))) = tokio::time::timeout(Duration::from_millis(500), listener.accept()).await {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    let text = text.replace("{{addr}}", &addr.to_string());
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    let result = ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await;
    server.abort();
    assert!(!received.load(std::sync::atomic::Ordering::SeqCst), "invalid JSON request was sent over the wire");
    match result {
        Err(err) => err,
        Ok((exchange, _)) => panic!("expected invalid JSON error, got response {:?}", exchange.response),
    }
}

#[tokio::test]
async fn trailing_comma_in_json_body_is_rejected_before_sending() {
    let text = "@token = \"abc\"\n\
         POST http://{{addr}}/api/eafacility/getList\n\
         Accept: application/json\n\n\
         {\n  \"token\": {{token}},\n  \"content\": {\n    \"page\": \"1\",\n    \"page_size\": \"20\",\n  }\n}\n";
    let err = expect_no_send(text).await;
    assert!(err.message.to_ascii_lowercase().contains("json"), "{}", err.message);
    assert!(err.message.contains("line 9"), "expected file line 9 in error: {}", err.message);
    assert!(err.message.to_ascii_lowercase().contains("trailing comma"), "{}", err.message);
}

#[tokio::test]
async fn unquoted_string_variable_in_json_body_is_rejected_without_leaking_secret() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = received.clone();
    let server = tokio::spawn(async move {
        if let Ok(Ok((mut socket, _))) = tokio::time::timeout(Duration::from_millis(500), listener.accept()).await {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    std::fs::write(
        dir.path().join("http-client.private.env.json"),
        r#"{"prod": {"apiKey": "sk-live-secret-987654321"}}"#,
    )
    .unwrap();
    let text = format!(
        "POST http://{addr}/api/getList\n\
         Accept: application/json\n\n\
         {{\n  \"apiKey\": {{{{apiKey}}}}\n}}\n"
    );
    let err = ide_http::run(
        RunInput::new(&text, 0, Some(&file), Some(dir.path()), Some("prod")),
        &HashMap::new(),
        &CancellationToken::new(),
    )
    .await
    .unwrap_err();
    server.abort();
    assert!(!received.load(std::sync::atomic::Ordering::SeqCst), "invalid JSON request was sent over the wire");
    assert!(err.message.to_ascii_lowercase().contains("json"), "{}", err.message);
    assert!(err.message.contains("line 5") && err.message.contains("column 13"), "{}", err.message);
    assert!(err.message.contains("double-quoted"), "{}", err.message);
    assert!(
        !err.message.contains("sk-live-secret"),
        "preparation error must not leak substituted private env secrets: {}",
        err.message
    );
}

#[tokio::test]
async fn invalid_body_with_explicit_json_content_type_fails_with_line_and_column() {
    let text = "POST http://{{addr}}/items\nContent-Type: application/json\n\nnot json at all\n";
    let err = expect_no_send(text).await;
    assert!(err.message.contains("line 4") && err.message.contains("column 1"), "{}", err.message);
}

#[tokio::test]
async fn valid_json_body_without_content_type_infers_application_json() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(capture_one(listener));
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    let text = format!(
        "@token = \"abc123\"\n\
         @page = 2\n\
         POST http://{addr}/items\n\
         Accept: application/json\n\n\
         {{\n  \"token\": {{{{token}}}},\n  \"page\": {{{{page}}}}\n}}\n"
    );
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    let (exchange, _) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(input, &HashMap::new(), &CancellationToken::new()))
            .await
            .unwrap()
            .unwrap();
    let (head, body) = server.await.unwrap();
    assert!(
        head.lines().any(|line| line.eq_ignore_ascii_case("content-type: application/json")),
        "missing inferred Content-Type header:\n{head}"
    );
    assert!(
        exchange.request.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v == "application/json"),
        "{:?}",
        exchange.request.headers
    );
    assert_eq!(String::from_utf8(body).unwrap(), "{\n  \"token\": \"abc123\",\n  \"page\": 2\n}");
}

#[test]
fn explicit_json_content_type_validates_included_file_and_headerless_file_upload_stays_verbatim() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    std::fs::write(dir.path().join("bad.json"), "{\n  \"a\": 1,\n}\n").unwrap();
    std::fs::write(dir.path().join("ok.json"), "{\"a\": 1}\n").unwrap();

    // Explicit JSON Content-Type validates included JSON files too.
    let bad = "POST http://example.test/\nContent-Type: application/json\n\n< ./bad.json\n";
    let err =
        ide_http::prepare(&RunInput::new(bad, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap_err();
    assert!(err.message.contains("./bad.json") && err.message.contains("line 2"), "{}", err.message);

    // Headerless `< ./ok.json` file upload (e.g., `curl -T`) sends verbatim without adding Content-Type.
    let upload = "PUT http://example.test/ok.json\n\n< ./ok.json\n";
    let req =
        ide_http::prepare(&RunInput::new(upload, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap();
    assert!(!req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")), "{:?}", req.headers);

    // Copy as cURL inherits the inferred Content-Type for inline JSON bodies.
    let inline = "POST http://example.test/items\n\n{\"ok\": true}\n";
    let cmd = ide_http::curl(&RunInput::new(inline, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap();
    assert!(cmd.contains("-H 'Content-Type: application/json'"), "{cmd}");
}

#[test]
fn non_json_bodies_stay_untouched_and_do_not_infer_content_type() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    let cases = [
        ("plain text", "POST http://example.test/\n\nhello world\n"),
        ("form", "POST http://example.test/\n\na=1&b=2\n"),
        ("xml", "POST http://example.test/\n\n<root><a/></root>\n"),
        ("anonymous graphql", "POST http://example.test/graphql\n\n{\n  user(id: 12) { name }\n}\n"),
        ("graphql field alias", "POST http://example.test/graphql\n\n{ hero: character(id: 1) { name } }\n"),
        ("graphql nested alias", "POST http://example.test/graphql\n\n{ me: viewer { login } }\n"),
        ("graphql scalar alias", "POST http://example.test/graphql\n\n{ me: __typename }\n"),
        ("graphql method", "GRAPHQL http://example.test/graphql\n\n{ a: 1 }\n"),
        ("toml array of tables", "POST http://example.test/toml\n\n[[products]]\nname = \"Hammer\"\n"),
        ("numbered log line", "POST http://example.test/log\n\n[0] INFO started\n"),
        ("markdown footnote", "POST http://example.test/md\n\n[1]: https://example.com\n"),
        ("markdown checklist", "POST http://example.test/md\n\n[ ] buy milk\n"),
        ("prose starting with braces", "POST http://example.test/txt\n\n{} is empty\n"),
        ("bracketed text", "POST http://example.test/log\n\n[INFO] service started\n"),
        ("ini text", "POST http://example.test/cfg\n\n[section]\nkey=value\n"),
        ("bare number", "POST http://example.test/n\n\n42\n"),
        ("bare boolean", "POST http://example.test/b\n\ntrue\n"),
        ("non-ascii content-type", "POST http://example.test/\nContent-Type: application/中文\n\nhello\n"),
        ("explicit text/plain", "POST http://example.test/\nContent-Type: text/plain\n\n{\"a\": 1,}\n"),
        (
            "explicit ndjson",
            "POST http://example.test/_bulk\nContent-Type: application/x-ndjson\n\n{\"a\":1}\n{\"b\":2}\n",
        ),
        (
            "explicit stream+json",
            "POST http://example.test/events\nContent-Type: application/stream+json\n\n{\"id\":1}\n{\"id\":2}\n",
        ),
        (
            "explicit graphql",
            "POST http://example.test/graphql\nContent-Type: application/graphql\n\n{ user { id } }\n",
        ),
        ("empty json body", "POST http://example.test/trigger\nContent-Type: application/json\n"),
    ];
    for (label, text) in cases {
        let input = RunInput::new(text, 0, Some(&file), Some(dir.path()), None);
        let req = ide_http::prepare(&input, &HashMap::new()).unwrap_or_else(|e| panic!("{label}: {}", e.message));
        if !text.contains("Content-Type:") {
            assert!(
                !req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")),
                "{label} unexpectedly inferred Content-Type: {:?}",
                req.headers
            );
        }
    }
}

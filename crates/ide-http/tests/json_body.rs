//! Content-Type inference for JSON request bodies (#11256).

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

async fn send_and_capture(text: &str) -> (String, String, ide_http::HttpExchange) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(capture_one(listener));
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    let text = text.replace("{{addr}}", &addr.to_string());
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    let (exchange, _) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(input, &HashMap::new(), &CancellationToken::new()))
            .await
            .unwrap()
            .unwrap();
    let (head, body) = server.await.unwrap();
    (head, String::from_utf8(body).unwrap(), exchange)
}

#[tokio::test]
async fn valid_headerless_json_object_and_array_infer_application_json() {
    let object_req = "@token = \"abc123\"\n\
         @page = 2\n\
         POST http://{{addr}}/items\n\
         Accept: application/json\n\n\
         {\n  \"token\": {{token}},\n  \"page\": {{page}}\n}\n";
    let (head, body, exchange) = send_and_capture(object_req).await;
    assert!(
        head.lines().any(|line| line.eq_ignore_ascii_case("content-type: application/json")),
        "missing inferred Content-Type header:\n{head}"
    );
    assert!(
        exchange.request.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v == "application/json"),
        "{:?}",
        exchange.request.headers
    );
    assert_eq!(body, "{\n  \"token\": \"abc123\",\n  \"page\": 2\n}");

    let array_req = "POST http://{{addr}}/batch\n\n[1, {\"ok\": true}]\n";
    let (head, body, _) = send_and_capture(array_req).await;
    assert!(
        head.lines().any(|line| line.eq_ignore_ascii_case("content-type: application/json")),
        "missing inferred Content-Type header for JSON array:\n{head}"
    );
    assert_eq!(body, "[1, {\"ok\": true}]");

    // Copy as cURL inherits the inferred Content-Type for inline JSON bodies.
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    let inline = "POST http://example.test/items\n\n{\"ok\": true}\n";
    let cmd = ide_http::curl(&RunInput::new(inline, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap();
    assert!(cmd.contains("-H 'Content-Type: application/json'"), "{cmd}");
}

#[tokio::test]
async fn invalid_json_bodies_are_still_sent_unchanged_without_inferring_content_type() {
    // Headerless invalid JSON (trailing comma, unquoted string variable) goes out verbatim without Content-Type.
    let trailing_comma = "POST http://{{addr}}/items\n\
         Accept: application/json\n\n\
         {\n  \"page\": \"1\",\n}\n";
    let (head, body, _) = send_and_capture(trailing_comma).await;
    assert!(
        !head.lines().any(|line| line.to_ascii_lowercase().starts_with("content-type:")),
        "invalid JSON must not infer Content-Type:\n{head}"
    );
    assert_eq!(body, "{\n  \"page\": \"1\",\n}");

    let unquoted = "@token = abc123\n\
         POST http://{{addr}}/items\n\n\
         {\"token\": {{token}}}\n";
    let (head, body, _) = send_and_capture(unquoted).await;
    assert!(
        !head.lines().any(|line| line.to_ascii_lowercase().starts_with("content-type:")),
        "unquoted invalid JSON must not infer Content-Type:\n{head}"
    );
    assert_eq!(body, "{\"token\": abc123}");

    // Explicit Content-Type: application/json with a malformed body still sends unchanged.
    let explicit_invalid = "POST http://{{addr}}/items\n\
         Content-Type: application/json\n\n\
         {\"a\": 1,}\n";
    let (head, body, _) = send_and_capture(explicit_invalid).await;
    assert!(
        head.lines().any(|line| line.eq_ignore_ascii_case("content-type: application/json")),
        "explicit Content-Type header must stay intact:\n{head}"
    );
    assert_eq!(body, "{\"a\": 1,}");
}

#[test]
fn explicit_content_type_file_uploads_and_non_json_bodies_do_not_infer_content_type() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("api.http");
    std::fs::write(dir.path().join("ok.json"), "{\"a\": 1}\n").unwrap();

    // Headerless `< ./ok.json` file upload (e.g., `curl -T`) sends verbatim without adding Content-Type.
    let upload = "PUT http://example.test/ok.json\n\n< ./ok.json\n";
    let req =
        ide_http::prepare(&RunInput::new(upload, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap();
    assert!(!req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")), "{:?}", req.headers);

    // Explicit Content-Type headers keep their exact value and never duplicate Content-Type.
    let explicit = "POST http://example.test/\nContent-Type: text/plain\n\n{\"a\": 1}\n";
    let req =
        ide_http::prepare(&RunInput::new(explicit, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap();
    let ct_headers: Vec<_> = req.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("content-type")).collect();
    assert_eq!(ct_headers, vec![&("Content-Type".to_owned(), "text/plain".to_owned())]);

    // Bare primitives and non-JSON headerless bodies do not infer Content-Type.
    let headerless_non_json = [
        ("plain text", "POST http://example.test/\n\nhello world\n"),
        ("form", "POST http://example.test/\n\na=1&b=2\n"),
        ("xml", "POST http://example.test/\n\n<root><a/></root>\n"),
        ("anonymous graphql", "POST http://example.test/graphql\n\n{\n  user(id: 12) { name }\n}\n"),
        ("graphql method", "GRAPHQL http://example.test/graphql\n\n{\"query\": \"{ id }\"}\n"),
        ("bare number", "POST http://example.test/n\n\n42\n"),
        ("bare boolean", "POST http://example.test/b\n\ntrue\n"),
        ("bare string", "POST http://example.test/s\n\n\"hello\"\n"),
    ];
    for (label, text) in headerless_non_json {
        let input = RunInput::new(text, 0, Some(&file), Some(dir.path()), None);
        let req = ide_http::prepare(&input, &HashMap::new()).unwrap_or_else(|e| panic!("{label}: {}", e.message));
        assert!(
            !req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")),
            "{label} unexpectedly inferred Content-Type: {:?}",
            req.headers
        );
    }
}

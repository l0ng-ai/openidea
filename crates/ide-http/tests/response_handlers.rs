//! Response handlers set `client.global` for the next request in the same session.

use ide_core::CancellationToken;
use ide_http::RunInput;
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[tokio::test]
async fn auth_token_from_handler_is_used_by_the_next_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = s.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            seen.push(req.clone());
            let (status_line, body) = if req.starts_with("POST /token") {
                ("HTTP/1.1 201 Created", r#"{"access_token":"tok-xyz"}"#)
            } else {
                ("HTTP/1.1 200 OK", r#"{"ok":true}"#)
            };
            let resp = format!(
                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            s.write_all(resp.as_bytes()).await.unwrap();
        }
        seen
    });

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("auth.http");
    let text = format!(
        r#"### Auth
POST http://{addr}/token
Content-Type: application/json

{{}}

> {{%
client.test("Request executed successfully", function() {{
    client.assert(response.status === 201, "Response status is not 201");
}});
client.global.set("access_token", response.body.access_token);
%}}

### send request
GET http://{addr}/v1/features
Authorization: Bearer {{{{access_token}}}}
"#
    );
    std::fs::write(&file, &text).unwrap();

    let mut globals = HashMap::new();
    let cancel = CancellationToken::new();
    let auth = RunInput { text: &text, index: 0, file: Some(&file), root: Some(dir.path()), env: None };
    let first = tokio::time::timeout(Duration::from_secs(5), ide_http::run(auth, &mut globals, &cancel))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(globals.get("access_token").map(String::as_str), Some("tok-xyz"));
    assert!(first.script.as_ref().is_some_and(|s| s.tests.iter().all(|t| t.passed)));

    let next = RunInput { text: &text, index: 1, file: Some(&file), root: Some(dir.path()), env: None };
    let second = tokio::time::timeout(Duration::from_secs(5), ide_http::run(next, &mut globals, &cancel))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(second.response.as_ref().map(|r| r.status), Some(200));

    let seen = server.await.unwrap();
    assert!(seen[0].starts_with("POST /token"), "{}", seen[0]);
    assert!(seen[1].to_ascii_lowercase().contains("authorization: bearer tok-xyz"), "{}", seen[1]);
}

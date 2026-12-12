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
    let (first, delta) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(auth, &globals, &cancel)).await.unwrap().unwrap();
    delta.apply(&mut globals);
    assert_eq!(globals.get("access_token").map(String::as_str), Some("tok-xyz"));
    assert!(first.script.as_ref().is_some_and(|s| s.tests.iter().all(|t| t.passed)));

    let next = RunInput { text: &text, index: 1, file: Some(&file), root: Some(dir.path()), env: None };
    let (second, _) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(next, &globals, &cancel)).await.unwrap().unwrap();
    assert_eq!(second.response.as_ref().map(|r| r.status), Some(200));

    let seen = server.await.unwrap();
    assert!(seen[0].starts_with("POST /token"), "{}", seen[0]);
    assert!(seen[1].to_ascii_lowercase().contains("authorization: bearer tok-xyz"), "{}", seen[1]);
}

#[test]
fn handler_files_must_stay_in_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("ok.js"), "client.log('x');").unwrap();
    let outside = tmp.path().join("evil.js");
    std::fs::write(&outside, "client.log('x');").unwrap();
    let file = root.join("a.http");
    let prepare = |handler: &str| {
        let text = format!("GET http://localhost/\n\n> {handler}\n");
        let input = RunInput { text: &text, index: 0, file: Some(&file), root: Some(&root), env: None };
        ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).map(|_| ())
    };
    assert!(prepare("ok.js").is_ok());
    let e = prepare("../evil.js").unwrap_err();
    assert!(e.message.contains("handler file") && e.message.contains("outside the project"), "{}", e.message);
    assert!(prepare(outside.to_str().unwrap()).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link.js")).unwrap();
        assert!(prepare("link.js").is_err());
    }
}

#[tokio::test]
async fn unsaved_buffer_resolves_handler_files_from_the_project_root() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let _ = s.read(&mut buf).await.unwrap();
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").await.unwrap();
    });
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("ok.js"), "client.global.set('from', 'root');").unwrap();
    let text = format!("GET http://{addr}/\n\n> ok.js\n");
    let input = RunInput { text: &text, index: 0, file: None, root: Some(&root), env: None };
    let cancel = CancellationToken::new();
    let (exchange, delta) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(input, &HashMap::new(), &cancel))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(exchange.script.and_then(|s| s.error), None);
    assert_eq!(delta.set.get("from").map(String::as_str), Some("root"));

    let outside = tmp.path().join("evil.js");
    std::fs::write(&outside, "client.log('x');").unwrap();
    let prepare = |handler: &str, root: Option<&std::path::Path>| {
        let text = format!("GET http://localhost/\n\n> {handler}\n");
        let input = RunInput { text: &text, index: 0, file: None, root, env: None };
        ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).map(|_| ())
    };
    assert!(prepare("../evil.js", Some(&root)).is_err());
    assert!(prepare(outside.to_str().unwrap(), Some(&root)).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link.js")).unwrap();
        assert!(prepare("link.js", Some(&root)).is_err());
    }
    // With neither a file nor a project there is no boundary to check against.
    assert!(prepare(root.join("ok.js").to_str().unwrap(), None).is_err());
}

#[tokio::test]
async fn overlapping_requests_keep_each_others_globals() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    // Answers only after both requests arrived, so their handlers start from the same snapshot.
    tokio::spawn(async move {
        let mut open = Vec::new();
        for _ in 0..2 {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let _ = s.read(&mut buf).await.unwrap();
            open.push(s);
        }
        for mut s in open {
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let text = format!(
        "GET http://{addr}/a\n\n> {{%\nclient.global.set(\"a\", \"1\");\n%}}\n\n###\nGET http://{addr}/b\n\n> {{%\nclient.global.set(\"b\", \"2\");\n%}}\n"
    );
    let live = std::sync::Mutex::new(HashMap::<String, String>::new());
    let cancel = CancellationToken::new();
    let one = |index| {
        let (text, live, cancel, root) = (&text, &live, &cancel, dir.path());
        async move {
            let snapshot = live.lock().unwrap().clone();
            let input = RunInput { text, index, file: None, root: Some(root), env: None };
            let (_, delta) = ide_http::run(input, &snapshot, cancel).await.unwrap();
            delta.apply(&mut live.lock().unwrap());
        }
    };
    tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(one(0), one(1)) }).await.unwrap();
    let live = live.lock().unwrap();
    assert_eq!(live.get("a").map(String::as_str), Some("1"));
    assert_eq!(live.get("b").map(String::as_str), Some("2"));
}

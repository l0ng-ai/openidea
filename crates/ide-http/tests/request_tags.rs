//! `# @no-redirect`, `# @timeout` and `# @connection-timeout` before a request.

use ide_core::{CancellationToken, IdeResult};
use ide_http::{HttpExchange, RequestTags, RunInput};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn tags(text: &str) -> IdeResult<RequestTags> {
    let input = RunInput::new(text, 0, None, None, None);
    ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).map(|run| run.tags)
}

async fn run(text: &str) -> HttpExchange {
    let input = RunInput::new(text, 0, None, None, None);
    ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await.unwrap().0
}

/// Serves every connection the same way: `parts`, each sent after its delay. The address.
async fn serve(parts: Vec<(Duration, &'static str)>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(socket.read_u8().await.unwrap());
            }
            for (delay, part) in &parts {
                tokio::time::sleep(*delay).await;
                if socket.write_all(part.as_bytes()).await.is_err() {
                    break;
                }
            }
        }
    });
    at
}

#[test]
fn reads_the_tags_above_the_request_line() {
    let both = "# @timeout 600\n// @connection-timeout 2 m\n# @no-redirect see #12\nGET http://a.test/\n";
    let expected = RequestTags {
        no_redirect: true,
        timeout: Some(Duration::from_secs(600)),
        connection_timeout: Some(Duration::from_secs(120)),
    };
    assert_eq!(tags(both).unwrap(), expected);
    for (value, millis) in [
        ("100 ms", 100),
        ("100ms", 100),
        ("5 s", 5000),
        ("5s", 5000),
        ("1m", 60_000),
        ("2 # slow", 2000),
        ("2 s // slow", 2000),
    ] {
        let read = tags(&format!("# @timeout {value}\nGET http://a.test/\n")).unwrap();
        assert_eq!(read.timeout, Some(Duration::from_millis(millis)), "{value}");
    }
    // No limit.
    assert_eq!(tags("# @timeout 0\nGET http://a.test/\n").unwrap().timeout, Some(Duration::MAX));
}

#[test]
fn other_comments_are_not_tags() {
    for text in [
        "# @timeouts 5\n# @no-redirects\n# see @no-redirect\n# @timeout\n# @timeout is set by the gateway\nGET http://a.test/\n",
        "GET http://a.test/\n# @timeout 5\n# @connection-timeout 5\n# @no-redirect\nAccept: */*\n",
    ] {
        assert_eq!(tags(text).unwrap(), RequestTags::default(), "{text}");
    }
    // The tags of one request do not reach the next one.
    let text = "# @timeout 5\n# @no-redirect\nGET http://a.test/\n\n###\nGET http://b.test/\n";
    let input = RunInput::new(text, 1, None, None, None);
    let next = ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).unwrap();
    assert_eq!(next.tags, RequestTags::default());
}

#[test]
fn a_timeout_that_is_not_a_duration_fails() {
    for value in ["5 minutes", "1.5", "-1", "{{limit}}", "5 s later", "99999999999999999999"] {
        for tag in ["@timeout", "@connection-timeout"] {
            let error = tags(&format!("# {tag} {value}\nGET http://a.test/\n")).unwrap_err();
            assert_eq!(
                error.message,
                format!("`{tag} {value}`: expected a number of seconds, or a number with ms, s or m")
            );
        }
    }
    // cURL gets no tags, so the copy does not need them.
    let input = RunInput::new("# @timeout 5 minutes\nGET http://a.test/\n", 0, None, None, None);
    assert_eq!(ide_http::curl(&input, &HashMap::new()).unwrap(), "curl -X GET 'http://a.test/'");
}

#[tokio::test]
async fn no_redirect_returns_the_redirect() {
    let target = serve(vec![(Duration::ZERO, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")]).await;
    let redirect = format!("HTTP/1.1 302 Found\r\nLocation: http://{target}/\r\nContent-Length: 5\r\n\r\nmoved");
    let at = serve(vec![(Duration::ZERO, redirect.leak())]).await;
    let response = run(&format!("GET http://{at}/\n")).await.response.unwrap();
    assert_eq!((response.status, response.redirects.len()), (200, 1));
    let response = run(&format!("# @no-redirect\nGET http://{at}/\n")).await.response.unwrap();
    assert_eq!((response.status, response.redirects.len()), (302, 0));
    assert_eq!(response.body.as_deref(), Some("moved"));
    assert!(response.headers.contains(&("location".into(), format!("http://{target}/"))));
}

#[tokio::test]
async fn timeout_limits_each_wait_for_data() {
    const HEAD: &str = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n";
    let no_data = Some("no data from the server for 300ms (@timeout)");
    let long = Duration::from_secs(30);
    // Nothing arrives, or the body stops halfway.
    for parts in [vec![(long, HEAD)], vec![(Duration::ZERO, HEAD), (Duration::ZERO, "abc"), (long, "def")]] {
        let at = serve(parts).await;
        let exchange = run(&format!("# @timeout 300 ms\nGET http://{at}/\n")).await;
        assert_eq!(exchange.entry.error.as_deref(), no_data);
        assert!(exchange.response.is_none());
    }
    // Slower than the timeout altogether, but never silent for that long.
    let pause = Duration::from_millis(500);
    let at = serve(vec![(pause, HEAD), (pause, "ab"), (pause, "cd"), (pause, "ef")]).await;
    let exchange = run(&format!("# @timeout 1500 ms\nGET http://{at}/\n")).await;
    assert_eq!(exchange.entry.error, None);
    assert_eq!(exchange.response.unwrap().body.as_deref(), Some("abcdef"));
}

#[tokio::test]
async fn connection_timeout_limits_connecting_only() {
    // Accepts the TCP connection and never answers the TLS handshake.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let started = Instant::now();
    let exchange = run(&format!("# @connection-timeout 200 ms\nGET https://{at}/\n")).await;
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    let error = exchange.entry.error.unwrap();
    assert!(error.contains("timed out"), "{error}");
    // A connected server may take longer than that to answer.
    let answer = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
    let at = serve(vec![(Duration::from_millis(1500), answer)]).await;
    let exchange = run(&format!("# @connection-timeout 1000 ms\nGET http://{at}/\n")).await;
    assert_eq!(exchange.entry.error, None);
}

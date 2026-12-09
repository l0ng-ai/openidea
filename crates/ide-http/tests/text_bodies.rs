//! Text bodies: a form as the server receives it, a response as the HTTP Client shows it.

use ide_core::CancellationToken;
use ide_http::{HttpExchange, RunInput};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn content_length(head: &str) -> Option<usize> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
    })
}

/// Answers one request with `content_type` and `body`; returns the body of the request.
async fn serve(listener: TcpListener, content_type: &'static str, body: &'static [u8]) -> Vec<u8> {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    let mut buffer = [0u8; 4096];
    let received = loop {
        let read = socket.read(&mut buffer).await.unwrap();
        assert!(read > 0, "request ended before its body");
        request.extend_from_slice(&buffer[..read]);
        let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
        let length = content_length(&String::from_utf8_lossy(&request[..end])).unwrap_or(0);
        if request.len() >= end + 4 + length {
            break request[end + 4..].to_vec();
        }
    };
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    socket.write_all(&[head.as_bytes(), body].concat()).await.unwrap();
    received
}

/// Runs the only request of `text` (`{{url}}` is the server), answered with `content_type` and
/// `body`; returns the exchange and what the server received.
async fn run(text: &str, content_type: &'static str, body: &'static [u8]) -> (HttpExchange, Vec<u8>) {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let text = format!("@url = http://{}\n{text}", listener.local_addr().unwrap());
    let server = tokio::spawn(serve(listener, content_type, body));
    let file = dir.path().join("requests.http");
    let input = RunInput { text: &text, index: 0, file: Some(&file), root: Some(dir.path()), env: None };
    let cancel = CancellationToken::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        let exchange = ide_http::run(input, &mut Default::default(), &cancel).await.unwrap();
        (exchange, server.await.unwrap())
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_response_is_shown_in_the_charset_it_declares() {
    let cases: [(&'static str, &'static [u8], Option<&str>); 9] = [
        ("text/plain; charset=ISO-8859-1", b"caf\xe9", Some("caf\u{e9}")),
        ("text/html; charset=GBK", b"\xd6\xd0\xce\xc4", Some("\u{4e2d}\u{6587}")),
        ("application/json; charset=windows-1252", b"{\"price\":\"\x80 5\"}", Some("{\"price\":\"\u{20ac} 5\"}")),
        // A type the client doesn't know is text when it is text in the charset it names.
        ("application/x-latin; charset=\"latin1\"", b"caf\xe9", Some("caf\u{e9}")),
        ("application/x-protobuf;charset=UTF-8", b"\x0a\x02\xff\xfe", None),
        ("text/html", b"<meta charset=\"gbk\"><p>\xd6\xd0", Some("<meta charset=\"gbk\"><p>\u{4e2d}")),
        (
            "application/xml",
            b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><a>caf\xe9</a>",
            Some("<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><a>caf\u{e9}</a>"),
        ),
        // Unchanged: UTF-8 when nothing else is declared.
        ("application/json", b"{\"a\":\"caf\xc3\xa9\"}", Some("{\"a\":\"caf\u{e9}\"}")),
        ("text/plain; charset=UTF-8", b"caf\xc3\xa9", Some("caf\u{e9}")),
    ];
    let mut wrong = Vec::new();
    for (content_type, bytes, shown) in cases {
        let (exchange, _) = run("GET {{url}}/\n", content_type, bytes).await;
        let response = exchange.response.unwrap();
        assert_eq!(response.size, bytes.len() as f64, "{content_type}");
        if response.body.as_deref() != shown {
            wrong.push(format!("{content_type}: {:?}, expected {shown:?}", response.body));
        }
    }
    assert!(wrong.is_empty(), "{} of {} wrong\n{}", wrong.len(), cases.len(), wrong.join("\n"));
}

#[tokio::test]
async fn a_form_on_separate_lines_is_sent_as_one_list_of_parameters() {
    // The same form as `key1=value1&key2=value2&key3=value3`, laid out as IntelliJ IDEA's
    // "Put form-urlencoded parameters on separate lines" does.
    let text = "POST {{url}}/post\nContent-Type: application/x-www-form-urlencoded\n\n\
        key1 = value1 &\nkey2 = value2 &\nkey3 = value3\n";
    let (exchange, received) = run(text, "text/plain", b"ok").await;
    assert_eq!(String::from_utf8(received).unwrap(), "key1=value1&key2=value2&key3=value3");
    assert_eq!(exchange.request.body, Some("key1=value1&key2=value2&key3=value3".into()));
}

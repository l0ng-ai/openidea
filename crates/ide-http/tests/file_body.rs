//! Files included in a request body (`< ./file`), as a server receives them.

use ide_core::CancellationToken;
use ide_http::{History, HttpExchange, RunInput};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// A PNG signature, every byte value, and the line endings a text include could lose.
fn png() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend(0..=255u8);
    bytes.extend(b"\xff\x00\r\n\n");
    bytes
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Answers one connection per response with the next of `responses`, returning each request's
/// head and body.
async fn serve(listener: TcpListener, responses: Vec<&'static str>) -> Vec<(String, Vec<u8>)> {
    let mut seen = Vec::new();
    for response in responses {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut buffer = [0u8; 4096];
        let (head, body) = loop {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0, "request ended before its body");
            request.extend_from_slice(&buffer[..read]);
            let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
            let head = String::from_utf8_lossy(&request[..end]).into_owned();
            let length = content_length(&head).expect("a Content-Length");
            if request.len() >= end + 4 + length {
                break (head, request[end + 4..].to_vec());
            }
        };
        seen.push((head, body));
        socket.write_all(response.as_bytes()).await.unwrap();
    }
    seen
}

fn content_length(head: &str) -> Option<usize> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
    })
}

const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";

/// Runs the only request of `text` (`{{url}}` is the server) from a file in `dir`.
async fn run(dir: &Path, text: &str, responses: Vec<&'static str>) -> (HttpExchange, Vec<(String, Vec<u8>)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let text = format!("@url = http://{}\n{text}", listener.local_addr().unwrap());
    let server = tokio::spawn(serve(listener, responses));
    let file = dir.join("requests.http");
    let input = RunInput::new(&text, 0, Some(&file), Some(dir), None);
    let cancel = CancellationToken::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        let exchange = ide_http::run(input, &Default::default(), &cancel).await.unwrap().0;
        (exchange, server.await.unwrap())
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_file_body_is_sent_byte_for_byte() {
    let dir = tempfile::tempdir().unwrap();
    for bytes in [png(), b"{\"id\": \"{{id}}\"}\r\n\n".to_vec(), b"caf\xe9\n".to_vec()] {
        std::fs::write(dir.path().join("a.bin"), &bytes).unwrap();
        let (_, seen) =
            run(dir.path(), "POST {{url}}/\nContent-Type: application/octet-stream\n\n< ./a.bin\n", vec![OK]).await;
        assert_eq!(content_length(&seen[0].0), Some(bytes.len()));
        assert_eq!(seen[0].1, bytes);
    }
}

#[tokio::test]
async fn a_template_file_is_sent_with_its_variables_substituted() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.json"), "{\"id\": \"{{id}}\",\r\n \"name\": \"{{ name }} é {x}\"}\n").unwrap();
    std::fs::create_dir(dir.path().join("7")).unwrap();
    std::fs::copy(dir.path().join("a.json"), dir.path().join("7/a.json")).unwrap();
    let sent = "{\"id\": \"7\",\r\n \"name\": \"n7 é {x}\"}\n";
    for (body, expected) in [
        ("<@ ./a.json", sent.to_owned()),
        ("  <@ ./{{id}}/a.json", sent.to_owned()),
        ("[\n<@ ./a.json\n]", format!("[\n{sent}\n]")),
        ("<@./a.json", "<@./a.json".to_owned()),
    ] {
        let (_, seen) =
            run(dir.path(), &format!("@id = 7\n@name = n{{{{id}}}}\nPOST {{{{url}}}}/\n\n{body}\n"), vec![OK]).await;
        assert_eq!(String::from_utf8_lossy(&seen[0].1), expected, "{body}");
    }
}

#[tokio::test]
async fn a_multipart_part_can_be_a_template_file() {
    let (dir, _) = multipart_dir();
    std::fs::write(dir.path().join("a.log"), "hi {{name}}\n").unwrap();
    let text = format!("@name = Ada\n{}", MULTIPART.replace("< ./a.log", "<@ ./a.log"));
    let (_, seen) = run(dir.path(), &text, vec![OK]).await;
    assert!(contains(&seen[0].1, b"filename=\"a.log\"\r\n\r\nhi Ada\n\r\n--xyz"));
    assert!(contains(&seen[0].1, &png()));
}

#[test]
fn a_template_file_reports_unknown_variables_and_binary_content() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.json"), "{\"id\": \"{{nope}}\"}").unwrap();
    std::fs::write(dir.path().join("a.png"), png()).unwrap();
    std::fs::write(dir.path().join("nul.txt"), "a\0b").unwrap();
    let prepare = |body: &str| {
        let text = format!("POST http://h/\n\n{body}\n");
        ide_http::prepare(&RunInput::new(&text, 0, None, Some(dir.path()), None), &Default::default())
            .map_err(|e| e.message)
    };
    let unresolved = prepare("<@ ./a.json").unwrap_err();
    assert!(unresolved.contains("unresolved variable(s): nope"), "{unresolved}");
    assert!(prepare("< ./a.json").is_ok());
    for file in ["a.png", "nul.txt"] {
        let binary = prepare(&format!("<@ ./{file}")).unwrap_err();
        assert!(binary.contains("is not UTF-8 text"), "{binary}");
        assert!(prepare(&format!("< ./{file}")).is_ok());
    }
    assert!(prepare("<@ ./missing.json").is_err());
}

#[test]
fn scripts_curl_and_the_project_check_see_a_template_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.json"), "{{id}}").unwrap();
    let text = "@id = 7\n< {% request.variables.set(\"raw\", request.body.getRaw());\n\
        request.variables.set(\"sent\", request.body.tryGetSubstituted()); %}\n\
        POST http://h/\nX-Raw: {{raw}}\nX-Sent: {{sent}}\n\n<@ ./a.json\n";
    let input = RunInput::new(text, 0, None, Some(dir.path()), None);
    let request = ide_http::prepare(&input, &Default::default()).unwrap();
    assert_eq!(request.headers[0].1, "<@ ./a.json");
    assert_eq!(request.headers[1].1, "7");
    assert!(to_curl(dir.path(), "@id = 7\nPOST http://h/\n\n<@ ./a.json\n").ends_with("--data-raw '7'"));
    assert_eq!(ide_http::body_files(text, 0), ["./a.json"]);
}

const MULTIPART: &str = "POST {{url}}/\nContent-Type: multipart/form-data; boundary=xyz\n\n\
    --xyz\nContent-Disposition: form-data; name=\"note\"\n\nhi {{name}}\n\
    --xyz\nContent-Disposition: form-data; name=\"log\"; filename=\"a.log\"\n\n< ./a.log\n\
    --xyz\nContent-Disposition: form-data; name=\"pic\"; filename=\"a.png\"\nContent-Type: image/png\n\n< ./a.png\n\
    --xyz--\n";

fn multipart_dir() -> (tempfile::TempDir, Vec<u8>) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.log"), "one\ntwo\n").unwrap();
    std::fs::write(dir.path().join("a.png"), png()).unwrap();
    let mut expected = b"--xyz\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\nhi Ada\r\n\
        --xyz\r\nContent-Disposition: form-data; name=\"log\"; filename=\"a.log\"\r\n\r\none\ntwo\n\r\n\
        --xyz\r\nContent-Disposition: form-data; name=\"pic\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n"
        .to_vec();
    expected.extend(png());
    expected.extend(b"\r\n--xyz--");
    (dir, expected)
}

#[tokio::test]
async fn multipart_parts_mix_text_and_files() {
    let (dir, expected) = multipart_dir();
    let (_, seen) = run(dir.path(), &format!("@name = Ada\n{MULTIPART}"), vec![OK]).await;
    assert_eq!(content_length(&seen[0].0), Some(expected.len()));
    assert_eq!(seen[0].1, expected);
}

#[tokio::test]
async fn a_redirect_resends_the_same_bytes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.png"), png()).unwrap();
    let redirect = "HTTP/1.1 307 Temporary Redirect\r\nLocation: /b\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let (_, seen) = run(dir.path(), "PUT {{url}}/a\n\n< ./a.png\n", vec![redirect, OK]).await;
    assert_eq!(seen[0].1, png());
    assert_eq!(seen[1].1, png());
}

#[tokio::test]
async fn the_shown_and_saved_request_names_a_binary_file_instead_of_its_bytes() {
    let (dir, _) = multipart_dir();
    let (exchange, _) = run(dir.path(), &format!("@name = Ada\n{MULTIPART}"), vec![OK]).await;
    let shown = serde_json::to_value(&exchange).unwrap()["request"]["body"].as_str().unwrap().to_owned();
    assert!(shown.contains("hi Ada\r\n") && shown.contains("\r\n\r\none\ntwo\n\r\n"), "{shown}");
    assert!(shown.ends_with("Content-Type: image/png\r\n\r\n< ./a.png\r\n--xyz--"), "{shown}");

    let history = History::new(dir.path().join("history"));
    history.add(&exchange).unwrap();
    let saved = std::fs::read(dir.path().join("history").join(format!("{}.json", exchange.entry.id))).unwrap();
    assert!(!contains(&saved, b"PNG") && !contains(&saved, "\u{fffd}".as_bytes()));
    let loaded = history.get(&exchange.entry.id).unwrap();
    assert_eq!(serde_json::to_value(&loaded).unwrap()["request"]["body"], shown.as_str());
}

/// A history entry written before the body had parts.
#[test]
fn a_saved_text_body_still_loads() {
    let dir = tempfile::tempdir().unwrap();
    let json = r#"{"entry":{"id":"e1","timeMs":1.0,"name":null,"method":"POST","url":"http://x","status":200,"totalMs":3.0,"file":null,"error":null},"request":{"name":null,"method":"POST","url":"http://x","headers":[],"body":"{\"a\": 1}"},"response":null}"#;
    std::fs::write(dir.path().join("e1.json"), json).unwrap();
    let exchange = History::new(dir.path().to_path_buf()).get("e1").unwrap();
    // Saved again, it gains the gRPC status an HTTP request does not have.
    let saved = json.replace(r#""totalMs":3.0,"#, r#""totalMs":3.0,"grpcStatus":null,"#);
    assert_eq!(serde_json::to_string(&exchange).unwrap(), saved);
}

fn to_curl(dir: &Path, text: &str) -> String {
    let file = dir.join("requests.http");
    ide_http::curl(&RunInput::new(text, 0, Some(&file), Some(dir), None), &Default::default()).unwrap()
}

#[test]
fn curl_reads_a_binary_file_by_its_path() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a b.png"), png()).unwrap();
    std::fs::write(dir.path().join("a.json"), "{}\n").unwrap();
    assert_eq!(
        to_curl(dir.path(), "POST http://h/\nContent-Type: image/png\n\n< ./a b.png\n"),
        "curl -X POST 'http://h/' \\\n  -H 'Content-Type: image/png' \\\n  --data-binary '@./a b.png'"
    );
    // Text stays inline, so the command works without the file.
    assert_eq!(
        to_curl(dir.path(), "POST http://h/\n\n< ./a.json\n"),
        "curl -X POST 'http://h/' \\\n  -H 'Content-Type:' \\\n  --data-raw '{}\n'"
    );
}

#[test]
fn curl_includes_the_pre_request_signature_and_drops_globals() {
    let dir = tempfile::tempdir().unwrap();
    let globals = std::collections::HashMap::from([("nonce".into(), "old".into())]);
    let text = r#"< {%
const sig = crypto.hmac.sha256().withTextSecret("Jefe").updateWithText("what do ya want for nothing?").digest().toHex();
request.variables.set("sig", sig);
client.global.set("nonce", "new");
%}
GET https://example.com/q?signature={{sig}}
"#;
    let file = dir.path().join("requests.http");
    let command = ide_http::curl(&RunInput::new(text, 0, Some(&file), Some(dir.path()), None), &globals).unwrap();
    assert!(command.contains("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"), "{command}");
    assert_eq!(globals.get("nonce").map(String::as_str), Some("old"));
}

#[test]
fn curl_rejects_a_script_outside_the_project_without_running_it() {
    let dir = tempfile::tempdir().unwrap();
    // Two levels down, so `../../x.js` stays inside this test's directory.
    let root = dir.path().join("nested").join("project");
    std::fs::create_dir_all(&root).unwrap();
    let target = root.join("../../x.js");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, "throw new Error('executed');\n").unwrap();
    let text = "< {%\nclient.log(\"ran\");\n%}\n< ../../x.js\nGET https://example.com/\n";
    let file = root.join("requests.http");
    let err = match ide_http::curl(
        &RunInput::new(text, 0, Some(&file), Some(&root), None),
        &std::collections::HashMap::new(),
    ) {
        Err(error) => error,
        Ok(command) => panic!("expected a path error, got {command}"),
    };
    assert!(err.message.contains("../../x.js"), "{}", err.message);
    assert!(err.message.contains("outside the project or not found"), "{}", err.message);
    assert!(!err.message.contains("executed") && !err.message.contains("ran"), "{}", err.message);
}

/// The copied command sends what the HTTP Client sends, run by a real shell and cURL.
#[cfg(unix)]
#[tokio::test]
async fn the_copied_curl_command_sends_the_same_bytes() {
    let has_curl = std::process::Command::new("curl").arg("--version").output().is_ok_and(|o| o.status.success());
    if !has_curl {
        eprintln!("skipped: no curl on PATH");
        return;
    }
    let (dir, expected) = multipart_dir();
    for (request, expected) in [
        (MULTIPART.to_owned(), expected),
        ("POST {{url}}/\nContent-Type: image/png\n\n< ./a.png\n".to_owned(), png()),
        ("POST {{url}}/\nContent-Type: text/plain\n\n< ./a.log\n".to_owned(), b"one\ntwo\n".to_vec()),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let text = format!("@name = Ada\n@url = http://{}\n{request}", listener.local_addr().unwrap());
        let command = to_curl(dir.path(), &text).replace("curl -X", "curl --noproxy '*' -sS -X");
        let server = tokio::spawn(serve(listener, vec![OK]));
        let output =
            tokio::process::Command::new("sh").args(["-c", &command]).current_dir(dir.path()).output().await.unwrap();
        assert!(output.status.success(), "{command}\n{}", String::from_utf8_lossy(&output.stderr));
        let seen = tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
        assert_eq!(seen[0].1, expected, "{command}");
    }
}

#[test]
fn unsaved_body_preview_and_request_use_the_project_root() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("payload.txt"), "project").unwrap();
    let text = r#"< {% request.variables.set("preview", request.body.tryGetSubstituted()); %}
POST https://example.test/
X-Preview: {{preview}}

< ./payload.txt
"#;
    let input = RunInput::new(text, 0, None, Some(dir.path()), None);
    let request = ide_http::prepare(&input, &Default::default()).unwrap();
    assert_eq!(request.headers[0].1, "project");
    assert_eq!(request.body.unwrap().to_bytes(), b"project");
}

const TEXT_FILE_PREVIEW_OVER: usize = 1024 * 1024;
const TEXT_FILE_PREVIEW_BYTES: usize = 64 * 1024;
const TAIL: &str = "TAIL-MARKER-UNIQUE";

fn large_text(fill: u8) -> Vec<u8> {
    let mut bytes = vec![fill; TEXT_FILE_PREVIEW_OVER + 64];
    bytes.extend_from_slice(TAIL.as_bytes());
    bytes
}

fn shown_body(exchange: &HttpExchange) -> String {
    serde_json::to_value(exchange).unwrap()["request"]["body"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_large_text_file_is_sent_in_full_and_shown_as_a_short_preview() {
    let dir = tempfile::tempdir().unwrap();
    let bytes = large_text(b'x');
    std::fs::write(dir.path().join("payload.txt"), &bytes).unwrap();
    let (exchange, seen) = run(dir.path(), "POST {{url}}/\n\n< ./payload.txt\n", vec![OK]).await;
    assert_eq!(content_length(&seen[0].0), Some(bytes.len()));
    assert_eq!(seen[0].1, bytes);

    let shown = shown_body(&exchange);
    assert!(shown.starts_with("< ./payload.txt\n"), "{shown}");
    assert!(shown.contains("… shortened"), "{shown}");
    assert!(!shown.contains(TAIL), "{shown}");
    assert!(shown.len() < TEXT_FILE_PREVIEW_BYTES + 64, "{}", shown.len());
    let preview = shown.trim_start_matches("< ./payload.txt\n").trim_end_matches("… shortened").trim_end_matches('\n');
    assert_eq!(preview.len(), TEXT_FILE_PREVIEW_BYTES);
    assert!(preview.bytes().all(|b| b == b'x'));

    let encoded = serde_json::to_vec(&exchange).unwrap();
    assert!(encoded.len() < 80 * 1024, "{}", encoded.len());
    assert!(!contains(&encoded, TAIL.as_bytes()));

    let history = History::new(dir.path().join("history"));
    history.add(&exchange).unwrap();
    let saved = std::fs::read(dir.path().join("history").join(format!("{}.json", exchange.entry.id))).unwrap();
    assert!(saved.len() < 80 * 1024, "{}", saved.len());
    assert!(!contains(&saved, TAIL.as_bytes()));
    let loaded = history.get(&exchange.entry.id).unwrap();
    assert_eq!(shown_body(&loaded), shown);
}

#[tokio::test]
async fn a_text_file_of_one_mebibyte_is_shown_in_full() {
    let dir = tempfile::tempdir().unwrap();
    let bytes = vec![b'y'; TEXT_FILE_PREVIEW_OVER];
    std::fs::write(dir.path().join("one.txt"), &bytes).unwrap();
    let (exchange, seen) = run(dir.path(), "POST {{url}}/\n\n< ./one.txt\n", vec![OK]).await;
    assert_eq!(seen[0].1, bytes);
    assert_eq!(shown_body(&exchange), String::from_utf8(bytes).unwrap());
}

#[tokio::test]
async fn text_typed_in_the_request_is_never_shortened() {
    let dir = tempfile::tempdir().unwrap();
    let typed = "z".repeat(TEXT_FILE_PREVIEW_OVER + 64);
    let (exchange, seen) = run(dir.path(), &format!("POST {{{{url}}}}/\n\n{typed}\n"), vec![OK]).await;
    assert_eq!(seen[0].1, typed.as_bytes());
    assert_eq!(shown_body(&exchange), typed);
}

#[tokio::test]
async fn the_preview_limit_applies_to_each_included_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("small.txt"), "small-file-full\n").unwrap();
    std::fs::write(dir.path().join("big.txt"), large_text(b'q')).unwrap();
    let request = "POST {{url}}/\nContent-Type: multipart/form-data; boundary=xyz\n\n\
        --xyz\nContent-Disposition: form-data; name=\"small\"\n\n< ./small.txt\n\
        --xyz\nContent-Disposition: form-data; name=\"big\"\n\n< ./big.txt\n\
        --xyz--\n";
    let (exchange, seen) = run(dir.path(), request, vec![OK]).await;
    assert!(contains(&seen[0].1, b"small-file-full\n"));
    assert!(contains(&seen[0].1, TAIL.as_bytes()));
    let shown = shown_body(&exchange);
    assert!(shown.contains("small-file-full\n"), "{shown}");
    assert!(shown.contains("< ./big.txt\n"), "{shown}");
    assert!(shown.contains("… shortened"), "{shown}");
    assert!(!shown.contains(TAIL), "{shown}");
}

#[tokio::test]
async fn a_large_text_preview_is_cut_on_a_character_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let mut bytes = vec![b'a'; TEXT_FILE_PREVIEW_BYTES - 1];
    bytes.extend_from_slice("€".as_bytes());
    bytes.extend(std::iter::repeat_n(b'b', TEXT_FILE_PREVIEW_OVER));
    std::fs::write(dir.path().join("utf8.txt"), &bytes).unwrap();
    let (exchange, seen) = run(dir.path(), "POST {{url}}/\n\n< ./utf8.txt\n", vec![OK]).await;
    assert_eq!(seen[0].1, bytes);
    let shown = shown_body(&exchange);
    assert!(!shown.contains('€'), "{shown}");
    assert!(!shown.contains('\u{FFFD}'), "{shown}");
    let preview = shown.trim_start_matches("< ./utf8.txt\n").trim_end_matches("… shortened").trim_end_matches('\n');
    assert_eq!(preview.len(), TEXT_FILE_PREVIEW_BYTES - 1);
    assert!(preview.bytes().all(|b| b == b'a'));
}

#[tokio::test]
async fn rerunning_a_history_entry_reads_the_included_file_again() {
    let dir = tempfile::tempdir().unwrap();
    let first = large_text(b'a');
    std::fs::write(dir.path().join("payload.txt"), &first).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let text = format!("@url = http://{}\nPOST {{{{url}}}}/\n\n< ./payload.txt\n", listener.local_addr().unwrap());
    let file = dir.path().join("requests.http");
    std::fs::write(&file, &text).unwrap();
    let server = tokio::spawn(serve(listener, vec![OK, OK]));
    let cancel = CancellationToken::new();

    let exchange = tokio::time::timeout(Duration::from_secs(10), async {
        ide_http::run(RunInput::new(&text, 0, Some(&file), Some(dir.path()), None), &Default::default(), &cancel)
            .await
            .unwrap()
            .0
    })
    .await
    .unwrap();

    let history = History::new(dir.path().join("history"));
    history.add(&exchange).unwrap();
    let loaded = history.get(&exchange.entry.id).unwrap();
    let preview = shown_body(&loaded);
    assert!(preview.contains("… shortened"), "{preview}");
    // History keeps the preview, so sending the stored body would not resend the file.
    assert_eq!(loaded.request.body.as_ref().unwrap().to_bytes(), preview.as_bytes());
    assert_ne!(loaded.request.body.as_ref().unwrap().to_bytes(), first);

    let second = large_text(b'c');
    std::fs::write(dir.path().join("payload.txt"), &second).unwrap();
    // Re-run from the request file the history entry names: prepare reads `< ./payload.txt` again.
    let history_file = loaded.entry.file.as_deref().expect("history keeps the request file");
    let rerun_text = std::fs::read_to_string(history_file).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        ide_http::run(
            RunInput::new(&rerun_text, 0, Some(history_file), Some(dir.path()), None),
            &Default::default(),
            &cancel,
        )
        .await
        .unwrap();
    })
    .await
    .unwrap();

    let seen = tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
    assert_eq!(seen[0].1, first);
    assert_eq!(seen[1].1, second);
    assert_ne!(seen[1].1, preview.as_bytes());
}

#[test]
fn curl_inlines_a_large_text_file_in_full() {
    let dir = tempfile::tempdir().unwrap();
    let bytes = large_text(b'm');
    std::fs::write(dir.path().join("payload.txt"), &bytes).unwrap();
    let command = to_curl(dir.path(), "POST http://h/\n\n< ./payload.txt\n");
    assert!(command.contains(TAIL), "cURL must keep the whole file, not the preview");
    assert!(!command.contains("… shortened"), "{command}");
}

#[test]
fn a_script_preview_of_a_large_text_file_is_the_whole_file() {
    let dir = tempfile::tempdir().unwrap();
    let bytes = large_text(b's');
    std::fs::write(dir.path().join("payload.txt"), &bytes).unwrap();
    let text = "< {% request.variables.set(\"preview\", request.body.tryGetSubstituted()); %}\n\
        POST https://example.test/\nX-Preview: {{preview}}\n\n< ./payload.txt\n";
    let file = dir.path().join("requests.http");
    let request =
        ide_http::prepare(&RunInput::new(text, 0, Some(&file), Some(dir.path()), None), &Default::default()).unwrap();
    assert_eq!(request.headers[0].1.as_bytes(), bytes);
    let body = request.body.unwrap();
    assert_eq!(body.to_bytes(), bytes);
    assert_eq!(body.display().as_bytes(), bytes);
}

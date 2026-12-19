//! Files included in a request body (`< ./file`), as a server receives them.

use ide_core::{CancellationToken, IdeError};
use ide_http::{History, HttpExchange, RunInput};
use std::path::{Path, PathBuf};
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

const SECRET: &str = "private-body-contents";

fn project_with_secret() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(dir.path().join("secret.bin"), SECRET).unwrap();
    (dir, root)
}

fn refusal(path: &str) -> String {
    format!("body file `{path}` is outside the project or not found")
}

async fn run_err(root: &Path, text: &str) -> IdeError {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let text = format!("@url = http://{}\n{text}", listener.local_addr().unwrap());
    let file = root.join("requests.http");
    let input = RunInput::new(&text, 0, Some(&file), Some(root), None);
    let cancel = CancellationToken::new();
    let globals = Default::default();
    let err = tokio::select! {
        result = ide_http::run(input, &globals, &cancel) => result.expect_err("expected a preparation error"),
        _ = listener.accept() => panic!("the request reached the server"),
    };
    assert!(tokio::time::timeout(Duration::from_millis(100), listener.accept()).await.is_err());
    err
}

#[tokio::test]
async fn a_body_file_above_the_project_is_refused() {
    let (_dir, root) = project_with_secret();
    let err = run_err(&root, "POST {{url}}/\n\n< ../secret.bin\n").await;
    assert_eq!(err.message, refusal("../secret.bin"));
}

fn prepare_err(root: &Path, dir: &Path, text: &str) -> IdeError {
    let file = dir.join("requests.http");
    let input = RunInput::new(text, 0, Some(&file), Some(root), None);
    ide_http::prepare(&input, &Default::default()).unwrap_err()
}

#[test]
fn an_absolute_body_file_outside_the_project_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let path = outside.path().join("secret.bin");
    std::fs::write(&path, SECRET).unwrap();
    let path = path.to_str().unwrap();
    let err = prepare_err(root.path(), root.path(), &format!("POST http://h/\n\n< {path}\n"));
    assert_eq!(err.message, refusal(path));
}

#[cfg(unix)]
#[test]
fn a_body_link_out_of_the_project_is_refused() {
    let (dir, root) = project_with_secret();
    std::os::unix::fs::symlink(dir.path().join("secret.bin"), root.join("link.bin")).unwrap();
    let err = prepare_err(&root, &root, "POST http://h/\n\n< ./link.bin\n");
    assert_eq!(err.message, refusal("./link.bin"));
}

#[test]
fn a_variable_body_path_is_checked_after_substitution() {
    let (_dir, root) = project_with_secret();
    let err = prepare_err(&root, &root, "@file = ../secret.bin\nPOST http://h/\n\n< {{file}}\n");
    assert_eq!(err.message, refusal("{{file}}"));
}

#[test]
fn a_script_preview_cannot_read_outside_the_project() {
    let (_dir, root) = project_with_secret();
    let text = r#"< {% request.variables.set("seen", request.body.tryGetSubstituted()); %}
POST http://h/
X-Seen: {{seen}}

< ../secret.bin
"#;
    let file = root.join("requests.http");
    let input = RunInput::new(text, 0, Some(&file), Some(&root), None);
    let err = match ide_http::prepare(&input, &Default::default()) {
        Err(err) => err,
        Ok(request) => {
            assert!(!request.headers.iter().any(|(_, value)| value.contains(SECRET)), "secret in headers");
            panic!("expected the script preview to refuse the body file");
        }
    };
    assert!(!err.message.contains(SECRET));
    assert!(err.message.starts_with("pre-request script:"), "{}", err.message);
    assert!(err.message.contains(&refusal("../secret.bin")), "{}", err.message);
}

#[test]
fn curl_refuses_a_body_file_outside_the_project() {
    let (_dir, root) = project_with_secret();
    let file = root.join("requests.http");
    let input = RunInput::new("POST http://h/\n\n< ../secret.bin\n", 0, Some(&file), Some(&root), None);
    let result = ide_http::curl(&input, &Default::default());
    assert!(!result.as_ref().is_ok_and(|command| command.contains(SECRET)), "secret in cURL command");
    assert_eq!(result.unwrap_err().message, refusal("../secret.bin"));
}

#[test]
fn a_request_outside_the_project_cannot_read_its_neighbours() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("body.json"), "{}").unwrap();
    let err = prepare_err(root.path(), outside.path(), "POST http://h/\n\n< ./body.json\n");
    assert_eq!(err.message, refusal("./body.json"));
}

#[test]
fn a_missing_body_file_in_the_project_is_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let err = prepare_err(dir.path(), dir.path(), "POST http://h/\n\n< ./missing.bin\n");
    assert!(err.message.starts_with("cannot read ") && err.message.contains("missing.bin"), "{}", err.message);
}

#[test]
fn a_missing_body_file_above_the_project_is_refused() {
    let (_dir, root) = project_with_secret();
    let err = prepare_err(&root, &root, "POST http://h/\n\n< ../missing.bin\n");
    assert_eq!(err.message, refusal("../missing.bin"));
}

#[cfg(unix)]
fn assert_refused_through_directory_link(path: &str) {
    let (dir, root) = project_with_secret();
    std::os::unix::fs::symlink(dir.path(), root.join("out")).unwrap();
    let err = prepare_err(&root, &root, &format!("POST http://h/\n\n< {path}\n"));
    assert_eq!(err.message, refusal(path));
}

#[cfg(unix)]
#[test]
fn a_directory_link_to_an_outside_body_file_is_refused() {
    assert_refused_through_directory_link("out/secret.bin");
}

#[cfg(unix)]
#[test]
fn a_directory_link_to_a_missing_outside_body_file_is_refused() {
    assert_refused_through_directory_link("out/missing.bin");
}

#[cfg(unix)]
#[test]
fn a_dangling_body_link_out_of_the_project_is_refused() {
    let (dir, root) = project_with_secret();
    std::os::unix::fs::symlink(dir.path().join("missing.bin"), root.join("link.bin")).unwrap();
    let err = prepare_err(&root, &root, "POST http://h/\n\n< ./link.bin\n");
    assert_eq!(err.message, refusal("./link.bin"));
}

#[cfg(unix)]
fn assert_outside_body_links_refused(suffix: &str) {
    assert_refused_through_directory_link(&format!("out{suffix}"));
    let path = format!("./link.bin{suffix}");
    for target in ["secret.bin", "missing.bin"] {
        let (dir, root) = project_with_secret();
        std::os::unix::fs::symlink(dir.path().join(target), root.join("link.bin")).unwrap();
        let err = prepare_err(&root, &root, &format!("POST http://h/\n\n< {path}\n"));
        assert_eq!(err.message, refusal(&path), "link.bin -> {target}");
    }
}

#[cfg(unix)]
#[test]
fn a_trailing_slash_does_not_reveal_whether_a_body_link_target_exists() {
    assert_outside_body_links_refused("/");
}

#[cfg(unix)]
#[test]
fn a_trailing_slash_dot_does_not_reveal_whether_a_body_link_target_exists() {
    assert_outside_body_links_refused("/.");
}

#[cfg(unix)]
#[tokio::test]
async fn a_body_link_inside_the_project_sends_the_target_bytes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.bin"), png()).unwrap();
    std::os::unix::fs::symlink("a.bin", dir.path().join("link.bin")).unwrap();
    let (_, seen) = run(dir.path(), "POST {{url}}/\n\n< ./link.bin\n", vec![OK]).await;
    assert_eq!(seen[0].1, png());
}

#[tokio::test]
async fn a_variable_body_path_inside_the_project_is_sent() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("data")).unwrap();
    std::fs::write(dir.path().join("data/a.json"), "{}\n").unwrap();
    let (_, seen) = run(dir.path(), "@dir = data\nPOST {{url}}/\n\n< {{dir}}/a.json\n", vec![OK]).await;
    assert_eq!(seen[0].1, b"{}\n");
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
    assert_eq!(serde_json::to_string(&exchange).unwrap(), json);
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
        "curl -X POST 'http://h/' \\\n  --data-raw '{}\n'"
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

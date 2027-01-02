//! Pre-request scripts run before the request is sent.

use hmac::{Hmac, KeyInit, Mac};
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_http::{History, RunInput};
use sha2::Sha256;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn hmac_sha256_hex(key: &str, data: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn query_param(target: &str, name: &str) -> Option<String> {
    let query = target.split_once('?')?.1.split_whitespace().next()?;
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name).then(|| value.to_owned())
    })
}

#[tokio::test]
async fn hmac_signature_is_accepted_by_the_server() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let n = socket.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
        let line = req.lines().next().unwrap_or("");
        let target = line.split_whitespace().nth(1).unwrap_or("");
        let ts = query_param(target, "timestamp").unwrap_or_default();
        let sig = query_param(target, "signature").unwrap_or_default();
        let ok = sig == hmac_sha256_hex("topsecret", &format!("timestamp={ts}"))
            && req.to_ascii_lowercase().contains("x-api-key: key-1");
        let (status, body) = if ok { ("200 OK", "ok") } else { ("401 Unauthorized", "no") };
        let resp = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        socket.write_all(resp.as_bytes()).await.unwrap();
        (ok, req)
    });

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("http-client.private.env.json"),
        r#"{"dev":{"api_key":"key-1","api_secret":"topsecret"}}"#,
    )
    .unwrap();
    let text = format!(
        r#"< {{%
const ts = Date.now().toString();
const query = "timestamp=" + ts;
const sig = crypto.hmac.sha256()
    .withTextSecret(request.environment.get("api_secret"))
    .updateWithText(query)
    .digest().toHex();
request.variables.set("ts", ts);
request.variables.set("sig", sig);
%}}
GET http://{addr}/api/v3/account?timestamp={{{{ts}}}}&signature={{{{sig}}}}
X-API-KEY: {{{{api_key}}}}
"#
    );
    let file = dir.path().join("api.http");
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), Some("dev"));
    let (exchange, _) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(input, &HashMap::new(), &CancellationToken::new()))
            .await
            .unwrap()
            .unwrap();
    let (ok, req) = server.await.unwrap();
    assert!(ok, "{req}");
    assert_eq!(exchange.response.as_ref().map(|r| r.status), Some(200), "{:?}", exchange.entry.error);
}

#[tokio::test]
async fn a_script_error_sends_nothing_and_records_no_history() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let history = History::new(dir.path().join("history"));
    let text = format!("< {{%\nclient.log(\"secret\");\nthrow new Error(\"no key\");\n%}}\nGET http://{addr}/nope\n");
    let file = dir.path().join("a.http");
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    match ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await {
        Ok((exchange, _)) => {
            history.add(&exchange).unwrap();
            panic!("request was sent");
        }
        Err(error) => {
            assert!(error.message.contains("no key"), "{}", error.message);
            assert!(error.message.contains("secret"), "{}", error.message);
            assert!(history.list().is_empty());
        }
    }
    let accepted = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
    assert!(accepted.is_err(), "server got a connection");
}

#[test]
fn a_script_file_outside_the_project_or_missing_is_one_message() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(tmp.path().join("evil.js"), "throw new Error('executed');\n").unwrap();
    let file = root.join("a.http");
    let check = |script: &str| {
        let text = format!("< {{%\nclient.log(\"ran\");\n%}}\n< {script}\nGET http://localhost/\n");
        let input = RunInput::new(&text, 0, Some(&file), Some(&root), None);
        match ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()) {
            Err(error) => error,
            Ok(_) => panic!("expected a path error"),
        }
    };
    for script in ["../evil.js", "no-such.js"] {
        let err = check(script);
        assert!(err.message.contains(script), "{}", err.message);
        assert!(err.message.contains("outside the project or not found"), "{}", err.message);
        assert!(!err.message.contains("ran") && !err.message.contains("executed"), "{}", err.message);
        assert_eq!(err.message.matches("pre-request script file").count(), 1, "{}", err.message);
    }
}

#[test]
fn a_variable_in_the_script_path_is_an_error_and_the_script_does_not_run() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let text = "< {%\nclient.log(\"ran\");\n%}\n< {{dir}}/sign.js\nGET http://localhost/\n";
    let file = root.join("a.http");
    let input = RunInput::new(text, 0, Some(&file), Some(&root), None);
    let err = match ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()) {
        Err(error) => error,
        Ok(_) => panic!("expected a path error"),
    };
    assert!(err.message.contains("{{dir}}/sign.js"), "{}", err.message);
    assert!(!err.message.contains("ran"), "{}", err.message);
}

#[tokio::test]
async fn stop_during_a_loop_cancels_before_500ms_with_no_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let text = format!("< {{%\nwhile (true) {{}}\n%}}\nGET http://{addr}/\n");
    let file = dir.path().join("a.http");
    let cancel = CancellationToken::new();
    let cancel_task = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel_task.cancel();
    });
    let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    let started = Instant::now();
    let err = ide_http::run(input, &HashMap::new(), &cancel).await.unwrap_err();
    assert!(started.elapsed() < Duration::from_millis(450), "{:?}", started.elapsed());
    assert_eq!(err.kind, ErrorKind::Cancelled, "{}", err.message);
    let accepted = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
    assert!(accepted.is_err(), "server got a connection");
}

#[tokio::test]
async fn client_global_is_visible_to_the_response_handler_and_the_next_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = socket.read(&mut buf).await.unwrap();
            seen.push(String::from_utf8_lossy(&buf[..n]).to_string());
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
        }
        seen
    });

    let dir = tempfile::tempdir().unwrap();
    let text = format!(
        r#"< {{%
client.global.set("token", "from-pre");
%}}
GET http://{addr}/a

> {{%
client.test("saw", function() {{
    client.assert(client.global.get("token") === "from-pre", "got " + client.global.get("token"));
    client.global.set("token", "from-handler");
}});
%}}

###
GET http://{addr}/b
X-Token: {{{{token}}}}
"#
    );
    let file = dir.path().join("a.http");
    let mut globals = HashMap::new();
    let cancel = CancellationToken::new();
    let first = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
    let (exchange, delta) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(first, &globals, &cancel)).await.unwrap().unwrap();
    let script = exchange.script.as_ref().unwrap();
    assert!(script.error.is_none(), "{:?}", script.error);
    assert!(script.tests.iter().all(|test| test.passed), "{:?}", script.tests);
    delta.apply(&mut globals);
    assert_eq!(globals.get("token").map(String::as_str), Some("from-handler"));

    let second = RunInput::new(&text, 1, Some(&file), Some(dir.path()), None);
    let (exchange, _) =
        tokio::time::timeout(Duration::from_secs(5), ide_http::run(second, &globals, &cancel)).await.unwrap().unwrap();
    assert_eq!(exchange.response.as_ref().map(|response| response.status), Some(200));
    let seen = server.await.unwrap();
    assert!(seen[1].to_ascii_lowercase().contains("x-token: from-handler"), "{}", seen[1]);
}

/// Prepares request `index` of `text`, saved as `a.http` in `dir`.
fn prepare_in(dir: &std::path::Path, text: &str, index: u32) -> ide_core::IdeResult<ide_http::exec::PreparedRequest> {
    let file = dir.join("a.http");
    ide_http::prepare(&RunInput::new(text, index, Some(&file), Some(dir), None), &HashMap::new())
}

fn prepare_error(dir: &std::path::Path, text: &str) -> String {
    prepare_in(dir, text, 0).unwrap_err().message
}

#[test]
fn only_scripted_requests_reuse_dynamic_values() {
    let dir = tempfile::tempdir().unwrap();
    let request = "GET https://example.test/\nX-First: {{$uuid}}\nX-Second: {{$uuid}}\n";
    let plain = prepare_in(dir.path(), request, 0).unwrap();
    assert_ne!(plain.headers[0].1, plain.headers[1].1);
    let scripted = format!("< {{% client.log('ready'); %}}\n{request}");
    let signed = prepare_in(dir.path(), &scripted, 0).unwrap();
    assert_eq!(signed.headers[0].1, signed.headers[1].1);
}

#[test]
fn a_comment_or_regex_in_a_one_line_script_ends_at_its_closing_marker() {
    let dir = tempfile::tempdir().unwrap();
    let text = "< {%\n// don't stop here\nrequest.variables.set(\"b\", /'/.test(\"'\")); // done %}\nGET https://example.test/?b={{b}}\n\n###\nGET https://example.test/second\n";
    assert_eq!(ide_http::parse::requests(text).unwrap().len(), 2);
    assert_eq!(prepare_in(dir.path(), text, 0).unwrap().url, "https://example.test/?b=true");
}

#[test]
fn a_script_block_right_after_the_headers_is_not_executed() {
    let dir = tempfile::tempdir().unwrap();
    let text = "GET https://example.test/\nAccept: */*\n< {% throw new Error(\"executed\"); %}\n";
    assert_eq!(prepare_in(dir.path(), text, 0).unwrap().headers, vec![("Accept".into(), "*/*".into())]);
}

#[test]
fn a_script_without_a_request_reports_why_the_file_lists_nothing() {
    for text in ["###\n< {% client.log(1); %}\n", "###\n< {% client.log(1); %}\nrun #login\n"] {
        let error = ide_http::parse::requests(text).unwrap_err();
        assert!(error.message.contains("no request below it (line 2)"), "{text}: {}", error.message);
    }
}

#[test]
fn script_buffers_count_against_the_memory_limit() {
    let dir = tempfile::tempdir().unwrap();
    for body in [
        "for (let i = 0; i < 80; i++) client.log(s);",
        "for (let i = 0; i < 80; i++) request.variables.set(\"k\" + i, s);",
        "for (let i = 0; i < 80; i++) client.global.set(\"k\" + i, s);",
        "try { for (let i = 0; i < 80; i++) client.log(s); } catch (e) {}",
    ] {
        let text = format!("< {{%\nconst s = \"x\".repeat(1 << 20);\n{body}\n%}}\nGET https://example.test/\n");
        let message = prepare_error(dir.path(), &text);
        assert!(message.starts_with("pre-request script: out of memory"), "{body}: {}", &message[..80]);
    }
    // Replacing a value frees what it held.
    let text = "< {%\nconst s = \"x\".repeat(1 << 20);\nfor (let i = 0; i < 80; i++) request.variables.set(\"k\", s);\n%}\nGET https://example.test/\n";
    prepare_in(dir.path(), text, 0).unwrap();
}

/// A pipe would block a read where neither the time limit nor Stop can interrupt it.
#[cfg(unix)]
#[test]
fn a_script_does_not_read_a_pipe() {
    let dir = tempfile::tempdir().unwrap();
    let pipe = dir.path().join("pipe");
    assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    for (text, expected) in [
        (
            "< {% request.body.tryGetSubstituted(); %}\nPOST https://example.test/\n\n< ./pipe\n",
            "is not a regular file",
        ),
        ("< ./pipe\nGET https://example.test/\n", "is outside the project or not found"),
    ] {
        let (sender, receiver) = std::sync::mpsc::channel();
        let root = dir.path().to_path_buf();
        std::thread::spawn(move || sender.send(prepare_error(&root, text)));
        let message = receiver.recv_timeout(Duration::from_secs(5)).expect("the pipe was opened");
        assert!(message.contains(expected), "{message}");
    }
}

#[test]
fn substitutions_a_script_asks_for_count_against_the_memory_limit() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("big"), "x".repeat(1 << 20)).unwrap();
    // 16 copies per level, three levels and 64 KiB at the bottom: 256 MiB.
    let script = "< {%\nrequest.variables.set(\"d\", \"x\".repeat(1 << 16));\nrequest.variables.set(\"c\", \"{{d}}\".repeat(16));\nrequest.variables.set(\"b\", \"{{c}}\".repeat(16));\nrequest.variables.set(\"a\", \"{{b}}\".repeat(16));\n";
    let many = "{{big}}".repeat(80);
    for (call, rest) in [
        ("request.body.tryGetSubstituted();", "POST https://example.test/\n\n{{a}}\n".to_owned()),
        ("request.url.tryGetSubstituted();", "GET https://example.test/?q={{a}}\n".to_owned()),
        ("request.headers.all()[0].tryGetSubstitutedValue();", "GET https://example.test/\nX: {{a}}\n".to_owned()),
        (
            "request.variables.set(\"big\", \"x\".repeat(1 << 20)); request.body.tryGetSubstituted();",
            format!("POST https://example.test/\n\n{many}\n"),
        ),
        ("request.body.tryGetSubstituted();", format!("POST https://example.test/\n\n{}", "< ./big\n".repeat(80))),
    ] {
        let message = prepare_error(dir.path(), &format!("{script}{call}\n%}}\n{rest}"));
        assert!(message.starts_with("pre-request script: out of memory"), "{call}: {:.200}", message);
    }
}

#[test]
fn deeply_nested_template_literals_do_not_overflow_the_stack() {
    let dir = tempfile::tempdir().unwrap();
    let source = format!("{}1{}", "`${".repeat(200_000), "}`".repeat(200_000));
    let message = prepare_error(dir.path(), &format!("< {{%\n{source}\n%}}\nGET https://example.test/\n"));
    assert!(message.starts_with("pre-request script:"), "{:.200}", message);
}

#[tokio::test]
async fn a_request_that_cannot_be_built_fails_instead_of_becoming_an_exchange() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a.http");
    for request in ["GET http://[invalid", "GET ftp://example.test/", "GET http://127.0.0.1:9/\nX-Bad: a\u{1}b"] {
        let text = format!("< {{% client.global.set(\"nonce\", \"new\"); %}}\n{request}\n");
        let input = RunInput::new(&text, 0, Some(&file), Some(dir.path()), None);
        // A preparation error stops a `run`; a transport error on an exchange would not.
        let Err(error) = ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await else {
            panic!("{request}: became an exchange");
        };
        assert_eq!(error.kind, ErrorKind::InvalidInput, "{request}: {}", error.message);
    }
}

#[test]
fn headers_are_the_same_objects_and_the_first_duplicate_wins() {
    let dir = tempfile::tempdir().unwrap();
    let text = "< {%\nconst h = request.headers.findByName(\"x-a\");\nrequest.variables.set(\"same\", request.headers.all()[0] === h);\nrequest.variables.set(\"first\", h.getRawValue());\n%}\nGET https://example.test/?same={{same}}&first={{first}}\nX-A: 1\nX-A: 2\n";
    assert_eq!(prepare_in(dir.path(), text, 0).unwrap().url, "https://example.test/?same=true&first=1");
}

#[test]
fn client_exit_holds_even_when_the_script_catches_it() {
    let dir = tempfile::tempdir().unwrap();
    for after in ["request.variables.set(\"late\", \"1\");", "while (true) {}", "throw new Error(\"after\");"] {
        let text = format!(
            "< {{%\nrequest.variables.set(\"early\", \"1\");\ntry {{ client.exit(); }} catch (e) {{}}\n{after}\n%}}\n< {{% request.variables.set(\"next\", \"1\"); %}}\nGET https://example.test/?e={{{{early}}}}&n={{{{next}}}}&l={{{{late}}}}\n"
        );
        let message = prepare_error(dir.path(), &text);
        assert!(message.contains("unresolved variable(s): late"), "{after}: {message}");
    }
}

#[test]
fn request_text_that_looks_like_a_placeholder_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let text = "< {%\nrequest.variables.set(\"u\", request.url.getRaw() + \"|\" + request.method + \"|\" + request.body.getRaw());\n%}\nPOST https://example.test/__JSON_BODY__/__JSON_HEADERS__\nX-U: {{u}}\n\nnote {{unknown-free}}\n";
    let error = prepare_error(dir.path(), text);
    assert!(error.contains("unknown-free"), "{error}");
    let text = text.replace(" {{unknown-free}}", "");
    let request = prepare_in(dir.path(), &text, 0).unwrap();
    assert_eq!(request.headers[0].1, "https://example.test/__JSON_BODY__/__JSON_HEADERS__|POST|note");
}

#[test]
fn script_file_paths_are_relative_and_stay_inside_the_project_through_links() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(tmp.path().join("evil.js"), "").unwrap();
    std::fs::write(root.join("sign.js"), "").unwrap();
    let absolute = format!("< {}\nGET http://localhost/\n", root.join("sign.js").display());
    let message = prepare_error(&root, &absolute);
    assert!(message.contains("absolute paths are not supported"), "{message}");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(tmp.path().join("evil.js"), root.join("link.js")).unwrap();
        let message = prepare_error(&root, "< link.js\nGET http://localhost/\n");
        assert!(message.contains("`link.js` is outside the project"), "{message}");
    }
}

#[test]
fn script_values_are_stringified_and_client_global_and_console_work() {
    let dir = tempfile::tempdir().unwrap();
    let text = r#"< {%
request.variables.set("v", true);
request.variables.set("n", null);
request.variables.set("u", undefined);
request.variables.set("o", { a: 1 });
client.global.set("g", "1");
client.global.clear("g");
const cleared = client.global.get("g") === undefined;
client.global.set("g", "2");
client.global.clearAll();
console.log("logged");
request.variables.set("g", cleared && client.global.isEmpty());
%}
POST https://example.test/

{{v}}|{{n}}|{{u}}|{{o}}|{{g}}
"#;
    let file = dir.path().join("a.http");
    let input = RunInput::new(text, 0, Some(&file), Some(dir.path()), None);
    let run = ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).unwrap();
    assert_eq!(run.request.body.unwrap().display(), r#"true|||{"a":1}|true"#);
    assert_eq!(run.pre_result.unwrap().logs, ["logged"]);
}

#[test]
fn request_variables_end_with_their_request() {
    let dir = tempfile::tempdir().unwrap();
    let text = "< {% request.variables.set(\"sig\", \"1\"); %}\nGET https://example.test/?s={{sig}}\n\n###\nGET https://example.test/?s={{sig}}\n";
    prepare_in(dir.path(), text, 0).unwrap();
    let message = prepare_in(dir.path(), text, 1).unwrap_err().message;
    assert!(message.contains("unresolved variable(s): sig"), "{message}");
}

#[test]
fn final_headers_are_outside_the_script_budget() {
    let dir = tempfile::tempdir().unwrap();
    let headers = "X: {{x}}\n".repeat(70);
    let start = "< {% request.variables.set('x','a'.repeat(1<<20));";
    let text = format!("@x = {}\nGET https://example.test/\n{headers}", "a".repeat(1 << 20));
    assert_eq!(prepare_in(dir.path(), &text, 0).unwrap().headers[69].1.len(), 1 << 20);
    // Neither preview should expand X. Only the final (small) values are sent.
    let text = format!(
        "{start} request.url.tryGetSubstituted(); request.body.tryGetSubstituted(); request.variables.set('x','ok'); %}}\nPOST /\nHost: example.test\n{headers}\nbody"
    );
    assert_eq!(prepare_in(dir.path(), &text, 0).unwrap().headers[1].1, "ok");
}

#[test]
fn script_sources_share_a_budget_before_execution() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bundle.js");
    std::fs::File::create(path).unwrap().set_len(8 << 20).unwrap();
    let text = format!("{}GET /", "< bundle.js\n".repeat(9));
    assert!(prepare_error(dir.path(), &text).contains("out of memory loading sources"));
}

#[test]
fn empty_expansion_is_bounded_in_script_previews() {
    let dir = tempfile::tempdir().unwrap();
    let mut vars = "@v0 =\n".to_owned();
    for i in 1..=7 {
        vars.push_str(&format!("@v{i} = {}\n", format!("{{{{v{}}}}}", i - 1).repeat(10)));
    }
    let text = format!("{vars}< {{% request.url.tryGetSubstituted(); %}}\nGET https://example.test/{{{{v7}}}}");
    let err = prepare_error(dir.path(), &text);
    assert!(
        err.starts_with("pre-request script:") && (err.contains("timed out") || err.contains("out of memory")),
        "{err}"
    );
}

#[test]
fn cancellation_interrupts_native_substitution() {
    let cancel = CancellationToken::new();
    let worker = cancel.clone();
    let (send, recv) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = "@v0 =\n".to_owned();
        for i in 1..=7 {
            text.push_str(&format!("@v{i} = {}\n", format!("{{{{v{}}}}}", i - 1).repeat(20)));
        }
        text.push_str("GET https://example.test/{{v7}}");
        let input = RunInput::new(&text, 0, None, None, None);
        let _ = send.send(ide_http::prepare_run(&input, &HashMap::new(), &worker).err().map(|e| e.kind));
    });
    std::thread::sleep(Duration::from_millis(10));
    cancel.cancel();
    assert_eq!(recv.recv_timeout(Duration::from_secs(1)).unwrap(), Some(ErrorKind::Cancelled));
}

#[test]
fn large_uploads_are_outside_the_script_budget() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a.http");
    std::fs::File::create(dir.path().join("large")).unwrap().set_len(65 << 20).unwrap();
    let text = "POST https://example.test/\n\n< large";
    let input = RunInput::new(text, 0, Some(&file), Some(dir.path()), None);
    assert!(ide_http::curl(&input, &HashMap::new()).unwrap().contains("@large"));
    ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new()).unwrap();
    let err = prepare_error(dir.path(), &format!("< {{% request.body.tryGetSubstituted(); %}}\n{text}"));
    assert!(err.contains("64 MB native work limit"), "{err}");
    prepare_in(dir.path(), &format!("< {{% client.log('ok'); %}}\n{text}"), 0).unwrap();
    std::fs::File::create(dir.path().join("part")).unwrap().set_len(33 << 20).unwrap();
    prepare_in(
        dir.path(),
        "POST https://example.test/\nContent-Type: multipart/form-data; boundary=b\n\n--b\n< part\n--b\n< part\n--b--",
        0,
    )
    .unwrap();
}

#[test]
fn promise_jobs_run_after_one_that_fails() {
    let dir = tempfile::tempdir().unwrap();
    let text = "< {%\nPromise.resolve().then(() => { throw new Error('handled'); }).catch(() => request.variables.set('a', '1'));\nPromise.resolve().then(() => request.variables.set('b', '2'));\n%}\nGET http://localhost/?a={{a}}&b={{b}}\n";
    assert_eq!(prepare_in(dir.path(), text, 0).unwrap().url, "http://localhost/?a=1&b=2");
    let error = prepare_error(dir.path(), "< {%\nPromise.reject(new Error('lost'));\n%}\nGET http://localhost/\n");
    assert!(error.contains("lost"), "{error}");
}

#[test]
fn endless_promise_jobs_are_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let text = "< {%\nconst again = () => Promise.resolve().then(again);\nagain();\n%}\nGET http://localhost/\n";
    prepare_error(dir.path(), text);
    assert!(started.elapsed() < Duration::from_secs(5));
}

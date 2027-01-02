//! `import` / `run` resolution and the step loop the editor will run.

use ide_core::CancellationToken;
use ide_http::{RunInput, RunStep};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn write(dir: &Path, name: &str, text: &str) -> PathBuf {
    let path = dir.join(name);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&path, text).unwrap();
    path
}

fn resolve(dir: &Path, name: &str, text: &str, index: u32) -> ide_core::IdeResult<Vec<RunStep>> {
    let file = write(dir, name, text);
    ide_http::resolve_run(Some(&file), text, index, Some(dir))
}

fn message(result: ide_core::IdeResult<Vec<RunStep>>) -> String {
    result.unwrap_err().message
}

#[test]
fn run_whole_file_in_order() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "### a\nGET https://example.test/a\n### b\nGET https://example.test/b\n");
    let steps = resolve(dir.path(), "orders.http", "run ./auth.http\n", 0).unwrap();
    assert_eq!(steps.len(), 2);
    assert_eq!(steps[0].index, 0);
    assert_eq!(steps[1].index, 1);
    assert!(steps[0].text.contains("/a") && steps[0].text.find("/a") < steps[0].text.find("/b"));
    assert!(steps[0].file.ends_with("auth.http"));
    assert!(steps[1].file.ends_with("auth.http"));
}

#[test]
fn run_by_name() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "# @name login\nGET https://example.test/login\n");
    let steps = resolve(dir.path(), "orders.http", "import ./auth.http\nrun #login\n", 0).unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0].index, 0);
    assert!(steps[0].text.contains("/login"));
    assert!(steps[0].file.ends_with("auth.http"));
}

#[test]
fn run_by_name_from_same_file() {
    let text = "run #login\n\n### login\nGET https://example.test/login\n";
    let dir = tempfile::tempdir().unwrap();
    let steps = resolve(dir.path(), "orders.http", text, 0).unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0].index, 1);
    assert!(steps[0].file.ends_with("orders.http"));
    assert_eq!(steps[0].text, text);
}

#[test]
fn imports_of_imports_are_not_searched() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "base.http", "### login\nGET https://example.test/base\n");
    write(dir.path(), "auth.http", "import ./base.http\nGET https://example.test/auth\n");
    let err = message(resolve(dir.path(), "orders.http", "import ./auth.http\nrun #login\n", 0));
    assert!(err.contains("was not found"), "{err}");
    assert!(err.contains("login"), "{err}");
}

#[test]
fn name_in_two_files_is_error_listing_them() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "a.http", "### login\nGET https://example.test/a\n");
    write(dir.path(), "b.http", "### login\nGET https://example.test/b\n");
    let err = message(resolve(dir.path(), "orders.http", "import ./a.http\nimport ./b.http\nrun #login\n", 0));
    assert!(err.contains("ambiguous"), "{err}");
    assert!(err.contains("a.http"), "{err}");
    assert!(err.contains("b.http"), "{err}");
}

#[test]
fn name_in_own_file_and_import_is_error() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "### login\nGET https://example.test/auth\n");
    let text = "import ./auth.http\nrun #login\n\n### login\nGET https://example.test/own\n";
    let err = message(resolve(dir.path(), "orders.http", text, 0));
    assert!(err.contains("ambiguous"), "{err}");
    assert!(err.contains("auth.http"), "{err}");
    assert!(err.contains("orders.http"), "{err}");
}

#[test]
fn duplicate_name_in_one_file_is_error_with_lines() {
    let dir = tempfile::tempdir().unwrap();
    let text = "run #login\n\n### login\nGET https://example.test/a\n\n### login\nGET https://example.test/b\n";
    let err = message(resolve(dir.path(), "orders.http", text, 0));
    assert!(err.contains("ambiguous"), "{err}");
    assert!(err.contains("orders.http:"), "{err}");
    let lines: Vec<_> = err.split("orders.http:").skip(1).map(|part| part.chars().next().unwrap()).collect();
    assert!(lines.len() >= 2, "{err}");
    assert_ne!(lines[0], lines[1], "{err}");
}

#[test]
fn missing_file() {
    let dir = tempfile::tempdir().unwrap();
    let err = message(resolve(dir.path(), "orders.http", "run ./missing.http\n", 0));
    assert!(err.contains("not found"), "{err}");
    assert!(err.contains("./missing.http"), "{err}");
    assert!(!err.contains("outside"), "{err}");
}

#[test]
fn file_outside_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    std::fs::create_dir(&root).unwrap();
    write(tmp.path(), "secret.http", "GET https://example.test/secret\n");
    let err = message(resolve(&root, "orders.http", "run ../secret.http\n", 0));
    assert!(err.contains("outside the project"), "{err}");
}

#[test]
fn nonexistent_path_outside_project_is_outside_error_not_not_found() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    std::fs::create_dir(&root).unwrap();
    let err = message(resolve(&root, "orders.http", "run ../missing.http\n", 0));
    assert!(err.contains("outside the project"), "{err}");
    assert!(!err.contains("not found"), "{err}");
}

#[test]
fn run_of_sign_js_is_http_rest_error() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "sign.js", "client.log(1)\n");
    let err = message(resolve(dir.path(), "orders.http", "run ./sign.js\n", 0));
    assert!(err.contains("must be an .http or .rest file"), "{err}");
    assert!(err.contains("./sign.js"), "{err}");
}

#[test]
fn run_file_validates_imports_without_nested_runs() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "sub/leaf.http", "# dependencies\nimport ./missing.http\nGET https://example.test/\n");
    let err = message(resolve(dir.path(), "orders.http", "run ./sub/leaf.http\n", 0));
    assert!(err.contains("./missing.http") && err.contains("(sub/leaf.http, line 2)"), "{err}");
}

#[test]
fn broken_import_is_error_even_when_name_is_in_own_file() {
    let dir = tempfile::tempdir().unwrap();
    let text = "import ./missing.http\nrun #login\n\n### login\nGET https://example.test/login\n";
    let err = message(resolve(dir.path(), "orders.http", text, 0));
    assert!(err.contains("not found"), "{err}");
    assert!(err.contains("./missing.http"), "{err}");
}

#[test]
fn run_login_without_hash_does_not_match_name_login() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "# @name Login\nGET https://example.test/login\n");
    let err = message(resolve(dir.path(), "orders.http", "import ./auth.http\nrun #login\n", 0));
    assert!(err.contains("was not found"), "{err}");
    assert!(err.contains("`login`"), "{err}");
}

#[test]
fn nested_run_back_to_starting_file_is_run_cycle() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "run ./orders.http\n");
    let err = message(resolve(dir.path(), "orders.http", "run ./auth.http\n", 0));
    assert!(err.contains("run cycle"), "{err}");
    assert!(err.contains("orders.http"), "{err}");
    assert!(err.contains("auth.http"), "{err}");
}

#[test]
fn variable_in_path_is_error_with_path() {
    let dir = tempfile::tempdir().unwrap();
    let err = message(resolve(dir.path(), "orders.http", "run ./{{dir}}/auth.http\n", 0));
    assert!(err.contains("./{{dir}}/auth.http"), "{err}");
}

#[test]
fn unsaved_buffer_without_path_reports_save_the_file_to_use_run() {
    let dir = tempfile::tempdir().unwrap();
    let err = ide_http::resolve_run(None, "run #login\n", 0, Some(dir.path())).unwrap_err();
    assert!(err.message.contains("save the file to use run"), "{}", err.message);
}

#[test]
fn missing_request() {
    let dir = tempfile::tempdir().unwrap();
    let err = message(resolve(dir.path(), "orders.http", "run #missing\n", 0));
    assert!(err.contains("was not found"), "{err}");
    assert!(err.contains("`missing`"), "{err}");
    assert!(err.contains("line 1"), "{err}");
}

#[test]
fn import_below_first_block() {
    let dir = tempfile::tempdir().unwrap();
    let text = "GET https://example.test/a\n\n###\nimport ./auth.http\nrun #login\n";
    let err = message(resolve(dir.path(), "orders.http", text, 1));
    assert!(err.contains("import must be at the top of the file, before the first ###"), "{err}");
    assert!(err.contains("line "), "{err}");
}

#[test]
fn run_cycle_a_b_a_shows_chain_in_message() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "b.http", "run ./a.http\n");
    let err = message(resolve(dir.path(), "a.http", "run ./b.http\n", 0));
    assert!(err.contains("run cycle"), "{err}");
    let cycle = err.split("run cycle:").nth(1).unwrap();
    let a = cycle.find("a.http").unwrap();
    let b = cycle.find("b.http").unwrap();
    let a_again = cycle.rfind("a.http").unwrap();
    assert!(a < b && b < a_again, "{err}");
}

#[test]
fn nesting_of_8_levels_passes_and_9_is_error_with_chain() {
    let pass = tempfile::tempdir().unwrap();
    write(pass.path(), "orders.http", "run ./f1.http\n");
    for i in 1..8 {
        write(pass.path(), &format!("f{i}.http"), &format!("run ./f{}.http\n", i + 1));
    }
    write(pass.path(), "f8.http", "GET https://example.test/end\n");
    let orders = pass.path().join("orders.http");
    let text = std::fs::read_to_string(&orders).unwrap();
    let steps = ide_http::resolve_run(Some(&orders), &text, 0, Some(pass.path())).unwrap();
    assert_eq!(steps.len(), 1, "8 levels expand to the request in f8");
    assert!(steps[0].file.ends_with("f8.http"));

    let fail = tempfile::tempdir().unwrap();
    write(fail.path(), "orders.http", "run ./f1.http\n");
    for i in 1..9 {
        write(fail.path(), &format!("f{i}.http"), &format!("run ./f{}.http\n", i + 1));
    }
    write(fail.path(), "f9.http", "GET https://example.test/end\n");
    let orders = fail.path().join("orders.http");
    let text = std::fs::read_to_string(&orders).unwrap();
    let err = ide_http::resolve_run(Some(&orders), &text, 0, Some(fail.path())).unwrap_err().message;
    assert!(err.contains("run nesting is deeper than 8"), "{err}");
    assert!(err.contains("orders.http"), "{err}");
    assert!(err.contains("f8.http"), "{err}");
    assert!(err.contains("f9.http"), "{err}");
}

#[test]
fn mutual_import_without_run_cycle_is_not_an_error() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "b.http", "import ./a.http\n### ping\nGET https://example.test/ping\n");
    let steps = resolve(dir.path(), "a.http", "import ./b.http\nrun #ping\n", 0).unwrap();
    assert_eq!(steps.len(), 1);
    assert!(steps[0].text.contains("/ping"));
    assert!(steps[0].file.ends_with("b.http"));
}

#[test]
fn imported_file_is_read_from_disk_not_from_buffer() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "GET https://example.test/from-disk\n");
    let text = "import ./auth.http\nrun ./auth.http\n";
    assert!(!text.contains("from-disk"));
    let steps = resolve(dir.path(), "orders.http", text, 0).unwrap();
    assert!(steps[0].text.contains("from-disk"), "{}", steps[0].text);
}

#[test]
fn repeated_import_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "### login\nGET https://example.test/login\n");
    let steps = resolve(dir.path(), "orders.http", "import ./auth.http\nimport ./auth.http\nrun #login\n", 0).unwrap();
    assert_eq!(steps.len(), 1);
}

#[test]
fn empty_file() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", "");
    let steps = resolve(dir.path(), "orders.http", "run ./auth.http\n", 0).unwrap();
    assert!(steps.is_empty());
}

#[test]
fn nested_override_wins_over_outer() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "leaf.http", "GET https://example.test/{{host}}\n");
    write(dir.path(), "mid.http", "run ./leaf.http (@host=inner, @token=t)\n");
    let steps = resolve(dir.path(), "orders.http", "run ./mid.http (@host=outer, @extra=e)\n", 0).unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(
        steps[0].overrides,
        vec![("host".into(), "outer".into()), ("extra".into(), "e".into()), ("token".into(), "t".into())]
    );
}

#[test]
fn nested_run_gets_env_file_of_starting_file() {
    let dir = tempfile::tempdir().unwrap();
    let orders = write(dir.path(), "orders.http", "run ./mid.http\n");
    write(dir.path(), "http-client.env.json", r#"{"dev":{"host":"from-orders"}}"#);
    write(dir.path(), "mid.http", "run ./sub/leaf.http\n");
    write(dir.path(), "sub/leaf.http", "GET https://{{host}}/leaf\n");
    write(dir.path(), "sub/http-client.env.json", r#"{"dev":{"host":"from-leaf"}}"#);
    let steps = ide_http::resolve_run(Some(&orders), "run ./mid.http\n", 0, Some(dir.path())).unwrap();
    assert_eq!(steps.len(), 1);
    let step = &steps[0];
    let prepared = ide_http::prepare(
        &RunInput {
            text: &step.text,
            index: step.index,
            file: Some(step.file.as_ref()),
            root: Some(dir.path()),
            env: Some("dev"),
            overrides: &step.overrides,
            env_file: Some(&orders),
            env_mount: None,
            env_dir: None,
            cookies: None,
            auth: None,
        },
        &HashMap::new(),
    )
    .unwrap();
    assert!(prepared.url.contains("from-orders"), "{}", prepared.url);
    assert!(!prepared.url.contains("from-leaf"), "{}", prepared.url);
}

#[test]
fn preparing_a_run_entry_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let text = "run ./auth.http\n";
    let file = write(dir.path(), "orders.http", text);
    let err =
        ide_http::prepare(&RunInput::new(text, 0, Some(&file), Some(dir.path()), None), &HashMap::new()).unwrap_err();
    assert!(err.message.contains("line 1 is a run directive, not a request"), "{}", err.message);
    assert!(ide_http::body_files(text, 0).is_empty());
}

async fn serve(count: usize, body: &'static str) -> (std::net::SocketAddr, tokio::task::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let mut got = Vec::new();
        for _ in 0..count {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = socket.read(&mut buf).await.unwrap();
            got.push(String::from_utf8_lossy(&buf[..n]).into_owned());
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        }
        got
    });
    (addr, handle)
}

async fn run_steps(steps: &[RunStep], root: &Path, env_file: &Path, env: Option<&str>) -> Vec<ide_http::HttpExchange> {
    let mut globals = HashMap::new();
    let cancel = CancellationToken::new();
    let mut exchanges = Vec::new();
    for step in steps {
        let (exchange, delta) = ide_http::run(
            RunInput {
                text: &step.text,
                index: step.index,
                file: Some(step.file.as_ref()),
                root: Some(root),
                env,
                overrides: &step.overrides,
                env_file: Some(env_file),
                env_mount: None,
                env_dir: None,
                cookies: None,
                auth: None,
            },
            &globals,
            &cancel,
        )
        .await
        .unwrap();
        delta.apply(&mut globals);
        exchanges.push(exchange);
    }
    exchanges
}

#[tokio::test]
async fn token_from_login_response_is_visible_to_request_in_another_file() {
    let (addr, server) = serve(2, "secret-token").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "orders.http", &format!("GET http://{addr}/orders\nAuthorization: Bearer {{{{token}}}}\n"));
    write(
        dir.path(),
        "auth.http",
        &format!(
            "# @name login\nGET http://{addr}/login\n\n> {{%\nclient.global.set(\"token\", response.body);\n%}}\n\n###\nrun ./orders.http\n"
        ),
    );
    let caller = write(dir.path(), "run.http", "run ./auth.http\n");
    let steps = ide_http::resolve_run(Some(&caller), "run ./auth.http\n", 0, Some(dir.path())).unwrap();
    assert_eq!(steps.len(), 2);
    let exchanges = run_steps(&steps, dir.path(), &caller, None).await;
    assert!(exchanges.iter().all(|exchange| exchange.response.as_ref().is_some_and(|response| response.status == 200)));
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/login"), "{}", reqs[0]);
    assert!(reqs[1].to_ascii_lowercase().contains("authorization: bearer secret-token"), "{}", reqs[1]);
}

#[tokio::test]
async fn file_variable_of_auth_http_is_not_visible_in_orders_http() {
    let (addr, server) = serve(2, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "orders.http", &format!("@secret = local\nGET http://{addr}/orders\nX-Secret: {{{{secret}}}}\n"));
    write(
        dir.path(),
        "auth.http",
        &format!("@secret = s1\nGET http://{addr}/auth\nX-Secret: {{{{secret}}}}\n\n###\nrun ./orders.http\n"),
    );
    let caller = write(dir.path(), "run.http", "run ./auth.http\n");
    let steps = ide_http::resolve_run(Some(&caller), "run ./auth.http\n", 0, Some(dir.path())).unwrap();
    run_steps(&steps, dir.path(), &caller, None).await;
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].to_ascii_lowercase().contains("x-secret: s1"), "{}", reqs[0]);
    assert!(reqs[1].to_ascii_lowercase().contains("x-secret: local"), "{}", reqs[1]);
    assert!(!reqs[1].contains("s1"), "{}", reqs[1]);
}

#[tokio::test]
async fn host_from_auth_http_applies_to_login_request_without_environment() {
    let (addr, server) = serve(1, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "http-client.env.json", r#"{"$shared":{"host":"shared.test"}}"#);
    write(dir.path(), "auth.http", &format!("@host = auth.test\n# @name login\nGET http://{addr}/{{{{host}}}}\n"));
    let caller = write(dir.path(), "orders.http", "import ./auth.http\nrun #login\n");
    let steps = ide_http::resolve_run(Some(&caller), "import ./auth.http\nrun #login\n", 0, Some(dir.path())).unwrap();
    run_steps(&steps, dir.path(), &caller, None).await;
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/auth.test"), "{}", reqs[0]);
    assert!(!reqs[0].contains("shared.test"), "{}", reqs[0]);
}

#[tokio::test]
async fn environment_host_overrides_host_from_auth_http() {
    let (addr, server) = serve(1, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "http-client.env.json", r#"{"dev":{"host":"env.test"}}"#);
    write(dir.path(), "auth.http", &format!("@host = auth.test\n# @name login\nGET http://{addr}/{{{{host}}}}\n"));
    let caller = write(dir.path(), "orders.http", "import ./auth.http\nrun #login\n");
    let steps = ide_http::resolve_run(Some(&caller), "import ./auth.http\nrun #login\n", 0, Some(dir.path())).unwrap();
    run_steps(&steps, dir.path(), &caller, Some("dev")).await;
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/env.test"), "{}", reqs[0]);
    assert!(!reqs[0].contains("auth.test"), "{}", reqs[0]);
}

#[tokio::test]
async fn host_override_reaches_test_server() {
    let (addr, server) = serve(1, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "auth.http", &format!("@host = file.test\nGET http://{addr}/{{{{host}}}}\n"));
    let caller = write(dir.path(), "orders.http", "run ./auth.http (@host=override.test)\n");
    let steps =
        ide_http::resolve_run(Some(&caller), "run ./auth.http (@host=override.test)\n", 0, Some(dir.path())).unwrap();
    run_steps(&steps, dir.path(), &caller, None).await;
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/override.test"), "{}", reqs[0]);
    assert!(!reqs[0].contains("file.test"), "{}", reqs[0]);
}

#[tokio::test]
async fn environment_next_to_caller_file_sets_step_host() {
    let (addr, server) = serve(1, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "http-client.env.json", r#"{"dev":{"host":"caller.test"}}"#);
    write(dir.path(), "sub/http-client.env.json", r#"{"dev":{"host":"step.test"}}"#);
    write(dir.path(), "sub/leaf.http", &format!("GET http://{addr}/{{{{host}}}}\n"));
    let caller = write(dir.path(), "orders.http", "run ./sub/leaf.http\n");
    let steps = ide_http::resolve_run(Some(&caller), "run ./sub/leaf.http\n", 0, Some(dir.path())).unwrap();
    run_steps(&steps, dir.path(), &caller, Some("dev")).await;
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/caller.test"), "{}", reqs[0]);
    assert!(!reqs[0].contains("step.test"), "{}", reqs[0]);
}

#[tokio::test]
async fn resolution_error_opens_no_server_connections() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let err = message(resolve(dir.path(), "orders.http", "run ./missing.http\n", 0));
    assert!(err.contains("not found"), "{err}");
    let accepted = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
    assert!(accepted.is_err(), "resolve_run opened a connection");
}

#[tokio::test]
async fn script_in_run_step_sees_starting_file_environment_and_override() {
    let (addr, server) = serve(1, "ok").await;
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "http-client.env.json", r#"{"dev":{"secret":"s1","host":"from-env"}}"#);
    write(dir.path(), "sub/http-client.env.json", r#"{"dev":{"secret":"other","host":"from-step"}}"#);
    write(
        dir.path(),
        "sub/auth.http",
        &format!(
            "< {{%\nclient.log(\"env:\" + request.environment.get(\"secret\"));\nclient.log(\"host:\" + request.environment.get(\"host\"));\nclient.log(\"url:\" + request.url.tryGetSubstituted());\n%}}\nGET http://{addr}/{{{{host}}}}\n"
        ),
    );
    let caller = write(dir.path(), "orders.http", "run ./sub/auth.http (@host=x.test)\n");
    let steps =
        ide_http::resolve_run(Some(&caller), "run ./sub/auth.http (@host=x.test)\n", 0, Some(dir.path())).unwrap();
    let exchanges = run_steps(&steps, dir.path(), &caller, Some("dev")).await;
    let logs = exchanges[0].pre_script.as_ref().expect("pre-request logs").logs.clone();
    assert!(logs.iter().any(|line| line == "env:s1"), "{logs:?}");
    assert!(logs.iter().any(|line| line == "host:from-env"), "{logs:?}");
    assert!(logs.iter().any(|line| line.contains("url:") && line.contains("x.test")), "{logs:?}");
    assert!(logs.iter().all(|line| !line.contains("from-step") && !line.contains("other")), "{logs:?}");
    let reqs = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert!(reqs[0].contains("/x.test"), "{}", reqs[0]);
}

#[cfg(unix)]
#[test]
fn a_link_followed_by_dot_dot_cannot_read_outside_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(root.join("sub/dir")).unwrap();
    write(&root, "sub/auth.http", "GET https://example.test/inside\n");
    write(tmp.path(), "outside.http", "# @name x\nGET https://example.test/outside\n");
    std::os::unix::fs::symlink("sub/dir", root.join("link")).unwrap();
    std::os::unix::fs::symlink("../outside.http", root.join("auth.http")).unwrap();
    for text in ["run link/../auth.http\n", "import link/../auth.http\nrun #x\n"] {
        let err = message(resolve(&root, "orders.http", text, 0));
        assert!(err.contains("`link/../auth.http` is outside the project"), "{err}");
    }
}

#[test]
fn run_expansion_is_bounded_in_width_and_text() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "many.http", &"GET https://example.test/x\n###\n".repeat(1001));
    let err = message(resolve(dir.path(), "orders.http", "run ./many.http\n", 0));
    assert!(err.contains("1000 requests") && !err.contains("64 MB"), "{err}");
    // No request at all: the `run` lines themselves multiply.
    write(dir.path(), "c.http", "");
    write(dir.path(), "b.http", &"run ./c.http\n".repeat(40));
    write(dir.path(), "a.http", &"run ./b.http\n".repeat(40));
    let err = message(resolve(dir.path(), "orders.http", "run ./a.http\n", 0));
    assert!(err.contains("expands to too much"), "{err}");
    let big = format!("{}{}", "# padding\n".repeat(20_000), "GET https://example.test/x\n###\n".repeat(400));
    write(dir.path(), "big.http", &big);
    let err = message(resolve(dir.path(), "orders.http", "run ./big.http\n", 0));
    assert!(err.contains("64 MB") && !err.contains("1000 requests"), "{err}");
}

#[test]
fn an_import_below_a_request_line_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    for text in [
        "###\n# @name login\nGET https://example.test/login\nimport ./missing.http\n###\nrun #login\n",
        "###\n# @name login\nGET https://example.test/login\n\nimport ./missing.http\n###\nrun #login\n",
    ] {
        let line = text.lines().position(|line| line.starts_with("import")).unwrap() + 1;
        let index = 1;
        let err = message(resolve(dir.path(), "orders.http", text, index));
        assert!(err.contains("top of the file"), "{err}");
        assert!(err.contains(&format!("(orders.http, line {line})")), "{err}");
    }
}

#[test]
fn resolution_errors_name_the_file_the_line_and_the_chain() {
    let dir = tempfile::tempdir().unwrap();
    let error = |text: &str| message(resolve(dir.path(), "orders.http", text, 0));
    let err = error("run ./missing.http\n");
    assert!(err.contains("`./missing.http` not found (orders.http, line 1)"), "{err}");
    let err = error("run #logn\n");
    assert!(err.contains("`logn` was not found (orders.http, line 1)"), "{err}");

    write(dir.path(), "a/auth.http", "### login\nGET https://example.test/a\n");
    write(dir.path(), "b/auth.http", "### login\nGET https://example.test/b\n");
    let err = error("run #login\nimport a/auth.http\nimport b/auth.http\n");
    assert!(err.contains("a/auth.http:2, b/auth.http:2"), "{err}");
    assert!(err.contains("(orders.http, line 1)"), "{err}");

    write(dir.path(), "loop/b.http", "\nrun ../orders.http\n");
    let err = error("run loop/b.http\n");
    assert!(err.contains("run cycle: orders.http, loop/b.http, orders.http (loop/b.http, line 2)"), "{err}");

    write(dir.path(), "nested.http", "\n\nrun ./gone.http\n");
    let err = error("run ./nested.http\n");
    assert!(err.contains("`./gone.http` not found (nested.http, line 3)"), "{err}");
}

/// The values `run` sends, without a network: each step prepared as the step loop prepares it.
fn prepared_urls(dir: &Path, text: &str, globals: &[(&str, &str)]) -> Vec<String> {
    let globals: HashMap<String, String> = globals.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let steps = resolve(dir, "orders.http", text, 0).unwrap();
    steps
        .iter()
        .map(|step| {
            let file = PathBuf::from(step.file.to_string_lossy().as_ref());
            let mut input = RunInput::new(&step.text, step.index, Some(&file), Some(dir), None);
            input.overrides = &step.overrides;
            ide_http::prepare(&input, &globals).unwrap().url
        })
        .collect()
}

#[test]
fn step_variables_without_an_environment() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "http-client.env.json", r#"{"$shared":{"host":"shared.test"}}"#);
    write(dir.path(), "auth.http", "@host = auth.test\n### Get token\nGET https://{{host}}/t\n");
    let text = "import auth.http\nrun #Get token\n";
    assert_eq!(prepared_urls(dir.path(), text, &[]), ["https://auth.test/t"]);
    let text = "import auth.http\nrun #Get token (@host=b.test)\n";
    assert_eq!(prepared_urls(dir.path(), text, &[("host", "a.test")]), ["https://b.test/t"]);
}

#[test]
fn a_slash_name_tag_is_found_and_its_script_runs_in_the_step() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "auth.http",
        "< {% request.variables.set(\"a\", \"1\"); %}\n// @name login\nGET https://example.test/?a={{a}}\n",
    );
    let text = "import auth.http\nrun #login\n";
    assert_eq!(prepared_urls(dir.path(), text, &[]), ["https://example.test/?a=1"]);
}

#[test]
fn overrides_count_against_the_size_of_a_run() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "a.http", &"###\nGET https://example.test/a\n".repeat(100));
    let text = format!("run ./a.http (@x={})\n", "v".repeat(700_000));
    let err = message(resolve(dir.path(), "orders.http", &text, 0));
    assert!(err.contains("expands to too much"), "{err}");
}

#[test]
fn imports_together_are_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let filler = format!("# {}\n", "x".repeat(33 << 20));
    write(dir.path(), "a.http", &filler);
    write(dir.path(), "b.http", &filler);
    let err = message(resolve(dir.path(), "orders.http", "import ./a.http\nimport ./b.http\n\nrun #x\n", 0));
    assert!(err.contains("expands to too much"), "{err}");
    assert!(err.contains("orders.http, line 4"), "{err}");
}

#[test]
fn an_ambiguous_name_lists_a_bounded_number_of_places() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "a.http", &"### x\nGET https://example.test/a\n".repeat(500));
    let err = message(resolve(dir.path(), "orders.http", "import ./a.http\nrun #x\n", 0));
    assert!(err.contains("ambiguous"), "{err}");
    assert_eq!(err.matches("a.http:").count(), 20, "{err}");
}

#[test]
fn a_run_in_a_file_outside_the_project_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let text = "run #x\n### x\nGET https://example.test/\n";
    let file = write(dir.path(), "outside.http", text);
    let err = message(ide_http::resolve_run(Some(&file), text, 0, Some(&project)));
    assert!(err.contains("outside the project"), "{err}");
}

#[test]
fn errors_name_the_run_line_and_the_broken_file() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "a.http", &"###\nGET https://example.test/a\n".repeat(1001));
    let err = message(resolve(dir.path(), "orders.http", "\n\nrun ./a.http\n", 0));
    assert!(err.contains("(orders.http, line 3)"), "{err}");
    write(dir.path(), "bad.http", "< {% client.log(1) %}\n");
    let err = message(resolve(dir.path(), "orders.http", "import ./bad.http\n\nrun #x\n", 0));
    assert!(err.contains("bad.http: pre-request script has no request"), "{err}");
    assert!(err.contains("(orders.http, line 3)"), "{err}");
}

#[test]
fn run_counts_intermediate_files_and_imports_together() {
    let dir = tempfile::tempdir().unwrap();
    let filler = format!("# {}\n", "x".repeat(22 << 20));
    write(dir.path(), "b.http", &format!("{filler}run c.http"));
    write(dir.path(), "c.http", &format!("{filler}import other.http\nrun d.http"));
    write(dir.path(), "other.http", &filler);
    write(dir.path(), "d.http", "GET /");
    let err = message(resolve(dir.path(), "a.http", "run b.http", 0));
    assert!(err.contains("expands to too much"), "{err}");
}

#[test]
fn cancelled_expansion_stops_before_resolution() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "caller.http", "run missing.http");
    let err =
        ide_http::resolve_run_cancellable(Some(&path), "run missing.http", 0, Some(dir.path()), &cancel).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

#[test]
fn repeated_imports_release_unused_text_but_count_retained_steps() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "large.http", &format!("# {}\n### big\nGET /big", "x".repeat(17 << 20)));
    write(dir.path(), "small.http", "### small\nGET /small");
    let caller = |name: &str| format!("import large.http\nimport small.http\n{}", format!("run #{name}\n").repeat(4));
    write(dir.path(), "b.http", &caller("small"));
    assert_eq!(resolve(dir.path(), "a.http", "run b.http", 0).unwrap().len(), 4);
    write(dir.path(), "b.http", &caller("big"));
    assert!(message(resolve(dir.path(), "a.http", "run b.http", 0)).contains("expands to too much"));
}

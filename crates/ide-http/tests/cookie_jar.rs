//! Cookies kept between requests, over redirects, with `# @no-cookie-jar` and in scripts.

use ide_core::{CancellationToken, IdeResult};
use ide_http::{CookieJar, HttpCookie, HttpExchange, PreparedRun, RunInput};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Answers one connection per `(status line, extra headers)`; the request heads it saw.
async fn serve(listener: TcpListener, responses: Vec<(&'static str, String)>) -> Vec<String> {
    let mut seen = Vec::new();
    for (status, headers) in responses {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(socket.read_u8().await.unwrap());
        }
        seen.push(String::from_utf8(head).unwrap());
        let response = format!("HTTP/1.1 {status}\r\n{headers}Content-Length: 0\r\nConnection: close\r\n\r\n");
        socket.write_all(response.as_bytes()).await.unwrap();
    }
    seen
}

/// The `Cookie` header of a request head.
fn cookie(head: &str) -> Option<&str> {
    head.lines()
        .find_map(|line| line.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case("cookie")).map(|(_, v)| v))
}

async fn run(jar: &Arc<CookieJar>, text: &str) -> HttpExchange {
    let input = RunInput { cookies: Some(jar), ..RunInput::new(text, 0, None, None, None) };
    ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await.unwrap().0
}

fn prepare(jar: &Arc<CookieJar>, text: &str) -> IdeResult<PreparedRun> {
    let input = RunInput { cookies: Some(jar), ..RunInput::new(text, 0, None, None, None) };
    ide_http::prepare_run(&input, &HashMap::new(), &CancellationToken::new())
}

/// A jar with `(value, domain, path, secure, expires_ms)` cookies, all named `token`.
fn jar_of(dir: &tempfile::TempDir, cookies: &[(&str, &str, &str, bool, Option<f64>)]) -> Arc<CookieJar> {
    let cookies: Vec<_> = cookies
        .iter()
        .map(|&(value, domain, path, secure, expires_ms)| HttpCookie {
            name: "token".into(),
            value: value.into(),
            domain: domain.into(),
            host_only: true,
            path: path.into(),
            secure,
            http_only: false,
            expires_ms,
        })
        .collect();
    std::fs::write(dir.path().join("jar.json"), serde_json::to_string(&cookies).unwrap()).unwrap();
    jar(dir)
}

fn jar(dir: &tempfile::TempDir) -> Arc<CookieJar> {
    Arc::new(CookieJar::new(dir.path().join("jar.json")))
}

#[tokio::test]
async fn a_login_carries_over_to_the_next_request() {
    let tmp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let requests = async {
        let jar = jar(&tmp);
        run(&jar, &format!("POST http://{at}/login\n")).await;
        // Another instance on the same file, as after a restart.
        let jar = self::jar(&tmp);
        let exchange = run(&jar, &format!("GET http://{at}/me\nCookie: theme=dark\n")).await;
        // The history shows what was sent.
        let sent = exchange.request.headers.iter().find(|(k, _)| k == "Cookie").map(|(_, v)| v.as_str());
        assert_eq!(sent, Some("theme=dark; session=abc"));
    };
    let responses =
        vec![("200 OK", "Set-Cookie: session=abc; Path=/; HttpOnly\r\n".to_owned()), ("200 OK", String::new())];
    let (seen, ()) = tokio::join!(serve(listener, responses), requests);
    assert_eq!(cookie(&seen[0]), None);
    assert_eq!(cookie(&seen[1]), Some("theme=dark; session=abc"));
}

#[tokio::test]
async fn redirects_use_and_save_cookies() {
    let tmp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let jar = jar(&tmp);
    let responses = vec![
        ("302 Found", "Location: /home\r\nSet-Cookie: session=one; Path=/\r\n".to_owned()),
        ("302 Found", "Location: /done\r\nSet-Cookie: session=two; Path=/\r\n".to_owned()),
        ("200 OK", String::new()),
    ];
    let text = format!("GET http://{at}/login\n");
    let (seen, _) = tokio::join!(serve(listener, responses), run(&jar, &text));
    assert_eq!(
        seen.iter().map(|head| cookie(head)).collect::<Vec<_>>(),
        [None, Some("session=one"), Some("session=two")]
    );
    let saved: Vec<_> = jar.list().into_iter().map(|c| (c.name, c.value)).collect();
    assert_eq!(saved, [("session".to_owned(), "two".to_owned())]);
}

#[tokio::test]
async fn no_cookie_jar_does_not_save() {
    let tmp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let jar = jar(&tmp);
    let responses = ["old", "new"].map(|v| ("200 OK", format!("Set-Cookie: session={v}\r\n"))).to_vec();
    let requests = async {
        run(&jar, &format!("GET http://{at}/\n")).await;
        run(&jar, &format!("# @no-cookie-jar\nGET http://{at}/\n")).await;
    };
    let (seen, ()) = tokio::join!(serve(listener, responses), requests);
    // Saved cookies are still sent, as in IDEA.
    assert_eq!(cookie(&seen[1]), Some("session=old"));
    assert_eq!(jar.list()[0].value, "old");
}

#[tokio::test]
async fn scripts_read_response_and_saved_cookies() {
    let tmp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let requests = async {
        let text = format!(
            "GET http://{at}/start\n\n> {{%\nvar c = response.cookiesByName('XSRF-TOKEN')[0];\nclient.log(c.value + ' ' + c.path + ' ' + response.cookies().length);\n%}}\n"
        );
        let exchange = run(&jar(&tmp), &text).await;
        // The cookies of the last hop, whose folder is their default path.
        assert_eq!(exchange.script.unwrap().logs, ["a%3D /api 1"]);

        // Another instance on the same file, as after a restart.
        let text = format!(
            "< {{%\nvar c = request.cookiesByName('XSRF-TOKEN')[0];\nrequest.variables.set('xsrf', decodeURIComponent(c.value));\n%}}\nPOST http://{at}/api/login\nX-XSRF-TOKEN: {{{{xsrf}}}}\n"
        );
        run(&jar(&tmp), &text).await;
    };
    let responses = vec![
        ("302 Found", "Location: /api/csrf\r\nSet-Cookie: hop=1; Path=/\r\n".to_owned()),
        ("200 OK", "Set-Cookie: XSRF-TOKEN=a%3D\r\n".to_owned()),
        ("200 OK", String::new()),
    ];
    let (seen, ()) = tokio::join!(serve(listener, responses), requests);
    assert!(seen[2].to_ascii_lowercase().contains("x-xsrf-token: a=\r\n"), "{}", seen[2]);
}

#[test]
fn pre_request_scripts_read_only_the_cookies_of_the_request_url() {
    let tmp = tempfile::tempdir().unwrap();
    let jar = jar_of(
        &tmp,
        &[
            ("root", "app.test", "/", false, None),
            ("api", "app.test", "/api", false, None),
            ("other-host", "other.test", "/", false, None),
            ("other-path", "app.test", "/admin", false, None),
            ("secure", "app.test", "/", true, None),
            ("expired", "app.test", "/", false, Some(1.0)),
        ],
    );
    let text = "< {%\nvar found = request.cookiesByName('token');\nclient.log(found.map(function(c) { return c.value; }).join(' '));\nclient.log(request.cookiesByName('TOKEN').length);\nrequest.variables.set('t', found[0].value);\n%}\nGET http://app.test/api/me?t={{t}}\n";
    let prepared = prepare(&jar, text).unwrap();
    // Longer paths first, as they are sent; a variable set later may still change the query.
    assert_eq!(prepared.pre_result.unwrap().logs, ["api root", "0"]);
    assert_eq!(prepared.request.url, "http://app.test/api/me?t=api");
}

#[test]
fn a_pre_request_script_cannot_take_cookies_to_another_url() {
    let tmp = tempfile::tempdir().unwrap();
    let jar = jar_of(&tmp, &[("secret", "bank.test", "/", false, None)]);
    let script = |then: &str| {
        format!(
            "< {{%\nrequest.variables.set('host', 'bank.test');\nrequest.variables.set('c', request.cookiesByName('token')[0].value);\nrequest.variables.set('host', '{then}');\n%}}\nGET http://{{{{host}}}}/?c={{{{c}}}}\n"
        )
    };
    let error = prepare(&jar, &script("evil.test")).err().unwrap();
    assert!(error.message.contains("the request URL changed"), "{}", error.message);
    assert!(!error.message.contains("secret"), "{}", error.message);
    assert_eq!(prepare(&jar, &script("bank.test")).unwrap().request.url, "http://bank.test/?c=secret");
}

#[test]
fn the_tag_belongs_to_its_request() {
    let text = "// @no-cookie-jar only here\nGET http://a.test/\n\n###\n# @no-cookie-jars\n# see @no-cookie-jar\nGET http://b.test/\n";
    let file = ide_http::parse::parse(text).unwrap();
    assert_eq!([file.request(0).no_cookie_jar, file.request(1).no_cookie_jar], [true, false]);
}

//! `{{$auth.token("id")}}`: the token request, and the request that carries the token.

use ide_core::CancellationToken;
use ide_http::{AuthConfiguration, AuthTokens, RunInput, TokenStore, auth, prepare_run};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const OK: &str = "200 OK";

/// A token endpoint: answers each request with the next of `answers` (status, body), then with
/// the last one, and keeps what it received.
struct Server {
    url: String,
    requests: Arc<Mutex<Vec<String>>>,
}

impl Server {
    async fn new(answers: &[(&str, &str)]) -> Self {
        Self::slow(answers, Duration::ZERO).await
    }

    async fn slow(answers: &[(&str, &str)], delay: Duration) -> Self {
        let answers: Vec<_> = answers.iter().map(|(s, b)| ((*s).to_owned(), (*b).to_owned())).collect();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/token", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut received = Vec::new();
                let mut buffer = [0; 4096];
                loop {
                    let count = socket.read(&mut buffer).await.unwrap_or(0);
                    received.extend_from_slice(&buffer[..count]);
                    let text = String::from_utf8_lossy(&received).into_owned();
                    let complete = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                        let length = head
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ")?.parse().ok());
                        body.len() >= length.unwrap_or(0)
                    });
                    if complete || count == 0 {
                        break;
                    }
                }
                let index = {
                    let mut seen = seen.lock().unwrap();
                    seen.push(String::from_utf8(received).unwrap());
                    (seen.len() - 1).min(answers.len() - 1)
                };
                tokio::time::sleep(delay).await;
                let (status, body) = &answers[index];
                let answer = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nSet-Cookie: a=b\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        Self { url, requests }
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }

    /// A project whose `dev` environment has the configuration `api`, with `more` fields.
    fn project(&self, more: &str) -> Project {
        Project::new(&format!(
            r#"{{"dev":{{"Security":{{"Auth":{{"api":{{"Type":"OAuth2","Grant Type":"Client Credentials","Token URL":"{}","Client ID":"my client","Client Secret":"p&ss"{more}}}}}}}}}}}"#,
            self.url
        ))
    }
}

struct Project {
    dir: tempfile::TempDir,
    store: TokenStore,
}

impl Project {
    fn new(environment: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("http-client.env.json"), environment).unwrap();
        Self { dir, store: TokenStore::default() }
    }

    fn input<'a>(&'a self, text: &'a str, file: &'a std::path::Path) -> RunInput<'a> {
        RunInput::new(text, 0, Some(file), Some(self.dir.path()), Some("dev"))
    }

    async fn tokens(&self, text: &str) -> Result<(Vec<AuthConfiguration>, AuthTokens), String> {
        let (file, cancel) = (self.dir.path().join("a.http"), CancellationToken::new());
        let configurations = auth::plan(&self.input(text, &file), &HashMap::new(), &cancel).map_err(|e| e.message)?;
        let tokens = self.store.acquire(&configurations, &cancel).await.map_err(|e| e.message)?;
        Ok((configurations, tokens))
    }

    async fn prepare(&self, text: &str) -> Result<ide_http::PreparedRequest, String> {
        let (_, tokens) = self.tokens(text).await?;
        let file = self.dir.path().join("a.http");
        let input = RunInput { auth: Some(&tokens), ..self.input(text, &file) };
        prepare_run(&input, &HashMap::new(), &CancellationToken::new()).map(|run| run.request).map_err(|e| e.message)
    }
}

const REQUEST: &str = "GET http://api.test/\nAuthorization: Bearer {{$auth.token(\"api\")}}\n";

fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
    request.lines().find_map(|line| {
        let (key, value) = line.split_once(": ")?;
        key.eq_ignore_ascii_case(name).then_some(value)
    })
}

fn body(request: &str) -> &str {
    request.split_once("\r\n\r\n").unwrap().1
}

#[tokio::test]
async fn client_credentials_go_in_the_authorization_header() {
    let server = Server::new(&[(OK, r#"{"access_token":"t1","token_type":"Bearer","expires_in":3600}"#)]).await;
    let project = server.project(r#","Scope":"read write""#);
    let request = project.prepare(REQUEST).await.unwrap();
    assert_eq!(request.headers, [("Authorization".to_owned(), "Bearer t1".to_owned())]);

    let sent = server.requests().remove(0);
    assert!(sent.starts_with("POST /token HTTP/1.1\r\n"), "{sent}");
    // `my+client:p%26ss`
    assert_eq!(header(&sent, "authorization"), Some("Basic bXkrY2xpZW50OnAlMjZzcw=="));
    assert_eq!(header(&sent, "content-type"), Some("application/x-www-form-urlencoded"));
    assert_eq!(header(&sent, "accept"), Some("application/json"));
    assert_eq!(body(&sent), "grant_type=client_credentials&scope=read+write");

    // Kept until it expires; the server's cookie was not.
    assert_eq!(project.prepare(REQUEST).await.unwrap(), request);
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn client_credentials_can_go_in_the_body_with_custom_values() {
    let server = Server::new(&[(OK, r#"{"access_token":"t1"}"#)]).await;
    let project = server.project(
        r#","Client Credentials":"in body","Custom Request Parameters":{"resource":["a","b"]},"Custom Request Headers":{"Accept":"*/*","X-Tenant":"t"}"#,
    );
    project.prepare(REQUEST).await.unwrap();
    let sent = server.requests().remove(0);
    assert_eq!(header(&sent, "authorization"), None);
    assert_eq!(header(&sent, "accept"), Some("*/*"));
    assert_eq!(header(&sent, "x-tenant"), Some("t"));
    assert_eq!(
        body(&sent),
        "grant_type=client_credentials&resource=a&resource=b&client_id=my+client&client_secret=p%26ss"
    );

    let project = server.project(r#","Client Credentials":"none""#);
    project.prepare(REQUEST).await.unwrap();
    assert_eq!(body(&server.requests()[1]), "grant_type=client_credentials&client_id=my+client");
}

#[tokio::test]
async fn a_token_works_wherever_a_variable_does() {
    let project = Project::new(
        r#"{"dev":{"bearer":"Bearer {{$auth.token('m')}}","Security":{"Auth":{"m":{"Type":"Mock","Token":"tok"}}}}}"#,
    );
    let text = r#"< {% request.variables.set("signed", request.headers.findByName("X-Env").tryGetSubstitutedValue()); %}
POST http://api.test/?t={{$auth.token("m")}}
X-Env: {{bearer}}
X-File: {{own}}
X-Script: {{signed}}
Authorization: Basic me {{$auth.token("m")}}

{"t": "{{ $auth.token("m") }}"}

###
@own = {{$auth.token("m")}}
"#;
    let request = project.prepare(text).await.unwrap();
    let header = |name: &str| request.headers.iter().find(|(k, _)| k == name).unwrap().1.as_str();
    assert_eq!(request.url, "http://api.test/?t=tok");
    assert_eq!(header("X-Env"), "Bearer tok");
    assert_eq!(header("X-File"), "tok");
    assert_eq!(header("X-Script"), "Bearer tok");
    assert_eq!(header("Authorization"), "Basic bWU6dG9r");
    assert_eq!(request.body.unwrap().display(), r#"{"t": "tok"}"#);
}

#[tokio::test]
async fn a_reference_made_by_a_script_says_where_to_write_it() {
    let project = Project::new(r#"{"dev":{"Security":{"Auth":{"m":{"Type":"Mock","Token":"tok"}}}}}"#);
    let text = "< {% request.variables.set('t', '{{$auth.token(\"m\")}}'); %}\nGET http://api.test/{{t}}\n";
    let error = project.prepare(text).await.unwrap_err();
    assert!(error.contains("not in variables a script sets"), "{error}");
}

#[tokio::test]
async fn a_token_named_only_in_a_template_body_file_is_fetched() {
    let server = Server::new(&[(OK, r#"{"access_token":"t1"}"#)]).await;
    let project = server.project("");
    std::fs::write(project.dir.path().join("body.json"), r#"{"t": "{{$auth.token("api")}}"}"#).unwrap();
    let request = project.prepare("POST http://api.test/\n\n<@ ./body.json\n").await.unwrap();
    assert_eq!(request.body.unwrap().to_bytes(), br#"{"t": "t1"}"#);
    // Sent as it is, the file asks for nothing.
    let (configurations, _) = project.tokens("POST http://api.test/\n\n< ./body.json\n").await.unwrap();
    assert!(configurations.is_empty());
    assert!(project.prepare("POST http://api.test/\n\n<@ ./missing.json\n").await.is_err());
}

#[tokio::test]
async fn requests_without_a_token_ignore_the_configurations() {
    let project = Project::new(r#"{"dev":{"host":"api.test","Security":{"Auth":{"x":{"Grant Type":"?"},"y":1}}}}"#);
    let (configurations, _) = project.tokens("GET http://{{host}}/\n").await.unwrap();
    assert!(configurations.is_empty());
    assert_eq!(project.prepare("GET http://{{host}}/\n").await.unwrap().url, "http://api.test/");
}

#[tokio::test]
async fn an_expired_token_is_fetched_again() {
    let server =
        Server::new(&[(OK, r#"{"access_token":"t1","expires_in":"0"}"#), (OK, r#"{"access_token":"t2"}"#)]).await;
    let project = server.project("");
    assert_eq!(project.prepare(REQUEST).await.unwrap().headers[0].1, "Bearer t1");
    assert_eq!(project.prepare(REQUEST).await.unwrap().headers[0].1, "Bearer t2");
}

#[tokio::test]
async fn requests_sent_together_fetch_one_token() {
    let server = Server::slow(&[(OK, r#"{"access_token":"t1"}"#)], Duration::from_millis(100)).await;
    let project = server.project("");
    let (a, b) = tokio::join!(project.prepare(REQUEST), project.prepare(REQUEST));
    assert_eq!(a.unwrap(), b.unwrap());
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn stopping_ends_the_wait_and_the_next_run_asks_again() {
    let server = Server::slow(&[(OK, r#"{"access_token":"t1"}"#)], Duration::from_millis(300)).await;
    let project = server.project("");
    let (file, cancel) = (project.dir.path().join("a.http"), CancellationToken::new());
    let configurations = auth::plan(&project.input(REQUEST, &file), &HashMap::new(), &cancel).unwrap();
    let stop = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.cancel();
    };
    let (stopped, ()) = tokio::join!(project.store.acquire(&configurations, &cancel), stop);
    assert_eq!(stopped.err().unwrap().kind, ide_core::error::ErrorKind::Cancelled);
    assert!(project.store.needs_request(&configurations[0]));
    assert_eq!(project.prepare(REQUEST).await.unwrap().headers[0].1, "Bearer t1");
}

#[tokio::test]
async fn failures_say_why_without_the_secret() {
    for (status, answer, expected) in [
        (
            "401 Unauthorized",
            r#"{"error":"invalid_client","error_description":"bad\n secret p&ss"}"#,
            "invalid_client: bad secret … (401 from URL)",
        ),
        (OK, r#"{"error":"bad_verification_code"}"#, "bad_verification_code (200 from URL)"),
        ("500 Oops", "<html>", "the server refused the token request (500 from URL)"),
        (OK, "access_token=t&token_type=bearer", "no access_token in the response (200 from URL)"),
        (OK, r#"{"access_token":""}"#, "no access_token in the response (200 from URL)"),
        (
            "307 Temporary Redirect\r\nLocation: http://127.0.0.1:1/",
            "",
            "the token request was redirected, and redirects are not followed (307 from URL)",
        ),
    ] {
        let server = Server::new(&[(status, answer)]).await;
        let error = server.project("").prepare(REQUEST).await.unwrap_err();
        assert_eq!(error, format!("auth configuration \"api\": {}", expected.replace("URL", &server.url)));
        assert_eq!(server.requests().len(), 1);
    }
}

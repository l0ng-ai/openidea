//! `{{$auth.token("id")}}`: the sign-in, the token request and the request that carries the token.

use ide_core::CancellationToken;
use ide_http::{
    AuthConfiguration, AuthTokens, HttpResponse, HttpSignIn, HttpSignInAnswer, RunInput, TokenStore, auth, prepare_run,
};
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
        let tokens = self.store.acquire(&configurations, None, &cancel).await.map_err(|e| e.message)?;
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
    let (stopped, ()) = tokio::join!(project.store.acquire(&configurations, None, &cancel), stop);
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

/// A project whose `dev` environment has the configuration `api`, which signs a user in.
fn sign_in_project(server: &Server, more: &str) -> Project {
    Project::new(&format!(
        r#"{{"dev":{{"Security":{{"Auth":{{"api":{{"Grant Type":"Authorization Code","Auth URL":"https://a.test/authorize?tenant=1","Token URL":"{}","Client ID":"my client","Scope":"openid api"{more}}}}}}}}}}}"#,
        server.url
    ))
}

const REDIRECT: &str = "http://127.0.0.1:5000/callback";

fn returned(query: String) -> HttpSignInAnswer {
    HttpSignInAnswer::Returned { redirect_uri: REDIRECT.into(), query }
}

impl Project {
    /// The tokens for `text`, with `user` answering the sign-ins; how many there were.
    async fn signed_in(
        &self,
        text: &str,
        user: impl Fn(&HttpSignIn) -> HttpSignInAnswer + Send + Sync,
    ) -> (Result<(Vec<AuthConfiguration>, AuthTokens), String>, usize) {
        let (file, cancel) = (self.dir.path().join("a.http"), CancellationToken::new());
        let configurations = auth::plan(&self.input(text, &file), &HashMap::new(), &cancel).unwrap();
        let shown = Mutex::new(0);
        let show = |sign_in: HttpSignIn| {
            *shown.lock().unwrap() += 1;
            self.store.answer(&sign_in.state, user(&sign_in)).unwrap();
        };
        let tokens = self.store.acquire(&configurations, Some(&show), &cancel).await.map_err(|e| e.message);
        let shown = *shown.lock().unwrap();
        (tokens.map(|tokens| (configurations, tokens)), shown)
    }

    /// The `Authorization` that `text` is sent with, and the number of sign-ins.
    async fn authorization(&self, text: &str) -> (String, usize) {
        let (tokens, shown) = self.signed_in(text, |s| returned(format!("code=c1&state={}", s.state))).await;
        let (_, tokens) = tokens.unwrap();
        let file = self.dir.path().join("a.http");
        let input = RunInput { auth: Some(&tokens), ..self.input(text, &file) };
        let run = prepare_run(&input, &HashMap::new(), &CancellationToken::new()).unwrap();
        (run.request.headers[0].1.clone(), shown)
    }

    /// The API refuses the kept token.
    async fn refuse(&self) {
        let (tokens, shown) = self.signed_in(REQUEST, |_| unreachable!()).await;
        assert_eq!(shown, 0);
        let (configurations, tokens) = tokens.unwrap();
        self.store.forget_refused(&configurations, &tokens, Some(&unauthorized()));
    }
}

fn unauthorized() -> HttpResponse {
    serde_json::from_value(serde_json::json!({
        "status": 401, "statusText": "", "version": "HTTP/1.1", "headers": [], "contentType": null, "redirects": [],
        "body": null, "size": 0.0, "truncated": false, "stopped": false, "ttfbMs": 0.0, "totalMs": 0.0,
    }))
    .unwrap()
}

fn query(text: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://x/?{text}")).unwrap().query_pairs().into_owned().collect()
}

#[tokio::test]
async fn a_sign_in_exchanges_the_code_with_the_proof_of_this_run() {
    let server = Server::new(&[(OK, r#"{"access_token":"t1","expires_in":3600}"#)]).await;
    let project = sign_in_project(
        &server,
        r#","Custom Request Parameters":{"prompt":{"Value":"login","Use":"In Auth Request"}}"#,
    );
    let page = Mutex::new(None);
    let (tokens, shown) = project
        .signed_in(REQUEST, |sign_in| {
            *page.lock().unwrap() = Some(sign_in.clone());
            returned(format!("code=c%2B1&state={}", sign_in.state))
        })
        .await;
    assert!(tokens.is_ok() && shown == 1);
    let page = page.into_inner().unwrap().unwrap();
    assert_eq!((page.port, page.path.as_str(), page.redirect_uri), (0, "/callback", None));
    let (address, asked) = page.url.split_once('?').unwrap();
    let asked = query(asked);
    assert_eq!(address, "https://a.test/authorize");
    let expected = [
        ("tenant", "1"),
        ("response_type", "code"),
        ("client_id", "my client"),
        ("scope", "openid api"),
        ("state", &page.state),
        ("code_challenge_method", "S256"),
        ("prompt", "login"),
    ];
    for (name, value) in expected {
        assert_eq!(asked[name], value, "{name}");
    }
    assert_eq!(asked.len(), expected.len() + 1);

    let sent = server.requests().remove(0);
    assert_eq!(header(&sent, "authorization"), None);
    let sent = query(body(&sent));
    let verifier = &sent["code_verifier"];
    assert_eq!(ide_http::oauth::challenge(verifier), asked["code_challenge"]);
    assert_eq!(sent["code"], "c+1");
    assert_eq!(sent["redirect_uri"], REDIRECT);
    assert_eq!(sent["client_id"], "my client");
    assert_eq!(sent.len(), 5, "{sent:?}");

    // Kept: no second sign-in.
    assert_eq!(project.authorization(REQUEST).await, ("Bearer t1".into(), 0));
}

#[tokio::test]
async fn the_configured_redirect_url_is_sent_as_written() {
    let server = Server::new(&[(OK, r#"{"access_token":"t1"}"#)]).await;
    let project = sign_in_project(&server, r#","Redirect URL":"http://localhost:8080/a","PKCE":false"#);
    let (tokens, _) = project
        .signed_in(REQUEST, |s| {
            assert_eq!((s.port, s.path.as_str()), (8080, "/a"));
            assert_eq!(s.redirect_uri.as_deref(), Some("http://localhost:8080/a"));
            assert!(!s.url.contains("code_challenge"), "{}", s.url);
            returned(format!("code=c1&state={}", s.state))
        })
        .await;
    tokens.unwrap_or_else(|e| panic!("{e}"));
    let sent = query(body(&server.requests()[0]));
    assert_eq!(sent["redirect_uri"], "http://localhost:8080/a");
    assert!(!sent.contains_key("code_verifier"));
}

#[tokio::test]
async fn a_sign_in_that_gives_no_code_sends_nothing() {
    let server = Server::new(&[(OK, "{}")]).await;
    let project = sign_in_project(&server, "");
    type User = fn(&HttpSignIn) -> HttpSignInAnswer;
    let cases: [(User, &str); 4] = [
        (
            |s| returned(format!("error=access_denied&error_description=The+user%0Asaid+no&state={}", s.state)),
            "the sign-in failed: access_denied: The user said no",
        ),
        (|_| returned("code=c1&state=other".into()), "the browser came back with the answer of another sign-in"),
        (|s| returned(format!("state={}", s.state)), "the sign-in gave no authorization code"),
        (|_| HttpSignInAnswer::Failed { message: "port 1 is taken".into() }, "port 1 is taken"),
    ];
    for (user, expected) in cases {
        let (tokens, _) = project.signed_in(REQUEST, user).await;
        assert_eq!(tokens.err().unwrap(), format!("auth configuration \"api\": {expected}"));
    }
    // Nobody to show the page to: an agent, or a request without a response pane.
    let error = project.tokens(REQUEST).await.err().unwrap();
    assert!(error.contains("sign in first"), "{error}");
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn stopping_ends_the_sign_in() {
    let server = Server::new(&[(OK, "{}")]).await;
    let project = sign_in_project(&server, "");
    let (file, cancel) = (project.dir.path().join("a.http"), CancellationToken::new());
    let configurations = auth::plan(&project.input(REQUEST, &file), &HashMap::new(), &cancel).unwrap();
    let state = Mutex::new(String::new());
    let show = |sign_in: HttpSignIn| {
        *state.lock().unwrap() = sign_in.state;
        cancel.cancel();
    };
    let stopped = project.store.acquire(&configurations, Some(&show), &cancel).await;
    assert_eq!(stopped.err().unwrap().kind, ide_core::error::ErrorKind::Cancelled);
    let state = state.into_inner().unwrap();
    let late = project.store.answer(&state, returned(format!("code=c1&state={state}"))).unwrap_err();
    assert!(late.message.contains("over"), "{}", late.message);
}

#[tokio::test]
async fn an_expired_token_is_refreshed_without_a_sign_in() {
    let server = Server::new(&[
        (OK, r#"{"access_token":"t1","expires_in":0,"refresh_token":"r1"}"#),
        // No new refresh token: the old one stays.
        (OK, r#"{"access_token":"t2","expires_in":0}"#),
        ("503 Busy", "{}"),
        (OK, r#"{"access_token":"t3","expires_in":0,"refresh_token":"r2"}"#),
        ("400 Bad Request", r#"{"error":"invalid_grant"}"#),
        (OK, r#"{"access_token":"t4"}"#),
    ])
    .await;
    let project = sign_in_project(&server, "");
    assert_eq!(project.authorization(REQUEST).await, ("Bearer t1".into(), 1));
    assert_eq!(project.authorization(REQUEST).await, ("Bearer t2".into(), 0));
    // A server that is down is no reason to sign in again.
    let (tokens, shown) = project.signed_in(REQUEST, |_| unreachable!()).await;
    assert!(tokens.err().unwrap().contains("503") && shown == 0);
    assert_eq!(project.authorization(REQUEST).await, ("Bearer t3".into(), 0));
    // The refresh token is no longer good.
    assert_eq!(project.authorization(REQUEST).await, ("Bearer t4".into(), 1));
    let grants: Vec<_> = server
        .requests()
        .iter()
        .map(|sent| {
            let sent = query(body(sent));
            sent.get("refresh_token").unwrap_or(&sent["grant_type"]).clone()
        })
        .collect();
    assert_eq!(grants, ["authorization_code", "r1", "r1", "r1", "r2", "authorization_code"]);
}

#[tokio::test]
async fn a_refused_token_is_refreshed_once_and_then_needs_a_sign_in() {
    let answer = r#"{"access_token":"t","refresh_token":"r"}"#;
    let server = Server::new(&[(OK, answer)]).await;
    let project = sign_in_project(&server, "");
    assert_eq!(project.authorization(REQUEST).await.1, 1);
    project.refuse().await;
    assert_eq!(project.authorization(REQUEST).await.1, 0);
    assert_eq!(server.requests().len(), 2);
    project.refuse().await;
    assert_eq!(project.authorization(REQUEST).await.1, 1);
    assert_eq!(server.requests().len(), 3);
}

#[tokio::test]
async fn an_id_token_can_stand_in_for_the_access_token() {
    let text = "GET http://api.test/\nAuthorization: Bearer {{$auth.idToken(\"api\")}}\n";
    let server = Server::new(&[(OK, r#"{"access_token":"t1","id_token":"i1"}"#)]).await;
    assert_eq!(sign_in_project(&server, "").authorization(text).await.0, "Bearer i1");
    assert_eq!(sign_in_project(&server, r#","Use ID Token":true"#).authorization(REQUEST).await.0, "Bearer i1");
    assert_eq!(sign_in_project(&server, "").authorization(REQUEST).await.0, "Bearer t1");

    let server = Server::new(&[(OK, r#"{"access_token":"t1"}"#)]).await;
    let (tokens, _) =
        sign_in_project(&server, "").signed_in(text, |s| returned(format!("code=c&state={}", s.state))).await;
    let error = tokens.err().unwrap();
    assert!(error.contains("no id_token in the response") && error.contains("openid"), "{error}");

    let mock = |more: &str| {
        Project::new(&format!(r#"{{"dev":{{"Security":{{"Auth":{{"api":{{"Type":"Mock","Token":"t"{more}}}}}}}}}}}"#))
    };
    assert_eq!(mock(r#","ID Token":"i""#).prepare(text).await.unwrap().headers[0].1, "Bearer i");
    assert!(mock("").prepare(text).await.unwrap_err().contains(r#""ID Token" is missing"#));
}

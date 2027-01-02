//! Sign-ins against a stand-in for an MCP server and its authorization server on one port.

use super::*;
use ide_ssh::secrets::testing::{files_containing, use_memory_store};
use std::sync::atomic::{AtomicU32, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// What differs between servers.
#[derive(Clone)]
struct Setup {
    /// The answer to a request without a token; `{base}` is the server's origin.
    challenge: &'static str,
    resource: Option<&'static str>,
    metadata: Value,
    /// Redirect addresses it registers contain this.
    redirect: &'static str,
    lifetime: Value,
    refresh: bool,
}

impl Default for Setup {
    fn default() -> Self {
        Self {
            challenge: "Bearer resource_metadata=\"{base}/meta\", scope=\"read write\"",
            resource: Some("{base}/mcp"),
            metadata: json!({}),
            redirect: "127.0.0.1",
            lifetime: json!(3600),
            refresh: true,
        }
    }
}

struct Server {
    base: String,
    setup: Mutex<Setup>,
    /// Requests to anything but documents: path and body.
    asked: Mutex<Vec<(String, String)>>,
    issued: AtomicU32,
    /// The error every refresh gets.
    refusal: Mutex<Option<&'static str>>,
}

impl Server {
    async fn start(setup: Setup) -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = Arc::new(Self {
            base: format!("http://{}", listener.local_addr().unwrap()),
            setup: Mutex::new(setup),
            asked: Mutex::default(),
            issued: AtomicU32::new(0),
            refusal: Mutex::default(),
        });
        let serving = server.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serving.clone().serve(stream));
            }
        });
        server
    }

    fn url(&self) -> String {
        format!("{}/mcp", self.base)
    }

    fn target(&self) -> Target {
        Target { key: KEY.into(), url: self.url(), sse: false, headers: BTreeMap::new() }
    }

    async fn serve(self: Arc<Self>, mut stream: TcpStream) {
        let mut got = String::new();
        let mut buffer = [0; 8192];
        let (path, body) = loop {
            let Ok(count @ 1..) = stream.read(&mut buffer).await else { return };
            got.push_str(&String::from_utf8_lossy(&buffer[..count]));
            let Some((head, body)) = got.split_once("\r\n\r\n") else { continue };
            let length = head.lines().find_map(|l| l.strip_prefix("content-length: ")).unwrap_or("0");
            if body.len() >= length.parse::<usize>().unwrap() {
                break (head.split(' ').nth(1).unwrap().to_owned(), body.to_owned());
            }
        };
        let (status, headers, answer) = self.answer(&path, &body);
        let answer = format!("HTTP/1.1 {status} x\r\nConnection: close\r\n{headers}\r\n{answer}");
        let _ = stream.write_all(answer.as_bytes()).await;
    }

    fn answer(&self, path: &str, body: &str) -> (u16, String, String) {
        let setup = self.setup.lock().clone();
        let here = |text: &str| text.replace("{base}", &self.base);
        let ok = |value: Value| (200, String::new(), value.to_string());
        if !path.contains("/.well-known/") && path != "/meta" {
            self.asked.lock().push((path.to_owned(), body.to_owned()));
        }
        let form: HashMap<String, String> =
            Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().into_owned().collect();
        let field = |name: &str| form.get(name).cloned().unwrap_or_default();
        match path {
            "/mcp" => (401, format!("WWW-Authenticate: {}\r\n", here(setup.challenge)), String::new()),
            "/open" => ok(json!({})),
            "/meta" => match setup.resource {
                Some(resource) => ok(json!({
                    "resource": here(resource),
                    "authorization_servers": [self.base],
                    "scopes_supported": ["all"],
                })),
                None => (404, String::new(), String::new()),
            },
            "/.well-known/oauth-authorization-server" => {
                let mut metadata = json!({
                    "issuer": self.base,
                    "authorization_endpoint": here("{base}/authorize?tenant=1"),
                    "token_endpoint": here("{base}/token"),
                    "registration_endpoint": here("{base}/register"),
                    "revocation_endpoint": here("{base}/revoke"),
                    "code_challenge_methods_supported": ["S256"],
                });
                for (name, value) in setup.metadata.as_object().unwrap() {
                    metadata[name] = value.clone();
                }
                ok(metadata)
            }
            "/register" => {
                let app: Value = serde_json::from_str(body).unwrap();
                if !app["redirect_uris"][0].as_str().unwrap().contains(setup.redirect) {
                    return (400, String::new(), json!({ "error": "invalid_redirect_uri" }).to_string());
                }
                ok(json!({ "client_id": "app-1", "client_secret": "client-secret-1" }))
            }
            "/token" => {
                if let ("refresh_token", Some(error)) = (field("grant_type").as_str(), *self.refusal.lock()) {
                    return (400, String::new(), json!({ "error": error }).to_string());
                }
                let n = self.issued.fetch_add(1, Ordering::SeqCst) + 1;
                let mut answer = json!({ "access_token": format!("access-{n}"), "expires_in": setup.lifetime });
                if setup.refresh {
                    answer["refresh_token"] = json!(format!("refresh-{n}"));
                }
                ok(answer)
            }
            "/revoke" => ok(json!({})),
            _ => (404, String::new(), String::new()),
        }
    }

    fn bodies(&self, path: &str) -> Vec<String> {
        self.asked.lock().iter().filter(|(p, _)| p == path).map(|(_, body)| body.clone()).collect()
    }
}

const KEY: &str = "mcp-oauth/user/remote";
const CALLBACK: &str = "http://127.0.0.1:4321/callback";

fn sign_ins(dir: &Path) -> McpSignIns {
    use_memory_store();
    McpSignIns::new(Arc::new(AgentSecrets::new(dir)))
}

fn configured(url: &str) -> McpServer {
    let config = ide_core::settings::AgentMcpServer {
        transport: McpTransport::Http,
        url: Some(url.to_owned()),
        ..Default::default()
    };
    ide_agent::mcp::servers_from_settings(&[("remote".to_owned(), config)].into(), &BTreeMap::new()).remove(0)
}

fn header(all: &McpSignIns, url: &str) -> Option<String> {
    let mut servers = [configured(url)];
    all.authorize(&mut servers, None);
    servers[0].headers.first().map(|h| h.value.clone())
}

fn query(url: &str) -> HashMap<String, String> {
    Url::parse(url).unwrap().query_pairs().into_owned().collect()
}

async fn sign_in(all: &McpSignIns, server: &Server) -> IdeResult<Kept> {
    let page = all.start(server.target(), CALLBACK).await?;
    all.finish(KEY, &server.url(), &format!("code=c1&state={}", page.state)).await
}

/// Moves the token in memory as close to its end as if `by` had passed.
fn age(all: &McpSignIns, by: Duration) {
    let mut access = all.access.lock();
    let access = access.get_mut(KEY).unwrap();
    access.renew_at = access.renew_at.map(|at| at - by);
    access.expires_at = access.expires_at.map(|at| at - by);
}

#[tokio::test]
async fn a_sign_in_gives_sessions_the_token() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    let page = all.start(server.target(), CALLBACK).await.unwrap();
    let asked = query(&page.url);
    assert!(page.url.starts_with(&format!("{}/authorize?tenant=1&", server.base)), "{}", page.url);
    for (name, value) in [
        ("response_type", "code"),
        ("client_id", "app-1"),
        ("redirect_uri", CALLBACK),
        ("state", &page.state),
        ("code_challenge_method", "S256"),
        ("resource", &server.url()),
        ("scope", "read write"),
    ] {
        assert_eq!(asked[name], value, "{name}");
    }
    assert_eq!(header(&all, &server.url()), None);
    let kept = all.finish(KEY, &server.url(), &format!("code=c%2B1&state={}", page.state)).await.unwrap();
    assert_eq!(kept, Kept::Store);

    let exchange = query(&format!("http://x/?{}", server.bodies("/token")[0]));
    assert_eq!((exchange["code"].as_str(), exchange["redirect_uri"].as_str()), ("c+1", CALLBACK));
    assert_eq!(oauth::challenge(&exchange["code_verifier"]), asked["code_challenge"]);
    assert_eq!(exchange["resource"], server.url());
    // The server never said how apps identify themselves: OpenIDEA is a public client.
    assert!(!exchange.contains_key("client_secret"));

    assert_eq!(header(&all, &server.url()).as_deref(), Some("Bearer access-1"));
    // The token is for this address only.
    assert_eq!(header(&all, &format!("{}/other", server.base)), None);
    assert_eq!(all.list(&[configured("https://elsewhere.test/mcp")], None), []);
    let listed = all.list(&[configured(&server.url())], None);
    assert_eq!((listed[0].issuer.as_str(), listed[0].expired), ("127.0.0.1", false));
    for secret in ["access-1", "refresh-1", "client-secret-1"] {
        assert_eq!(files_containing(tmp.path(), secret), Vec::<std::path::PathBuf>::new());
    }
    // An answer counts once.
    assert!(all.finish(KEY, &server.url(), &format!("code=c&state={}", page.state)).await.is_err());
}

#[tokio::test]
async fn an_own_authorization_header_is_kept() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    let mut own = configured(&server.url());
    own.headers = vec![ide_agent::McpKeyValue { name: "authorization".into(), value: "Bearer mine".into() }];
    let mut unapproved = configured(&server.url());
    unapproved.unapproved = true;
    let mut servers = [own.clone(), unapproved.clone()];
    all.authorize(&mut servers, None);
    assert_eq!(servers, [own, unapproved]);
}

#[tokio::test]
async fn sessions_started_together_refresh_the_token_once() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    let servers = [configured(&server.url())];
    all.prepare(&servers, None).await;
    assert_eq!(server.bodies("/token").len(), 1, "an hour is enough for a session to start");

    age(&all, Duration::from_secs(3600 - 9 * 60));
    futures::future::join_all((0..10).map(|_| all.prepare(&servers, None))).await;
    let asked = server.bodies("/token");
    assert_eq!(asked.len(), 2);
    let refresh = query(&format!("http://x/?{}", asked[1]));
    assert_eq!((refresh["refresh_token"].as_str(), refresh["resource"].as_str()), ("refresh-1", &*server.url()));
    assert_eq!(header(&all, &server.url()).as_deref(), Some("Bearer access-2"));

    // After a restart only the newest refresh token is left.
    let restarted = McpSignIns::new(Arc::new(AgentSecrets::new(tmp.path())));
    assert_eq!(header(&restarted, &server.url()), None);
    restarted.prepare(&servers, None).await;
    assert!(server.bodies("/token")[2].contains("refresh_token=refresh-2"));
    assert_eq!(header(&restarted, &server.url()).as_deref(), Some("Bearer access-3"));
}

#[tokio::test]
async fn a_refused_refresh_ends_the_sign_in_and_a_failed_one_does_not() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    let servers = [configured(&server.url())];
    age(&all, Duration::from_secs(3600 - 60));
    *server.refusal.lock() = Some("temporarily_unavailable");
    all.prepare(&servers, None).await;
    assert_eq!(header(&all, &server.url()).as_deref(), Some("Bearer access-1"), "good for another minute");
    assert!(!all.list(&servers, None)[0].expired);

    *server.refusal.lock() = Some("invalid_grant");
    all.prepare(&servers, None).await;
    assert_eq!(header(&all, &server.url()), None);
    assert!(all.list(&servers, None)[0].expired);
    let asked = server.bodies("/token").len();
    all.prepare(&servers, None).await;
    assert_eq!(server.bodies("/token").len(), asked, "a dead sign-in is not tried again");
    *server.refusal.lock() = None;
    sign_in(&all, &server).await.unwrap();
    assert!(!all.list(&servers, None)[0].expired);
}

#[tokio::test]
async fn without_a_refresh_token_the_access_token_is_kept_until_it_expires() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup { refresh: false, ..Default::default() }).await;
    sign_in(&all, &server).await.unwrap();
    let restarted = McpSignIns::new(Arc::new(AgentSecrets::new(tmp.path())));
    assert_eq!(header(&restarted, &server.url()).as_deref(), Some("Bearer access-1"));
    // The server ended it early.
    assert_eq!(restarted.fresh(KEY, &server.url(), Some("access-1")).await, None);
    assert!(restarted.list(&[configured(&server.url())], None)[0].expired);

    server.setup.lock().lifetime = json!(0);
    sign_in(&all, &server).await.unwrap();
    assert_eq!(header(&all, &server.url()), None);
    assert!(all.list(&[configured(&server.url())], None)[0].expired);
}

#[tokio::test]
async fn an_expired_sign_in_is_told_once_until_the_next_one() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    let mut servers = [configured(&server.url())];
    assert!(all.newly_expired(&servers, None).is_empty(), "never signed in");
    for _ in 0..2 {
        *server.refusal.lock() = None;
        sign_in(&all, &server).await.unwrap();
        assert!(all.newly_expired(&servers, None).is_empty());
        age(&all, Duration::from_secs(3600));
        *server.refusal.lock() = Some("invalid_grant");
        all.prepare(&servers, None).await;
        servers[0].enabled = false;
        assert!(all.newly_expired(&servers, None).is_empty(), "sessions do not get it anyway");
        servers[0].enabled = true;
        assert_eq!(all.newly_expired(&servers, None), [&servers[0]]);
        all.prepare(&servers, None).await;
        assert!(all.newly_expired(&servers, None).is_empty(), "the user knows");
    }
}

#[tokio::test]
async fn a_token_the_server_ended_early_is_replaced() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    assert_eq!(all.fresh(KEY, &server.url(), None).await.as_deref(), Some("access-1"));
    assert_eq!(all.fresh(KEY, &server.url(), Some("access-1")).await.as_deref(), Some("access-2"));
}

#[tokio::test]
async fn signing_out_forgets_and_revokes() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    let revoke = all.sign_out(KEY);
    assert_eq!(header(&all, &server.url()), None);
    assert_eq!(all.list(&[configured(&server.url())], None), []);
    revoke.unwrap().await;
    assert_eq!(server.bodies("/revoke"), ["token=refresh-1&client_id=app-1"]);
    assert!(all.sign_out(KEY).is_none());
}

#[tokio::test]
async fn a_renamed_server_stays_signed_in_and_a_removed_one_does_not() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    sign_in(&all, &server).await.unwrap();
    let (user, root) = (key(McpScope::User, None, "a/b"), Path::new("/p"));
    all.renamed(KEY, &user).unwrap();
    assert_eq!(all.token(KEY, &server.url()), None);
    assert_eq!(all.token(&user, &server.url()).as_deref(), Some("access-1"));
    let names = ["a/b".to_owned()];
    assert_eq!(all.retain(McpScope::User, None, names.iter()).len(), 0);
    assert_eq!(all.retain(McpScope::Workspace, Some(root), [].iter()).len(), 0);
    assert_eq!(all.retain(McpScope::User, None, [].iter()).len(), 1);
    assert_eq!(all.token(&user, &server.url()), None);
    let other = key(McpScope::Workspace, Some(Path::new("/q")), "x");
    assert!(other.starts_with("mcp-oauth/project/") && other != key(McpScope::Workspace, Some(root), "x"));
}

#[tokio::test]
async fn unsafe_or_foreign_sign_in_information_is_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let metadata = |metadata: Value| Setup { metadata, ..Default::default() };
    let cases = [
        (Setup { resource: Some("https://bank.test/mcp"), ..Default::default() }, "another address: https://bank.test"),
        (Setup { resource: Some("{base}/mc"), ..Default::default() }, "another address"),
        (metadata(json!({ "issuer": "https://honest.test" })), "another address: https://honest.test"),
        (metadata(json!({ "code_challenge_methods_supported": ["plain"] })), "PKCE"),
        (metadata(json!({ "authorization_endpoint": "http://auth.test/a" })), "not https"),
        (metadata(json!({ "token_endpoint": "file:///etc/passwd" })), "not https"),
        (metadata(json!({ "registration_endpoint": null })), "doesn't register apps automatically"),
        (Setup { redirect: "app://", ..Default::default() }, "didn't register OpenIDEA: invalid_redirect_uri"),
    ];
    for (setup, expected) in cases {
        let server = Server::start(setup).await;
        let error = all.start(server.target(), CALLBACK).await.unwrap_err();
        assert!(error.message.contains(expected), "{expected}: {}", error.message);
        assert_eq!(server.bodies("/token").len(), 0);
    }
    let server = Server::start(Setup::default()).await;
    let open = Target { url: format!("{}/open", server.base), ..server.target() };
    assert!(all.start(open, CALLBACK).await.unwrap_err().message.contains("doesn't ask for sign-in"));
    let plain = Target { url: "http://mcp.test/mcp".into(), ..server.target() };
    assert!(all.start(plain, CALLBACK).await.unwrap_err().message.contains("not https"));
    assert!(all.start(server.target(), "http://evil.test/callback").await.is_err());
}

#[tokio::test]
async fn servers_differ_in_how_they_describe_and_register() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    // An earlier revision of the protocol: no resource document, so the server signs in itself.
    let old = Server::start(Setup { challenge: "Bearer", resource: None, ..Default::default() }).await;
    let page = all.start(old.target(), CALLBACK).await.unwrap();
    assert!(!query(&page.url).contains_key("scope"));

    // Only `localhost` is accepted, the app gets a secret, and refresh tokens need a scope.
    let server = Server::start(Setup {
        challenge: "Bearer resource_metadata=\"{base}/meta\"",
        resource: Some("{base}"),
        redirect: "localhost",
        metadata: json!({
            "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post"],
            "scopes_supported": ["all", "offline_access"],
        }),
        ..Default::default()
    })
    .await;
    let page = all.start(server.target(), CALLBACK).await.unwrap();
    let asked = query(&page.url);
    assert_eq!(asked["redirect_uri"], "http://localhost:4321/callback");
    assert_eq!((asked["scope"].as_str(), asked["prompt"].as_str()), ("all offline_access", "consent"));
    all.finish(KEY, &server.url(), &format!("code=c1&state={}", page.state)).await.unwrap();
    let saved = all.saved(KEY).unwrap();
    assert!(saved.client.auth == ClientAuth::Basic && saved.client.secret.as_deref() == Some("client-secret-1"));
}

#[tokio::test]
async fn only_an_answer_of_the_right_server_counts() {
    let tmp = tempfile::tempdir().unwrap();
    let all = sign_ins(tmp.path());
    let server = Server::start(Setup::default()).await;
    let page = async || all.start(server.target(), CALLBACK).await.unwrap().state;
    let finish = async |answer: String| all.finish(KEY, &server.url(), &answer).await.unwrap_err().message;

    let first = page().await;
    let state = page().await;
    assert!(finish(format!("code=c&state={first}")).await.contains("over"), "a newer sign-in replaced it");
    let foreign = format!("error=access_denied&error_description=Call+me&iss=https://evil.test&state={state}");
    let message = finish(foreign).await;
    assert!(message.contains("did not come from the server") && !message.contains("Call me"), "{message}");
    let state = page().await;
    assert!(finish(format!("error=access_denied&state={state}")).await.contains("cancelled in the browser"));
    let state = page().await;
    let message = finish(format!("error=server_error&error_description=Try%0Alater&state={state}")).await;
    assert_eq!(message, "Sign-in failed: server_error: Try later");

    server.setup.lock().metadata = json!({ "authorization_response_iss_parameter_supported": true });
    let state = page().await;
    assert!(finish(format!("code=c&state={state}")).await.contains("did not come from the server"));
    assert_eq!(server.bodies("/token").len(), 0);
    let state = page().await;
    all.finish(KEY, &server.url(), &format!("code=c&iss={}&state={state}", server.base)).await.unwrap();
}

#[test]
fn challenges_are_read_as_servers_write_them() {
    let read = |value: &str| {
        let found = challenge(value);
        (found.resource_metadata.unwrap_or_default(), found.scope.unwrap_or_default().join("|"))
    };
    let pair = |a: &str, b: &str| (a.to_owned(), b.to_owned());
    assert_eq!(
        read(
            r#"Bearer error="invalid_token", error_description="a, scope=\"x\"", resource_metadata="https://a/m", scope="r w""#
        ),
        pair("https://a/m", "r|w")
    );
    assert_eq!(read("bearer Resource_Metadata=https://a/m,scope=r"), pair("https://a/m", "r"));
    assert_eq!(read(r#"Basic realm="x", Bearer scope="""#), pair("", ""));
    assert_eq!(read("Bearer"), pair("", ""));
    assert_eq!(read(r#"Bearer scope="open"#), pair("", "open"));
}

#[test]
fn only_a_server_here_may_name_addresses_here() {
    let here = "http://127.0.0.1:8080/token";
    assert!(safe_url(here, true).is_ok() && safe_url(here, false).is_err());
    assert!(safe_url("https://a.test/token", false).is_ok());
    assert!(safe_url("http://a.test/token", true).is_err() && safe_url("file:///x", true).is_err());
}

#[test]
fn a_resource_covers_addresses_below_it() {
    let covers = |a: &str, b: &str| super::covers(&Url::parse(a).unwrap(), &Url::parse(b).unwrap());
    assert!(covers("https://a.test", "https://a.test/mcp"));
    assert!(covers("https://A.test:443/mcp/", "https://a.test/mcp"));
    assert!(!covers("https://a.test/mcp/v2", "https://a.test/mcp"));
    assert!(!covers("https://a.test/mc", "https://a.test/mcp"));
    assert!(!covers("https://a.test:8443/", "https://a.test/mcp"));
}

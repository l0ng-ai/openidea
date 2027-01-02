//! Sign-in to remote MCP servers of Settings › Agents › MCP › External Servers with OAuth, as the
//! Model Context Protocol describes it (authorization, revision 2026-07-28).
//!
//! The window opens the sign-in page and the desktop listens for the browser ([`ide_http::oauth`]);
//! the rest happens here, next to the agents: finding the authorization server, registering the
//! app, exchanging the code and keeping the tokens. Sessions get the access token as an
//! `Authorization` header ([`McpSignIns::authorize`]).

use crate::agent_secrets::{AgentSecrets, Kept};
use ide_agent::{McpScope, McpServer, McpTransport};
use ide_core::error::ErrorKind;
use ide_core::{IdeError, IdeResult};
use ide_http::oauth::{self, Client, ClientAuth, Tokens};
use parking_lot::Mutex;
use reqwest::Url;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, WWW_AUTHENTICATE};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Not under `mcp/user/`, where saving the settings forgets every value it does not know.
const PREFIX: &str = "mcp-oauth/";
const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_DOCUMENT: usize = 1 << 20;
/// A token is refreshed this long before it expires, or halfway through a shorter life.
const RENEW_BEFORE: Duration = Duration::from_secs(10 * 60);
/// The longest a session waits for its servers' tokens to be refreshed.
const PREPARE: Duration = Duration::from_secs(10);
const CLIENT_NAME: &str = "OpenIDEA";

/// How the sign-in to an MCP server stands. Servers without one are not listed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpSignIn {
    /// The id of the server ([`McpServer::id`]).
    pub id: String,
    /// The authorization server gave no new token: the user has to sign in again.
    pub expired: bool,
    /// The host the user signed in at.
    pub issuer: String,
}

/// The page to open for a sign-in.
#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpSignInPage {
    pub url: String,
    /// Tells the answer of this sign-in from any other request to the callback.
    pub state: String,
}

/// A server to sign in to.
pub struct Target {
    pub key: String,
    pub url: String,
    pub sse: bool,
    /// The configured headers, sent to the server only.
    pub headers: BTreeMap<String, String>,
}

/// What is kept in the credential store for a server.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    /// The server's address when the user signed in: the tokens go nowhere else.
    url: String,
    resource: String,
    issuer: String,
    token_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    revocation_endpoint: Option<String>,
    client: Client,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh: Option<String>,
    /// Only when there is no refresh token: access tokens can be too long for Windows' credential store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    access: Option<String>,
    /// When `access` expires, in seconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    expired: bool,
}

/// An access token in memory. Wall-clock times: a monotonic clock can stop while the computer sleeps.
#[derive(Clone)]
struct Access {
    url: String,
    token: String,
    renew_at: Option<SystemTime>,
    expires_at: Option<SystemTime>,
}

impl Access {
    fn new(url: &str, token: String, lifetime: Option<Duration>, now: SystemTime) -> Self {
        let expires_at = lifetime.and_then(|lifetime| now.checked_add(lifetime));
        let renew_at = lifetime.and_then(|lifetime| now.checked_add(lifetime - RENEW_BEFORE.min(lifetime / 2)));
        Self { url: url.to_owned(), token, renew_at, expires_at }
    }

    fn valid(&self, now: SystemTime) -> bool {
        self.expires_at.is_none_or(|at| now < at)
    }

    fn due(&self, now: SystemTime) -> bool {
        self.renew_at.is_some_and(|at| at <= now)
    }
}

/// A sign-in the browser has not come back from yet.
struct Pending {
    url: String,
    state: String,
    verifier: String,
    redirect_uri: String,
    resource: String,
    server: AuthorizationServer,
    client: Client,
}

/// Tells an authorization server that a sign-in is over.
pub type Revocation = futures::future::BoxFuture<'static, ()>;

pub struct McpSignIns {
    secrets: Arc<AgentSecrets>,
    pending: Mutex<HashMap<String, Pending>>,
    access: Mutex<HashMap<String, Access>>,
    /// Held while a server's tokens are refreshed: a refresh token used twice can end the sign-in.
    refreshing: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The expired sign-ins the user was told about ([`McpSignIns::newly_expired`]).
    told: Mutex<HashSet<String>>,
}

/// Where the sign-in to the server `name` is kept. A project's servers are its own.
pub fn key(scope: McpScope, root: Option<&Path>, name: &str) -> String {
    let name = name.replace('%', "%25").replace('/', "%2F");
    format!("{}{name}", scope_prefix(scope, root))
}

fn scope_prefix(scope: McpScope, root: Option<&Path>) -> String {
    match (scope, root) {
        (McpScope::Workspace, Some(root)) => {
            let hash = blake3::hash(root.to_string_lossy().as_bytes()).to_hex();
            format!("{PREFIX}project/{}/", &hash[..16])
        }
        (McpScope::Workspace, None) => format!("{PREFIX}project//"),
        (McpScope::User, _) => format!("{PREFIX}user/"),
    }
}

/// A remote server the user gave no `Authorization` header of their own.
fn takes_sign_in(server: &McpServer) -> Option<&str> {
    let remote = matches!(server.transport, McpTransport::Http | McpTransport::Sse) && server.plugin_id.is_none();
    let own = server.headers.iter().any(|h| h.name.eq_ignore_ascii_case("authorization"));
    server.url.as_deref().map(str::trim).filter(|url| remote && !own && !server.unapproved && !url.is_empty())
}

impl McpSignIns {
    pub fn new(secrets: Arc<AgentSecrets>) -> Self {
        Self {
            secrets,
            pending: Mutex::default(),
            access: Mutex::default(),
            refreshing: Mutex::default(),
            told: Mutex::default(),
        }
    }

    fn saved(&self, key: &str) -> Option<Saved> {
        serde_json::from_str(&self.secrets.get(key)?).ok()
    }

    fn save(&self, key: &str, saved: &Saved) -> IdeResult<Kept> {
        let text = serde_json::to_string(saved).map_err(|e| IdeError::internal(e.to_string()))?;
        self.secrets.set(key, &text)
    }

    /// The sign-ins of `servers`, those to another address left out.
    pub fn list(&self, servers: &[McpServer], root: Option<&Path>) -> Vec<McpSignIn> {
        let signed_in = |server: &McpServer| {
            let url = takes_sign_in(server)?;
            let saved = self.saved(&key(server.scope, root, &server.name)).filter(|saved| saved.url == url)?;
            let lapsed = saved.refresh.is_none() && saved.expires.is_some_and(|at| at <= unix(SystemTime::now()));
            let issuer = Url::parse(&saved.issuer).ok().and_then(|url| url.host_str().map(str::to_owned));
            Some(McpSignIn {
                id: server.id.clone(),
                expired: saved.expired || lapsed,
                issuer: issuer.unwrap_or(saved.issuer),
            })
        };
        servers.iter().filter_map(signed_in).collect()
    }

    /// The enabled ones of `servers` that sessions now go without because the sign-in expired. Each
    /// is given once, until the user signs in again.
    pub fn newly_expired<'a>(&self, servers: &'a [McpServer], root: Option<&Path>) -> Vec<&'a McpServer> {
        let expired: HashSet<String> =
            self.list(servers, root).into_iter().filter(|sign_in| sign_in.expired).map(|sign_in| sign_in.id).collect();
        let mut told = self.told.lock();
        let news = |server: &&McpServer| {
            server.enabled && expired.contains(&server.id) && told.insert(key(server.scope, root, &server.name))
        };
        servers.iter().filter(news).collect()
    }

    /// Gives `servers` the access tokens at hand. Never waits: [`Self::prepare`] refreshes them.
    pub fn authorize(&self, servers: &mut [McpServer], root: Option<&Path>) {
        for server in servers {
            let Some(url) = takes_sign_in(server) else { continue };
            if let Some(token) = self.token(&key(server.scope, root, &server.name), url) {
                server
                    .headers
                    .push(ide_agent::McpKeyValue { name: "Authorization".into(), value: format!("Bearer {token}") });
            }
        }
    }

    fn token(&self, key: &str, url: &str) -> Option<String> {
        let now = SystemTime::now();
        if let Some(access) = self.access.lock().get(key).filter(|access| access.url == url) {
            return access.valid(now).then(|| access.token.clone());
        }
        let saved = self.saved(key).filter(|saved| saved.url == url)?;
        saved.access.filter(|_| saved.expires.is_none_or(|at| unix(now) < at))
    }

    /// Refreshes the tokens of `servers` that expire soon, for a session about to start with them.
    /// One that can't be refreshed now does not hold the session up.
    pub async fn prepare(&self, servers: &[McpServer], root: Option<&Path>) {
        let refresh = servers.iter().filter_map(|server| {
            let url = takes_sign_in(server)?.to_owned();
            let key = key(server.scope, root, &server.name);
            Some(async move {
                let _ = self.fresh(&key, &url, None).await;
            })
        });
        let _ = tokio::time::timeout(PREPARE, futures::future::join_all(refresh)).await;
    }

    /// A token for the server at `url` that does not expire soon, if the user is signed in;
    /// `refused` is one the server no longer takes.
    pub async fn fresh(&self, key: &str, url: &str, refused: Option<&str>) -> Option<String> {
        let lock = Arc::clone(self.refreshing.lock().entry(key.to_owned()).or_default());
        let _guard = lock.lock().await;
        let mut saved = self.saved(key).filter(|saved| saved.url == url)?;
        let now = SystemTime::now();
        let at_hand = self.token(key, url).filter(|token| Some(token.as_str()) != refused);
        let due = self.access.lock().get(key).is_some_and(|access| access.due(now));
        if saved.expired || (at_hand.is_some() && !due) {
            return at_hand;
        }
        let Some(refresh) = saved.refresh.clone() else {
            if refused.is_some() && at_hand.is_none() {
                self.expire(key, saved);
            }
            return at_hand;
        };
        let http = ide_http::client::shared_without_redirects().ok()?;
        let form =
            [("grant_type", "refresh_token"), ("refresh_token", refresh.as_str()), ("resource", &saved.resource)];
        match oauth::request_tokens(&http, &saved.token_endpoint, &saved.client, &form, Default::default()).await {
            // The user signed out or in again meanwhile.
            _ if self.saved(key).as_ref() != Some(&saved) => self.token(key, url),
            Ok(tokens) => {
                let access = Access::new(url, tokens.access, tokens.lifetime, now);
                if let Some(next) = tokens.refresh.filter(|next| *next != refresh) {
                    saved.refresh = Some(next);
                    if let Err(e) = self.save(key, &saved) {
                        tracing::warn!("MCP sign-in: could not save the new refresh token: {}", e.message);
                    }
                }
                let token = access.token.clone();
                self.access.lock().insert(key.to_owned(), access);
                Some(token)
            }
            Err(e) => {
                tracing::warn!("MCP sign-in: {}", e.message);
                // Anything else, like no network, can be over the next time.
                if matches!(e.code.as_deref(), Some("invalid_grant" | "invalid_client" | "unauthorized_client")) {
                    self.expire(key, saved);
                    return None;
                }
                at_hand
            }
        }
    }

    fn expire(&self, key: &str, saved: Saved) {
        self.access.lock().remove(key);
        if let Err(e) = self.save(key, &Saved { expired: true, refresh: None, access: None, ..saved }) {
            tracing::warn!("MCP sign-in: {}", e.message);
        }
    }

    /// Finds where to sign in to `target` and registers the app there; the page to open. A sign-in
    /// to the same server that was not finished is given up.
    pub async fn start(&self, target: Target, redirect_uri: &str) -> IdeResult<McpSignInPage> {
        let redirect = Url::parse(redirect_uri).ok().filter(|url| url.scheme() == "http" && is_loopback(url));
        redirect.ok_or_else(|| IdeError::invalid("the browser must come back to this computer"))?;
        let found = discover(&target).await?;
        let (client, redirect_uri) = register(&found.server, redirect_uri).await?;
        let (state, verifier) = (oauth::random(), oauth::random());
        let mut page = found.server.authorization_endpoint.clone();
        {
            let mut query = page.query_pairs_mut();
            query
                .append_pair("response_type", "code")
                .append_pair("client_id", &client.id)
                .append_pair("redirect_uri", &redirect_uri)
                .append_pair("state", &state)
                .append_pair("code_challenge", &oauth::challenge(&verifier))
                .append_pair("code_challenge_method", "S256")
                .append_pair("resource", &found.resource);
            if !found.scopes.is_empty() {
                query.append_pair("scope", &found.scopes.join(" "));
            }
            if found.scopes.iter().any(|scope| scope == OFFLINE) {
                // OpenID Connect gives a refresh token only after asking the user.
                query.append_pair("prompt", "consent");
            }
        }
        let pending = Pending {
            url: target.url,
            state: state.clone(),
            verifier,
            redirect_uri,
            resource: found.resource,
            server: found.server,
            client,
        };
        self.pending.lock().insert(target.key, pending);
        Ok(McpSignInPage { url: page.into(), state })
    }

    /// Finishes the sign-in with the query the browser came back with. The answer says whether the
    /// tokens went to a file for want of a credential store.
    pub async fn finish(&self, key: &str, url: &str, query: &str) -> IdeResult<Kept> {
        let gone = || IdeError::invalid("This sign-in is over. Try again.");
        let answer = Url::parse(&format!("http://127.0.0.1/?{query}")).map_err(|_| gone())?;
        let value = |name: &str| answer.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
        let pending = {
            let mut all = self.pending.lock();
            if all.get(key).is_none_or(|p| p.url != url || Some(&p.state) != value("state").as_ref()) {
                return Err(gone());
            }
            all.remove(key).ok_or_else(gone)?
        };
        // RFC 9207: an answer of another server is not to be acted on, nor its error shown.
        let issuer = value("iss");
        if issuer.as_ref().is_some_and(|issuer| *issuer != pending.server.issuer)
            || (issuer.is_none() && pending.server.names_issuer)
        {
            return Err(refused("The answer did not come from the server you signed in at"));
        }
        if let Some(error) = value("error") {
            if error == "access_denied" {
                return Err(refused("Sign-in was cancelled in the browser"));
            }
            let why = value("error_description").map(|d| format!(": {}", oauth::brief(&d))).unwrap_or_default();
            return Err(refused(format!("Sign-in failed: {}{why}", oauth::brief(&error))));
        }
        let code = value("code").ok_or_else(|| refused("Sign-in failed: the browser came back without a code"))?;
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", &pending.redirect_uri),
            ("code_verifier", &pending.verifier),
            ("resource", &pending.resource),
        ];
        let http = ide_http::client::shared_without_redirects()?;
        let endpoint = pending.server.token_endpoint.as_str();
        let tokens = oauth::request_tokens(&http, endpoint, &pending.client, &form, Default::default())
            .await
            .map_err(|e| refused(format!("Sign-in failed: {}", e.message)))?;
        self.keep(key, pending, tokens)
    }

    fn keep(&self, key: &str, from: Pending, tokens: Tokens) -> IdeResult<Kept> {
        let now = SystemTime::now();
        let access = Access::new(&from.url, tokens.access, tokens.lifetime, now);
        let saved = Saved {
            url: from.url,
            resource: from.resource,
            issuer: from.server.issuer,
            token_endpoint: from.server.token_endpoint.into(),
            revocation_endpoint: from.server.revocation_endpoint.map(Into::into),
            client: from.client,
            access: tokens.refresh.is_none().then(|| access.token.clone()),
            expires: access.expires_at.filter(|_| tokens.refresh.is_none()).map(unix),
            refresh: tokens.refresh,
            expired: false,
        };
        let kept = self.save(key, &saved)?;
        self.told.lock().remove(key);
        self.access.lock().insert(key.to_owned(), access);
        Ok(kept)
    }

    /// Forgets the sign-in; what is left to tell the authorization server, if it wants to know.
    pub fn sign_out(&self, key: &str) -> Option<Revocation> {
        self.pending.lock().remove(key);
        let access = self.access.lock().remove(key).map(|access| access.token);
        let saved = self.saved(key);
        self.secrets.delete(key);
        let saved = saved?;
        let endpoint = saved.revocation_endpoint?;
        let token = saved.refresh.or(saved.access).or(access)?;
        Some(Box::pin(async move {
            let Ok(http) = ide_http::client::shared_without_redirects() else { return };
            if let Err(e) = oauth::revoke(&http, &endpoint, &saved.client, &token).await {
                tracing::warn!("MCP sign-in: {} did not revoke the token: {e}", oauth::display_url(&endpoint));
            }
        }))
    }

    /// Keeps the sign-in of a renamed server.
    pub fn renamed(&self, from: &str, to: &str) -> IdeResult<()> {
        if from != to
            && let Some(saved) = self.saved(from)
        {
            self.save(to, &saved)?;
            self.secrets.delete(from);
            let access = self.access.lock().remove(from);
            self.access.lock().extend(access.map(|access| (to.to_owned(), access)));
        }
        Ok(())
    }

    /// Signs out of the servers of `scope` that are no longer in `names`.
    pub fn retain<'a>(
        &self,
        scope: McpScope,
        root: Option<&Path>,
        names: impl Iterator<Item = &'a String>,
    ) -> Vec<Revocation> {
        let known: Vec<String> = names.map(|name| key(scope, root, name)).collect();
        let mut kept = self.secrets.keys(&scope_prefix(scope, root));
        kept.retain(|key| !known.contains(key));
        kept.iter().filter_map(|key| self.sign_out(key)).collect()
    }
}

fn refused(message: impl Into<String>) -> IdeError {
    IdeError::new(ErrorKind::PermissionDenied, message)
}

fn unix(at: SystemTime) -> u64 {
    at.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs())
}

const OFFLINE: &str = "offline_access";

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// `text` as an address credentials may be sent to: `https`, or this computer when the MCP server
/// is `local` too. A server elsewhere must not point the IDE at what listens here.
fn safe_url(text: &str, local: bool) -> IdeResult<Url> {
    Url::parse(text)
        .ok()
        .filter(|url| url.scheme() == "https" || (local && url.scheme() == "http" && is_loopback(url)))
        .ok_or_else(|| refused(format!("Signing in over {} isn't safe: it is not https", oauth::display_url(text))))
}

/// An authorization server, from its metadata (RFC 8414).
struct AuthorizationServer {
    issuer: String,
    authorization_endpoint: Url,
    token_endpoint: Url,
    registration_endpoint: Option<Url>,
    revocation_endpoint: Option<Url>,
    /// How the app may identify itself at the token endpoint; `None`: the server doesn't say.
    client_auth: Option<Vec<String>>,
    offline: bool,
    /// It puts `iss` in its answers (RFC 9207).
    names_issuer: bool,
}

struct Found {
    server: AuthorizationServer,
    /// What the token is for (RFC 8707).
    resource: String,
    scopes: Vec<String>,
}

async fn discover(target: &Target) -> IdeResult<Found> {
    let url = safe_url(&target.url, true)?;
    let local = is_loopback(&url);
    let http = documents(local)?;
    let challenge = ask(&http, target, &url).await?;
    let path = url.path().trim_end_matches('/');
    let mut places: Vec<String> = challenge.resource_metadata.into_iter().collect();
    for place in [path, ""] {
        places.push(at(&url, &format!("/.well-known/oauth-protected-resource{place}")));
    }
    places.dedup();
    let mut resource = None;
    for place in places {
        if let Some(document) = document(&http, &place, local).await?
            && document.get("resource").is_some_and(Value::is_string)
        {
            resource = Some(document);
            break;
        }
    }
    let list = |document: &Value, name: &str| -> Option<Vec<String>> {
        let values = document.get(name)?.as_array()?;
        Some(values.iter().filter_map(Value::as_str).map(str::to_owned).collect())
    };
    let (issuer, resource, supported) = match &resource {
        Some(document) => {
            let named = document["resource"].as_str().unwrap_or_default();
            if !Url::parse(named).is_ok_and(|named| covers(&named, &url)) {
                let named = oauth::display_url(named);
                return Err(refused(format!("The sign-in information belongs to another address: {named}")));
            }
            let issuer = list(document, "authorization_servers").and_then(|servers| servers.into_iter().next());
            (issuer, named.to_owned(), list(document, "scopes_supported"))
        }
        None => (None, target.url.split('#').next().unwrap_or_default().to_owned(), None),
    };
    // Servers of earlier protocol revisions are their own authorization server.
    let issuer = issuer.unwrap_or_else(|| at(&url, ""));
    let server = authorization_server(&http, &issuer, local).await?;
    let mut scopes = challenge.scope.or(supported).unwrap_or_default();
    if server.offline && !scopes.iter().any(|scope| scope == OFFLINE) {
        scopes.push(OFFLINE.into());
    }
    Ok(Found { server, resource, scopes })
}

/// `path` on the server of `url`.
fn at(url: &Url, path: &str) -> String {
    format!("{}{path}", url.origin().ascii_serialization())
}

/// Whether `resource` is the server at `url` or a part of its address above it.
fn covers(resource: &Url, url: &Url) -> bool {
    let (above, path) = (resource.path().trim_end_matches('/'), url.path().trim_end_matches('/'));
    resource.origin() == url.origin() && path.strip_prefix(above).is_some_and(|r| r.is_empty() || r.starts_with('/'))
}

/// Follows redirects to safe addresses only.
fn documents(local: bool) -> IdeResult<reqwest::Client> {
    let follow = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() > 5 || safe_url(attempt.url().as_str(), local).is_err() {
            attempt.stop()
        } else {
            attempt.follow()
        }
    });
    ide_http::client::build_with_redirect(&ide_core::proxy_settings::proxy(), follow)
}

fn unreachable(url: &str, e: reqwest::Error) -> IdeError {
    let why = ide_http::client::describe(&e.without_url());
    IdeError::unavailable(format!("Request to `{}` failed: {why}", oauth::display_url(url)))
}

/// The JSON object at `url`; `None` when there is none.
async fn document(http: &reqwest::Client, url: &str, local: bool) -> IdeResult<Option<Value>> {
    let address = safe_url(url, local)?;
    let request = http.get(address).header(ACCEPT, "application/json").timeout(TIMEOUT);
    let response = request.send().await.map_err(|e| unreachable(url, e))?;
    if !response.status().is_success() {
        return Ok(None);
    }
    Ok(body(response, url).await?.filter(Value::is_object))
}

async fn body(mut response: reqwest::Response, url: &str) -> IdeResult<Option<Value>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| unreachable(url, e))? {
        if bytes.len() + chunk.len() > MAX_DOCUMENT {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes).ok())
}

/// What a server says when it is asked without a token.
#[derive(Default, Debug, PartialEq)]
struct Challenge {
    resource_metadata: Option<String>,
    scope: Option<Vec<String>>,
}

async fn ask(http: &reqwest::Client, target: &Target, url: &Url) -> IdeResult<Challenge> {
    let mut headers = HeaderMap::new();
    for (name, value) in &target.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
            headers.insert(name, value);
        }
    }
    let request = if target.sse {
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        http.get(url.clone())
    } else {
        headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/event-stream"));
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let initialize = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": { "name": CLIENT_NAME, "version": env!("CARGO_PKG_VERSION") },
            },
        });
        http.post(url.clone()).body(initialize.to_string())
    };
    let response = request.headers(headers).timeout(TIMEOUT).send().await.map_err(|e| unreachable(&target.url, e))?;
    match response.status().as_u16() {
        200..300 => Err(IdeError::invalid("This server doesn't ask for sign-in")),
        400 | 401 | 403 | 405 => {
            let values = response.headers().get_all(WWW_AUTHENTICATE).iter().filter_map(|value| value.to_str().ok());
            Ok(values.map(challenge).find(|c| *c != Challenge::default()).unwrap_or_default())
        }
        status => Err(IdeError::unavailable(format!("The server answered HTTP {status}"))),
    }
}

/// The parameters of a `WWW-Authenticate` value that matter here (RFC 9110, 11.6.1).
fn challenge(value: &str) -> Challenge {
    let mut found = Challenge::default();
    let mut rest = value;
    while let Some((before, after)) = rest.split_once('=') {
        // The name follows a comma, or a space after the scheme.
        let name = before.trim_end().rsplit([' ', ',', '\t']).next().unwrap_or_default();
        let after = after.trim_start();
        let text;
        if let Some(quoted) = after.strip_prefix('"') {
            let (mut content, mut escaped, mut end) = (String::new(), false, quoted.len());
            for (i, c) in quoted.char_indices() {
                match c {
                    _ if escaped => {
                        content.push(c);
                        escaped = false;
                    }
                    '\\' => escaped = true,
                    '"' => {
                        end = i + 1;
                        break;
                    }
                    _ => content.push(c),
                }
            }
            (text, rest) = (content, &quoted[end..]);
        } else {
            let end = after.find([',', ' ', '\t']).unwrap_or(after.len());
            (text, rest) = (after[..end].to_owned(), &after[end..]);
        }
        if name.eq_ignore_ascii_case("resource_metadata") {
            found.resource_metadata = Some(text);
        } else if name.eq_ignore_ascii_case("scope") {
            let scopes: Vec<_> = text.split_whitespace().map(str::to_owned).collect();
            found.scope = Some(scopes).filter(|scopes| !scopes.is_empty());
        }
    }
    found
}

async fn authorization_server(http: &reqwest::Client, issuer: &str, local: bool) -> IdeResult<AuthorizationServer> {
    let url = safe_url(issuer, local)?;
    let path = url.path().trim_end_matches('/');
    let mut places = vec![
        at(&url, &format!("/.well-known/oauth-authorization-server{path}")),
        at(&url, &format!("/.well-known/openid-configuration{path}")),
    ];
    if !path.is_empty() {
        places.push(at(&url, &format!("{path}/.well-known/openid-configuration")));
    }
    let host = url.host_str().unwrap_or_default();
    for place in places {
        let Some(document) = document(http, &place, local).await? else { continue };
        let text = |name: &str| document.get(name).and_then(Value::as_str);
        let list = |name: &str| document.get(name).and_then(Value::as_array);
        let has = |name: &str, wanted: &str| list(name).is_some_and(|all| all.iter().any(|v| v == wanted));
        let (Some(named), Some(authorize), Some(token)) =
            (text("issuer"), text("authorization_endpoint"), text("token_endpoint"))
        else {
            continue;
        };
        // Some servers and clients disagree on a closing slash only.
        if named.trim_end_matches('/') != issuer.trim_end_matches('/') {
            let named = oauth::display_url(named);
            return Err(refused(format!("The sign-in information belongs to another address: {named}")));
        }
        if !has("code_challenge_methods_supported", "S256") {
            return Err(refused(format!("{host} doesn't support PKCE (S256), so signing in isn't safe")));
        }
        let methods = list("token_endpoint_auth_methods_supported");
        return Ok(AuthorizationServer {
            issuer: named.to_owned(),
            authorization_endpoint: safe_url(authorize, local)?,
            token_endpoint: safe_url(token, local)?,
            registration_endpoint: text("registration_endpoint").map(|url| safe_url(url, local)).transpose()?,
            revocation_endpoint: text("revocation_endpoint").and_then(|url| safe_url(url, local).ok()),
            client_auth: methods.map(|all| all.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
            offline: has("scopes_supported", OFFLINE),
            names_issuer: document.get("authorization_response_iss_parameter_supported") == Some(&Value::Bool(true)),
        });
    }
    Err(IdeError::unavailable("The server doesn't say where to sign in. Add an Authorization header instead."))
}

/// Registers the app at `server` (RFC 7591); the client, and the address the browser is to come
/// back to as the server knows it.
async fn register(server: &AuthorizationServer, redirect_uri: &str) -> IdeResult<(Client, String)> {
    let host = server.token_endpoint.host_str().unwrap_or_default();
    let Some(endpoint) = &server.registration_endpoint else {
        return Err(IdeError::unavailable(format!(
            "{host} doesn't register apps automatically, so OpenIDEA can't sign in there. Add an Authorization header instead."
        )));
    };
    let offered = |method: &str| server.client_auth.as_ref().is_some_and(|all| all.iter().any(|m| m == method));
    let method = match &server.client_auth {
        Some(_) if offered("none") => "none",
        Some(_) if offered("client_secret_basic") => "client_secret_basic",
        Some(_) if offered("client_secret_post") => "client_secret_post",
        _ => "none",
    };
    let http = ide_http::client::shared_without_redirects()?;
    let mut refusal = String::new();
    // Some servers take only one of the two spellings of this computer.
    for redirect_uri in [redirect_uri.to_owned(), redirect_uri.replacen("127.0.0.1", "localhost", 1)] {
        let app = json!({
            "client_name": CLIENT_NAME,
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": method,
            "application_type": "native",
        });
        let response = http
            .post(endpoint.clone())
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/json")
            .body(app.to_string())
            .timeout(TIMEOUT)
            .send()
            .await
            .map_err(|e| unreachable(endpoint.as_str(), e))?;
        let status = response.status();
        let answer = body(response, endpoint.as_str()).await?.unwrap_or_default();
        let text = |name: &str| answer.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
        if status.is_success()
            && let Some(id) = text("client_id")
        {
            let auth = match text("token_endpoint_auth_method").unwrap_or(method) {
                "client_secret_basic" => ClientAuth::Basic,
                "client_secret_post" => ClientAuth::Body,
                _ => ClientAuth::None,
            };
            let secret = text("client_secret").filter(|_| auth != ClientAuth::None).map(str::to_owned);
            return Ok((Client { id: id.to_owned(), secret, auth }, redirect_uri));
        }
        let error = text("error").unwrap_or_default().to_owned();
        let why = text("error_description").map(|d| format!(": {}", oauth::brief(d))).unwrap_or_default();
        refusal = format!("{}{why} (HTTP {})", oauth::brief(&error), status.as_u16());
        if !matches!(error.as_str(), "invalid_redirect_uri" | "invalid_client_metadata") {
            break;
        }
    }
    Err(refused(format!("{host} didn't register OpenIDEA: {}", refusal.trim())))
}

#[cfg(test)]
mod tests;

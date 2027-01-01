//! Gets tokens from the authorization server and keeps them, in memory only, until they expire.

use super::config::{AuthConfiguration, ClientAuth, Grant, SignIn, Source, TokenRequest, failed};
use super::sign_in::{Attempt, HttpSignIn, HttpSignInAnswer};
use super::{AuthTokens, Issued};
use crate::client::{describe, shared_unverified, shared_without_redirects};
use crate::exec::HttpResponse;
use crate::oauth::{brief, display_url};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::oneshot;

/// How long the server has to answer.
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RESPONSE: usize = 1 << 20;
/// A token is replaced this long before it expires, or halfway through a shorter life.
const EXPIRY_MARGIN: Duration = Duration::from_secs(30);
/// How long the window has to answer. It gives the user five minutes; this only ends the wait for
/// a window that is gone.
const SIGN_IN: Duration = Duration::from_secs(6 * 60);

struct Token {
    access: String,
    id: Option<String>,
    refresh: Option<String>,
    /// When to get another one. Wall-clock time: a monotonic clock can stop while the computer sleeps.
    renew_at: Option<SystemTime>,
    refusal: Refusal,
}

/// Whether an API refused a token. A refreshed one that is refused as well will not get better by
/// refreshing it again: the user has to sign in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Refusal {
    None,
    /// To be refreshed before the next use.
    Refused,
    /// Refreshed because of that.
    Refreshed,
}

impl Token {
    fn new(access: String, lifetime: Option<Duration>, now: SystemTime) -> Self {
        let kept = lifetime.map(|lifetime| lifetime - EXPIRY_MARGIN.min(lifetime / 2));
        let renew_at = kept.and_then(|kept| now.checked_add(kept));
        Self { access, id: None, refresh: None, renew_at, refusal: Refusal::None }
    }

    fn usable(&self, now: SystemTime) -> bool {
        self.refusal != Refusal::Refused && self.renew_at.is_none_or(|at| now < at)
    }

    fn issued(&self, configuration: &AuthConfiguration) -> Issued {
        Issued { access: self.access.clone(), id: self.id.clone(), use_id: configuration.use_id }
    }
}

type Slot = Arc<tokio::sync::Mutex<Option<Token>>>;

/// Shows a sign-in to the user; the answer comes to [`TokenStore::answer`].
pub type ShowSignIn<'a> = &'a (dyn Fn(HttpSignIn) + Send + Sync);

/// The tokens of a project.
#[derive(Default)]
pub struct TokenStore {
    /// The lock of a slot is held while its token is fetched, so requests sent together fetch it once.
    slots: Mutex<HashMap<TokenRequest, Slot>>,
    /// Sign-ins under way, by `state`.
    sign_ins: Mutex<HashMap<String, oneshot::Sender<HttpSignInAnswer>>>,
}

/// Forgets a sign-in when the wait for it ends, also by Stop.
struct Waiting<'a> {
    store: &'a TokenStore,
    state: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.store.sign_ins.lock().remove(&self.state);
    }
}

impl TokenStore {
    /// The tokens of `configurations`, from the server unless a kept one is still usable.
    /// Without `show`, a configuration that needs the user to sign in is an error.
    pub async fn acquire(
        &self,
        configurations: &[AuthConfiguration],
        show: Option<ShowSignIn<'_>>,
        cancel: &CancellationToken,
    ) -> IdeResult<AuthTokens> {
        let mut tokens = AuthTokens::default();
        for configuration in configurations {
            let issued = match &configuration.source {
                Source::Mock { access, id } => {
                    Issued { access: access.clone(), id: id.clone(), use_id: configuration.use_id }
                }
                Source::Server(request) => tokio::select! {
                    token = self.token(configuration, request, show) => token?,
                    () = cancel.cancelled() => return Err(IdeError::cancelled()),
                },
            };
            tokens.0.insert(configuration.id.clone(), issued);
        }
        Ok(tokens)
    }

    async fn token(
        &self,
        configuration: &AuthConfiguration,
        request: &TokenRequest,
        show: Option<ShowSignIn<'_>>,
    ) -> IdeResult<Issued> {
        let failed = |message| failed(&configuration.id, message);
        let slot = Arc::clone(self.slots.lock().entry(request.clone()).or_default());
        let mut slot = slot.lock().await;
        let issued = match slot.as_ref().filter(|token| token.usable(SystemTime::now())) {
            Some(token) => token.issued(configuration),
            None => {
                let refreshed = match slot.as_ref() {
                    Some(token) => refresh(request, token, configuration.needs_id).await.map_err(failed)?,
                    None => None,
                };
                let token = match refreshed {
                    Some(token) => token,
                    None => {
                        *slot = None;
                        self.grant(request, show).await.map_err(failed)?
                    }
                };
                slot.insert(token).issued(configuration)
            }
        };
        if configuration.needs_id && issued.id.is_none() {
            let from = display_url(&request.url);
            return Err(failed(format!(
                "no id_token in the response of {from}; most servers need the scope \"openid\" for it"
            )));
        }
        Ok(issued)
    }

    /// A new token, from the start.
    async fn grant(&self, request: &TokenRequest, show: Option<ShowSignIn<'_>>) -> Result<Token, String> {
        let sign_in = match &request.grant {
            Grant::ClientCredentials => {
                let mut form = vec![("grant_type", "client_credentials")];
                form.extend(request.scope.as_deref().map(|scope| ("scope", scope)));
                return fetch(request, &form).await.map_err(|e| e.message);
            }
            Grant::AuthorizationCode(sign_in) => sign_in,
        };
        let show = show.ok_or("sign in first: send a request from an .http file")?;
        let granted = self.sign_in(request, sign_in, show).await?;
        let mut form = vec![
            ("grant_type", "authorization_code"),
            ("code", granted.code.as_str()),
            ("redirect_uri", granted.redirect_uri.as_str()),
        ];
        form.extend(granted.verifier.as_deref().map(|verifier| ("code_verifier", verifier)));
        fetch(request, &form).await.map_err(|e| e.message)
    }

    async fn sign_in(
        &self,
        request: &TokenRequest,
        sign_in: &SignIn,
        show: ShowSignIn<'_>,
    ) -> Result<super::sign_in::Granted, String> {
        let attempt = Attempt::new(request, sign_in)?;
        let (answer, answered) = oneshot::channel();
        let state = attempt.page.state.clone();
        self.sign_ins.lock().insert(state.clone(), answer);
        let _waiting = Waiting { store: self, state };
        show(attempt.page.clone());
        let answer = tokio::time::timeout(SIGN_IN, answered).await;
        attempt.finish(answer.ok().and_then(Result::ok).ok_or("nobody signed in in time")?)
    }

    /// What came of the sign-in `state` ([`HttpSignIn::state`]). One that is over is an error.
    pub fn answer(&self, state: &str, answer: HttpSignInAnswer) -> IdeResult<()> {
        let waiting = self.sign_ins.lock().remove(state);
        waiting.and_then(|waiting| waiting.send(answer).ok()).ok_or_else(|| IdeError::not_found("This sign-in is over"))
    }

    /// The usable tokens kept for `configuration`; never waits.
    fn kept(&self, configuration: &AuthConfiguration) -> Option<Issued> {
        let issued = match &configuration.source {
            Source::Mock { access, id } => {
                Issued { access: access.clone(), id: id.clone(), use_id: configuration.use_id }
            }
            Source::Server(request) => {
                let slot = self.slots.lock().get(request).cloned()?;
                let slot = slot.try_lock().ok()?;
                slot.as_ref().filter(|token| token.usable(SystemTime::now()))?.issued(configuration)
            }
        };
        (!configuration.needs_id || issued.id.is_some()).then_some(issued)
    }

    /// Whether [`Self::acquire`] would ask the server for the token of `configuration`.
    pub fn needs_request(&self, configuration: &AuthConfiguration) -> bool {
        self.kept(configuration).is_none()
    }

    /// The kept tokens of `configurations`; an error when one would have to be fetched.
    pub fn cached(&self, configurations: &[AuthConfiguration]) -> IdeResult<AuthTokens> {
        let token = |configuration: &AuthConfiguration| {
            let id = &configuration.id;
            let token =
                self.kept(configuration).ok_or_else(|| failed(id, "no access token yet, send the request first"))?;
            Ok((id.clone(), token))
        };
        configurations.iter().map(token).collect::<IdeResult<_>>().map(AuthTokens)
    }

    /// Whether the user has to sign in in the browser before `configuration` gives a token.
    pub fn needs_sign_in(&self, configuration: &AuthConfiguration) -> bool {
        let Source::Server(request) = &configuration.source else { return false };
        if request.grant == Grant::ClientCredentials || self.kept(configuration).is_some() {
            return false;
        }
        let slot = self.slots.lock().get(request).cloned();
        !slot.is_some_and(|slot| {
            slot.try_lock().is_ok_and(|slot| slot.as_ref().is_some_and(|token| token.refresh.is_some()))
        })
    }

    /// Stops using the tokens `response` refused, so the next run gets new ones: a revoked token
    /// can look valid here, and one without an expiry time would stay for as long as the project.
    pub fn forget_refused(
        &self,
        configurations: &[AuthConfiguration],
        used: &AuthTokens,
        response: Option<&HttpResponse>,
    ) {
        const GRPC_UNAUTHENTICATED: u32 = 16;
        let refused =
            |r: &HttpResponse| r.status == 401 || r.grpc.as_ref().is_some_and(|s| s.code == GRPC_UNAUTHENTICATED);
        if !response.is_some_and(refused) {
            return;
        }
        let slots = self.slots.lock();
        for configuration in configurations {
            let Source::Server(request) = &configuration.source else { continue };
            // Locked: another request is getting a new token already.
            let Some(mut slot) = slots.get(request).and_then(|slot| slot.try_lock().ok()) else { continue };
            // Not a token another request has fetched since.
            let used = used.0.get(&configuration.id).map(|issued| &issued.access);
            if let Some(token) = slot.as_mut().filter(|token| Some(&token.access) == used) {
                if token.refresh.is_some() && token.refusal == Refusal::None {
                    token.refusal = Refusal::Refused;
                } else {
                    *slot = None;
                }
            }
        }
    }
}

/// `pairs` as `application/x-www-form-urlencoded`.
fn form<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut url = reqwest::Url::parse("form:").expect("a constant URL");
    url.query_pairs_mut().extend_pairs(pairs);
    url.query().unwrap_or_default().to_owned()
}

fn form_value(text: &str) -> String {
    form([("", text)]).split_off(1)
}

fn headers(request: &TokenRequest) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/x-www-form-urlencoded"));
    // GitHub answers with a form otherwise.
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    if let (ClientAuth::Basic, Some(secret)) = (request.client_auth, &request.client_secret) {
        // Both are form-encoded first (RFC 6749, 2.3.1).
        let credentials = format!("{}:{}", form_value(&request.client_id), form_value(secret));
        let mut value = HeaderValue::try_from(format!("Basic {}", STANDARD.encode(credentials)))
            .map_err(|_| "invalid client credentials".to_owned())?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    let mut custom = HeaderMap::new();
    for (name, value) in &request.headers {
        let invalid = || format!("invalid header \"{name}\"");
        let key = HeaderName::try_from(name).map_err(|_| invalid())?;
        custom.append(key, HeaderValue::try_from(value).map_err(|_| invalid())?);
    }
    for name in custom.keys() {
        headers.remove(name);
    }
    headers.extend(custom);
    Ok(headers)
}

/// `grant` with what every request to the token endpoint has.
fn body(request: &TokenRequest, grant: &[(&str, &str)]) -> String {
    let mut pairs = grant.to_vec();
    pairs.extend(request.parameters.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    if request.client_auth != ClientAuth::Basic {
        pairs.push(("client_id", &request.client_id));
    }
    if let (ClientAuth::Body, Some(secret)) = (request.client_auth, &request.client_secret) {
        pairs.push(("client_secret", secret));
    }
    form(pairs)
}

/// Why the token endpoint gave no token. Holds no secret of the request.
struct FetchError {
    message: String,
    /// The server answered and said no; asking the same again is useless.
    refused: bool,
}

impl FetchError {
    fn other(message: String) -> Self {
        Self { message, refused: false }
    }
}

/// A new token for the refresh token of `old`; `None` when there is none or the server does not
/// take it any more.
async fn refresh(request: &TokenRequest, old: &Token, needs_id: bool) -> Result<Option<Token>, String> {
    let Some(refresh_token) = &old.refresh else { return Ok(None) };
    let mut token = match fetch(request, &[("grant_type", "refresh_token"), ("refresh_token", refresh_token)]).await {
        Ok(token) => token,
        Err(error) if error.refused => return Ok(None),
        Err(error) => return Err(error.message),
    };
    // Servers may leave the ID token out, and the old one has expired too.
    if needs_id && old.id.is_some() && token.id.is_none() {
        return Ok(None);
    }
    token.refresh.get_or_insert_with(|| refresh_token.clone());
    if old.refusal == Refusal::Refused {
        token.refusal = Refusal::Refreshed;
    }
    Ok(Some(token))
}

async fn fetch(request: &TokenRequest, grant: &[(&str, &str)]) -> Result<Token, FetchError> {
    let from = display_url(&request.url);
    // The client's id and secret must not follow a redirect to another address.
    let client = if request.verify_certificate { shared_without_redirects() } else { shared_unverified() };
    let sent = client
        .map_err(|e| FetchError::other(e.message))?
        .post(&request.url)
        .headers(headers(request).map_err(FetchError::other)?)
        .body(body(request, grant))
        .timeout(TIMEOUT);
    let transport = |e: reqwest::Error| FetchError::other(format!("{} ({from})", describe(&e.without_url())));
    let mut response = sent.send().await.map_err(transport)?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err(FetchError::other(format!("the response of {from} is too large")));
        }
        bytes.extend_from_slice(&chunk);
    }
    let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let text = |name: &str| answer.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
    let place = format!("({} from {from})", status.as_u16());
    if status.is_redirection() {
        let message = format!("the token request was redirected, and redirects are not followed {place}");
        return Err(FetchError::other(message));
    }
    let refused = |message| FetchError { message, refused: !status.is_server_error() };
    // Some servers report an error with status 200.
    if let Some(error) = text("error") {
        let mut message = brief(error);
        if let Some(description) = text("error_description") {
            message = format!("{message}: {}", brief(description));
        }
        let of_the_grant = grant.iter().filter(|(name, _)| matches!(*name, "code" | "code_verifier" | "refresh_token"));
        for secret in of_the_grant.map(|(_, value)| *value).chain(request.client_secret.as_deref()) {
            message = message.replace(secret, "…");
        }
        return Err(refused(format!("{message} {place}")));
    }
    if !status.is_success() {
        return Err(refused(format!("the server refused the token request {place}")));
    }
    let access =
        text("access_token").ok_or_else(|| FetchError::other(format!("no access_token in the response {place}")))?;
    let seconds = answer.get("expires_in").and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()));
    let lifetime = seconds.and_then(|seconds: f64| Duration::try_from_secs_f64(seconds).ok());
    Ok(Token {
        id: text("id_token").map(str::to_owned),
        refresh: text("refresh_token").map(str::to_owned),
        ..Token::new(access.to_owned(), lifetime, SystemTime::now())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_is_renewed_before_it_expires() {
        let now = SystemTime::UNIX_EPOCH;
        let usable = |lifetime: Option<u64>, after: u64| {
            Token::new("t".into(), lifetime.map(Duration::from_secs), now).usable(now + Duration::from_secs(after))
        };
        assert!(usable(Some(3600), 3569));
        assert!(!usable(Some(3600), 3570));
        // Shorter than a minute: half of it.
        assert!(usable(Some(20), 9));
        assert!(!usable(Some(20), 10));
        assert!(!usable(Some(0), 0));
        assert!(usable(None, 1 << 32));
    }

    #[test]
    fn form_values_are_encoded() {
        assert_eq!(form_value("a b:é&="), "a+b%3A%C3%A9%26%3D");
        assert_eq!(form([("a", "1"), ("a", "x y")]), "a=1&a=x+y");
    }
}

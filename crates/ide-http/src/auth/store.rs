//! Gets access tokens from the authorization server and keeps them, in memory only, until they
//! expire.

use super::AuthTokens;
use super::config::{AuthConfiguration, ClientAuth, Source, TokenRequest, display_url, failed};
use crate::client::{describe, shared_unverified, shared_without_redirects};
use crate::exec::HttpResponse;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// How long the server has to answer.
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RESPONSE: usize = 1 << 20;
/// A token is replaced this long before it expires, or halfway through a shorter life.
const EXPIRY_MARGIN: Duration = Duration::from_secs(30);
const MAX_DESCRIPTION: usize = 500;

struct Token {
    access: String,
    /// When to get another one. Wall-clock time: a monotonic clock can stop while the computer sleeps.
    renew_at: Option<SystemTime>,
}

impl Token {
    fn new(access: String, lifetime: Option<Duration>, now: SystemTime) -> Self {
        let kept = lifetime.map(|lifetime| lifetime - EXPIRY_MARGIN.min(lifetime / 2));
        Self { access, renew_at: kept.and_then(|kept| now.checked_add(kept)) }
    }

    fn usable(&self, now: SystemTime) -> bool {
        self.renew_at.is_none_or(|at| now < at)
    }
}

type Slot = Arc<tokio::sync::Mutex<Option<Token>>>;

/// The access tokens of a project.
#[derive(Default)]
pub struct TokenStore {
    /// The lock of a slot is held while its token is fetched, so requests sent together fetch it once.
    slots: Mutex<HashMap<TokenRequest, Slot>>,
}

impl TokenStore {
    /// The tokens of `configurations`, from the server unless a kept one is still usable.
    pub async fn acquire(
        &self,
        configurations: &[AuthConfiguration],
        cancel: &CancellationToken,
    ) -> IdeResult<AuthTokens> {
        let mut tokens = AuthTokens::default();
        for configuration in configurations {
            let token = match &configuration.source {
                Source::Mock(token) => token.clone(),
                Source::Server(request) => tokio::select! {
                    token = self.token(&configuration.id, request) => token?,
                    () = cancel.cancelled() => return Err(IdeError::cancelled()),
                },
            };
            tokens.0.insert(configuration.id.clone(), token);
        }
        Ok(tokens)
    }

    async fn token(&self, id: &str, request: &TokenRequest) -> IdeResult<String> {
        let slot = Arc::clone(self.slots.lock().entry(request.clone()).or_default());
        let mut slot = slot.lock().await;
        if let Some(token) = slot.as_ref().filter(|token| token.usable(SystemTime::now())) {
            return Ok(token.access.clone());
        }
        *slot = None;
        let token = fetch(id, request).await?;
        Ok(slot.insert(token).access.clone())
    }

    /// The usable token kept for `configuration`; never waits.
    fn kept(&self, configuration: &AuthConfiguration) -> Option<String> {
        match &configuration.source {
            Source::Mock(token) => Some(token.clone()),
            Source::Server(request) => {
                let slot = self.slots.lock().get(request).cloned()?;
                let slot = slot.try_lock().ok()?;
                slot.as_ref().filter(|token| token.usable(SystemTime::now())).map(|token| token.access.clone())
            }
        }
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

    /// Drops the tokens `response` refused, so the next run gets new ones: a revoked token can
    /// look valid here, and one without an expiry time would stay for as long as the project.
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
        let mut slots = self.slots.lock();
        for configuration in configurations {
            // Not a token another request has fetched since.
            if let Source::Server(request) = &configuration.source
                && self::kept_in(&slots, request).is_some_and(|kept| used.0.get(&configuration.id) == Some(&kept))
            {
                slots.remove(request);
            }
        }
    }
}

fn kept_in(slots: &HashMap<TokenRequest, Slot>, request: &TokenRequest) -> Option<String> {
    slots.get(request)?.try_lock().ok()?.as_ref().map(|token| token.access.clone())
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

fn body(request: &TokenRequest) -> String {
    let mut pairs: Vec<(&str, &str)> = request.parameters.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    if request.client_auth != ClientAuth::Basic {
        pairs.push(("client_id", &request.client_id));
    }
    if let (ClientAuth::Body, Some(secret)) = (request.client_auth, &request.client_secret) {
        pairs.push(("client_secret", secret));
    }
    form(pairs)
}

async fn fetch(id: &str, request: &TokenRequest) -> IdeResult<Token> {
    let from = display_url(&request.url);
    // The client's id and secret must not follow a redirect to another address.
    let client = if request.verify_certificate { shared_without_redirects()? } else { shared_unverified()? };
    let sent = client
        .post(&request.url)
        .headers(headers(request).map_err(|message| failed(id, message))?)
        .body(body(request))
        .timeout(TIMEOUT);
    let transport = |e: reqwest::Error| failed(id, format!("{} ({from})", describe(&e.without_url())));
    let mut response = sent.send().await.map_err(transport)?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err(failed(id, format!("the response of {from} is too large")));
        }
        bytes.extend_from_slice(&chunk);
    }
    let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let text = |name: &str| answer.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
    let place = format!("({} from {from})", status.as_u16());
    if status.is_redirection() {
        return Err(failed(id, format!("the token request was redirected, and redirects are not followed {place}")));
    }
    // Some servers report an error with status 200.
    if let Some(error) = text("error") {
        let mut message = error.to_owned();
        if let Some(description) = text("error_description") {
            let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
            message.push_str(": ");
            message.extend(description.chars().take(MAX_DESCRIPTION));
        }
        if let Some(secret) = &request.client_secret {
            message = message.replace(secret.as_str(), "…");
        }
        return Err(failed(id, format!("{message} {place}")));
    }
    if !status.is_success() {
        return Err(failed(id, format!("the server refused the token request {place}")));
    }
    let access = text("access_token").ok_or_else(|| failed(id, format!("no access_token in the response {place}")))?;
    let seconds = answer.get("expires_in").and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()));
    let lifetime = seconds.and_then(|seconds: f64| Duration::try_from_secs_f64(seconds).ok());
    Ok(Token::new(access.to_owned(), lifetime, SystemTime::now()))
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

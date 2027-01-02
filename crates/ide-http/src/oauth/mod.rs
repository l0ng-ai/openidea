//! What every OAuth 2.0 sign-in in the web browser needs (RFC 8252): the PKCE proof, the listener
//! the browser comes back to ([`Callback`]) and requests to a token endpoint. Finding the
//! authorization server and keeping the tokens is up to the caller.

mod callback;

pub use callback::Callback;

use crate::client::describe;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_ANSWER: usize = 1 << 20;
const MAX_DESCRIPTION: usize = 240;

/// 244 random bits from the operating system, as a `state` or a PKCE verifier.
pub fn random() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

/// The `S256` code challenge of `verifier` (RFC 7636).
pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Where a client's id and secret go in a request to the token endpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClientAuth {
    /// A public client: only its id, in the body.
    None,
    Basic,
    Body,
}

/// The app, as the authorization server knows it.
#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    pub auth: ClientAuth,
}

/// What a token endpoint gave.
pub struct Tokens {
    pub access: String,
    /// OpenID Connect's `id_token`.
    pub id: Option<String>,
    pub refresh: Option<String>,
    pub lifetime: Option<Duration>,
}

/// Why a token endpoint gave nothing.
#[derive(Debug)]
pub struct TokenError {
    /// The server's error code (RFC 6749, 5.2), such as `invalid_grant`; `None` when it gave none
    /// or did not answer.
    pub code: Option<String>,
    /// The server answered and said no; asking the same again is useless.
    pub refused: bool,
    /// For the user: holds no secret of the request.
    pub message: String,
}

impl TokenError {
    pub(crate) fn other(message: String) -> Self {
        Self { code: None, refused: false, message }
    }
}

/// Posts `form` to the token endpoint `url`, with `headers` in place of the usual ones of the same
/// name. `http` must not follow redirects: the form holds secrets.
pub async fn request_tokens(
    http: &reqwest::Client,
    url: &str,
    client: &Client,
    form: &[(&str, &str)],
    headers: HeaderMap,
) -> Result<Tokens, TokenError> {
    let from = display_url(url);
    let answer =
        post_form(http, url, client, form, headers).await.map_err(|e| TokenError::other(format!("{e} ({from})")))?;
    let status = answer.status;
    let place = format!("({} from {from})", status.as_u16());
    if status.is_redirection() {
        let message = format!("the token request was redirected, and redirects are not followed {place}");
        return Err(TokenError::other(message));
    }
    let refused = !status.is_server_error();
    let text = |name: &str| answer.body.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
    // Some servers report an error with status 200.
    if let Some(code) = text("error") {
        let mut message = brief(code);
        if let Some(description) = text("error_description") {
            message = format!("{message}: {}", brief(description));
        }
        let of_the_form = form.iter().filter(|(name, _)| matches!(*name, "code" | "code_verifier" | "refresh_token"));
        let secrets = of_the_form.map(|(_, value)| *value).chain(client.secret.as_deref());
        for secret in secrets.filter(|secret| !secret.is_empty()) {
            message = message.replace(secret, "…");
        }
        return Err(TokenError { code: Some(code.to_owned()), refused, message: format!("{message} {place}") });
    }
    if !status.is_success() {
        let message = format!("the server refused the token request {place}");
        return Err(TokenError { code: None, refused, message });
    }
    let access =
        text("access_token").ok_or_else(|| TokenError::other(format!("no access_token in the response {place}")))?;
    let seconds = answer.body.get("expires_in").and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()));
    Ok(Tokens {
        access: access.to_owned(),
        id: text("id_token").map(str::to_owned),
        refresh: text("refresh_token").map(str::to_owned),
        lifetime: seconds.and_then(|seconds: f64| Duration::try_from_secs_f64(seconds).ok()),
    })
}

/// Asks the revocation endpoint `url` (RFC 7009) to end `token`.
pub async fn revoke(http: &reqwest::Client, url: &str, client: &Client, token: &str) -> Result<(), String> {
    let answer = post_form(http, url, client, &[("token", token)], HeaderMap::new()).await?;
    if answer.status.is_success() { Ok(()) } else { Err(format!("HTTP {}", answer.status.as_u16())) }
}

struct Answer {
    status: reqwest::StatusCode,
    /// `Null` when it is not JSON.
    body: Value,
}

async fn post_form(
    http: &reqwest::Client,
    url: &str,
    client: &Client,
    form: &[(&str, &str)],
    custom: HeaderMap,
) -> Result<Answer, String> {
    let mut pairs = form.to_vec();
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/x-www-form-urlencoded"));
    // GitHub answers with a form otherwise.
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    match (client.auth, client.secret.as_deref()) {
        (ClientAuth::Basic, secret) => {
            // Both are form-encoded first (RFC 6749, 2.3.1).
            let credentials = format!("{}:{}", form_value(&client.id), form_value(secret.unwrap_or_default()));
            let mut value = HeaderValue::try_from(format!("Basic {}", STANDARD.encode(credentials)))
                .map_err(|_| "invalid client credentials".to_owned())?;
            value.set_sensitive(true);
            headers.insert(AUTHORIZATION, value);
        }
        (ClientAuth::Body, Some(secret)) => {
            pairs.extend([("client_id", client.id.as_str()), ("client_secret", secret)])
        }
        (ClientAuth::Body | ClientAuth::None, _) => pairs.push(("client_id", &client.id)),
    }
    for name in custom.keys() {
        headers.remove(name);
    }
    headers.extend(custom);
    let body: Vec<String> = pairs.iter().map(|(k, v)| format!("{}={}", form_value(k), form_value(v))).collect();
    let transport = |e: reqwest::Error| describe(&e.without_url());
    let mut response =
        http.post(url).headers(headers).body(body.join("&")).timeout(TIMEOUT).send().await.map_err(transport)?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len() + chunk.len() > MAX_ANSWER {
            return Err("the response is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Answer { status, body: serde_json::from_slice(&bytes).unwrap_or_default() })
}

/// `value` as `application/x-www-form-urlencoded` writes it.
fn form_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'*' | b'-' | b'.' | b'_' => out.push(byte.into()),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// A server's description of an error, short and on one line.
pub fn brief(description: &str) -> String {
    let line = description.split_whitespace().collect::<Vec<_>>().join(" ");
    line.chars().filter(|c| !c.is_control()).take(MAX_DESCRIPTION).collect()
}

/// `url` for a message: no user info, query or fragment, which can hold secrets.
pub fn display_url(url: &str) -> String {
    match url.parse::<reqwest::Url>() {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.into()
        }
        Err(_) => url.split(['?', '#']).next().unwrap_or_default().to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn the_challenge_is_the_one_of_rfc_7636() {
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert!((43..=128).contains(&random().len()));
        assert_ne!(random(), random());
    }

    #[test]
    fn form_values_are_encoded() {
        assert_eq!(form_value("a b:é&="), "a+b%3A%C3%A9%26%3D");
    }

    /// Answers one request with `reply`; returns what it got.
    async fn serve(reply: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/token?tenant=1", listener.local_addr().unwrap());
        let served = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut got = String::new();
            let mut buffer = [0; 4096];
            loop {
                let count = stream.read(&mut buffer).await.unwrap();
                got.push_str(std::str::from_utf8(&buffer[..count]).unwrap());
                let Some((head, body)) = got.split_once("\r\n\r\n") else { continue };
                let length = head.lines().find_map(|l| l.strip_prefix("content-length: ")).unwrap();
                if body.len() == length.parse::<usize>().unwrap() {
                    break;
                }
            }
            stream.write_all(reply.as_bytes()).await.unwrap();
            got
        });
        (url, served)
    }

    async fn request(client: &Client, reply: &'static str) -> (Result<Tokens, TokenError>, String) {
        let (url, served) = serve(reply).await;
        let http = crate::client::build_with_redirect(
            &ide_core::proxy_settings::ProxySettings {
                mode: ide_core::proxy_settings::ProxyMode::None,
                ..Default::default()
            },
            reqwest::redirect::Policy::none(),
        )
        .unwrap();
        let form = [("grant_type", "refresh_token"), ("refresh_token", "r&1")];
        let answer = request_tokens(&http, &url, client, &form, HeaderMap::new()).await;
        (answer, served.await.unwrap())
    }

    const OK: &str = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"access_token\":\"a1\",\"expires_in\":\"60\"}";

    #[tokio::test]
    async fn the_client_identifies_itself_as_the_server_asks() {
        let client = |auth, secret: Option<&str>| Client { id: "id:1".into(), secret: secret.map(Into::into), auth };
        let (answer, got) = request(&client(ClientAuth::None, None), OK).await;
        let tokens = answer.unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(
            (tokens.access.as_str(), tokens.refresh, tokens.lifetime),
            ("a1", None, Some(Duration::from_secs(60)))
        );
        assert!(got.ends_with("\r\n\r\ngrant_type=refresh_token&refresh_token=r%261&client_id=id%3A1"), "{got}");
        assert!(!got.to_lowercase().contains("authorization:"), "{got}");

        let (_, got) = request(&client(ClientAuth::Basic, Some("s 1")), OK).await;
        assert!(got.contains(&format!("authorization: Basic {}", STANDARD.encode("id%3A1:s+1"))), "{got}");
        assert!(got.ends_with("refresh_token=r%261"), "{got}");

        let (_, got) = request(&client(ClientAuth::Body, Some("s 1")), OK).await;
        assert!(got.ends_with("&client_id=id%3A1&client_secret=s+1"), "{got}");
    }

    #[tokio::test]
    async fn errors_name_the_reason_and_hold_no_secret() {
        let client = Client { id: "id".into(), secret: Some("s3cret".into()), auth: ClientAuth::Body };
        let (answer, _) = request(
            &client,
            "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n\
             {\"error\":\"invalid_grant\",\"error_description\":\"r&1 of\\n s3cret expired\"}",
        )
        .await;
        let error = answer.err().unwrap();
        assert_eq!(error.code.as_deref(), Some("invalid_grant"));
        assert!(error.message.starts_with("invalid_grant: … of … expired (400 from http://127.0.0.1:"), "{error:?}");
        assert!(!error.message.contains("tenant"), "{error:?}");

        let redirect = "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:9/\r\nConnection: close\r\n\r\n";
        let (answer, _) = request(&client, redirect).await;
        let error = answer.err().unwrap();
        assert!(error.code.is_none() && error.message.contains("redirects are not followed (307"), "{error:?}");
    }
}

//! Docker registry connection tests. A blank username checks the registry's `/v2/` API
//! anonymously — one Bearer token request without credentials when the registry asks for one
//! — and otherwise runs `docker login <registry>` with the user's own Docker configuration
//! and stdin closed, so the Docker CLI signs in with its stored credentials or fails without
//! prompting. An explicit username keeps logging in with `docker login` in a temporary config.
//!
//! The anonymous probe sends no credentials. Redirects are never followed.

use crate::{DockerEndpoint, RegistryAuth, login_cancellable, login_in};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde_json::Value;
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESPONSE: usize = 1024 * 1024;

const ANONYMOUS_OK: &str = "Connected anonymously";
const CLI_CREDENTIALS_OK: &str = "Connected with Docker CLI credentials";

/// Tests `registry`. A blank `username` checks anonymous access to `/v2/` and, if that does
/// not succeed, lets the Docker CLI sign in with the credentials configured for that
/// registry; a username logs in with `password` through `ep`'s daemon, as before.
pub fn test_registry_connection(
    ep: &DockerEndpoint,
    address: &str,
    username: &str,
    password: Option<&str>,
) -> IdeResult<String> {
    test_registry_connection_cancellable(ep, address, username, password, &CancellationToken::new())
}

/// [`test_registry_connection`] with a cancellation signal (the dialog's Test Connection
/// request). Cancelling stops the probe and kills a running Docker CLI child.
pub fn test_registry_connection_cancellable(
    ep: &DockerEndpoint,
    address: &str,
    username: &str,
    password: Option<&str>,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    if username.trim().is_empty() {
        return test_blank_username(ep, address, cancel);
    }
    let password = password.ok_or_else(|| IdeError::invalid("enter the registry password"))?;
    login_cancellable(
        ep,
        &RegistryAuth {
            address: address.trim().to_owned(),
            username: username.trim().to_owned(),
            password: password.to_owned(),
        },
        cancel,
    )
}

fn test_blank_username(ep: &DockerEndpoint, address: &str, cancel: &CancellationToken) -> IdeResult<String> {
    check_cancel(cancel)?;
    let target = Target::parse(address)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| IdeError::internal(format!("cannot start the registry probe: {e}")))?;
    let probe = runtime.block_on(async {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(IdeError::cancelled()),
            result = probe_anonymous(&target, cancel) => result,
        }
    });
    match probe {
        Ok(()) => Ok(ANONYMOUS_OK.to_owned()),
        // Cancellation and timeout end the test instead of starting a login that could
        // outlive the request or wait on a registry that is not answering.
        Err(error) if matches!(error.kind, ErrorKind::Cancelled | ErrorKind::TimedOut) => Err(error),
        Err(error) => {
            let out = login_in(ep, None, &target.canonical, None, Some(cancel))?;
            if out.success {
                Ok(CLI_CREDENTIALS_OK.to_owned())
            } else {
                // The registry still refused access. An authentication refusal becomes the
                // sign-in hint; a transport/HTTP failure keeps its classified error.
                Err(error)
            }
        }
    }
}

fn sign_in_required(host: &str) -> IdeError {
    IdeError::new(
        ErrorKind::PermissionDenied,
        format!(
            "Authentication required: {host} does not allow anonymous access. Run docker login {host} or enter a username and password."
        ),
    )
}

// ---------------------------------------------------------------------------
// Anonymous probe

async fn probe_anonymous(target: &Target, cancel: &CancellationToken) -> IdeResult<()> {
    let deadline = Deadline::new();
    let client = build_client(target, deadline)?;
    let first = get_v2(&client, target, None, cancel, deadline).await?;
    match first.status {
        200 => {
            if looks_like_html(&first) {
                return Err(html_error(target));
            }
            return Ok(());
        }
        401 | 403 => {}
        status => return Err(status_error(target, status)),
    }

    let challenges = challenges_from_headers(&first.headers);
    let Some(bearer) = challenges.iter().find(|challenge| challenge.scheme == "bearer") else {
        return Err(sign_in_required(&target.canonical));
    };
    let Some(realm) = bearer.realm().and_then(parse_realm_url) else {
        return Err(sign_in_required(&target.canonical));
    };
    match request_token(&client, target, bearer, &realm, cancel, deadline).await? {
        TokenReply::Token(token) => {
            let retry = get_v2(&client, target, Some(&format!("Bearer {token}")), cancel, deadline).await?;
            match retry.status {
                200 => {
                    if looks_like_html(&retry) {
                        return Err(html_error(target));
                    }
                    Ok(())
                }
                401 | 403 => Err(sign_in_required(&target.canonical)),
                status => Err(status_error(target, status)),
            }
        }
        TokenReply::Rejected => Err(sign_in_required(&target.canonical)),
    }
}

fn looks_like_html(response: &Response) -> bool {
    if response
        .headers
        .iter()
        .any(|(name, value)| name == "content-type" && value.to_ascii_lowercase().contains("text/html"))
    {
        return true;
    }
    let body = String::from_utf8_lossy(&response.body);
    let trimmed = body.trim_start();
    trimmed.starts_with('<') && trimmed.len() > 1
}

fn html_error(target: &Target) -> IdeError {
    IdeError::invalid(format!(
        "Invalid registry: {} returned an HTML page instead of the Docker Registry API. Check the address.",
        target.canonical
    ))
}

async fn get_v2(
    client: &reqwest::Client,
    target: &Target,
    authorization: Option<&str>,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<Response> {
    http_get(client, &target.http, "/v2/", authorization, &target.canonical, cancel, deadline).await
}

enum TokenReply {
    Token(String),
    /// The token service refused the anonymous request (HTTP 401 or 403).
    Rejected,
}

async fn request_token(
    client: &reqwest::Client,
    target: &Target,
    challenge: &AuthChallenge,
    realm: &ParsedRealm,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<TokenReply> {
    let mut path = realm.path.clone();
    let mut separator = if path.contains('?') { '&' } else { '?' };
    for (key, value) in [("service", challenge.service()), ("scope", challenge.scope())] {
        if let Some(value) = value {
            path.push(separator);
            path.push_str(key);
            path.push('=');
            path.push_str(&percent_encode(value));
            separator = '&';
        }
    }
    let response = http_get(client, &realm.http, &path, None, &target.canonical, cancel, deadline).await?;
    match response.status {
        200 => {}
        401 | 403 => return Ok(TokenReply::Rejected),
        status @ 500..=599 => {
            return Err(IdeError::new(
                ErrorKind::Unavailable,
                format!("Authentication error: token service for {} returned HTTP {status}", target.canonical),
            ));
        }
        status => {
            return Err(IdeError::new(
                ErrorKind::Protocol,
                format!("Authentication error: token service for {} returned HTTP {status}", target.canonical),
            ));
        }
    }
    let body: Value = serde_json::from_slice(&response.body).map_err(|_| {
        IdeError::new(
            ErrorKind::Protocol,
            format!("Authentication error: token service for {} returned an invalid response", target.canonical),
        )
    })?;
    for key in ["token", "access_token"] {
        if let Some(token) = body.get(key).and_then(Value::as_str)
            && !token.trim().is_empty()
        {
            return Ok(TokenReply::Token(token.to_owned()));
        }
    }
    Err(IdeError::new(
        ErrorKind::Protocol,
        format!("Authentication error: token service for {} returned no token", target.canonical),
    ))
}

// ---------------------------------------------------------------------------
// Challenges

#[derive(Clone, Debug, PartialEq, Eq)]
struct AuthChallenge {
    scheme: String,
    params: BTreeMap<String, String>,
}

impl AuthChallenge {
    fn realm(&self) -> Option<&str> {
        self.params.get("realm").map(String::as_str).filter(|realm| !realm.trim().is_empty())
    }
    fn service(&self) -> Option<&str> {
        self.params.get("service").map(String::as_str).filter(|value| !value.trim().is_empty())
    }
    fn scope(&self) -> Option<&str> {
        self.params.get("scope").map(String::as_str).filter(|value| !value.trim().is_empty())
    }
}

fn challenges_from_headers(headers: &[(String, String)]) -> Vec<AuthChallenge> {
    let mut out = Vec::new();
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("www-authenticate") {
            out.extend(parse_challenges(value));
        }
    }
    out
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(c, '!' | '#' | '$' | '%' | '&' | '\'' | '*' | '+' | '-' | '.' | '^' | '_' | '`' | '|' | '~')
}

/// Parses every challenge in one `WWW-Authenticate` value, including multiple schemes
/// separated by commas and quoted values containing commas or escaped quotes.
fn parse_challenges(input: &str) -> Vec<AuthChallenge> {
    let chars: Vec<char> = input.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && matches!(chars[i], ' ' | '\t' | ',') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let scheme_start = i;
        while i < chars.len() && is_token_char(chars[i]) {
            i += 1;
        }
        if i == scheme_start {
            i += 1;
            continue;
        }
        let scheme: String = chars[scheme_start..i].iter().collect::<String>().to_ascii_lowercase();
        let mut params = BTreeMap::new();
        loop {
            let mut after_comma = false;
            while i < chars.len() && matches!(chars[i], ' ' | '\t') {
                i += 1;
            }
            if i >= chars.len() {
                break;
            }
            if chars[i] == ',' {
                after_comma = true;
                i += 1;
                while i < chars.len() && matches!(chars[i], ' ' | '\t') {
                    i += 1;
                }
                if i >= chars.len() {
                    break;
                }
            }
            let token_start = i;
            while i < chars.len() && is_token_char(chars[i]) {
                i += 1;
            }
            if i == token_start {
                while i < chars.len() && chars[i] != ',' {
                    i += 1;
                }
                continue;
            }
            let key: String = chars[token_start..i].iter().collect::<String>().to_ascii_lowercase();
            let mut peek = i;
            while peek < chars.len() && matches!(chars[peek], ' ' | '\t') {
                peek += 1;
            }
            if peek < chars.len() && chars[peek] == '=' {
                i = peek + 1;
                while i < chars.len() && matches!(chars[i], ' ' | '\t') {
                    i += 1;
                }
                let mut value = String::new();
                if i < chars.len() && chars[i] == '"' {
                    i += 1;
                    while i < chars.len() {
                        match chars[i] {
                            '\\' if i + 1 < chars.len() => {
                                value.push(chars[i + 1]);
                                i += 2;
                            }
                            '"' => {
                                i += 1;
                                break;
                            }
                            c => {
                                value.push(c);
                                i += 1;
                            }
                        }
                    }
                } else {
                    let value_start = i;
                    while i < chars.len() && chars[i] != ',' && !chars[i].is_whitespace() {
                        i += 1;
                    }
                    value = chars[value_start..i].iter().collect();
                }
                params.entry(key).or_insert(value);
            } else if after_comma {
                // A token after a comma that is not `name=value` starts the next challenge.
                i = token_start;
                break;
            }
            // A bare token after a scheme is a token68 value for this challenge; ignore it.
        }
        out.push(AuthChallenge { scheme, params });
    }
    out
}

fn status_error(target: &Target, status: u16) -> IdeError {
    match status {
        404 | 410 => IdeError::invalid(format!(
            "Invalid registry: {} does not expose the Docker Registry API (/v2/ returned HTTP {status})",
            target.canonical
        )),
        500..=599 => {
            IdeError::unavailable(format!("Registry error: {} returned HTTP {status} for /v2/", target.canonical))
        }
        _ => IdeError::new(
            ErrorKind::Protocol,
            format!("Registry error: {} returned HTTP {status} for /v2/", target.canonical),
        ),
    }
}

fn timed_out(label: &str) -> IdeError {
    IdeError::new(ErrorKind::TimedOut, format!("Network error: timed out contacting {label}"))
}

fn network_error(host: &str, detail: impl std::fmt::Display) -> IdeError {
    IdeError::unavailable(format!("Network error: cannot reach {host}: {detail}"))
}

fn tls_error(host: &str, detail: impl std::fmt::Display) -> IdeError {
    IdeError::unavailable(format!("TLS error: {host}: {detail}"))
}

fn protocol_incomplete(label: &str) -> IdeError {
    IdeError::new(
        ErrorKind::Protocol,
        format!("Registry error: {label} returned an incomplete or invalid HTTP response"),
    )
}

fn response_too_large(label: &str) -> IdeError {
    IdeError::new(ErrorKind::Protocol, format!("Registry error: {label} returned a response that is too large"))
}

fn check_cancel(cancel: &CancellationToken) -> IdeResult<()> {
    if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(()) }
}

// ---------------------------------------------------------------------------
// Registry address and HTTP(S) requests

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Scheme {
    Http,
    Https,
}

impl Scheme {
    fn default_port(self) -> u16 {
        match self {
            Scheme::Http => 80,
            Scheme::Https => 443,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Scheme::Http => "http",
            Scheme::Https => "https",
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Deadline {
    at: Instant,
}

impl Deadline {
    fn new() -> Self {
        Self { at: Instant::now() + TOTAL_TIMEOUT }
    }
    fn remaining(&self) -> IdeResult<Duration> {
        let remaining = self.at.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            Err(IdeError::new(ErrorKind::TimedOut, "Network error: timed out contacting the registry"))
        } else {
            Ok(remaining)
        }
    }
    fn tokio_at(&self) -> tokio::time::Instant {
        tokio::time::Instant::from_std(self.at)
    }
}

#[derive(Clone, Debug)]
struct HttpTarget {
    scheme: Scheme,
    /// Authority with the port unless it is the scheme's default.
    host_header: String,
}

impl HttpTarget {
    fn url(&self, path: &str) -> String {
        format!("{}://{}{}", self.scheme.as_str(), self.host_header, path)
    }
}

struct Target {
    canonical: String,
    http: HttpTarget,
}

impl Target {
    fn parse(address: &str) -> IdeResult<Self> {
        let raw = address.trim();
        if raw.is_empty() {
            return Err(IdeError::invalid("Invalid registry address: enter a registry address"));
        }
        if raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(IdeError::invalid("Invalid registry address: it must not contain spaces"));
        }
        let (explicit_scheme, rest) = if let Some(rest) = raw.strip_prefix("http://") {
            (Some(Scheme::Http), rest)
        } else if let Some(rest) = raw.strip_prefix("https://") {
            (Some(Scheme::Https), rest)
        } else if raw.contains("://") {
            return Err(IdeError::invalid("Invalid registry address: only http:// and https:// are supported"));
        } else {
            (None, raw)
        };
        if rest.contains(['?', '#']) {
            return Err(IdeError::invalid(
                "Invalid registry address: enter only the registry host, without a query or fragment",
            ));
        }
        let authority = rest.split('/').next().unwrap_or("");
        if authority.is_empty() {
            return Err(IdeError::invalid("Invalid registry address: enter a registry address"));
        }
        if authority.contains('@') {
            return Err(IdeError::invalid("Invalid registry address: enter a host, not user credentials"));
        }
        let (host, is_v6, port_option) = split_host_port(authority)?;
        let host = host.to_ascii_lowercase();
        if host.is_empty() || host.starts_with('-') || !valid_host(&host, is_v6) {
            return Err(IdeError::invalid("Invalid registry address: it is not a valid host name"));
        }
        let scheme = explicit_scheme.unwrap_or(if is_loopback(&host) { Scheme::Http } else { Scheme::Https });
        let port = port_option.unwrap_or_else(|| scheme.default_port());
        if port == 0 {
            return Err(IdeError::invalid("Invalid registry address: the port must be between 1 and 65535"));
        }
        let hub_alias = port_option.is_none()
            && matches!(
                host.as_str(),
                "docker.io" | "index.docker.io" | "registry-1.docker.io" | "registry.hub.docker.com" | "hub.docker.com"
            );
        let (canonical, display_host) = if hub_alias {
            ("docker.io".to_owned(), "registry-1.docker.io".to_owned())
        } else {
            let display = if is_v6 { format!("[{host}]") } else { host };
            let canonical = match port_option {
                Some(port) => format!("{display}:{port}"),
                None => display.clone(),
            };
            (canonical, display)
        };
        let host_header = if port == scheme.default_port() { display_host } else { format!("{display_host}:{port}") };
        Ok(Self { canonical, http: HttpTarget { scheme, host_header } })
    }
}

fn split_host_port(authority: &str) -> IdeResult<(String, bool, Option<u16>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let Some((host, tail)) = rest.split_once(']') else {
            return Err(IdeError::invalid("Invalid registry address: an IPv6 address needs a closing bracket"));
        };
        let port = if tail.is_empty() {
            None
        } else if let Some(port) = tail.strip_prefix(':') {
            Some(parse_port(port)?)
        } else {
            return Err(IdeError::invalid("Invalid registry address: unexpected text after the IPv6 address"));
        };
        return Ok((host.to_owned(), true, port));
    }
    let mut parts = authority.split(':');
    let host = parts.next().unwrap_or("").to_owned();
    let port = match parts.next() {
        Some(port) => Some(parse_port(port)?),
        None => None,
    };
    if parts.next().is_some() {
        return Err(IdeError::invalid("Invalid registry address: an IPv6 address needs brackets"));
    }
    Ok((host, false, port))
}

fn parse_port(port: &str) -> IdeResult<u16> {
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(IdeError::invalid("Invalid registry address: the port must be a number"));
    }
    port.parse::<u16>().map_err(|_| IdeError::invalid("Invalid registry address: the port must be between 1 and 65535"))
}

fn valid_host(host: &str, is_v6: bool) -> bool {
    if is_v6 {
        return host.parse::<std::net::Ipv6Addr>().is_ok();
    }
    host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        && host.bytes().any(|b| b.is_ascii_alphanumeric())
}

fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

struct ParsedRealm {
    http: HttpTarget,
    path: String,
}

fn parse_realm_url(raw: &str) -> Option<ParsedRealm> {
    let raw = raw.trim();
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let (scheme, rest) = if let Some(rest) = raw.strip_prefix("https://") {
        (Scheme::Https, rest)
    } else {
        (Scheme::Http, raw.strip_prefix("http://")?)
    };
    let (authority, suffix) = match rest.find(['/', '?', '#']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, is_v6, port_option) = split_host_port(authority).ok()?;
    let host = host.to_ascii_lowercase();
    if host.is_empty() || host.starts_with('-') || !valid_host(&host, is_v6) {
        return None;
    }
    let port = port_option.unwrap_or_else(|| scheme.default_port());
    if port == 0 {
        return None;
    }
    let display = if is_v6 { format!("[{host}]") } else { host.clone() };
    let host_header = if port == scheme.default_port() { display } else { format!("{display}:{port}") };
    let suffix = suffix.split('#').next().unwrap_or("");
    let path = if suffix.is_empty() {
        "/".to_owned()
    } else if suffix.starts_with('/') {
        suffix.to_owned()
    } else if suffix.starts_with('?') {
        format!("/{suffix}")
    } else {
        return None;
    };
    Some(ParsedRealm { http: HttpTarget { scheme, host_header }, path })
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn tls_config() -> Result<rustls::ClientConfig, String> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_platform_verifier()
        .map_err(|e| e.to_string())
        .map(|builder| builder.with_no_client_auth())
}

fn build_client(target: &Target, deadline: Deadline) -> IdeResult<reqwest::Client> {
    let tls = tls_config().map_err(|e| tls_error(&target.canonical, e))?;
    let remaining = deadline.remaining()?;
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .tls_backend_preconfigured(tls)
        .connect_timeout(CONNECT_TIMEOUT.min(remaining))
        .read_timeout(IO_TIMEOUT)
        .user_agent(format!("OpenIDEA/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| IdeError::internal(format!("HTTP client: {e}")))
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

async fn http_get(
    client: &reqwest::Client,
    target: &HttpTarget,
    path: &str,
    authorization: Option<&str>,
    label: &str,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<Response> {
    check_cancel(cancel)?;
    deadline.remaining()?;
    if path.bytes().any(|b| b <= 0x20 || b == 0x7f) || path.starts_with("//") {
        return Err(IdeError::new(ErrorKind::Protocol, format!("Registry error: {label} has an invalid request path")));
    }
    let url = target.url(path);
    let mut request = client.get(&url).header("Accept", "application/json").header("Accept-Encoding", "identity");
    if let Some(authorization) = authorization {
        request = request.header("Authorization", authorization);
    }
    let future = async {
        let response = request.send().await.map_err(|error| classify_request_error(target.scheme, label, error))?;
        read_response(response, label).await
    };
    match tokio::time::timeout_at(deadline.tokio_at(), future).await {
        Ok(result) => result,
        Err(_) => Err(timed_out(label)),
    }
}

async fn read_response(mut response: reqwest::Response, label: &str) -> IdeResult<Response> {
    let status = response.status().as_u16();
    let headers: Vec<(String, String)> = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (name.as_str().to_ascii_lowercase(), String::from_utf8_lossy(value.as_bytes()).into_owned())
        })
        .collect();
    let encoded = headers
        .iter()
        .any(|(name, value)| name == "content-encoding" && !value.trim().eq_ignore_ascii_case("identity"));
    let declared = response.content_length();
    if declared.is_some_and(|length| length > MAX_RESPONSE as u64) {
        return Err(response_too_large(label));
    }
    let mut body = Vec::new();
    if status != 204 && status != 304 && !(100..200).contains(&status) {
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if body.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                        return Err(response_too_large(label));
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(error) if error.is_timeout() => return Err(timed_out(label)),
                Err(_) => return Err(protocol_incomplete(label)),
            }
        }
    }
    if !encoded
        && let Some(length) = declared
        && body.len() != length as usize
    {
        return Err(protocol_incomplete(label));
    }
    Ok(Response { status, headers, body })
}

fn classify_request_error(scheme: Scheme, label: &str, error: reqwest::Error) -> IdeError {
    let timeout = error.is_timeout();
    let body_or_decode = error.is_body() || error.is_decode();
    let error = error.without_url();
    let detail = error_chain(&error);
    if timeout {
        return timed_out(label);
    }
    if scheme == Scheme::Https && looks_like_tls_error(&detail) {
        return tls_error(label, detail);
    }
    if body_or_decode {
        return protocol_incomplete(label);
    }
    network_error(label, detail)
}

fn error_chain(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(current) = source {
        let text = current.to_string();
        if !text.is_empty() && !parts.iter().any(|part| part == &text) {
            parts.push(text);
        }
        source = current.source();
    }
    parts.join(": ")
}

fn looks_like_tls_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    ["tls", "ssl", "certificate", "handshake", "webpki", "pki", "peer", "rustls", "invalid dnsname"]
        .iter()
        .any(|needle| lower.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenges_parse_multiple_schemes_and_quoted_commas() {
        let parsed = parse_challenges(
            "Basic realm=\"local\", Bearer realm=\"https://auth.example/token?x=1,2\",service=\"registry\",scope=\"repository:a,b:pull,push\"",
        );
        assert_eq!(parsed.len(), 2, "{parsed:?}");
        assert_eq!(parsed[0].scheme, "basic");
        assert_eq!(parsed[1].scheme, "bearer");
        assert_eq!(parsed[1].realm(), Some("https://auth.example/token?x=1,2"));
        assert_eq!(parsed[1].service(), Some("registry"));
        assert_eq!(parsed[1].scope(), Some("repository:a,b:pull,push"));

        let parsed = parse_challenges("Negotiate, Bearer realm=\"https://a.test/t\",service=\"s\"");
        assert_eq!(parsed.iter().map(|c| c.scheme.as_str()).collect::<Vec<_>>(), ["negotiate", "bearer"]);
        assert_eq!(parsed[1].realm(), Some("https://a.test/t"));

        let parsed = parse_challenges("Negotiate YII+b64==, Bearer realm=\"https://a.test/t\"");
        assert_eq!(parsed.iter().map(|c| c.scheme.as_str()).collect::<Vec<_>>(), ["negotiate", "bearer"]);

        let parsed = parse_challenges("Bearer realm=\"https://a.test/\\\"x\\\"\"");
        assert_eq!(parsed[0].realm(), Some("https://a.test/\"x\""));
    }

    #[test]
    fn realm_urls_keep_queries_and_root_paths() {
        let realm = parse_realm_url("http://127.0.0.1:5000?original=yes").unwrap();
        assert_eq!(realm.http.host_header, "127.0.0.1:5000");
        assert_eq!(realm.path, "/?original=yes");
        let realm = parse_realm_url("https://auth.example/token?a=1#fragment").unwrap();
        assert_eq!(realm.path, "/token?a=1");
        assert_eq!(realm.http.scheme, Scheme::Https);
        assert!(parse_realm_url("http://user:pass@auth.example/token").is_none());
        assert!(parse_realm_url("http://auth.example/token with space").is_none());
        assert!(parse_realm_url("ftp://auth.example/token").is_none());
    }

    #[test]
    fn target_parses_ipv6_and_rejects_query_fragment_userinfo() {
        let target = Target::parse("[::1]:5000").unwrap();
        assert_eq!(target.canonical, "[::1]:5000");
        assert_eq!(target.http.host_header, "[::1]:5000");
        assert_eq!(target.http.scheme, Scheme::Http);
        let target = Target::parse("https://index.docker.io/v1/").unwrap();
        assert_eq!(target.canonical, "docker.io");
        assert_eq!(target.http.host_header, "registry-1.docker.io");
        assert_eq!(Target::parse("https://registry.example.com/v1/").unwrap().canonical, "registry.example.com");
        assert_eq!(Target::parse("http://127.0.0.1:5000/path").unwrap().canonical, "127.0.0.1:5000");
        for bad in ["127.0.0.1:5000?marker=1", "127.0.0.1:5000#marker", "http://user:pass@127.0.0.1:5000", "http://"] {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn html_responses_are_detected_by_header_or_body() {
        let mut by_header = Response {
            status: 200,
            headers: vec![("content-type".into(), "text/html; charset=utf-8".into())],
            body: Vec::new(),
        };
        assert!(looks_like_html(&by_header));
        by_header.headers.clear();
        by_header.body = b"  <!doctype html>".to_vec();
        assert!(looks_like_html(&by_header));
        let json = Response {
            status: 200,
            headers: vec![("content-type".into(), "application/json".into())],
            body: b"{}".to_vec(),
        };
        assert!(!looks_like_html(&json));
    }
}

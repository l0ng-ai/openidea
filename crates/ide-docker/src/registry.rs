//! Docker registry connection tests. A blank username probes the registry's `/v2/` API
//! anonymously and, only when the registry requires authentication, reuses the credentials
//! the Docker CLI already has configured for that exact registry (its config file or
//! credential helper). An explicit username keeps using `docker login` in a temporary config.
//!
//! Credentials are only read after the target's transport and the challenge (including a
//! Bearer token service's origin) have been validated. Redirects are never followed.

use crate::{DockerEndpoint, RegistryAuth, login_cancellable, registry_host, user_config_dir};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde_json::Value;
use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(20);
const HELPER_TIMEOUT: Duration = Duration::from_secs(10);
const DAEMON_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RESPONSE: usize = 1024 * 1024;

const ANONYMOUS_OK: &str = "Connected anonymously";

/// Tests `registry`. A blank `username` probes `/v2/` anonymously first and, if the registry
/// requires authentication, reuses the Docker CLI's credentials for that registry; a username
/// logs in with `password` through `ep`'s daemon, as before.
pub fn test_registry_connection(
    ep: &DockerEndpoint,
    address: &str,
    username: &str,
    password: Option<&str>,
) -> IdeResult<String> {
    test_registry_connection_cancellable(ep, address, username, password, &CancellationToken::new())
}

/// [`test_registry_connection`] with a cancellation signal (the dialog's Test Connection
/// request). Cancelling stops HTTP waits and kills a running credential helper.
pub fn test_registry_connection_cancellable(
    ep: &DockerEndpoint,
    address: &str,
    username: &str,
    password: Option<&str>,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    if username.trim().is_empty() {
        return run_registry_probe(ep, address, cancel);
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

fn run_registry_probe(ep: &DockerEndpoint, address: &str, cancel: &CancellationToken) -> IdeResult<String> {
    run_registry_probe_with(ep, address, cancel, docker_cli_credentials)
}

fn run_registry_probe_with(
    ep: &DockerEndpoint,
    address: &str,
    cancel: &CancellationToken,
    load_credentials: impl FnOnce(&Target, &CancellationToken, Deadline) -> IdeResult<CredentialLookup>,
) -> IdeResult<String> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let deadline = Deadline::new();
    let target = Target::parse(address)?;
    check_cancel(cancel)?;
    ensure_endpoint_local(ep, cancel, deadline)?;
    check_cancel(cancel)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| IdeError::internal(format!("cannot start the registry probe: {e}")))?;
    runtime.block_on(async {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(IdeError::cancelled()),
            result = probe_target_with(&target, cancel, deadline, load_credentials) => result,
        }
    })
}

/// The probe connects from this process, so the selected daemon must be on this machine;
/// a remote daemon's network cannot be tested from here, and pretending local success would
/// be wrong. The daemon must be confirmed local: an unresolved context or a bare `host:port`
/// is never assumed to be the local default. A loopback TCP daemon must at least be reachable.
fn ensure_endpoint_local(ep: &DockerEndpoint, cancel: &CancellationToken, deadline: Deadline) -> IdeResult<()> {
    check_cancel(cancel)?;
    if matches!(ep, DockerEndpoint::Ssh { .. }) {
        return Err(remote_endpoint_error());
    }
    let remaining = deadline.remaining()?;
    let url = crate::endpoint_daemon_url_with(ep, remaining, Some(cancel)).map_err(|error| {
        if error.kind == ErrorKind::Cancelled {
            error
        } else {
            IdeError::new(
                ErrorKind::Unavailable,
                format!(
                    "Cannot determine the selected Docker connection: {}. Check the Docker connection or enter a username and password.",
                    error.message
                ),
            )
        }
    })?;
    let Some(url) = url else { return Err(remote_endpoint_error()) };
    if url.trim().is_empty() {
        return Err(IdeError::new(
            ErrorKind::Unavailable,
            "Cannot determine the selected Docker connection: the Docker CLI reported no daemon endpoint. Check the Docker connection or enter a username and password.",
        ));
    }
    check_cancel(cancel)?;
    match crate::daemon_url_class(&url) {
        crate::DaemonUrlClass::Invalid => Err(invalid_local_daemon_error()),
        crate::DaemonUrlClass::Remote => Err(remote_endpoint_error()),
        crate::DaemonUrlClass::LocalSocket => Ok(()),
        crate::DaemonUrlClass::LocalTcp => verify_local_tcp_daemon(&url, cancel, deadline),
    }
}

fn verify_local_tcp_daemon(url: &str, cancel: &CancellationToken, deadline: Deadline) -> IdeResult<()> {
    check_cancel(cancel)?;
    let Some((scheme, rest)) = url.split_once("://") else {
        return Err(invalid_local_daemon_error());
    };
    if !matches!(scheme, "tcp" | "http" | "https") {
        return Err(invalid_local_daemon_error());
    }
    let authority = rest.split('/').next().unwrap_or("");
    let Ok((host, _, port)) = split_host_port(authority) else {
        return Err(invalid_local_daemon_error());
    };
    if host.is_empty() {
        return Err(invalid_local_daemon_error());
    }
    let port = port.unwrap_or(if scheme == "https" { 2376 } else { 2375 });
    if port == 0 {
        return Err(invalid_local_daemon_error());
    }
    if !is_loopback(&host) {
        return Err(remote_endpoint_error());
    }
    let addresses: Vec<SocketAddr> = (host.as_str(), port).to_socket_addrs().map(|it| it.collect()).unwrap_or_default();
    let budget = DAEMON_PROBE_TIMEOUT.min(deadline.remaining()?);
    let probe_deadline = Instant::now() + budget;
    for address in addresses {
        check_cancel(cancel)?;
        let remaining = probe_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        if TcpStream::connect_timeout(&address, remaining).is_ok() {
            check_cancel(cancel)?;
            return Ok(());
        }
    }
    check_cancel(cancel)?;
    Err(IdeError::new(
        ErrorKind::Unavailable,
        format!(
            "The selected Docker daemon ({scheme}://{host}:{port}) is not reachable. Check the Docker connection or enter a username and password."
        ),
    ))
}

fn invalid_local_daemon_error() -> IdeError {
    IdeError::new(
        ErrorKind::Unavailable,
        "Cannot determine the selected Docker connection: the Docker daemon endpoint is invalid. Check the Docker connection or enter a username and password.",
    )
}

fn remote_endpoint_error() -> IdeError {
    IdeError::new(
        ErrorKind::Unavailable,
        "Registry connection tests cannot verify a registry through a remote Docker daemon from this machine. Enter a username and password, or test the registry where Docker runs.",
    )
}

// ---------------------------------------------------------------------------
// Probe flow

async fn probe_target_with(
    target: &Target,
    cancel: &CancellationToken,
    deadline: Deadline,
    load_credentials: impl FnOnce(&Target, &CancellationToken, Deadline) -> IdeResult<CredentialLookup>,
) -> IdeResult<String> {
    probe_target_with_client(target, cancel, deadline, load_credentials, build_client).await
}

async fn probe_target_with_client(
    target: &Target,
    cancel: &CancellationToken,
    deadline: Deadline,
    load_credentials: impl FnOnce(&Target, &CancellationToken, Deadline) -> IdeResult<CredentialLookup>,
    build: impl FnOnce(&Target, Deadline) -> IdeResult<reqwest::Client>,
) -> IdeResult<String> {
    let client = build(target, deadline)?;
    let first = get_v2(&client, target, None, cancel, deadline).await?;
    match first.status {
        200 => {
            if looks_like_html(&first) {
                return Err(html_error(target));
            }
            return Ok(ANONYMOUS_OK.to_owned());
        }
        status if is_auth_status(status) => {}
        status => return Err(status_error(target, status)),
    }

    let challenges = challenges_from_headers(&first.headers);
    let mut bearers: Vec<(AuthChallenge, ParsedRealm)> = Vec::new();
    let mut bearer_error: Option<IdeError> = None;
    for challenge in &challenges {
        if challenge.scheme != "bearer" {
            continue;
        }
        let Some(raw) = challenge.realm() else {
            bearer_error.get_or_insert_with(|| without_realm_error(target));
            continue;
        };
        let Some(realm) = parse_realm_url(raw) else {
            bearer_error.get_or_insert_with(|| invalid_realm_error(target));
            continue;
        };
        // Anonymous probing never sends credentials, so it may contact a distinct HTTPS
        // token service or the same-origin loopback HTTP service. Credentials are guarded
        // separately below before any config/helper access or Authorization header.
        if let Err(error) = authorize_anonymous_realm(target, &realm.http) {
            bearer_error.get_or_insert(error);
            continue;
        }
        bearers.push((challenge.clone(), realm));
    }
    let has_basic = challenges.iter().any(|challenge| challenge.scheme == "basic");
    if !has_basic && bearers.is_empty() {
        if let Some(error) = bearer_error {
            return Err(error);
        }
        return Err(unsupported_challenge_error(target, first.status, &challenges));
    }

    // Anonymous Bearer comes before any credential use, whatever the challenge order.
    // When several approved anonymous token services are advertised, try each within the
    // common deadline; a network/5xx error on one must not skip another usable service.
    let mut anonymous_auth_required = false;
    let mut anonymous_error: Option<IdeError> = None;
    for (challenge, realm) in &bearers {
        match request_token(&client, target, challenge, realm, None, cancel, deadline).await {
            Ok(TokenReply::Token(token)) => {
                let retry = get_v2(&client, target, Some(&format!("Bearer {token}")), cancel, deadline).await?;
                if retry.status == 200 {
                    if looks_like_html(&retry) {
                        return Err(html_error(target));
                    }
                    return Ok(ANONYMOUS_OK.to_owned());
                }
                if is_auth_status(retry.status) {
                    anonymous_auth_required = true;
                    continue;
                }
                anonymous_error.get_or_insert_with(|| status_error(target, retry.status));
                continue;
            }
            Ok(TokenReply::Rejected { .. }) => anonymous_auth_required = true,
            Err(error) => {
                anonymous_error.get_or_insert(error);
            }
        }
    }
    if !anonymous_auth_required && let Some(error) = anonymous_error {
        return Err(error);
    }

    // Credentials may only be read or sent over HTTPS to the same origin, or to an
    // explicitly trusted registry-to-auth-service mapping (Docker Hub). Check this before
    // any config read, helper start, or credential-bearing request.
    let credential_bearers: Vec<&(AuthChallenge, ParsedRealm)> =
        bearers.iter().filter(|(_, realm)| authorize_credentials_realm(target, &realm.http).is_ok()).collect();
    if credential_bearers.is_empty() && !has_basic {
        if let Some((_, realm)) = bearers.first() {
            return Err(authorize_credentials_realm(target, &realm.http).unwrap_err());
        }
        return Err(unsupported_challenge_error(target, first.status, &challenges));
    }
    ensure_secure_authentication_transport(target)?;

    let lookup = load_credentials(target, cancel, deadline)?;
    let credentials = match lookup {
        CredentialLookup::Credentials(credentials) => credentials,
        other => return Err(lookup_error(target, other)),
    };

    let mut credential_status: Option<u16> = None;
    let mut credential_error: Option<IdeError> = None;
    for (challenge, realm) in credential_bearers {
        match request_token(&client, target, challenge, realm, Some(&credentials), cancel, deadline).await {
            Ok(TokenReply::Token(token)) => {
                let retry = get_v2(&client, target, Some(&format!("Bearer {token}")), cancel, deadline).await?;
                match retry.status {
                    200 => {
                        if looks_like_html(&retry) {
                            return Err(html_error(target));
                        }
                        return Ok(credentials.success_message());
                    }
                    status if is_auth_status(status) => {
                        credential_status =
                            Some(if credential_status == Some(403) || status == 403 { 403 } else { status });
                    }
                    status => return Err(status_error(target, status)),
                }
            }
            Ok(TokenReply::Rejected { status }) => {
                credential_status = Some(if credential_status == Some(403) || status == 403 { 403 } else { status });
            }
            Err(error) => {
                credential_error.get_or_insert(error);
            }
        }
    }
    if has_basic {
        let auth = basic_header(&credentials.username, &credentials.secret);
        let response = get_v2(&client, target, Some(&auth), cancel, deadline).await?;
        match response.status {
            200 => {
                if looks_like_html(&response) {
                    return Err(html_error(target));
                }
                Ok(credentials.success_message())
            }
            403 => Err(permission_denied_with_credentials(target)),
            401 => Err(credentials_rejected(target)),
            status => Err(status_error(target, status)),
        }
    } else if let Some(status) = credential_status {
        Err(credential_result_error(target, status))
    } else if let Some(error) = credential_error {
        Err(error)
    } else {
        Err(credential_result_error(target, 401))
    }
}

/// Saved credentials and credential-bearing requests require HTTPS. Anonymous probing of a
/// loopback HTTP registry is still allowed, but a plaintext target never obtains credentials.
fn ensure_secure_authentication_transport(target: &Target) -> IdeResult<()> {
    if target.http.scheme != Scheme::Https {
        return Err(IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Refusing to send Docker CLI credentials to {} over unencrypted HTTP. Use https://.",
                target.canonical
            ),
        ));
    }
    Ok(())
}

fn basic_header(username: &str, secret: &str) -> String {
    format!("Basic {}", STANDARD.encode(format!("{username}:{secret}")))
}

fn credential_result_error(target: &Target, status: u16) -> IdeError {
    if status == 403 { permission_denied_with_credentials(target) } else { credentials_rejected(target) }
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
    /// The token service refused authentication (HTTP 401 or 403).
    Rejected {
        status: u16,
    },
}

async fn request_token(
    client: &reqwest::Client,
    target: &Target,
    challenge: &AuthChallenge,
    realm: &ParsedRealm,
    credentials: Option<&CliCredentials>,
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
    let auth = credentials.map(|c| basic_header(&c.username, &c.secret));
    let response = http_get(client, &realm.http, &path, auth.as_deref(), &target.canonical, cancel, deadline).await?;
    match response.status {
        200 => {}
        401 | 403 => return Ok(TokenReply::Rejected { status: response.status }),
        status if (500..=599).contains(&status) => {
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

fn unsupported_challenge_error(target: &Target, status: u16, challenges: &[AuthChallenge]) -> IdeError {
    let mut schemes: Vec<String> = Vec::new();
    for challenge in challenges {
        if !schemes.contains(&challenge.scheme) {
            let mut display: String = challenge.scheme.chars().take(32).collect();
            if let Some(first) = display.get_mut(0..1) {
                first.make_ascii_uppercase();
            }
            schemes.push(display);
        }
    }
    if schemes.is_empty() {
        if status == 403 {
            IdeError::new(
                ErrorKind::PermissionDenied,
                format!(
                    "Permission denied: {} returned HTTP 403 without an authentication challenge. Check this account's permissions or enter a username and password.",
                    target.canonical
                ),
            )
        } else {
            IdeError::new(
                ErrorKind::PermissionDenied,
                format!(
                    "Authentication required: {} returned HTTP {status} without a supported authentication challenge. Check the registry's authentication configuration or enter a username and password.",
                    target.canonical
                ),
            )
        }
    } else {
        IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication required: {} returned HTTP {status} with an unsupported authentication scheme ({}). Supported schemes are Basic and Bearer.",
                target.canonical,
                schemes.join(", ")
            ),
        )
    }
}

fn without_realm_error(target: &Target) -> IdeError {
    IdeError::new(
        ErrorKind::Protocol,
        format!("Authentication error: {} returned a Bearer challenge without a token realm", target.canonical),
    )
}

fn invalid_realm_error(target: &Target) -> IdeError {
    IdeError::new(
        ErrorKind::Protocol,
        format!("Authentication error: {} returned an invalid token realm", target.canonical),
    )
}

// ---------------------------------------------------------------------------
// Docker CLI credentials (config.json and credential helpers)

#[derive(Clone, PartialEq, Eq)]
struct CliCredentials {
    username: String,
    secret: String,
    /// The credential helper executable that supplied them, if any.
    helper: Option<String>,
}

impl std::fmt::Debug for CliCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CliCredentials")
            .field("username", &self.username)
            .field("secret", &"<redacted>")
            .field("helper", &self.helper)
            .finish()
    }
}

impl CliCredentials {
    fn success_message(&self) -> String {
        match &self.helper {
            Some(helper) => format!("Connected with Docker CLI credentials ({helper})"),
            None => "Connected with Docker CLI credentials".to_owned(),
        }
    }
}

enum CredentialLookup {
    Credentials(CliCredentials),
    IdentityToken,
    NoConfigFile,
    NotConfigured,
    Incomplete,
    ConfigMalformed,
    ConfigUnreadable,
    HelperInvalidName,
    HelperMissing { helper: String },
    HelperFailed { helper: String },
    HelperInvalidResponse { helper: String },
    HelperDifferentServer { helper: String },
}

/// Credentials the Docker CLI has configured for `target`'s exact registry host, if any.
/// Never falls back to another registry's entry or helper. Reads the effective Docker CLI
/// environment (including the IDE's overlay) and runs helpers with that same environment.
fn docker_cli_credentials(
    target: &Target,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<CredentialLookup> {
    check_cancel(cancel)?;
    let Some(dir) = user_config_dir() else { return Ok(CredentialLookup::NoConfigFile) };
    let bytes = match std::fs::read(dir.join("config.json")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(CredentialLookup::NoConfigFile),
        Err(_) => return Ok(CredentialLookup::ConfigUnreadable),
    };
    let Ok(config) = serde_json::from_slice::<Value>(&bytes) else { return Ok(CredentialLookup::ConfigMalformed) };
    if !config.is_object() {
        return Ok(CredentialLookup::ConfigMalformed);
    }
    let auths = match config.get("auths") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Ok(CredentialLookup::ConfigMalformed),
    };
    let cred_helpers = match config.get("credHelpers") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Ok(CredentialLookup::ConfigMalformed),
    };
    let creds_store = match config.get("credsStore") {
        None | Some(Value::Null) => None,
        Some(Value::String(store)) => Some(store.trim()).filter(|store| !store.is_empty()),
        Some(_) => return Ok(CredentialLookup::ConfigMalformed),
    };
    let host = target.canonical.as_str();
    let auth_key = auths.and_then(|map| matching_key(map.keys().map(String::as_str), host));

    let mut helper: Option<String> = None;
    if let Some(map) = cred_helpers {
        let mut candidates: Vec<(&str, &str)> = map
            .iter()
            .filter_map(|(key, value)| Some((key.as_str(), value.as_str()?.trim())))
            .filter(|(key, _)| registry_host(key) == host)
            .filter(|(_, suffix)| !suffix.is_empty())
            .collect();
        candidates.sort_unstable_by(|a, b| a.0.cmp(b.0));
        let picked = candidates
            .iter()
            .find(|(key, _)| Some(*key) == auth_key.as_deref())
            .or_else(|| candidates.iter().find(|(key, _)| *key == host))
            .or_else(|| {
                (host == "docker.io")
                    .then(|| {
                        candidates.iter().find(|(key, _)| key.trim_end_matches('/') == "https://index.docker.io/v1")
                    })
                    .flatten()
            })
            .or_else(|| candidates.first())
            .copied();
        helper = picked.map(|(_, suffix)| suffix.to_owned());
    }
    if helper.is_none() {
        helper = creds_store.map(str::to_owned);
    }
    if let Some(suffix) = helper {
        if !valid_helper_suffix(&suffix) {
            return Ok(CredentialLookup::HelperInvalidName);
        }
        let executable = format!("docker-credential-{suffix}");
        return lookup_helper(&executable, &helper_server(host), host, cancel, deadline);
    }
    let Some(entry) = auth_key.as_deref().and_then(|key| auths.and_then(|map| map.get(key))) else {
        return Ok(CredentialLookup::NotConfigured);
    };
    if !entry.is_object() {
        return Ok(CredentialLookup::Incomplete);
    }
    if entry.get("identitytoken").and_then(Value::as_str).is_some_and(|token| !token.trim().is_empty()) {
        return Ok(CredentialLookup::IdentityToken);
    }
    let mut username = entry.get("username").and_then(Value::as_str).unwrap_or("").to_owned();
    let mut password = entry.get("password").and_then(Value::as_str).unwrap_or("").to_owned();
    if username.is_empty() || password.is_empty() {
        let encoded = entry.get("auth").and_then(Value::as_str).unwrap_or("").trim();
        if !encoded.is_empty()
            && let Ok(decoded) = STANDARD.decode(encoded)
            && let Ok(text) = String::from_utf8(decoded)
            && let Some((user, pass)) = text.split_once(':')
        {
            username = user.to_owned();
            password = pass.to_owned();
        }
    }
    if username == "<token>" {
        if password.trim().is_empty() {
            return Ok(CredentialLookup::Incomplete);
        }
        return Ok(CredentialLookup::IdentityToken);
    }
    if username.is_empty() || password.is_empty() {
        return Ok(CredentialLookup::Incomplete);
    }
    Ok(CredentialLookup::Credentials(CliCredentials { username, secret: password, helper: None }))
}

fn helper_server(host: &str) -> String {
    if host == "docker.io" { "https://index.docker.io/v1/".to_owned() } else { host.to_owned() }
}

/// The first `auths` key whose canonical host is `host`; exact host or Docker Hub's fixed key first.
fn matching_key<'a>(keys: impl Iterator<Item = &'a str>, host: &str) -> Option<String> {
    let mut matches: Vec<&str> = keys.filter(|key| registry_host(key) == host).collect();
    matches.sort_unstable();
    matches
        .iter()
        .find(|key| **key == host)
        .or_else(|| {
            (host == "docker.io")
                .then(|| matches.iter().find(|key| key.trim_end_matches('/') == "https://index.docker.io/v1"))
                .flatten()
        })
        .or_else(|| matches.first())
        .map(|key| (*key).to_owned())
}

fn valid_helper_suffix(suffix: &str) -> bool {
    !suffix.is_empty()
        && !suffix.starts_with('.')
        && suffix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn lookup_helper(
    helper: &str,
    server: &str,
    host: &str,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<CredentialLookup> {
    check_cancel(cancel)?;
    let path = ide_core::process::host_var_os("PATH");
    lookup_helper_with_path(helper, server, host, path.as_deref(), cancel, deadline)
}

/// Only the effective Docker CLI PATH may supply a helper: when an environment reload
/// removes or empties PATH, no stale helper from this process's original PATH is used.
fn lookup_helper_with_path(
    helper: &str,
    server: &str,
    host: &str,
    path: Option<&std::ffi::OsStr>,
    cancel: &CancellationToken,
    deadline: Deadline,
) -> IdeResult<CredentialLookup> {
    check_cancel(cancel)?;
    let Some(path) = path.filter(|path| !path.is_empty()) else {
        return Ok(CredentialLookup::HelperMissing { helper: helper.to_owned() });
    };
    let Some(executable) = which::which_in(helper, Some(path), ".").ok() else {
        return Ok(CredentialLookup::HelperMissing { helper: helper.to_owned() });
    };
    let mut command = Command::new(executable);
    command.arg("get");
    let timeout = HELPER_TIMEOUT.min(deadline.remaining()?);
    let output = match crate::process::run_with_input(command, timeout, Some(cancel), Some(server)) {
        Ok(output) => output,
        Err(error) if error.kind == ErrorKind::Cancelled => return Err(error),
        Err(_) => return Ok(CredentialLookup::HelperFailed { helper: helper.to_owned() }),
    };
    if !output.success {
        return Ok(CredentialLookup::HelperFailed { helper: helper.to_owned() });
    }
    let Ok(value) = serde_json::from_str::<Value>(output.stdout.trim()) else {
        return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
    };
    if !value.is_object() {
        return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
    }
    let Some(username) = value.get("Username").and_then(Value::as_str) else {
        return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
    };
    let Some(secret) = value.get("Secret").and_then(Value::as_str) else {
        return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
    };
    let returned_server = value.get("ServerURL").and_then(Value::as_str).unwrap_or("");
    if !returned_server.is_empty() && registry_host(returned_server) != host {
        return Ok(CredentialLookup::HelperDifferentServer { helper: helper.to_owned() });
    }
    if username == "<token>" {
        if secret.trim().is_empty() {
            return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
        }
        return Ok(CredentialLookup::IdentityToken);
    }
    if username.is_empty() || secret.is_empty() {
        return Ok(CredentialLookup::HelperInvalidResponse { helper: helper.to_owned() });
    }
    Ok(CredentialLookup::Credentials(CliCredentials {
        username: username.to_owned(),
        secret: secret.to_owned(),
        helper: Some(helper.to_owned()),
    }))
}

// ---------------------------------------------------------------------------
// Errors

fn is_auth_status(status: u16) -> bool {
    status == 401 || status == 403
}

fn lookup_error(target: &Target, lookup: CredentialLookup) -> IdeError {
    let host = target.canonical.as_str();
    match lookup {
        CredentialLookup::Credentials(_) => IdeError::internal("internal registry credential state"),
        CredentialLookup::IdentityToken => IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication required: {host} does not allow anonymous access. Docker CLI stores an identity token for {host}, which this connection test cannot use; enter a username and password or use docker pull."
            ),
        ),
        CredentialLookup::NoConfigFile => IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication required: {host} does not allow anonymous access. No Docker CLI configuration was found; enter a username and password, or run docker login {host} to use Docker CLI credentials."
            ),
        ),
        CredentialLookup::NotConfigured => IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication required: {host} does not allow anonymous access. No Docker CLI credentials are configured for {host}. Enter a username and password, or run docker login {host} to use Docker CLI credentials."
            ),
        ),
        CredentialLookup::Incomplete => IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication required: {host} does not allow anonymous access. The Docker CLI credentials for {host} are incomplete. Run docker login {host} or enter a username and password."
            ),
        ),
        CredentialLookup::ConfigMalformed => IdeError::invalid(
            "Docker CLI configuration error: config.json is not valid JSON. Fix it or enter a username and password.",
        ),
        CredentialLookup::ConfigUnreadable => IdeError::invalid(
            "Docker CLI configuration error: config.json could not be read. Check its permissions or enter a username and password.",
        ),
        CredentialLookup::HelperInvalidName => IdeError::invalid(format!(
            "The configured Docker CLI credential helper for {host} has an invalid name. Check config.json or enter a username and password."
        )),
        CredentialLookup::HelperMissing { helper } => IdeError::not_found(format!(
            "Docker CLI credential helper {helper} was not found on PATH. Install it or enter a username and password."
        )),
        CredentialLookup::HelperFailed { helper } => IdeError::unavailable(format!(
            "Docker CLI credential helper {helper} failed for {host}. Run docker login {host} or enter a username and password."
        )),
        CredentialLookup::HelperInvalidResponse { helper } => IdeError::new(
            ErrorKind::Protocol,
            format!(
                "Docker CLI credential helper {helper} returned an invalid response for {host}. Run docker login {host} or enter a username and password."
            ),
        ),
        CredentialLookup::HelperDifferentServer { helper } => IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Docker CLI credential helper {helper} returned credentials for a different registry; refusing to use them for {host}. Run docker login {host} or enter a username and password."
            ),
        ),
    }
}

fn credentials_rejected(target: &Target) -> IdeError {
    IdeError::new(
        ErrorKind::PermissionDenied,
        format!(
            "Authentication failed: Docker CLI credentials for {} were rejected. Run docker login {} or enter a username and password.",
            target.canonical, target.login_host
        ),
    )
}

fn permission_denied_with_credentials(target: &Target) -> IdeError {
    IdeError::new(
        ErrorKind::PermissionDenied,
        format!(
            "Permission denied: {} refused the Docker CLI credentials (HTTP 403). Check this account's permissions, run docker login {}, or enter a username and password.",
            target.canonical, target.login_host
        ),
    )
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
    /// Host used to connect and for TLS server name verification (bare IPv6, no brackets).
    connect_host: String,
    port: u16,
    /// `Host` header value: authority with the port unless it is the scheme's default.
    host_header: String,
}

impl HttpTarget {
    fn same_origin(&self, other: &HttpTarget) -> bool {
        self.scheme == other.scheme
            && self.connect_host.eq_ignore_ascii_case(&other.connect_host)
            && self.port == other.port
    }
    fn url(&self, path: &str) -> String {
        format!("{}://{}{}", self.scheme.as_str(), self.host_header, path)
    }
}

struct Target {
    canonical: String,
    login_host: String,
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
        let (canonical, connect_host, display_host) = if hub_alias {
            ("docker.io".to_owned(), "registry-1.docker.io".to_owned(), "registry-1.docker.io".to_owned())
        } else {
            let display = if is_v6 { format!("[{host}]") } else { host.clone() };
            let canonical = match port_option {
                Some(port) => format!("{display}:{port}"),
                None => display.clone(),
            };
            (canonical, host, display)
        };
        let host_header = if port == scheme.default_port() { display_host } else { format!("{display_host}:{port}") };
        Ok(Self {
            login_host: canonical.clone(),
            canonical,
            http: HttpTarget { scheme, connect_host, port, host_header },
        })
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
    Some(ParsedRealm { http: HttpTarget { scheme, connect_host: host, port, host_header }, path })
}

/// Anonymous token requests carry no credentials. They may contact an HTTPS service
/// advertised by an HTTPS registry, or the same-origin service of a loopback HTTP registry.
fn authorize_anonymous_realm(target: &Target, realm: &HttpTarget) -> IdeResult<()> {
    match realm.scheme {
        Scheme::Http => {
            if !is_loopback(&realm.connect_host) {
                return Err(IdeError::new(
                    ErrorKind::PermissionDenied,
                    format!(
                        "Authentication error: refusing to contact the token service advertised by {} over unencrypted HTTP.",
                        target.canonical
                    ),
                ));
            }
            if target.http.scheme != Scheme::Http || !target.http.same_origin(realm) {
                return Err(IdeError::new(
                    ErrorKind::PermissionDenied,
                    format!(
                        "Authentication error: refusing to use the token service at {} advertised by {}; it is not the same origin as the registry.",
                        realm.host_header, target.canonical
                    ),
                ));
            }
        }
        Scheme::Https => {
            if target.http.scheme != Scheme::Https {
                return Err(IdeError::new(
                    ErrorKind::PermissionDenied,
                    format!(
                        "Authentication error: refusing to use the token service advertised by {} over an HTTP challenge.",
                        target.canonical
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// A realm may receive Docker CLI credentials only over HTTPS when it is the same origin
/// as the HTTPS registry (scheme, normalized host and effective port) or an explicitly
/// trusted registry-to-authentication-service mapping. TLS alone is not authorization.
fn authorize_credentials_realm(target: &Target, realm: &HttpTarget) -> IdeResult<()> {
    if target.http.scheme != Scheme::Https || realm.scheme != Scheme::Https {
        return Err(IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "Authentication error: refusing to send Docker CLI credentials to the token service at {} advertised by {} over unencrypted HTTP.",
                realm.host_header, target.canonical
            ),
        ));
    }
    if target.http.same_origin(realm) || trusted_auth_service(target, realm) {
        return Ok(());
    }
    Err(IdeError::new(
        ErrorKind::PermissionDenied,
        format!(
            "Authentication error: refusing to send Docker CLI credentials to the token service at {} advertised by {}; it is not the same origin as the registry and is not a trusted authentication service.",
            realm.host_header, target.canonical
        ),
    ))
}

/// Docker Hub's registry pairs with `auth.docker.io` on HTTPS port 443. Hosts are
/// normalized lowercase and ports are effective ports by the URL parsers above.
fn trusted_auth_service(target: &Target, realm: &HttpTarget) -> bool {
    let hub_registry = target.canonical == "docker.io"
        || (target.http.scheme == Scheme::Https
            && target.http.port == 443
            && matches!(
                target.http.connect_host.as_str(),
                "docker.io" | "registry-1.docker.io" | "index.docker.io" | "registry.hub.docker.com" | "hub.docker.com"
            ));
    hub_registry
        && realm.scheme == Scheme::Https
        && realm.port == 443
        && realm.connect_host.eq_ignore_ascii_case("auth.docker.io")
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
    build_client_with_tls(target, deadline, tls)
}

fn build_client_with_tls(
    _target: &Target,
    deadline: Deadline,
    tls: rustls::ClientConfig,
) -> IdeResult<reqwest::Client> {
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
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, MutexGuard};

    const TEST_CA_DER: &str = "MIIDBjCCAe6gAwIBAgIURVBsPk0IBB4BSMhrVdpJwvFt5+cwDQYJKoZIhvcNAQELBQAwGzEZMBcGA1UEAwwQT3BlbklERUEgVGVzdCBDQTAeFw0yNjEyMjgwMzM4MjdaFw0zNjEyMjUwMzM4MjdaMBsxGTAXBgNVBAMMEE9wZW5JREVBIFRlc3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCVFbottLQnnYDxpWvUb8KlO0GNpPfvmUBxyoPeANEyF6pTqilEuHK89VpdFaTm6PsaqaARWau1ZVD6rPh3tgxHLgfyhLmA1oKJk1zU+zKFGRn4GVXqBlz8WGZu09fZyVUO7SdAq1OZ1WHt/JAGAWNSojpwvAozQXCa722z63VgSv0/FQWns5pe7FUEL/PLHkOwNt6fyPK5OZ/6EQ8F9bqvbZfc59xONGNlyP7FY/RZkA7doxTrbu2V+dLlbmP6l4nSsVn2ebejpEtTKaeeYDNV4hIHLK5fusR97VwxwO5aerqdoqqiGRUTetpalvdu+zvyKRXKdU7eFFgN7M/ILF1bAgMBAAGjQjBAMB0GA1UdDgQWBBQtudjXuer7k4ENeCAqwaPkbjMJfDAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAQEAGlrC7Wobk14RfpVD0SOxP68FDyQDhHGw6jD9dRgsHPfmj8wuSH6hfsRW5YzCYjgIqreYwzNISBKsR9aIdDZn8Icmbie6dEznfXT5iHNEESxavJBKGnOijjgVpzNdJrvc6GiODcmcpedoq6xTjFW+twhsE8AyQ6gGOZidYkFP/2nlpwQBgb7QT4cRThBLnWq6BK8nuzjHxHmb/orakGGbEj3WmqBioc19fikvRLiNmACdGGgdK1DJNduwJ9KcY+XmJBCr5uC1VVVOpqV+Bv65sS5oORQPkk6J/463E7ALUjDBMdb2j1PA12t0o4ztaYqEbrNJdIxJ4GYFz+nsMKdp1A==";
    const TEST_LEAF_DER: &str = "MIIDIDCCAgigAwIBAgIUVBx9LHkIcWNWygP2D4qmzx+wRH4wDQYJKoZIhvcNAQELBQAwGzEZMBcGA1UEAwwQT3BlbklERUEgVGVzdCBDQTAeFw0yNjEyMjgwMzM4MjdaFw0zNjEyMjUwMzM4MjdaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAKP1n4t0lRStZgC/Cr1iwFs/OH6K0LNy028hJU+GVOXLVGOiVdxMAHbVJA4J8UsMW4K9srrFF8beVgS0RQvn6eEIKVaNrQ9kXG9SLFSNg2UmDBxg9I6+B5Uv1jpkCoCwAFMiwuwWV5jr7rtHjvoFEzc0XIuHens0fDTf6C0VMWM2/yXN4XKpx3shdW6a8bcIgjJ0TowzDsn7TVfP306xOnoPXw/y967bYJNjvvO7sUiI1xcWvTh6qQVOpUSqDxqCB+4CYGUfDEizjuyGIfYx21NEh0VK0oxwZZnijZPWXh0OCESaoZirIhOYt8Yh7KehJ+tip/rbHsMBpPX4qvVZrmMCAwEAAaNjMGEwDAYDVR0TAQH/BAIwADAOBgNVHQ8BAf8EBAMCBaAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwLAYDVR0RBCUwI4IJbG9jYWxob3N0hwR/AAABhxAAAAAAAAAAAAAAAAAAAAABMA0GCSqGSIb3DQEBCwUAA4IBAQAxolAuQj4xLcMawaZvQmlqmdjkObjLG9Uxcll8bodhcnOZODDZV7sKexE8u0s8obg/k+lEzk8fd1T7/HkkkiHDCICE1IBMSau4LbeEqiY1s81VxMKy/zXueW967lZfCdFX2wcAPEWUIZbD3Z4huc7QQJjIXSLz66awehcx34RV+6KEeVztlyc0BfOQ+ELb+5ERhxaoZxPUCi0RvzO3XfgHNN9rziBaG49CMHq6KsnZX4b6XraSsVxE0wv5k7KzyPS+/OtAlOD66e28F0ju4HAH4l6JKw0pgzkGDmJ39S07b2DQvdzoCCr0o4v+pF1kVok1I7ee4Ds5fBZ7ygHQzXZ+";
    const TEST_LEAF_KEY_DER: &str = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCj9Z+LdJUUrWYAvwq9YsBbPzh+itCzctNvISVPhlTly1RjolXcTAB21SQOCfFLDFuCvbK6xRfG3lYEtEUL5+nhCClWja0PZFxvUixUjYNlJgwcYPSOvgeVL9Y6ZAqAsABTIsLsFleY6+67R476BRM3NFyLh3p7NHw03+gtFTFjNv8lzeFyqcd7IXVumvG3CIIydE6MMw7J+01Xz99OsTp6D18P8veu22CTY77zu7FIiNcXFr04eqkFTqVEqg8aggfuAmBlHwxIs47shiH2MdtTRIdFStKMcGWZ4o2T1l4dDghEmqGYqyITmLfGIeynoSfrYqf62x7DAaT1+Kr1Wa5jAgMBAAECggEACICXve0VQAW/6OD/RxPkYrb0EIfVS8D0GuqumyGdrG7vWN1Vs39TdNYXsQyt8RTad/yrVIkc8wibkFHi1Lu5gpxgPGdLZqVvL6yktNvDyQ6AiUYz2GUdUoyxAMUoUEUQNz9xuTltYHY3oomS7f8uYGn8NJYZcWMm370OtqvHLFxb1vp31uvBX1lEgn8nduTRbi6A01cypodrN8CM+pL3oymgU4NH5qUtFDi+9ZXr2pPdlQopGi5nnD5OfeS7DSpcXgUqiD8zhuap7XQQrPEwqkDKNVLGauiHDSRhCH4gpTllNwyAm4Oyc6dN2vQzWJGDhEGIVd1QLsf+vrXkdF9PXQKBgQDnA7bjolvlvtvLB3GvutrxXp0nCR0cU61Xjqgx1W1pki0HbHasCJ8zx4rLmGbjZjzahVeOixAU0ihdG2XOxBpYPxbww19hh1rxZn7aH8yHSVfYotWZ+K1H7MgXZTXGC26n9B7MPCoDNx/lBk6GCAyMikMQhoF1jdO5NQdJjaAAhwKBgQC1sU00BSOjgdhgVhZQ2825lGHU2h/tvLFWAOony8CeFnRKOElhdlIw/BH1tGCPUx7kIfr7R0Wb3z26h9xqreeDqdUinb0fd5+8vOery9wvz4L2kE4lR5Kbr6HPyy7ggdt0UWiwQuhlmteyhwZWVReh6ZzkS9AcEyfa5wxV0o6mRQKBgQCxbaHnPcj1MNyhGCuR+6KzJabv10kbe400JWY7OCAbqGCbRgvzX3/fBhAtBPVpDBoK/8TavyXvx+WmdSeBYg6V3obhDj1Qq+QGamFdaHTvJz6oLZB+/IciKdMYXOyrGha4On/4/vCJnaoKfgiLWt1Ah+SwaY4+2lpV8kuRi4vrOwKBgCAS0W8abSUi+cBf0gaqFpHpCLAbZUGBasik1rD5veHqUtL7RrDmwzGUfdMi6VzDrpNVEEolVbtjWDFCZH2Mf271nwNCVy1j35XgvwDLtu3Vsue1p6XbEZ1cDrNwybCmG8hXyqQ62218PRFt1oeM8+QIKkL+wxkBpKp22O2ZgscFAoGACg5Ji5scWLoNSKHJSLoXGV00ZnY1pJASTVOK0mXXFmh/56U6Rnii/astOH0Kw4nB/h0apSKbWVUzQesYmhOKV/+tz/OFSDK0OeTdIR4NaHOCji1Iz0+5L1uKbWUQfM0CNDptsxoS+SbCh9OCgoXyBiwXWYZk8j+bo7H/LK2rBv4=";

    fn der(b64: &str) -> Vec<u8> {
        STANDARD.decode(b64).unwrap()
    }

    fn test_crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
        Arc::new(rustls::crypto::ring::default_provider())
    }

    fn test_tls_client_config() -> rustls::ClientConfig {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(rustls::pki_types::CertificateDer::from(der(TEST_CA_DER))).unwrap();
        rustls::ClientConfig::builder_with_provider(test_crypto_provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth()
    }

    fn test_tls_server_config() -> Arc<rustls::ServerConfig> {
        let cert = rustls::pki_types::CertificateDer::from(der(TEST_LEAF_DER));
        let key = rustls::pki_types::PrivateKeyDer::Pkcs8(rustls::pki_types::PrivatePkcs8KeyDer::from(der(
            TEST_LEAF_KEY_DER,
        )));
        Arc::new(
            rustls::ServerConfig::builder_with_provider(test_crypto_provider())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap(),
        )
    }

    type Responder = Arc<dyn Fn(&str, Option<&str>, SocketAddr) -> (u16, Vec<(String, String)>, String) + Send + Sync>;
    type RecordedRequests = Arc<Mutex<Vec<(String, Option<String>)>>>;

    struct TestServer {
        addr: SocketAddr,
        requests: RecordedRequests,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl TestServer {
        fn start(
            tls: bool,
            respond: impl Fn(&str, Option<&str>, SocketAddr) -> (u16, Vec<(String, String)>, String) + Send + Sync + 'static,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let addr = listener.local_addr().unwrap();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let responder: Responder = Arc::new(respond);
            let (reqs, stop2) = (requests.clone(), stop.clone());
            let server_config = tls.then(test_tls_server_config);
            let handle = std::thread::spawn(move || {
                while !stop2.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            if let Some(config) = server_config.clone() {
                                if let Ok(conn) = rustls::ServerConnection::new(config) {
                                    let mut tls = rustls::StreamOwned::new(conn, stream);
                                    handle_request(&mut tls, addr, &reqs, &responder);
                                }
                            } else {
                                let mut stream = stream;
                                handle_request(&mut stream, addr, &reqs, &responder);
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(2))
                        }
                        Err(_) => break,
                    }
                }
            });
            Self { addr, requests, stop, handle: Some(handle) }
        }

        fn authority(&self) -> String {
            self.addr.to_string()
        }

        fn requests(&self) -> Vec<(String, Option<String>)> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn handle_request<S: std::io::Read + std::io::Write>(
        stream: &mut S,
        addr: SocketAddr,
        requests: &Mutex<Vec<(String, Option<String>)>>,
        respond: &Responder,
    ) {
        let _ = stream;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
                        break;
                    }
                }
                Err(_) => return,
            }
        }
        let text = String::from_utf8_lossy(&buf);
        let mut lines = text.split("\r\n");
        let Some(first) = lines.next() else { return };
        let mut parts = first.split_whitespace();
        let (Some(method), Some(path)) = (parts.next(), parts.next()) else { return };
        if method != "GET" {
            return;
        }
        let authorization = lines.take_while(|l| !l.is_empty()).find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("authorization").then(|| value.trim().to_owned())
        });
        requests.lock().unwrap().push((path.to_owned(), authorization.clone()));
        let (status, extra, body) = respond(path, authorization.as_deref(), addr);
        let reason = match status {
            200 => "OK",
            401 => "Unauthorized",
            403 => "Forbidden",
            503 => "Service Unavailable",
            _ => "Status",
        };
        let mut headers = String::new();
        for (name, value) in extra {
            headers.push_str(&format!("{name}: {value}\r\n"));
        }
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    fn serve_once(response: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        addr.to_string()
    }

    fn block_on_probe<F: std::future::Future<Output = IdeResult<String>>>(future: F) -> IdeResult<String> {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future)
    }

    fn probe_https(
        server: &TestServer,
        load: impl FnOnce(&Target, &CancellationToken, Deadline) -> IdeResult<CredentialLookup>,
    ) -> IdeResult<String> {
        let target = Target::parse(&format!("https://{}", server.authority())).unwrap();
        let cancel = CancellationToken::new();
        block_on_probe(probe_target_with_client(&target, &cancel, Deadline::new(), load, |target, deadline| {
            build_client_with_tls(target, deadline, test_tls_client_config())
        }))
    }

    fn probe_plain(
        target: &Target,
        load: impl FnOnce(&Target, &CancellationToken, Deadline) -> IdeResult<CredentialLookup>,
    ) -> IdeResult<String> {
        let cancel = CancellationToken::new();
        block_on_probe(probe_target_with(target, &cancel, Deadline::new(), load))
    }

    fn fixture_credentials() -> CredentialLookup {
        CredentialLookup::Credentials(CliCredentials {
            username: "fixture".into(),
            secret: "fixture-secret".into(),
            helper: None,
        })
    }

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
    fn realm_authorization_splits_anonymous_access_from_credential_authorization() {
        let https = Target::parse("https://registry.example.com").unwrap();
        let external = parse_realm_url("https://auth.example.com/token").unwrap();
        assert!(authorize_anonymous_realm(&https, &external.http).is_ok());
        assert!(
            authorize_credentials_realm(&https, &external.http).is_err(),
            "an arbitrary HTTPS auth service is not authorized to receive credentials"
        );
        let same = parse_realm_url("https://registry.example.com/token").unwrap();
        assert!(authorize_credentials_realm(&https, &same.http).is_ok());
        let same_default_port = parse_realm_url("https://registry.example.com:443/token").unwrap();
        assert!(
            authorize_credentials_realm(&https, &same_default_port.http).is_ok(),
            "effective port 443 is same origin"
        );
        let cross_port = parse_realm_url("https://registry.example.com:9443/token").unwrap();
        assert!(authorize_credentials_realm(&https, &cross_port.http).is_err(), "cross-port HTTPS");
        let downgrade = parse_realm_url("http://127.0.0.1:5000/token").unwrap();
        assert!(authorize_anonymous_realm(&https, &downgrade.http).is_err(), "HTTP downgrade from HTTPS");
        assert!(authorize_credentials_realm(&https, &downgrade.http).is_err());

        let loopback = Target::parse("http://127.0.0.1:5000").unwrap();
        let same_origin = parse_realm_url("http://127.0.0.1:5000/token").unwrap();
        assert!(authorize_anonymous_realm(&loopback, &same_origin.http).is_ok());
        assert!(
            authorize_credentials_realm(&loopback, &same_origin.http).is_err(),
            "plaintext never receives credentials"
        );
        let other_port = parse_realm_url("http://127.0.0.1:5001/token").unwrap();
        assert!(authorize_anonymous_realm(&loopback, &other_port.http).is_err(), "cross-port loopback");
        let https_from_http = parse_realm_url("https://127.0.0.1:5000/token").unwrap();
        assert!(
            authorize_anonymous_realm(&loopback, &https_from_http.http).is_err(),
            "HTTPS realm from an HTTP challenge"
        );
        let other_host = parse_realm_url("http://localhost:5000/token").unwrap();
        assert!(authorize_anonymous_realm(&loopback, &other_host.http).is_err());

        let intranet = Target::parse("http://intranet.example:5000").unwrap();
        let intranet_realm = parse_realm_url("http://intranet.example:5000/token").unwrap();
        assert!(authorize_anonymous_realm(&intranet, &intranet_realm.http).is_err(), "non-loopback cleartext");

        let hub = Target::parse("https://docker.io").unwrap();
        let hub_auth = parse_realm_url("https://auth.docker.io/token").unwrap();
        assert!(authorize_credentials_realm(&hub, &hub_auth.http).is_ok(), "Docker Hub trusted auth service");
        assert!(
            authorize_credentials_realm(&hub, &parse_realm_url("https://auth.docker.io:8443/token").unwrap().http)
                .is_err(),
            "Docker Hub auth service on another port"
        );
        assert!(
            authorize_credentials_realm(&hub, &parse_realm_url("https://auth.docker.io.evil/token").unwrap().http)
                .is_err()
        );
        let hub_alias = Target::parse("https://index.docker.io/v1/").unwrap();
        assert!(authorize_credentials_realm(&hub_alias, &hub_auth.http).is_ok());
        let hub_registry_realm = parse_realm_url("https://registry-1.docker.io/token").unwrap();
        assert!(authorize_credentials_realm(&hub, &hub_registry_realm.http).is_ok(), "same origin for Docker Hub");
    }

    #[test]
    fn target_parses_ipv6_and_rejects_query_fragment_userinfo() {
        let target = Target::parse("[::1]:5000").unwrap();
        assert_eq!(target.canonical, "[::1]:5000");
        assert_eq!(target.http.connect_host, "::1");
        assert_eq!(target.http.host_header, "[::1]:5000");
        assert_eq!(target.http.scheme, Scheme::Http);
        let target = Target::parse("https://index.docker.io/v1/").unwrap();
        assert_eq!(target.canonical, "docker.io");
        assert_eq!(target.http.connect_host, "registry-1.docker.io");
        assert_eq!(target.login_host, "docker.io");
        assert_eq!(Target::parse("https://registry.example.com/v1/").unwrap().canonical, "registry.example.com");
        for bad in ["127.0.0.1:5000?marker=1", "127.0.0.1:5000#marker", "http://user:pass@127.0.0.1:5000", "http://"] {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn remote_or_invalid_socket_endpoints_never_probe_or_read_credentials() {
        let server = TestServer::start(false, |_, _, _| {
            (401, vec![("WWW-Authenticate".into(), "Basic realm=\"test\"".into())], "{}".into())
        });
        let address = format!("http://{}", server.authority());
        let cancel = CancellationToken::new();
        for path in [
            "npipe:////remote.invalid/pipe/docker_engine",
            "npipe://remote.invalid/pipe/docker_engine",
            "npipe://",
            "npipe:////./pipe/",
            "//remote.invalid/pipe/docker_engine",
            "\\\\remote.invalid\\pipe\\docker_engine",
            "unix://remote.invalid:2375",
            "unix:////remote.invalid/pipe/docker_engine",
            "unix://",
            "./sock",
            "/",
            "//",
            "///",
            "\\",
            "\\\\",
            "/var/run/",
            "/var/run/.",
            "/var/run/..",
            "unix:///",
            "unix:///var/run/",
            "unix:///var/run/.",
            "unix:///var/run/..",
            "npipe:////./pipe//",
            "npipe://./pipe//",
            "npipe:////./pipe/.",
            "//./pipe//",
            "//./pipe/\\",
            "\\\\.\\pipe\\\\",
            "/\\remote.invalid/pipe/docker_engine",
        ] {
            let endpoint = DockerEndpoint::Socket { path: path.into() };
            let err = run_registry_probe_with(&endpoint, &address, &cancel, |_, _, _| {
                panic!("credentials must not be read for {path}")
            })
            .unwrap_err();
            assert_eq!(err.kind, ErrorKind::Unavailable, "{path}: {err:?}");
            let lower = err.message.to_lowercase();
            assert!(lower.contains("remote") || lower.contains("invalid"), "{path}: {}", err.message);
            assert!(server.requests().is_empty(), "{path}: the registry was probed: {:?}", server.requests());
        }

        // Legitimate local socket/pipe paths are still classified as local and do probe.
        for path in [
            "/var/run/docker.sock",
            "unix:///var/run/docker.sock",
            "unix:///mock.sock",
            "npipe:////./pipe/docker_engine",
            "\\\\.\\pipe\\docker_engine",
            "//./pipe/docker_engine",
        ] {
            let before = server.requests().len();
            let endpoint = DockerEndpoint::Socket { path: path.into() };
            let err = run_registry_probe_with(&endpoint, &address, &cancel, |_, _, _| {
                panic!("plaintext registry must not read credentials for {path}")
            })
            .unwrap_err();
            assert!(err.message.contains("unencrypted HTTP"), "{path}: {}", err.message);
            assert_eq!(server.requests().len(), before + 1, "{path}: local endpoint should probe");
        }
    }

    #[test]
    fn anonymous_success_and_unsupported_challenge_never_read_credentials() {
        let open = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let target = Target::parse(&open).unwrap();
        let result = probe_plain(&target, |_, _, _| panic!("credentials must not be read on anonymous success"));
        assert_eq!(result.unwrap(), ANONYMOUS_OK);

        let refused = serve_once(
            "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Negotiate\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let target = Target::parse(&refused).unwrap();
        let err = probe_plain(&target, |_, _, _| panic!("credentials must not be read for an unsupported challenge"))
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied);
        assert!(err.message.contains("Negotiate"), "{}", err.message);
    }

    #[test]
    fn credentials_require_https_and_loopback_http_only_probes_anonymously() {
        let registry = TestServer::start(false, |path, auth, _| {
            if path == "/v2/" && auth == Some("Basic Zml4dHVyZTpmaXh0dXJlLXNlY3JldA==") {
                (200, Vec::new(), "{}".into())
            } else if path == "/v2/" {
                (401, vec![("WWW-Authenticate".into(), "Basic realm=\"test\"".into())], "{}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let target = Target::parse(&format!("http://{}", registry.authority())).unwrap();
        let err = probe_plain(&target, |_, _, _| panic!("plaintext must not read saved credentials")).unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied);
        assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
        let requests = registry.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].1, None, "no credential-bearing request over HTTP");

        let https = TestServer::start(true, |path, auth, _| {
            if path == "/v2/" && auth == Some("Basic Zml4dHVyZTpmaXh0dXJlLXNlY3JldA==") {
                (200, Vec::new(), "{}".into())
            } else if path == "/v2/" {
                (401, vec![("WWW-Authenticate".into(), "Basic realm=\"test\"".into())], "{}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let mut loaded = false;
        let result = probe_https(&https, |_, _, _| {
            loaded = true;
            Ok(fixture_credentials())
        });
        assert!(result.is_ok(), "{result:?}");
        assert!(loaded);
        let requests = https.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].1, None);
        assert_eq!(requests[1].1.as_deref(), Some("Basic Zml4dHVyZTpmaXh0dXJlLXNlY3JldA=="));
    }

    #[test]
    fn cross_origin_https_realm_never_reads_credentials_or_receives_authorization() {
        let token = TestServer::start(true, |path, auth, _| {
            let path = path.split('?').next().unwrap_or(path);
            if path == "/token" && auth.is_none() {
                (401, vec![("WWW-Authenticate".into(), "Basic realm=\"token\"".into())], "{}".into())
            } else if path == "/token" {
                (200, Vec::new(), "{\"token\":\"fixture-token\"}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let token_authority = token.authority();
        let registry = TestServer::start(true, move |path, _auth, _| {
            if path == "/v2/" {
                (
                    401,
                    vec![(
                        "WWW-Authenticate".into(),
                        format!("Bearer realm=\"https://{token_authority}/token\",service=\"registry\""),
                    )],
                    "{}".into(),
                )
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let err = probe_https(&registry, |_, _, _| panic!("cross-origin HTTPS realm must not read saved credentials"))
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied, "{}", err.message);
        assert!(err.message.contains("not the same origin"), "{}", err.message);
        assert!(err.message.contains("not a trusted authentication service"), "{}", err.message);
        let requests = registry.requests();
        assert!(requests.iter().all(|(_, auth)| auth.is_none()));
        let token_requests = token.requests();
        assert!(token_requests.iter().all(|(_, auth)| auth.is_none()), "{token_requests:?}");
    }

    #[test]
    fn token_service_403_is_permission_denied_and_401_is_authentication_failed() {
        for (token_status, expected) in [(403, "Permission denied"), (401, "Authentication failed")] {
            let server = TestServer::start(true, move |path, auth, addr| {
                let path = path.split('?').next().unwrap_or(path);
                if path == "/v2/" {
                    (
                        401,
                        vec![(
                            "WWW-Authenticate".into(),
                            format!("Bearer realm=\"https://{addr}/token\",service=\"registry\""),
                        )],
                        "{}".into(),
                    )
                } else if path == "/token" && auth.is_none() {
                    (401, Vec::new(), "{}".into())
                } else if path == "/token" {
                    match token_status {
                        200 => (200, Vec::new(), "{\"token\":\"fixture-token\"}".into()),
                        status => (status, Vec::new(), "{}".into()),
                    }
                } else {
                    (404, Vec::new(), "{}".into())
                }
            });
            let err = probe_https(&server, |_, _, _| Ok(fixture_credentials())).unwrap_err();
            assert_eq!(err.kind, ErrorKind::PermissionDenied, "{token_status}: {}", err.message);
            assert!(err.message.contains(expected), "{token_status}: {}", err.message);
        }
    }

    #[test]
    fn same_origin_https_bearer_token_service_connects_with_credentials() {
        let server = TestServer::start(true, |path, auth, addr| {
            let path = path.split('?').next().unwrap_or(path);
            if path == "/v2/" && auth == Some("Bearer fixture-token") {
                (200, Vec::new(), "{}".into())
            } else if path == "/v2/" {
                (
                    401,
                    vec![(
                        "WWW-Authenticate".into(),
                        format!("Bearer realm=\"https://{addr}/token\",service=\"registry\""),
                    )],
                    "{}".into(),
                )
            } else if path == "/token" && auth == Some("Basic Zml4dHVyZTpmaXh0dXJlLXNlY3JldA==") {
                (200, Vec::new(), "{\"token\":\"fixture-token\"}".into())
            } else if path == "/token" {
                (401, Vec::new(), "{}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let result = probe_https(&server, |_, _, _| Ok(fixture_credentials()));
        assert_eq!(result.unwrap(), "Connected with Docker CLI credentials");
        let requests = server.requests();
        assert!(requests.iter().any(|(path, auth)| path.starts_with("/token") && auth.is_some()));
    }

    #[test]
    fn multiple_anonymous_bearer_services_fall_back_and_503_never_reads_credentials() {
        let registry = TestServer::start(false, |path, auth, addr| {
            if path == "/v2/" && auth == Some("Bearer fixture-token") {
                (200, Vec::new(), "{}".into())
            } else if path == "/v2/" {
                let realm = format!("http://{addr}");
                (
                    401,
                    vec![(
                        "WWW-Authenticate".into(),
                        format!("Bearer realm=\"{realm}/first\", Bearer realm=\"{realm}/second\""),
                    )],
                    "{}".into(),
                )
            } else if path == "/first" {
                (503, Vec::new(), "{}".into())
            } else if path == "/second" {
                (200, Vec::new(), "{\"token\":\"fixture-token\"}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let target = Target::parse(&format!("http://{}", registry.authority())).unwrap();
        let result = probe_plain(&target, |_, _, _| panic!("anonymous fallback must not read credentials"));
        assert_eq!(result.unwrap(), ANONYMOUS_OK);

        let unavailable = TestServer::start(false, |path, _, addr| {
            if path == "/v2/" {
                let realm = format!("http://{addr}");
                (
                    401,
                    vec![(
                        "WWW-Authenticate".into(),
                        format!("Bearer realm=\"{realm}/first\", Bearer realm=\"{realm}/second\""),
                    )],
                    "{}".into(),
                )
            } else {
                (503, Vec::new(), "{}".into())
            }
        });
        let target = Target::parse(&format!("http://{}", unavailable.authority())).unwrap();
        let err = probe_plain(&target, |_, _, _| panic!("5xx must not cause credential fallback")).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Unavailable);
        assert!(err.message.contains("HTTP 503"), "{}", err.message);
    }

    #[test]
    fn helper_lookup_uses_only_the_effective_path() {
        let tmp = tempfile::tempdir().unwrap();
        let old_dir = tmp.path().join("old");
        let new_dir = tmp.path().join("new");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&new_dir).unwrap();
        let marker = tmp.path().join("helper-ran");
        write_helper(
            &old_dir,
            "fixture",
            &format!(
                "#!/bin/sh\ncat >/dev/null\nprintf ran > '{}'\nprintf '%s' '{{\"ServerURL\":\"registry.example.com\",\"Username\":\"fixture\",\"Secret\":\"fixture-secret\"}}'\n",
                marker.display()
            ),
            &format!(
                "@echo off\r\necho ran>\"{}\"\r\necho {{\"ServerURL\":\"registry.example.com\",\"Username\":\"fixture\",\"Secret\":\"fixture-secret\"}}\r\n",
                marker.display()
            ),
        );
        let cancel = CancellationToken::new();
        let run = |path: Option<&std::ffi::OsStr>| {
            lookup_helper_with_path(
                "docker-credential-fixture",
                "registry.example.com",
                "registry.example.com",
                path,
                &cancel,
                Deadline::new(),
            )
            .unwrap()
        };

        assert!(matches!(run(Some(new_dir.as_os_str())), CredentialLookup::HelperMissing { .. }));
        assert!(!marker.exists(), "an empty effective PATH must not fall back to the old process PATH");
        assert!(matches!(run(None), CredentialLookup::HelperMissing { .. }));
        assert!(!marker.exists(), "a removed effective PATH must not fall back to the old process PATH");
        match run(Some(old_dir.as_os_str())) {
            CredentialLookup::Credentials(credentials) => assert_eq!(credentials.secret, "fixture-secret"),
            _ => panic!("helper on the effective PATH should be used"),
        }
        assert!(marker.exists());
    }

    #[test]
    fn non_loopback_http_cannot_authenticate_before_credentials_are_read() {
        let intranet = Target::parse("http://intranet.example:5000").unwrap();
        let err = ensure_secure_authentication_transport(&intranet).unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied);
        assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
        for target in ["http://127.0.0.1:5000", "http://[::1]:5000"] {
            assert!(
                ensure_secure_authentication_transport(&Target::parse(target).unwrap()).is_err(),
                "plaintext {target} must not authenticate"
            );
        }
        assert!(
            ensure_secure_authentication_transport(&Target::parse("https://registry.example.com").unwrap()).is_ok()
        );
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
    static CONFIG_ENV_LOCK: Mutex<()> = Mutex::new(());

    fn lock_config_env() -> MutexGuard<'static, ()> {
        CONFIG_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    struct OverlayReset;
    impl Drop for OverlayReset {
        fn drop(&mut self) {
            ide_core::process::set_env_overlay(Vec::new());
        }
    }

    /// Writes a fake `docker-credential-<suffix>` the platform can execute: a `#!` script
    /// on Unix, or a `.cmd` batch file on Windows that `which` finds through PATHEXT.
    fn write_helper(dir: &std::path::Path, suffix: &str, unix: &str, windows: &str) {
        let name = format!("docker-credential-{suffix}");
        let path = if cfg!(windows) { dir.join(format!("{name}.cmd")) } else { dir.join(name) };
        std::fs::write(&path, if cfg!(windows) { windows } else { unix }).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// The test helper directory followed by the platform's usual system directories,
    /// joined with the platform PATH separator.
    fn helper_path(dir: &std::path::Path) -> std::ffi::OsString {
        let mut dirs = vec![dir.to_path_buf()];
        if cfg!(windows) {
            let root = std::env::var_os("SystemRoot")
                .or_else(|| std::env::var_os("WINDIR"))
                .unwrap_or_else(|| "C:\\Windows".into());
            dirs.push(std::path::PathBuf::from(root).join("System32"));
        } else {
            dirs.push("/usr/bin".into());
            dirs.push("/bin".into());
        }
        std::env::join_paths(dirs).unwrap()
    }

    #[test]
    fn docker_cli_credentials_select_config_helper_and_failures_without_network() {
        let _lock = lock_config_env();
        let _reset = OverlayReset;
        let tmp = tempfile::tempdir().unwrap();
        let helper_dir = tmp.path().join("bin");
        let config_dir = tmp.path().join("config");
        std::fs::create_dir_all(&helper_dir).unwrap();
        std::fs::create_dir_all(&config_dir).unwrap();
        let server_log = tmp.path().join("server.log");
        write_helper(
            &helper_dir,
            "fixture",
            &format!(
                "#!/bin/sh\nserver=$(cat)\nprintf '%s' \"$server\" > '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"fixture\",\"Secret\":\"fixture-secret\"}}' \"$server\"\n",
                server_log.display()
            ),
            &format!(
                "@echo off\r\nsetlocal\r\nset \"server=\"\r\nset /p \"server=\"\r\n<nul set /p \"=%server%\">\"{}\"\r\necho {{\"ServerURL\":\"%server%\",\"Username\":\"fixture\",\"Secret\":\"fixture-secret\"}}\r\nexit /b 0\r\n",
                server_log.display()
            ),
        );
        write_helper(
            &helper_dir,
            "wrong",
            "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{\"ServerURL\":\"other.invalid\",\"Username\":\"u\",\"Secret\":\"s\"}'\n",
            "@echo off\r\necho {\"ServerURL\":\"other.invalid\",\"Username\":\"u\",\"Secret\":\"s\"}\r\n",
        );
        write_helper(
            &helper_dir,
            "ident",
            "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{\"ServerURL\":\"registry.example.test\",\"Username\":\"<token>\",\"Secret\":\"identity-fixture\"}'\n",
            "@echo off\r\necho {\"ServerURL\":\"registry.example.test\",\"Username\":\"<token>\",\"Secret\":\"identity-fixture\"}\r\n",
        );
        write_helper(&helper_dir, "failing", "#!/bin/sh\nexit 3\n", "@echo off\r\nexit /b 3\r\n");
        write_helper(&helper_dir, "garbage", "#!/bin/sh\necho not-json\n", "@echo off\r\necho not-json\r\n");
        let path = helper_path(&helper_dir);
        ide_core::process::set_env_overlay(vec![
            ("DOCKER_CONFIG".into(), Some(config_dir.as_os_str().to_owned())),
            ("PATH".into(), Some(path)),
        ]);
        let target = Target::parse("https://registry.example.test").unwrap();
        let host = target.canonical.clone();
        let cancel = CancellationToken::new();
        let write_config = |value: Value| {
            std::fs::write(config_dir.join("config.json"), serde_json::to_vec(&value).unwrap()).unwrap();
        };
        let lookup = || docker_cli_credentials(&target, &cancel, Deadline::new()).unwrap();

        // Inline auths.
        let encoded = STANDARD.encode("fixture:fixture-secret");
        write_config(serde_json::json!({ "auths": { &host: { "auth": encoded } } }));
        match lookup() {
            CredentialLookup::Credentials(c) => {
                assert_eq!((c.username.as_str(), c.secret.as_str(), c.helper), ("fixture", "fixture-secret", None));
            }
            _ => panic!("inline auths not read"),
        }

        // credHelpers via effective PATH, server argument normalized to the canonical host.
        let _ = std::fs::remove_file(&server_log);
        write_config(serde_json::json!({ "credHelpers": { &host: "fixture" } }));
        match lookup() {
            CredentialLookup::Credentials(c) => assert_eq!(c.helper.as_deref(), Some("docker-credential-fixture")),
            _ => panic!("credHelpers not used"),
        }
        assert_eq!(std::fs::read_to_string(&server_log).unwrap(), host);

        // credsStore fallback.
        write_config(serde_json::json!({ "credsStore": "fixture" }));
        assert!(
            matches!(lookup(), CredentialLookup::Credentials(c) if c.helper.as_deref() == Some("docker-credential-fixture"))
        );

        // Helper failures and identity tokens never become Basic passwords.
        write_config(serde_json::json!({ "credHelpers": { &host: "wrong" } }));
        assert!(matches!(lookup(), CredentialLookup::HelperDifferentServer { .. }));
        write_config(serde_json::json!({ "credHelpers": { &host: "ident" } }));
        assert!(matches!(lookup(), CredentialLookup::IdentityToken));
        write_config(serde_json::json!({ "auths": { &host: { "identitytoken": "id-secret" } } }));
        assert!(matches!(lookup(), CredentialLookup::IdentityToken));
        write_config(serde_json::json!({ "credHelpers": { &host: "failing" } }));
        assert!(matches!(lookup(), CredentialLookup::HelperFailed { .. }));
        write_config(serde_json::json!({ "credHelpers": { &host: "garbage" } }));
        assert!(matches!(lookup(), CredentialLookup::HelperInvalidResponse { .. }));
        write_config(serde_json::json!({ "credsStore": "absenthelper" }));
        assert!(matches!(lookup(), CredentialLookup::HelperMissing { .. }));
        write_config(serde_json::json!({ "auths": { &host: { "username": "only" } } }));
        assert!(matches!(lookup(), CredentialLookup::Incomplete));
        write_config(serde_json::json!({ "auths": { "127.0.0.1:1": { "auth": encoded } } }));
        assert!(matches!(lookup(), CredentialLookup::NotConfigured), "never another registry's credentials");
        std::fs::write(config_dir.join("config.json"), "{not json").unwrap();
        assert!(matches!(lookup(), CredentialLookup::ConfigMalformed));
        std::fs::remove_file(config_dir.join("config.json")).unwrap();
        assert!(matches!(lookup(), CredentialLookup::NoConfigFile));

        // Actionable messages preserve distinctions without echoing secrets.
        let host = target.canonical.as_str();
        assert_eq!(
            lookup_error(&target, CredentialLookup::HelperMissing { helper: "x".into() }).kind,
            ErrorKind::NotFound
        );
        assert_eq!(
            lookup_error(&target, CredentialLookup::HelperFailed { helper: "x".into() }).kind,
            ErrorKind::Unavailable
        );
        assert_eq!(
            lookup_error(&target, CredentialLookup::HelperInvalidResponse { helper: "x".into() }).kind,
            ErrorKind::Protocol
        );
        assert!(lookup_error(&target, CredentialLookup::IdentityToken).message.contains(host));
    }

    #[test]
    fn docker_cli_credentials_uses_overlay_config_and_helper_environment() {
        let _lock = lock_config_env();
        let _reset = OverlayReset;
        let tmp = tempfile::tempdir().unwrap();
        let helper_dir = tmp.path().join("bin");
        let config_dir = tmp.path().join("cfg");
        let home = tmp.path().join("home");
        for dir in [&helper_dir, &config_dir, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let log = tmp.path().join("env.log");
        write_helper(
            &helper_dir,
            "overlay",
            &format!(
                "#!/bin/sh\nprintf '%s|%s' \"$DOCKER_CONFIG\" \"$HOME\" > '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"u\",\"Secret\":\"p\"}}' \"$(cat)\"\n",
                log.display()
            ),
            &format!(
                "@echo off\r\nsetlocal\r\nset \"server=\"\r\nset /p \"server=\"\r\n<nul set /p \"=%DOCKER_CONFIG%|%HOME%\">\"{}\"\r\necho {{\"ServerURL\":\"%server%\",\"Username\":\"u\",\"Secret\":\"p\"}}\r\nexit /b 0\r\n",
                log.display()
            ),
        );
        let host = "registry.example.test";
        std::fs::write(
            config_dir.join("config.json"),
            serde_json::to_vec(&serde_json::json!({ "credHelpers": { host: "overlay" } })).unwrap(),
        )
        .unwrap();
        ide_core::process::set_env_overlay(vec![
            ("DOCKER_CONFIG".into(), Some(config_dir.as_os_str().to_owned())),
            ("HOME".into(), Some(home.as_os_str().to_owned())),
            ("PATH".into(), Some(helper_path(&helper_dir))),
        ]);
        let target = Target::parse(&format!("https://{host}")).unwrap();
        let lookup = docker_cli_credentials(&target, &CancellationToken::new(), Deadline::new()).unwrap();
        assert!(matches!(lookup, CredentialLookup::Credentials(_)));
        assert_eq!(std::fs::read_to_string(&log).unwrap(), format!("{}|{}", config_dir.display(), home.display()));
    }

    #[test]
    fn helper_cancellation_stops_the_running_helper() {
        let _lock = lock_config_env();
        let _reset = OverlayReset;
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let config = tmp.path().join("config.json");
        let marker = tmp.path().join("started");
        write_helper(
            &bin,
            "slow",
            &format!("#!/bin/sh\nprintf started > '{}'\nsleep 30\n", marker.display()),
            &format!("@echo off\r\necho started>\"{}\"\r\nping -n 30 127.0.0.1 >nul\r\n", marker.display()),
        );
        std::fs::write(&config, r#"{"credHelpers":{"registry.example.test":"slow"}}"#).unwrap();
        ide_core::process::set_env_overlay(vec![
            ("DOCKER_CONFIG".into(), Some(tmp.path().as_os_str().to_owned())),
            ("PATH".into(), Some(helper_path(&bin))),
        ]);
        let target = Target::parse("https://registry.example.test").unwrap();
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        let started = std::time::Instant::now();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = docker_cli_credentials(&target, &token, Deadline::new());
            let _ = tx.send(result);
        });
        let wait = std::time::Instant::now() + Duration::from_secs(5);
        while !marker.exists() {
            assert!(std::time::Instant::now() < wait, "slow helper never started");
            std::thread::sleep(Duration::from_millis(10));
        }
        cancel.cancel();
        let result = rx.recv_timeout(Duration::from_secs(3)).expect("helper cancellation ignored");
        let err = match result {
            Err(error) => error,
            Ok(_) => panic!("expected cancellation"),
        };
        assert_eq!(err.kind, ErrorKind::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(3), "took {:?}", started.elapsed());
    }

    #[test]
    fn https_basic_403_and_401_are_distinct_and_missing_credentials_never_send_auth() {
        for (status, expected) in [(403, "Permission denied"), (401, "Authentication failed")] {
            let server = TestServer::start(true, move |path, auth, addr| {
                if path == "/v2/" && auth.is_some() {
                    (status, Vec::new(), "{}".into())
                } else if path == "/v2/" {
                    (401, vec![("WWW-Authenticate".into(), format!("Basic realm=\"{addr}\""))], "{}".into())
                } else {
                    (404, Vec::new(), "{}".into())
                }
            });
            let err = probe_https(&server, |_, _, _| Ok(fixture_credentials())).unwrap_err();
            assert_eq!(err.kind, ErrorKind::PermissionDenied, "{status}: {}", err.message);
            assert!(err.message.contains(expected), "{status}: {}", err.message);
        }
        let server = TestServer::start(true, |path, _, addr| {
            if path == "/v2/" {
                (401, vec![("WWW-Authenticate".into(), format!("Basic realm=\"{addr}\""))], "{}".into())
            } else {
                (404, Vec::new(), "{}".into())
            }
        });
        let err = probe_https(&server, |_, _, _| Ok(CredentialLookup::NotConfigured)).unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied);
        assert!(err.message.contains("No Docker CLI credentials are configured"), "{}", err.message);
        assert!(server.requests().iter().all(|(_, auth)| auth.is_none()));
    }
}

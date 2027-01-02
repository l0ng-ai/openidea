//! Preparing (substitution, body includes) and executing requests.

use crate::body::RequestBody;
use crate::charset;
use crate::client::{describe, with_scheme};
use crate::cookies::RequestCookies;
use crate::env::{Environments, Resolver};
use crate::parse::{BodyPart, RawRequest};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncWriteExt, BufWriter};

/// Bodies above this are cut in the viewer. The rest is still read so history can keep it and
/// `>>` / `>>!` can write it, until [`MAX_RAW_HISTORY_BODY`] when there is no redirect.
pub const MAX_BODY: usize = 16 * 1024 * 1024;

/// Maximum size of an ad-hoc raw response body kept alongside history (`<id>.bin`) when no
/// explicit `>>` / `>>!` redirect was written. Explicit redirects write straight to disk without
/// this cap. Without a redirect, reading stops once the body passes this size: nothing further
/// is kept.
pub const MAX_RAW_HISTORY_BODY: usize = 256 * 1024 * 1024;
/// Coalescing window for rapid body chunks so fast streams do not flood IPC while sparse SSE
/// chunks still flush immediately.
const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(25);
/// Flush immediately once buffered streamed text reaches this size.
const STREAM_FLUSH_BYTES: usize = 16 * 1024;

/// Redirects followed per request; beyond this the redirect response itself is
/// returned (IntelliJ's HTTP Client follows the same number).
pub const MAX_REDIRECTS: usize = 50;

/// Responses whose `Location` is followed: 301, 302, 303, 307 and 308, the set
/// IntelliJ's HTTP Client redirects on.
const REDIRECT_STATUSES: [u16; 5] = [301, 302, 303, 307, 308];

/// Request headers not re-sent to a redirect on another host. IntelliJ's HTTP
/// Client strips the same set and restores it when the redirect stays on the
/// original host.
const SENSITIVE_HEADERS: [&str; 5] = ["authorization", "cookie", "cookie2", "www-authenticate", "proxy-authorization"];

/// A request ready to send: variables substituted, includes read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PreparedRequest {
    pub name: Option<String>,
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    #[specta(type = Option<String>)]
    pub body: Option<RequestBody>,
}

/// Without `# @timeout`, wait this long for the next bytes from the server.
const DEFAULT_READ_IDLE: Duration = Duration::from_secs(60);

#[cfg(test)]
static READ_IDLE_OVERRIDE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// What the `# @…` tags above a request change in how it is sent.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestTags {
    /// `# @no-redirect`: a redirect is the response.
    pub no_redirect: bool,
    /// `# @timeout`: the longest wait for the response to start, and then for more of its body.
    pub timeout: Option<Duration>,
    /// `# @connection-timeout`, instead of the client's 30 seconds.
    pub connection_timeout: Option<Duration>,
}

fn default_read_idle() -> Duration {
    #[cfg(test)]
    {
        let ms = READ_IDLE_OVERRIDE_MS.load(std::sync::atomic::Ordering::SeqCst);
        if ms > 0 {
            return Duration::from_millis(ms);
        }
    }
    DEFAULT_READ_IDLE
}

/// The slowest upload (bytes per second) the default wait for response headers leaves time for.
const SLOWEST_UPLOAD: u64 = 16 * 1024;

/// Wait until response headers arrive. It also covers sending the `uploaded` bytes of the body,
/// which without `# @timeout` add the time they take over a slow connection.
fn header_read_idle(tags: &RequestTags, uploaded: usize) -> Duration {
    tags.timeout.unwrap_or_else(|| default_read_idle() + Duration::from_secs(uploaded as u64 / SLOWEST_UPLOAD))
}

fn no_data_message(timeout: Duration, tags: &RequestTags) -> String {
    if tags.timeout.is_some() {
        format!("no data from the server for {timeout:?} (@timeout)")
    } else {
        format!("no data from the server for {timeout:?}")
    }
}

fn content_media_type(content_type: &str) -> &str {
    content_type.split(';').next().unwrap_or(content_type).trim()
}

/// Event streams, WebSocket upgrades and gRPC can stay quiet; the default idle
/// timeout does not apply to their bodies. `# @timeout` still does.
fn quiet_stream(status: reqwest::StatusCode, headers: &reqwest::header::HeaderMap, content_type: Option<&str>) -> bool {
    if status.as_u16() == 101 {
        return true;
    }
    if headers.get_all(reqwest::header::UPGRADE).iter().any(|value| {
        value.to_str().ok().is_some_and(|v| v.split(',').any(|part| part.trim().eq_ignore_ascii_case("websocket")))
    }) {
        return true;
    }
    let Some(content_type) = content_type else { return false };
    let media = content_media_type(content_type);
    media.eq_ignore_ascii_case("text/event-stream") || media.to_ascii_lowercase().starts_with("application/grpc")
}

/// Idle wait between body chunks. `None` when a quiet stream has no `# @timeout`.
fn body_read_idle(
    tags: &RequestTags,
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    content_type: Option<&str>,
) -> Option<Duration> {
    if tags.timeout.is_none() && quiet_stream(status, headers, content_type) {
        None
    } else {
        Some(tags.timeout.unwrap_or_else(default_read_idle))
    }
}

impl RequestTags {
    pub(crate) fn of(raw: &RawRequest) -> IdeResult<Self> {
        let duration = |tag: &str, value: &Option<String>| match value {
            None => Ok(None),
            Some(value) => tag_duration(value).map(Some).ok_or_else(|| {
                IdeError::invalid(format!("`{tag} {value}`: expected a number of seconds, or a number with ms, s or m"))
            }),
        };
        Ok(Self {
            no_redirect: raw.no_redirect,
            timeout: duration("@timeout", &raw.timeout)?,
            connection_timeout: duration("@connection-timeout", &raw.connection_timeout)?,
        })
    }
}

/// `600` (seconds), `100 ms`, `30s`, `2 m`, with a `# note` or `// note` after it. `0` is no limit.
fn tag_duration(value: &str) -> Option<Duration> {
    let value = value.split('#').next()?.split("//").next()?.trim_end();
    let (number, unit) = value.split_at(value.find(|c: char| !c.is_ascii_digit()).unwrap_or(value.len()));
    let number: u64 = number.parse().ok()?;
    let duration = match unit.trim_start() {
        "ms" => Duration::from_millis(number),
        "" | "s" => Duration::from_secs(number),
        "m" => Duration::from_secs(number.saturating_mul(60)),
        _ => return None,
    };
    Some(if duration.is_zero() { Duration::MAX } else { duration })
}

/// Resolved `>>` / `>>!` response redirect target and overwrite policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRedirect {
    pub path: PathBuf,
    pub overwrite: bool,
}

/// Optional persistence destinations for raw response bytes during execution.
#[derive(Default)]
pub(crate) struct ResponseSink<'a> {
    /// Explicit `>>` / `>>!` redirect target (written directly to disk without `MAX_BODY` cap).
    pub redirect: Option<&'a PreparedRedirect>,
    /// History directory and entry id for spooling binary / truncated bodies (`<id>.bin`).
    pub history_raw: Option<(&'a Path, &'a str)>,
}

/// One followed redirect: the response and the `Location` it pointed to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedirectHop {
    pub status: u16,
    pub status_text: String,
    pub location: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub version: String,
    pub headers: Vec<(String, String)>,
    pub content_type: Option<String>,
    /// Followed redirects, first hop first; empty when not redirected.
    #[serde(default)]
    pub redirects: Vec<RedirectHop>,
    /// Body as text, in the encoding the response declares (UTF-8 when it declares none); `None`
    /// for binary bodies.
    pub body: Option<String>,
    /// Size in bytes as received (after decompression). When [`Self::size_at_least`] is set, this
    /// is only how many bytes were read before stopping at [`MAX_RAW_HISTORY_BODY`].
    pub size: f64,
    /// True when reading stopped at the history size cap and the response had no usable
    /// `Content-Length`, so the full size is unknown.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub size_at_least: bool,
    pub truncated: bool,
    /// File written by a `>>` / `>>!` response redirect directive, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_to: Option<IpcPath>,
    /// True when full raw response bytes are stored alongside this history entry (`<id>.bin`) so
    /// the viewer can save binary or truncated responses without re-sending the request.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub raw_body_saved: bool,
    /// True when the user stopped the request after headers arrived; `body` holds what had been
    /// received before stopping.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
    /// Request start → response headers.
    pub ttfb_ms: f64,
    /// Request start → body fully read.
    pub total_ms: f64,
    /// How a gRPC call ended; `None` for HTTP requests.
    #[serde(default)]
    pub grpc: Option<crate::grpc::GrpcStatus>,
}

/// Live progress of a single HTTP request, emitted as response headers and body chunks arrive.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HttpStreamEvent {
    /// Response headers arrived (after any followed redirects).
    #[serde(rename_all = "camelCase")]
    Head {
        request: Box<PreparedRequest>,
        status: u16,
        status_text: String,
        version: String,
        headers: Vec<(String, String)>,
        content_type: Option<String>,
        redirects: Vec<RedirectHop>,
        ttfb_ms: f64,
        /// True when the response `Content-Type` identifies a binary payload.
        binary: bool,
    },
    /// One or more body bytes arrived.
    #[serde(rename_all = "camelCase")]
    Chunk {
        /// Incrementally decoded text received since the last chunk event; `None` when the
        /// response is binary or once `MAX_BODY` has been reached.
        text: Option<String>,
        /// Total decompressed bytes received so far.
        size: f64,
        /// True once received bytes exceed `MAX_BODY`.
        truncated: bool,
        /// Milliseconds elapsed since the request started.
        elapsed_ms: f64,
    },
    /// Before the request: the user has to sign in in the web browser for its token.
    SignIn(crate::auth::HttpSignIn),
}

/// Outcome of a streamed HTTP execution after headers have arrived.
pub struct StreamedResponse {
    pub response: HttpResponse,
    /// Mid-body transport or timeout error after headers arrived, if the stream terminated early.
    pub error: Option<String>,
}

/// Variable layers for one request run, including the dynamic-variable cache shared
/// with a pre-request script's `tryGetSubstituted`.
pub(crate) struct Substitution<'a> {
    pub budget: Rc<crate::budget::Budget>,
    pub file_vars: &'a [(String, String)],
    pub envs: &'a Environments,
    pub env: Option<&'a str>,
    pub globals: &'a HashMap<String, String>,
    pub base_dir: Option<&'a Path>,
    pub request_vars: &'a HashMap<String, String>,
    pub dynamic: &'a Rc<RefCell<HashMap<String, String>>>,
    pub overrides: &'a [(String, String)],
    pub auth: Option<&'a crate::AuthTokens>,
}

/// Substitutes variables and reads `< file` and `<@ file` includes (relative to the request
/// file's folder). Fails on unresolved variables.
pub fn prepare(
    raw: &RawRequest,
    file_vars: &[(String, String)],
    envs: &Environments,
    env: Option<&str>,
    globals: &HashMap<String, String>,
    base_dir: Option<&Path>,
) -> IdeResult<PreparedRequest> {
    let request_vars = HashMap::new();
    let dynamic = Rc::new(RefCell::new(HashMap::new()));
    Ok(prepare_with(
        raw,
        &Substitution {
            budget: Default::default(),
            file_vars,
            envs,
            env,
            globals,
            base_dir,
            request_vars: &request_vars,
            dynamic: &dynamic,
            overrides: &[],
            auth: None,
        },
    )?
    .0)
}

pub(crate) fn prepare_with(
    raw: &RawRequest,
    sub: &Substitution<'_>,
) -> IdeResult<(PreparedRequest, Option<(String, bool)>)> {
    let resolver = resolver_for(sub, raw);
    let mut missing = BTreeSet::new();
    let url = resolver.substitute(&raw.block.url, &mut missing);
    let mut headers = substituted_headers(raw, &resolver, &mut missing);
    resolver.budget.check()?;
    let body = fill_body(&raw.body, &headers, &resolver, sub.base_dir, &mut missing, false)?;
    let redirect = raw.response_redirect.as_ref().map(|r| (resolver.substitute(&r.path, &mut missing), r.overwrite));
    resolver.budget.check()?;
    if !missing.is_empty() {
        let names: Vec<_> = missing.into_iter().collect();
        let hint = if names.iter().any(|name| crate::auth::reference(name).is_some()) {
            // `auth::plan` finds every reference but those a script makes.
            " ($auth.token and $auth.idToken work in the request and in environment files, not in variables a script sets)"
        } else if sub.env.is_none() {
            " (no environment selected)"
        } else {
            ""
        };
        return Err(IdeError::invalid(format!("unresolved variable(s): {}{hint}", names.join(", "))));
    }
    let url = finalize_url(&url, &headers)?;
    // A gRPC body is the message as JSON, not what goes on the wire.
    if !raw.body.is_empty() && raw.block.method != crate::grpc::METHOD {
        infer_json_content_type(raw, &mut headers, &body);
    }
    Ok((
        PreparedRequest {
            name: raw.block.name.clone(),
            method: raw.block.method.clone(),
            url,
            headers,
            body: (!raw.body.is_empty()).then_some(body),
        },
        redirect,
    ))
}

/// The parts of a request whose variables [`prepare_with`] substitutes.
pub(crate) fn templates(raw: &RawRequest) -> impl Iterator<Item = &str> {
    let headers = raw.headers.iter().map(|(_, value)| value);
    let body = raw.body.iter().map(|(BodyPart::Text(text) | BodyPart::File(text) | BodyPart::Template(text))| text);
    let redirect = raw.response_redirect.iter().map(|redirect| &redirect.path);
    std::iter::once(&raw.block.url).chain(headers).chain(body).chain(redirect).map(String::as_str)
}

/// Infers `Content-Type: application/json` for a headerless inline JSON object or array body
/// that parses as valid JSON; invalid bodies and explicit headers are always sent as written.
fn infer_json_content_type(raw: &RawRequest, headers: &mut Vec<(String, String)>, body: &RequestBody) {
    if headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        || raw.block.method.eq_ignore_ascii_case("GRAPHQL")
        || raw.body.iter().any(|p| !matches!(p, BodyPart::Text(_)))
    {
        return;
    }
    let text = body.display();
    if matches!(text.trim_start().as_bytes().first(), Some(b'{' | b'['))
        && serde_json::from_str::<serde::de::IgnoredAny>(&text).is_ok()
    {
        headers.push(("Content-Type".to_owned(), "application/json".to_owned()));
    }
}

fn resolver_for<'a>(sub: &'a Substitution<'_>, raw: &RawRequest) -> Resolver<'a> {
    Resolver {
        file_vars: sub.file_vars,
        env: Rc::new(sub.envs.variables(sub.env)),
        globals: sub.globals,
        request_vars: sub.request_vars,
        env_first: sub.env.is_some(),
        dynamic: (!raw.pre_scripts.is_empty()).then(|| Rc::clone(sub.dynamic)),
        overrides: sub.overrides,
        auth: sub.auth,
        budget: Rc::clone(&sub.budget),
    }
}

/// The body `request.body.tryGetSubstituted()` returns: what will be sent, with
/// non-UTF-8 file bytes shown as U+FFFD. Unknown `{{name}}` stay as written.
pub(crate) fn preview_substituted_body(
    body: &[BodyPart],
    headers: &[(String, String)],
    resolver: &Resolver<'_>,
    base_dir: Option<&Path>,
) -> Result<String, String> {
    if body.is_empty() {
        return Ok(String::new());
    }
    let mut missing = BTreeSet::new();
    let headers = preview_dependency(headers, "content-type", resolver);
    let filled = fill_body(body, &headers, resolver, base_dir, &mut missing, true).map_err(|e| e.message)?;
    Ok(filled.display())
}

/// Header value as it will be sent, including `Authorization: Basic` encoding.
pub(crate) fn preview_header(name: &str, value: &str, resolver: &Resolver<'_>) -> String {
    let mut missing = BTreeSet::new();
    preview_header_missing(name, value, resolver, &mut missing)
}

/// URL as it will be sent. A relative URL without a `Host` header stays substituted.
pub(crate) fn preview_url(raw_url: &str, raw_headers: &[(String, String)], resolver: &Resolver<'_>) -> String {
    let mut missing = BTreeSet::new();
    let url = resolver.substitute(raw_url, &mut missing);
    if !url.starts_with('/') {
        return with_scheme(&url);
    }
    let headers = preview_dependency(raw_headers, "host", resolver);
    finalize_url(&url, &headers).unwrap_or(url)
}

fn preview_dependency(headers: &[(String, String)], name: &str, resolver: &Resolver<'_>) -> Vec<(String, String)> {
    headers
        .iter()
        .take_while(|_| resolver.budget.active())
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(key, value)| (key.clone(), preview_header(key, value, resolver)))
        .into_iter()
        .collect()
}

fn preview_header_missing(name: &str, value: &str, resolver: &Resolver<'_>, missing: &mut BTreeSet<String>) -> String {
    let mut substitute = |text: &str| resolver.substitute(text, missing);
    if name.eq_ignore_ascii_case("authorization")
        && let Some(basic) = basic_credentials(value, &mut substitute, &resolver.budget)
    {
        return basic;
    }
    substitute(value)
}

fn substituted_headers(
    raw: &RawRequest,
    resolver: &Resolver<'_>,
    missing: &mut BTreeSet<String>,
) -> Vec<(String, String)> {
    raw.headers
        .iter()
        .take_while(|(k, _)| resolver.budget.charge(k.len() + size_of::<(String, String)>()))
        .map(|(k, v)| (k.clone(), preview_header_missing(k, v, resolver, missing)))
        .collect()
}

fn finalize_url(url: &str, headers: &[(String, String)]) -> IdeResult<String> {
    if url.starts_with('/') {
        match headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("host")) {
            Some((_, host)) => Ok(format!("http://{host}{url}")),
            None => Err(IdeError::invalid(format!("relative URL {url} needs a Host header"))),
        }
    } else {
        Ok(with_scheme(url))
    }
}

fn media_type(headers: &[(String, String)]) -> String {
    let content_type = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    content_type.split(';').next().unwrap_or_default().trim().to_owned()
}

fn fill_body(
    raw: &[BodyPart],
    headers: &[(String, String)],
    resolver: &Resolver<'_>,
    base_dir: Option<&Path>,
    missing: &mut BTreeSet<String>,
    lossy_files: bool,
) -> IdeResult<RequestBody> {
    let media = media_type(headers);
    let form;
    let (parts, eol): (&[BodyPart], &str) = if media == "application/x-www-form-urlencoded" {
        form = form_parts(raw, &resolver.budget)?;
        (&form, "")
    } else if media.starts_with("multipart/") {
        // Multipart bodies delimit parts with CRLF per RFC 2046 §5.1; joining
        // with bare LF leaves servers (e.g. Tomcat) unable to find the boundary.
        (raw, "\r\n")
    } else {
        (raw, "\n")
    };
    let mut body = RequestBody::default();
    for (i, part) in parts.iter().enumerate() {
        resolver.budget.check()?;
        if i > 0 {
            resolver.budget.charge(eol.len());
            body.push_text(eol);
        }
        match part {
            BodyPart::Text(t) => {
                let text = resolver.substitute(t, missing);
                resolver.budget.check()?;
                body.push_text(&text);
            }
            BodyPart::File(p) | BodyPart::Template(p) => {
                let written = resolver.substitute(p, missing);
                let bytes = resolver.budget.read(&body_file_path(&written, base_dir))?;
                if matches!(part, BodyPart::Template(_)) {
                    let Some(text) = std::str::from_utf8(&bytes).ok().filter(|text| !text.contains('\0')) else {
                        return Err(IdeError::invalid(format!(
                            "body file `{written}` is not UTF-8 text; send it as it is with `< {written}`"
                        )));
                    };
                    let text = resolver.substitute(text, missing);
                    resolver.budget.check()?;
                    body.push_template(&written, text);
                    continue;
                }
                if lossy_files {
                    let text = String::from_utf8_lossy(&bytes);
                    resolver.budget.charge(text.len() - bytes.len());
                    resolver.budget.check()?;
                    body.push_text(&text);
                } else {
                    body.push_file(&written, bytes);
                }
            }
        }
    }
    Ok(body)
}

/// Where the file of a `< path` or `<@ path` line is; a relative path starts at the request file's folder.
pub(crate) fn body_file_path(written: &str, base_dir: Option<&Path>) -> PathBuf {
    match base_dir {
        Some(dir) if Path::new(written).is_relative() => dir.join(written),
        _ => PathBuf::from(written),
    }
}

/// `Basic user password` encoded for the wire, as IntelliJ's HTTP Client does. Split before
/// substitution: the value of a variable may contain spaces.
fn basic_credentials(
    value: &str,
    mut substitute: impl FnMut(&str) -> String,
    budget: &crate::budget::Budget,
) -> Option<String> {
    let mut words = vec![String::new()];
    let mut rest = value;
    let mut unmatched = false;
    while let Some(c) = rest.chars().next() {
        if words.len() > 3 || !budget.active() {
            return None;
        }
        let variable = if !unmatched && rest.starts_with("{{") {
            let end = rest.find("}}");
            unmatched = end.is_none();
            end.map(|end| end + 2)
        } else {
            None
        };
        let (text, after) = rest.split_at(variable.unwrap_or(c.len_utf8()));
        rest = after;
        match words.last_mut() {
            Some(word) if !c.is_whitespace() => word.push_str(text),
            Some(word) if word.is_empty() => {}
            _ => words.push(String::new()),
        }
    }
    let [scheme, user, password] = words.as_slice() else { return None };
    if !substitute(scheme).eq_ignore_ascii_case("basic") {
        return None;
    }
    let user = substitute(user);
    let password = substitute(password);
    let len = user.len() + 1 + password.len();
    if !budget.charge(6 + len.div_ceil(3) * 4) {
        return Some(String::new());
    }
    Some(format!("Basic {}", STANDARD.encode(format!("{user}:{password}"))))
}

/// A form's body lines, to be joined with nothing between them. Forms are laid out one parameter
/// per line with spaces around `=` and `&` (`key1 = value1 &`, then `key2 = value2`, as IntelliJ
/// IDEA's "Put form-urlencoded parameters on separate lines" writes them), so each run of text
/// lines drops the whitespace around every `&` and the first `=` of a parameter. Whitespace inside
/// names and values, variable values and included files are sent as they are.
fn form_parts(parts: &[BodyPart], budget: &crate::budget::Budget) -> IdeResult<Vec<BodyPart>> {
    let mut runs: Vec<BodyPart> = Vec::new();
    for part in parts {
        budget.check()?;
        match (runs.last_mut(), part) {
            (Some(BodyPart::Text(run)), BodyPart::Text(line)) => {
                run.push('\n');
                run.push_str(line);
            }
            _ => runs.push(part.clone()),
        }
    }
    for run in &mut runs {
        if let BodyPart::Text(text) = run {
            let mut trimmed = String::new();
            for (i, parameter) in text.split('&').enumerate() {
                budget.check()?;
                if i != 0 {
                    trimmed.push('&');
                }
                if let Some((name, value)) = parameter.split_once('=') {
                    trimmed.push_str(name.trim_ascii());
                    trimmed.push('=');
                    trimmed.push_str(value.trim_ascii());
                } else {
                    trimmed.push_str(parameter.trim_ascii());
                }
            }
            *text = trimmed;
        }
    }
    Ok(runs)
}

/// Header-only content-type classification: `Some(true)` for text, `Some(false)` for known
/// binary, `None` when the first body bytes decide.
fn classify_content_type(content_type: Option<&str>) -> Option<bool> {
    let ct = content_type?.to_ascii_lowercase();
    if ct.starts_with("text/")
        || ["json", "xml", "html", "javascript", "x-www-form-urlencoded", "yaml", "csv", "graphql"]
            .iter()
            .any(|k| ct.contains(k))
    {
        return Some(true);
    }
    if ct.starts_with("image/")
        || ct.starts_with("audio/")
        || ct.starts_with("video/")
        || ct.starts_with("font/")
        || ct.contains("octet-stream")
        || [
            "application/pdf",
            "application/zip",
            "application/gzip",
            "application/x-gzip",
            "application/x-tar",
            "application/x-7z-compressed",
            "application/x-rar-compressed",
            "application/wasm",
            "application/msword",
            "application/vnd.",
        ]
        .iter()
        .any(|k| ct.starts_with(k))
    {
        return Some(false);
    }
    None
}

fn looks_textual(content_type: Option<&str>, bytes: &[u8]) -> bool {
    if let Some(textual) = classify_content_type(content_type) {
        return textual;
    }
    // Valid text in the declared encoding (UTF-8 when none) up to a possibly cut last character.
    let encoding = content_type.and_then(charset::from_content_type).unwrap_or(encoding_rs::UTF_8);
    charset::starts_as_text(encoding, &bytes[..bytes.len().min(4096)])
}

fn has_attachment_disposition(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("content-disposition")
            && v.split(';').next().is_some_and(|head| head.trim().eq_ignore_ascii_case("attachment"))
    })
}

/// Deletes an incomplete output or temp file when a download errors out or is cancelled.
struct TempCleanup {
    path: Option<PathBuf>,
}

impl TempCleanup {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempCleanup {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Candidate path for `>>` without overwrite: `n == 0` is `path` itself; `n >= 1` inserts `-n`
/// before the extension (`out.pdf` → `out-1.pdf`).
fn numbered_path(path: &Path, n: u32) -> PathBuf {
    if n == 0 {
        return path.to_path_buf();
    }
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("response");
    let file_name = match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => format!("{stem}-{n}.{ext}"),
        None => format!("{stem}-{n}"),
    };
    path.with_file_name(file_name)
}

/// Streams a `>>` / `>>!` response body directly to disk, avoiding partial/corrupt files on error.
struct RedirectWriter {
    writer: BufWriter<tokio::fs::File>,
    temp_path: Option<PathBuf>,
    final_path: PathBuf,
    cleanup: TempCleanup,
}

impl RedirectWriter {
    async fn open(redirect: &PreparedRedirect) -> IdeResult<Self> {
        let target = redirect.path.clone();
        let overwrite = redirect.overwrite;
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            if overwrite {
                let name = format!(".openidea-http-{}.tmp", uuid::Uuid::new_v4().simple());
                let temp = target.with_file_name(name);
                let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
                let cleanup = TempCleanup::new(temp.clone());
                Ok(Self {
                    writer: BufWriter::new(tokio::fs::File::from_std(file)),
                    temp_path: Some(temp),
                    final_path: target,
                    cleanup,
                })
            } else {
                for n in 0..10_000u32 {
                    let candidate = numbered_path(&target, n);
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(&candidate) {
                        Ok(file) => {
                            let cleanup = TempCleanup::new(candidate.clone());
                            return Ok(Self {
                                writer: BufWriter::new(tokio::fs::File::from_std(file)),
                                temp_path: None,
                                final_path: candidate,
                                cleanup,
                            });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                        Err(e) => return Err(IdeError::from(e)),
                    }
                }
                Err(IdeError::new(
                    ide_core::error::ErrorKind::Io,
                    format!("too many existing files matching `{}`", target.display()),
                ))
            }
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    }

    async fn write_chunk(&mut self, chunk: &[u8]) -> IdeResult<()> {
        self.writer.write_all(chunk).await.map_err(IdeError::from)
    }

    async fn finish(mut self) -> IdeResult<PathBuf> {
        self.writer.flush().await.map_err(IdeError::from)?;
        drop(self.writer);
        if let Some(temp) = self.temp_path.take() {
            tokio::fs::rename(&temp, &self.final_path).await.map_err(IdeError::from)?;
        }
        self.cleanup.disarm();
        Ok(self.final_path)
    }
}

/// Writes a response body received in full to its `>>` / `>>!` target.
pub(crate) async fn save_body(redirect: &PreparedRedirect, body: &str) -> IdeResult<IpcPath> {
    let mut writer = RedirectWriter::open(redirect).await?;
    writer.write_chunk(body.as_bytes()).await?;
    writer.finish().await.map(IpcPath::from)
}

/// Streams binary or truncated raw response bytes to a private `<history_dir>/<id>.bin` sidecar
/// so the user can download/save the exact file after the request completes.
struct RawHistoryWriter {
    writer: BufWriter<tokio::fs::File>,
    temp_path: PathBuf,
    final_path: PathBuf,
    cleanup: TempCleanup,
}

impl RawHistoryWriter {
    async fn open(dir: PathBuf, id: String) -> IdeResult<Self> {
        tokio::task::spawn_blocking(move || {
            crate::history::create_private_dir(&dir)?;
            let final_path = dir.join(format!("{id}.bin"));
            let temp_path = dir.join(format!("{id}.bin.tmp"));
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let file = opts.open(&temp_path)?;
            let cleanup = TempCleanup::new(temp_path.clone());
            Ok(Self { writer: BufWriter::new(tokio::fs::File::from_std(file)), temp_path, final_path, cleanup })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    }

    async fn write_chunk(&mut self, chunk: &[u8]) -> IdeResult<()> {
        self.writer.write_all(chunk).await.map_err(IdeError::from)
    }

    async fn finish(mut self) -> IdeResult<()> {
        self.writer.flush().await.map_err(IdeError::from)?;
        drop(self.writer);
        tokio::fs::rename(&self.temp_path, &self.final_path).await.map_err(IdeError::from)?;
        self.cleanup.disarm();
        Ok(())
    }
}

/// Whether `url` has the same origin (scheme, host, and port) as `original`.
fn same_origin(original: &reqwest::Url, url: &reqwest::Url) -> bool {
    url.scheme() == original.scheme()
        && url.host_str() == original.host_str()
        && url.port_or_known_default() == original.port_or_known_default()
}

/// `headers` as sent to `url`: the sensitive ones dropped unless `keep_sensitive`, and the jar's
/// cookies for `url` added to the `Cookie` header.
fn headers_to(
    headers: &[(String, String)],
    cookies: &RequestCookies,
    url: &reqwest::Url,
    keep_sensitive: bool,
) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| keep_sensitive || !SENSITIVE_HEADERS.iter().any(|s| k.eq_ignore_ascii_case(s)))
        .cloned()
        .collect();
    let written: Vec<&str> =
        headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("cookie")).map(|(_, v)| v.as_str()).collect();
    if let Some(cookie) = cookies.header(url, (!written.is_empty()).then(|| written.join("; ")).as_deref()) {
        headers.retain(|(k, _)| !k.eq_ignore_ascii_case("cookie"));
        headers.push(("Cookie".to_owned(), cookie));
    }
    headers
}

/// `req`'s headers as its first hop sends them, for the history.
pub(crate) fn sent_headers(req: &PreparedRequest, cookies: &RequestCookies) -> Vec<(String, String)> {
    match req.url.parse() {
        Ok(url) => headers_to(&req.headers, cookies, &url, true),
        Err(_) => req.headers.clone(),
    }
}

/// The request for one hop: `req`'s headers and body against `url`, the
/// sensitive headers dropped when the redirect crosses to another origin
/// (different scheme, host, or port).
fn request_to(
    client: &reqwest::Client,
    method: &reqwest::Method,
    req: &PreparedRequest,
    body: Option<&RequestBody>,
    cookies: &RequestCookies,
    original: &reqwest::Url,
    url: &reqwest::Url,
) -> IdeResult<reqwest::Request> {
    let mut builder = client.request(method.clone(), url.clone());
    for (k, v) in headers_to(&req.headers, cookies, url, same_origin(original, url)) {
        builder = builder.header(k, v);
    }
    if let Some(body) = body {
        builder = builder.body(body.to_bytes());
    }
    builder.build().map_err(|e| IdeError::invalid(format!("invalid request: {e}")))
}

/// Fails as [`execute`] would when `req` cannot be put on the wire at all.
pub(crate) fn check_sendable(req: &PreparedRequest) -> IdeResult<()> {
    let client = crate::client::shared_without_redirects()?;
    let method = reqwest::Method::from_bytes(req.method.as_bytes())
        .map_err(|_| IdeError::invalid(format!("invalid method {}", req.method)))?;
    let url = req.url.parse::<reqwest::Url>().map_err(|e| IdeError::invalid(format!("invalid request: {e}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(IdeError::invalid(format!("invalid request: unsupported URL scheme {}", url.scheme())));
    }
    request_to(&client, &method, req, None, &RequestCookies::default(), &url, &url).map(drop)
}

/// What `step` of the exchange returns; fails when it takes longer than `timeout`, cancelled when
/// `cancel` fires.
async fn receive<T>(
    step: impl Future<Output = reqwest::Result<T>>,
    timeout: Duration,
    tags: &RequestTags,
    cancel: &CancellationToken,
) -> IdeResult<T> {
    let failed = |message| IdeError::new(ide_core::error::ErrorKind::Io, message);
    tokio::select! {
        r = step => r.map_err(|e| failed(describe(&e))),
        () = sleep_timeout(timeout) => Err(failed(no_data_message(timeout, tags))),
        () = cancel.cancelled() => Err(IdeError::cancelled()),
    }
}

async fn sleep_timeout(timeout: Duration) {
    if timeout == Duration::MAX {
        std::future::pending::<()>().await;
    } else {
        tokio::time::sleep(timeout).await;
    }
}

/// Computes the next chunk read deadline, ignoring `Duration::MAX` (no timeout).
fn next_deadline(timeout: Option<Duration>) -> Option<tokio::time::Instant> {
    timeout.filter(|&d| d != Duration::MAX).and_then(|d| tokio::time::Instant::now().checked_add(d))
}

async fn sleep_until_opt(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

enum StreamBodyKind {
    Text(charset::StreamDecoder),
    Binary,
    Pending,
}

/// Sends `req`, following redirects the way IntelliJ's HTTP Client does:
/// 301, 302, 303, 307 and 308 up to [`MAX_REDIRECTS`] times, `303` continuing
/// as `GET` without the body, the other statuses keeping the method and body —
/// so a `POST` redirected to `https` on the same host is re-sent as a `POST`.
/// Sensitive headers (Authorization, cookies, proxy credentials) are not
/// re-sent across hosts. The followed hops are reported in the response.
/// Every hop sends the `cookies` that match it and adds the ones it receives.
/// The server's certificate goes unchecked without `verify_certificate`.
/// `tags` turn the redirects off and limit the waiting. Cancelled when `cancel` fires.
pub async fn execute(
    req: &PreparedRequest,
    cookies: &mut RequestCookies,
    verify_certificate: bool,
    tags: &RequestTags,
    cancel: &CancellationToken,
) -> IdeResult<HttpResponse> {
    let outcome =
        execute_with_sink(req, cookies, verify_certificate, tags, cancel, ResponseSink::default(), None).await?;
    Ok(outcome.response)
}

/// Like [`execute`], also writing the body where `sink` says. With `stream` (the request as sent
/// and the receiver) it emits [`HttpStreamEvent::Head`] once response headers arrive and
/// [`HttpStreamEvent::Chunk`] as body bytes arrive, and cancelling or a mid-body error after the
/// headers preserves the partial response received so far instead of discarding it. Without a
/// `>>` / `>>!` redirect, the body is not read past [`MAX_RAW_HISTORY_BODY`].
pub(crate) async fn execute_with_sink(
    req: &PreparedRequest,
    cookies: &mut RequestCookies,
    verify_certificate: bool,
    tags: &RequestTags,
    cancel: &CancellationToken,
    sink: ResponseSink<'_>,
    stream: Option<(&PreparedRequest, &(dyn Fn(HttpStreamEvent) + Send + Sync))>,
) -> IdeResult<StreamedResponse> {
    let on_event = stream.map(|(_, emit)| emit);
    let client = if let Some(timeout) = tags.connection_timeout {
        crate::client::with_connect_timeout(timeout, verify_certificate)?
    } else if verify_certificate {
        crate::client::shared_without_redirects()?
    } else {
        crate::client::shared_unverified()?
    };
    let method = reqwest::Method::from_bytes(req.method.as_bytes())
        .map_err(|_| IdeError::invalid(format!("invalid method {}", req.method)))?;
    let original = req.url.parse::<reqwest::Url>().map_err(|e| IdeError::invalid(format!("invalid request: {e}")))?;
    let mut url = original.clone();
    let mut method = method;
    let mut body = req.body.as_ref();
    let mut redirects = Vec::new();
    let started = Instant::now();
    let mut response;
    loop {
        let request = request_to(&client, &method, req, body, cookies, &original, &url)?;
        let uploaded = request.body().and_then(|body| body.as_bytes()).map_or(0, <[u8]>::len);
        response = receive(client.execute(request), header_read_idle(tags, uploaded), tags, cancel).await?;
        cookies.receive(&url, response.headers());
        let status = response.status();
        if tags.no_redirect || redirects.len() >= MAX_REDIRECTS || !REDIRECT_STATUSES.contains(&status.as_u16()) {
            break;
        }
        let next = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|location| url.join(location).ok())
            .filter(|next| matches!(next.scheme(), "http" | "https"));
        let Some(next) = next else { break };
        redirects.push(RedirectHop {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_owned(),
            location: next.to_string(),
        });
        let downgrade = url.scheme() == "https" && next.scheme() == "http";
        let cross_origin_post = !same_origin(&original, &next)
            && method == reqwest::Method::POST
            && matches!(status, reqwest::StatusCode::MOVED_PERMANENTLY | reqwest::StatusCode::FOUND);
        if status == reqwest::StatusCode::SEE_OTHER || downgrade || cross_origin_post {
            method = reqwest::Method::GET;
            body = None;
        }
        url = next;
    }
    let ttfb = started.elapsed();
    let status = response.status();
    let status_text = status.canonical_reason().unwrap_or("").to_owned();
    let version = format!("{:?}", response.version());
    let headers: Vec<(String, String)> = response
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();
    let content_type =
        response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_owned);
    // `None` when the length is unknown or the body is decoded (gzip and the like), so the
    // header's compressed length is not used as the decompressed size.
    let declared_size = response.content_length();
    let ct_class = classify_content_type(content_type.as_deref());
    let known_binary = ct_class == Some(false);
    let attachment = has_attachment_disposition(&headers);

    let mut redirect_writer = match sink.redirect {
        Some(target) => Some(RedirectWriter::open(target).await?),
        None => None,
    };
    let mut raw_writer = if redirect_writer.is_none()
        && (known_binary || attachment)
        && let Some((dir, id)) = sink.history_raw
    {
        match RawHistoryWriter::open(dir.to_path_buf(), id.to_owned()).await {
            Ok(w) => Some(w),
            Err(e) => {
                tracing::warn!("http raw history: {}", e.message);
                None
            }
        }
    } else {
        None
    };
    let mut raw_disabled = false;

    let streaming = on_event.is_some();
    if let Some((sent_request, emit)) = stream {
        emit(HttpStreamEvent::Head {
            request: Box::new(sent_request.clone()),
            status: status.as_u16(),
            status_text: status_text.clone(),
            version: version.clone(),
            headers: headers.clone(),
            content_type: content_type.clone(),
            redirects: redirects.clone(),
            ttfb_ms: ttfb.as_secs_f64() * 1000.0,
            binary: ct_class == Some(false),
        });
    }

    let mut body_kind = match ct_class {
        Some(true) => StreamBodyKind::Text(charset::StreamDecoder::new(content_type.as_deref())),
        Some(false) => StreamBodyKind::Binary,
        None => StreamBodyKind::Pending,
    };
    let mut bytes = Vec::new();
    let mut size = 0usize;
    let mut pending_text = String::new();
    let mut pending_dirty = false;
    let mut last_emit: Option<Instant> = None;
    let mut stopped = false;
    let mut capped = false;
    let mut stream_error: Option<String> = None;
    let body_idle = body_read_idle(tags, status, response.headers(), content_type.as_deref());
    let mut chunk_deadline = next_deadline(body_idle);

    // Known binary bodies are never kept for the viewer, so nothing of them is cut.
    let kept = |size: usize, len: usize| if known_binary { size } else { len };

    let emit_chunk = |emit: &(dyn Fn(HttpStreamEvent) + Send + Sync),
                      pending_text: &mut String,
                      pending_dirty: &mut bool,
                      last_emit: &mut Option<Instant>,
                      size: usize,
                      kept: usize| {
        let text = (!pending_text.is_empty()).then(|| std::mem::take(pending_text));
        *pending_dirty = false;
        *last_emit = Some(Instant::now());
        emit(HttpStreamEvent::Chunk {
            text,
            size: size as f64,
            truncated: size > kept,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    };

    loop {
        let flush_at = if streaming && pending_dirty {
            Some(tokio::time::Instant::from_std(last_emit.unwrap_or(started) + STREAM_FLUSH_INTERVAL))
        } else {
            None
        };
        let chunk_res = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                // Headers have arrived: keep what was received, streaming or not.
                stopped = true;
                break;
            }
            r = response.chunk() => r,
            () = sleep_until_opt(flush_at), if flush_at.is_some() => {
                if let Some(emit) = on_event {
                    emit_chunk(emit, &mut pending_text, &mut pending_dirty, &mut last_emit, size, kept(size, bytes.len()));
                }
                continue;
            }
            () = sleep_until_opt(chunk_deadline), if chunk_deadline.is_some() => {
                let message = no_data_message(body_idle.unwrap(), tags);
                if !streaming {
                    return Err(IdeError::new(ide_core::error::ErrorKind::Io, message));
                }
                stream_error = Some(message);
                break;
            }
        };
        let chunk = match chunk_res {
            Err(e) => {
                let message = describe(&e);
                if !streaming {
                    return Err(IdeError::new(ide_core::error::ErrorKind::Io, message));
                }
                stream_error = Some(message);
                break;
            }
            Ok(None) => break,
            Ok(Some(chunk)) => chunk,
        };
        chunk_deadline = next_deadline(body_idle);
        if chunk.is_empty() {
            continue;
        }
        size += chunk.len();
        if let Some(writer) = redirect_writer.as_mut() {
            writer.write_chunk(&chunk).await?;
        } else if !raw_disabled && sink.history_raw.is_some() {
            if size > MAX_RAW_HISTORY_BODY {
                raw_writer = None;
                raw_disabled = true;
            } else {
                if let Some(writer) = raw_writer.as_mut() {
                    if let Err(e) = writer.write_chunk(&chunk).await {
                        tracing::warn!("http raw history: {}", e.message);
                        raw_writer = None;
                        raw_disabled = true;
                    }
                } else {
                    let crossed_cap = size > MAX_BODY;
                    let sniffed_binary = ct_class.is_none() && bytes.is_empty() && !chunk.is_empty() && {
                        let encoding =
                            content_type.as_deref().and_then(charset::from_content_type).unwrap_or(encoding_rs::UTF_8);
                        !charset::starts_as_text(encoding, &chunk[..chunk.len().min(4096)])
                    };
                    if (crossed_cap || sniffed_binary)
                        && let Some((dir, id)) = sink.history_raw
                    {
                        match RawHistoryWriter::open(dir.to_path_buf(), id.to_owned()).await {
                            Ok(mut writer) => {
                                let write_res = async {
                                    if !bytes.is_empty() {
                                        writer.write_chunk(&bytes).await?;
                                    }
                                    writer.write_chunk(&chunk).await
                                }
                                .await;
                                match write_res {
                                    Ok(()) => raw_writer = Some(writer),
                                    Err(e) => {
                                        tracing::warn!("http raw history: {}", e.message);
                                        raw_disabled = true;
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::warn!("http raw history: {}", e.message);
                                raw_disabled = true;
                            }
                        }
                    }
                }
            }
        }
        let take = if !known_binary && bytes.len() < MAX_BODY {
            let take = chunk.len().min(MAX_BODY - bytes.len());
            bytes.extend_from_slice(&chunk[..take]);
            take
        } else {
            0
        };
        if let Some(emit) = on_event {
            if take > 0 {
                let slice = &chunk[..take];
                if matches!(body_kind, StreamBodyKind::Pending) {
                    let encoding =
                        content_type.as_deref().and_then(charset::from_content_type).unwrap_or(encoding_rs::UTF_8);
                    body_kind = if charset::starts_as_text(encoding, &slice[..slice.len().min(4096)]) {
                        StreamBodyKind::Text(charset::StreamDecoder::new(content_type.as_deref()))
                    } else {
                        StreamBodyKind::Binary
                    };
                }
                if let StreamBodyKind::Text(decoder) = &mut body_kind {
                    pending_text.push_str(&decoder.push(slice));
                }
            }
            pending_dirty = true;
            let due = last_emit.is_none_or(|at| at.elapsed() >= STREAM_FLUSH_INTERVAL)
                || pending_text.len() >= STREAM_FLUSH_BYTES;
            if due {
                emit_chunk(emit, &mut pending_text, &mut pending_dirty, &mut last_emit, size, kept(size, bytes.len()));
            }
        }
        // Past the history cap nothing is kept unless `>>` / `>>!` is writing the file.
        if redirect_writer.is_none() && size > MAX_RAW_HISTORY_BODY {
            capped = true;
            break;
        }
    }

    if let Some(emit) = on_event {
        if let StreamBodyKind::Text(decoder) = &mut body_kind {
            let tail = decoder.finish();
            if !tail.is_empty() {
                pending_text.push_str(&tail);
                pending_dirty = true;
            }
        }
        if pending_dirty {
            emit_chunk(emit, &mut pending_text, &mut pending_dirty, &mut last_emit, size, kept(size, bytes.len()));
        }
    }

    // Only a response received in full is kept on disk; the writers delete their files when dropped.
    let complete = !stopped && stream_error.is_none();
    if !complete {
        redirect_writer = None;
        raw_writer = None;
        raw_disabled = true;
    }
    let saved_to = match redirect_writer {
        Some(writer) => Some(IpcPath::from(writer.finish().await?)),
        None => None,
    };
    let is_textual = !known_binary && looks_textual(content_type.as_deref(), &bytes);
    // Catch an unknown-Content-Type binary body whose non-text bytes appeared after the first chunk.
    if saved_to.is_none()
        && raw_writer.is_none()
        && !raw_disabled
        && !is_textual
        && size <= MAX_RAW_HISTORY_BODY
        && let Some((dir, id)) = sink.history_raw
    {
        match RawHistoryWriter::open(dir.to_path_buf(), id.to_owned()).await {
            Ok(mut writer) => {
                if writer.write_chunk(&bytes).await.is_ok() {
                    raw_writer = Some(writer);
                }
            }
            Err(e) => tracing::warn!("http raw history: {}", e.message),
        }
    }
    let raw_body_saved = match raw_writer {
        Some(writer) => match writer.finish().await {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("http raw history: {}", e.message);
                false
            }
        },
        None => false,
    };

    let total = started.elapsed();
    let body = is_textual.then(|| charset::decode(content_type.as_deref(), &bytes));
    let (reported_size, size_at_least) = if capped {
        match declared_size {
            Some(len) => (len as f64, false),
            None => (size as f64, true),
        }
    } else {
        (size as f64, false)
    };
    Ok(StreamedResponse {
        response: HttpResponse {
            status: status.as_u16(),
            status_text,
            version,
            headers,
            content_type,
            redirects,
            body,
            size: reported_size,
            size_at_least,
            truncated: is_textual && size > bytes.len(),
            saved_to,
            raw_body_saved,
            stopped,
            ttfb_ms: ttfb.as_secs_f64() * 1000.0,
            total_ms: total.as_secs_f64() * 1000.0,
            grpc: None,
        },
        error: stream_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(text: &str) -> crate::parse::HttpFile {
        crate::parse::parse(text).unwrap()
    }
    use std::collections::HashMap;

    #[test]
    fn preflight_validates_headers_with_an_upload() {
        let mut req = PreparedRequest {
            name: None,
            method: "POST".into(),
            url: "https://example.com".into(),
            headers: vec![],
            body: Some("upload".to_owned().into()),
        };
        check_sendable(&req).unwrap();
        req.headers.push(("Bad Header".into(), "x".into()));
        assert!(check_sendable(&req).is_err());
    }

    #[test]
    fn prepares_with_env_and_includes() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("body.json"), "{\"id\": \"{{id}}\"}\n").unwrap();
        let f = parse("@id = 7\nPOST {{host}}/items\nAuthorization: Bearer {{token}}\n\n< ./body.json\n");
        let envs = Environments::from_json(r#"{"dev":{"host":"https://api.test","token":"abc"}}"#, "").unwrap();
        let p = prepare(f.request(0), &f.variables, &envs, Some("dev"), &HashMap::new(), Some(tmp.path())).unwrap();
        assert_eq!(p.url, "https://api.test/items");
        assert_eq!(p.headers, vec![("Authorization".into(), "Bearer abc".into())]);
        // Included files are inserted verbatim (no substitution inside them).
        assert_eq!(p.body, Some("{\"id\": \"{{id}}\"}\n".into()));
    }

    #[test]
    fn selected_environment_overrides_file_variables() {
        let f = parse("@host = localhost:8080\n@path = {{host}}/v1\nGET http://{{path}}/x?env={{name}}\n");
        let envs =
            Environments::from_json(r#"{"$shared":{"host":"shared","name":"none"},"dev":{"host":"dev.test"}}"#, "")
                .unwrap();
        let url = |env| prepare(f.request(0), &f.variables, &envs, env, &HashMap::new(), None).unwrap().url;
        assert_eq!(url(Some("dev")), "http://dev.test/v1/x?env=none");
        // No environment: the file's value wins over `$shared`.
        assert_eq!(url(None), "http://localhost:8080/v1/x?env=none");
    }

    #[test]
    fn basic_authorization_is_encoded() {
        let envs =
            Environments::from_json(r#"{"dev":{"user":"bob","password":"se cret","encoded":"Ym9iOng="}}"#, "").unwrap();
        for (header, sent) in [
            ("Authorization: Basic bob secret", "Basic Ym9iOnNlY3JldA=="),
            ("authorization: basic  bob   secret", "Basic Ym9iOnNlY3JldA=="),
            ("Authorization: Basic {{user}} {{ password }}", "Basic Ym9iOnNlIGNyZXQ="),
            ("Authorization: Basic {{encoded}}", "Basic Ym9iOng="),
            ("Authorization: Basic Ym9iOng=", "Basic Ym9iOng="),
            ("Authorization: Bearer a b", "Bearer a b"),
            ("X-Other: Basic bob secret", "Basic bob secret"),
        ] {
            let f = parse(&format!("GET https://api.test/\n{header}\n"));
            let p = prepare(f.request(0), &f.variables, &envs, Some("dev"), &HashMap::new(), None).unwrap();
            assert_eq!(p.headers[0].1, sent, "{header}");
        }
        let f = parse("GET https://api.test/\nAuthorization: Basic {{user}} {{nope}}\n");
        let err = prepare(f.request(0), &f.variables, &envs, Some("dev"), &HashMap::new(), None).unwrap_err();
        assert!(err.message.contains("nope"), "{}", err.message);
    }

    #[test]
    fn reports_unresolved_variables() {
        let f = parse("GET https://{{host}}/x\n");
        let err =
            prepare(f.request(0), &f.variables, &Environments::default(), None, &HashMap::new(), None).unwrap_err();
        assert!(err.message.contains("host"), "{}", err.message);
    }

    #[test]
    fn multipart_bodies_join_lines_with_crlf() {
        let f = parse(
            "POST https://api.test/upload\nContent-Type: multipart/form-data; boundary=xyz\n\n--xyz\nfield\n--xyz--\n",
        );
        let p = prepare(f.request(0), &f.variables, &Environments::default(), None, &HashMap::new(), None).unwrap();
        assert_eq!(p.body, Some("--xyz\r\nfield\r\n--xyz--".into()));
    }

    #[test]
    fn non_multipart_bodies_join_lines_with_lf() {
        let f = parse("POST https://api.test/x\nContent-Type: application/json\n\n{\n\"a\": 1\n}\n");
        let p = prepare(f.request(0), &f.variables, &Environments::default(), None, &HashMap::new(), None).unwrap();
        assert_eq!(p.body, Some("{\n\"a\": 1\n}".into()));
    }

    #[test]
    fn form_bodies_drop_the_whitespace_around_separators() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("rest.txt"), "c = 3\n").unwrap();
        let envs = Environments::from_json(r#"{"dev":{"name":" Ada  Lovelace "}}"#, "").unwrap();
        for (body, sent) in [
            ("a = 1 &\nb = 2", "a=1&b=2"),
            ("  a=1\n  & b=2\n  &\tc=3", "a=1&b=2&c=3"),
            ("a = 1 & b = 2", "a=1&b=2"),
            // Inside a name or a value, spaces, line breaks and a further `=` are sent.
            ("q = a b & expr = x = y\nz", "q=a b&expr=x = y\nz"),
            // So are the values of variables and the content of included files.
            ("name = {{name}} &\nflag", "name= Ada  Lovelace &flag"),
            ("a = 1 & b = 2 &\n< ./rest.txt", "a=1&b=2&c = 3\n"),
        ] {
            let f = parse(&format!(
                "POST https://api.test/x\nContent-Type: Application/X-WWW-Form-Urlencoded; charset=UTF-8\n\n{body}\n"
            ));
            let p = prepare(f.request(0), &f.variables, &envs, Some("dev"), &HashMap::new(), Some(tmp.path())).unwrap();
            assert_eq!(p.body, Some(sent.into()), "{body:?}");
        }
    }

    #[test]
    fn relative_urls_use_the_host_header() {
        let f = parse("GET /status\nHost: localhost:9000\n");
        let p = prepare(f.request(0), &f.variables, &Environments::default(), None, &HashMap::new(), None).unwrap();
        assert_eq!(p.url, "http://localhost:9000/status");
    }

    #[test]
    fn urls_without_a_scheme_default_to_http() {
        let url = |text: &str| {
            let f = parse(text);
            prepare(f.request(0), &f.variables, &Environments::default(), None, &HashMap::new(), None).unwrap().url
        };
        assert_eq!(url("GET localhost:8080/health\n"), "http://localhost:8080/health");
        assert_eq!(
            url("GET localhost:8080/login?next=http://localhost:3000/\n"),
            "http://localhost:8080/login?next=http://localhost:3000/"
        );
        assert_eq!(url("GET https://api.test/cb?u=http://x\n"), "https://api.test/cb?u=http://x");
    }

    /// A loopback server answering each accepted connection with the next of
    /// `responses`, returning every request as its head and body.
    async fn scripted(responses: Vec<String>) -> (u16, tokio::task::JoinHandle<Vec<(String, String)>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            let mut seen = Vec::new();
            for response in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let (head, body) = loop {
                    let mut buffer = [0u8; 4096];
                    let read = socket.read(&mut buffer).await.unwrap();
                    assert!(read > 0, "request ended before its body");
                    request.extend_from_slice(&buffer[..read]);
                    let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                    let head = String::from_utf8_lossy(&request[..end]).into_owned();
                    let length: usize = head
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if request.len() >= end + 4 + length {
                        break (head, String::from_utf8_lossy(&request[end + 4..end + 4 + length]).into_owned());
                    }
                };
                seen.push((head, body));
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            seen
        });
        (port, handle)
    }

    fn response(status_line: &str, headers: &str, body: &str) -> String {
        format!("HTTP/1.1 {status_line}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    }

    #[tokio::test]
    async fn sends_exact_environment_numbers_to_a_local_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let (headers, body) = loop {
                let mut buffer = [0u8; 4096];
                let read = socket.read(&mut buffer).await.unwrap();
                assert!(read > 0, "request ended before its body");
                request.extend_from_slice(&buffer[..read]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                let headers = String::from_utf8_lossy(&request[..end]);
                let length: usize = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
                    })
                    .unwrap();
                if request.len() >= end + 4 + length {
                    break (
                        String::from_utf8(request[..end].to_vec()).unwrap(),
                        String::from_utf8(request[end + 4..end + 4 + length].to_vec()).unwrap(),
                    );
                }
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            (headers, body)
        });
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(crate::env::PUBLIC_FILE),
            r#"{"dev":{"id":123456789012345678901234567890,"amount":1.0000000000000000002,"tiny":1e-400}}"#,
        )
        .unwrap();
        let file = tmp.path().join("precision.http");
        let text = format!(
            "POST http://{addr}/echo?id={{{{id}}}}\nContent-Type: application/json\nX-Exact-Amount: {{{{amount}}}}\n\n{{\"id\":{{{{id}}}},\"amount\":{{{{amount}}}},\"tiny\":{{{{tiny}}}}}}\n"
        );
        let input = crate::RunInput::new(&text, 0, Some(&file), Some(tmp.path()), Some("dev"));
        let exchange = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            crate::run(input, &HashMap::new(), &CancellationToken::new()),
        )
        .await
        .unwrap()
        .unwrap()
        .0;
        let expected = r#"{"id":123456789012345678901234567890,"amount":1.0000000000000000002,"tiny":1e-400}"#;
        let (headers, body) = server.await.unwrap();
        assert_eq!(headers.lines().next().unwrap(), "POST /echo?id=123456789012345678901234567890 HTTP/1.1");
        assert!(headers.lines().any(|line| line.eq_ignore_ascii_case("x-exact-amount: 1.0000000000000000002")));
        assert_eq!(body, expected);
        assert_eq!(exchange.request.body, Some(expected.into()));
        assert_eq!(exchange.response.unwrap().body.as_deref(), Some(expected));
    }

    #[tokio::test]
    async fn executes_against_a_local_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = s.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(req.starts_with("POST /echo HTTP/1.1"), "{req}");
            let body = "{\"ok\":true}";
            let resp = format!(
                "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-A: b\r\n\r\n{body}",
                body.len()
            );
            s.write_all(resp.as_bytes()).await.unwrap();
        });
        let req = PreparedRequest {
            name: None,
            method: "POST".into(),
            url: format!("http://{addr}/echo"),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Some("{}".into()),
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(r.status, 201);
        assert_eq!(r.status_text, "Created");
        assert_eq!(r.body.as_deref(), Some("{\"ok\":true}"));
        assert!(r.headers.iter().any(|(k, v)| k == "x-a" && v == "b"));
        assert!(r.redirects.is_empty());
        assert!(r.total_ms >= r.ttfb_ms);
    }

    #[tokio::test]
    async fn cancels() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Accepts but never answers.
        tokio::spawn(async move {
            let _conn = listener.accept().await;
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        });
        let req = PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://{addr}/"),
            headers: vec![],
            body: None,
        };
        let cancel = CancellationToken::new();
        let c = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            c.cancel();
        });
        let err =
            execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &cancel).await.unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[tokio::test]
    async fn post_keeps_method_and_body_on_301_302_307_308() {
        for status_line in ["301 Moved Permanently", "302 Found", "307 Temporary Redirect", "308 Permanent Redirect"] {
            let status: u16 = status_line[..3].parse().unwrap();
            let (port, server) =
                scripted(vec![response(status_line, "Location: /landing\r\n", ""), response("200 OK", "", "ok")]).await;
            let req = PreparedRequest {
                name: None,
                method: "POST".into(),
                url: format!("http://127.0.0.1:{port}/submit"),
                headers: vec![("Content-Type".into(), "application/json".into())],
                body: Some("{\"a\":1}".into()),
            };
            let r =
                execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
                    .await
                    .unwrap();
            let seen = server.await.unwrap();
            let (head, body) = &seen[1];
            assert_eq!(head.lines().next().unwrap(), "POST /landing HTTP/1.1", "{status_line}");
            assert!(head.to_ascii_lowercase().contains("content-type: application/json"), "{head}");
            assert_eq!(body, "{\"a\":1}", "{status_line}");
            assert_eq!(r.status, 200, "{status_line}");
            assert_eq!(r.body.as_deref(), Some("ok"), "{status_line}");
            assert_eq!(
                r.redirects,
                vec![RedirectHop {
                    status,
                    status_text: status_line[4..].to_owned(),
                    location: format!("http://127.0.0.1:{port}/landing"),
                }],
                "{status_line}"
            );
        }
    }

    #[tokio::test]
    async fn see_other_303_resends_as_get_without_the_body() {
        let (port, server) =
            scripted(vec![response("303 See Other", "Location: /after\r\n", ""), response("200 OK", "", "done")]).await;
        let req = PreparedRequest {
            name: None,
            method: "POST".into(),
            url: format!("http://127.0.0.1:{port}/submit"),
            headers: vec![],
            body: Some("{\"a\":1}".into()),
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen = server.await.unwrap();
        assert_eq!(seen[1].0.lines().next().unwrap(), "GET /after HTTP/1.1");
        assert_eq!(seen[1].1, "");
        assert_eq!(r.status, 200);
        assert_eq!(r.body.as_deref(), Some("done"));
        assert_eq!(r.redirects[0].status, 303);
    }

    #[tokio::test]
    async fn same_host_redirect_keeps_authorization() {
        let (port, server) = scripted(vec![
            response("301 Moved Permanently", "Location: /landing\r\n", ""),
            response("200 OK", "", "ok"),
        ])
        .await;
        let req = PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://127.0.0.1:{port}/start"),
            headers: vec![("Authorization".into(), "Bearer secret".into())],
            body: None,
        };
        execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen = server.await.unwrap();
        assert!(seen[1].0.to_ascii_lowercase().contains("authorization: bearer secret"), "{}", seen[1].0);
    }

    #[tokio::test]
    async fn cross_host_301_redirect_drops_authorization_and_converts_post_to_get() {
        let (port_b, server_b) = scripted(vec![response("200 OK", "", "moved")]).await;
        let (port_a, server_a) = scripted(vec![response(
            "301 Moved Permanently",
            &format!("Location: http://127.0.0.1:{port_b}/x\r\n"),
            "",
        )])
        .await;
        let req = PreparedRequest {
            name: None,
            method: "POST".into(),
            url: format!("http://localhost:{port_a}/start"),
            headers: vec![("Authorization".into(), "Bearer secret".into())],
            body: Some("{\"a\":1}".into()),
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen_a = server_a.await.unwrap();
        let seen_b = server_b.await.unwrap();
        assert!(seen_a[0].0.to_ascii_lowercase().contains("authorization: bearer secret"), "{}", seen_a[0].0);
        assert_eq!(seen_b[0].0.lines().next().unwrap(), "GET /x HTTP/1.1");
        assert!(!seen_b[0].0.to_ascii_lowercase().contains("authorization"), "{}", seen_b[0].0);
        assert_eq!(seen_b[0].1, "");
        assert_eq!(r.status, 200);
        assert_eq!(r.body.as_deref(), Some("moved"));
        assert_eq!(r.redirects.len(), 1);
    }

    #[tokio::test]
    async fn cross_port_redirect_on_same_host_drops_authorization() {
        let (port_b, server_b) = scripted(vec![response("200 OK", "", "ok")]).await;
        let (port_a, server_a) =
            scripted(vec![response("302 Found", &format!("Location: http://127.0.0.1:{port_b}/target\r\n"), "")]).await;
        let req = PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://127.0.0.1:{port_a}/start"),
            headers: vec![("Authorization".into(), "Bearer secret".into())],
            body: None,
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen_a = server_a.await.unwrap();
        let seen_b = server_b.await.unwrap();
        assert!(seen_a[0].0.to_ascii_lowercase().contains("authorization: bearer secret"), "{}", seen_a[0].0);
        assert!(!seen_b[0].0.to_ascii_lowercase().contains("authorization"), "{}", seen_b[0].0);
        assert_eq!(r.status, 200);
    }

    #[test]
    fn same_origin_requires_matching_scheme_host_and_port() {
        let https = reqwest::Url::parse("https://api.example.com/a").unwrap();
        assert!(same_origin(&https, &reqwest::Url::parse("https://api.example.com:443/b").unwrap()));
        assert!(!same_origin(&https, &reqwest::Url::parse("http://api.example.com/b").unwrap()));
        assert!(!same_origin(&https, &reqwest::Url::parse("https://api.example.com:8443/b").unwrap()));
        assert!(!same_origin(&https, &reqwest::Url::parse("https://other.example.com/b").unwrap()));
    }

    #[tokio::test]
    async fn redirects_beyond_the_limit_return_the_last_redirect_response() {
        let responses = vec![response("301 Moved Permanently", "Location: /loop\r\n", ""); MAX_REDIRECTS + 1];
        let (port, server) = scripted(responses).await;
        let req = PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://127.0.0.1:{port}/start"),
            headers: vec![],
            body: None,
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen = server.await.unwrap();
        assert_eq!(r.status, 301);
        assert_eq!(r.status_text, "Moved Permanently");
        assert_eq!(r.redirects.len(), MAX_REDIRECTS);
        assert_eq!(seen.len(), MAX_REDIRECTS + 1);
    }

    #[tokio::test]
    async fn redirect_chain_is_recorded_across_hops() {
        let (port, server) = scripted(vec![
            response("302 Found", "Location: /b\r\n", ""),
            response("302 Found", "Location: /c\r\n", ""),
            response("200 OK", "", "end"),
        ])
        .await;
        let req = PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://127.0.0.1:{port}/a"),
            headers: vec![],
            body: None,
        };
        let r = execute(&req, &mut RequestCookies::default(), true, &RequestTags::default(), &CancellationToken::new())
            .await
            .unwrap();
        let seen = server.await.unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.body.as_deref(), Some("end"));
        assert_eq!(r.redirects.len(), 2);
        assert_eq!(r.redirects[0].status, 302);
        assert_eq!(r.redirects[0].location, format!("http://127.0.0.1:{port}/b"));
        assert_eq!(r.redirects[1].status, 302);
        assert_eq!(r.redirects[1].location, format!("http://127.0.0.1:{port}/c"));
        assert_eq!(seen[2].0.lines().next().unwrap(), "GET /c HTTP/1.1");
    }

    #[tokio::test]
    async fn sends_query_parameters_written_on_separate_lines() {
        let (port, server) = scripted(vec![response("200 OK", "", "ok")]).await;
        let text = format!(
            "GET http://127.0.0.1:{port}/api/get/html?\n    firstname=John&\n    lastname=Doe&\n    town=Freetown\nAccept: */*\n"
        );
        let input = crate::RunInput::new(&text, 0, None, None, None);
        let exchange = crate::run(input, &HashMap::new(), &CancellationToken::new()).await.unwrap().0;
        let (head, _) = &server.await.unwrap()[0];
        assert_eq!(
            head.lines().next().unwrap(),
            "GET /api/get/html?firstname=John&lastname=Doe&town=Freetown HTTP/1.1"
        );
        assert!(head.to_ascii_lowercase().contains("\r\naccept: */*"), "{head}");
        assert_eq!(exchange.response.unwrap().status, 200);
    }

    struct IdleOverride {
        _lock: parking_lot::MutexGuard<'static, ()>,
    }

    impl IdleOverride {
        fn hold() -> Self {
            static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
            Self { _lock: LOCK.lock() }
        }

        fn millis(ms: u64) -> Self {
            let held = Self::hold();
            READ_IDLE_OVERRIDE_MS.store(ms, std::sync::atomic::Ordering::SeqCst);
            held
        }
    }

    impl Drop for IdleOverride {
        fn drop(&mut self) {
            READ_IDLE_OVERRIDE_MS.store(0, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn headers_of(pairs: &[(&str, &str)]) -> reqwest::header::HeaderMap {
        let mut headers = reqwest::header::HeaderMap::new();
        for (name, value) in pairs {
            headers.append(
                reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                reqwest::header::HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    #[test]
    fn default_idle_is_sixty_seconds_and_quiet_streams_are_recognised() {
        let _idle = IdleOverride::hold();
        assert_eq!(DEFAULT_READ_IDLE, Duration::from_secs(60));
        assert_eq!(header_read_idle(&RequestTags::default(), 1000), Duration::from_secs(60));
        assert_eq!(header_read_idle(&RequestTags::default(), 16 * 1024 * 1024), Duration::from_secs(60 + 1024));
        let limited = RequestTags { timeout: Some(Duration::from_secs(5)), ..RequestTags::default() };
        assert_eq!(header_read_idle(&limited, 16 * 1024 * 1024), Duration::from_secs(5));
        let sse = headers_of(&[("content-type", "text/event-stream; charset=utf-8")]);
        assert!(quiet_stream(reqwest::StatusCode::OK, &sse, Some("text/event-stream; charset=utf-8")));
        assert_eq!(
            body_read_idle(
                &RequestTags::default(),
                reqwest::StatusCode::OK,
                &sse,
                Some("text/event-stream; charset=utf-8")
            ),
            None
        );
        let tagged = RequestTags { timeout: Some(Duration::from_millis(200)), ..RequestTags::default() };
        assert_eq!(
            body_read_idle(&tagged, reqwest::StatusCode::OK, &sse, Some("text/event-stream")),
            Some(Duration::from_millis(200))
        );
        let grpc = headers_of(&[("content-type", "application/grpc")]);
        assert!(quiet_stream(reqwest::StatusCode::OK, &grpc, Some("application/grpc+proto")));
        let ws = headers_of(&[("upgrade", "websocket")]);
        assert!(quiet_stream(reqwest::StatusCode::SWITCHING_PROTOCOLS, &ws, None));
        let json = headers_of(&[("content-type", "application/json")]);
        assert!(!quiet_stream(reqwest::StatusCode::OK, &json, Some("application/json")));
        assert_eq!(
            body_read_idle(&RequestTags::default(), reqwest::StatusCode::OK, &json, Some("application/json")),
            Some(Duration::from_secs(60))
        );
    }

    /// Serves `head` (and optional first body bytes), then stays silent.
    async fn serve_then_stall(head: &'static str, first: &'static [u8]) -> std::net::SocketAddr {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(head.as_bytes()).await;
                if !first.is_empty() {
                    let _ = socket.write_all(first).await;
                }
                std::future::pending::<()>().await;
            }
        });
        addr
    }

    async fn serve_parts(parts: Vec<(Duration, Vec<u8>)>) -> std::net::SocketAddr {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                for (delay, part) in &parts {
                    tokio::time::sleep(*delay).await;
                    if socket.write_all(part).await.is_err() {
                        break;
                    }
                }
            }
        });
        addr
    }

    fn get(addr: std::net::SocketAddr) -> PreparedRequest {
        PreparedRequest {
            name: None,
            method: "GET".into(),
            url: format!("http://{addr}/"),
            headers: vec![],
            body: None,
        }
    }

    #[tokio::test]
    async fn default_idle_timeout_fails_a_silent_response() {
        let _idle = IdleOverride::millis(200);
        let addr = serve_then_stall("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n", b"ab").await;
        let started = Instant::now();
        let err = execute(
            &get(addr),
            &mut RequestCookies::default(),
            true,
            &RequestTags::default(),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(err.message, "no data from the server for 200ms");
    }

    #[tokio::test]
    async fn default_idle_timeout_fails_when_headers_never_arrive() {
        let _idle = IdleOverride::millis(200);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _conn = listener.accept().await;
            std::future::pending::<()>().await;
        });
        let err = execute(
            &get(addr),
            &mut RequestCookies::default(),
            true,
            &RequestTags::default(),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.message, "no data from the server for 200ms");
    }

    #[tokio::test]
    async fn default_idle_timeout_resets_when_data_keeps_arriving() {
        let _idle = IdleOverride::millis(250);
        let pause = Duration::from_millis(80);
        let addr = serve_parts(vec![
            (pause, b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n".to_vec()),
            (pause, b"ab".to_vec()),
            (pause, b"cd".to_vec()),
            (pause, b"ef".to_vec()),
        ])
        .await;
        let response = execute(
            &get(addr),
            &mut RequestCookies::default(),
            true,
            &RequestTags::default(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(response.body.as_deref(), Some("abcdef"));
    }

    #[tokio::test]
    async fn event_stream_ignores_the_default_idle_timeout() {
        let _idle = IdleOverride::millis(150);
        let addr = serve_parts(vec![
            (
                Duration::ZERO,
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec(),
            ),
            (Duration::from_millis(400), b"d\r\ndata: later\n\n\r\n0\r\n\r\n".to_vec()),
        ])
        .await;
        let response = execute(
            &get(addr),
            &mut RequestCookies::default(),
            true,
            &RequestTags::default(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(response.body.as_deref(), Some("data: later\n\n"));
    }

    #[tokio::test]
    async fn timeout_tag_still_limits_an_event_stream() {
        let addr = serve_then_stall(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"",
        )
        .await;
        let tags = RequestTags { timeout: Some(Duration::from_millis(200)), ..RequestTags::default() };
        let err = execute(&get(addr), &mut RequestCookies::default(), true, &tags, &CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(err.message, "no data from the server for 200ms (@timeout)");
    }

    #[tokio::test]
    async fn websocket_upgrade_ignores_the_default_idle_timeout() {
        let _idle = IdleOverride::millis(150);
        let addr = serve_parts(vec![
            (
                Duration::ZERO,
                b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n".to_vec(),
            ),
            (Duration::from_millis(400), b"later".to_vec()),
        ])
        .await;
        let result = execute(
            &get(addr),
            &mut RequestCookies::default(),
            true,
            &RequestTags::default(),
            &CancellationToken::new(),
        )
        .await;
        // reqwest may refuse a 101; the idle wait must still not be what ends it.
        if let Err(err) = result {
            assert!(!err.message.contains("no data from the server"), "{}", err.message);
        }
    }
}

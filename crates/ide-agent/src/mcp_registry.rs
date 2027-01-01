//! Open MCP Registry (`v0.1` / `v0`) client and package/remote install plan resolver.
//!
//! Queries any server implementing the MCP Registry HTTP API — defaulting to GitHub's
//! public MCP Registry (`https://api.mcp.github.com`), with built-in support for the
//! official MCP Registry (`https://registry.modelcontextprotocol.io`) and custom
//! enterprise registry URLs (`agents.mcpRegistryUrl`).

use ide_core::error::ErrorKind;
use ide_core::settings::McpTransport;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_tools::Http;
use serde::Serialize;
use serde_json::Value;
use specta::Type;
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;

use crate::model::McpKeyValue;

/// Default public MCP Registry (GitHub MCP Registry — open MCP Registry v0.1 API).
pub const DEFAULT_MCP_REGISTRY_URL: &str = "https://api.mcp.github.com";

/// Official Model Context Protocol Registry (open MCP Registry v0.1 API).
pub const OFFICIAL_MCP_REGISTRY_URL: &str = "https://registry.modelcontextprotocol.io";

/// Maximum JSON response size for a single registry page (16 MiB — GitHub entries may include READMEs).
const MAX_REGISTRY_PAGE_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_PAGE_LIMIT: u32 = 30;
const MAX_PAGE_LIMIT: u32 = 100;

/// Kind of user-supplied input required or optional when installing an MCP server from a registry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum McpRegistryInputKind {
    /// Environment variable passed to a stdio server (`env`).
    Env,
    /// HTTP header value or `{var}` placeholder inside an HTTP/SSE header.
    Header,
    /// `{var}` placeholder inside an HTTP/SSE endpoint URL.
    UrlVar,
    /// CLI argument value (named flag or positional argument) or `{var}` placeholder inside `args`.
    Arg,
}

/// One configurable input declared by an MCP registry package or remote endpoint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistryInputField {
    /// Stable key unique within its install option.
    pub key: String,
    /// Short display label (env var name, header name, or variable identifier).
    pub label: String,
    pub kind: McpRegistryInputKind,
    pub description: Option<String>,
    pub required: bool,
    pub secret: bool,
    pub default_value: Option<String>,
    pub placeholder: Option<String>,
    pub choices: Vec<String>,
    /// Target HTTP header name when `kind == Header`.
    pub header_name: Option<String>,
    /// Target CLI flag (e.g. `--dir`) when `kind == Arg` and the argument is appended dynamically.
    pub flag: Option<String>,
    /// Literal placeholder token (e.g. `{region}`) to substitute in `url`, `headers`, or `args`.
    pub template_token: Option<String>,
}

/// One concrete way to install and launch an MCP registry server (either a local package or a remote URL).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistryInstallOption {
    pub id: String,
    /// Human-readable option label (e.g. `npm (npx)`, `PyPI (uvx)`, `Docker`, `Streamable HTTP`).
    pub label: String,
    pub transport: McpTransport,
    /// Underlying registry type (`npm`, `pypi`, `oci`, `nuget`, `streamable-http`, `sse`).
    pub registry_type: String,
    pub package_identifier: Option<String>,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    /// Pre-populated or templated HTTP headers (e.g. `Authorization: Bearer {TOKEN}`).
    pub headers: Vec<McpKeyValue>,
    /// Declared env vars, header tokens, URL variables, and CLI arguments.
    pub inputs: Vec<McpRegistryInputField>,
    /// Whether the required local runtime binary (`npx`, `uvx`, `docker`, `dnx`…) is available on `PATH`.
    /// Always `true` for remote HTTP/SSE endpoints.
    pub runtime_available: bool,
}

/// One MCP server returned by an MCP registry search or listing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistryServer {
    /// Canonical registry server identifier (e.g. `microsoft/playwright-mcp`).
    pub name: String,
    /// Human-friendly display title.
    pub display_name: String,
    /// Sanitized local configuration key suggestion (e.g. `playwright-mcp`).
    pub suggested_name: String,
    pub description: String,
    pub version: String,
    pub publisher: Option<String>,
    pub icon_url: Option<String>,
    pub icon_dark_url: Option<String>,
    pub repository_url: Option<String>,
    pub website_url: Option<String>,
    pub license: Option<String>,
    pub stars: Option<u64>,
    pub install_options: Vec<McpRegistryInstallOption>,
}

/// Paginated response returned to Settings › Agents › MCP Connections › Browse.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistryPage {
    pub registry_url: String,
    pub servers: Vec<McpRegistryServer>,
    pub next_cursor: Option<String>,
    pub total: Option<u64>,
}

/// Abstraction over HTTP GET requests for deterministic unit tests.
pub trait McpRegistryFetcher: Send + Sync {
    fn get_json(&self, url: &str, max_bytes: u64, cancel: &CancellationToken) -> IdeResult<String>;
}

/// Live HTTP fetcher backed by [`ide_tools::Http`] (`curl` with IDE proxy settings, no GitHub auth).
pub struct HttpMcpRegistryFetcher {
    https_http: Http,
    loopback_http: Http,
}

impl HttpMcpRegistryFetcher {
    pub fn new(search_path: &OsStr) -> IdeResult<Self> {
        let https_http =
            Http::new(search_path)?.https_only().without_github_auth().accept("application/json").compressed();
        let loopback_http =
            Http::new(search_path)?.allow_insecure().without_github_auth().accept("application/json").compressed();
        Ok(Self { https_http, loopback_http })
    }
}

impl McpRegistryFetcher for HttpMcpRegistryFetcher {
    fn get_json(&self, url: &str, max_bytes: u64, cancel: &CancellationToken) -> IdeResult<String> {
        let client = if url.starts_with("https://") { &self.https_http } else { &self.loopback_http };
        client.get_text_limited(url, Some(max_bytes), cancel)
    }
}

/// Normalizes and validates an MCP Registry base URL.
///
/// Empty / `None` defaults to [`DEFAULT_MCP_REGISTRY_URL`]. Accepts `https://` URLs and
/// loopback `http://localhost` / `http://127.0.0.1` / `http://[::1]` URLs for local dev
/// registries, rejecting embedded credentials, queries, fragments, and whitespace.
pub fn normalize_registry_url(raw: Option<&str>) -> IdeResult<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_MCP_REGISTRY_URL);
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(IdeError::invalid("MCP registry URL must not contain whitespace"));
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        return Err(IdeError::invalid("MCP registry URL must not contain query parameters or fragments"));
    }

    let (scheme, rest) = if let Some(rest) = trimmed.strip_prefix("https://") {
        ("https://", rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        ("http://", rest)
    } else {
        return Err(IdeError::invalid("MCP registry URL must start with https:// (or http://localhost for local dev)"));
    };

    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return Err(IdeError::invalid("MCP registry URL has an invalid host"));
    }
    if scheme == "http://" && !is_loopback_authority(authority) {
        return Err(IdeError::invalid("Only https:// MCP registries are allowed (except http://localhost)"));
    }

    let mut normalized = format!("{scheme}{}", rest.trim_end_matches('/'));
    for suffix in ["/v0.1/servers", "/v0/servers", "/v0.1", "/v0"] {
        if let Some(stripped) = normalized.strip_suffix(suffix)
            && stripped.len() > scheme.len()
        {
            normalized = stripped.to_owned();
            break;
        }
    }
    Ok(normalized)
}

fn is_loopback_authority(authority: &str) -> bool {
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or_default()
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

fn percent_encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(hex_digit(byte >> 4));
            out.push(hex_digit(byte & 0x0f));
        }
    }
    out
}

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'A' + (nibble - 10)) as char,
    }
}

fn build_servers_url(base_url: &str, version: &str, query: Option<&str>, cursor: Option<&str>, limit: u32) -> String {
    let limit = limit.clamp(1, MAX_PAGE_LIMIT);
    let mut url = format!("{base_url}/{version}/servers?limit={limit}&version=latest");
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&search=");
        url.push_str(&percent_encode_query(q));
    }
    if let Some(c) = cursor.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&cursor=");
        url.push_str(&percent_encode_query(c));
    }
    url
}

/// Searches or lists MCP servers from `registry_url` (or [`DEFAULT_MCP_REGISTRY_URL`] when empty).
pub fn search_registry(
    fetcher: &dyn McpRegistryFetcher,
    registry_url: Option<&str>,
    query: Option<&str>,
    cursor: Option<&str>,
    limit: Option<u32>,
    search_path: &OsStr,
    cancel: &CancellationToken,
) -> IdeResult<McpRegistryPage> {
    let base_url = normalize_registry_url(registry_url)?;
    let page_limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT).clamp(1, MAX_PAGE_LIMIT);
    let primary_url = build_servers_url(&base_url, "v0.1", query, cursor, page_limit);

    let body = match fetcher.get_json(&primary_url, MAX_REGISTRY_PAGE_BYTES, cancel) {
        Ok(text) => text,
        Err(err) if !cancel.is_cancelled() && cursor.is_none() && err.message.contains("404") => {
            let fallback_url = build_servers_url(&base_url, "v0", query, cursor, page_limit);
            fetcher.get_json(&fallback_url, MAX_REGISTRY_PAGE_BYTES, cancel)?
        }
        Err(err) => return Err(err),
    };

    parse_registry_page(&base_url, &body, |cmd| ide_core::process::find_executable(cmd, search_path).is_some())
}

/// Parses an MCP Registry `v0.1` or `v0` JSON response into [`McpRegistryPage`].
pub(crate) fn parse_registry_page<F>(registry_url: &str, body: &str, has_runtime: F) -> IdeResult<McpRegistryPage>
where
    F: Fn(&str) -> bool,
{
    let root: Value = serde_json::from_str(body)
        .map_err(|e| IdeError::new(ErrorKind::InvalidInput, format!("Invalid MCP registry JSON: {e}")))?;

    let raw_servers = root
        .get("servers")
        .and_then(Value::as_array)
        .ok_or_else(|| IdeError::new(ErrorKind::InvalidInput, "MCP registry response is missing `servers` array"))?;

    let mut seen = HashSet::new();
    let mut servers = Vec::with_capacity(raw_servers.len());
    for entry in raw_servers {
        if let Some(parsed) = parse_server_entry(entry, &has_runtime)
            && seen.insert(parsed.name.clone())
        {
            servers.push(parsed);
        }
    }

    let metadata = root.get("metadata").and_then(Value::as_object);
    let next_cursor = metadata
        .and_then(|m| m.get("nextCursor").or_else(|| m.get("next_cursor")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let total = metadata.and_then(|m| m.get("total")).and_then(Value::as_u64);

    Ok(McpRegistryPage { registry_url: registry_url.to_owned(), servers, next_cursor, total })
}

fn parse_server_entry<F>(entry: &Value, has_runtime: &F) -> Option<McpRegistryServer>
where
    F: Fn(&str) -> bool,
{
    let server = entry.get("server").filter(|v| v.is_object()).unwrap_or(entry);
    let obj = server.as_object()?;
    let name = obj.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?.to_owned();

    let gh_meta = extract_github_meta(server).or_else(|| extract_github_meta(entry));
    let display_name = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            gh_meta.and_then(|m| m.get("displayName")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
        })
        .map(str::to_owned)
        .unwrap_or_else(|| fallback_display_name(&name));

    let description = obj.get("description").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();
    let version = obj.get("version").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();

    let repository_url =
        obj.get("repository").and_then(|r| r.get("url").or(Some(r))).and_then(Value::as_str).and_then(safe_http_url);
    let website_url =
        obj.get("websiteUrl").or_else(|| obj.get("website_url")).and_then(Value::as_str).and_then(safe_http_url);
    let license = gh_meta
        .and_then(|m| m.get("license"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let stars = gh_meta.and_then(|m| m.get("stargazerCount").or_else(|| m.get("stars"))).and_then(Value::as_u64);
    let publisher = gh_meta
        .and_then(|m| m.get("nameWithOwner"))
        .and_then(Value::as_str)
        .and_then(|s| s.split('/').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| publisher_from_name(&name));
    let (icon_url, icon_dark_url) = extract_icons(server, entry, gh_meta, repository_url.as_deref(), &name);

    let mut install_options = Vec::new();
    if let Some(packages) = obj.get("packages").and_then(Value::as_array) {
        for (idx, pkg) in packages.iter().enumerate() {
            if let Some(opt) = parse_package_option(idx, pkg, has_runtime) {
                install_options.push(opt);
            }
        }
    }
    if let Some(remotes) = obj.get("remotes").and_then(Value::as_array) {
        for (idx, remote) in remotes.iter().enumerate() {
            if let Some(opt) = parse_remote_option(idx, remote) {
                install_options.push(opt);
            }
        }
    }

    let suggested_name = derive_suggested_name(&name, &display_name);

    Some(McpRegistryServer {
        name,
        display_name,
        suggested_name,
        description,
        version,
        publisher,
        icon_url,
        icon_dark_url,
        repository_url,
        website_url,
        license,
        stars,
        install_options,
    })
}

fn extract_github_meta(node: &Value) -> Option<&serde_json::Map<String, Value>> {
    node.get("_meta")
        .and_then(|m| m.get("io.modelcontextprotocol.registry/publisher-provided"))
        .and_then(|p| p.get("github"))
        .and_then(Value::as_object)
}

fn extract_icons(
    server: &Value,
    entry: &Value,
    gh_meta: Option<&serde_json::Map<String, Value>>,
    repository_url: Option<&str>,
    canonical_name: &str,
) -> (Option<String>, Option<String>) {
    // 1. Standard MCP Registry v0.1 `icons` array (supports separate light/dark variants).
    if let Some(icons) = server.get("icons").and_then(Value::as_array) {
        let mut light: Option<String> = None;
        let mut dark: Option<String> = None;
        let mut unthemed: Option<String> = None;
        let mut first: Option<String> = None;
        for item in icons {
            let Some(obj) = item.as_object() else { continue };
            let Some(src) = obj.get("src").and_then(Value::as_str).and_then(safe_icon_url) else {
                continue;
            };
            if first.is_none() {
                first = Some(src.clone());
            }
            match obj.get("theme").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()).as_deref() {
                Some("light") if light.is_none() => light = Some(src),
                Some("dark") if dark.is_none() => dark = Some(src),
                None | Some("") if unthemed.is_none() => unthemed = Some(src),
                _ => {}
            }
        }
        let resolved_light = light.or_else(|| unthemed.clone()).or(first);
        if let Some(l) = resolved_light {
            let resolved_dark = dark.or(unthemed).filter(|d| d != &l);
            return (Some(l), resolved_dark);
        }
    }

    // 2. GitHub MCP Registry publisher metadata (`preferredImage` / `ownerAvatarUrl`).
    if let Some(meta) = gh_meta {
        for key in ["preferredImage", "preferred_image", "ownerAvatarUrl", "owner_avatar_url"] {
            if let Some(url) = meta.get(key).and_then(Value::as_str).and_then(safe_icon_url) {
                return (Some(url), None);
            }
        }
    }

    // 3. Enterprise Azure API Center `x-ms-icon` metadata.
    for node in [server, entry] {
        if let Some(pp) = node.get("_meta").and_then(|m| m.get("io.modelcontextprotocol.registry/publisher-provided")) {
            let apic = pp.get("apic").or(Some(pp));
            if let Some(url) = apic.and_then(|a| a.get("x-ms-icon")).and_then(Value::as_str).and_then(safe_icon_url) {
                return (Some(url), None);
            }
        }
    }

    // 4. GitHub repository owner avatar fallback (or `io.github.<owner>/...` namespace).
    if let Some(owner) = github_owner_from_repo(repository_url).or_else(|| github_owner_from_name(canonical_name)) {
        return (Some(format!("https://github.com/{owner}.png?size=64")), None);
    }

    (None, None)
}

pub(crate) fn safe_icon_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("https://")?;
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(trimmed.to_owned())
}

fn is_valid_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-')
}

fn github_owner_from_repo(repo_url: Option<&str>) -> Option<&str> {
    let url = repo_url?.trim();
    let rest = url
        .strip_prefix("https://github.com/")
        .or_else(|| url.strip_prefix("http://github.com/"))
        .or_else(|| url.strip_prefix("https://www.github.com/"))?;
    let owner = rest.split('/').next()?;
    is_valid_github_owner(owner).then_some(owner)
}

fn github_owner_from_name(canonical_name: &str) -> Option<&str> {
    let (prefix, _) = canonical_name.split_once('/')?;
    let owner = prefix.strip_prefix("io.github.")?;
    is_valid_github_owner(owner).then_some(owner)
}

fn safe_http_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn publisher_from_name(name: &str) -> Option<String> {
    let (prefix, _) = name.split_once('/')?;
    let trimmed = prefix.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(owner) = trimmed.strip_prefix("io.github.")
        && !owner.is_empty()
    {
        return Some(owner.to_owned());
    }
    Some(trimmed.to_owned())
}

fn fallback_display_name(name: &str) -> String {
    let tail = name.rsplit('/').next().unwrap_or(name).trim();
    if tail.is_empty() { name.to_owned() } else { tail.to_owned() }
}

/// Derives a clean local `settings.toml` key from a canonical registry name such as
/// `microsoft/playwright-mcp` → `playwright-mcp` or `io.github.netdata/mcp-server` → `netdata`.
pub(crate) fn derive_suggested_name(canonical: &str, display_name: &str) -> String {
    let (prefix, tail) = canonical.split_once('/').unwrap_or(("", canonical));
    let generic_tail = matches!(tail.to_ascii_lowercase().as_str(), "mcp" | "mcp-server" | "server");
    let raw = if generic_tail && !display_name.trim().is_empty() {
        display_name.trim()
    } else if generic_tail && !prefix.is_empty() {
        prefix.rsplit('.').next().unwrap_or(prefix)
    } else {
        tail
    };
    let mut slug = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = ch == '-';
        } else if !slug.is_empty() && !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_owned();
    if slug.is_empty() { "mcp-server".into() } else { slug }
}

fn parse_package_option<F>(idx: usize, pkg: &Value, has_runtime: &F) -> Option<McpRegistryInstallOption>
where
    F: Fn(&str) -> bool,
{
    let obj = pkg.as_object()?;
    let transport_type =
        obj.get("transport").and_then(|t| t.get("type").or(Some(t))).and_then(Value::as_str).unwrap_or("stdio");
    if !transport_type.eq_ignore_ascii_case("stdio") {
        return None;
    }

    let registry_type = obj
        .get("registryType")
        .or_else(|| obj.get("registry_type"))
        .or_else(|| obj.get("registry_name"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let identifier = obj.get("identifier").or_else(|| obj.get("name")).and_then(Value::as_str)?.trim();
    if identifier.is_empty() {
        return None;
    }
    let version = obj.get("version").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let runtime_hint = obj
        .get("runtimeHint")
        .or_else(|| obj.get("runtime_hint"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (command, label, pkg_spec) = match registry_type.as_str() {
        "npm" => {
            let cmd = allowlisted_hint(runtime_hint, &["npx", "pnpx", "bunx", "npm", "node"]).unwrap_or("npx");
            let spec = format_npm_spec(identifier, version);
            (cmd.to_owned(), format!("npm ({cmd})"), spec)
        }
        "pypi" => {
            let cmd = allowlisted_hint(runtime_hint, &["uvx", "pipx", "python", "python3"]).unwrap_or("uvx");
            let spec = format_pypi_spec(identifier, version);
            (cmd.to_owned(), format!("PyPI ({cmd})"), spec)
        }
        "oci" | "docker" => {
            let cmd = allowlisted_hint(runtime_hint, &["docker", "podman"]).unwrap_or("docker");
            let spec = format_oci_spec(identifier, version);
            (cmd.to_owned(), format!("Docker ({cmd})"), spec)
        }
        "nuget" => {
            let cmd = allowlisted_hint(runtime_hint, &["dnx", "dotnet"]).unwrap_or("dnx");
            let spec = format_nuget_spec(identifier, version);
            (cmd.to_owned(), format!("NuGet ({cmd})"), spec)
        }
        _ => return None,
    };

    let mut args = Vec::new();
    let mut inputs = Vec::new();
    let mut seen_keys = HashSet::new();

    if registry_type == "oci" || registry_type == "docker" {
        args.extend(["run".into(), "-i".into(), "--rm".into()]);
    }

    let mut runtime_args = Vec::new();
    if let Some(raw_runtime) =
        obj.get("runtimeArguments").or_else(|| obj.get("runtime_arguments")).and_then(Value::as_array)
    {
        parse_arguments(raw_runtime, &mut runtime_args, &mut inputs, &mut seen_keys, "rtarg");
    }

    if command == "npx" && !runtime_args.iter().any(|a| a == "-y" || a == "--yes") {
        args.push("-y".into());
    }
    if command == "dnx" && !runtime_args.iter().any(|a| a == "-y" || a == "--yes") {
        args.push("-y".into());
    }
    args.extend(runtime_args);

    // Environment variables declared by the package.
    let mut env_names_for_docker = Vec::new();
    if let Some(env_vars) =
        obj.get("environmentVariables").or_else(|| obj.get("environment_variables")).and_then(Value::as_array)
    {
        for raw_env in env_vars {
            let Some(env_obj) = raw_env.as_object() else { continue };
            let Some(var_name) = env_obj.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
            else {
                continue;
            };
            env_names_for_docker.push(var_name.to_owned());
            let key = format!("env:{var_name}");
            if seen_keys.insert(key.clone()) {
                inputs.push(McpRegistryInputField {
                    key,
                    label: var_name.to_owned(),
                    kind: McpRegistryInputKind::Env,
                    description: opt_string(env_obj.get("description")),
                    required: bool_field(env_obj, "isRequired", "is_required"),
                    secret: bool_field(env_obj, "isSecret", "is_secret"),
                    default_value: opt_string(env_obj.get("default")),
                    placeholder: opt_string(env_obj.get("placeholder")),
                    choices: string_array(env_obj.get("choices")),
                    header_name: None,
                    flag: None,
                    template_token: None,
                });
            }
        }
    }

    // For Docker / OCI containers, forward declared env vars via `-e NAME` without placing secret values on the CLI.
    if registry_type == "oci" || registry_type == "docker" {
        for var_name in &env_names_for_docker {
            let already_passed = args.windows(2).any(|w| (w[0] == "-e" || w[0] == "--env") && w[1] == *var_name);
            if !already_passed {
                args.push("-e".into());
                args.push(var_name.clone());
            }
        }
    }

    args.push(pkg_spec);

    if let Some(raw_pkg_args) =
        obj.get("packageArguments").or_else(|| obj.get("package_arguments")).and_then(Value::as_array)
    {
        parse_arguments(raw_pkg_args, &mut args, &mut inputs, &mut seen_keys, "arg");
    }

    let runtime_available = has_runtime(&command);

    Some(McpRegistryInstallOption {
        id: format!("pkg:{idx}"),
        label,
        transport: McpTransport::Stdio,
        registry_type,
        package_identifier: Some(identifier.to_owned()),
        command: Some(command),
        args,
        url: None,
        headers: Vec::new(),
        inputs,
        runtime_available,
    })
}

fn parse_remote_option(idx: usize, remote: &Value) -> Option<McpRegistryInstallOption> {
    let obj = remote.as_object()?;
    let raw_type = obj.get("type").or_else(|| obj.get("transport_type")).and_then(Value::as_str)?.trim();
    let (transport, label, registry_type) = match raw_type.to_ascii_lowercase().as_str() {
        "streamable-http" | "http" => (McpTransport::Http, "Streamable HTTP".to_owned(), "streamable-http".to_owned()),
        "sse" => (McpTransport::Sse, "SSE".to_owned(), "sse".to_owned()),
        _ => return None,
    };

    let url = obj.get("url").and_then(Value::as_str).and_then(safe_http_url)?;
    let mut inputs = Vec::new();
    let mut seen_keys = HashSet::new();

    // URL template variables (e.g. `https://{region}.mcp.example.com/{workspaceId}/mcp`).
    let url_vars = parse_variables_map(obj.get("variables"));
    for var_name in extract_template_vars(&url) {
        let meta = url_vars.get(&var_name);
        let key = format!("url:{var_name}");
        if seen_keys.insert(key.clone()) {
            inputs.push(McpRegistryInputField {
                key,
                label: var_name.clone(),
                kind: McpRegistryInputKind::UrlVar,
                description: meta.and_then(|m| m.description.clone()),
                required: meta.and_then(|m| m.required).unwrap_or(true),
                secret: meta.and_then(|m| m.secret).unwrap_or(false),
                default_value: meta.and_then(|m| m.default_value.clone()),
                placeholder: meta.and_then(|m| m.placeholder.clone()),
                choices: meta.map(|m| m.choices.clone()).unwrap_or_default(),
                header_name: None,
                flag: None,
                template_token: Some(format!("{{{var_name}}}")),
            });
        }
    }

    let mut headers = Vec::new();
    if let Some(raw_headers) = obj.get("headers").and_then(Value::as_array) {
        for raw_header in raw_headers {
            let Some(h_obj) = raw_header.as_object() else { continue };
            let Some(header_name) = h_obj.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
            else {
                continue;
            };
            let value_template = opt_string(h_obj.get("value"));
            let header_required = bool_field(h_obj, "isRequired", "is_required");
            let header_secret = bool_field(h_obj, "isSecret", "is_secret");
            let header_desc = opt_string(h_obj.get("description"));
            let header_default = opt_string(h_obj.get("default"));
            let header_placeholder = opt_string(h_obj.get("placeholder"));
            let header_choices = string_array(h_obj.get("choices"));
            let header_vars = parse_variables_map(h_obj.get("variables"));

            if let Some(tpl) = value_template {
                let vars = extract_template_vars(&tpl);
                headers.push(McpKeyValue { name: header_name.to_owned(), value: tpl });
                for var_name in vars {
                    let meta = header_vars.get(&var_name);
                    let key = format!("header:{header_name}:{var_name}");
                    if seen_keys.insert(key.clone()) {
                        inputs.push(McpRegistryInputField {
                            key,
                            label: var_name.clone(),
                            kind: McpRegistryInputKind::Header,
                            description: meta.and_then(|m| m.description.clone()).or_else(|| header_desc.clone()),
                            required: meta.and_then(|m| m.required).unwrap_or(header_required),
                            secret: meta.and_then(|m| m.secret).unwrap_or(header_secret),
                            default_value: meta.and_then(|m| m.default_value.clone()),
                            placeholder: meta.and_then(|m| m.placeholder.clone()),
                            choices: meta.map(|m| m.choices.clone()).unwrap_or_default(),
                            header_name: Some(header_name.to_owned()),
                            flag: None,
                            template_token: Some(format!("{{{var_name}}}")),
                        });
                    }
                }
            } else {
                let key = format!("header:{header_name}");
                if seen_keys.insert(key.clone()) {
                    inputs.push(McpRegistryInputField {
                        key,
                        label: header_name.to_owned(),
                        kind: McpRegistryInputKind::Header,
                        description: header_desc,
                        required: header_required,
                        secret: header_secret,
                        default_value: header_default,
                        placeholder: header_placeholder,
                        choices: header_choices,
                        header_name: Some(header_name.to_owned()),
                        flag: None,
                        template_token: None,
                    });
                }
            }
        }
    }

    Some(McpRegistryInstallOption {
        id: format!("remote:{idx}"),
        label,
        transport,
        registry_type,
        package_identifier: None,
        command: None,
        args: Vec::new(),
        url: Some(url),
        headers,
        inputs,
        runtime_available: true,
    })
}

#[derive(Clone, Debug, Default)]
struct VarMeta {
    description: Option<String>,
    required: Option<bool>,
    secret: Option<bool>,
    default_value: Option<String>,
    placeholder: Option<String>,
    choices: Vec<String>,
}

fn parse_variables_map(val: Option<&Value>) -> BTreeMap<String, VarMeta> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    obj.iter()
        .filter_map(|(k, v)| {
            let m = v.as_object()?;
            Some((
                k.clone(),
                VarMeta {
                    description: opt_string(m.get("description")),
                    required: opt_bool_field(m, "isRequired", "is_required"),
                    secret: opt_bool_field(m, "isSecret", "is_secret"),
                    default_value: opt_string(m.get("default")),
                    placeholder: opt_string(m.get("placeholder")),
                    choices: string_array(m.get("choices")),
                },
            ))
        })
        .collect()
}

fn parse_arguments(
    raw_args: &[Value],
    args_out: &mut Vec<String>,
    inputs_out: &mut Vec<McpRegistryInputField>,
    seen_keys: &mut HashSet<String>,
    prefix: &str,
) {
    for (idx, raw) in raw_args.iter().enumerate() {
        let Some(obj) = raw.as_object() else { continue };
        let arg_type = obj.get("type").and_then(Value::as_str).unwrap_or("positional");
        let fixed_value = opt_string(obj.get("value"));
        let required = bool_field(obj, "isRequired", "is_required");
        let secret = bool_field(obj, "isSecret", "is_secret");
        let description = opt_string(obj.get("description"));
        let default_value = opt_string(obj.get("default"));
        let placeholder = opt_string(obj.get("placeholder"));
        let choices = string_array(obj.get("choices"));
        let vars_meta = parse_variables_map(obj.get("variables"));

        match arg_type {
            "named" => {
                let Some(flag_name) = opt_string(obj.get("name")) else { continue };
                if let Some(val) = fixed_value {
                    let vars = extract_template_vars(&val);
                    args_out.push(flag_name.clone());
                    args_out.push(val);
                    for var_name in vars {
                        let meta = vars_meta.get(&var_name);
                        let key = format!("{prefix}:{idx}:{var_name}");
                        if seen_keys.insert(key.clone()) {
                            inputs_out.push(McpRegistryInputField {
                                key,
                                label: var_name.clone(),
                                kind: McpRegistryInputKind::Arg,
                                description: meta.and_then(|m| m.description.clone()).or_else(|| description.clone()),
                                required: meta.and_then(|m| m.required).unwrap_or(required),
                                secret: meta.and_then(|m| m.secret).unwrap_or(secret),
                                default_value: meta.and_then(|m| m.default_value.clone()),
                                placeholder: meta.and_then(|m| m.placeholder.clone()),
                                choices: meta.map(|m| m.choices.clone()).unwrap_or_default(),
                                header_name: None,
                                flag: None,
                                template_token: Some(format!("{{{var_name}}}")),
                            });
                        }
                    }
                } else {
                    let label = opt_string(obj.get("valueHint"))
                        .or_else(|| opt_string(obj.get("value_hint")))
                        .unwrap_or_else(|| flag_name.trim_start_matches('-').to_owned());
                    let key = format!("{prefix}:{idx}:{flag_name}");
                    if seen_keys.insert(key.clone()) {
                        inputs_out.push(McpRegistryInputField {
                            key,
                            label,
                            kind: McpRegistryInputKind::Arg,
                            description,
                            required,
                            secret,
                            default_value,
                            placeholder,
                            choices,
                            header_name: None,
                            flag: Some(flag_name),
                            template_token: None,
                        });
                    }
                }
            }
            _ => {
                if let Some(val) = fixed_value {
                    let vars = extract_template_vars(&val);
                    args_out.push(val);
                    for var_name in vars {
                        let meta = vars_meta.get(&var_name);
                        let key = format!("{prefix}:{idx}:{var_name}");
                        if seen_keys.insert(key.clone()) {
                            inputs_out.push(McpRegistryInputField {
                                key,
                                label: var_name.clone(),
                                kind: McpRegistryInputKind::Arg,
                                description: meta.and_then(|m| m.description.clone()).or_else(|| description.clone()),
                                required: meta.and_then(|m| m.required).unwrap_or(required),
                                secret: meta.and_then(|m| m.secret).unwrap_or(secret),
                                default_value: meta.and_then(|m| m.default_value.clone()),
                                placeholder: meta.and_then(|m| m.placeholder.clone()),
                                choices: meta.map(|m| m.choices.clone()).unwrap_or_default(),
                                header_name: None,
                                flag: None,
                                template_token: Some(format!("{{{var_name}}}")),
                            });
                        }
                    }
                } else {
                    let label = opt_string(obj.get("valueHint"))
                        .or_else(|| opt_string(obj.get("value_hint")))
                        .unwrap_or_else(|| format!("argument {}", idx + 1));
                    let key = format!("{prefix}:{idx}:{label}");
                    if seen_keys.insert(key.clone()) {
                        inputs_out.push(McpRegistryInputField {
                            key,
                            label,
                            kind: McpRegistryInputKind::Arg,
                            description,
                            required,
                            secret,
                            default_value,
                            placeholder,
                            choices,
                            header_name: None,
                            flag: None,
                            template_token: None,
                        });
                    }
                }
            }
        }
    }
}

fn extract_template_vars(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j] != b'}' && bytes[j] != b'{' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'}' && j > start {
                let candidate = &text[start..j];
                if candidate.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                    && seen.insert(candidate.to_owned())
                {
                    out.push(candidate.to_owned());
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn allowlisted_hint<'a>(hint: Option<&'a str>, allowed: &[&'a str]) -> Option<&'a str> {
    let h = hint?;
    allowed.iter().copied().find(|&candidate| candidate.eq_ignore_ascii_case(h))
}

fn format_npm_spec(identifier: &str, version: Option<&str>) -> String {
    let already_pinned = identifier.len() > 1 && identifier[1..].contains('@');
    match version {
        Some(v) if !already_pinned && !v.eq_ignore_ascii_case("latest") => format!("{identifier}@{v}"),
        _ => identifier.to_owned(),
    }
}

fn format_pypi_spec(identifier: &str, version: Option<&str>) -> String {
    let already_pinned = identifier.contains("==") || identifier.contains(">=") || identifier.contains('@');
    match version {
        Some(v) if !already_pinned && !v.eq_ignore_ascii_case("latest") => format!("{identifier}=={v}"),
        _ => identifier.to_owned(),
    }
}

fn format_oci_spec(identifier: &str, version: Option<&str>) -> String {
    let tail = identifier.rsplit('/').next().unwrap_or(identifier);
    let already_pinned = tail.contains(':') || identifier.contains('@');
    match version {
        Some(v) if !already_pinned && !v.eq_ignore_ascii_case("latest") => format!("{identifier}:{v}"),
        _ => identifier.to_owned(),
    }
}

fn format_nuget_spec(identifier: &str, version: Option<&str>) -> String {
    let already_pinned = identifier.contains('@');
    match version {
        Some(v) if !already_pinned && !v.eq_ignore_ascii_case("latest") => format!("{identifier}@{v}"),
        _ => identifier.to_owned(),
    }
}

fn opt_string(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn bool_field(obj: &serde_json::Map<String, Value>, camel: &str, snake: &str) -> bool {
    opt_bool_field(obj, camel, snake).unwrap_or(false)
}

fn opt_bool_field(obj: &serde_json::Map<String, Value>, camel: &str, snake: &str) -> Option<bool> {
    obj.get(camel).or_else(|| obj.get(snake)).and_then(Value::as_bool)
}

fn string_array(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter().filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)).collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeFetcher {
        responses: BTreeMap<String, IdeResult<String>>,
        requested: Mutex<Vec<String>>,
    }

    impl FakeFetcher {
        fn new(responses: Vec<(&str, IdeResult<String>)>) -> Self {
            Self {
                responses: responses.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
                requested: Mutex::new(Vec::new()),
            }
        }
    }

    impl McpRegistryFetcher for FakeFetcher {
        fn get_json(&self, url: &str, _max_bytes: u64, cancel: &CancellationToken) -> IdeResult<String> {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            self.requested.lock().unwrap().push(url.to_owned());
            self.responses.get(url).cloned().unwrap_or_else(|| Err(IdeError::not_found(format!("404 for {url}"))))
        }
    }

    #[test]
    fn normalizes_and_validates_registry_urls() {
        assert_eq!(normalize_registry_url(None).unwrap(), DEFAULT_MCP_REGISTRY_URL);
        assert_eq!(normalize_registry_url(Some("")).unwrap(), DEFAULT_MCP_REGISTRY_URL);
        assert_eq!(
            normalize_registry_url(Some("https://api.mcp.github.com/v0.1/servers/")).unwrap(),
            "https://api.mcp.github.com"
        );
        assert_eq!(
            normalize_registry_url(Some("https://registry.modelcontextprotocol.io/v0")).unwrap(),
            OFFICIAL_MCP_REGISTRY_URL
        );
        assert_eq!(normalize_registry_url(Some("http://localhost:8080/")).unwrap(), "http://localhost:8080");
        assert_eq!(normalize_registry_url(Some("http://127.0.0.1:9000")).unwrap(), "http://127.0.0.1:9000");

        assert!(normalize_registry_url(Some("http://example.com")).is_err());
        assert!(normalize_registry_url(Some("https://user:pass@example.com")).is_err());
        assert!(normalize_registry_url(Some("https://example.com?foo=bar")).is_err());
        assert!(normalize_registry_url(Some("ftp://example.com")).is_err());
    }

    #[test]
    fn parses_github_and_official_v01_packages_and_remotes() {
        let body = r#"{
          "servers": [
            {
              "server": {
                "name": "microsoft/playwright-mcp",
                "version": "0.0.1-seed",
                "description": "Automate web browsers using accessibility trees.",
                "repository": { "source": "github", "url": "https://github.com/microsoft/playwright-mcp" },
                "_meta": {
                  "io.modelcontextprotocol.registry/publisher-provided": {
                    "github": {
                      "displayName": "Playwright MCP",
                      "nameWithOwner": "microsoft/playwright-mcp",
                      "license": "Apache-2.0",
                      "stargazerCount": 40441
                    }
                  }
                },
                "packages": [
                  {
                    "identifier": "@playwright/mcp",
                    "registryType": "npm",
                    "runtimeHint": "npx",
                    "transport": { "type": "stdio" },
                    "version": "latest"
                  }
                ]
              }
            },
            {
              "server": {
                "name": "io.github.netdata/mcp-server",
                "title": "Netdata",
                "version": "2.13.0",
                "description": "Real-time monitoring.",
                "websiteUrl": "https://www.netdata.cloud",
                "remotes": [
                  {
                    "type": "streamable-http",
                    "url": "https://app.netdata.cloud/api/v1/mcp",
                    "headers": [
                      {
                        "name": "Authorization",
                        "value": "Bearer {NETDATA_CLOUD_API_TOKEN}",
                        "isRequired": true,
                        "isSecret": true,
                        "variables": {
                          "NETDATA_CLOUD_API_TOKEN": {
                            "description": "Netdata API token",
                            "isSecret": true
                          }
                        }
                      }
                    ]
                  }
                ]
              }
            },
            {
              "server": {
                "name": "com.microsoft/playwright-cloud-browsers",
                "title": "Playwright Cloud Browsers",
                "version": "1.0.1",
                "description": "Managed Playwright cloud browsers.",
                "remotes": [
                  {
                    "type": "streamable-http",
                    "url": "https://{region}.mcp.playwright.microsoft.com/ws/{workspaceId}/mcp",
                    "variables": {
                      "region": { "description": "Azure region", "isRequired": true, "placeholder": "eastus" },
                      "workspaceId": { "description": "Workspace ID", "isRequired": true }
                    }
                  }
                ]
              }
            },
            {
              "server": {
                "name": "com.example/docker-tool",
                "version": "1.2.3",
                "description": "OCI server with env and args.",
                "packages": [
                  {
                    "identifier": "ghcr.io/example/tool",
                    "registryType": "oci",
                    "version": "1.2.3",
                    "transport": { "type": "stdio" },
                    "environmentVariables": [
                      { "name": "API_KEY", "isRequired": true, "isSecret": true, "description": "Secret key" }
                    ],
                    "packageArguments": [
                      { "type": "named", "name": "--workspace", "isRequired": true, "valueHint": "path" }
                    ]
                  }
                ]
              }
            }
          ],
          "metadata": {
            "nextCursor": "cursor-2",
            "total": 981
          }
        }"#;

        let page = parse_registry_page(DEFAULT_MCP_REGISTRY_URL, body, |cmd| cmd == "npx").unwrap();
        assert_eq!(page.total, Some(981));
        assert_eq!(page.next_cursor.as_deref(), Some("cursor-2"));
        assert_eq!(page.servers.len(), 4);

        let pw = &page.servers[0];
        assert_eq!(pw.display_name, "Playwright MCP");
        assert_eq!(pw.suggested_name, "playwright-mcp");
        assert_eq!(pw.stars, Some(40441));
        assert_eq!(pw.publisher.as_deref(), Some("microsoft"));
        assert_eq!(pw.install_options.len(), 1);
        let pw_opt = &pw.install_options[0];
        assert_eq!(pw_opt.command.as_deref(), Some("npx"));
        assert_eq!(pw_opt.args, vec!["-y", "@playwright/mcp"]);
        assert!(pw_opt.inputs.is_empty());
        assert!(pw_opt.runtime_available);

        let nd = &page.servers[1];
        assert_eq!(nd.suggested_name, "netdata");
        assert_eq!(nd.install_options[0].transport, McpTransport::Http);
        assert_eq!(nd.install_options[0].headers.len(), 1);
        assert_eq!(nd.install_options[0].inputs.len(), 1);
        assert_eq!(nd.install_options[0].inputs[0].kind, McpRegistryInputKind::Header);
        assert_eq!(nd.install_options[0].inputs[0].template_token.as_deref(), Some("{NETDATA_CLOUD_API_TOKEN}"));
        assert!(nd.install_options[0].inputs[0].required);
        assert!(nd.install_options[0].inputs[0].secret);

        let cloud = &page.servers[2];
        assert_eq!(cloud.install_options[0].inputs.len(), 2);
        assert_eq!(cloud.install_options[0].inputs[0].kind, McpRegistryInputKind::UrlVar);
        assert_eq!(cloud.install_options[0].inputs[0].template_token.as_deref(), Some("{region}"));

        let oci = &page.servers[3];
        let oci_opt = &oci.install_options[0];
        assert_eq!(oci_opt.command.as_deref(), Some("docker"));
        assert_eq!(oci_opt.args, vec!["run", "-i", "--rm", "-e", "API_KEY", "ghcr.io/example/tool:1.2.3"]);
        assert!(!oci_opt.runtime_available);
        assert_eq!(oci_opt.inputs.len(), 2);
        assert_eq!(oci_opt.inputs[0].kind, McpRegistryInputKind::Env);
        assert_eq!(oci_opt.inputs[1].kind, McpRegistryInputKind::Arg);
        assert_eq!(oci_opt.inputs[1].flag.as_deref(), Some("--workspace"));
    }

    #[test]
    fn falls_back_from_v01_to_v0_on_404() {
        let v0_url = "https://custom.example.com/v0/servers?limit=10&version=latest&search=hello%20world";
        let fetcher = FakeFetcher::new(vec![(
            v0_url,
            Ok(r#"{"servers":[{"name":"acme/echo","version":"1.0.0","description":"Echo","packages":[{"registryType":"pypi","identifier":"echo-mcp","version":"1.0.0"}]}]}"#.into()),
        )]);
        let page = search_registry(
            &fetcher,
            Some("https://custom.example.com"),
            Some("hello world"),
            None,
            Some(10),
            OsStr::new(""),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(page.servers.len(), 1);
        assert_eq!(page.servers[0].install_options[0].command.as_deref(), Some("uvx"));
        assert_eq!(page.servers[0].install_options[0].args, vec!["echo-mcp==1.0.0"]);
        let requested = fetcher.requested.lock().unwrap();
        assert_eq!(requested.len(), 2);
        assert!(requested[0].contains("/v0.1/servers"));
        assert!(requested[1].contains("/v0/servers"));
    }

    #[test]
    fn extracts_themed_registry_icons_github_avatars_and_rejects_unsafe_urls() {
        let body = r#"{
          "servers": [
            {
              "server": {
                "name": "com.example/themed",
                "version": "1.0.0",
                "description": "Themed icons",
                "icons": [
                  { "src": "javascript:alert(1)", "theme": "light" },
                  { "src": "https://cdn.example.com/light.png", "theme": "light" },
                  { "src": "https://cdn.example.com/dark.png", "theme": "dark" }
                ]
              }
            },
            {
              "server": {
                "name": "microsoft/markitdown",
                "version": "1.0.0",
                "description": "GitHub meta avatar",
                "_meta": {
                  "io.modelcontextprotocol.registry/publisher-provided": {
                    "github": {
                      "preferredImage": "https://avatars.githubusercontent.com/u/6154722?v=4",
                      "ownerAvatarUrl": "https://avatars.githubusercontent.com/u/6154722?v=4"
                    }
                  }
                }
              }
            },
            {
              "server": {
                "name": "io.github.upstash/context7",
                "version": "1.0.0",
                "description": "Namespace GitHub fallback"
              }
            },
            {
              "server": {
                "name": "ac.plain/no-icon",
                "version": "1.0.0",
                "description": "No icon at all",
                "icons": [{ "src": "http://insecure.example.com/icon.png" }]
              }
            }
          ]
        }"#;

        let page = parse_registry_page(DEFAULT_MCP_REGISTRY_URL, body, |_| true).unwrap();
        assert_eq!(page.servers[0].icon_url.as_deref(), Some("https://cdn.example.com/light.png"));
        assert_eq!(page.servers[0].icon_dark_url.as_deref(), Some("https://cdn.example.com/dark.png"));
        assert_eq!(page.servers[1].icon_url.as_deref(), Some("https://avatars.githubusercontent.com/u/6154722?v=4"));
        assert_eq!(page.servers[1].icon_dark_url, None);
        assert_eq!(page.servers[2].icon_url.as_deref(), Some("https://github.com/upstash.png?size=64"));
        assert_eq!(page.servers[3].icon_url, None);
    }
}

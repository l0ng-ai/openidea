//! The Cocos picker verifies a local Chromium debugging endpoint against the
//! page list for a known Creator preview. Plain Attach to Process stays generic.

use crate::attach::{RawProcess, list_processes};
use ide_core::IdeResult;
use reqwest::Url;
use serde::Deserialize;
use serde_json::Value;
use std::{
    fs,
    io::Read,
    path::{Component, Path},
    sync::LazyLock,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub preview_url_template: String,
    pub preview_import_map_path: String,
    pub preview_import_keys: Vec<String>,
    pub preview_engine_assets: String,
    pub preview_probe_timeout_ms: u64,
    pub cdp_list_url_template: String,
    pub cdp_version_url_template: String,
    pub cdp_timeout_ms: u64,
    pub cdp_port_argument: String,
    pub cdp_address_argument: String,
    pub child_process_argument: String,
    pub cdp_browser_path: String,
    pub cdp_page_path: String,
    pub user_data_dir_argument: String,
    pub dev_tools_active_port_file: String,
    pub dev_tools_active_port_paths: Vec<String>,
    pub loopback_hosts: Vec<String>,
    pub browser_executables: Vec<String>,
    pub edge_executables: Vec<String>,
    pub browser: String,
    pub chrome: String,
    pub edge: String,
    pub debug_adapter: String,
    pub browser_chrome: String,
    pub browser_edge: String,
    pub attach_display_name: String,
    pub launch_display_name: String,
    pub skip_files: Vec<String>,
    pub source_maps: bool,
    pub attach_timeout_ms: u32,
    pub game_view: GameViewConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameViewConfig {
    pub creator_executable: String,
    pub creator_publisher: String,
    pub creator_archive: String,
    pub project_argument: String,
    pub upgrade_dialog_argument: String,
    pub debug_host: String,
    pub target_type: String,
    pub template_url: String,
    pub preload_parameter: String,
    pub preview_script_suffix: String,
    pub editor_output: String,
    pub module_dir: String,
    pub adapter_type: String,
    pub display_name: String,
    pub probe_timeout_ms: u64,
    pub poll_interval_ms: u64,
    pub startup_timeout_ms: u64,
}

/// The native debugger and the editor share the same packaged configuration.
pub fn config() -> &'static Config {
    static CONFIG: LazyLock<Config> = LazyLock::new(|| {
        serde_json::from_str(include_str!("cocos_debug.json")).expect("Invalid Cocos debug configuration")
    });
    &CONFIG
}

/// A local browser that *might* contain a preview. Only a matching CDP page
/// establishes a Cocos target. Never put raw browser command lines in the picker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserCandidate {
    pub pid: u32,
    pub port: u16,
    pub browser_type: String,
}

fn loopback(host: &str) -> bool {
    let host = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')).unwrap_or(host);
    (host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()))
        && config().loopback_hosts.iter().any(|allowed| allowed.eq_ignore_ascii_case(host))
}

fn local_url(text: &str) -> Option<Url> {
    if text.contains(['\\', '*']) || text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let url = Url::parse(text).ok()?;
    let authority = text.split_once("://")?.1.split(['/', '?', '#']).next()?;
    let host = url.host_str()?;
    // Reject credentials and alternative numeric host spellings even if a URL
    // parser normalizes them to a loopback address.
    let raw_host = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']'))
        .map_or_else(|| authority.split(':').next().unwrap_or_default(), |(v, _)| v);
    (loopback(host) && loopback(raw_host) && !authority.contains('@')).then_some(url)
}

pub fn valid_preview_url(text: &str, preview_port: u16) -> bool {
    let Some(url) = local_url(text) else { return false };
    preview_port != 0 && matches!(url.scheme(), "http" | "https") && url.port_or_known_default() == Some(preview_port)
}

fn socket_path(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
}

fn valid_socket(text: &str, port: u16, prefix: &str) -> bool {
    let Some(url) = local_url(text) else { return false };
    port != 0
        && url.scheme() == "ws"
        && url.port_or_known_default() == Some(port)
        && url.query().is_none()
        && url.fragment().is_none()
        && socket_path(url.path(), prefix)
}

pub fn valid_browser_socket(text: &str, cdp_port: u16) -> bool {
    valid_socket(text, cdp_port, &config().cdp_browser_path)
}

/// Compare parsed origins and the entire configured preview path. Creator may
/// append query parameters or a fragment and may open localhost instead of an IP.
pub fn match_preview_page(page: &Value, preview_url: &str, cdp_port: u16) -> Option<String> {
    if cdp_port == 0 || page.get("type")?.as_str()? != "page" {
        return None;
    }
    let expected = local_url(preview_url)?;
    let actual = local_url(page.get("url")?.as_str()?)?;
    if !matches!(expected.scheme(), "http" | "https")
        || actual.scheme() != expected.scheme()
        || actual.port_or_known_default()? == 0
        || actual.port_or_known_default() != expected.port_or_known_default()
        || actual.path() != expected.path()
        || expected.query().is_some_and(|q| actual.query() != Some(q))
        || expected.fragment().is_some_and(|f| actual.fragment() != Some(f))
    {
        return None;
    }
    if let Some(socket) = page.get("webSocketDebuggerUrl")
        && !valid_socket(socket.as_str()?, cdp_port, &config().cdp_page_path)
    {
        return None;
    }
    Some(actual.to_string())
}

/// Return the root to verify and the exact page to attach. Distinct loopback
/// addresses can serve different projects on the same port.
pub fn preview_page(page: &Value, cdp_port: u16) -> Option<(Url, String)> {
    let url = local_url(page.get("url")?.as_str()?)?;
    let port = url.port()?;
    if port == cdp_port {
        return None;
    }
    let mut expected = local_url(&config().preview_url_template.replace("{port}", &port.to_string()))?;
    let target = match_preview_page(page, expected.as_str(), cdp_port)?;
    expected.set_host(url.host_str()).ok()?;
    Some((expected, target))
}

/// Only read a named port file in an explicit profile. Do not search user
/// profiles, follow a link to an arbitrary file or open a device or network path.
pub fn active_port_file(path: &Path) -> Option<u16> {
    let cfg = config();
    if !path.is_absolute()
        || path.file_name()?.to_str()? != cfg.dev_tools_active_port_file
        || path.to_str()?.starts_with("//")
        || path.components().any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    #[cfg(windows)]
    if let Some(Component::Prefix(prefix)) = path.components().next()
        && !matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
    {
        return None;
    }
    if !fs::symlink_metadata(path.parent()?).ok()?.is_dir() || !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut data = String::new();
    fs::File::open(path).ok()?.take(4097).read_to_string(&mut data).ok()?;
    if data.len() > 4096 {
        return None;
    }
    let mut lines = data.lines();
    let port = lines.next()?.trim().parse::<u16>().ok().filter(|p| *p != 0)?;
    if let Some(path) = lines.next().filter(|path| !path.is_empty())
        && !socket_path(path, &cfg.cdp_browser_path)
        && !valid_browser_socket(path, port)
    {
        return None;
    }
    Some(port)
}

// Keep Windows backslashes intact, including when the switch and its value
// are quoted together. Chromium child processes inherit the parent's switches.
fn switches(args: &str) -> Option<Vec<String>> {
    let mut quoted = false;
    let words = args
        .split(|c: char| {
            if c == '"' {
                quoted = !quoted;
            }
            !quoted && c.is_whitespace()
        })
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('"', ""))
        .take_while(|s| s != "--")
        .collect();
    (!quoted).then_some(words)
}

/// Accept both --flag=value and --flag value. Reject duplicate or empty
/// switches so an invalid value cannot silently fall back to a profile.
fn switch<'a>(args: &'a [String], pattern: &str) -> Result<Option<&'a str>, ()> {
    let key = pattern.trim_end_matches('=');
    let mut value = None;
    for (index, word) in args.iter().enumerate() {
        let (name, inline) = word.split_once('=').map_or((word.as_str(), None), |(n, v)| (n, Some(v)));
        if !name.eq_ignore_ascii_case(key) {
            continue;
        }
        let arg = inline.or_else(|| args.get(index + 1).map(String::as_str)).ok_or(())?;
        if value.is_some() || arg.is_empty() || arg.starts_with("--") {
            return Err(());
        }
        value = Some(arg);
    }
    Ok(value)
}

/// Resolve a browser's declared endpoint. Zero requests a dynamically assigned
/// port from DevToolsActivePort. A missing port switch also permits that file
/// when the process explicitly identifies its profile.
pub fn cdp_port(args: &str) -> Option<u16> {
    let cfg = config();
    let args = switches(args)?;
    if switch(&args, &cfg.child_process_argument).ok()?.is_some()
        || switch(&args, &cfg.cdp_address_argument).ok()?.is_some_and(|host| !loopback(host))
    {
        return None;
    }
    let port = switch(&args, &cfg.cdp_port_argument).ok()?;
    if let Some(port) = port {
        if !port.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let port = port.parse::<u16>().ok()?;
        if port != 0 {
            return Some(port);
        }
    }
    let dir = switch(&args, &cfg.user_data_dir_argument).ok()??;
    active_port_file(&Path::new(dir).join(&cfg.dev_tools_active_port_file))
}

pub fn browser_candidate(process: &RawProcess) -> Option<BrowserCandidate> {
    let cfg = config();
    let name = process.exe.rsplit(['/', '\\']).next()?;
    let matches = |candidate: &String| candidate.eq_ignore_ascii_case(name);
    if process.pid == 0 || !cfg.browser_executables.iter().any(matches) {
        return None;
    }
    let browser_type = if cfg.edge_executables.iter().any(matches) { &cfg.browser_edge } else { &cfg.browser_chrome };
    Some(BrowserCandidate { pid: process.pid, port: cdp_port(&process.args)?, browser_type: browser_type.clone() })
}

pub fn browser_candidates() -> IdeResult<Vec<BrowserCandidate>> {
    let mut candidates: Vec<_> = list_processes()?.iter().filter_map(browser_candidate).collect();
    candidates.sort_by_key(|p| (p.port, p.pid));
    candidates.dedup_by_key(|p| p.port);
    Ok(candidates)
}

#[cfg(test)]
mod tests;

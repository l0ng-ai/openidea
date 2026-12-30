//! Attach only to verified previews of the local Creator project in this window.

use crate::Host;
use futures::{StreamExt, stream};
use ide_core::{
    IdeError, IdeResult,
    ipc_path::to_ipc,
    proxy_settings::{ProxyMode, ProxySettings},
};
use ide_dap::{
    attach::{AttachKind, AttachableProcess},
    cocos_attach::{self, BrowserCandidate, config},
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Component, Path},
    sync::Arc,
    time::Duration,
};
use url::Url;

#[cfg(all(test, windows))]
mod desktop_smoke;
pub(super) mod game_view;
mod preview;
#[cfg(test)]
mod tests;

/// The verified preview and js-debug settings for a Cocos picker row.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CocosDebugTarget {
    #[serde(rename = "type")]
    pub r#type: String,
    pub url: String,
    pub url_filter: String,
    pub web_root: String,
    pub web_socket_debugger_url: Option<String>,
    pub source_maps: bool,
    pub skip_files: Vec<String>,
    pub timeout: u32,
}

/// Only the Creator commands add verified preview data to a process row.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct CocosProcess {
    #[serde(flatten)]
    pub process: AttachableProcess,
    pub cocos: CocosDebugTarget,
}

// Never follow a project link to a device, network path or file outside the root.
fn local_file(root: &Path, relative: &Path) -> Option<std::path::PathBuf> {
    let mut file = root.to_owned();
    for component in relative.components() {
        match component {
            Component::Normal(name) => file.push(name),
            Component::CurDir => continue,
            _ => return None,
        }
        let meta = std::fs::symlink_metadata(&file).ok()?;
        if meta.is_symlink() {
            return None;
        }
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
            return None;
        }
    }
    file.is_file().then_some(file)
}

fn project_port(root: &Path, relative: &str) -> Option<u16> {
    cocos_attach::active_port_file(&local_file(root, Path::new(relative))?)
}

fn client() -> IdeResult<Client> {
    let proxy = ProxySettings { mode: ProxyMode::None, ..ProxySettings::default() };
    ide_http::client::build_with_redirect(&proxy, reqwest::redirect::Policy::none())
}

fn endpoint(template: &str, port: u16) -> Option<Url> {
    let value = template.replace("{port}", &port.to_string());
    if !cocos_attach::valid_preview_url(&value, port) {
        return None;
    }
    let url = Url::parse(&value).ok()?;
    (url.scheme() == "http" && url.fragment().is_none()).then_some(url)
}

async fn get(client: &Client, url: Url, timeout_ms: u64) -> Option<Value> {
    read_json(client, url, timeout_ms, 1024 * 1024).await
}

async fn read_json<T: serde::de::DeserializeOwned>(
    client: &Client,
    url: Url,
    timeout_ms: u64,
    limit: usize,
) -> Option<T> {
    let mut response = client.get(url).timeout(Duration::from_millis(timeout_ms.max(1))).send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut body = Vec::new();
    while let Some(bytes) = response.chunk().await.ok()? {
        if body.len().saturating_add(bytes.len()) > limit {
            return None;
        }
        body.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&body).ok()
}

struct Browser {
    candidate: Option<BrowserCandidate>,
    port: u16,
    pages: BTreeMap<Url, BTreeSet<String>>,
}

impl Browser {
    fn from_pages(port: u16, candidate: Option<BrowserCandidate>, pages: &[Value]) -> Self {
        let mut verified = BTreeMap::<Url, BTreeSet<String>>::new();
        for page in pages {
            if let Some((origin, target)) = cocos_attach::preview_page(page, port) {
                verified.entry(origin).or_default().insert(target);
            }
        }
        Self { candidate, port, pages: verified }
    }
}

async fn browsers(client: &Client, configured: Vec<u16>, candidates: Vec<BrowserCandidate>) -> Vec<Browser> {
    let cfg = config();
    let mut ports: BTreeMap<_, _> = configured.into_iter().map(|port| (port, None)).collect();
    for candidate in candidates {
        ports.insert(candidate.port, Some(candidate));
    }
    stream::iter(ports)
        .map(|(port, candidate)| async move {
            let list = endpoint(&cfg.cdp_list_url_template, port)?;
            let Value::Array(pages) = get(client, list, cfg.cdp_timeout_ms).await? else { return None };
            let browser = Browser::from_pages(port, candidate, &pages);
            (!browser.pages.is_empty()).then_some(browser)
        })
        .buffered(8)
        .filter_map(std::future::ready)
        .collect()
        .await
}

// A page socket cannot replace the browser socket used by js-debug. Resolve one
// per matching browser, even when it hosts several projects or preview tabs.
async fn resolve_sockets(client: &Client, rows: &mut [CocosProcess]) {
    let cfg = config();
    let ports: BTreeSet<_> = rows.iter().filter_map(|p| p.process.port).collect();
    let sockets: BTreeMap<_, _> = stream::iter(ports)
        .map(|port| async move {
            let version = endpoint(&cfg.cdp_version_url_template, port)?;
            let response = get(client, version, cfg.cdp_timeout_ms).await?;
            let url = response["webSocketDebuggerUrl"].as_str()?;
            cocos_attach::valid_browser_socket(url, port).then(|| (port, url.to_owned()))
        })
        .buffer_unordered(8)
        .filter_map(std::future::ready)
        .collect()
        .await;
    for row in rows {
        row.cocos.web_socket_debugger_url = row.process.port.and_then(|port| sockets.get(&port).cloned());
    }
}

fn row(root: &Path, url: String, browser: Option<&Browser>) -> CocosProcess {
    let cfg = config();
    let candidate = browser.and_then(|b| b.candidate.as_ref());
    let title = if browser.is_some() { &cfg.attach_display_name } else { &cfg.launch_display_name };
    let name = root.file_name().unwrap_or_default().to_string_lossy();
    let preferred = if cfg.browser == cfg.edge { &cfg.browser_edge } else { &cfg.browser_chrome };
    CocosProcess {
        process: AttachableProcess {
            pid: candidate.map_or(0, |c| c.pid),
            name: format!("{title} ({name})"),
            command_line: url.clone(),
            kind: AttachKind::Cocos,
            adapter: cfg.debug_adapter.clone(),
            host: browser.and_then(|_| cfg.loopback_hosts.first().cloned()),
            port: browser.map(|b| b.port),
        },
        cocos: CocosDebugTarget {
            r#type: candidate.map_or(preferred, |c| &c.browser_type).clone(),
            url_filter: url.clone(),
            url,
            web_root: to_ipc(root),
            web_socket_debugger_url: None,
            source_maps: cfg.source_maps,
            skip_files: cfg.skip_files.clone(),
            timeout: cfg.attach_timeout_ms,
        },
    }
}

fn rows(root: &Path, previews: &[Url], browsers: &[Browser]) -> Vec<CocosProcess> {
    let mut rows = Vec::new();
    for preview in previews {
        let start = rows.len();
        for browser in browsers {
            if let Some(pages) = browser.pages.get(preview) {
                rows.extend(pages.iter().map(|url| row(root, url.clone(), Some(browser))));
            }
        }
        if rows.len() == start {
            rows.push(row(root, preview.to_string(), None));
        }
    }
    rows
}

fn eligible(project: &crate::Project) -> bool {
    project.is_trusted()
        && !project.light
        && !project.closed.is_cancelled()
        && !to_ipc(&project.root).starts_with("//")
        && ide_workspace::cocos::is_project(&project.root)
        && !ide_workspace::unreal::is_project(&project.root)
}

async fn discover_local(
    host: &Host,
    project: Arc<crate::Project>,
    preview_port: Option<u16>,
) -> IdeResult<Vec<CocosProcess>> {
    let root = project.root.clone();
    let (client, configured, candidates) = host
        .blocking(move || {
            if !eligible(&project) {
                return Err(IdeError::invalid("Open a local Cocos Creator project before attaching to a preview"));
            }
            let ports = config()
                .dev_tools_active_port_paths
                .iter()
                .filter_map(|file| project_port(&project.root, file))
                .collect::<Vec<_>>();
            Ok((client()?, ports, cocos_attach::browser_candidates().unwrap_or_default()))
        })
        .await?;
    let browsers = browsers(&client, configured, candidates).await;
    let previews = preview::discover(&client, &root, &browsers, preview_port).await;
    let mut found = rows(&root, &previews, &browsers);
    resolve_sockets(&client, &mut found).await;
    Ok(found)
}

pub(super) async fn discover(host: &Host, window: &str, preview_port: Option<u16>) -> IdeResult<Vec<CocosProcess>> {
    let current = host.project(window)?;
    current.require_trust()?;
    if preview_port == Some(0) {
        return Err(IdeError::invalid("Enter a port between 1 and 65535."));
    }
    if host.environment.is_remote() || current.light {
        return Err(IdeError::invalid("Creator preview attachment needs a local project window"));
    }
    let found = tokio::select! {
        _ = current.closed.cancelled() => return Err(IdeError::cancelled()),
        result = discover_local(host, current.clone(), preview_port) => result?,
    };
    if !Arc::ptr_eq(&current, &host.project(window)?) {
        return Err(IdeError::cancelled());
    }
    current.require_trust()?;
    Ok(found)
}

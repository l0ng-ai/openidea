//! Verify a preview against Creator's project import map without executing page code.

use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct ImportMap {
    imports: BTreeMap<String, String>,
}

// Compare only lexical paths. A remote import key never names a file to read.
fn normalized(path: &Path) -> String {
    let value = to_ipc(path);
    if cfg!(windows) { value.to_ascii_lowercase() } else { value }
}

fn owns_map(root: &Path, map: &ImportMap) -> bool {
    let cfg = config();
    if cfg.preview_import_keys.is_empty()
        || !cfg.preview_import_keys.iter().all(|key| map.imports.get(key).is_some_and(|v| !v.is_empty()))
    {
        return false;
    }
    let assets = &ide_workspace::cocos::config().asset_root;
    let local = format!("{}/", normalized(&root.join(assets)));
    let marker = format!("/{assets}/");
    let mut matched = false;
    for key in map.imports.keys().filter(|key| key.starts_with("file:")) {
        let Ok(url) = Url::parse(key) else { return false };
        if url.host().is_some() || url.query().is_some() || url.fragment().is_some() {
            return false;
        }
        let Ok(path) = url.to_file_path() else { return false };
        if path.components().any(|part| matches!(part, Component::ParentDir)) {
            return false;
        }
        let path = normalized(&path);
        if path.starts_with(&local) {
            matched = true;
        } else if path.contains(&marker) && !path.contains(&cfg.preview_engine_assets) {
            // A mixed map or a different project's scripts override even a manually entered port.
            return false;
        }
    }
    // A manually entered port selects the server. It cannot establish which
    // project owns an engine-only preview, especially after a port is reused.
    matched
}

async fn verify(client: &Client, root: &Path, origin: Url) -> Option<Url> {
    let cfg = config();
    let mut url = origin.clone();
    url.set_path(&cfg.preview_import_map_path);
    url.set_query(None);
    // Generated resolution scopes can be large. Deserialize only the imports.
    let map = read_json(client, url, cfg.preview_probe_timeout_ms, 8 * 1024 * 1024).await?;
    owns_map(root, &map).then_some(origin)
}

pub(super) async fn discover(client: &Client, root: &Path, browsers: &[Browser], manual: Option<u16>) -> Vec<Url> {
    // Only check origins of open local CDP tabs. There is no preview port scan.
    let mut origins: BTreeSet<_> = browsers
        .iter()
        .flat_map(|browser| browser.pages.keys())
        .filter(|url| manual.is_none_or(|port| url.port_or_known_default() == Some(port)))
        .cloned()
        .collect();
    // An explicitly selected preview without a CDP browser can be launched.
    if origins.is_empty()
        && let Some(port) = manual
        && let Some(url) = endpoint(&config().preview_url_template, port)
    {
        origins.insert(url);
    }
    stream::iter(origins.into_iter().take(32))
        .map(|url| verify(client, root, url))
        .buffered(4)
        .filter_map(std::future::ready)
        .collect()
        .await
}

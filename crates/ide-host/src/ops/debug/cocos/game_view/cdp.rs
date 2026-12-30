//! Read the embedded preview's existing scripts. No code is evaluated in the editor.

use super::*;
use futures::SinkExt;
use serde_json::json;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq)]
pub(super) struct Page {
    pub(super) url: String,
    pub(super) socket: String,
    id: String,
}

type Probe<T> = Result<T, &'static str>;
type Socket = WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

fn is_preview(value: &str) -> bool {
    let cfg = &config().game_view;
    let Some((template, query)) = value.split_once('?') else { return false };
    if template != cfg.template_url || query.contains(['&', '#', '?']) || value.chars().any(char::is_control) {
        return false;
    }
    // Decode the single query value once. Creator emits Windows paths with
    // either literal or escaped separators, depending on the Electron build.
    let Some(raw) = query.strip_prefix(&cfg.preload_parameter).and_then(|param| param.strip_prefix('=')) else {
        return false;
    };
    if raw.split('%').skip(1).any(|s| s.len() < 2 || !s.as_bytes()[..2].iter().all(u8::is_ascii_hexdigit)) {
        return false;
    }
    let Ok(url) = Url::parse(value) else { return false };
    let Some((_, preload)) = url.query_pairs().next() else { return false };
    if preload.contains(['?', '#', '\u{fffd}']) || preload.chars().any(char::is_control) {
        return false;
    }
    let path = preload.replace('\\', "/");
    let path = path.strip_prefix("file:///").unwrap_or(&path);
    let bytes = path.as_bytes();
    let drive = bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes[1..].starts_with(b":/");
    drive
        && path.ends_with(&cfg.preview_script_suffix)
        && !path[3..].contains(':')
        && path[3..].split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn unique_page(pages: &[Value], port: u16) -> Probe<Page> {
    let cfg = config();
    let game = &cfg.game_view;
    let mut matches = pages.iter().filter(|page| {
        page["type"].as_str() == Some(game.target_type.as_str()) && page["url"].as_str().is_some_and(is_preview)
    });
    let page = matches.next().ok_or("waiting")?;
    if matches.next().is_some() {
        return Err("ambiguous");
    }
    if port == 0 || page["attached"].as_bool() == Some(true) {
        return Err("unavailable");
    }
    let id = page["id"].as_str().ok_or("unavailable")?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
        return Err("unavailable");
    }
    // The target id must identify the exact page socket on the verified listener.
    let socket = format!("ws://{}:{port}{}{id}", game.debug_host, cfg.cdp_page_path);
    if page["webSocketDebuggerUrl"].as_str() != Some(socket.as_str()) {
        return Err("unavailable");
    }
    Ok(Page { id: id.to_owned(), url: page["url"].as_str().ok_or("unavailable")?.to_owned(), socket })
}

pub(super) async fn select(client: &Client, port: u16) -> Probe<Page> {
    let cfg = config();
    let list = endpoint(&cfg.cdp_list_url_template, port).ok_or("unavailable")?;
    if list.host_str() != Some(cfg.game_view.debug_host.as_str()) {
        return Err("unavailable");
    }
    let pages = get(client, list, cfg.cdp_timeout_ms).await.ok_or("waiting")?;
    unique_page(pages.as_array().ok_or("unavailable")?, port)
}

async fn connect(socket: &str) -> Probe<Socket> {
    let limits = WebSocketConfig::default().max_frame_size(Some(1 << 20)).max_message_size(Some(1 << 20));
    connect_async_with_config(socket, Some(limits), true).await.map(|(ws, _)| ws).map_err(|_| "waiting")
}

async fn next(ws: &mut Socket) -> Probe<Value> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).map_err(|_| "unavailable"),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            _ => return Err("waiting"),
        }
    }
}

// Query the browser before touching the page. A page-level session would
// itself change the attached flag and could interrupt an existing debugger.
pub(super) async fn available(client: &Client, port: u16, page: &Page) -> Probe<()> {
    let cfg = config();
    let version = endpoint(&cfg.cdp_version_url_template, port).ok_or("unavailable")?;
    if version.host_str() != Some(cfg.game_view.debug_host.as_str()) {
        return Err("unavailable");
    }
    let version = get(client, version, cfg.cdp_timeout_ms).await.ok_or("waiting")?;
    let socket = version["webSocketDebuggerUrl"].as_str().ok_or("unavailable")?;
    if !cocos_attach::valid_browser_socket(socket, port)
        || !socket.starts_with(&format!("ws://{}:{port}{}", cfg.game_view.debug_host, cfg.cdp_browser_path))
    {
        return Err("unavailable");
    }
    let mut browser = connect(socket).await?;
    let request = json!({"id":1, "method":"Target.getTargetInfo", "params":{"targetId":page.id}});
    browser.send(Message::text(request.to_string())).await.map_err(|_| "waiting")?;
    let response = loop {
        let message = next(&mut browser).await?;
        if message["id"] == 1 {
            break message;
        }
    };
    let _ = browser.close(None).await;
    let info = &response["result"]["targetInfo"];
    if info["targetId"] != page.id || info["url"] != page.url || info["attached"].as_bool() != Some(false) {
        return Err("unavailable");
    }
    Ok(())
}

fn normalized(path: &Path) -> String {
    let value = to_ipc(path);
    if cfg!(windows) { value.to_ascii_lowercase() } else { value }
}

// Only paths inside this window's editor output may ever reach a filesystem
// call. An editor chunk from another root invalidates the whole snapshot.
fn script(root: &Path, value: &str) -> Probe<Option<PathBuf>> {
    if !value.starts_with("file:") {
        return Ok(None);
    }
    let Ok(url) = Url::parse(value) else { return Ok(None) };
    let game = &config().game_view;
    let marker = format!("/{}/{}/", game.editor_output, game.module_dir);
    let Ok(path) = url.to_file_path() else {
        return if url.path().contains(&marker) { Err("unavailable") } else { Ok(None) };
    };
    let name = normalized(&path);
    if !name.ends_with(".js") || !name.contains(&marker) {
        return Ok(None);
    }
    let prefix = format!("{}{marker}", normalized(root));
    if !value.starts_with("file:///") || url.host().is_some() || !name.starts_with(&prefix) {
        return Err("unavailable");
    }
    let relative = &name[prefix.len()..];
    if relative.split('/').any(|part| matches!(part, "" | "." | "..") || part.contains([':', '\\', '\0'])) {
        return Err("unavailable");
    }
    Ok(Some(path))
}

pub(super) fn local_chunk(root: &Path, script: &Path) -> bool {
    let game = &config().game_view;
    let directory = root.join(&game.editor_output).join(&game.module_dir);
    let prefix = format!("{}/", normalized(&directory));
    let name = normalized(script);
    let Some(relative) = name.strip_prefix(&prefix) else { return false };
    let path = Path::new(&game.editor_output).join(&game.module_dir).join(relative);
    name.ends_with(".js") && local_file(root, &path).is_some()
}

async fn scripts(ws: &mut Socket, root: &Path) -> Probe<PathBuf> {
    ws.send(Message::text(r#"{"id":1,"method":"Debugger.enable"}"#)).await.map_err(|_| "waiting")?;
    let mut found = None;
    // V8 reports the current scripts before acknowledging Debugger.enable.
    // Do not accept the first match before checking the rest of the snapshot.
    loop {
        let message = next(ws).await?;
        if message["id"] == 1 {
            if !message["result"].is_object() {
                return Err("unavailable");
            }
            return found.ok_or("waiting");
        }
        if message["method"] == "Debugger.scriptParsed"
            && let Some(url) = message["params"]["url"].as_str()
            && let Some(path) = script(root, url)?
        {
            found.get_or_insert(path);
        }
    }
}

pub(super) async fn observe(client: &Client, port: u16, page: &Page, root: &Path) -> Probe<PathBuf> {
    available(client, port, page).await?;
    let mut ws = connect(&page.socket).await?;
    let result = scripts(&mut ws, root).await;
    let _ = ws.send(Message::text(r#"{"id":2,"method":"Debugger.disable"}"#)).await;
    let _ = ws.close(None).await;
    result
}

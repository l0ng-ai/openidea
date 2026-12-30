//! The `openidea-plugin` URL scheme: files of plugins' web views
//! (`<plugin id>/<revision>/<path>`, see `ide_host::plugins::web`).
//!
//! Pages run in a sandboxed frame (an opaque origin), so every response allows
//! any origin to read it (module scripts and fonts are fetched in CORS mode).
//! Files of installed packages are immutable: the revision in the URL changes
//! with the package and on reload. Linked and project plugins change on disk,
//! so their files are revalidated. HTML gets a CSP of its own, in case a page navigates its frame to
//! one: still sandboxed, still no network. A page whose declaration lists
//! `frames` (API 1.16) may also embed those origins the user granted; its HTML
//! is revalidated, since the grants can change while the revision stays.
//!
//! [`FRAME_HOST_PATH`] is the page that the `html` bodies plugin code renders are
//! written into. A `srcdoc` frame would inherit the workbench's CSP, whose
//! `script-src` blocks the inline scripts of those bodies; a page of this scheme
//! has only the policy of its own response.

use crate::state::AppState;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

pub const SCHEME: &str = "openidea-plugin";

/// What a page loaded from the scheme may do: its own files, nothing else.
const HTML_CSP: &str = "sandbox allow-scripts; default-src 'none'; \
    script-src openidea-plugin: http://openidea-plugin.localhost 'unsafe-inline' 'wasm-unsafe-eval'; \
    style-src openidea-plugin: http://openidea-plugin.localhost 'unsafe-inline'; \
    img-src openidea-plugin: http://openidea-plugin.localhost data: blob:; \
    font-src openidea-plugin: http://openidea-plugin.localhost data:; \
    media-src openidea-plugin: http://openidea-plugin.localhost data: blob:; \
    connect-src openidea-plugin: http://openidea-plugin.localhost data: blob:; \
    form-action 'none'";

/// CSP for JavaScript assets (including Dedicated Workers spawned by plugin views):
/// no external network access.
const WORKER_SCRIPT_CSP: &str = "default-src 'none'; \
    script-src openidea-plugin: http://openidea-plugin.localhost 'wasm-unsafe-eval'; \
    connect-src openidea-plugin: http://openidea-plugin.localhost data: blob:";

/// CSP for non-HTML, non-script assets (including SVG): prevents direct frame navigation
/// to a bundled `.svg` from executing scripts or making network requests.
const ASSET_CSP: &str = "sandbox; default-src 'none'";

/// [`HTML_CSP`], with a `frame-src` of `frames` when the page declares some.
fn html_csp(frames: Option<&[String]>) -> String {
    match frames {
        None => HTML_CSP.to_owned(),
        Some([]) => format!("{HTML_CSP}; frame-src 'none'"),
        Some(origins) => format!("{HTML_CSP}; frame-src {}", origins.join(" ")),
    }
}

/// The host page of `html` bodies: it tells the workbench it is ready and writes
/// the document it gets back (`frameDocument` in src/features/plugins/views/frame.ts).
pub const FRAME_HOST_PATH: &str = ".frame";

/// The policy of rendered `html` bodies (`FRAME_CSP` in frame.ts), sandboxed as their frame is.
const FRAME_HOST_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; \
    style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";

/// The host page of sandboxed MDX previews (`MDX_FRAME_HOST_PATH` / `MDX_FRAME_CSP` in
/// src/platform/sandboxFrame.ts), adding `blob:` for local workspace media streams without
/// widening plugin view pages.
pub const MDX_FRAME_HOST_PATH: &str = ".mdx-frame";

const MDX_FRAME_HOST_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; \
    style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

#[cfg(not(debug_assertions))]
const FRAME_HOST: &str = r#"<!doctype html><meta charset="utf-8"><script>
const allowedOrigin = (o) => o === "tauri://localhost" || o === "https://tauri.localhost" || o === "http://tauri.localhost";
addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== parent || !allowedOrigin(e.origin) || !d || d.tag !== "openidea-view" || typeof d.document !== "string") return;
  document.open();
  document.write(d.document);
  document.close();
});
parent.postMessage({ tag: "openidea-view", ready: true }, "*");
</script>"#;

#[cfg(debug_assertions)]
const FRAME_HOST: &str = r#"<!doctype html><meta charset="utf-8"><script>
const allowedOrigin = (o) =>
  o === "tauri://localhost" ||
  o === "https://tauri.localhost" ||
  o === "http://tauri.localhost" ||
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== parent || !allowedOrigin(e.origin) || !d || d.tag !== "openidea-view" || typeof d.document !== "string") return;
  document.open();
  document.write(d.document);
  document.close();
});
parent.postMessage({ tag: "openidea-view", ready: true }, "*");
</script>"#;

/// `window.openidea` (one function expression taking the initial theme), the same
/// source the workbench inlines into rendered `html` bodies.
const BRIDGE: &str = include_str!("../../src/features/plugins/views/frame-bridge.js");

/// `html` with the bridge as its first script (the theme follows in a message).
fn with_bridge(html: &[u8]) -> Vec<u8> {
    let bridge = format!("<script>({})(null);</script>", BRIDGE.trim().trim_end_matches(';'));
    let text = String::from_utf8_lossy(html);
    let lower = text.to_ascii_lowercase();
    // After `<head …>` when there is one, else first.
    let at = lower
        .find("<head")
        .and_then(|i| lower[i..].find('>').map(|j| i + j + 1))
        .unwrap_or_else(|| lower.find("<html").and_then(|i| lower[i..].find('>').map(|j| i + j + 1)).unwrap_or(0));
    let mut out = String::with_capacity(text.len() + bridge.len());
    out.push_str(&text[..at]);
    out.push_str(&bridge);
    out.push_str(&text[at..]);
    out.into_bytes()
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    let path = request.uri().path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let response = match app.try_state::<AppState>() {
            Some(state) => serve(&state.plugins, &path),
            None => status(StatusCode::SERVICE_UNAVAILABLE),
        };
        responder.respond(response);
    });
}

fn frame_host_response(csp: &str) -> Response<Vec<u8>> {
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::CACHE_CONTROL, "no-cache")
        .header("X-Content-Type-Options", "nosniff")
        .body(FRAME_HOST.as_bytes().to_vec())
        .unwrap_or_else(|_| status(StatusCode::INTERNAL_SERVER_ERROR))
}

fn cache_control(immutable: bool, frames: Option<&[String]>) -> &'static str {
    if !immutable || frames.is_some() { "no-cache" } else { "public, max-age=31536000, immutable" }
}

fn serve(plugins: &ide_host::plugins::PluginHost, path: &str) -> Response<Vec<u8>> {
    let decoded = percent_encoding::percent_decode_str(path.trim_start_matches('/')).decode_utf8_lossy();
    if decoded == FRAME_HOST_PATH {
        return frame_host_response(FRAME_HOST_CSP);
    }
    if decoded == MDX_FRAME_HOST_PATH {
        return frame_host_response(MDX_FRAME_HOST_CSP);
    }
    let Some((plugin, rest)) = decoded.split_once('/') else { return status(StatusCode::NOT_FOUND) };
    match plugins.web_file(plugin, rest) {
        Ok(file) => {
            let cache = cache_control(file.immutable, file.frames.as_deref());
            let mut response = Response::builder()
                .header(header::CONTENT_TYPE, file.mime)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, cache)
                .header("X-Content-Type-Options", "nosniff");
            let mut body = file.bytes;
            if file.mime.starts_with("text/html") {
                response = response.header(header::CONTENT_SECURITY_POLICY, html_csp(file.frames.as_deref()));
                body = with_bridge(&body);
            } else if file.mime.starts_with("text/javascript") || file.mime.starts_with("application/javascript") {
                response = response.header(header::CONTENT_SECURITY_POLICY, WORKER_SCRIPT_CSP);
            } else {
                response = response.header(header::CONTENT_SECURITY_POLICY, ASSET_CSP);
            }
            response.body(body).unwrap_or_else(|_| status(StatusCode::INTERNAL_SERVER_ERROR))
        }
        Err(e) => {
            tracing::debug!("{SCHEME}: {path}: {}", e.message);
            status(match e.kind {
                ide_core::error::ErrorKind::Unavailable => StatusCode::FORBIDDEN,
                ide_core::error::ErrorKind::InvalidInput => StatusCode::BAD_REQUEST,
                _ => StatusCode::NOT_FOUND,
            })
        }
    }
}

fn status(code: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(code)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Vec::new())
        .expect("a status response")
}

/// The loopback server that serves a web view while it is in a detached window on Windows.
///
/// WebView2 does not raise `WebResourceRequested` for the subresources of a
/// cross-origin iframe inside a window created by `window.open()`: a page
/// served from this scheme cannot load its scripts and styles there. A view
/// in Float/Window is therefore served from a normal HTTP server on
/// `127.0.0.1`, behind one unguessable token for each detached frame.
static LOOPBACK: OnceLock<Option<Arc<Loopback>>> = OnceLock::new();

struct Loopback {
    port: u16,
    grants: Mutex<HashMap<String, ViewGrant>>,
}

/// What a token may be used for.
#[derive(Clone)]
struct ViewGrant {
    /// The label of the workbench window showing the view, and the view's key in that window. The same
    /// view can be open in several windows and panes; each has a token of its own.
    window: String,
    frame: String,
    plugin_id: String,
    view: String,
    /// `<plugin>/<revision>/<web dir>/`: every path served for the token starts with it.
    root: String,
}

impl Loopback {
    fn grants(&self) -> std::sync::MutexGuard<'_, HashMap<String, ViewGrant>> {
        self.grants.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Reuses the frame's token while its page is unchanged; otherwise gives it a new one.
    fn grant(&self, window: &str, frame: &str, plugin_id: &str, view: &str, page_path: &str) -> Option<String> {
        let root = page_root(page_path)?;
        let mut grants = self.grants();
        let of_frame = |grant: &ViewGrant| grant.window == window && grant.frame == frame;
        let existing = grants
            .iter()
            .find(|(_, grant)| {
                of_frame(grant) && grant.plugin_id == plugin_id && grant.view == view && grant.root == root
            })
            .map(|(token, _)| token.clone());
        let token = existing.unwrap_or_else(|| {
            grants.retain(|_, grant| !of_frame(grant));
            let token = uuid::Uuid::new_v4().simple().to_string();
            grants.insert(
                token.clone(),
                ViewGrant {
                    window: window.to_owned(),
                    frame: frame.to_owned(),
                    plugin_id: plugin_id.to_owned(),
                    view: view.to_owned(),
                    root,
                },
            );
            token
        });
        tauri::Url::parse(&format!("http://127.0.0.1:{}/{token}/{page_path}", self.port))
            .ok()
            .map(|url| url.to_string())
    }
}

/// The directory of a page, with a trailing `/`: what the page can load.
fn page_root(page_path: &str) -> Option<String> {
    page_path.rsplit_once('/').map(|(dir, _)| format!("{dir}/"))
}

/// The loopback URL of a web view page for a detached `frame` of `window`, if the server started.
pub fn loopback_url(
    plugins: &Arc<ide_host::plugins::PluginHost>,
    window: &str,
    frame: &str,
    plugin_id: &str,
    view: &str,
    page_path: &str,
) -> Option<String> {
    let loopback = LOOPBACK.get_or_init(|| match start_loopback(plugins.clone()) {
        Ok(loopback) => Some(loopback),
        Err(e) => {
            tracing::warn!("cannot start the plugin web loopback server: {e}");
            None
        }
    });
    loopback.as_ref()?.grant(window, frame, plugin_id, view, page_path)
}

/// Revokes the token of a frame that was docked or closed.
pub fn release_frame(window: &str, frame: &str) {
    if let Some(Some(loopback)) = LOOPBACK.get() {
        loopback.grants().retain(|_, grant| !(grant.window == window && grant.frame == frame));
    }
}

/// Revokes the tokens of a closed window: its views had no chance to do it.
pub fn forget_window(window: &str) {
    if let Some(Some(loopback)) = LOOPBACK.get() {
        loopback.grants().retain(|_, grant| grant.window != window);
    }
}

fn start_loopback(plugins: Arc<ide_host::plugins::PluginHost>) -> std::io::Result<Arc<Loopback>> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let loopback = Arc::new(Loopback { port: listener.local_addr()?.port(), grants: Mutex::new(HashMap::new()) });
    let serving = Arc::clone(&loopback);
    std::thread::Builder::new().name("openidea-plugin-web".into()).spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let plugins = plugins.clone();
            let loopback = Arc::clone(&serving);
            std::thread::spawn(move || {
                if let Err(e) = serve_loopback(stream, &plugins, &loopback) {
                    tracing::debug!("plugin web loopback: {e}");
                }
            });
        }
    })?;
    Ok(loopback)
}

/// One GET on the loopback server: `/<token>/<plugin>/<revision>/<file>`.
fn serve_loopback(
    mut stream: TcpStream,
    plugins: &ide_host::plugins::PluginHost,
    loopback: &Loopback,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut head = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while head.len() <= 16 * 1024 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        head.extend_from_slice(&chunk[..n]);
    }
    let request = String::from_utf8_lossy(&head);
    let mut request_line = request.lines().next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default();
    let target = request_line.next().unwrap_or_default();
    let target = target.split('?').next().unwrap_or_default();
    let host = request
        .lines()
        .skip(1)
        .take_while(|line| !line.is_empty())
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("host").then(|| value.trim().to_ascii_lowercase())
        })
        .unwrap_or_default();
    let response = match method {
        "GET" if host == format!("127.0.0.1:{}", loopback.port) => {
            loopback_response(plugins, loopback, target).unwrap_or_else(|| status(StatusCode::NOT_FOUND))
        }
        "GET" => status(StatusCode::FORBIDDEN),
        _ => status(StatusCode::METHOD_NOT_ALLOWED),
    };
    let code = response.status();
    let mut reply = format!("HTTP/1.1 {} {}\r\n", code.as_u16(), code.canonical_reason().unwrap_or_default());
    for (name, value) in response.headers() {
        if let Ok(value) = value.to_str() {
            reply.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    reply.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", response.body().len()));
    stream.write_all(reply.as_bytes())?;
    stream.write_all(response.body())?;
    stream.flush()
}

/// What `serve` would answer for the view a token was issued to, and nothing else.
fn loopback_response(
    plugins: &ide_host::plugins::PluginHost,
    loopback: &Loopback,
    target: &str,
) -> Option<Response<Vec<u8>>> {
    let (token, path) = target.strip_prefix('/')?.split_once('/')?;
    let grant = loopback.grants().get(token)?.clone();
    // The same resolver validates the plugin, its live revision and the path; the
    // view's current page bounds what this token may serve.
    let current = plugins.web_page(&grant.plugin_id, &grant.view).ok()?;
    let decoded = percent_encoding::percent_decode_str(path).decode_utf8_lossy();
    if page_root(&current.path)? != grant.root || !decoded.starts_with(&grant.root) {
        return None;
    }
    let source = format!("http://127.0.0.1:{}/{token}/", loopback.port);
    Some(with_http_origin(serve(plugins, path), &source))
}

/// The page came from HTTP, not the scheme: point its CSP at the server's path for the view.
fn with_http_origin(mut response: Response<Vec<u8>>, source: &str) -> Response<Vec<u8>> {
    const SCHEME_ORIGINS: &str = "openidea-plugin: http://openidea-plugin.localhost";
    if let Some(csp) = response.headers().get("content-security-policy").and_then(|v| v.to_str().ok()) {
        let csp = csp.replace(SCHEME_ORIGINS, source);
        if let Ok(value) = header::HeaderValue::from_str(&csp) {
            response.headers_mut().insert("content-security-policy", value);
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_is_the_first_script() {
        let out = String::from_utf8(with_bridge(b"<!doctype html><html><HEAD lang=x><script>app()</script>")).unwrap();
        let bridge = out.find("window.openidea").unwrap();
        assert!(out.find("<HEAD lang=x>").unwrap() < bridge && bridge < out.find("app()").unwrap(), "{out}");
        assert!(out.contains("})(null);</script>"), "{out}");
        let bare = String::from_utf8(with_bridge(b"<p>x</p>")).unwrap();
        assert!(bare.starts_with("<script>(") && bare.ends_with("<p>x</p>"));
    }

    #[test]
    fn declared_frames_extend_only_frame_src() {
        assert_eq!(html_csp(None), HTML_CSP);
        assert!(!HTML_CSP.contains("frame-src"));
        assert_eq!(html_csp(Some(&[])), format!("{HTML_CSP}; frame-src 'none'"));
        let origins = ["https://example.com".to_owned(), "http://localhost:5173".to_owned()];
        let csp = html_csp(Some(&origins));
        assert_eq!(csp.strip_prefix(HTML_CSP).unwrap(), "; frame-src https://example.com http://localhost:5173");
        assert!(csp.starts_with("sandbox allow-scripts; default-src 'none';"), "{csp}");
    }

    #[test]
    fn the_frame_host_follows_the_workbench_frame() {
        let frame = include_str!("../../src/features/plugins/views/frame.ts");
        let sandbox = include_str!("../../src/platform/sandboxFrame.ts");
        let csp = frame.split("FRAME_CSP =").nth(1).and_then(|s| s.split('"').nth(1)).unwrap();
        assert_eq!(FRAME_HOST_CSP.strip_prefix("sandbox allow-scripts; ").unwrap(), csp);
        assert!(!FRAME_HOST_CSP.contains("blob:"), "plugin frame host must not allow blob: {FRAME_HOST_CSP}");
        assert!(frame.contains("FRAME_TAG = SANDBOX_FRAME_TAG"), "frame.ts must use the shared sandbox frame tag");
        let tag = sandbox.split("SANDBOX_FRAME_TAG =").nth(1).and_then(|s| s.split('"').nth(1)).unwrap();
        assert!(FRAME_HOST.contains(&format!("d.tag !== \"{tag}\"")), "{FRAME_HOST}");
        assert!(frame.contains(&format!("FRAME_HOST_PATH = \"{FRAME_HOST_PATH}\"")));
    }

    #[test]
    fn mutable_and_frame_pages_disable_immutable_caching() {
        assert_eq!(cache_control(true, None), "public, max-age=31536000, immutable");
        assert_eq!(cache_control(false, None), "no-cache");
        assert_eq!(cache_control(true, Some(&[])), "no-cache");
        assert_eq!(cache_control(false, Some(&[])), "no-cache");
    }

    #[test]
    fn the_mdx_frame_host_follows_sandbox_frame() {
        let sandbox = include_str!("../../src/platform/sandboxFrame.ts");
        let csp = sandbox.split("MDX_FRAME_CSP =").nth(1).and_then(|s| s.split('"').nth(1)).unwrap();
        assert_eq!(MDX_FRAME_HOST_CSP.strip_prefix("sandbox allow-scripts; ").unwrap(), csp);
        let tag = sandbox.split("SANDBOX_FRAME_TAG =").nth(1).and_then(|s| s.split('"').nth(1)).unwrap();
        assert!(FRAME_HOST.contains(&format!("d.tag !== \"{tag}\"")), "{FRAME_HOST}");
        assert!(sandbox.contains(&format!("MDX_FRAME_HOST_PATH = \"{MDX_FRAME_HOST_PATH}\"")));
        assert!(FRAME_HOST.contains("allowedOrigin(e.origin)"), "FRAME_HOST must validate e.origin");
    }

    #[test]
    fn non_html_assets_and_scripts_have_network_free_csp() {
        assert!(ASSET_CSP.contains("sandbox") && !ASSET_CSP.contains("allow-scripts"));
        assert!(ASSET_CSP.contains("default-src 'none'"));
        assert!(WORKER_SCRIPT_CSP.contains("default-src 'none'"));
        assert!(!WORKER_SCRIPT_CSP.contains("https:"));
    }

    fn http_get(port: u16, path: &str, host: &str) -> String {
        use std::io::{Read, Write};
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect");
        write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).unwrap();
        String::from_utf8_lossy(&out).into_owned()
    }

    #[test]
    fn loopback_serves_only_the_detached_view_with_its_token() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Arc::new(
            ide_host::plugins::PluginHost::new(
                tmp.path().join("plugins"),
                Arc::new(|_: Option<&str>, _: ide_host::plugins::PluginEvent| {}),
                ide_plugin::Limits { timeout: Duration::from_secs(5), ..Default::default() },
            )
            .unwrap(),
        );
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../crates/ide-plugin/tests/fixtures/web-tabs");
        host.install_from_dir(&fixture, &ide_host::plugins::Consent::all()).unwrap();
        let page = host.web_page("test.web-tabs", "conversation").unwrap();

        let open = |window: &str, frame: &str| {
            loopback_url(&host, window, frame, "test.web-tabs", "conversation", &page.path).expect("loopback URL")
        };
        let url = open("main", "1");
        let parsed = tauri::Url::parse(&url).unwrap();
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        let port = parsed.port().unwrap();
        let host_header = format!("127.0.0.1:{port}");
        let path = parsed.path().to_owned();
        let token = path.split('/').nth(1).unwrap();

        let html = http_get(port, &path, &host_header);
        assert!(html.starts_with("HTTP/1.1 200 OK"), "{html}");
        assert!(html.contains("text/html"), "{html}");
        assert!(html.contains("window.openidea"), "{html}");
        assert!(html.contains(&format!("http://127.0.0.1:{port}/{token}/")), "{html}");
        assert!(!html.contains("127.0.0.1:*"), "{html}");
        assert!(!html.contains("openidea-plugin.localhost"), "{html}");

        let dir = path.rsplit_once('/').unwrap().0;
        let svg = http_get(port, &format!("{dir}/icons/brand.svg"), &host_header);
        assert!(svg.starts_with("HTTP/1.1 200 OK"), "{svg}");
        assert!(svg.contains("image/svg+xml"), "{svg}");

        let wrong_token = http_get(port, &format!("/not-the-token/{}", page.path), &host_header);
        assert!(wrong_token.starts_with("HTTP/1.1 404"), "{wrong_token}");

        let wrong_host = http_get(port, &path, &format!("localhost:{port}"));
        assert!(wrong_host.starts_with("HTTP/1.1 403"), "{wrong_host}");

        let revision = page.path.split('/').nth(1).unwrap();
        let escape = format!("/{token}/test.web-tabs/{revision}/web/../../Cargo.toml");
        let outside = http_get(port, &escape, &host_header);
        assert!(!outside.starts_with("HTTP/1.1 200"), "{outside}");

        // An encoded path is the same path.
        let encoded = http_get(port, &path.replace("/web/", "/%77eb/"), &host_header);
        assert!(encoded.starts_with("HTTP/1.1 200"), "{encoded}");

        // The same view in another pane or window has a token of its own.
        let (pane, window) = (open("main", "2"), open("other", "1"));
        assert!(url != pane && url != window && pane != window);
        assert_eq!(open("main", "1"), url, "asking again must not reload the page");
        let status = |url: &str| {
            let path = tauri::Url::parse(url).unwrap().path().to_owned();
            http_get(port, &path, &host_header).split_whitespace().nth(1).unwrap().to_owned()
        };
        release_frame("main", "2");
        assert_eq!([status(&url), status(&pane), status(&window)], ["200", "404", "200"]);
        forget_window("other");
        assert_eq!([status(&url), status(&window)], ["200", "404"]);

        release_frame("main", "1");
        let revoked = http_get(port, &path, &host_header);
        assert!(revoked.starts_with("HTTP/1.1 404"), "{revoked}");

        let fresh = open("main", "1");
        assert_ne!(fresh, url);
        let fresh_path = tauri::Url::parse(&fresh).unwrap().path().to_owned();
        assert!(http_get(port, &fresh_path, &host_header).starts_with("HTTP/1.1 200"));

        host.set_enabled("test.web-tabs", false).unwrap();
        let unloaded = http_get(port, &fresh_path, &host_header);
        assert!(!unloaded.starts_with("HTTP/1.1 200"), "{unloaded}");
    }
}

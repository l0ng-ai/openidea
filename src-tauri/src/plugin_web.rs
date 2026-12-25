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
}

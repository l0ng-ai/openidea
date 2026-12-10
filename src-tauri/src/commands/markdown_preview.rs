use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use serde::Deserialize;
#[cfg(target_os = "macos")]
use serde_json::Value;
use specta::Type;
use tauri::WebviewWindow;

const PREFIX: &str = "markdown-preview-";
#[cfg(target_os = "macos")]
const MAX_PREVIEW_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;

pub fn preview_parent(label: &str) -> Option<&str> {
    let tail = label.strip_prefix(PREFIX)?;
    let (parent, id) = tail.strip_suffix("-mermaid").unwrap_or(tail).rsplit_once('-')?;
    valid_id(id).then_some(parent).filter(|parent| !parent.is_empty())
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn is_preview(label: &str) -> bool {
    preview_parent(label).is_some()
}

#[derive(Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "IPC schema is exported on every platform"))]
pub enum MarkdownPreviewRequest {
    Open { width: f64, height: f64, background: Option<String> },
    Place { x: f64, y: f64, width: f64, height: f64 },
    Hide,
    Update { payload: String },
    Close,
    Report { payload: String },
    Draw { payload: String },
    Drawing { payload: String },
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn markdown_preview(caller: WebviewWindow, id: String, request: MarkdownPreviewRequest) -> IdeResult<()> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSWindow, NSWindowOrderingMode};
        use objc2_foundation::{NSPoint, NSRect, NSSize};
        use tauri::Manager;

        if !valid_id(&id) {
            return Err(IdeError::invalid("invalid Markdown preview ID"));
        }
        let parent_label = preview_parent(caller.label()).unwrap_or(caller.label());
        let label = format!("{PREFIX}{parent_label}-{id}");
        let native_error = |error: tauri::Error| IdeError::unavailable(error.to_string());

        let renderer_label = format!("{label}-mermaid");
        let app = caller.app_handle();
        match &request {
            MarkdownPreviewRequest::Draw { payload } => {
                if caller.label() != label || payload.len() > 2 * 1024 * 1024 {
                    return Err(IdeError::invalid("invalid Mermaid render request"));
                }
                let data = decode(payload)?;
                if let Some(renderer) = app.get_webview_window(&renderer_label) {
                    return renderer.eval(format!("globalThis.openideaDrawMermaid?.({data})")).map_err(native_error);
                }
                let init =
                    format!("globalThis.openideaMarkdownRendererId = '{id}'; globalThis.openideaFirstMermaid = {data}");
                preview_builder(&caller, renderer_label, init)?
                    .focusable(false)
                    .inner_size(1., 1.)
                    .build()
                    .map_err(native_error)?;
                return Ok(());
            }
            MarkdownPreviewRequest::Drawing { payload } => {
                if caller.label() != renderer_label || payload.len() > MAX_PREVIEW_PAYLOAD_BYTES {
                    return Err(IdeError::invalid("invalid Mermaid drawing"));
                }
                let data = decode(payload)?;
                let preview = app
                    .get_webview_window(&label)
                    .ok_or_else(|| IdeError::unavailable("the Markdown preview closed"))?;
                return preview.eval(format!("globalThis.openideaMermaidDrawing?.({data})")).map_err(native_error);
            }
            _ => {}
        }

        if let MarkdownPreviewRequest::Report { payload } = request {
            if caller.label() != label || payload.len() > MAX_PREVIEW_PAYLOAD_BYTES {
                return Err(IdeError::invalid("invalid Markdown preview report"));
            }
            let data = decode(&payload)?;
            let editor = caller
                .app_handle()
                .get_webview_window(parent_label)
                .ok_or_else(|| IdeError::unavailable("the editor WebView closed"))?;
            return editor
                .eval(format!("globalThis.openideaMarkdownPreviewReport?.('{id}', {data})"))
                .map_err(native_error);
        }

        if caller.label() != parent_label {
            return Err(IdeError::invalid("only the editor can control its Markdown preview"));
        }
        let existing = caller.app_handle().get_webview_window(&label);
        match request {
            MarkdownPreviewRequest::Open { width, height, background } => {
                if existing.is_some() {
                    return Ok(());
                }
                if !width.is_finite() || !height.is_finite() || width <= 0. || height <= 0. {
                    return Err(IdeError::invalid("invalid Markdown preview size"));
                }
                let mut builder =
                    preview_builder(&caller, label, format!("globalThis.openideaMarkdownPreviewId = '{id}'"))?
                        .inner_size(width, height)
                        .accept_first_mouse(true);
                if let Some(background) = background {
                    let color = serde_json::from_value(Value::String(background))
                        .map_err(|_| IdeError::invalid("invalid Markdown preview background"))?;
                    builder = builder.background_color(color);
                }
                let preview = builder.build().map_err(native_error)?;
                set_preview_content_alpha(&preview, 0.01).map_err(native_error)
            }
            MarkdownPreviewRequest::Close => {
                if let Some(renderer) = app.get_webview_window(&renderer_label) {
                    let _ = renderer.destroy();
                }
                existing.map_or(Ok(()), |preview| preview.destroy().map_err(native_error))
            }
            MarkdownPreviewRequest::Hide => existing.map_or(Ok(()), |preview| preview.hide().map_err(native_error)),
            MarkdownPreviewRequest::Place { x, y, width, height } => {
                if ![x, y, width, height].into_iter().all(f64::is_finite)
                    || x < 0.
                    || y < 0.
                    || width <= 0.
                    || height <= 0.
                {
                    return Err(IdeError::invalid("invalid Markdown preview geometry"));
                }
                let preview = existing.ok_or_else(|| IdeError::unavailable("the Markdown preview closed"))?;
                let child = preview.clone();
                preview
                    .run_on_main_thread(move || {
                        let (Ok(child_ptr), Ok(parent_ptr)) = (child.ns_window(), caller.ns_window()) else {
                            return;
                        };
                        let (window, parent) =
                            unsafe { (&*child_ptr.cast::<NSWindow>(), &*parent_ptr.cast::<NSWindow>()) };
                        let content = parent.contentRectForFrameRect(parent.frame());
                        let frame = NSRect::new(
                            NSPoint::new(content.origin.x + x, content.origin.y + content.size.height - y - height),
                            NSSize::new(width, height),
                        );
                        window.setFrame_display(frame, false);
                        let attaching = window.parentWindow().is_none();
                        if attaching {
                            // Attaching shows the child immediately, so set its frame first.
                            unsafe { parent.addChildWindow_ordered(window, NSWindowOrderingMode::Above) };
                            if window.contentView().is_some_and(|content| content.alphaValue() < 1.) {
                                reveal_after_first_paint(&child);
                            }
                        }
                        // Tauri's show makes the preview the key window and takes focus from the editor.
                        if !window.isVisible() {
                            window.orderFront(None);
                        }
                    })
                    .map_err(native_error)
            }
            MarkdownPreviewRequest::Update { payload } => {
                if payload.len() > MAX_PREVIEW_PAYLOAD_BYTES {
                    return Err(IdeError::invalid("Markdown preview update is too large"));
                }
                let data = decode(&payload)?;
                let preview = existing.ok_or_else(|| IdeError::unavailable("the Markdown preview closed"))?;
                preview.eval(format!("globalThis.openideaReceiveMarkdownPreview?.({data})")).map_err(native_error)
            }
            MarkdownPreviewRequest::Report { .. }
            | MarkdownPreviewRequest::Draw { .. }
            | MarkdownPreviewRequest::Drawing { .. } => Err(IdeError::invalid("invalid Markdown preview request")),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (caller, id, request);
        Err(IdeError::unavailable("isolated Markdown preview is unavailable on this platform"))
    }
}

#[cfg(target_os = "macos")]
fn set_preview_content_alpha(preview: &WebviewWindow, alpha: f64) -> tauri::Result<()> {
    use objc2_app_kit::NSWindow;

    let window = preview.clone();
    preview.run_on_main_thread(move || {
        let Ok(ptr) = window.ns_window() else { return };
        let native = unsafe { &*ptr.cast::<NSWindow>() };
        // Keep the native background visible while the WebView paints underneath.
        if let Some(content) = native.contentView().filter(|content| content.alphaValue() != alpha) {
            content.setAlphaValue(alpha);
        }
    })
}

#[cfg(target_os = "macos")]
fn reveal_after_first_paint(preview: &WebviewWindow) {
    use std::time::Duration;

    use objc2::{MainThreadMarker, msg_send, sel};
    use objc2_app_kit::NSImage;
    use objc2_foundation::{NSError, NSObjectProtocol, NSPoint, NSRect, NSSize};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

    let window = preview.clone();
    tauri::async_runtime::spawn(async move {
        // Recover if WebKit never calls either completion handler.
        tokio::time::sleep(Duration::from_secs(1)).await;
        let _ = set_preview_content_alpha(&window, 1.);
    });

    let window = preview.clone();
    if let Err(error) = preview.with_webview(move |view| {
        let Some(main) = MainThreadMarker::new() else { return };
        let webview = unsafe { &*view.inner().cast::<WKWebView>() };
        if webview.respondsToSelector(sel!(_doAfterNextPresentationUpdate:)) {
            let presented = block2::RcBlock::new(move || {
                let _ = set_preview_content_alpha(&window, 1.);
            });
            // A macOS snapshot paints in software and does not wait for the live layer transaction.
            unsafe {
                let _: () = msg_send![webview, _doAfterNextPresentationUpdate: &*presented];
            }
            return;
        }
        let painted = block2::RcBlock::new(move |_: *mut NSImage, _: *mut NSError| {
            let window = window.clone();
            // Snapshot completion precedes the window server presenting the updated layer.
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let _ = set_preview_content_alpha(&window, 1.);
            });
        });
        // A one-point software snapshot is enough to finish layout for the fallback
        unsafe {
            let config = WKSnapshotConfiguration::new(main);
            config.setRect(NSRect::new(NSPoint::new(0., 0.), NSSize::new(1., 1.)));
            webview.takeSnapshotWithConfiguration_completionHandler(Some(&config), &painted);
        }
    }) {
        tracing::warn!(%error, "could not register Markdown preview paint callback");
    }
}

#[cfg(target_os = "macos")]
fn decode(payload: &str) -> IdeResult<Value> {
    serde_json::from_str(payload).map_err(|error| IdeError::invalid(error.to_string()))
}

#[cfg(target_os = "macos")]
fn preview_builder(
    caller: &WebviewWindow,
    label: String,
    init: String,
) -> IdeResult<tauri::WebviewWindowBuilder<'_, tauri::Wry, tauri::AppHandle>> {
    use tauri::webview::NewWindowResponse;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    let origin = caller.url().map_err(|error| IdeError::unavailable(error.to_string()))?;
    Ok(WebviewWindowBuilder::new(caller.app_handle(), label, WebviewUrl::App("index.html".into()))
        .title("Markdown Preview")
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .incognito(true)
        .disable_drag_drop_handler()
        .initialization_script(init)
        .on_navigation(move |url| allows_preview_navigation(&origin, url))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false))
}

#[cfg(target_os = "macos")]
fn allows_preview_navigation(origin: &tauri::Url, url: &tauri::Url) -> bool {
    if url.scheme() == crate::plugin_web::SCHEME {
        return url.host_str() == Some("localhost")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path().strip_prefix('/') == Some(crate::plugin_web::MDX_FRAME_HOST_PATH);
    }
    url.scheme() == origin.scheme()
        && url.host_str() == origin.host_str()
        && url.port() == origin.port()
        && matches!(url.path(), "" | "/" | "/index.html")
}

ide_command::desktop_domain!(markdown_preview);

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::allows_preview_navigation;
    use tauri::Url;

    #[test]
    fn preview_navigation_accepts_the_packaged_root_and_keeps_other_paths_blocked() {
        let origin = Url::parse("tauri://localhost").unwrap();
        for (url, expected) in [
            ("tauri://localhost", true),
            ("tauri://localhost/", true),
            ("tauri://localhost/index.html", true),
            ("tauri://localhost/other.html", false),
            ("tauri://other", false),
            ("tauri://localhost:8080", false),
            ("http://localhost/", false),
            ("openidea-plugin://localhost/.mdx-frame", true),
            ("openidea-plugin://localhost/.frame", false),
            ("openidea-plugin://localhost/plugin/index.html", false),
            ("openidea-plugin://other/.mdx-frame", false),
            ("openidea-plugin://localhost/.mdx-frame?source=other", false),
        ] {
            assert_eq!(allows_preview_navigation(&origin, &Url::parse(url).unwrap()), expected, "{url}");
        }
    }
}

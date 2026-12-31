//! The OS clipboard's file list, so the project view and the file manager exchange files.

use ide_command::desktop_command;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use ide_core::IdeError;
use ide_core::IdeResult;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use ide_host::ops::blocking;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

/// Writes text locally, without WebView user-activation requirements.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_write_text(app: AppHandle, window: WebviewWindow, text: String) -> IdeResult<()> {
    #[cfg(windows)]
    let owner = window.hwnd().map_err(|error| ide_core::IdeError::internal(error.to_string()))?.0 as usize;
    #[cfg(not(windows))]
    let owner = {
        let _ = window;
        0
    };
    with_clipboard(app, move || ide_clipboard::set_text(&text, owner).map_err(ide_core::IdeError::from)).await
}

/// Copies image pixels to this computer's clipboard, including from remote project windows.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_write_image(app: AppHandle, window: WebviewWindow, png: String) -> IdeResult<()> {
    use base64::Engine;
    if png.len() > 90 * 1024 * 1024 {
        return Err(ide_core::IdeError::invalid("Clipboard image is too large"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png)
        .map_err(|_| ide_core::IdeError::invalid("Invalid clipboard image"))?;
    #[cfg(windows)]
    let owner = window.hwnd().map_err(|error| ide_core::IdeError::internal(error.to_string()))?.0 as usize;
    #[cfg(not(windows))]
    let owner = {
        let _ = window;
        0
    };
    with_clipboard(app, move || ide_clipboard::set_png(&bytes, owner).map_err(ide_core::IdeError::from)).await
}

/// The clipboard's plain text, read natively as [`clipboard_write_text`] writes it: a Paste
/// from a menu has no paste event, and WebKitGTK gives `navigator.clipboard.readText()` no
/// text there (#3041); WebView2 asks the user before letting the page read it.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_text(app: AppHandle) -> IdeResult<Option<String>> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let sender = std::cell::Cell::new(Some(tx));
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_text(move |_, text| {
                if let Some(sender) = sender.take() {
                    let _ = sender.send(text.map(|t| t.to_string()));
                }
            });
        })
        .map_err(|error| IdeError::internal(format!("Cannot dispatch clipboard access to the main thread: {error}")))?;
        Ok(rx.await.ok().flatten())
    }
    #[cfg(not(target_os = "linux"))]
    {
        with_clipboard(app, || Ok(ide_clipboard::text())).await
    }
}

/// Whether the clipboard offers plain text, without requesting its contents on focus.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_has_text(app: AppHandle) -> IdeResult<bool> {
    with_clipboard(app, || Ok(ide_clipboard::has_text())).await
}

/// A number that changes whenever the clipboard does, without requesting its contents: an owner
/// that does not answer blocks a read on macOS (#10098). None on Linux, which has no such number.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_change_count(app: AppHandle) -> IdeResult<Option<u32>> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        Ok(None)
    }
    #[cfg(not(target_os = "linux"))]
    {
        with_clipboard(app, || Ok(Some(ide_clipboard::change_count()))).await
    }
}

/// Absolute paths on the clipboard, empty when it holds no file list.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_file_list(app: AppHandle) -> IdeResult<Vec<String>> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            ide_clipboard::request_files(move |paths| {
                let _ = tx.send(paths);
            })
        })
        .map_err(|error| IdeError::internal(format!("Cannot dispatch clipboard access to the main thread: {error}")))?;
        Ok(rx.await.unwrap_or_default().iter().map(|p| slash(p)).collect())
    }
    #[cfg(not(target_os = "linux"))]
    {
        with_clipboard(app, || Ok(ide_clipboard::files()?.iter().map(|p| slash(p)).collect())).await
    }
}

/// Whether the clipboard holds files: cheap, for the Paste item's enabled state.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn clipboard_has_files() -> bool {
    // Synchronous Tauri commands run on the main thread, as macOS requires.
    ide_clipboard::has_files()
}

/// Replaces the clipboard with `paths`, so Explorer can paste them. Best-effort:
/// false when the clipboard stayed busy; the caller keeps working either way.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_set_file_list(app: AppHandle, paths: Vec<PathBuf>) -> IdeResult<bool> {
    with_clipboard(app, move || Ok(ide_clipboard::set_files(&paths))).await
}

/// Whether the clipboard holds an image (a screenshot): cheap, for the Paste item's
/// enabled state.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn clipboard_has_image() -> bool {
    // Synchronous Tauri commands run on the main thread, as macOS and GTK require.
    ide_clipboard::has_image()
}

/// The clipboard's image as a PNG data URL: for a paste whose event carried no files
/// (WebKitGTK leaves `clipboardData` empty for a raw image, a screenshot), and for
/// the project view's Paste, which has no paste event. None when it holds no image.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn clipboard_image(app: AppHandle) -> IdeResult<Option<String>> {
    use base64::Engine;
    let data_url =
        |bytes: Vec<u8>| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let sender = std::cell::Cell::new(Some(tx));
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_image(move |_, pixbuf| {
                let png = pixbuf.and_then(|image| image.save_to_bufferv("png", &[]).ok());
                if let Some(sender) = sender.take() {
                    let _ = sender.send(png);
                }
            });
        })
        .map_err(|error| {
            ide_core::IdeError::internal(format!("Cannot dispatch clipboard access to the main thread: {error}"))
        })?;
        Ok(rx.await.ok().flatten().map(data_url))
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(with_clipboard(app, || Ok(ide_clipboard::png())).await?.map(data_url))
    }
}

/// AppKit and WebKit share the general pasteboard, so a worker-side mutex cannot
/// protect its type cache. Await the main thread without blocking a command thread.
async fn with_clipboard<T: Send + 'static>(
    app: AppHandle,
    f: impl FnOnce() -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(f());
        })
        .map_err(|error| IdeError::internal(format!("Cannot dispatch clipboard access to the main thread: {error}")))?;
        rx.await.map_err(|error| IdeError::internal(format!("Clipboard main-thread task was dropped: {error}")))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = app;
        blocking(f).await
    }
}

/// Paths cross the IPC boundary `/`-separated, as every other backend path does.
fn slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

ide_command::desktop_domain!(
    clipboard_change_count,
    clipboard_file_list,
    clipboard_has_files,
    clipboard_has_image,
    clipboard_has_text,
    clipboard_image,
    clipboard_set_file_list,
    clipboard_text,
    clipboard_write_text,
    clipboard_write_image,
);

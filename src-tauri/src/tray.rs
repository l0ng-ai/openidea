//! Tray icon shown while the app keeps running in the background (no project windows open).
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Manager};

const TRAY_ID: &str = "openidea";

/// Shows the tray icon while background mode is active (any window-closing policy that
/// keeps the host alive: automations, the web server), hides it otherwise. Safe to call
/// often. `keep_alive` already folds in the web server on last-window-close, so no
/// separate `is_running` check is needed: while windows exist the tray stays hidden.
pub fn sync(app: &AppHandle) {
    let Some(state) = app.try_state::<crate::windows::WindowsState>() else { return };
    let background = !state.quitting()
        && crate::windows::project_window_labels(app).is_empty()
        && state.keep_alive.load(std::sync::atomic::Ordering::SeqCst);
    match app.tray_by_id(TRAY_ID) {
        Some(tray) => {
            let _ = tray.set_visible(background);
        }
        None if background => {
            let _ = build(app);
        }
        None => {}
    }
}

fn build(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "tray-open", "Open OpenIDEA", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit OpenIDEA", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut builder =
        TrayIconBuilder::with_id(TRAY_ID).menu(&menu).on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => open_app(app),
            "tray-quit" => crate::windows::start_quit(app),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        // Menu bar convention: monochrome glyph adapting to light and dark mode.
        #[cfg(target_os = "macos")]
        {
            builder = builder.icon_templated(icon.clone());
        }
        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.icon(icon.clone());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Left click opens the app; the menu stays on the right click. macOS shows the menu
        // on click already, so it keeps the default.
        builder = builder.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                open_app(tray.app_handle());
            }
        });
    }
    builder.build(app)?;
    Ok(())
}

/// Brings a project window back to the front, or starts a new one when none is left.
fn open_app(app: &AppHandle) {
    if let Some(label) = crate::windows::project_window_labels(app).last()
        && let Some(window) = app.get_webview_window(label)
    {
        crate::windows::focus(&window);
        return;
    }
    crate::windows::spawn_window(app, None);
}

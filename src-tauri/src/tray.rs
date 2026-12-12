//! Tray icon shown while the app keeps running in the background (no project windows open).
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Manager};

const TRAY_ID: &str = "openidea";

/// A `tray.*` catalog label for `locale`, falling back to the English text the key carries.
/// The tray can appear before any webview exists, so the catalog files are compiled in (the
/// native menu reads the same files) and the locale comes from the appearance settings.
fn tray_label(locale: &str, key: &str) -> String {
    let catalogs: &[(&str, &str)] = &[
        ("en", include_str!("../../src/platform/locales/en.json")),
        ("zh", include_str!("../../src/platform/locales/zh.json")),
    ];
    for (lang, catalog) in catalogs {
        if !locale.starts_with(lang) {
            continue;
        }
        if let Ok(map) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(catalog)
            && let Some(label) = map.get(key).and_then(|v| v.as_str())
        {
            return label.to_owned();
        }
    }
    // Other locales keep the English text until a translator adds the key, so an unknown
    // locale never shows a raw key.
    serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(catalogs[0].1)
        .ok()
        .and_then(|en| en.get(key).and_then(|v| v.as_str()).map(str::to_owned))
        .unwrap_or_else(|| key.to_owned())
}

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
    let locale = app
        .try_state::<crate::state::AppState>()
        .map(|state| state.host.global_settings.effective().appearance.locale.clone())
        .unwrap_or_default();
    let open = MenuItem::with_id(app, "tray-open", tray_label(&locale, "tray.open"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", tray_label(&locale, "tray.quit"), true, None::<&str>)?;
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

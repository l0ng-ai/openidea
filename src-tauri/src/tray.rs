//! Windows and Linux: the tray icon shown while the app keeps running without project
//! windows (the web server, local automations). macOS keeps its Dock icon instead.
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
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

/// Shows the tray icon while the app runs on without project windows (`keep_alive`), hides
/// it otherwise. Safe to call often.
pub fn sync(app: &AppHandle) {
    if cfg!(target_os = "macos") {
        return;
    }
    let Some(state) = app.try_state::<crate::windows::WindowsState>() else { return };
    let background = !state.quitting()
        && crate::windows::project_window_labels(app).is_empty()
        && state.keep_alive.load(std::sync::atomic::Ordering::SeqCst);
    match app.tray_by_id(TRAY_ID) {
        Some(tray) => {
            let _ = tray.set_visible(background);
        }
        None if background => {
            // Linux loads libappindicator at run time; a desktop without it must not take
            // the app down when the last window closes.
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(app))) {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::warn!(%error, "cannot show the tray icon"),
                Err(_) => tracing::warn!("cannot show the tray icon"),
            }
        }
        None => {}
    }
}

/// The icon chosen in Settings, else the app's own.
fn icon(app: &AppHandle) -> Option<tauri::image::Image<'_>> {
    crate::app_icon::image(app, 32).or_else(|| app.default_window_icon().cloned())
}

/// Shows a newly chosen app icon in the tray.
pub fn refresh_icon(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_icon(icon(app));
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
    if let Some(icon) = icon(app) {
        builder = builder.icon(icon);
    }
    // Left click opens the app; the menu stays on the right click.
    builder = builder.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            open_app(tray.app_handle());
        }
    });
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

//! The display the user last worked on, on Windows. The window-state plugin restores size,
//! maximized and full-screen there (`window_state_flags`), but not position, so without this
//! every project window that opens at launch, or after the last one closed, lands on the
//! primary display.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

/// A display by its physical position and size in the virtual screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Display {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

/// The connected display that is the saved one: same position and size. Displays rearranged or
/// resized since then are not matched, so the window opens on the primary display as before.
fn find(connected: &[Display], saved: Display) -> Option<usize> {
    connected.iter().position(|d| *d == saved)
}

/// The top-left corner, in the display's logical pixels, that centres a window of `size` in a
/// work area at `origin` of `area` (both logical).
fn centred(origin: (f64, f64), area: (f64, f64), size: (f64, f64)) -> (f64, f64) {
    (origin.0 + ((area.0 - size.0) / 2.0).max(0.0), origin.1 + ((area.1 - size.1) / 2.0).max(0.0))
}

/// Saved inner size in physical pixels, when the window-state file has a usable one for `label`.
/// Width or height 0 means the previous Windows flags never stored a size.
fn saved_physical_size(state: &Value, label: &str) -> Option<(u32, u32)> {
    let entry = state.get(label)?;
    let width = u32::try_from(entry.get("width")?.as_u64()?).ok()?;
    let height = u32::try_from(entry.get("height")?.as_u64()?).ok()?;
    (width > 0 && height > 0).then_some((width, height))
}

fn logical_size(physical: (u32, u32), scale: f64) -> (f64, f64) {
    let scale = if scale > 0.0 { scale } else { 1.0 };
    (f64::from(physical.0) / scale, f64::from(physical.1) / scale)
}

/// `.window-state.json` entries written while Windows skipped `SIZE` have width and height 0.
/// Restoring those would shrink the window to nothing, so fill them with the default frame.
pub(crate) fn fill_missing_sizes(path: &Path, width: u32, height: u32) {
    if width == 0 || height == 0 {
        return;
    }
    let Ok(text) = std::fs::read_to_string(path) else { return };
    let Ok(mut state) = serde_json::from_str::<Value>(&text) else { return };
    let Some(windows) = state.as_object_mut() else { return };
    let mut changed = false;
    for entry in windows.values_mut() {
        let Some(entry) = entry.as_object_mut() else { continue };
        let saved_width = entry.get("width").and_then(Value::as_u64).unwrap_or(0);
        let saved_height = entry.get("height").and_then(Value::as_u64).unwrap_or(0);
        if saved_width == 0 || saved_height == 0 {
            entry.insert("width".into(), Value::from(width));
            entry.insert("height".into(), Value::from(height));
            changed = true;
        }
    }
    if changed && let Ok(text) = serde_json::to_vec_pretty(&state) {
        let _ = std::fs::write(path, text);
    }
}

pub(crate) fn read_saved_physical_size(path: &Path, label: &str) -> Option<(u32, u32)> {
    let text = std::fs::read_to_string(path).ok()?;
    let state = serde_json::from_str::<Value>(&text).ok()?;
    saved_physical_size(&state, label)
}

#[cfg(windows)]
pub use native::{apply_saved_size, place, remember};

#[cfg(windows)]
mod native {
    use super::{Display, centred, find, logical_size, read_saved_physical_size};
    use parking_lot::Mutex;
    use std::path::PathBuf;
    use tauri::{AppHandle, Manager, Monitor, Runtime, Window, utils::config::WindowConfig};

    const FILE: &str = "last-display.json";

    /// The saved display, read from disk once.
    static SAVED: Mutex<Option<Option<Display>>> = Mutex::new(None);

    fn display(monitor: &Monitor) -> Display {
        let (position, size) = (monitor.position(), monitor.size());
        Display { x: position.x, y: position.y, width: size.width, height: size.height }
    }

    fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
        ide_host::data_dirs::config_dir(&app.config().identifier).ok().map(|dir| dir.join(FILE))
    }

    fn saved<R: Runtime>(app: &AppHandle<R>) -> Option<Display> {
        *SAVED.lock().get_or_insert_with(|| {
            let text = std::fs::read_to_string(file(app)?).ok()?;
            serde_json::from_str(&text).ok()
        })
    }

    /// Records the display a project window is on, when it is focused or moved.
    pub fn remember<R: Runtime>(window: &Window<R>) {
        if crate::windows::auxiliary_parent(window.label()).is_some() {
            return;
        }
        let Ok(Some(monitor)) = window.current_monitor() else { return };
        let now = display(&monitor);
        let app = window.app_handle();
        if saved(app) == Some(now) {
            return;
        }
        *SAVED.lock() = Some(Some(now));
        let Some(path) = file(app) else { return };
        if let Ok(text) = serde_json::to_string(&now)
            && let Err(e) = std::fs::write(&path, text)
        {
            tracing::debug!("cannot save {}: {e}", path.display());
        }
    }

    /// Restored size from the window-state file, in the logical pixels `WindowConfig` uses.
    /// Applied before placement so a centred window is centred at the size it will keep.
    pub fn apply_saved_size<R: Runtime>(app: &AppHandle<R>, config: &mut WindowConfig, scale: f64) {
        let Some(path) = ide_host::data_dirs::config_dir(&app.config().identifier)
            .ok()
            .map(|dir| dir.join(tauri_plugin_window_state::DEFAULT_FILENAME))
        else {
            return;
        };
        let Some(physical) = read_saved_physical_size(&path, &config.label) else { return };
        (config.width, config.height) = logical_size(physical, scale);
    }

    /// Where a new project window opens: the saved display when it is still connected, else the
    /// primary one. A window without a position of its own (not cascaded from another window) is
    /// centred on it. Returns the display, whose work area sizes the window.
    pub fn place<R: Runtime>(app: &AppHandle<R>, config: &mut WindowConfig) -> Option<Monitor> {
        let primary = app.primary_monitor().ok().flatten();
        if config.x.is_some() {
            if let Some(monitor) = &primary {
                apply_saved_size(app, config, monitor.scale_factor());
            }
            return primary;
        }
        let connected = app.available_monitors().unwrap_or_default();
        let displays: Vec<Display> = connected.iter().map(display).collect();
        let Some(monitor) = saved(app).and_then(|s| find(&displays, s)).map(|i| connected[i].clone()) else {
            if let Some(monitor) = &primary {
                apply_saved_size(app, config, monitor.scale_factor());
            }
            return primary;
        };
        if primary.as_ref().is_some_and(|p| display(p) == display(&monitor)) {
            apply_saved_size(app, config, monitor.scale_factor());
            return primary;
        }
        let scale = monitor.scale_factor();
        apply_saved_size(app, config, scale);
        let area = monitor.work_area();
        let origin = area.position.to_logical::<f64>(scale);
        let size = area.size.to_logical::<f64>(scale);
        let window = (config.width.min(size.width), config.height.min(size.height));
        let (x, y) = centred((origin.x, origin.y), (size.width, size.height), window);
        // tao places a logical position on the display it falls on, using that display's scale.
        config.x = Some(x);
        config.y = Some(y);
        config.center = false;
        Some(monitor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRIMARY: Display = Display { x: 0, y: 0, width: 2560, height: 1440 };
    const SECOND: Display = Display { x: 2560, y: 0, width: 1920, height: 1080 };

    #[test]
    fn finds_the_saved_display_only_while_it_is_connected_unchanged() {
        assert_eq!(find(&[PRIMARY, SECOND], SECOND), Some(1));
        assert_eq!(find(&[PRIMARY], SECOND), None);
        // Rearranged to the left of the primary display: not the saved one any more.
        assert_eq!(find(&[PRIMARY, Display { x: -1920, ..SECOND }], SECOND), None);
    }

    #[test]
    fn centres_in_the_work_area_and_keeps_a_larger_window_at_its_corner() {
        assert_eq!(centred((2560.0, 0.0), (1920.0, 1040.0), (1440.0, 900.0)), (2800.0, 70.0));
        assert_eq!(centred((2560.0, 0.0), (1280.0, 680.0), (1440.0, 900.0)), (2560.0, 0.0));
    }

    #[test]
    fn the_saved_display_round_trips_through_json() {
        let text = serde_json::to_string(&SECOND).unwrap();
        assert_eq!(serde_json::from_str::<Display>(&text).unwrap(), SECOND);
    }

    #[test]
    fn restored_size_comes_from_the_window_state_file() {
        let state = serde_json::json!({
            "main": { "width": 1600, "height": 900, "maximized": false },
            "project-2": { "width": 0, "height": 0, "maximized": true }
        });
        assert_eq!(saved_physical_size(&state, "main"), Some((1600, 900)));
        assert_eq!(saved_physical_size(&state, "project-2"), None);
        assert_eq!(saved_physical_size(&state, "missing"), None);
        assert_eq!(logical_size((1600, 900), 1.25), (1280.0, 720.0));
    }

    #[test]
    fn missing_saved_sizes_are_filled_and_real_sizes_kept() {
        let dir = std::env::temp_dir().join(format!("openidea-window-size-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(".window-state.json");
        std::fs::write(
            &path,
            r#"{
              "main": { "width": 0, "height": 0, "maximized": true },
              "project-2": { "width": 1280, "height": 720, "maximized": false }
            }"#,
        )
        .unwrap();
        fill_missing_sizes(&path, 1440, 900);
        assert_eq!(read_saved_physical_size(&path, "main"), Some((1440, 900)));
        assert_eq!(read_saved_physical_size(&path, "project-2"), Some((1280, 720)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

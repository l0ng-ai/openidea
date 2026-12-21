//! Settings › Appearance › App icon: a custom icon for the app (Dock, taskbar, windows, tray). The
//! installed app never changes. While the app is closed, a Dock tile plug-in (`dock-tile/`) shows it on
//! macOS, and this user's shortcuts and Explorer menu entries do on Windows (see `shortcuts`).
//!
//! The settings page renders the chosen SVG once; the images are stored here, so a launch shows the
//! icon before any page loads.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use ide_core::{IdeError, IdeResult};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::image::Image;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, RunEvent, Wry};

#[cfg_attr(not(windows), allow(dead_code))]
mod shortcuts;

/// Pixel sizes the settings page renders, so no size is scaled from another: Windows' 16 and 32 px
/// icons at 100–200 % scaling, and the sizes of a macOS icon.
const SIZES: [u32; 11] = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024];
const PREVIEW_SIZE: u32 = 128;

/// The custom icon as PNGs, one for each of `SIZES`.
struct Icon {
    pngs: Vec<Vec<u8>>,
    /// Windows share the native icons, so these stay loaded for the rest of the run.
    #[cfg(windows)]
    handles: parking_lot::Mutex<std::collections::HashMap<u32, isize>>,
}

struct AppIcon {
    file: PathBuf,
    icon: parking_lot::Mutex<Option<Arc<Icon>>>,
}

impl Icon {
    fn decode(images: &[String]) -> IdeResult<Self> {
        if images.len() != SIZES.len() {
            return Err(IdeError::invalid("an app icon needs one image per size"));
        }
        let invalid = |e: &dyn std::fmt::Display| IdeError::invalid(format!("app icon: {e}"));
        let mut pngs = Vec::new();
        for (data, size) in images.iter().zip(SIZES) {
            let png = STANDARD.decode(data).map_err(|e| invalid(&e))?;
            let image = Image::from_bytes(&png).map_err(|e| invalid(&e))?;
            if (image.width(), image.height()) != (size, size) {
                return Err(invalid(&format!("expected a {size} px image")));
            }
            pngs.push(png);
        }
        Ok(Self {
            pngs,
            #[cfg(windows)]
            handles: Default::default(),
        })
    }

    fn png(&self, size: u32) -> Option<&[u8]> {
        SIZES.iter().position(|s| *s == size).map(|i| self.pngs[i].as_slice())
    }

    fn image(&self, size: u32) -> Option<Image<'static>> {
        Image::from_bytes(self.png(size)?).ok()
    }
}

/// Brings this user's shortcuts and menu entries in line with `icon`, saved as an `.ico` beside `file`.
#[cfg(windows)]
fn update_shortcuts(file: &Path, icon: Option<&Icon>) {
    // Nothing was ever changed: skip reading every shortcut at each start.
    if icon.is_none() && !file.with_extension("ico").exists() {
        return;
    }
    let pngs = icon.map(|icon| {
        SIZES.into_iter().zip(&icon.pngs).filter(|(s, _)| *s <= 256).map(|(s, p)| (s, p.clone())).collect()
    });
    shortcuts::update(file.with_extension("ico"), pngs);
}

fn load(file: &Path) -> Option<Icon> {
    let text = std::fs::read(file).ok()?;
    let icon = serde_json::from_slice::<Vec<String>>(&text)
        .map_err(|e| IdeError::internal(e.to_string()))
        .and_then(|images| Icon::decode(&images));
    icon.inspect_err(|error| tracing::warn!(error = %error.message, "cannot read the custom app icon")).ok()
}

/// Replaces the stored icon; `None` deletes it. An invalid one keeps the previous icon.
fn store(file: &Path, images: Option<&[String]>) -> IdeResult<Option<Icon>> {
    let Some(images) = images else {
        return match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(None),
        };
    };
    let icon = Icon::decode(images)?;
    let dir = file.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut temporary = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut temporary, images).map_err(std::io::Error::from)?;
    temporary.persist(file).map_err(|e| e.error)?;
    Ok(Some(icon))
}

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("app-icon")
        .setup(|app, _| {
            if let Ok(config) = ide_host::data_dirs::config_dir(&app.config().identifier) {
                let file = config.join("app-icon.json");
                let icon = load(&file).map(Arc::new);
                // Again at each start: an update writes the installed icon back.
                #[cfg(windows)]
                update_shortcuts(&file, icon.as_deref());
                app.manage(AppIcon { file, icon: parking_lot::Mutex::new(icon) });
            }
            Ok(())
        })
        .on_window_ready(|window| {
            if let Some(icon) = current(window.app_handle()) {
                native::show_in_window(&window, Some(&icon));
            }
        })
        .on_event(|app, event| {
            if let RunEvent::Ready = event
                && let Some(icon) = current(app)
            {
                native::show_in_app(Some(&icon));
            }
        })
        .build()
}

fn current(app: &AppHandle) -> Option<Arc<Icon>> {
    app.try_state::<AppIcon>()?.icon.lock().clone()
}

/// The custom icon at `size` px, for the tray.
pub fn image(app: &AppHandle, size: u32) -> Option<Image<'static>> {
    current(app)?.image(size)
}

/// The custom icon as a base64 PNG for the settings page; `None` while the installed one is used.
pub fn preview(app: &AppHandle) -> Option<String> {
    current(app)?.png(PREVIEW_SIZE).map(|png| STANDARD.encode(png))
}

/// Changes the icon of the running app and of later launches; `None` goes back to the installed one.
/// Blocking.
pub fn set(app: &AppHandle, images: Option<&[String]>) -> IdeResult<()> {
    let state = app.try_state::<AppIcon>().ok_or_else(|| IdeError::unavailable("no configuration directory"))?;
    {
        let mut icon = state.icon.lock();
        *icon = store(&state.file, images)?.map(Arc::new);
        #[cfg(windows)]
        update_shortcuts(&state.file, icon.as_deref());
    }
    #[cfg(target_os = "macos")]
    native::show_in_dock_tile(&app.config().identifier);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let icon = current(&handle);
        native::show_in_app(icon.as_deref());
        for webview in handle.webview_windows().values() {
            native::show_in_window(&webview.as_ref().window(), icon.as_deref());
        }
        crate::tray::refresh_icon(&handle);
    })
    .map_err(|e| IdeError::internal(e.to_string()))
}

#[cfg(target_os = "macos")]
mod native {
    use super::Icon;
    use objc2::AnyThread;
    use objc2_app_kit::{NSApplication, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSData, NSSize};

    pub fn show_in_app(icon: Option<&Icon>) {
        let Some(main) = objc2::MainThreadMarker::new() else { return };
        let image = icon.map(|icon| {
            let image = NSImage::initWithSize(NSImage::alloc(), NSSize::new(512.0, 512.0));
            for rep in icon.pngs.iter().filter_map(|png| NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(png))) {
                image.addRepresentation(&rep);
            }
            image
        });
        // SAFETY: `nil` restores the bundle's icon (NSApplication.applicationIconImage is nullable).
        unsafe { NSApplication::sharedApplication(main).setApplicationIconImage(image.as_deref()) };
    }

    pub fn show_in_window(_window: &tauri::Window, _icon: Option<&Icon>) {}

    /// Tells the Dock tile plug-in to read the stored icon again.
    pub fn show_in_dock_tile(identifier: &str) {
        let name = objc2_foundation::NSString::from_str(&format!("{identifier}.app-icon"));
        // SAFETY: a notification without object or user info.
        unsafe {
            objc2_foundation::NSDistributedNotificationCenter::defaultCenter().postNotificationName_object(&name, None)
        };
    }
}

#[cfg(windows)]
mod native {
    use super::{Icon, SIZES};
    use windows_sys::Win32::UI::Shell::ExtractIconExW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{CreateIcon, ICON_BIG, ICON_SMALL, SendMessageW, WM_SETICON};

    pub fn show_in_app(_icon: Option<&Icon>) {}

    /// Tauri sets only the small icon; the taskbar and Alt+Tab show the big one.
    pub fn show_in_window(window: &tauri::Window, icon: Option<&Icon>) {
        let Ok(hwnd) = window.hwnd() else { return };
        let scale = window.scale_factor().unwrap_or(1.0);
        for (kind, size) in [(ICON_SMALL, 16.0), (ICON_BIG, 32.0)] {
            let size = (size * scale).round() as u32;
            let handle = match icon {
                Some(icon) => custom(icon, SIZES.into_iter().find(|s| *s >= size).unwrap_or(256)),
                None => installed(kind == ICON_BIG),
            };
            if handle != 0 {
                unsafe { SendMessageW(hwnd.0 as _, WM_SETICON, kind as usize, handle) };
            }
        }
    }

    fn custom(icon: &Icon, size: u32) -> isize {
        let mut handles = icon.handles.lock();
        if let Some(handle) = handles.get(&size) {
            return *handle;
        }
        let Some(image) = icon.image(size) else { return 0 };
        let mut pixels = image.rgba().to_vec();
        for pixel in pixels.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        // Unused with an alpha channel, but required.
        let mask = vec![0u8; pixels.len()];
        let edge = size as i32;
        let handle =
            unsafe { CreateIcon(std::ptr::null_mut(), edge, edge, 1, 32, mask.as_ptr(), pixels.as_ptr()) } as isize;
        if handle != 0 {
            handles.insert(size, handle);
        }
        handle
    }

    fn installed(big: bool) -> isize {
        static HANDLES: std::sync::OnceLock<(isize, isize)> = std::sync::OnceLock::new();
        let (large, small) = HANDLES.get_or_init(|| {
            let (mut large, mut small) = (std::ptr::null_mut(), std::ptr::null_mut());
            if let Ok(exe) = std::env::current_exe() {
                let path = windows::core::HSTRING::from(exe.as_path());
                unsafe { ExtractIconExW(path.as_ptr(), 0, &mut large, &mut small, 1) };
            }
            (large as isize, small as isize)
        });
        if big { *large } else { *small }
    }
}

#[cfg(target_os = "linux")]
mod native {
    use super::Icon;
    use tauri::Manager;

    pub fn show_in_app(_icon: Option<&Icon>) {}

    /// X11 only: on Wayland the desktop shows the launcher's icon.
    pub fn show_in_window(window: &tauri::Window, icon: Option<&Icon>) {
        let custom = icon.and_then(|icon| icon.image(256));
        if let Some(icon) = custom.or_else(|| window.app_handle().default_window_icon().cloned().map(|i| i.to_owned()))
        {
            let _ = window.set_icon(icon);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Transparent PNGs, written by hand: the app has no encoder.
    fn images() -> Vec<String> {
        SIZES.iter().map(|size| STANDARD.encode(png(*size))).collect()
    }

    fn png(size: u32) -> Vec<u8> {
        use std::io::Write;
        let mut pixels = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        pixels.write_all(&vec![0; (size * (size * 4 + 1)) as usize]).unwrap();
        let mut header = [size.to_be_bytes(), size.to_be_bytes()].concat();
        header.extend([8, 6, 0, 0, 0]);
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        for (kind, data) in [(b"IHDR", header), (b"IDAT", pixels.finish().unwrap()), (b"IEND", vec![])] {
            out.extend((data.len() as u32).to_be_bytes());
            let mut crc = flate2::Crc::new();
            crc.update(kind);
            crc.update(&data);
            out.extend(kind);
            out.extend(data);
            out.extend(crc.sum().to_be_bytes());
        }
        out
    }

    #[test]
    fn a_stored_icon_is_loaded_again_and_reset_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config/app-icon.json");
        assert!(load(&file).is_none());
        store(&file, Some(&images())).unwrap();
        let icon = load(&file).unwrap();
        assert_eq!(icon.image(32).unwrap().width(), 32);
        assert_eq!(icon.png(PREVIEW_SIZE), Some(png(PREVIEW_SIZE).as_slice()));
        for _ in 0..2 {
            assert!(store(&file, None).unwrap().is_none());
            assert!(!file.exists());
        }
    }

    #[test]
    fn a_bad_image_keeps_the_previous_icon() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app-icon.json");
        store(&file, Some(&images())).unwrap();
        let before = std::fs::read(&file).unwrap();
        let mut swapped = images();
        swapped.swap(0, 10);
        assert!(store(&file, Some(&swapped)).is_err());
        assert!(store(&file, Some(&[])).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), before);
    }

    #[test]
    fn a_damaged_file_shows_the_installed_icon() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app-icon.json");
        for text in ["", "[]", "{}", "[\"x\"]"] {
            std::fs::write(&file, text).unwrap();
            assert!(load(&file).is_none());
        }
    }
}

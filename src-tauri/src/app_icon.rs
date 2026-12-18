//! Settings › Appearance › App icon: the icon of the running app (Dock, taskbar, tray) and the copies
//! the OS reads from disk (the macOS bundle for Finder and Spotlight; Windows shortcuts and Explorer
//! menu entries). The UI renders the chosen SVGs to PNGs once per choice; they are stored here, so a
//! launch shows the icon before any page loads.
//!
//! Every choice lives in a directory named after its hash. The OS caches icons by path, so a new
//! choice is a new path and can never show a stale image.

use base64::Engine as _;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, RunEvent, Theme, WindowEvent, Wry};

/// Pixel sizes the UI renders, so no size is scaled from another: Windows' 16 and 32 px icons at
/// 100–200 % scaling, and the sizes of a macOS icon.
const SIZES: [u32; 11] = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024];
const CURRENT: &str = "current";
/// The choice last written to the bundle or the shortcuts; absent while they have their own icon.
const ON_DISK: &str = "on-disk";

/// Base64 PNGs, one for each of the sizes 16, 20, 24, 32, 40, 48, 64, 128, 256, 512 and 1024.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AppIconImages {
    pub light: Vec<String>,
    pub dark: Vec<String>,
}

#[derive(Default)]
struct Shown {
    dark: Option<bool>,
    /// Whether the running app shows a chosen icon, so the default needs no work until then.
    chosen: bool,
}

struct AppIcon {
    dir: PathBuf,
    shown: parking_lot::Mutex<Shown>,
    /// Serializes storing a choice and writing the on-disk copies.
    disk: parking_lot::Mutex<()>,
}

fn hash(key: &str) -> String {
    blake3::hash(key.as_bytes()).to_hex()[..16].to_owned()
}

/// The directory of the stored choice; `None` for the default icon.
fn current(dir: &Path) -> Option<PathBuf> {
    let name = std::fs::read_to_string(dir.join(CURRENT)).ok()?;
    let valid = name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit());
    valid.then(|| dir.join(name)).filter(|path| path.is_dir())
}

fn variant(dark: bool) -> &'static str {
    if dark { "dark" } else { "light" }
}

fn png_path(choice: &Path, dark: bool, size: u32) -> PathBuf {
    choice.join(format!("{}-{size}.png", variant(dark)))
}

fn decode(images: &[String]) -> IdeResult<Vec<(Vec<u8>, image::RgbaImage)>> {
    if images.len() != SIZES.len() {
        return Err(IdeError::invalid("an app icon needs one image per size"));
    }
    images
        .iter()
        .zip(SIZES)
        .map(|(data, size)| {
            let png = base64::engine::general_purpose::STANDARD
                .decode(data)
                .map_err(|e| IdeError::invalid(format!("app icon: {e}")))?;
            let mut reader = image::ImageReader::with_format(std::io::Cursor::new(&png), image::ImageFormat::Png);
            let mut limits = image::Limits::default();
            (limits.max_image_width, limits.max_image_height) = (Some(size), Some(size));
            reader.limits(limits);
            let pixels = reader.decode().map_err(|e| IdeError::invalid(format!("app icon: {e}")))?.into_rgba8();
            if pixels.dimensions() != (size, size) {
                return Err(IdeError::invalid(format!("app icon: expected a {size} px image")));
            }
            Ok((png, pixels))
        })
        .collect()
}

/// A Windows icon file. Sizes under 256 px are stored as bitmaps: some shell code can't read a
/// small PNG entry.
fn ico(images: &[(Vec<u8>, image::RgbaImage)]) -> Vec<u8> {
    let entries: Vec<(u32, Vec<u8>)> = images
        .iter()
        .filter(|(_, pixels)| pixels.width() <= 256)
        .map(|(png, pixels)| (pixels.width(), if pixels.width() == 256 { png.clone() } else { bitmap(pixels) }))
        .collect();
    let mut out = Vec::new();
    for value in [0u16, 1, entries.len() as u16] {
        out.extend(value.to_le_bytes());
    }
    let mut offset = 6 + 16 * entries.len() as u32;
    for (size, data) in &entries {
        // 0 means 256.
        out.extend([*size as u8, *size as u8, 0, 0, 1, 0, 32, 0]);
        out.extend((data.len() as u32).to_le_bytes());
        out.extend(offset.to_le_bytes());
        offset += data.len() as u32;
    }
    for (_, data) in entries {
        out.extend(data);
    }
    out
}

/// A 32-bit icon bitmap: bottom-up BGRA rows, then the 1-bit mask for code that ignores alpha.
fn bitmap(pixels: &image::RgbaImage) -> Vec<u8> {
    let size = pixels.width();
    let mut out = Vec::new();
    out.extend(40u32.to_le_bytes());
    out.extend(size.to_le_bytes());
    out.extend((size * 2).to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend([0; 24]);
    for row in pixels.rows().rev() {
        for pixel in row {
            let [r, g, b, a] = pixel.0;
            out.extend([b, g, r, a]);
        }
    }
    let stride = size.div_ceil(32) as usize * 4;
    for row in pixels.rows().rev() {
        let mut mask = vec![0u8; stride];
        for (x, pixel) in row.enumerate() {
            if pixel.0[3] == 0 {
                mask[x / 8] |= 0x80 >> (x % 8);
            }
        }
        out.extend(mask);
    }
    out
}

/// Stores the choice `key` names and makes it the current one; `None` is the default icon.
fn store(dir: &Path, key: &str, icons: Option<&AppIconImages>) -> IdeResult<()> {
    let Some(icons) = icons else {
        return match std::fs::remove_file(dir.join(CURRENT)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        };
    };
    let variants = [(false, decode(&icons.light)?), (true, decode(&icons.dark)?)];
    let name = hash(key);
    let choice = dir.join(&name);
    std::fs::create_dir_all(&choice)?;
    for (dark, images) in &variants {
        for ((png, _), size) in images.iter().zip(SIZES) {
            std::fs::write(png_path(&choice, *dark, size), png)?;
        }
        if cfg!(windows) {
            std::fs::write(choice.join(format!("{}.ico", variant(*dark))), ico(images))?;
        }
    }
    // Last, and atomically: a crash before this line keeps the previous choice.
    let temporary = dir.join("current.tmp");
    std::fs::write(&temporary, &name)?;
    std::fs::rename(temporary, dir.join(CURRENT))?;
    Ok(())
}

/// Deletes the choices nothing points to any more.
fn prune(dir: &Path) {
    let keep = current(dir);
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() && Some(&path) != keep.as_ref() {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("app-icon")
        .setup(|app, _| {
            if let Ok(config) = ide_host::data_dirs::config_dir(&app.config().identifier) {
                app.manage(AppIcon {
                    dir: config.join("app-icon"),
                    shown: Default::default(),
                    disk: Default::default(),
                });
            }
            Ok(())
        })
        .on_window_ready(|window| {
            let app = window.app_handle();
            if !theme_changed(app, window.theme().is_ok_and(|theme| theme == Theme::Dark)) {
                native::show_in_window(&window, choice(app).as_deref(), dark(app));
            }
        })
        .on_event(|app, event| {
            if let RunEvent::WindowEvent { event: WindowEvent::ThemeChanged(theme), .. } = event {
                theme_changed(app, *theme == Theme::Dark);
            }
        })
        .build()
}

/// The stored choice, while the running app shows one.
fn choice(app: &AppHandle) -> Option<PathBuf> {
    let state = app.try_state::<AppIcon>()?;
    let chosen = state.shown.lock().chosen;
    if chosen { current(&state.dir) } else { None }
}

fn dark(app: &AppHandle) -> bool {
    app.try_state::<AppIcon>().and_then(|state| state.shown.lock().dark).unwrap_or(false)
}

/// Follows the OS light or dark mode; the first window tells it at launch. Returns whether the icon
/// was applied again.
fn theme_changed(app: &AppHandle, dark: bool) -> bool {
    let Some(state) = app.try_state::<AppIcon>() else { return false };
    if state.shown.lock().dark.replace(dark) == Some(dark) {
        return false;
    }
    show(app);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || write_copies(&handle));
    true
}

/// Shows the stored choice in the running app. Main thread.
fn show(app: &AppHandle) {
    let Some(state) = app.try_state::<AppIcon>() else { return };
    let choice = current(&state.dir);
    {
        let mut shown = state.shown.lock();
        // The app starts with its own icon.
        if choice.is_none() && !shown.chosen {
            return;
        }
        shown.chosen = choice.is_some();
    }
    let dark = dark(app);
    native::show_in_app(choice.as_deref(), dark);
    for webview in app.webview_windows().values() {
        native::show_in_window(&webview.as_ref().window(), choice.as_deref(), dark);
    }
    crate::tray::refresh_icon(app);
}

/// The chosen icon at `size` for the tray and Linux windows; `None` for the default.
pub fn image(app: &AppHandle, size: u32) -> Option<tauri::image::Image<'static>> {
    read_image(&choice(app)?, dark(app), size)
}

fn read_image(choice: &Path, dark: bool, size: u32) -> Option<tauri::image::Image<'static>> {
    let png = std::fs::read(png_path(choice, dark, size)).ok()?;
    let pixels = image::load_from_memory_with_format(&png, image::ImageFormat::Png).ok()?.into_rgba8();
    Some(tauri::image::Image::new_owned(pixels.into_raw(), size, size))
}

/// The chosen icon's `.ico` for shell links; `None` for the executable's own icon.
#[cfg(windows)]
pub fn ico_path(app: &AppHandle) -> Option<PathBuf> {
    choice(app).map(|choice| choice.join(format!("{}.ico", variant(dark(app)))))
}

/// Brings the copies the OS reads from disk in line with the stored choice. Returns whether all of
/// them have it. An update or reinstall restores the original ones, so this also runs at launch.
fn write_copies(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<AppIcon>() else { return true };
    let _guard = state.disk.lock();
    let marker = state.dir.join(ON_DISK);
    let written = std::fs::read_to_string(&marker).ok();
    let choice = current(&state.dir);
    let dark = dark(app);
    if choice.is_none() && written.is_none() {
        return true;
    }
    let wanted =
        choice.as_deref().and_then(Path::file_name).map(|name| format!("{}-{}", name.to_string_lossy(), variant(dark)));
    // Written first: a copy changed by an interrupted run must still be restored later.
    if let Some(wanted) = &wanted
        && let Err(error) = std::fs::write(&marker, wanted)
    {
        tracing::warn!(%error, "cannot record the app icon");
        return false;
    }
    match native::write_copies(choice.as_deref(), dark, written == wanted) {
        Ok(()) => {
            if wanted.is_none() {
                let _ = std::fs::remove_file(&marker);
            }
            prune(&state.dir);
            true
        }
        Err(error) => {
            tracing::warn!(%error, "cannot change the app icon everywhere");
            false
        }
    }
}

/// Whether `key` names the icon already in use.
pub fn applied(app: &AppHandle, key: Option<&str>) -> bool {
    let Some(state) = app.try_state::<AppIcon>() else { return true };
    current(&state.dir).as_deref().and_then(Path::file_name) == key.map(hash).as_deref().map(std::ffi::OsStr::new)
}

/// Changes the icon. Returns whether the copies on disk changed too. Blocking.
pub fn set(app: &AppHandle, key: &str, icons: Option<&AppIconImages>) -> IdeResult<bool> {
    let Some(state) = app.try_state::<AppIcon>() else { return Ok(true) };
    {
        let _guard = state.disk.lock();
        store(&state.dir, key, icons)?;
    }
    let (sender, shown) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        show(&handle);
        let _ = sender.send(());
    })
    .map_err(|e| IdeError::internal(e.to_string()))?;
    let _ = shown.recv();
    let complete = write_copies(app);
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        crate::jump_list::refresh(app, state.recent.list());
    }
    Ok(complete)
}

#[cfg(target_os = "macos")]
mod native {
    use super::{SIZES, png_path};
    use objc2::AnyThread;
    use objc2::rc::Retained;
    use objc2_app_kit::{NSApplication, NSBitmapImageRep, NSImage, NSWorkspace, NSWorkspaceIconCreationOptions};
    use objc2_foundation::{NSData, NSSize, NSString};
    use std::path::{Path, PathBuf};

    fn load(choice: &Path, dark: bool) -> Option<Retained<NSImage>> {
        let image = NSImage::initWithSize(NSImage::alloc(), NSSize::new(512.0, 512.0));
        for size in SIZES {
            let png = std::fs::read(png_path(choice, dark, size)).ok()?;
            image.addRepresentation(&*NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(&png))?);
        }
        Some(image)
    }

    pub fn show_in_app(choice: Option<&Path>, dark: bool) {
        let Some(main) = objc2::MainThreadMarker::new() else { return };
        let image = choice.and_then(|choice| load(choice, dark));
        // SAFETY: `nil` restores the bundle's icon (NSApplication.applicationIconImage is nullable).
        unsafe { NSApplication::sharedApplication(main).setApplicationIconImage(image.as_deref()) };
    }

    pub fn show_in_window(_window: &tauri::Window, _choice: Option<&Path>, _dark: bool) {}

    /// The bundle this process runs from; `None` for a development binary.
    fn bundle() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let app = exe.parent()?.parent()?.parent()?;
        (exe.parent()?.ends_with("Contents/MacOS") && app.extension()? == "app").then(|| app.to_path_buf())
    }

    /// Finder, Spotlight, Launchpad and the Dock (while the app is closed) read the bundle's custom
    /// icon. It sits outside `Contents`, so the sealed code is unchanged.
    pub fn write_copies(choice: Option<&Path>, dark: bool, unchanged: bool) -> std::io::Result<()> {
        let Some(bundle) = bundle() else { return Ok(()) };
        if unchanged && bundle.join("Icon\r").exists() {
            return Ok(());
        }
        let image = match choice {
            Some(choice) => Some(load(choice, dark).ok_or_else(|| std::io::Error::other("unreadable icon"))?),
            None => None,
        };
        let path = NSString::from_str(&bundle.to_string_lossy());
        let options = NSWorkspaceIconCreationOptions(0);
        if !NSWorkspace::sharedWorkspace().setIcon_forFile_options(image.as_deref(), &path, options) {
            return Err(std::io::Error::other(format!("{} is not writable", bundle.display())));
        }
        register(&bundle);
        Ok(())
    }

    /// Makes Launch Services, and with it Spotlight, read the bundle again.
    fn register(bundle: &Path) {
        use objc2_foundation::NSURL;
        #[link(name = "CoreServices", kind = "framework")]
        unsafe extern "C" {
            fn LSRegisterURL(url: *const NSURL, update: u8) -> i32;
        }
        let _ = std::fs::File::open(bundle).and_then(|dir| dir.set_modified(std::time::SystemTime::now()));
        let url = NSURL::fileURLWithPath(&NSString::from_str(&bundle.to_string_lossy()));
        // SAFETY: NSURL is toll-free bridged to CFURL and lives through the call.
        let status = unsafe { LSRegisterURL(&*url, 1) };
        if status != 0 {
            tracing::warn!(status, "cannot refresh the app's Launch Services entry");
        }
    }
}

#[cfg(windows)]
mod native;

#[cfg(target_os = "linux")]
mod native {
    use std::path::Path;

    pub fn show_in_app(_choice: Option<&Path>, _dark: bool) {}

    /// X11 only: on Wayland the desktop shows the launcher's icon.
    pub fn show_in_window(window: &tauri::Window, choice: Option<&Path>, dark: bool) {
        use tauri::Manager;
        let chosen = choice.and_then(|choice| super::read_image(choice, dark, 256));
        if let Some(icon) = chosen.or_else(|| window.app_handle().default_window_icon().cloned().map(|i| i.to_owned()))
        {
            let _ = window.set_icon(icon);
        }
    }

    pub fn write_copies(_choice: Option<&Path>, _dark: bool, _unchanged: bool) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn images(color: [u8; 4]) -> Vec<String> {
        SIZES
            .iter()
            .map(|&size| {
                let mut png = std::io::Cursor::new(Vec::new());
                image::RgbaImage::from_pixel(size, size, image::Rgba(color))
                    .write_to(&mut png, image::ImageFormat::Png)
                    .unwrap();
                base64::engine::general_purpose::STANDARD.encode(png.into_inner())
            })
            .collect()
    }

    fn icons() -> AppIconImages {
        AppIconImages { light: images([255, 0, 0, 255]), dark: images([0, 0, 255, 255]) }
    }

    #[test]
    fn each_choice_gets_its_own_path_and_old_ones_go() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(current(dir.path()), None);
        store(dir.path(), "a", Some(&icons())).unwrap();
        let first = current(dir.path()).unwrap();
        assert!(png_path(&first, true, 1024).is_file());
        store(dir.path(), "b", Some(&icons())).unwrap();
        let second = current(dir.path()).unwrap();
        assert_ne!(first, second);
        // The shell may still point to the old choice until its copies are rewritten.
        assert!(first.is_dir());
        prune(dir.path());
        assert!(!first.exists() && second.is_dir());
        store(dir.path(), "", None).unwrap();
        assert_eq!(current(dir.path()), None);
        store(dir.path(), "", None).unwrap();
    }

    #[test]
    fn a_bad_image_keeps_the_previous_choice() {
        let dir = tempfile::tempdir().unwrap();
        store(dir.path(), "a", Some(&icons())).unwrap();
        let before = current(dir.path());
        let mut swapped = icons();
        swapped.dark.swap(0, 10);
        assert!(store(dir.path(), "b", Some(&swapped)).is_err());
        let missing = AppIconImages { light: vec![], dark: vec![] };
        assert!(store(dir.path(), "c", Some(&missing)).is_err());
        assert_eq!(current(dir.path()), before);
    }

    #[test]
    fn a_tampered_pointer_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(CURRENT), "../../etc").unwrap();
        assert_eq!(current(dir.path()), None);
    }

    #[test]
    fn icon_files_hold_every_windows_size() {
        let file = ico(&decode(&images([1, 2, 3, 255])).unwrap());
        let u32_at = |at: usize| u32::from_le_bytes(file[at..at + 4].try_into().unwrap());
        assert_eq!(file[..6], [0, 0, 1, 0, 9, 0]);
        let mut end = 6 + 9 * 16;
        for (i, size) in SIZES.iter().take(9).enumerate() {
            let entry = 6 + i * 16;
            assert_eq!(file[entry], *size as u8);
            assert_eq!(u32_at(entry + 12) as usize, end);
            end += u32_at(entry + 8) as usize;
        }
        assert_eq!(end, file.len());
        let first = u32_at(6 + 12) as usize;
        assert_eq!((u32_at(first), u32_at(first + 4), u32_at(first + 8)), (40, 16, 32));
        assert_eq!(file[first + 40..first + 44], [3, 2, 1, 255]);
        let last = u32_at(6 + 8 * 16 + 12) as usize;
        assert_eq!(&file[last + 1..last + 4], b"PNG");
    }
}

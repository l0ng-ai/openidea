//! Settings › Appearance › App icon: a custom icon for the app (Dock, taskbar, windows, tray). The
//! installed app never changes. While the app is closed, a Dock tile plug-in (`dock-tile/`) shows it on
//! macOS, this user's shortcuts and Explorer menu entries do on Windows (see `shortcuts`), and a
//! per-user copy of the launcher entry does on Linux (see `launcher`).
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
                // Again at each start: an update writes the installed icon back (Windows) or changes the
                // launcher entry's `Exec=` line (Linux).
                #[cfg(windows)]
                update_shortcuts(&file, icon.as_deref());
                #[cfg(target_os = "linux")]
                launcher::update(&app.package_info().name, &file, icon.as_deref());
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
        #[cfg(target_os = "linux")]
        launcher::update(&app.package_info().name, &state.file, icon.as_deref());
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
pub use native::create_icon;

#[cfg(windows)]
mod native {
    use super::{Icon, SIZES};
    use windows_sys::Win32::UI::Shell::ExtractIconExW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateIcon, HICON, ICON_BIG, ICON_SMALL, SendMessageW, WM_SETICON,
    };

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
        let handle = create_icon(image.rgba().to_vec(), size as i32) as isize;
        if handle != 0 {
            handles.insert(size, handle);
        }
        handle
    }

    /// An icon from RGBA pixels, `edge` wide and high. Null when Windows can't make it.
    pub fn create_icon(mut pixels: Vec<u8>, edge: i32) -> HICON {
        for pixel in pixels.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        // Unused with an alpha channel, but required.
        let mask = vec![0u8; pixels.len()];
        unsafe { CreateIcon(std::ptr::null_mut(), edge, edge, 1, 32, mask.as_ptr(), pixels.as_ptr()) }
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

/// The file name of this install's launcher entry; `None` where `launcher::locate` has none.
#[cfg(target_os = "linux")]
pub fn launcher_entry(product: &str) -> Option<String> {
    let entry = launcher::locate(|key| std::env::var_os(key), product, &std::env::current_exe().ok()?)?;
    launcher::installed(&entry).map(str::to_owned)
}

/// The launcher entry (`.desktop` file) of a package install, copied to the user's applications folder
/// with `Icon=` changed. The copy shadows the installed entry for this user only, package updates leave
/// it alone, and Wayland desktops, which take a window's icon from the entry, show the custom icon too.
#[cfg(any(target_os = "linux", all(test, unix)))]
mod launcher {
    use std::ffi::OsString;
    use std::io;
    use std::path::{Path, PathBuf};

    /// Marks a copy written here, so one the user made themselves is never changed or deleted.
    const MARKER: &str = "X-OpenIDEA-Custom-Icon=true";

    pub struct Entry {
        /// The `applications` folders of the system's data directories, most important first.
        pub system: Vec<PathBuf>,
        /// The user's `applications` folder.
        pub user: PathBuf,
        /// The entry's file name: the product name, as the deb and rpm bundles install it.
        pub name: OsString,
        /// The running executable, the copy's `TryExec=`: once the package is removed, desktops hide
        /// the copy left behind.
        pub exe: PathBuf,
    }

    /// `None` where the installed entry is not ours to shadow: AppImage and Flatpak name their entries
    /// themselves (and Flatpak cannot write outside its sandbox), and a debug build would change the
    /// release's launcher.
    pub fn locate(var: impl Fn(&str) -> Option<OsString>, product: &str, exe: &Path) -> Option<Entry> {
        if var("APPIMAGE").is_some() || var("FLATPAK_ID").is_some() {
            return None;
        }
        let dirs =
            var("XDG_DATA_DIRS").filter(|d| !d.is_empty()).unwrap_or_else(|| "/usr/local/share:/usr/share".into());
        let home = var("XDG_DATA_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| var("HOME").map(|home| Path::new(&home).join(".local/share")))?;
        Some(Entry {
            system: std::env::split_paths(&dirs).map(|dir| dir.join("applications")).collect(),
            user: home.join("applications"),
            name: format!("{product}.desktop").into(),
            exe: exe.to_owned(),
        })
    }

    /// Writes the user's copy pointing at `icon`, or removes it with `None`. Leaves alone a copy this
    /// module did not write, and removes its own once no installed entry is found.
    pub fn apply(entry: &Entry, icon: Option<&Path>) -> io::Result<()> {
        let target = entry.user.join(&entry.name);
        let ours = match std::fs::read_to_string(&target) {
            Ok(text) => text.lines().any(|line| line.trim() == MARKER),
            Err(e) if e.kind() == io::ErrorKind::NotFound => true,
            // Not text we can read, so not ours.
            Err(e) if e.kind() == io::ErrorKind::InvalidData => false,
            Err(e) => return Err(e),
        };
        if !ours {
            return Ok(());
        }
        let installed = entry.system.iter().find_map(|dir| std::fs::read_to_string(dir.join(&entry.name)).ok());
        let (Some(icon), Some(installed)) = (icon, installed) else {
            return match std::fs::remove_file(&target) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            };
        };
        std::fs::create_dir_all(&entry.user)?;
        let mut temporary = tempfile::NamedTempFile::new_in(&entry.user)?;
        io::Write::write_all(&mut temporary, with_icon(&installed, icon, &entry.exe).as_bytes())?;
        temporary.persist(&target).map_err(|e| e.error)?;
        Ok(())
    }

    /// `text` with the `[Desktop Entry]` group's icons and `TryExec=` replaced by `icon`, `exe` and the
    /// marker, right after the group's header.
    fn with_icon(text: &str, icon: &Path, exe: &Path) -> String {
        let mut out = String::new();
        let mut in_entry = false;
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') {
                in_entry = trimmed == "[Desktop Entry]";
            } else if in_entry
                && (["Icon=", "Icon[", "TryExec="].iter().any(|key| trimmed.starts_with(key)) || trimmed == MARKER)
            {
                continue;
            }
            out.push_str(line);
            out.push('\n');
            if in_entry && trimmed.starts_with('[') {
                out.push_str(&format!("Icon={}\nTryExec={}\n{MARKER}\n", icon.display(), exe.display()));
            }
        }
        out
    }

    /// The file name of the installed launcher entry, when there is one.
    pub fn installed(entry: &Entry) -> Option<&str> {
        let installed = entry.system.iter().any(|dir| dir.join(&entry.name).is_file());
        installed.then(|| entry.name.to_str()).flatten()
    }

    /// Brings the launcher entry in line with `icon`, saving its image beside `file`. Failures are
    /// logged: the running app already shows the icon.
    #[cfg(target_os = "linux")]
    pub fn update(product: &str, file: &Path, icon: Option<&super::Icon>) {
        if cfg!(debug_assertions) {
            return;
        }
        let Ok(exe) = std::env::current_exe() else { return };
        let Some(entry) = locate(|key| std::env::var_os(key), product, &exe) else { return };
        // Named after its content: launchers cache icons by path.
        let png = icon.and_then(|icon| icon.png(256)).map(|bytes| {
            use std::hash::{Hash, Hasher};
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            bytes.hash(&mut hasher);
            (file.with_file_name(format!("app-icon-{:016x}.png", hasher.finish())), bytes)
        });
        let result = match &png {
            Some((path, bytes)) => std::fs::write(path, bytes).and_then(|()| apply(&entry, Some(path.as_path()))),
            None => apply(&entry, None),
        };
        // Earlier images, which the entry no longer names.
        let keep = png.as_ref().map(|(path, _)| path.file_name());
        if result.is_ok()
            && let Some(dir) = file.parent()
            && let Ok(files) = std::fs::read_dir(dir)
        {
            for old in files.flatten().map(|f| f.path()) {
                let name = old.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                if name.starts_with("app-icon-") && name.ends_with(".png") && keep != Some(old.file_name()) {
                    let _ = std::fs::remove_file(&old);
                }
            }
        }
        if let Err(error) = result {
            tracing::warn!(%error, "cannot update the launcher entry's icon");
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const INSTALLED: &str = "[Desktop Entry]\nExec=openidea\nTryExec=openidea\nIcon=openidea\nName=OpenIDEA\nActions=new-window;\n\n[Desktop Action new-window]\nName=New Window\nExec=openidea --new-window\n";

        fn entry(dir: &Path) -> Entry {
            Entry {
                system: vec![dir.join("local/applications"), dir.join("usr/applications")],
                user: dir.join("home/applications"),
                name: "OpenIDEA.desktop".into(),
                exe: "/opt/openidea/openidea".into(),
            }
        }

        fn install(dir: &Path, text: &str) {
            std::fs::create_dir_all(dir.join("usr/applications")).unwrap();
            std::fs::write(dir.join("usr/applications/OpenIDEA.desktop"), text).unwrap();
        }

        fn user_copy(dir: &Path) -> Option<String> {
            std::fs::read_to_string(dir.join("home/applications/OpenIDEA.desktop")).ok()
        }

        #[test]
        fn the_copy_changes_only_the_icon_and_reset_removes_it() {
            let dir = tempfile::tempdir().unwrap();
            install(dir.path(), INSTALLED);
            let entry = entry(dir.path());
            let icon = Path::new("/config/app-icon.png");
            apply(&entry, Some(icon)).unwrap();
            let copy = user_copy(dir.path()).unwrap();
            let expected = INSTALLED.replace("TryExec=openidea\nIcon=openidea\n", "").replace(
                "[Desktop Entry]\n",
                &format!("[Desktop Entry]\nIcon=/config/app-icon.png\nTryExec=/opt/openidea/openidea\n{MARKER}\n"),
            );
            assert_eq!(copy, expected);
            // Applying again rewrites the copy instead of stacking icons.
            apply(&entry, Some(Path::new("/config/other.png"))).unwrap();
            let copy = user_copy(dir.path()).unwrap();
            for key in ["Icon=", "TryExec="] {
                assert_eq!(copy.lines().filter(|line| line.starts_with(key)).count(), 1);
            }
            assert!(copy.contains("Icon=/config/other.png\n"));
            assert_eq!(copy.matches(MARKER).count(), 1);
            for _ in 0..2 {
                apply(&entry, None).unwrap();
                assert!(user_copy(dir.path()).is_none());
            }
        }

        #[test]
        fn an_entry_without_an_icon_or_other_groups_gets_one() {
            let dir = tempfile::tempdir().unwrap();
            install(dir.path(), "[Desktop Entry]\nName=OpenIDEA\nIcon[de]=x\n");
            apply(&entry(dir.path()), Some(Path::new("/i.png"))).unwrap();
            assert_eq!(
                user_copy(dir.path()).unwrap(),
                format!("[Desktop Entry]\nIcon=/i.png\nTryExec=/opt/openidea/openidea\n{MARKER}\nName=OpenIDEA\n")
            );
        }

        #[test]
        fn the_first_data_directory_with_the_entry_wins() {
            let dir = tempfile::tempdir().unwrap();
            install(dir.path(), INSTALLED);
            std::fs::create_dir_all(dir.path().join("local/applications")).unwrap();
            std::fs::write(dir.path().join("local/applications/OpenIDEA.desktop"), "[Desktop Entry]\nName=Local\n")
                .unwrap();
            apply(&entry(dir.path()), Some(Path::new("/i.png"))).unwrap();
            assert!(user_copy(dir.path()).unwrap().contains("Name=Local"));
        }

        #[test]
        fn without_an_installed_entry_nothing_is_written_and_a_stale_copy_goes() {
            let dir = tempfile::tempdir().unwrap();
            let entry = entry(dir.path());
            apply(&entry, Some(Path::new("/i.png"))).unwrap();
            assert!(user_copy(dir.path()).is_none());
            assert!(!entry.user.exists());
            // The package was removed after the copy was written.
            install(dir.path(), INSTALLED);
            apply(&entry, Some(Path::new("/i.png"))).unwrap();
            std::fs::remove_file(dir.path().join("usr/applications/OpenIDEA.desktop")).unwrap();
            apply(&entry, Some(Path::new("/i.png"))).unwrap();
            assert!(user_copy(dir.path()).is_none());
        }

        #[test]
        fn only_an_installed_entry_has_a_name() {
            let dir = tempfile::tempdir().unwrap();
            assert_eq!(installed(&entry(dir.path())), None);
            install(dir.path(), "[Desktop Entry]\n");
            assert_eq!(installed(&entry(dir.path())), Some("OpenIDEA.desktop"));
        }

        #[test]
        fn a_copy_the_user_made_is_left_alone() {
            let dir = tempfile::tempdir().unwrap();
            install(dir.path(), INSTALLED);
            let entry = entry(dir.path());
            std::fs::create_dir_all(&entry.user).unwrap();
            let theirs = "[Desktop Entry]\nExec=openidea --flag\nIcon=mine\n";
            std::fs::write(entry.user.join(&entry.name), theirs).unwrap();
            apply(&entry, Some(Path::new("/i.png"))).unwrap();
            assert_eq!(user_copy(dir.path()).unwrap(), theirs);
            apply(&entry, None).unwrap();
            assert_eq!(user_copy(dir.path()).unwrap(), theirs);
            std::fs::write(entry.user.join(&entry.name), [0xff, 0xfe, 0]).unwrap();
            apply(&entry, None).unwrap();
            assert!(entry.user.join(&entry.name).exists());
        }

        #[test]
        fn appimage_and_flatpak_installs_are_skipped() {
            let exe = Path::new("/usr/bin/openidea");
            let env = |vars: &'static [(&'static str, &'static str)]| {
                move |key: &str| vars.iter().find(|(k, _)| *k == key).map(|(_, v)| OsString::from(v))
            };
            let base: &[(&str, &str)] = &[("HOME", "/home/u")];
            let found = locate(env(base), "OpenIDEA", exe).unwrap();
            assert_eq!(found.name, "OpenIDEA.desktop");
            assert_eq!(found.exe, exe);
            assert_eq!(found.user, Path::new("/home/u/.local/share/applications"));
            assert_eq!(
                found.system,
                [Path::new("/usr/local/share/applications"), Path::new("/usr/share/applications")]
            );
            let xdg = locate(
                env(&[("HOME", "/home/u"), ("XDG_DATA_HOME", "/d"), ("XDG_DATA_DIRS", "/a:/b")]),
                "OpenIDEA",
                exe,
            )
            .unwrap();
            assert_eq!(xdg.user, Path::new("/d/applications"));
            assert_eq!(xdg.system, [Path::new("/a/applications"), Path::new("/b/applications")]);
            assert!(
                locate(env(&[("HOME", "/home/u"), ("APPIMAGE", "/x/OpenIDEA.AppImage")]), "OpenIDEA", exe).is_none()
            );
            assert!(locate(env(&[("HOME", "/home/u"), ("FLATPAK_ID", "ai.l0ng.openidea")]), "OpenIDEA", exe).is_none());
            assert!(locate(env(&[]), "OpenIDEA", exe).is_none());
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

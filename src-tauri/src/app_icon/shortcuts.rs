//! Windows shows the installed icon wherever it reads one from disk: the installer's shortcuts on the
//! desktop, in the Start menu and pinned to the taskbar (a pinned app's taskbar button uses the
//! shortcut's icon even while it runs) and Explorer's "Open with OpenIDEA" menu entries. With a custom
//! icon these name an `.ico` saved beside the stored icon; without one they name the exe again.
//!
//! Only this user's shortcuts and menu entries change, and only those that start this exe. An update
//! writes the installed icon back, so this runs again at each start.

use std::path::Path;

/// An `.ico` file holding each `(size, png)`: PNG entries, which Windows reads since Vista.
pub fn ico(images: &[(u32, &[u8])]) -> Vec<u8> {
    let count = images.len() as u16;
    let mut out = Vec::new();
    out.extend_from_slice(&[0, 0, 1, 0]);
    out.extend_from_slice(&count.to_le_bytes());
    let mut offset = 6 + 16 * images.len() as u32;
    for (size, png) in images {
        // 0 stands for 256 px.
        let edge = if *size >= 256 { 0 } else { *size as u8 };
        out.extend_from_slice(&[edge, edge, 0, 0]);
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&32u16.to_le_bytes());
        out.extend_from_slice(&(png.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        offset += png.len() as u32;
    }
    for (_, png) in images {
        out.extend_from_slice(png);
    }
    out
}

/// Whether `path` (as a shortcut or a menu command names it) is `exe`. Windows paths ignore case.
pub fn is_exe(path: &str, exe: &Path) -> bool {
    let path = path.trim().trim_matches('"');
    !path.is_empty() && path.to_lowercase() == exe.to_string_lossy().to_lowercase()
}

/// The exe a menu command starts: its first, possibly quoted, argument.
pub fn command_program(command: &str) -> &str {
    let command = command.trim_start();
    match command.strip_prefix('"') {
        Some(rest) => rest.split('"').next().unwrap_or(""),
        None => command.split(' ').next().unwrap_or(""),
    }
}

/// Writes `bytes` to `path` only when its contents differ; `Ok(true)` when it changed.
pub fn write_if_changed(path: &Path, bytes: &[u8]) -> std::io::Result<bool> {
    match std::fs::read(path) {
        Ok(old) if old == bytes => Ok(false),
        Ok(_) => {
            std::fs::write(path, bytes)?;
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::write(path, bytes)?;
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
pub use native::update;

#[cfg(windows)]
mod native {
    use super::{command_program, ico, is_exe};
    use std::path::{Path, PathBuf};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize, IPersistFile, STGM_READ,
    };
    use windows::Win32::UI::Shell::{
        FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_RoamingAppData, IShellLinkW, KF_FLAG_DEFAULT, SHCNE_ASSOCCHANGED,
        SHCNE_UPDATEITEM, SHCNF_IDLIST, SHCNF_PATHW, SHChangeNotify, SHGetKnownFolderPath, SLGP_RAWPATH, ShellLink,
    };
    use windows::core::{GUID, HSTRING, Interface};

    /// The Explorer menu entries the installer adds, under `HKEY_CURRENT_USER\Software\Classes` for a
    /// per-user install.
    const MENU_ENTRIES: [&str; 3] = [r"Directory\shell", r"*\shell", r"Directory\Background\shell"];

    /// Points the shortcuts and menu entries at `pngs` (one per size, as `(size, png)`) saved as
    /// `ico`, or back at the exe with `None`. Runs in the background; failures are logged, as the
    /// running app already shows the icon.
    pub fn update(ico_file: PathBuf, pngs: Option<Vec<(u32, Vec<u8>)>>) {
        static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
        let worker = std::thread::Builder::new().name("openidea-app-icon-shell".into()).spawn(move || {
            let _guard = LOCK.lock();
            if let Err(error) = apply(&ico_file, pngs.as_deref()) {
                tracing::warn!(%error, "cannot update the app icon of shortcuts and menus");
            }
        });
        if let Err(error) = worker {
            tracing::warn!(%error, "cannot start the app icon worker");
        }
    }

    fn apply(ico_file: &Path, pngs: Option<&[(u32, Vec<u8>)]>) -> std::io::Result<()> {
        let exe = std::env::current_exe()?;
        let (icon, picture_changed) = match pngs {
            Some(pngs) => {
                let images: Vec<(u32, &[u8])> = pngs.iter().map(|(size, png)| (*size, png.as_slice())).collect();
                // The `.ico` keeps its path, so a changed picture still needs Explorer told even
                // when every shortcut already names the file.
                let changed = super::write_if_changed(ico_file, &ico(&images))?;
                (ico_file.to_path_buf(), changed)
            }
            None => (exe.clone(), false),
        };
        let (mut changed, mut failed) = (false, false);
        let mut changed_links = Vec::new();
        {
            let _com = Com::new();
            for link in shortcuts() {
                match set_shortcut_icon(&link, &exe, &icon, ico_file, picture_changed) {
                    Ok(true) => changed_links.push(link),
                    Ok(false) => {}
                    Err(error) => {
                        failed = true;
                        tracing::debug!(%error, link = %link.display(), "cannot update a shortcut's icon");
                    }
                }
            }
        }
        changed |= !changed_links.is_empty();
        let (menu_changed, menu_failed) = set_menu_icons(&exe, &icon, ico_file);
        changed |= menu_changed;
        failed |= menu_failed;
        if changed {
            // Explorer and the taskbar keep icons cached until told; the per-item update also
            // reaches Start menu pins and taskbar buttons already on screen.
            unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
            for link in &changed_links {
                let path = HSTRING::from(link.as_path());
                unsafe {
                    SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW, Some(path.as_ptr() as *const _), None);
                }
            }
        }
        // Kept while anything may still name it; the next start retries.
        if pngs.is_none()
            && !failed
            && let Err(e) = std::fs::remove_file(ico_file)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(e);
        }
        Ok(())
    }

    /// The `.lnk` files on this user's desktop, in this user's Start menu (all levels) and pinned
    /// to the taskbar. All-users shortcuts are left alone: when OpenIDEA runs elevated an edit
    /// would make every account point at this user's `.ico`.
    fn shortcuts() -> Vec<PathBuf> {
        let mut folders = Vec::new();
        folders.extend(known_folder(&FOLDERID_Desktop));
        folders.extend(known_folder(&FOLDERID_Programs));
        if let Some(roaming) = known_folder(&FOLDERID_RoamingAppData) {
            folders.push(roaming.join(r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"));
        }
        let mut links = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for folder in folders {
            lnk_files(&folder, 0, &mut links);
        }
        links.retain(|link| seen.insert(link.to_string_lossy().to_lowercase()));
        links
    }

    fn lnk_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth > 4 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        paths.sort();
        for path in paths {
            if path.is_dir() {
                lnk_files(&path, depth + 1, out);
            } else if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("lnk")) {
                out.push(path);
            }
        }
    }

    fn known_folder(id: &GUID) -> Option<PathBuf> {
        unsafe {
            let path = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
            let text = path.to_string().ok();
            CoTaskMemFree(Some(path.0 as _));
            text.map(PathBuf::from)
        }
    }

    /// Sets the icon of `link` when it starts `exe`; `Ok(true)` when the shortcut changed or the
    /// picture at its icon path changed. Going back to the exe's icon changes only a shortcut
    /// showing `ico_file`, so an icon the user chose stays.
    fn set_shortcut_icon(
        link: &Path,
        exe: &Path,
        icon: &Path,
        ico_file: &Path,
        picture_changed: bool,
    ) -> windows::core::Result<bool> {
        unsafe {
            let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let file: IPersistFile = shell_link.cast()?;
            let path = HSTRING::from(link);
            // Read-only: other programs' all-users shortcuts can't be opened for writing.
            file.Load(&path, STGM_READ)?;
            let mut target = [0u16; 1024];
            shell_link.GetPath(&mut target, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)?;
            if !is_exe(&wide(&target), exe) {
                return Ok(false);
            }
            let mut current = [0u16; 1024];
            let mut index = 0;
            shell_link.GetIconLocation(&mut current, &mut index)?;
            let current = wide(&current);
            // An empty location shows the target's icon, which is the exe's.
            let showing = if current.is_empty() { exe.to_string_lossy().into_owned() } else { current };
            if is_exe(&showing, icon) && index == 0 {
                return Ok(picture_changed);
            }
            if icon == exe && !is_exe(&showing, ico_file) {
                return Ok(false);
            }
            shell_link.SetIconLocation(&HSTRING::from(icon), 0)?;
            file.Save(&path, true)?;
            Ok(true)
        }
    }

    /// Like `set_shortcut_icon`, for the menu entries whose command starts `exe`; returns
    /// `(changed, failed)`.
    fn set_menu_icons(exe: &Path, icon: &Path, ico_file: &Path) -> (bool, bool) {
        let value = if icon == exe { format!("\"{}\",0", exe.display()) } else { format!("\"{}\"", icon.display()) };
        let (mut changed, mut failed) = (false, false);
        for parent in MENU_ENTRIES {
            let Ok(shell) = windows_registry::CURRENT_USER.open(format!(r"Software\Classes\{parent}")) else {
                continue;
            };
            let Ok(names) = shell.keys() else { continue };
            for name in names {
                let path = format!(r"Software\Classes\{parent}\{name}");
                let Ok(command) = windows_registry::CURRENT_USER.open(format!(r"{path}\command")) else { continue };
                if !command.get_string("").is_ok_and(|c| is_exe(command_program(&c), exe)) {
                    continue;
                }
                let Ok(key) = windows_registry::CURRENT_USER.options().read().write().open(&path) else {
                    failed = true;
                    continue;
                };
                let current = key.get_string("Icon").unwrap_or_default();
                if current == value || (icon == exe && !is_exe(command_program(&current), ico_file)) {
                    continue;
                }
                match key.set_string("Icon", &value) {
                    Ok(()) => changed = true,
                    Err(error) => {
                        failed = true;
                        tracing::debug!(%error, key = %path, "cannot update a menu entry's icon");
                    }
                }
            }
        }
        (changed, failed)
    }

    fn wide(buffer: &[u16]) -> String {
        let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..end])
    }

    struct Com(bool);

    impl Com {
        fn new() -> Self {
            Self(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok())
        }
    }

    impl Drop for Com {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ico_lists_each_png_and_stores_256_px_as_0() {
        let small = [1u8, 2, 3];
        let large = [4u8, 5];
        let file = ico(&[(16, &small), (256, &large)]);
        assert_eq!(&file[..6], &[0, 0, 1, 0, 2, 0]);
        // First entry: 16 px, 32 bpp, 3 bytes at offset 6 + 2 * 16.
        assert_eq!(&file[6..10], &[16, 16, 0, 0]);
        assert_eq!(u16::from_le_bytes([file[12], file[13]]), 32);
        assert_eq!(u32::from_le_bytes(file[14..18].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(file[18..22].try_into().unwrap()), 38);
        // Second entry: 256 px written as 0, right after the first image.
        assert_eq!(&file[22..24], &[0, 0]);
        assert_eq!(u32::from_le_bytes(file[34..38].try_into().unwrap()), 41);
        assert_eq!(&file[38..], &[1, 2, 3, 4, 5]);
    }

    #[test]
    fn an_icon_file_is_only_rewritten_when_its_bytes_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app-icon.ico");
        assert!(write_if_changed(&path, &[1, 2, 3]).unwrap());
        assert!(!write_if_changed(&path, &[1, 2, 3]).unwrap());
        assert!(write_if_changed(&path, &[1, 2, 4]).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), [1, 2, 4]);
    }

    #[test]
    fn a_menu_command_names_its_program_quoted_or_not() {
        assert_eq!(
            command_program(r#""C:\Program Files\OpenIDEA\openidea.exe" "%1""#),
            r"C:\Program Files\OpenIDEA\openidea.exe"
        );
        assert_eq!(command_program(r"C:\OpenIDEA\openidea.exe %1"), r"C:\OpenIDEA\openidea.exe");
        assert_eq!(command_program(""), "");
    }

    #[test]
    fn the_exe_matches_ignoring_case_and_quotes() {
        let exe = Path::new(r"C:\Users\me\AppData\Local\OpenIDEA\openidea.exe");
        assert!(is_exe(r#""c:\users\me\appdata\local\openidea\OpenIDEA.exe""#, exe));
        assert!(!is_exe(r"C:\Other\openidea.exe", exe));
        assert!(!is_exe("", exe));
    }
}

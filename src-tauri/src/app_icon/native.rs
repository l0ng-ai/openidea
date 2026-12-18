//! Windows: window icons, shortcuts and the Explorer "Open with OpenIDEA" entries.

use super::variant;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile,
    STGM_READWRITE,
};
use windows::Win32::UI::Shell::{
    IShellLinkW, SHCNE_ASSOCCHANGED, SHCNE_UPDATEITEM, SHCNF_IDLIST, SHCNF_PATHW, SHChangeNotify, ShellLink,
};
use windows::core::{HSTRING, Interface};
use windows_registry::{CLASSES_ROOT, CURRENT_USER, LOCAL_MACHINE};
use windows_sys::Win32::UI::Shell::ExtractIconExW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_LOADFROMFILE, LoadImageW, SendMessageW, WM_SETICON,
};

/// Written by the installer (windows/installer.nsi) when the user asks for Explorer entries.
const VERBS: [&str; 3] = [r"Directory\shell\OpenIDEA", r"*\shell\OpenIDEA", r"Directory\Background\shell\OpenIDEA"];

pub fn show_in_app(_choice: Option<&Path>, _dark: bool) {}

/// Tauri sets only the small icon; the taskbar and Alt+Tab show the big one.
pub fn show_in_window(window: &tauri::Window, choice: Option<&Path>, dark: bool) {
    let Ok(hwnd) = window.hwnd() else { return };
    let scale = window.scale_factor().unwrap_or(1.0);
    let file = choice.map(|choice| choice.join(format!("{}.ico", variant(dark))));
    for (kind, size) in [(ICON_SMALL, 16.0), (ICON_BIG, 32.0)] {
        let icon = handle(file.as_deref(), (size * scale).round() as i32, kind == ICON_BIG);
        if icon != 0 {
            unsafe { SendMessageW(hwnd.0 as _, WM_SETICON, kind as usize, icon) };
        }
    }
}

/// Windows share the handles, so they stay loaded for the rest of the run.
fn handle(file: Option<&Path>, size: i32, big: bool) -> isize {
    type Handles = HashMap<(Option<PathBuf>, i32, bool), isize>;
    static HANDLES: parking_lot::Mutex<Option<Handles>> = parking_lot::Mutex::new(None);
    let mut handles = HANDLES.lock();
    let handles = handles.get_or_insert_default();
    let key = (file.map(Path::to_path_buf), size, big);
    if let Some(icon) = handles.get(&key) {
        return *icon;
    }
    let icon = match file {
        Some(file) => {
            let path = HSTRING::from(file);
            unsafe { LoadImageW(std::ptr::null_mut(), path.as_ptr(), IMAGE_ICON, size, size, LR_LOADFROMFILE) as isize }
        }
        None => {
            let Ok(exe) = std::env::current_exe() else { return 0 };
            let (path, mut icon) = (HSTRING::from(exe.as_path()), std::ptr::null_mut());
            let (large, small) =
                if big { (&raw mut icon, std::ptr::null_mut()) } else { (std::ptr::null_mut(), &raw mut icon) };
            unsafe { ExtractIconExW(path.as_ptr(), 0, large, small, 1) };
            icon as isize
        }
    };
    if icon != 0 {
        handles.insert(key, icon);
    }
    icon
}

/// Compares with what is there and writes only differences: the installer restores its own values.
pub fn write_copies(choice: Option<&Path>, dark: bool, _unchanged: bool) -> std::io::Result<()> {
    let exe = std::env::current_exe()?;
    let icon = choice.map(|choice| choice.join(format!("{}.ico", variant(dark))));
    let (menu_changed, menu) = explorer_entries(&exe, icon.as_deref());
    let (links_changed, links) = shortcuts(&exe, icon.as_deref().unwrap_or(&exe));
    if menu_changed || links_changed {
        // Explorer drops its cached icons, the small ones of context menus included.
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
    menu.and(links).map_err(std::io::Error::other)
}

type Written = (bool, windows::core::Result<()>);

fn explorer_entries(exe: &Path, icon: Option<&Path>) -> Written {
    let mut changed = false;
    let mut result = Ok(());
    for verb in VERBS {
        match explorer_entry(verb, exe, icon) {
            Ok(wrote) => changed |= wrote,
            Err(error) => result = Err(error),
        }
    }
    (changed, result)
}

fn explorer_entry(verb: &str, exe: &Path, icon: Option<&Path>) -> windows::core::Result<bool> {
    // No entry, or another installation's (a portable or development build).
    let Ok(command) = CLASSES_ROOT.open(format!(r"{verb}\command")).and_then(|key| key.get_string("")) else {
        return Ok(false);
    };
    if !command.to_lowercase().starts_with(&format!("\"{}\"", exe.display()).to_lowercase()) {
        return Ok(false);
    }
    let user = format!(r"Software\Classes\{verb}");
    // A per-machine entry needs administrator rights; a per-user copy of it takes precedence.
    let machine = LOCAL_MACHINE.open(format!(r"{user}\command")).is_ok();
    if icon.is_none() && machine {
        return match CURRENT_USER.open(&user) {
            Ok(_) => CURRENT_USER.remove_tree(&user).map(|()| true),
            Err(_) => Ok(false),
        };
    }
    let entry = CLASSES_ROOT.open(verb)?;
    let wanted = format!("\"{}\",0", icon.unwrap_or(exe).display());
    if entry.get_string("Icon").is_ok_and(|current| current == wanted) {
        return Ok(false);
    }
    let copy = CURRENT_USER.create(&user)?;
    if machine {
        copy.set_string("", entry.get_string("")?)?;
        copy.create("command")?.set_string("", &command)?;
    }
    copy.set_string("Icon", &wanted)?;
    Ok(true)
}

/// The shortcuts of the Start menu, the desktop and the taskbar's pinned apps.
fn links() -> Vec<PathBuf> {
    let roots = [
        dirs::desktop_dir(),
        dirs::data_dir().map(|dir| dir.join(r"Microsoft\Windows\Start Menu\Programs")),
        dirs::data_dir().map(|dir| dir.join(r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar")),
        std::env::var_os("PUBLIC").map(|dir| PathBuf::from(dir).join("Desktop")),
        std::env::var_os("ProgramData").map(|dir| PathBuf::from(dir).join(r"Microsoft\Windows\Start Menu\Programs")),
    ];
    // The installer can put its Start menu shortcut in a folder.
    roots
        .into_iter()
        .flatten()
        .flat_map(|root| [root.join("OpenIDEA"), root])
        .flat_map(|dir| {
            std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path()).filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
                name.starts_with("openidea") && name.ends_with(".lnk")
            })
        })
        .collect()
}

fn shortcuts(exe: &Path, icon: &Path) -> Written {
    let links = links();
    if links.is_empty() {
        return (false, Ok(()));
    }
    let initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
    let mut changed = false;
    let mut result = Ok(());
    for path in links {
        match shortcut(&path, exe, icon) {
            Ok(wrote) => changed |= wrote,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "cannot change a shortcut's icon");
                result = Err(error);
            }
        }
    }
    if initialized {
        unsafe { CoUninitialize() };
    }
    (changed, result)
}

fn shortcut(path: &Path, exe: &Path, icon: &Path) -> windows::core::Result<bool> {
    let same = |a: &[u16], b: &Path| {
        let end = a.iter().position(|c| *c == 0).unwrap_or(a.len());
        String::from_utf16_lossy(&a[..end]).eq_ignore_ascii_case(&b.to_string_lossy())
    };
    let name = HSTRING::from(path);
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let file: IPersistFile = link.cast()?;
        file.Load(&name, windows::Win32::System::Com::STGM_READ)?;
        let mut target = [0u16; 1024];
        link.GetPath(&mut target, std::ptr::null_mut(), 0)?;
        if !same(&target, exe) {
            return Ok(false);
        }
        let (mut current, mut index) = ([0u16; 1024], 0);
        link.GetIconLocation(&mut current, &mut index)?;
        // Without a location of its own a shortcut shows its target's icon.
        if index == 0 && (same(&current, icon) || (current[0] == 0 && icon == exe)) {
            return Ok(false);
        }
        file.Load(&name, STGM_READWRITE)?;
        link.SetIconLocation(&HSTRING::from(icon), 0)?;
        file.Save(&name, true)?;
        SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW, Some(name.as_ptr().cast()), None);
    }
    Ok(true)
}

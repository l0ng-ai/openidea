//! Switches the focused IDE window between Chinese and English input (Windows and macOS).
//!
//! A plugin cannot touch the OS input stack from its WebAssembly sandbox, so this
//! module exposes the native half as desktop commands. The plugin calls a stable
//! IDE action, which invokes these commands in the UI process. On other platforms
//! the commands reject with `unavailable`, which keeps the plugin's capability
//! request honest: it can ask, but the desktop decides what it can actually do.

use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, WebviewWindow};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(windows, target_os = "macos", test))]
mod snapshot;
#[cfg(any(windows, target_os = "macos"))]
pub(super) use snapshot::install_reader;

/// One installed keyboard layout, identified by the Win32 HKL pointer value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct InputMethodLayout {
    pub hkl: String,
    pub language: String,
}

/// The input state observed on the focused window's thread.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct InputMethodState {
    pub language: String,
    pub hkl: String,
    pub ime_open: bool,
}

#[cfg(any(windows, target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InputLanguage {
    En,
    Cn,
}

#[cfg(any(windows, target_os = "macos", test))]
fn parse_language(value: &str) -> IdeResult<InputLanguage> {
    match value.trim().to_ascii_uppercase().as_str() {
        "EN" | "ENGLISH" | "EN-US" | "EN_US" => Ok(InputLanguage::En),
        "CN" | "ZH" | "CHINESE" | "ZH-CN" | "ZH_CN" => Ok(InputLanguage::Cn),
        _ => Err(IdeError::invalid(format!("Unknown input language `{value}`"))),
    }
}

#[cfg(any(windows, test))]
fn parse_hkl(value: &str) -> Option<usize> {
    let value = value.trim();
    let hex = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")).unwrap_or(value);
    if hex.is_empty() {
        return None;
    }
    usize::from_str_radix(hex, 16).ok()
}

#[cfg(any(windows, test))]
fn format_hkl(hkl: usize) -> String {
    format!("{hkl:08x}")
}

#[cfg(any(windows, test))]
fn lang_id(hkl: usize) -> u16 {
    (hkl & 0xFFFF) as u16
}

/// The OS primary language id is the low ten bits of a LANGID.
#[cfg(any(windows, test))]
fn primary_language(hkl: usize) -> u16 {
    lang_id(hkl) & 0x03FF
}

#[cfg(any(windows, test))]
const LANG_ENGLISH: u16 = 0x0009;
#[cfg(any(windows, test))]
const LANG_CHINESE: u16 = 0x0004;
#[cfg(any(windows, test))]
const ENGLISH_HKL: usize = 0x0409;

#[cfg(any(windows, test))]
fn layout_language(hkl: usize) -> &'static str {
    match primary_language(hkl) {
        LANG_CHINESE => "CN",
        LANG_ENGLISH => "EN",
        _ => "OTHER",
    }
}

#[cfg(any(windows, test))]
fn state_language(hkl: usize, ime_open: bool) -> &'static str {
    if layout_language(hkl) == "CN" && ime_open { "CN" } else { "EN" }
}

/// Picks the layout to activate. Explicit HKLs from settings win; otherwise an
/// installed layout of the target language is used. English can reuse the
/// current layout because closing the IME gives alphanumeric input there too.
#[cfg(any(windows, test))]
fn select_layout(layouts: &[usize], current: usize, target: InputLanguage, explicit: Option<&str>) -> IdeResult<usize> {
    // The explicit HKL wins only when it is installed. A configured but unavailable
    // layout (e.g. EN=0409 on a machine with only a Chinese IME) must not abort the
    // switch: closing the Chinese IME with IMM is still a valid way to type English.
    if let Some(hkl) = explicit.and_then(parse_hkl)
        && hkl != 0
        && layouts.contains(&hkl)
    {
        return Ok(hkl);
    }
    let wanted = match target {
        InputLanguage::En => LANG_ENGLISH,
        InputLanguage::Cn => LANG_CHINESE,
    };
    if let Some(hkl) = layouts.iter().copied().find(|hkl| primary_language(*hkl) == wanted) {
        return Ok(hkl);
    }
    match target {
        InputLanguage::En => Ok(if current != 0 { current } else { ENGLISH_HKL }),
        InputLanguage::Cn => {
            Err(IdeError::unavailable("No Chinese keyboard layout is installed; add one in Windows language settings"))
        }
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn input_method_layouts() -> IdeResult<Vec<InputMethodLayout>> {
    #[cfg(windows)]
    {
        let layouts = imp::dispatch_layouts()?;
        Ok(layouts
            .into_iter()
            .map(|hkl| InputMethodLayout { hkl: format_hkl(hkl), language: layout_language(hkl).into() })
            .collect())
    }
    #[cfg(not(windows))]
    {
        Err(IdeError::unavailable("Win32 keyboard layout enumeration is supported only on Windows"))
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn input_method_state(app: AppHandle, window: WebviewWindow) -> IdeResult<InputMethodState> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|error| IdeError::internal(error.to_string()))?.0 as usize;
        imp::dispatch_state(&app, owner)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, window);
        Err(IdeError::unavailable("Automatic input-method switching is not available on this platform (state)"))
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn input_method_set(
    app: AppHandle,
    window: WebviewWindow,
    language: String,
    english_layout: String,
    chinese_layout: String,
) -> IdeResult<InputMethodState> {
    #[cfg(windows)]
    {
        let target = parse_language(&language)?;
        let owner = window.hwnd().map_err(|error| IdeError::internal(error.to_string()))?.0 as usize;
        imp::dispatch_set(&app, owner, target, &english_layout, &chinese_layout)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (english_layout, chinese_layout); // Win32 HKLs
        macos::dispatch(app, window, Some(parse_language(&language)?)).await
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, window, language, english_layout, chinese_layout);
        Err(IdeError::unavailable(
            "Automatic input-method switching is not available on this platform (setting the language)",
        ))
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn input_method_toggle(
    app: AppHandle,
    window: WebviewWindow,
    english_layout: String,
    chinese_layout: String,
) -> IdeResult<InputMethodState> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|error| IdeError::internal(error.to_string()))?.0 as usize;
        let current = imp::dispatch_state(&app, owner)?;
        let target = parse_language(&current.language)?;
        imp::dispatch_set(
            &app,
            owner,
            match target {
                InputLanguage::En => InputLanguage::Cn,
                InputLanguage::Cn => InputLanguage::En,
            },
            &english_layout,
            &chinese_layout,
        )
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (english_layout, chinese_layout); // Win32 HKLs
        macos::dispatch(app, window, None).await
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, window, english_layout, chinese_layout);
        Err(IdeError::unavailable(
            "Automatic input-method switching is not available on this platform (toggling the language)",
        ))
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::mpsc;
    use windows_sys::Win32::UI::Input::Ime::{
        IME_CMODE_ALPHANUMERIC, IME_CMODE_LANGUAGE, IME_CMODE_NATIVE, ImmGetContext, ImmGetConversionStatus,
        ImmGetOpenStatus, ImmReleaseContext, ImmSetConversionStatus, ImmSetOpenStatus,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        ActivateKeyboardLayout, GetKeyboardLayout, GetKeyboardLayoutList, HKL, KLF_ACTIVATE,
    };

    /// Runs an input operation on the UI thread: `ActivateKeyboardLayout` changes
    /// the *calling* thread's layout, and the IMM context belongs to that thread.
    fn dispatch<T: Send + 'static>(
        app: &AppHandle,
        work: impl FnOnce() -> IdeResult<T> + Send + 'static,
    ) -> IdeResult<T> {
        let (tx, rx) = mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(work());
        })
        .map_err(|error| {
            IdeError::internal(format!("Cannot dispatch input-method change to the UI thread: {error}"))
        })?;
        rx.recv().map_err(|error| IdeError::internal(format!("Input-method change was not completed: {error}")))?
    }

    pub(super) fn dispatch_layouts() -> IdeResult<Vec<usize>> {
        let count = unsafe { GetKeyboardLayoutList(0, std::ptr::null_mut()) };
        if count <= 0 {
            return Ok(Vec::new());
        }
        let mut buffer: Vec<HKL> = vec![std::ptr::null_mut(); count as usize];
        let written = unsafe { GetKeyboardLayoutList(count, buffer.as_mut_ptr()) };
        if written <= 0 {
            return Err(IdeError::internal("Cannot enumerate keyboard layouts"));
        }
        Ok(buffer[..written as usize].iter().map(|hkl| *hkl as usize).filter(|hkl| *hkl != 0).collect())
    }

    fn layout_and_open(hwnd: usize) -> IdeResult<(usize, Option<bool>)> {
        // The caller is on the UI thread that owns this window.
        let hkl = unsafe { GetKeyboardLayout(0) } as usize;
        if hkl == 0 {
            return Err(IdeError::internal("Cannot read the focused window's keyboard layout"));
        }
        let hwnd = hwnd as windows_sys::Win32::Foundation::HWND;
        let imc = unsafe { ImmGetContext(hwnd) };
        let open = if imc.is_null() {
            None
        } else {
            let open = unsafe { ImmGetOpenStatus(imc) } != 0;
            unsafe {
                ImmReleaseContext(hwnd, imc);
            }
            Some(open)
        };
        Ok((hkl, open))
    }

    fn read_state(hwnd: usize) -> IdeResult<InputMethodState> {
        let (hkl, open) = layout_and_open(hwnd)?;
        // Preserve the API 1.25 desktop command/event contract.
        let ime_open = open.unwrap_or(false);
        Ok(InputMethodState { language: state_language(hkl, ime_open).into(), hkl: format_hkl(hkl), ime_open })
    }

    pub(super) fn plugin_snapshot(hwnd: usize) -> IdeResult<ide_plugin::InputMethodSnapshot> {
        let (hkl, ime_open) = layout_and_open(hwnd)?;
        let id = lang_id(hkl);
        // A transient LANGID does not identify the language of the current layout.
        let language = if matches!(id, 0x2000 | 0x2400 | 0x2800 | 0x2c00) {
            None
        } else {
            let mut buf = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH, including the terminator.
            let n = unsafe {
                windows_sys::Win32::Globalization::LCIDToLocaleName(
                    u32::from(id),
                    buf.as_mut_ptr(),
                    buf.len() as i32,
                    0,
                )
            };
            (n > 1).then(|| String::from_utf16(&buf[..n as usize - 1]).ok()).flatten()
        };
        Ok(ide_plugin::InputMethodSnapshot { source_id: format_hkl(hkl), language, ime_open })
    }

    pub(super) fn dispatch_state(app: &AppHandle, hwnd: usize) -> IdeResult<InputMethodState> {
        dispatch(app, move || read_state(hwnd))
    }

    pub(super) fn dispatch_set(
        app: &AppHandle,
        hwnd: usize,
        target: InputLanguage,
        english_layout: &str,
        chinese_layout: &str,
    ) -> IdeResult<InputMethodState> {
        let english_layout = english_layout.to_owned();
        let chinese_layout = chinese_layout.to_owned();
        dispatch(app, move || {
            let layouts = dispatch_layouts()?;
            let current = read_state(hwnd)?;
            let current_hkl = parse_hkl(&current.hkl).unwrap_or(0);
            let explicit = match target {
                InputLanguage::En => Some(english_layout.as_str()).filter(|s| !s.is_empty()),
                InputLanguage::Cn => Some(chinese_layout.as_str()).filter(|s| !s.is_empty()),
            };
            let hkl = select_layout(&layouts, current_hkl, target, explicit)?;
            // SAFETY: on the UI thread with a layout from the OS or the user's explicit
            // setting; a null result means Windows rejected it and nothing was changed.
            let previous = unsafe { ActivateKeyboardLayout(hkl as HKL, KLF_ACTIVATE) };
            if previous.is_null() {
                return Err(IdeError::internal(format!("Cannot activate keyboard layout {}", format_hkl(hkl))));
            }
            let hwnd = hwnd as windows_sys::Win32::Foundation::HWND;
            let imc = unsafe { ImmGetContext(hwnd) };
            if !imc.is_null() {
                let mut conversion = 0u32;
                let mut sentence = 0u32;
                unsafe {
                    ImmGetConversionStatus(imc, &mut conversion, &mut sentence);
                }
                let conversion = match target {
                    InputLanguage::Cn => (conversion & !IME_CMODE_LANGUAGE) | IME_CMODE_NATIVE,
                    InputLanguage::En => (conversion & !IME_CMODE_LANGUAGE) | IME_CMODE_ALPHANUMERIC,
                };
                let open = target == InputLanguage::Cn;
                unsafe {
                    ImmSetConversionStatus(imc, conversion, sentence);
                    ImmSetOpenStatus(imc, open as i32);
                    ImmReleaseContext(hwnd, imc);
                }
            }
            read_state(hwnd as usize)
        })
    }
}

// Private workbench IPC. These receipts are not plugin commands or SDK API.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn input_ordering_arm(window: WebviewWindow, active: bool, deliver: bool) -> IdeResult<()> {
    #[cfg(target_os = "macos")]
    {
        crate::macos_input_ordering::arm(window, active, deliver)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, active, deliver);
        Err(IdeError::unavailable("Native input ordering is only available on macOS"))
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn input_ordering_prepare(window: WebviewWindow, navigation: String) -> IdeResult<()> {
    #[cfg(target_os = "macos")]
    {
        crate::macos_input_ordering::prepare(window, &navigation)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, navigation);
        Err(IdeError::unavailable("Native input ordering is only available on macOS"))
    }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn input_ordering_complete(window: WebviewWindow, navigation: String) -> IdeResult<()> {
    #[cfg(target_os = "macos")]
    {
        crate::macos_input_ordering::complete(window, &navigation)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, navigation);
        Err(IdeError::unavailable("Native input ordering is only available on macOS"))
    }
}

/// The same macOS input action, with a private causal token. A late navigation
/// result must not select a source for the next editor/arrow.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn input_ordering_execute(
    app: AppHandle,
    window: WebviewWindow,
    navigation: String,
    action: String,
) -> IdeResult<InputMethodState> {
    #[cfg(target_os = "macos")]
    {
        let request = if action == "TOGGLE" { None } else { Some(parse_language(&action)?) };
        let navigation = crate::macos_input_ordering::navigation_id(&navigation)?;
        macos::dispatch_ordered(app, window, request, navigation).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, window, navigation, action);
        Err(IdeError::unavailable("Native input ordering is only available on macOS"))
    }
}

ide_command::desktop_domain!(
    input_method_layouts,
    input_method_set,
    input_method_state,
    input_method_toggle,
    input_ordering_arm,
    input_ordering_complete,
    input_ordering_execute,
    input_ordering_prepare,
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_language_names() {
        assert_eq!(parse_language("en").unwrap(), InputLanguage::En);
        assert_eq!(parse_language("zh-CN").unwrap(), InputLanguage::Cn);
        assert!(parse_language("fr").is_err());
    }

    #[test]
    fn parses_hkl_values() {
        assert_eq!(parse_hkl("0409"), Some(0x0409));
        assert_eq!(parse_hkl("0x08040804"), Some(0x0804_0804));
        assert_eq!(parse_hkl(""), None);
        assert_eq!(format_hkl(0x0804), "00000804");
    }

    #[test]
    fn classifies_layouts_by_langid() {
        assert_eq!(layout_language(0x0409), "EN");
        assert_eq!(layout_language(0x08040804), "CN");
        assert_eq!(layout_language(0x0412), "OTHER");
        assert_eq!(state_language(0x08040804, true), "CN");
        assert_eq!(state_language(0x08040804, false), "EN");
    }

    #[test]
    fn explicit_layout_wins_and_chinese_without_a_layout_fails() {
        let layouts = [0x0409, 0x0804_0804];
        assert_eq!(select_layout(&layouts, 0x0409, InputLanguage::Cn, Some("08040804")).unwrap(), 0x0804_0804);
        assert_eq!(select_layout(&layouts, 0x0804_0804, InputLanguage::En, None).unwrap(), 0x0409);
        assert!(select_layout(&[0x0409], 0x0409, InputLanguage::Cn, None).is_err());
    }

    #[test]
    fn unavailable_explicit_english_layout_falls_back_to_installed_layout() {
        // A machine with only a Chinese IME can still type English by closing IMM;
        // activating the configured but uninstalled 0409 would fail the whole switch.
        let layouts = [0x0804_0804];
        assert_eq!(select_layout(&layouts, 0x0804_0804, InputLanguage::En, Some("0409")).unwrap(), 0x0804_0804);
    }
}

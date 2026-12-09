//! Starts the system's dictation in a window's focused text field: macOS Dictation (the
//! Edit menu's Start Dictation) or Windows voice typing (Win+H). The spoken text arrives
//! through the platform's text input, like typing, in the language set up in the system.

use ide_core::IdeResult;
use tauri::WebviewWindow;

#[cfg(target_os = "macos")]
pub fn start(window: &WebviewWindow) -> IdeResult<()> {
    crate::macos::start_dictation(window)
}

#[cfg(windows)]
pub fn start(_window: &WebviewWindow) -> IdeResult<()> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VIRTUAL_KEY, VK_H, VK_LWIN,
    };
    let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    // Voice typing has no API to open it; Win+H is its documented shortcut.
    let inputs = [key(VK_LWIN, false), key(VK_H, false), key(VK_H, true), key(VK_LWIN, true)];
    // SAFETY: `inputs` is a valid array of `INPUT` of the given length and size.
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err(ide_core::IdeError::unavailable("voice typing could not be started"))
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn start(_window: &WebviewWindow) -> IdeResult<()> {
    Err(ide_core::IdeError::unavailable("dictation is not available on this system"))
}

//! IPC for OS notification centre toasts.

use ide_command::desktop_command;
use ide_core::IdeResult;
use tauri::{AppHandle, Window};

/// When a balloon is shown and OpenIDEA is unfocused, mirror it to the OS; `silent`: without its sound.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub fn show_system_notification(
    app: AppHandle,
    window: Window,
    title: String,
    body: String,
    silent: bool,
) -> IdeResult<()> {
    crate::system_notifications::show(&app, window.label(), title, body, silent);
    Ok(())
}

ide_command::desktop_domain!(show_system_notification);

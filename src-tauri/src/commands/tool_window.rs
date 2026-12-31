//! The stacking order of detached tool windows and the project window they belong to.

use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use tauri::{Manager, WebviewWindow};

/// Puts the detached tool window `label` of `window` behind it while a dialog is shown there, or
/// back in front. The system keeps a `floating` one, which `window` owns, above its owner, so it is
/// not owned while it is behind.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_tool_window_behind(window: WebviewWindow, label: String, floating: bool, behind: bool) -> IdeResult<()> {
    if !label.starts_with(&format!("toolwindow-{}-", window.label())) {
        return Err(IdeError::invalid("not a tool window of this window"));
    }
    // Closed meanwhile.
    let Some(tool) = window.app_handle().get_webview_window(&label) else { return Ok(()) };
    window
        .run_on_main_thread({
            let owner = window.clone();
            move || {
                if let Err(error) = reorder(&owner, &tool, floating, behind) {
                    tracing::warn!("cannot reorder a tool window: {error}");
                }
            }
        })
        .map_err(|error| IdeError::internal(error.to_string()))
}

#[cfg(target_os = "macos")]
fn reorder(owner: &WebviewWindow, tool: &WebviewWindow, floating: bool, behind: bool) -> tauri::Result<()> {
    use objc2_app_kit::{NSWindow, NSWindowOrderingMode};
    // SAFETY: both windows are alive and this runs on the main thread.
    let (owner, tool) = unsafe { (&*owner.ns_window()?.cast::<NSWindow>(), &*tool.ns_window()?.cast::<NSWindow>()) };
    if behind {
        if floating {
            owner.removeChildWindow(tool);
        }
        tool.orderWindow_relativeTo(NSWindowOrderingMode::Below, owner.windowNumber());
    } else if floating {
        // SAFETY: as above.
        unsafe { owner.addChildWindow_ordered(tool, NSWindowOrderingMode::Above) };
    } else {
        tool.orderWindow_relativeTo(NSWindowOrderingMode::Above, owner.windowNumber());
    }
    Ok(())
}

#[cfg(windows)]
fn reorder(owner: &WebviewWindow, tool: &WebviewWindow, floating: bool, behind: bool) -> tauri::Result<()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWLP_HWNDPARENT, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowLongPtrW, SetWindowPos,
    };
    let (owner, tool) = (owner.hwnd()?.0, tool.hwnd()?.0);
    // SAFETY: both windows are alive and belong to this thread.
    unsafe {
        if floating {
            SetWindowLongPtrW(tool.cast(), GWLP_HWNDPARENT, if behind { 0 } else { owner as isize });
        }
        let after = if behind { owner.cast() } else { HWND_TOP };
        SetWindowPos(tool.cast(), after, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
    Ok(())
}

/// GTK can't place one window behind another: without the owner the page's `setFocus` is enough.
#[cfg(target_os = "linux")]
fn reorder(owner: &WebviewWindow, tool: &WebviewWindow, floating: bool, behind: bool) -> tauri::Result<()> {
    use gtk::prelude::GtkWindowExt;
    if floating {
        let owner = owner.gtk_window()?;
        tool.gtk_window()?.set_transient_for((!behind).then_some(&owner));
    }
    Ok(())
}

ide_command::desktop_domain!(window_tool_window_behind);

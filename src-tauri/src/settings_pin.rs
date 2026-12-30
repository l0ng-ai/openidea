//! Settings is a non-modal, owner-relative floating window, not a globally topmost window.
//! Keep the same webview on toggling so unsaved changes and the current page survive.
use crate::windows::{self, AuxKind};
use ide_core::{IdeError, IdeResult};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};

fn parent_label(label: &str) -> IdeResult<&str> {
    match windows::auxiliary(label) {
        Some((AuxKind::Settings, parent)) if windows::auxiliary(parent).is_none() => Ok(parent),
        _ => Err(IdeError::invalid("not a settings window")),
    }
}

fn error(e: impl std::fmt::Display) -> IdeError {
    IdeError::internal(format!("cannot change settings window pin: {e}"))
}

/// Read/change the native relationship on the UI thread. None means query, not toggle.
/// The owner is derived from the calling Settings window; it cannot be chosen by the frontend.
pub(crate) fn pin(window: &WebviewWindow, desired: Option<bool>) -> IdeResult<bool> {
    parent_label(window.label())?;
    if native::on_main(window)? {
        return apply(window, desired);
    }
    let timeout = Duration::from_secs(2);
    let deadline = Instant::now() + timeout;
    let (tx, rx) = mpsc::sync_channel(1);
    let origin = window.clone();
    window
        .run_on_main_thread(move || {
            let result =
                if Instant::now() < deadline { apply(&origin, desired) } else { Err(error("request expired")) };
            let _ = tx.send(result);
        })
        .map_err(error)?;
    rx.recv_timeout(timeout).map_err(error)?
}

fn apply(window: &WebviewWindow, desired: Option<bool>) -> IdeResult<bool> {
    let app = window.app_handle();
    let live = app.get_webview_window(window.label()).ok_or_else(|| IdeError::not_found("settings window closed"))?;
    if !native::same(window, &live)? {
        return Err(IdeError::not_found("settings window was replaced"));
    }
    let owner = app
        .get_webview_window(parent_label(window.label())?)
        .ok_or_else(|| IdeError::not_found("settings owner closed"))?;
    let pinned = native::pinned(window, &owner)?;
    if let Some(desired) = desired {
        if desired != pinned {
            native::set(window, &owner, desired)?;
        }
        let actual = native::pinned(window, &owner)?;
        if actual != desired {
            return Err(error("native owner did not change"));
        }
        // These affect caption controls / taskbar, not the z-order contract. Always
        // reconcile the controls to the actual relationship, including an idempotent request.
        if let Err(e) = window.set_minimizable(!actual) {
            tracing::warn!("cannot update settings minimizable state: {e}");
        }
        #[cfg(any(windows, target_os = "linux"))]
        if let Err(e) = window.set_skip_taskbar(actual) {
            tracing::warn!("cannot update settings taskbar state: {e}");
        }
        Ok(actual)
    } else {
        Ok(pinned)
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::{GetLastError, HWND, SetLastError},
        System::Threading::GetCurrentThreadId,
        UI::WindowsAndMessaging::{
            GW_OWNER, GWLP_HWNDPARENT, GetWindow, GetWindowThreadProcessId, IsWindow, SWP_FRAMECHANGED, SWP_NOACTIVATE,
            SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetWindowLongPtrW, SetWindowPos,
        },
    };

    fn handle(w: &WebviewWindow) -> IdeResult<HWND> {
        let hwnd = w.hwnd().map_err(error)?.0;
        if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
            return Err(error("window no longer exists"));
        }
        Ok(hwnd)
    }

    pub(super) fn on_main(w: &WebviewWindow) -> IdeResult<bool> {
        Ok(unsafe { GetWindowThreadProcessId(handle(w)?, ptr::null_mut()) == GetCurrentThreadId() })
    }

    pub(super) fn same(a: &WebviewWindow, b: &WebviewWindow) -> IdeResult<bool> {
        Ok(handle(a)? == handle(b)?)
    }

    pub(super) fn pinned(w: &WebviewWindow, owner: &WebviewWindow) -> IdeResult<bool> {
        owner_state(handle(w)?, handle(owner)?)
    }

    fn owner_state(hwnd: HWND, owner: HWND) -> IdeResult<bool> {
        let current = unsafe { GetWindow(hwnd, GW_OWNER) };
        if current == owner {
            Ok(true)
        } else if current.is_null() {
            Ok(false)
        } else {
            Err(error("unexpected existing native owner"))
        }
    }

    pub(super) fn set(w: &WebviewWindow, owner: &WebviewWindow, pinned: bool) -> IdeResult<()> {
        set_owner(handle(w)?, handle(owner)?, pinned)
    }

    fn set_owner(hwnd: HWND, owner: HWND, pinned: bool) -> IdeResult<()> {
        owner_state(hwnd, owner)?;
        let target = if pinned { owner } else { ptr::null_mut() };
        // GWLP_HWNDPARENT changes the OWNER of a top-level window. SetParent would
        // instead turn this separate Settings frame into a client-area child.
        unsafe {
            SetLastError(0);
            let previous = SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, target as isize);
            let status = GetLastError();
            if previous == 0 && status != 0 {
                return Err(error(format!("SetWindowLongPtrW failed: {status}")));
            }
            if GetWindow(hwnd, GW_OWNER) != target {
                return Err(error("native owner verification failed"));
            }
            // Refresh the non-client frame after changing the owner. Never set TOPMOST.
            let _ = SetWindowPos(
                hwnd,
                ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GWL_EXSTYLE, GWL_STYLE, GetWindowLongW, WS_CHILD, WS_EX_TOPMOST,
            WS_OVERLAPPEDWINDOW,
        };

        struct TestWindow(HWND);
        impl TestWindow {
            fn new() -> Self {
                let class = "STATIC".encode_utf16().chain([0]).collect::<Vec<_>>();
                let hwnd = unsafe {
                    CreateWindowExW(
                        0,
                        class.as_ptr(),
                        ptr::null(),
                        WS_OVERLAPPEDWINDOW,
                        0,
                        0,
                        100,
                        100,
                        ptr::null_mut(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                        ptr::null(),
                    )
                };
                assert!(!hwnd.is_null());
                Self(hwnd)
            }
        }
        impl Drop for TestWindow {
            fn drop(&mut self) {
                unsafe {
                    DestroyWindow(self.0);
                }
            }
        }

        #[test]
        fn settings_owner_can_change_without_becoming_a_child_or_topmost() {
            let parent = TestWindow::new();
            let other = TestWindow::new();
            let settings = TestWindow::new();
            assert!(!owner_state(settings.0, parent.0).unwrap());
            set_owner(settings.0, parent.0, true).unwrap();
            assert!(owner_state(settings.0, parent.0).unwrap());
            assert!(owner_state(settings.0, other.0).is_err());
            assert!(set_owner(settings.0, other.0, false).is_err());
            unsafe {
                assert_eq!((GetWindowLongW(settings.0, GWL_STYLE) as u32) & WS_CHILD, 0);
                assert_eq!((GetWindowLongW(settings.0, GWL_EXSTYLE) as u32) & WS_EX_TOPMOST, 0);
                assert!(GetWindow(other.0, GW_OWNER).is_null());
            }
            set_owner(settings.0, parent.0, false).unwrap();
            assert!(!owner_state(settings.0, parent.0).unwrap());
            set_owner(settings.0, parent.0, true).unwrap();
            assert!(owner_state(settings.0, parent.0).unwrap());
        }
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use objc2::{MainThreadMarker, rc::Retained};
    use objc2_app_kit::{NSWindow, NSWindowOrderingMode};

    fn handle(w: &WebviewWindow) -> IdeResult<*mut NSWindow> {
        let p = w.ns_window().map_err(error)?.cast::<NSWindow>();
        if p.is_null() { Err(error("window no longer exists")) } else { Ok(p) }
    }

    pub(super) fn on_main(_: &WebviewWindow) -> IdeResult<bool> {
        Ok(MainThreadMarker::new().is_some())
    }
    pub(super) fn same(a: &WebviewWindow, b: &WebviewWindow) -> IdeResult<bool> {
        Ok(handle(a)? == handle(b)?)
    }
    pub(super) fn pinned(w: &WebviewWindow, owner: &WebviewWindow) -> IdeResult<bool> {
        let child = unsafe { &*handle(w)? };
        match child.parentWindow() {
            None => Ok(false),
            Some(parent) if std::ptr::eq(Retained::as_ptr(&parent), handle(owner)?) => Ok(true),
            Some(_) => Err(error("unexpected existing native owner")),
        }
    }
    pub(super) fn set(w: &WebviewWindow, owner: &WebviewWindow, desired: bool) -> IdeResult<()> {
        if pinned(w, owner)? != desired {
            let child = unsafe { &*handle(w)? };
            let parent = unsafe { &*handle(owner)? };
            if desired {
                unsafe {
                    parent.addChildWindow_ordered(child, NSWindowOrderingMode::Above);
                }
            } else {
                parent.removeChildWindow(child);
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod native {
    use super::*;
    use gtk::prelude::*;

    fn handle(w: &WebviewWindow) -> IdeResult<gtk::Window> {
        Ok(w.gtk_window().map_err(error)?.upcast())
    }
    pub(super) fn on_main(_: &WebviewWindow) -> IdeResult<bool> {
        Ok(gtk::is_initialized_main_thread())
    }
    pub(super) fn same(a: &WebviewWindow, b: &WebviewWindow) -> IdeResult<bool> {
        Ok(handle(a)? == handle(b)?)
    }
    pub(super) fn pinned(w: &WebviewWindow, owner: &WebviewWindow) -> IdeResult<bool> {
        transient_state(&handle(w)?, &handle(owner)?)
    }
    fn transient_state(w: &gtk::Window, owner: &gtk::Window) -> IdeResult<bool> {
        match w.transient_for() {
            None => Ok(false),
            Some(parent) if &parent == owner => Ok(true),
            Some(_) => Err(error("unexpected existing native owner")),
        }
    }
    pub(super) fn set(w: &WebviewWindow, owner: &WebviewWindow, desired: bool) -> IdeResult<()> {
        set_transient(&handle(w)?, &handle(owner)?, desired)
    }
    fn set_transient(w: &gtk::Window, owner: &gtk::Window, desired: bool) -> IdeResult<()> {
        if transient_state(w, owner)? != desired {
            if desired {
                w.set_transient_for(Some(owner));
            } else {
                w.set_transient_for(None::<&gtk::Window>);
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        // A real display is needed; run explicitly under Xvfb + a WM or on the desktop.
        #[test]
        #[ignore = "requires a GTK display"]
        fn settings_transient_owner_is_reversible_and_not_globally_above() {
            gtk::init().expect("GTK display");
            let owner = gtk::Window::new(gtk::WindowType::Toplevel);
            let other = gtk::Window::new(gtk::WindowType::Toplevel);
            let settings = gtk::Window::new(gtk::WindowType::Toplevel);
            owner.set_title("OpenIDEA Pin Test Owner");
            other.set_title("OpenIDEA Pin Test Other Owner");
            settings.set_title("OpenIDEA Pin Test Settings");
            for w in [&owner, &other, &settings] {
                w.set_default_size(160, 120);
                w.show_all();
            }
            fn settle() {
                if let Some(display) = gtk::gdk::Display::default() {
                    display.sync();
                }
                while gtk::events_pending() {
                    gtk::main_iteration_do(false);
                }
            }
            settle();
            assert!(!transient_state(&settings, &owner).unwrap());
            set_transient(&settings, &owner, true).unwrap();
            settle();
            assert!(transient_state(&settings, &owner).unwrap());
            assert!(transient_state(&settings, &other).is_err());
            assert!(set_transient(&settings, &other, false).is_err());
            assert!(other.transient_for().is_none());
            assert!(!settings.window().unwrap().state().contains(gtk::gdk::WindowState::ABOVE));
            set_transient(&settings, &owner, false).unwrap();
            settle();
            assert!(settings.transient_for().is_none());
            assert!(!transient_state(&settings, &owner).unwrap());
            set_transient(&settings, &owner, true).unwrap();
            settle();
            assert!(transient_state(&settings, &owner).unwrap());
            assert!(!settings.window().unwrap().state().contains(gtk::gdk::WindowState::ABOVE));
            settings.close();
            other.close();
            owner.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_owner_is_derived_from_caller_only() {
        assert_eq!(parent_label("settings-main").unwrap(), "main");
        assert_eq!(parent_label("settings-project-2").unwrap(), "project-2");
        for label in ["main", "project-2", "settings-", "settings-settings-main", "diff-main-4"] {
            assert!(parent_label(label).is_err(), "{label}");
        }
    }
}

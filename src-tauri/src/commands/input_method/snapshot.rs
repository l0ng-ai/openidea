//! A one-shot plugin observation. The caller is the window assigned to the plugin invocation,
//! not a label supplied by the plugin. Headless hosts never install this reader.
#[cfg(any(windows, target_os = "macos"))]
use std::{
    sync::{Arc, Weak, mpsc},
    time::{Duration, Instant},
};
#[cfg(any(windows, target_os = "macos"))]
use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(any(windows, target_os = "macos"))]
pub(in crate::commands) fn install_reader(desktop: Weak<AppHandle>, host: &ide_host::plugins::PluginHost) {
    host.set_input_method_reader(Arc::new(move |client| {
        let Some(app) = desktop.upgrade() else { return Ok(None) };
        // The host calls from the plugin actor. A congested desktop must not block it indefinitely.
        let timeout = Duration::from_millis(250);
        let deadline = Instant::now() + timeout;
        // Bind the native window that owns this invocation now, not a future window
        // that happens to reuse its label while main-thread work is queued.
        let Some(origin) = app.get_webview_window(client) else {
            return Ok(None);
        };
        let app_for_read = app.clone();
        let label = client.to_owned();
        let (tx, rx) = mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let result = only_while_focused(
                || {
                    Instant::now() < deadline
                        && app_for_read
                            .get_webview_window(&label)
                            .is_some_and(|live| same_instance(native_id(&origin), native_id(&live)) && focused(&origin))
                },
                || sample(&origin),
            );
            let _ = tx.send(result);
        })
        .map_err(|e| ide_plugin::HostError::Failed(e.to_string()))?;
        match rx.recv_timeout(timeout) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(ide_plugin::HostError::Failed("Input method read did not complete".into()))
            }
        }
    }));
}

fn same_instance(origin: Option<usize>, live: Option<usize>) -> bool {
    origin.is_some() && origin == live
}

fn only_while_focused<T, E>(
    mut focused: impl FnMut() -> bool,
    sample: impl FnOnce() -> Result<Option<T>, E>,
) -> Result<Option<T>, E> {
    if !focused() {
        return Ok(None);
    }
    let result = sample();
    if focused() { result } else { Ok(None) }
}

#[cfg(windows)]
fn native_id(window: &WebviewWindow) -> Option<usize> {
    window.hwnd().ok().map(|h| h.0 as usize).filter(|id| *id != 0)
}
#[cfg(target_os = "macos")]
fn native_id(window: &WebviewWindow) -> Option<usize> {
    window.ns_window().ok().map(|p| p as usize).filter(|id| *id != 0)
}

#[cfg(windows)]
fn focused(window: &WebviewWindow) -> bool {
    window.hwnd().is_ok_and(|owner| {
        !owner.0.is_null() && owner.0 == unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
    })
}
#[cfg(windows)]
fn sample(window: &WebviewWindow) -> Result<Option<ide_plugin::InputMethodSnapshot>, ide_plugin::HostError> {
    let hwnd = window.hwnd().map_err(|e| ide_plugin::HostError::Failed(e.to_string()))?;
    super::imp::plugin_snapshot(hwnd.0 as usize).map(Some).map_err(|e| ide_plugin::HostError::Failed(e.to_string()))
}
#[cfg(target_os = "macos")]
fn focused(window: &WebviewWindow) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else { return false };
    let app = NSApplication::sharedApplication(mtm);
    // A background app can retain a formerly key NSWindow; require both checks.
    app.isActive()
        && app.keyWindow().is_some_and(|key| {
            window
                .ns_window()
                .is_ok_and(|owner| std::ptr::eq(owner.cast_const(), (&*key as *const objc2_app_kit::NSWindow).cast()))
        })
}
#[cfg(target_os = "macos")]
fn sample(_: &WebviewWindow) -> Result<Option<ide_plugin::InputMethodSnapshot>, ide_plugin::HostError> {
    Ok(macos::current().map(|(source_id, language)| ide_plugin::InputMethodSnapshot {
        source_id,
        language,
        ime_open: None,
    }))
}
#[cfg(target_os = "macos")]
mod macos;

#[cfg(test)]
mod tests {
    use super::{only_while_focused, same_instance};

    #[test]
    fn reopened_window_with_the_same_label_is_not_the_invoker() {
        assert!(!same_instance(None, None));
        assert!(!same_instance(Some(1), None));
        let mut registered = [Some(1), Some(2)].into_iter();
        assert_eq!(
            only_while_focused(|| same_instance(Some(1), registered.next().unwrap()), || Ok::<_, ()>(Some(9))),
            Ok(None)
        );
        assert_eq!(
            only_while_focused(
                || same_instance(Some(1), Some(2)),
                || -> Result<Option<u8>, ()> { panic!("replacement window was read") }
            ),
            Ok(None)
        );
    }
    #[test]
    fn background_and_focus_loss_never_disclose_a_snapshot() {
        assert_eq!(
            only_while_focused(|| false, || -> Result<Option<u8>, ()> { panic!("background was read") }),
            Ok(None)
        );
        let mut checks = [true, false].into_iter();
        assert_eq!(only_while_focused(|| checks.next().unwrap(), || Ok::<_, ()>(Some(9))), Ok(None));
        assert_eq!(only_while_focused(|| true, || Ok::<_, ()>(Some(9))), Ok(Some(9)));
    }
}

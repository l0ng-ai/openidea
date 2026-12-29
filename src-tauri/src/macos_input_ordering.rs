//! Desktop-only bridge to the AppKit ordering core. No guest-visible API.
use ide_core::{IdeError, IdeResult};
use std::ffi::{CString, c_char, c_void};
use tauri::{Manager, WebviewWindow};

unsafe extern "C" {
    fn OIInputOrderingArm(view: *mut c_void, active: bool, deliver: bool);
    fn OIInputOrderingPrepare(view: *mut c_void, navigation: u64);
    fn OIInputOrderingComplete(view: *mut c_void, navigation: u64);
    fn OIInputOrderingCanExecute(window: *mut c_void, navigation: u64) -> bool;
    fn OIInputOrderingFinish(window: *mut c_void, navigation: u64, source: *const c_char);
}

fn on_view(window: WebviewWindow, call: impl FnOnce(*mut c_void) + Send + 'static) -> IdeResult<()> {
    window
        .with_webview(move |webview| {
            let view = webview.inner().cast::<c_void>();
            if !view.is_null() {
                call(view);
            }
        })
        .map_err(|e| IdeError::internal(e.to_string()))
}

pub(crate) fn navigation_id(navigation: &str) -> IdeResult<u64> {
    navigation.parse().ok().filter(|id| *id != 0).ok_or_else(|| IdeError::invalid("Invalid input navigation"))
}

fn eligible(window: &WebviewWindow) -> bool {
    window.try_state::<crate::state::AppState>().is_some_and(|state| {
        state.plugins.input_ordering_eligible(crate::state::AppState::owner_window(window.label()))
    })
}

pub fn arm(window: WebviewWindow, active: bool, deliver: bool) -> IdeResult<()> {
    if active && !eligible(&window) {
        // Let the core return held original input if its native owner still matches.
        return on_view(window, move |view| unsafe { OIInputOrderingArm(view, false, true) });
    }
    on_view(window, move |view| unsafe { OIInputOrderingArm(view, active, deliver) })
}

pub fn prepare(window: WebviewWindow, navigation: &str) -> IdeResult<()> {
    let navigation = navigation_id(navigation)?;
    on_view(window, move |view| unsafe { OIInputOrderingPrepare(view, navigation) })
}

pub fn complete(window: WebviewWindow, navigation: &str) -> IdeResult<()> {
    let navigation = navigation_id(navigation)?;
    on_view(window, move |view| unsafe { OIInputOrderingComplete(view, navigation) })
}

// Called only in the existing native main-thread switch dispatch. Unlike a
// post-command JS receipt, this rejects stale actions before touching TIS.
pub fn can_execute(window: &WebviewWindow, navigation: u64) -> bool {
    eligible(window) && window.ns_window().is_ok_and(|raw| unsafe { OIInputOrderingCanExecute(raw.cast(), navigation) })
}

pub fn finish(window: &WebviewWindow, navigation: u64, source: Option<&str>) {
    let Ok(raw) = window.ns_window() else { return };
    let source = source.and_then(|id| CString::new(id).ok());
    unsafe {
        OIInputOrderingFinish(raw.cast(), navigation, source.as_ref().map_or(std::ptr::null(), |id| id.as_ptr()))
    };
}

//! Text Input Services returns opaque input-source identifiers, not the text being typed.
use super::{AppHandle, IdeError, IdeResult, InputLanguage, InputMethodState, WebviewWindow, snapshot};
use std::{
    ffi::{CStr, c_char, c_void},
    ptr,
};

type Ref = *const c_void;
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn TISCreateInputSourceList(properties: Ref, include_all: u8) -> Ref;
    fn TISSelectInputSource(source: Ref) -> i32;
    static kTISPropertyInputSourceIsSelectCapable: Ref;
    static kTISPropertyInputSourceCategory: Ref;
    static kTISCategoryKeyboardInputSource: Ref;
    fn TISCopyCurrentKeyboardInputSource() -> Ref;
    fn TISGetInputSourceProperty(source: Ref, key: Ref) -> Ref;
    static kTISPropertyInputSourceID: Ref;
    static kTISPropertyInputSourceLanguages: Ref;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: Ref;
    fn CFRelease(object: Ref);
    fn CFGetTypeID(object: Ref) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetCount(array: Ref) -> isize;
    fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
    fn CFStringGetCString(string: Ref, buffer: *mut c_char, size: isize, encoding: u32) -> u8;
}
struct Owned(Ref);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

fn copy_string(value: Ref) -> Option<String> {
    if value.is_null() || unsafe { CFGetTypeID(value) != CFStringGetTypeID() } {
        return None;
    }
    let mut bytes = [0u8; 1024];
    let ok = unsafe { CFStringGetCString(value, bytes.as_mut_ptr().cast(), bytes.len() as isize, 0x08000100) }; // UTF-8
    if ok == 0 {
        return None;
    }
    let s = CStr::from_bytes_until_nul(&bytes).ok()?.to_str().ok()?;
    (!s.is_empty()).then(|| s.to_owned())
}

pub(super) fn current() -> Option<(String, Option<String>)> {
    let raw = unsafe { TISCopyCurrentKeyboardInputSource() };
    if raw.is_null() {
        return None;
    }
    let src = Owned(raw);
    // SAFETY: property references are borrowed and never outlive the retained source.
    let id = copy_string(unsafe { TISGetInputSourceProperty(src.0, kTISPropertyInputSourceID) })?;
    let langs = unsafe { TISGetInputSourceProperty(src.0, kTISPropertyInputSourceLanguages) };
    let mut lang = ptr::null();
    if !langs.is_null() && unsafe { CFGetTypeID(langs) == CFArrayGetTypeID() && CFArrayGetCount(langs) == 1 } {
        lang = unsafe { CFArrayGetValueAtIndex(langs, 0) };
    }
    // TIS returns BCP 47 language codes. Multiple supported languages do not establish which is active.
    let language = copy_string(lang).filter(|s| {
        s.split('-').all(|part| !part.is_empty() && part.len() <= 8 && part.bytes().all(|c| c.is_ascii_alphanumeric()))
    });
    Some((id, language))
}

fn classify(primary: &str) -> Option<InputLanguage> {
    match primary.split(['-', '_']).next()? {
        "en" => Some(InputLanguage::En),
        "zh" => Some(InputLanguage::Cn),
        _ => None,
    }
}

// Unlike the read-only snapshot, selection uses the primary language (ABC supports many).
fn primary_language(source: Ref) -> Option<InputLanguage> {
    unsafe {
        let langs = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages);
        if langs.is_null() || CFGetTypeID(langs) != CFArrayGetTypeID() || CFArrayGetCount(langs) == 0 {
            return None;
        }
        classify(&copy_string(CFArrayGetValueAtIndex(langs, 0))?)
    }
}

fn target_language(request: Option<InputLanguage>, active: Option<InputLanguage>) -> InputLanguage {
    request.unwrap_or(if active == Some(InputLanguage::Cn) { InputLanguage::En } else { InputLanguage::Cn })
}

fn verify_selection(status: i32, wanted: &str, read: impl FnOnce() -> Option<String>) -> IdeResult<()> {
    if status != 0 {
        return Err(IdeError::unavailable(format!("TISSelectInputSource failed ({status})")));
    }
    if read().as_deref() != Some(wanted) {
        return Err(IdeError::unavailable("macOS did not select the requested keyboard input source"));
    }
    Ok(())
}

fn while_focused<T>(
    in_time: bool,
    focused: impl FnOnce() -> bool,
    apply: impl FnOnce() -> IdeResult<T>,
) -> IdeResult<T> {
    if !in_time || !focused() {
        return Err(IdeError::unavailable("Input-method request expired or the window lost focus"));
    }
    apply()
}

fn switch(request: Option<InputLanguage>) -> IdeResult<InputMethodState> {
    let missing = || IdeError::unavailable("Cannot determine the current macOS keyboard input source");
    let raw = unsafe { TISCopyCurrentKeyboardInputSource() };
    if raw.is_null() {
        return Err(missing());
    }
    let active = Owned(raw);
    let language = primary_language(active.0);
    let target = target_language(request, language);
    let id = |s| copy_string(unsafe { TISGetInputSourceProperty(s, kTISPropertyInputSourceID) });
    let source_id = if language == Some(target) {
        id(active.0).ok_or_else(missing)?
    } else {
        // false limits the list to enabled sources. Skip parent IMEs, palettes and non-selectable modes.
        let raw = unsafe { TISCreateInputSourceList(ptr::null(), 0) };
        if raw.is_null() {
            return Err(IdeError::unavailable("Cannot list macOS keyboard input sources"));
        }
        let list = Owned(raw);
        // SAFETY: the retained array owns each borrowed source through selection.
        let (source, wanted) = (0..unsafe { CFArrayGetCount(list.0) })
            .find_map(|i| unsafe {
                let s = CFArrayGetValueAtIndex(list.0, i);
                if TISGetInputSourceProperty(s, kTISPropertyInputSourceCategory) != kTISCategoryKeyboardInputSource
                    || TISGetInputSourceProperty(s, kTISPropertyInputSourceIsSelectCapable) != kCFBooleanTrue
                    || primary_language(s) != Some(target)
                {
                    return None;
                }
                Some((s, id(s)?))
            })
            .ok_or_else(|| IdeError::unavailable(format!("No enabled macOS keyboard input source for {target:?}")))?;
        let status = unsafe { TISSelectInputSource(source) };
        verify_selection(status, &wanted, || current().map(|(id, _)| id))?;
        wanted
    };
    let chinese = target == InputLanguage::Cn;
    Ok(InputMethodState { language: if chinese { "CN" } else { "EN" }.into(), hkl: source_id, ime_open: chinese })
}

pub(super) async fn dispatch(
    app: AppHandle,
    window: WebviewWindow,
    request: Option<InputLanguage>,
) -> IdeResult<InputMethodState> {
    dispatch_inner(app, window, request, None).await
}

pub(super) async fn dispatch_ordered(
    app: AppHandle,
    window: WebviewWindow,
    request: Option<InputLanguage>,
    navigation: u64,
) -> IdeResult<InputMethodState> {
    dispatch_inner(app, window, request, Some(navigation)).await
}

async fn dispatch_inner(
    app: AppHandle,
    window: WebviewWindow,
    request: Option<InputLanguage>,
    navigation: Option<u64>,
) -> IdeResult<InputMethodState> {
    use std::time::{Duration, Instant};
    let (tx, rx) = tokio::sync::oneshot::channel();
    let deadline = Instant::now() + Duration::from_millis(250);
    app.run_on_main_thread(move || {
        let result = while_focused(
            !tx.is_closed()
                && Instant::now() < deadline
                && navigation.is_none_or(|id| crate::macos_input_ordering::can_execute(&window, id)),
            || snapshot::focused(&window),
            || switch(request),
        );
        if let Some(id) = navigation {
            crate::macos_input_ordering::finish(&window, id, result.as_ref().ok().map(|state| state.hkl.as_str()));
        }
        let _ = tx.send(result);
    })
    .map_err(|e| IdeError::internal(e.to_string()))?;
    rx.await.map_err(|_| IdeError::internal("Input-method dispatch did not complete"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(allocator: Ref, bytes: *const c_char, encoding: u32) -> Ref;
    }

    #[test]
    fn expired_or_background_commands_never_touch_the_input_source() {
        let forbidden = || -> IdeResult<()> { panic!("unexpected selection") };
        assert!(while_focused(false, || true, forbidden).is_err());
        assert!(while_focused(true, || false, forbidden).is_err());
        assert_eq!(while_focused(true, || true, || Ok(3)).unwrap(), 3);
    }

    #[test]
    fn selection_rejects_system_errors_missing_and_stale_readback() {
        assert!(verify_selection(-50, "abc", || panic!("read after failed selection")).is_err());
        assert!(verify_selection(0, "abc", || None).is_err());
        assert!(verify_selection(0, "abc", || Some("pinyin".into())).is_err());
        assert!(verify_selection(0, "abc", || Some("abc".into())).is_ok());
    }

    #[test]
    fn toggle_uses_the_primary_language_and_explicit_requests_win() {
        use InputLanguage::{Cn, En};
        assert_eq!(target_language(None, classify("zh-Hans")), En);
        assert_eq!(target_language(None, classify("zh_Hant")), En);
        assert_eq!(target_language(None, classify("en-US")), Cn);
        assert_eq!(target_language(Some(En), Some(En)), En);
        assert_eq!(target_language(Some(Cn), None), Cn);
        assert_eq!(classify("zho"), None);
        assert_eq!(classify("ja"), None);
    }

    #[test]
    fn cf_copy_accepts_strings_and_rejects_missing_or_wrong_property_types() {
        let value =
            Owned(unsafe { CFStringCreateWithCString(ptr::null(), c"example.input.拼音".as_ptr(), 0x08000100) });
        assert!(!value.0.is_null());
        assert_eq!(copy_string(value.0).as_deref(), Some("example.input.拼音"));
        assert!(copy_string(ptr::null()).is_none());
        assert!(copy_string(unsafe { kCFBooleanTrue }).is_none());
    }
}

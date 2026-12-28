//! Text Input Services returns opaque input-source identifiers, not the text being typed.
//! This module only copies properties of the currently selected source.
use std::{
    ffi::{CStr, c_char, c_void},
    ptr,
};

type Ref = *const c_void;
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn TISCopyCurrentKeyboardInputSource() -> Ref;
    fn TISGetInputSourceProperty(source: Ref, key: Ref) -> Ref;
    static kTISPropertyInputSourceID: Ref;
    static kTISPropertyInputSourceLanguages: Ref;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(object: Ref);
    fn CFGetTypeID(object: Ref) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetCount(array: Ref) -> isize;
    fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
    fn CFStringGetCString(string: Ref, buffer: *mut c_char, size: isize, encoding: u32) -> u8;
}
struct Source(Ref);
impl Drop for Source {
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
    let src = Source(raw);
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

#[cfg(test)]
mod tests {
    use super::*;
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(allocator: Ref, bytes: *const c_char, encoding: u32) -> Ref;
        static kCFBooleanTrue: Ref;
    }

    #[test]
    fn cf_copy_accepts_strings_and_rejects_missing_or_wrong_property_types() {
        let value =
            Source(unsafe { CFStringCreateWithCString(ptr::null(), c"example.input.拼音".as_ptr(), 0x08000100) });
        assert!(!value.0.is_null());
        assert_eq!(copy_string(value.0).as_deref(), Some("example.input.拼音"));
        assert!(copy_string(ptr::null()).is_none());
        assert!(copy_string(unsafe { kCFBooleanTrue }).is_none());
    }
}

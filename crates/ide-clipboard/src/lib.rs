//! The file list on the OS clipboard: what Explorer copies when the user
//! copies files, so the project view can paste them, and what the project view
//! writes so Explorer can paste the files it copied (IDEA does both). The
//! written list comes with the file names as text, so a paste into an editor
//! inserts them instead of doing nothing (#1878).
//!
//! Windows keeps it as `CF_HDROP`: a `DROPFILES` header and a double-NUL
//! terminated list of absolute paths, wide when `fWide` is set. The data is set
//! in full rather than rendered on demand, so no window or message loop is
//! needed and the list survives after `CloseClipboard`.
//!
//! macOS keeps one `public.file-url` item per file on the general
//! `NSPasteboard`; `NSURL` reads and writes them, so Finder's copies paste here
//! and ours paste in Finder.
//! On macOS, [`files`], [`has_files`] and [`set_files`] must run on the main
//! thread: AppKit and WebKit also access the general pasteboard there, and its
//! mutable type cache cannot be protected by a mutex in this crate.
//!
//! Linux keeps it as `text/uri-list` (Dolphin, Nautilus and most file
//! managers) or GNOME's `x-special/gnome-copied-files` (`copy` or `cut`, then
//! one URI per line), read and written through the GTK clipboard on X11 and
//! Wayland alike; [`request_files`] reads it without blocking the main loop.
//! Other platforms are not wired up: [`files`] is empty and [`set_files`]
//! fails there.
//!
//! [`png`] reads an image (a screenshot) for the project view's Paste, which
//! saves it as a file: `public.png` or `public.tiff` on macOS, the registered
//! `PNG` format or `CF_DIB` on Windows. Linux reads it through GTK in the app.

use std::path::PathBuf;

#[cfg(any(windows, test))]
mod image;

/// Writes a PNG as a native image, independently of WebView clipboard permissions.
/// Call on the main thread on macOS and Linux; `owner` is a window handle on Windows.
pub fn set_png(png: &[u8], owner: usize) -> std::io::Result<()> {
    if png.get(..8) != Some(b"\x89PNG\r\n\x1a\n") || png.get(12..16) != Some(b"IHDR") || png.len() < 24 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid clipboard image"));
    }
    let width = u32::from_be_bytes(png[16..20].try_into().unwrap()) as usize;
    let height = u32::from_be_bytes(png[20..24].try_into().unwrap()) as usize;
    if width == 0
        || height == 0
        || !width
            .checked_mul(height)
            .and_then(|pixels| pixels.checked_mul(4))
            .is_some_and(|size| size <= 64 * 1024 * 1024)
    {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Clipboard image is too large"));
    }
    imp::set_png(png, owner)
}

/// Replaces every clipboard flavor with plain text. `owner` is the calling window
/// handle on Windows, ignored elsewhere. Call on the main thread on macOS and Linux.
pub fn set_text(text: &str, owner: usize) -> std::io::Result<()> {
    imp::set_text(text, owner)
}

/// The clipboard's plain text. None when macOS holds none, or when Windows cannot
/// open the clipboard; empty when Windows holds none. Call on the main thread on
/// macOS; Linux reads it asynchronously through GTK in the app.
#[cfg(any(windows, target_os = "macos"))]
pub fn text() -> Option<String> {
    imp::text()
}

/// Whether plain text is advertised, without requesting it from the clipboard
/// owner. Call on the main thread on macOS and Linux.
pub fn has_text() -> bool {
    imp::has_text()
}

/// A number that changes whenever the clipboard does, read without asking the clipboard's
/// owner for anything. Call on the main thread on macOS.
#[cfg(any(windows, target_os = "macos"))]
pub fn change_count() -> u32 {
    imp::change_count()
}

/// The clipboard's image as PNG bytes, None when it holds none. Call on the main
/// thread on macOS.
#[cfg(any(windows, target_os = "macos"))]
pub fn png() -> Option<Vec<u8>> {
    imp::png()
}

/// Whether the clipboard holds an image, without reading it. Call on the main
/// thread on macOS and Linux.
pub fn has_image() -> bool {
    imp::has_image()
}

/// Size of `DROPFILES`: `pFiles`, `pt` (two `LONG`s), `fNC`, `fWide`.
const HEADER: usize = 20;

/// The absolute paths on the clipboard, empty when it holds no file list.
/// Read failures remain errors so callers can retain an internal copy.
/// Empty on Linux, where [`request_files`] reads it.
pub fn files() -> std::io::Result<Vec<PathBuf>> {
    imp::files()
}

/// Whether the clipboard holds a file list, without reading it.
pub fn has_files() -> bool {
    imp::has_files()
}

/// Replaces the clipboard with `paths`. True only when the file list was
/// accepted; writing just the accompanying text is not a successful hand-off.
pub fn set_files(paths: &[PathBuf]) -> bool {
    if paths.is_empty() {
        return false;
    }
    imp::set_files(paths)
}

/// The text flavor written beside the file list: the files' names, one per
/// line. An editor paste inserts names, not the absolute paths the file list
/// keeps for Explorer (#1878; IDEA's text flavor is names too). A path with no
/// file name (a root like `C:\`) keeps its whole path.
#[cfg(any(windows, target_os = "macos", target_os = "linux", test))]
fn names_text(paths: &[PathBuf], separator: &str) -> String {
    paths
        .iter()
        .map(|p| {
            p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string_lossy().into_owned())
        })
        .collect::<Vec<_>>()
        .join(separator)
}

/// The `file://` URIs in a `text/uri-list` or `x-special/gnome-copied-files`
/// payload as local paths: comments, the `copy`/`cut` line and URIs for other
/// hosts or schemes are skipped.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn uri_list_paths(text: &str) -> Vec<PathBuf> {
    text.lines().map(str::trim).filter(|line| !line.starts_with('#')).filter_map(uri_to_path).collect()
}

/// A local `file://` URI (`file:///a%20b` or `file://localhost/a%20b`) as a
/// path; its percent-escapes are raw bytes, as GLib writes them.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn uri_to_path(uri: &str) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let rest = uri.strip_prefix("file://")?;
    let path = if rest.starts_with('/') { rest } else { rest.strip_prefix("localhost")? };
    let path = path.split(['?', '#']).next()?;
    if !path.starts_with('/') {
        return None;
    }
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped =
            (bytes[i] == b'%').then(|| Some((hex(*bytes.get(i + 1)?)? << 4) | hex(*bytes.get(i + 2)?)?)).flatten();
        match escaped {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    Some(PathBuf::from(std::ffi::OsString::from_vec(out)))
}

/// `path` as a `file://` URI, every byte outside the unreserved set and `/`
/// percent-escaped.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn file_uri(path: &std::path::Path) -> String {
    use std::fmt::Write;
    use std::os::unix::ffi::OsStrExt;
    let mut uri = String::from("file://");
    for &b in path.as_os_str().as_bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
            uri.push(b as char);
        } else {
            let _ = write!(uri, "%{b:02X}");
        }
    }
    uri
}

/// Reads the clipboard's file list without blocking: `text/uri-list` first,
/// then GNOME's list, and calls `done` with the paths (empty without a list).
/// Call on the main thread; `done` runs there later.
#[cfg(target_os = "linux")]
pub fn request_files(done: impl FnOnce(Vec<PathBuf>) + 'static) {
    use gtk::gdk::{Atom, SELECTION_CLIPBOARD};
    fn paths_in(data: &gtk::SelectionData) -> Vec<PathBuf> {
        // A failed request has a negative length and no data.
        if data.length() <= 0 { Vec::new() } else { uri_list_paths(&String::from_utf8_lossy(&data.data())) }
    }
    gtk::Clipboard::get(&SELECTION_CLIPBOARD).request_contents(&Atom::intern(imp::URI_LIST), move |board, data| {
        let paths = paths_in(data);
        if !paths.is_empty() {
            return done(paths);
        }
        board.request_contents(&Atom::intern(imp::GNOME_COPIED), move |_, data| done(paths_in(data)));
    });
}

/// `DROPFILES` for `paths`, in the wide form so names outside the ANSI code
/// page survive. Empty paths are skipped. The entries are Windows paths, so
/// `/` separators — the form paths cross the IPC boundary with — become `\`
/// before they are written (#9538). The Windows `set_files` is the only
/// production caller of `encode` in this crate.
pub fn encode(paths: &[PathBuf]) -> Vec<u8> {
    let mut units: Vec<u16> = Vec::new();
    for path in paths {
        let path = path.to_string_lossy().replace('/', "\\");
        if path.is_empty() {
            continue;
        }
        units.extend(path.encode_utf16());
        units.push(0);
    }
    // The list ends with an empty string: with one path, two NULs in a row.
    units.push(0);
    let mut out = Vec::with_capacity(HEADER + units.len() * 2);
    out.extend_from_slice(&(HEADER as u32).to_le_bytes()); // pFiles: list starts after the header
    out.extend_from_slice(&[0u8; 8]); // pt: the drop point, unused
    out.extend_from_slice(&0u32.to_le_bytes()); // fNC: not a file manager drop
    out.extend_from_slice(&1u32.to_le_bytes()); // fWide: UTF-16 paths
    for unit in units {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

/// The paths of a `DROPFILES` block, stopping at the empty string that ends the
/// list. An ANSI list (pre-Unicode writers) is decoded as UTF-8, lossily.
pub fn decode(bytes: &[u8]) -> Vec<PathBuf> {
    if bytes.len() < HEADER {
        return Vec::new();
    }
    let offset = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let wide = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) != 0;
    if offset >= bytes.len() {
        return Vec::new();
    }
    let body = &bytes[offset..];
    let mut out = Vec::new();
    if wide {
        let mut current: Vec<u16> = Vec::new();
        for chunk in body.as_chunks::<2>().0 {
            let unit = u16::from_le_bytes(*chunk);
            if unit != 0 {
                current.push(unit);
            } else if current.is_empty() {
                break;
            } else {
                out.push(PathBuf::from(String::from_utf16_lossy(&current)));
                current.clear();
            }
        }
    } else {
        for part in body.split(|b| *b == 0) {
            if part.is_empty() {
                break;
            }
            out.push(PathBuf::from(String::from_utf8_lossy(part).into_owned()));
        }
    }
    out
}

/// A `CF_UNICODETEXT` block as a string: UTF-16LE up to the first NUL. The block
/// may be larger than the text, and a malformed one may lack the NUL.
#[cfg(any(windows, test))]
fn unicode_text(bytes: &[u8]) -> String {
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = pairs.iter().map(|&pair| u16::from_le_bytes(pair)).take_while(|&unit| unit != 0).collect();
    String::from_utf16_lossy(&units)
}

/// `BI_RGB` and `BI_BITFIELDS`: uncompressed pixels, the forms screenshots take.
#[cfg(any(windows, test))]
const BI_RGB: u32 = 0;
#[cfg(any(windows, test))]
const BI_BITFIELDS: u32 = 3;

/// A packed DIB (`BITMAPINFOHEADER` or a later header, then the pixels) as PNG.
/// Only 24- and 32-bit uncompressed bitmaps, which is what screenshots and
/// copied images are; None for anything else. A 32-bit bitmap whose alpha is
/// all zero (most writers leave it unset) is opaque.
#[cfg(any(windows, test))]
fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
    let u32_at = |at: usize| dib.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let header = u32_at(0)? as usize;
    let width = u32_at(4)? as i32;
    let height = u32_at(8)? as i32;
    let bits = u16::from_le_bytes([*dib.get(14)?, *dib.get(15)?]);
    let compression = u32_at(16)?;
    if header < 40 || width <= 0 || height == 0 || !matches!(bits, 24 | 32) {
        return None;
    }
    if compression != BI_RGB && !(compression == BI_BITFIELDS && bits == 32) {
        return None;
    }
    // A `BITMAPINFOHEADER` keeps the three bitfield masks after it; later
    // headers hold them inside. Masks other than BGRA's are not supported.
    let masks = if compression == BI_BITFIELDS && header == 40 { 12 } else { 0 };
    let colors = u32_at(32)? as usize;
    let (width, rows) = (width as usize, height.unsigned_abs() as usize);
    let stride = (width * bits as usize).div_ceil(32) * 4;
    let start = header + masks + colors * 4;
    let pixels = dib.get(start..start.checked_add(stride.checked_mul(rows)?)?)?;
    let step = bits as usize / 8;
    let mut rgba = Vec::with_capacity(width * rows * 4);
    for row in 0..rows {
        // A positive height stores the bottom row first.
        let source = if height > 0 { rows - 1 - row } else { row };
        let line = &pixels[source * stride..source * stride + width * step];
        for px in line.chunks_exact(step) {
            rgba.extend_from_slice(&[px[2], px[1], px[0], if step == 4 { px[3] } else { 255 }]);
        }
    }
    if step == 4 && rgba.as_chunks::<4>().0.iter().all(|px| px[3] == 0) {
        rgba.as_chunks_mut::<4>().0.iter_mut().for_each(|px| px[3] = 255);
    }
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width as u32, rows as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(&rgba).ok()?;
    Some(out)
}

#[cfg(windows)]
mod imp {
    use super::{HEADER, decode, dib_to_png, encode, names_text, unicode_text};
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::ptr;
    use std::time::Duration;

    /// `CF_HDROP`, the clipboard format holding a file list.
    const CF_HDROP: u32 = 15;
    /// `CF_UNICODETEXT`, so an editor paste of copied files inserts the paths.
    const CF_UNICODETEXT: u32 = 13;

    /// An `HGLOBAL` or a `HANDLE`: both are opaque pointers here.
    type Handle = *mut c_void;

    const GMEM_MOVEABLE: u32 = 0x0002;
    /// Another process holds the clipboard only while it copies; retrying beats
    /// reporting "no files" for a paste the user just made.
    const OPEN_ATTEMPTS: usize = 10;
    const OPEN_RETRY: Duration = Duration::from_millis(20);

    /// WARNING: reading or writing the clipboard from two threads at once crashes the whole
    /// process. `OpenClipboard(NULL)` does not keep the other threads of this process out, and
    /// a second `GetClipboardData` can free the block the first thread is still reading, so
    /// `GlobalSize` finds a corrupted heap and Windows ends the app with 0xc0000374 (#6388:
    /// restoring a minimized window starts several reads). Every function below that opens the
    /// clipboard holds this lock from before `OpenClipboard` until after `CloseClipboard`.
    static CLIPBOARD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        CLIPBOARD.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenClipboard(owner: Handle) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn GetClipboardData(format: u32) -> Handle;
        fn SetClipboardData(format: u32, memory: Handle) -> Handle;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardSequenceNumber() -> u32;
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
    }

    /// `CF_DIB`: Windows synthesizes it from `CF_BITMAP` and `CF_DIBV5`, so every
    /// bitmap on the clipboard reads as one.
    const CF_DIB: u32 = 8;
    const CF_DIBV5: u32 = 17;

    /// The `PNG` format browsers and the Snipping Tool add beside the bitmap; it
    /// keeps transparency, so it is read first.
    fn png_format() -> u32 {
        let name: Vec<u16> = "PNG\0".encode_utf16().collect();
        unsafe { RegisterClipboardFormatW(name.as_ptr()) }
    }

    pub fn has_image() -> bool {
        let png = png_format();
        (png != 0 && unsafe { IsClipboardFormatAvailable(png) } != 0)
            || unsafe { IsClipboardFormatAvailable(CF_DIB) } != 0
    }

    /// A copy of the clipboard's `format` block. Call with the clipboard open.
    fn read_block(format: u32) -> Option<Vec<u8>> {
        // SAFETY: the clipboard keeps the block alive while it is open, and
        // `GlobalSize` bounds the bytes read from it.
        unsafe {
            let memory = GetClipboardData(format);
            if memory.is_null() {
                return None;
            }
            let data = GlobalLock(memory);
            if data.is_null() {
                return None;
            }
            let bytes = std::slice::from_raw_parts(data as *const u8, GlobalSize(memory)).to_vec();
            GlobalUnlock(memory);
            Some(bytes)
        }
    }

    pub fn png() -> Option<Vec<u8>> {
        let _clipboard = lock();
        if !open() {
            return None;
        }
        let png = png_format();
        let image = if png != 0 && unsafe { IsClipboardFormatAvailable(png) } != 0 {
            read_block(png)
        } else if unsafe { IsClipboardFormatAvailable(CF_DIB) } != 0 {
            read_block(CF_DIB).and_then(|dib| dib_to_png(&dib))
        } else {
            None
        };
        unsafe { CloseClipboard() };
        image
    }

    pub fn has_text() -> bool {
        unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) != 0 }
    }

    pub fn change_count() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    pub fn text() -> Option<String> {
        let _clipboard = lock();
        // Empty rather than None: a None falls back to the WebView, which prompts the user.
        if !has_text() {
            return Some(String::new());
        }
        if !open() {
            return None;
        }
        let text = read_block(CF_UNICODETEXT).map(|bytes| unicode_text(&bytes));
        unsafe { CloseClipboard() };
        text
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> Handle;
        fn GlobalLock(memory: Handle) -> *mut c_void;
        fn GlobalUnlock(memory: Handle) -> i32;
        fn GlobalFree(memory: Handle) -> Handle;
        fn GlobalSize(memory: Handle) -> usize;
    }

    /// Opens the clipboard as its owner: the list is written in full, so no
    /// owning window is needed.
    fn open() -> bool {
        open_for(ptr::null_mut())
    }

    fn open_for(owner: Handle) -> bool {
        for _ in 0..OPEN_ATTEMPTS {
            if unsafe { OpenClipboard(owner) } != 0 {
                return true;
            }
            std::thread::sleep(OPEN_RETRY);
        }
        false
    }

    pub fn has_files() -> bool {
        (unsafe { IsClipboardFormatAvailable(CF_HDROP) }) != 0
    }

    pub fn files() -> std::io::Result<Vec<PathBuf>> {
        let _clipboard = lock();
        if !open() {
            return Err(std::io::Error::last_os_error());
        }
        if !has_files() {
            unsafe { CloseClipboard() };
            return Ok(Vec::new());
        }
        let memory = unsafe { GetClipboardData(CF_HDROP) };
        let paths = if memory.is_null() {
            Err(std::io::Error::last_os_error())
        } else {
            // SAFETY: the clipboard keeps the block alive while it is open, and
            // `GlobalSize` bounds the bytes read from it.
            unsafe {
                let data = GlobalLock(memory);
                if data.is_null() {
                    Err(std::io::Error::last_os_error())
                } else {
                    let bytes = std::slice::from_raw_parts(data as *const u8, GlobalSize(memory));
                    let paths = decode(bytes);
                    GlobalUnlock(memory);
                    Ok(paths)
                }
            }
        };
        unsafe { CloseClipboard() };
        paths
    }

    /// `Preferred DropEffect`: a `DWORD` saying whether the files were copied or cut.
    /// Explorer writes it with every file list, and paste targets that move files
    /// between machines (Remote Desktop's clipboard redirection, #3863) read it.
    fn drop_effect_format() -> u32 {
        let name: Vec<u16> = "Preferred DropEffect\0".encode_utf16().collect();
        unsafe { RegisterClipboardFormatW(name.as_ptr()) }
    }

    /// `DROPEFFECT_COPY`.
    const DROPEFFECT_COPY: u32 = 1;

    /// An `HGLOBAL` holding a copy of `bytes`. Null when the allocation failed.
    fn global_bytes(bytes: &[u8]) -> Handle {
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
            if memory.is_null() {
                return ptr::null_mut();
            }
            let data = GlobalLock(memory);
            if data.is_null() {
                GlobalFree(memory);
                return ptr::null_mut();
            }
            ptr::copy_nonoverlapping(bytes.as_ptr(), data as *mut u8, bytes.len());
            GlobalUnlock(memory);
            memory
        }
    }

    /// An `HGLOBAL` holding `text` as UTF-16 with a terminating NUL, and its
    /// byte size. Null when the allocation failed.
    fn global_text(text: &str) -> (Handle, usize) {
        let mut units: Vec<u16> = text.encode_utf16().collect();
        units.push(0);
        let bytes = units.len() * 2;
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if memory.is_null() {
                return (ptr::null_mut(), 0);
            }
            let data = GlobalLock(memory);
            if data.is_null() {
                GlobalFree(memory);
                return (ptr::null_mut(), 0);
            }
            ptr::copy_nonoverlapping(units.as_ptr() as *const u8, data as *mut u8, bytes);
            GlobalUnlock(memory);
            (memory, bytes)
        }
    }

    pub fn set_text(text: &str, owner: usize) -> std::io::Result<()> {
        let _clipboard = lock();
        let (memory, _) = global_text(text);
        if memory.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: ownership transfers only on success; otherwise we free the allocation.
        unsafe {
            if !open_for(owner as Handle) {
                GlobalFree(memory);
                return Err(std::io::Error::last_os_error());
            }
            let taken = EmptyClipboard() != 0 && !SetClipboardData(CF_UNICODETEXT, memory).is_null();
            let error = std::io::Error::last_os_error();
            CloseClipboard();
            if taken {
                Ok(())
            } else {
                GlobalFree(memory);
                Err(error)
            }
        }
    }

    pub fn set_png(png: &[u8], owner: usize) -> std::io::Result<()> {
        let _clipboard = lock();
        let dib = super::image::png_to_dib(png)?;
        let format = png_format();
        if format == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let formats = [(format, png), (CF_DIBV5, dib.as_slice())];
        // SAFETY: allocations remain ours until SetClipboardData accepts them. Prepare both
        // before replacing the clipboard; free only allocations the OS did not take.
        unsafe {
            let mut blocks: Vec<_> = formats.iter().map(|(_, bytes)| global_bytes(bytes)).collect();
            if blocks.iter().any(|memory| memory.is_null()) || !open_for(owner as Handle) {
                let error = std::io::Error::last_os_error();
                for memory in blocks {
                    if !memory.is_null() {
                        GlobalFree(memory);
                    }
                }
                return Err(error);
            }
            let mut result = Ok(());
            if EmptyClipboard() == 0 {
                result = Err(std::io::Error::last_os_error());
            } else {
                for ((format, _), memory) in formats.iter().zip(&mut blocks) {
                    if SetClipboardData(*format, *memory).is_null() {
                        result = Err(std::io::Error::last_os_error());
                        break;
                    }
                    *memory = ptr::null_mut();
                }
            }
            CloseClipboard();
            for memory in blocks {
                if !memory.is_null() {
                    GlobalFree(memory);
                }
            }
            result
        }
    }

    pub fn set_files(paths: &[PathBuf]) -> bool {
        let _clipboard = lock();
        let bytes = encode(paths);
        if bytes.len() <= HEADER {
            return false;
        }
        // The file names as text: the file list keeps the absolute paths for
        // Explorer, while an editor paste inserts the names (#1878).
        let text = names_text(paths, "\r\n");
        // SAFETY: the blocks are allocated, filled, handed to the clipboard and
        // freed only on the paths where the clipboard did not take ownership.
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
            if memory.is_null() {
                return false;
            }
            let data = GlobalLock(memory);
            if data.is_null() {
                GlobalFree(memory);
                return false;
            }
            ptr::copy_nonoverlapping(bytes.as_ptr(), data as *mut u8, bytes.len());
            GlobalUnlock(memory);
            if !open() {
                GlobalFree(memory);
                return false;
            }
            // Replacing the list also drops the text the user copied before;
            // the file names are set back with it.
            if EmptyClipboard() == 0 {
                CloseClipboard();
                GlobalFree(memory);
                return false;
            }
            let taken = !SetClipboardData(CF_HDROP, memory).is_null();
            if !taken {
                GlobalFree(memory);
            }
            let effect = drop_effect_format();
            if effect != 0 {
                let effect_memory = global_bytes(&DROPEFFECT_COPY.to_le_bytes());
                if !effect_memory.is_null() && SetClipboardData(effect, effect_memory).is_null() {
                    GlobalFree(effect_memory);
                }
            }
            let (text_memory, _) = global_text(&text);
            if !text_memory.is_null() {
                // The text alone still pastes somewhere useful.
                let text_taken = !SetClipboardData(CF_UNICODETEXT, text_memory).is_null();
                if !text_taken {
                    GlobalFree(text_memory);
                }
            }
            CloseClipboard();
            taken
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::{Retained, autoreleasepool};
    use objc2::runtime::{AnyClass, AnyObject, ProtocolObject};
    use objc2::{ClassType, MainThreadMarker};
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardReadingOptionKey, NSPasteboardTypePNG,
        NSPasteboardTypeString, NSPasteboardTypeTIFF, NSPasteboardURLReadingFileURLsOnlyKey, NSPasteboardWriting,
    };
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSNumber, NSString, NSURL};
    use std::path::PathBuf;

    use super::names_text;

    /// `NSURL` as the one class to read, limited to file URLs: a web link the
    /// user copied is not a file to paste.
    fn read_file_urls<R>(
        f: impl FnOnce(&NSPasteboard, &NSArray<AnyClass>, &NSDictionary<NSPasteboardReadingOptionKey, AnyObject>) -> R,
    ) -> R {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            let classes = NSArray::from_slice(&[NSURL::class()]);
            let yes = NSNumber::new_bool(true);
            // SAFETY: the key is an AppKit constant, valid for the process' lifetime.
            let key = unsafe { NSPasteboardURLReadingFileURLsOnlyKey };
            let options = NSDictionary::from_slices(&[key], &[yes.as_ref() as &AnyObject]);
            f(&board, &classes, &options)
        })
    }

    pub fn has_files() -> bool {
        // SAFETY: the class list holds `NSURL`, which reads from pasteboards,
        // and the option takes an `NSNumber`.
        read_file_urls(|board, classes, options| unsafe {
            board.canReadObjectForClasses_options(classes, Some(options))
        })
    }

    pub fn files() -> std::io::Result<Vec<PathBuf>> {
        read_file_urls(|board, classes, options| {
            // SAFETY: as in `has_files`; every object read for `NSURL` is one.
            let Some(objects) = (unsafe { board.readObjectsForClasses_options(classes, Some(options)) }) else {
                return if unsafe { board.canReadObjectForClasses_options(classes, Some(options)) } {
                    Err(std::io::Error::other("Cannot read clipboard files"))
                } else {
                    Ok(Vec::new())
                };
            };
            Ok(objects
                .iter()
                .filter_map(|object| object.downcast::<NSURL>().ok())
                .filter_map(|url| url.to_file_path())
                // Finder ends a folder's URL in `/`; the project view names it without.
                .map(|path| path.components().collect())
                .collect())
        })
    }

    pub fn has_image() -> bool {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            // SAFETY: the types are AppKit constants, valid for the process' lifetime.
            let types = NSArray::from_slice(&[unsafe { NSPasteboardTypePNG }, unsafe { NSPasteboardTypeTIFF }]);
            NSPasteboard::generalPasteboard().availableTypeFromArray(&types).is_some()
        })
    }

    /// PNG as copied, else TIFF (what macOS screenshots and most apps write) converted.
    pub fn png() -> Option<Vec<u8>> {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            // SAFETY: the types are AppKit constants, valid for the process' lifetime.
            if let Some(png) = board.dataForType(unsafe { NSPasteboardTypePNG }) {
                return Some(png.to_vec());
            }
            let tiff = board.dataForType(unsafe { NSPasteboardTypeTIFF })?;
            let image = NSBitmapImageRep::imageRepWithData(&tiff)?;
            // SAFETY: an empty property dictionary is valid for every file type.
            let png =
                unsafe { image.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
            Some(png.to_vec())
        })
    }

    pub fn has_text() -> bool {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            // SAFETY: the type is an AppKit constant, valid for the process' lifetime.
            let types = NSArray::from_slice(&[unsafe { NSPasteboardTypeString }]);
            NSPasteboard::generalPasteboard().availableTypeFromArray(&types).is_some()
        })
    }

    pub fn change_count() -> u32 {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        // Only equality matters, so losing the high bits does no harm.
        autoreleasepool(|_| NSPasteboard::generalPasteboard().changeCount() as u32)
    }

    pub fn text() -> Option<String> {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            // SAFETY: the type is an AppKit constant, valid for the process' lifetime.
            NSPasteboard::generalPasteboard().stringForType(unsafe { NSPasteboardTypeString }).map(|s| s.to_string())
        })
    }

    pub fn set_text(text: &str, _owner: usize) -> std::io::Result<()> {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            if board.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString }) {
                Ok(())
            } else {
                Err(std::io::Error::other("Cannot write clipboard text"))
            }
        })
    }

    pub fn set_png(png: &[u8], _owner: usize) -> std::io::Result<()> {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            let data = NSData::with_bytes(png);
            if NSBitmapImageRep::imageRepWithData(&data).is_none() {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid clipboard image"));
            }
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            if board.setData_forType(Some(&data), unsafe { NSPasteboardTypePNG }) {
                Ok(())
            } else {
                Err(std::io::Error::other("Cannot write clipboard image"))
            }
        })
    }

    pub fn set_files(paths: &[PathBuf]) -> bool {
        debug_assert!(MainThreadMarker::new().is_some(), "NSPasteboard access requires the main thread");
        autoreleasepool(|_| {
            // Folders get a directory URL (ending in `/`), as Finder writes them.
            let urls: Vec<Retained<NSURL>> = paths
                .iter()
                .filter_map(|p| if p.is_dir() { NSURL::from_directory_path(p) } else { NSURL::from_file_path(p) })
                .collect();
            if urls.is_empty() {
                return false;
            }
            let writers: Vec<&ProtocolObject<dyn NSPasteboardWriting>> =
                urls.iter().map(|url| ProtocolObject::from_ref(&**url)).collect();
            let board = NSPasteboard::generalPasteboard();
            // Replacing the list also drops the text the user copied before;
            // the file names are set back as text, so an editor paste inserts
            // names, not paths (#1878).
            board.clearContents();
            let written = board.writeObjects(&NSArray::from_slice(&writers));
            let text = NSString::from_str(&names_text(paths, "\n"));
            board.setString_forType(&text, unsafe { NSPasteboardTypeString });
            written
        })
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use std::path::PathBuf;

    pub fn set_png(png: &[u8], _owner: usize) -> std::io::Result<()> {
        #[cfg(target_os = "linux")]
        {
            let image = gtk::gdk_pixbuf::Pixbuf::from_read(std::io::Cursor::new(png.to_vec()))
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error.to_string()))?;
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_image(&image);
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = png;
            Err(std::io::Error::other("Clipboard images are unavailable on this platform"))
        }
    }

    pub fn set_text(text: &str, _owner: usize) -> std::io::Result<()> {
        #[cfg(target_os = "linux")]
        {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_text(text);
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = text;
            Err(std::io::Error::other("Clipboard text is unavailable on this platform"))
        }
    }

    #[cfg(target_os = "linux")]
    pub const URI_LIST: &str = "text/uri-list";
    #[cfg(target_os = "linux")]
    pub const GNOME_COPIED: &str = "x-special/gnome-copied-files";

    pub fn has_files() -> bool {
        #[cfg(target_os = "linux")]
        {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).wait_for_targets().is_some_and(|targets| {
                targets.into_iter().any(|target| {
                    let name = target.name();
                    name == URI_LIST || name == GNOME_COPIED
                })
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn has_text() -> bool {
        #[cfg(target_os = "linux")]
        {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).wait_is_text_available()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn has_image() -> bool {
        #[cfg(target_os = "linux")]
        {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).wait_is_image_available()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn files() -> std::io::Result<Vec<PathBuf>> {
        Ok(Vec::new())
    }

    /// Offers `paths` as `text/uri-list` (KDE and most file managers), GNOME's
    /// list (Nautilus, Thunar) and their names as text, rendered on request.
    #[cfg(target_os = "linux")]
    pub fn set_files(paths: &[PathBuf]) -> bool {
        use gtk::{TargetEntry, TargetFlags};
        let uris: Vec<String> = paths.iter().map(|p| super::file_uri(p)).collect();
        let uri_list: String = uris.iter().map(|uri| format!("{uri}\r\n")).collect();
        let gnome = format!("copy\n{}", uris.join("\n"));
        let names = super::names_text(paths, "\n");
        let entry = |name: &str, info: u32| TargetEntry::new(name, TargetFlags::empty(), info);
        let targets = [
            entry(URI_LIST, 0),
            entry(GNOME_COPIED, 1),
            entry("UTF8_STRING", 2),
            entry("text/plain;charset=utf-8", 2),
            entry("text/plain", 2),
        ];
        gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_with_data(&targets, move |_, data, info| match info {
            0 => data.set(&data.target(), 8, uri_list.as_bytes()),
            1 => data.set(&data.target(), 8, gnome.as_bytes()),
            _ => {
                let _ = data.set_text(&names);
            }
        })
    }

    #[cfg(not(target_os = "linux"))]
    pub fn set_files(_paths: &[PathBuf]) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_or_oversized_images_are_rejected_before_accessing_the_clipboard() {
        assert!(set_png(b"not a PNG", 0).is_err());
        let mut header = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        header.extend_from_slice(&100_000u32.to_be_bytes());
        header.extend_from_slice(&100_000u32.to_be_bytes());
        assert!(set_png(&header, 0).is_err());
    }

    #[test]
    fn unicode_text_stops_at_the_nul() {
        let mut bytes: Vec<u8> = "héllo\r\n世界".encode_utf16().chain([0, 0x41]).flat_map(u16::to_le_bytes).collect();
        assert_eq!(unicode_text(&bytes), "héllo\r\n世界");
        // No terminator, and a stray odd byte, still read the whole text.
        bytes.truncate(bytes.len() - 4);
        bytes.push(7);
        assert_eq!(unicode_text(&bytes), "héllo\r\n世界");
    }

    #[cfg(windows)]
    const READ_TEXT: &str = "clipboard read test";

    /// Reads the clipboard's text for 5 s from `threads` threads, one at a time when
    /// `serialized`, in a child process: heap corruption ends a process, and the test
    /// keeps the result. Replaces the clipboard with text and writes the earlier text
    /// back afterwards; skipped where no clipboard can be written.
    #[cfg(windows)]
    fn reads_survive(test: &str, threads: usize, serialized: bool) {
        use std::process::Command;
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        const STAGE: &str = "IDE_CLIPBOARD_READ_STAGE";
        if std::env::var_os(STAGE).is_some() {
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn WerSetFlags(flags: u32) -> i32;
            }
            // WER_FAULT_REPORTING_NO_UI: a crash ends the child instead of waiting on a dialog.
            unsafe { WerSetFlags(0x20) };
            let stop = Instant::now() + Duration::from_secs(5);
            let turn = Arc::new(Mutex::new(()));
            let readers: Vec<_> = (0..threads)
                .map(|_| {
                    let turn = turn.clone();
                    std::thread::spawn(move || {
                        let mut reads = 0usize;
                        while Instant::now() < stop {
                            let _turn = serialized.then(|| turn.lock().unwrap());
                            // None: another reader kept the clipboard open through every retry.
                            let read = text();
                            assert!(matches!(read.as_deref(), None | Some(READ_TEXT)), "read {read:?}");
                            reads += 1;
                        }
                        reads
                    })
                })
                .collect();
            let reads: usize = readers.into_iter().map(|reader| reader.join().unwrap()).sum();
            println!("reads: {reads}");
            return;
        }
        // The tests share the one clipboard: one at a time, so none rewrites it under another.
        static SERIAL: Mutex<()> = Mutex::new(());
        let _serial = SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let earlier = text();
        if let Err(error) = set_text(READ_TEXT, 0) {
            eprintln!("skipped: the clipboard cannot be written here ({error})");
            return;
        }
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--test-threads=1", "--nocapture"])
            .env(STAGE, "1")
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                break None;
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        if let Some(earlier) = earlier.filter(|earlier| !earlier.is_empty()) {
            let _ = set_text(&earlier, 0);
        }
        let status = status.expect("the reads did not finish within 60 s");
        assert!(
            status.success(),
            "clipboard reads ended the process: exit code {:#x}",
            status.code().unwrap_or_default() as u32
        );
    }

    #[cfg(windows)]
    #[test]
    fn text_reads_on_one_thread_do_not_corrupt_the_heap() {
        reads_survive("tests::text_reads_on_one_thread_do_not_corrupt_the_heap", 1, false);
    }

    #[cfg(windows)]
    #[test]
    fn text_reads_taking_turns_do_not_corrupt_the_heap() {
        reads_survive("tests::text_reads_taking_turns_do_not_corrupt_the_heap", 8, true);
    }

    /// The project view reads the clipboard's text whenever a window gains focus, on
    /// whichever worker thread the command lands, so restoring a minimized window can
    /// start several reads at once (#6388).
    #[cfg(windows)]
    #[test]
    fn concurrent_text_reads_do_not_corrupt_the_heap() {
        reads_survive("tests::concurrent_text_reads_do_not_corrupt_the_heap", 8, false);
    }

    fn paths(list: &[&str]) -> Vec<PathBuf> {
        list.iter().map(PathBuf::from).collect()
    }

    #[cfg(unix)]
    #[test]
    fn file_manager_uri_lists_become_paths() {
        // Dolphin: CRLF-separated `text/uri-list`, with a comment line.
        let kde = "# copied\r\nfile:///home/u/a%20b.txt\r\nfile://localhost/home/u/%E6%A1%8C%E9%9D%A2\r\n";
        assert_eq!(uri_list_paths(kde), paths(&["/home/u/a b.txt", "/home/u/桌面"]));
        // Nautilus/Thunar: `copy` or `cut`, then one URI per line.
        assert_eq!(uri_list_paths("cut\nfile:///tmp/x\nfile:///tmp/y"), paths(&["/tmp/x", "/tmp/y"]));
        // Other hosts and schemes are not local files.
        assert!(uri_list_paths("file://server/share/x\nhttps://example.com/x\nsmb:///x").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn written_uris_read_back_as_the_same_paths() {
        let list = paths(&["/home/u/a b#1%.txt", "/home/u/桌面/项目", "/tmp/plain-name_1.~"]);
        let uris: Vec<String> = list.iter().map(|p| file_uri(p)).collect();
        assert_eq!(uris[0], "file:///home/u/a%20b%231%25.txt");
        assert_eq!(uris[2], "file:///tmp/plain-name_1.~");
        assert_eq!(uri_list_paths(&uris.join("\r\n")), list);
    }

    #[test]
    fn a_written_list_reads_back_unchanged() {
        let list = paths(&[r"C:\work\project\a.txt", r"C:\work\project\sub"]);
        assert_eq!(decode(&encode(&list)), list);
    }

    #[test]
    fn the_header_says_where_the_paths_start_and_that_they_are_wide() {
        let bytes = encode(&paths(&["C:/a"]));
        assert_eq!(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]), HEADER as u32);
        assert_eq!(u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]), 1);
        // `C:/a` plus its NUL, then the empty string that ends the list.
        assert_eq!(bytes.len(), HEADER + (4 + 1 + 1) * 2);
        assert_eq!(&bytes[HEADER + 6..HEADER + 8], b"a\0");
        assert_eq!(&bytes[bytes.len() - 4..], &[0, 0, 0, 0]);
    }

    #[test]
    fn names_outside_the_ansi_code_page_survive() {
        let list = paths(&[r"C:\工作\文档\测试.txt", r"C:\a\"]);
        assert_eq!(decode(&encode(&list)), list);
    }

    /// `CF_HDROP` entries are Windows paths, so a strict paste target (Xftp and
    /// other Win32 consumers) rejects the `/`-separated form paths cross the IPC
    /// boundary with; Explorer never writes forward slashes either (#9538).
    #[test]
    fn written_windows_paths_use_backslashes() {
        let expected = paths(&[r"C:\work\project\app.jar", r"D:\a\b", r"E:\plain\name.dll"]);
        let written = paths(&["C:/work/project/app.jar", "D:/a/b", r"E:\plain\name.dll"]);
        assert_eq!(decode(&encode(&written)), expected);
    }

    #[test]
    fn an_empty_list_has_no_paths() {
        assert_eq!(decode(&encode(&[])), Vec::<PathBuf>::new());
        // A lone terminator is enough for the reader to stop.
        assert_eq!(decode(&[0u8; HEADER]), Vec::<PathBuf>::new());
    }

    #[test]
    fn a_truncated_or_foreign_block_reads_as_no_paths() {
        assert_eq!(decode(&[]), Vec::<PathBuf>::new());
        assert_eq!(decode(&[1, 2, 3]), Vec::<PathBuf>::new());
        let mut far = encode(&paths(&["C:/a"]));
        far[0] = 0xff; // pFiles past the end
        assert_eq!(decode(&far), Vec::<PathBuf>::new());
    }

    #[test]
    fn the_text_flavor_is_the_file_names() {
        assert_eq!(names_text(&paths(&["C:/work/project/a.txt", "C:/work/project/sub"]), "\r\n"), "a.txt\r\nsub");
        // A path with no file name (the filesystem root) keeps its whole path.
        let root = PathBuf::from("/");
        assert!(root.file_name().is_none());
        assert_eq!(names_text(std::slice::from_ref(&root), "\n"), root.to_string_lossy());
    }

    #[test]
    fn an_ansi_list_is_still_read_before_the_terminator() {
        let mut bytes = vec![0u8; HEADER];
        bytes[..4].copy_from_slice(&(HEADER as u32).to_le_bytes());
        bytes[16] = 0; // fWide: the list is single-byte
        bytes.extend_from_slice(b"C:\\a\\b.txt\0C:\\c\0\0");
        assert_eq!(decode(&bytes), paths(&["C:\\a\\b.txt", "C:\\c"]));
    }

    /// A `BITMAPINFOHEADER` DIB of `width` × `height` (positive: bottom-up).
    fn dib(width: i32, height: i32, bits: u16, compression: u32, rows: &[&[u8]]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&bits.to_le_bytes());
        out.extend_from_slice(&compression.to_le_bytes());
        out.extend_from_slice(&[0u8; 20]);
        if compression == super::BI_BITFIELDS {
            for mask in [0x00ff_0000u32, 0x0000_ff00, 0x0000_00ff] {
                out.extend_from_slice(&mask.to_le_bytes());
            }
        }
        for row in rows {
            out.extend_from_slice(row);
        }
        out
    }

    fn decode_png(png: &[u8]) -> (u32, u32, Vec<u8>) {
        let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut buf = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buf).unwrap();
        buf.truncate(info.buffer_size());
        (info.width, info.height, buf)
    }

    #[test]
    fn a_bottom_up_24_bit_bitmap_becomes_an_upright_opaque_png() {
        // Rows are padded to 4 bytes; the first stored row is the bottom one.
        let bottom: &[u8] = &[255, 0, 0, 0, 255, 0, 0, 0];
        let top: &[u8] = &[0, 0, 255, 255, 255, 255, 0, 0];
        let png = super::dib_to_png(&dib(2, 2, 24, super::BI_RGB, &[bottom, top])).unwrap();
        let (w, h, rgba) = decode_png(&png);
        assert_eq!((w, h), (2, 2));
        assert_eq!(rgba, [255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 0, 255, 0, 255]);
    }

    #[test]
    fn a_32_bit_bitmap_keeps_its_alpha_unless_none_was_written() {
        let row: &[u8] = &[10, 20, 30, 0, 40, 50, 60, 0];
        let (_, _, rgba) = decode_png(&super::dib_to_png(&dib(2, -1, 32, super::BI_BITFIELDS, &[row])).unwrap());
        assert_eq!(rgba, [30, 20, 10, 255, 60, 50, 40, 255]);
        let row: &[u8] = &[10, 20, 30, 128, 40, 50, 60, 0];
        let (_, _, rgba) = decode_png(&super::dib_to_png(&dib(2, -1, 32, super::BI_RGB, &[row])).unwrap());
        assert_eq!(rgba, [30, 20, 10, 128, 60, 50, 40, 0]);
    }

    #[test]
    fn unsupported_or_truncated_bitmaps_are_not_images() {
        let row: &[u8] = &[1, 2, 3, 4];
        assert!(super::dib_to_png(&dib(4, 1, 8, super::BI_RGB, &[row])).is_none());
        assert!(super::dib_to_png(&dib(2, 2, 24, super::BI_RGB, &[row])).is_none());
        assert!(super::dib_to_png(&[0; 10]).is_none());
    }
}

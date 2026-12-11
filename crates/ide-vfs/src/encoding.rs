//! Text decoding / encoding with BOM and charset detection, and atomic writes.

use crate::{LoadedText, mtime_ms};
use encoding_rs::{Encoding, UTF_8, UTF_16BE, UTF_16LE};
use ide_core::{IdeError, IdeResult};
use std::fs;
use std::io::{Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

/// Default size limit for callers loading text without project editor settings.
pub const LARGE_FILE_THRESHOLD: u64 = 5 * 1024 * 1024;
/// Files above this size open read-only.
pub const READ_ONLY_THRESHOLD: u64 = 50 * 1024 * 1024;
/// Files above this size are refused outright to protect memory.
pub const MAX_OPEN_SIZE: u64 = 512 * 1024 * 1024;
/// How much of a file the binary / UTF-16 heuristics look at.
pub(crate) const SNIFF_LEN: usize = 8 * 1024;

pub(crate) fn encoding_label(enc: &'static Encoding) -> String {
    enc.name().to_ascii_lowercase()
}

fn unicode_escape(text: &str) -> Option<u16> {
    let digits = text.strip_prefix("\\u")?.as_bytes().get(..4)?;
    digits.iter().try_fold(0u16, |n, b| Some(n * 16 + (*b as char).to_digit(16)? as u16))
}

fn unicode_character(text: &str) -> Option<(char, usize)> {
    let unit = unicode_escape(text)?;
    if (0xD800..=0xDBFF).contains(&unit) {
        let low = unicode_escape(&text[6..]).filter(|low| (0xDC00..=0xDFFF).contains(low))?;
        char::from_u32(0x10000 + ((unit as u32 - 0xD800) << 10) + low as u32 - 0xDC00).map(|c| (c, 12))
    } else {
        // A decoded line terminator would save as a real line break and split the property.
        char::from_u32(unit as u32).filter(|c| !matches!(c, '\n' | '\r')).map(|c| (c, 6))
    }
}

/// Decodes eligible Java properties Unicode escapes once. Backslash pairs,
/// malformed escapes and unpaired surrogates retain their literal spelling.
pub fn decode_properties_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        if rest.starts_with("\\\\") {
            out.push_str("\\\\");
            rest = &rest[2..];
            continue;
        }
        if let Some((c, len)) = unicode_character(rest) {
            out.push(c);
            rest = &rest[len..];
            continue;
        }
        let c = rest.chars().next().expect("nonempty");
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Serializes displayed properties text as ASCII, using uppercase UTF-16 units.
/// Existing ASCII Unicode escapes retain their spelling and meaning on disk.
pub fn encode_properties_ascii(text: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        if c == '\\' {
            if rest.starts_with('\\') {
                out.push_str("\\\\");
                rest = &rest[1..];
            } else if rest.chars().next().is_some_and(|next| !next.is_ascii()) {
                // Keep a literal backslash from swallowing a generated escape.
                out.push_str("\\u005C");
            } else {
                out.push(c);
            }
        } else if c.is_ascii() && c != '\0' {
            out.push(c);
        } else {
            for unit in c.encode_utf16(&mut [0; 2]) {
                write!(out, "\\u{unit:04X}").expect("write to string");
            }
        }
    }
    out
}

/// Preserve an ASCII file's exact escape spelling when edits were undone or
/// replaced with identical displayed text. Otherwise serialize the new buffer.
pub fn save_properties_text(path: &Path, text: &str) -> IdeResult<(f64, Vec<u8>)> {
    if let Ok(bytes) = fs::read(path)
        && bytes.is_ascii()
        && decode_properties_escapes(std::str::from_utf8(&bytes).expect("ASCII")) == text
    {
        return Ok((mtime_ms(&fs::metadata(path)?), bytes));
    }
    let bytes = encode_properties_ascii(text).into_bytes();
    Ok((save_file(path, &bytes)?, bytes))
}

/// Detects BOM-less UTF-16 from the distribution of NUL bytes in mostly-ASCII text.
pub(crate) fn sniff_utf16(sample: &[u8]) -> Option<&'static Encoding> {
    if sample.len() < 4 {
        return None;
    }
    let pairs = sample.len() / 2;
    let (mut even, mut odd) = (0usize, 0usize);
    for (i, b) in sample[..pairs * 2].iter().enumerate() {
        if *b == 0 {
            if i % 2 == 0 {
                even += 1;
            } else {
                odd += 1;
            }
        }
    }
    // ASCII-heavy UTF-16: most high bytes are zero, low bytes essentially never are.
    let threshold = pairs * 3 / 5;
    if odd >= threshold && even * 50 <= pairs {
        Some(UTF_16LE)
    } else if even >= threshold && odd * 50 <= pairs {
        Some(UTF_16BE)
    } else {
        None
    }
}

/// Whether a file's head (first [`SNIFF_LEN`] bytes) marks it as binary: the
/// same decision [`decode`] makes, without decoding.
pub(crate) fn looks_binary(head: &[u8]) -> bool {
    let sample = &head[..head.len().min(SNIFF_LEN)];
    Encoding::for_bom(sample).is_none() && sample.contains(&0) && sniff_utf16(sample).is_none()
}

/// Decodes file bytes: `(text, encoding, has_bom, binary)`. Valid UTF-8 is
/// taken over without copying.
pub(crate) fn decode_owned(bytes: Vec<u8>) -> (String, &'static Encoding, bool, bool) {
    if Encoding::for_bom(&bytes).is_none() && !bytes[..bytes.len().min(SNIFF_LEN)].contains(&0) {
        match String::from_utf8(bytes) {
            Ok(text) => return (text, UTF_8, false, false),
            Err(e) => return decode(e.as_bytes()),
        }
    }
    decode(&bytes)
}

/// Decodes file bytes: `(text, encoding, has_bom, binary)`.
pub(crate) fn decode(bytes: &[u8]) -> (String, &'static Encoding, bool, bool) {
    if let Some((enc, bom_len)) = Encoding::for_bom(bytes) {
        let (text, _) = enc.decode_without_bom_handling(&bytes[bom_len..]);
        return (text.into_owned(), enc, true, false);
    }
    let sample = &bytes[..bytes.len().min(SNIFF_LEN)];
    if sample.contains(&0) {
        return match sniff_utf16(sample) {
            Some(enc) => {
                let (text, _) = enc.decode_without_bom_handling(bytes);
                (text.into_owned(), enc, false, false)
            }
            None => (String::new(), UTF_8, false, true),
        };
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return (text.to_owned(), UTF_8, false, false);
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    let enc = detector.guess(None, true);
    let (text, _) = enc.decode_without_bom_handling(bytes);
    (text.into_owned(), enc, false, false)
}

/// The configured encoding of a file. It decodes text that is neither valid UTF-8 nor
/// marked by a BOM and, when `ascii` is set, also labels plain ASCII text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fallback<'a> {
    pub encoding: &'a str,
    pub ascii: bool,
}

pub(crate) enum Resolution {
    Keep,
    /// Plain ASCII reads the same in the configured encoding: only the label changes.
    Relabel(&'static Encoding),
    Redecode(&'static Encoding),
}

/// How decoded text meets the configured encoding; see [`Fallback`].
pub(crate) fn resolve(
    text: &str,
    detected: &'static Encoding,
    has_bom: bool,
    binary: bool,
    fallback: Option<Fallback<'_>>,
) -> Resolution {
    let Some((fallback, ascii)) =
        fallback.and_then(|f| Some((Encoding::for_label(f.encoding.trim().as_bytes())?, f.ascii)))
    else {
        return Resolution::Keep;
    };
    if binary || has_bom || fallback == detected || detected == UTF_16LE || detected == UTF_16BE {
        Resolution::Keep
    } else if detected != UTF_8 {
        Resolution::Redecode(fallback)
    } else if ascii && fallback.is_ascii_compatible() && text.is_ascii() {
        Resolution::Relabel(fallback)
    } else {
        Resolution::Keep
    }
}

/// Bytes of a file inside an archive (size-checked) and the archive's mtime.
fn archive_bytes(path: &Path) -> IdeResult<Option<(Vec<u8>, f64)>> {
    let Some((archive, entry)) = crate::split_archive_path(path) else { return Ok(None) };
    let (size, _) = crate::archive::entry_size(&archive, &entry)?;
    if size > MAX_OPEN_SIZE {
        return Err(IdeError::invalid(format!(
            "{} is too large to open ({} MiB)",
            path.display(),
            size / (1024 * 1024)
        )));
    }
    crate::read_archive_entry(&archive, &entry).map(Some)
}

fn source_bytes(path: &Path) -> IdeResult<(Vec<u8>, f64)> {
    if let Some(entry) = archive_bytes(path)? {
        return Ok(entry);
    }
    let meta = fs::metadata(path)?;
    if meta.is_dir() {
        return Err(IdeError::invalid(format!("{} is a directory", path.display())));
    }
    if meta.len() > MAX_OPEN_SIZE {
        return Err(IdeError::invalid(format!(
            "{} is too large to open ({} MiB)",
            path.display(),
            meta.len() / (1024 * 1024)
        )));
    }
    Ok((fs::read(path)?, mtime_ms(&meta)))
}

pub(crate) fn load_text(path: &Path) -> IdeResult<LoadedText> {
    let (bytes, mtime_ms) = source_bytes(path)?;
    let len = bytes.len() as u64;
    let (text, enc, has_bom, binary) = decode_owned(bytes);
    Ok(LoadedText {
        source_bytes: len,
        text,
        encoding: encoding_label(enc),
        has_bom,
        binary,
        large: len > LARGE_FILE_THRESHOLD,
        too_large: len > READ_ONLY_THRESHOLD,
        mtime_ms,
    })
}

/// Bounded disk snapshots for background consumers that share editor decoding.
pub(crate) fn load_text_bounded(
    path: &Path,
    fallback: Option<Fallback<'_>>,
    max_bytes: usize,
) -> IdeResult<LoadedText> {
    use std::io::Read;
    let regular = |meta: &fs::Metadata| meta.is_file() && meta.len() <= max_bytes as u64;
    if !regular(&fs::metadata(path)?) {
        return Err(IdeError::invalid("document is too large or is not a regular file"));
    }
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !regular(&meta) {
        return Err(IdeError::invalid("document is too large or is not a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(IdeError::invalid("document is too large"));
    }
    let len = bytes.len() as u64;
    let (mut text, mut enc, has_bom, binary) = decode(&bytes);
    match resolve(&text, enc, has_bom, binary, fallback) {
        Resolution::Keep => {}
        Resolution::Relabel(fallback) => enc = fallback,
        Resolution::Redecode(fallback) => {
            text = fallback.decode_without_bom_handling(&bytes).0.into_owned();
            enc = fallback;
        }
    }
    if text.len() > max_bytes {
        return Err(IdeError::invalid("decoded document is too large"));
    }
    Ok(LoadedText {
        source_bytes: len,
        text,
        encoding: encoding_label(enc),
        has_bom,
        binary,
        large: len > LARGE_FILE_THRESHOLD,
        too_large: len > READ_ONLY_THRESHOLD,
        mtime_ms: mtime_ms(&meta),
    })
}

/// Loads `path` decoded as `encoding` (a WHATWG label) instead of detecting it
/// ("Reload with Encoding"). A matching BOM is stripped and reported.
pub(crate) fn load_text_as(path: &Path, encoding: &str) -> IdeResult<LoadedText> {
    let enc = Encoding::for_label(encoding.trim().as_bytes())
        .ok_or_else(|| IdeError::invalid(format!("unknown encoding {encoding:?}")))?;
    let (bytes, mtime_ms) = source_bytes(path)?;
    let len = bytes.len() as u64;
    let (body, has_bom) = match Encoding::for_bom(&bytes) {
        Some((bom_enc, len)) if bom_enc == enc => (&bytes[len..], true),
        _ => (&bytes[..], false),
    };
    let (text, _) = enc.decode_without_bom_handling(body);
    Ok(LoadedText {
        text: text.into_owned(),
        source_bytes: len,
        encoding: encoding_label(enc),
        has_bom,
        binary: false,
        large: len > LARGE_FILE_THRESHOLD,
        too_large: len > READ_ONLY_THRESHOLD,
        mtime_ms,
    })
}

/// Encodes `text` to bytes in `encoding` (a WHATWG label). Fails rather than
/// silently substituting characters the encoding cannot represent.
pub fn encode(text: &str, encoding: &str, has_bom: bool) -> IdeResult<Vec<u8>> {
    let enc = Encoding::for_label(encoding.trim().as_bytes())
        .ok_or_else(|| IdeError::invalid(format!("unknown encoding {encoding:?}")))?;
    let mut out = Vec::with_capacity(text.len() + 3);
    if enc == UTF_16LE || enc == UTF_16BE {
        let le = enc == UTF_16LE;
        if has_bom {
            out.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&if le { unit.to_le_bytes() } else { unit.to_be_bytes() });
        }
        return Ok(out);
    }
    if enc == UTF_8 {
        if has_bom {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(text.as_bytes());
        return Ok(out);
    }
    let (bytes, _, had_errors) = enc.encode(text);
    if had_errors {
        let bad = text
            .chars()
            .find(|c| {
                let mut buf = [0u8; 4];
                enc.encode(c.encode_utf8(&mut buf)).2
            })
            .map(|c| format!(" (e.g. {c:?})"))
            .unwrap_or_default();
        return Err(IdeError::invalid(format!("text contains characters not representable in {}{bad}", enc.name())));
    }
    Ok(bytes.into_owned())
}

static TMP_COUNTER: AtomicU32 = AtomicU32::new(0);
const TMP_MARKER: &str = ".openidea-tmp-";

fn temp_path_for(target: &Path) -> PathBuf {
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    target.with_file_name(format!(".{name}{TMP_MARKER}{}-{n}", std::process::id()))
}

/// Whether `path` is one of `write_atomic`'s short-lived temp files.
pub(crate) fn is_atomic_temp(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.') && n.contains(TMP_MARKER))
}

/// `sync_all` failures that mean "this filesystem cannot fsync at all", not that
/// the data was lost: ENOTTY (`os error 25`, virtio-fs on macOS VMs answering
/// F_FULLFSYNC/fsync with "Inappropriate ioctl for device") and EINVAL (some
/// network filesystems). Other errors keep failing the write.
fn sync_error_is_tolerable(e: &std::io::Error) -> bool {
    if e.kind() == std::io::ErrorKind::InvalidInput {
        return true;
    }
    // EINVAL is already covered by InvalidInput; ENOTTY has no ErrorKind of its own.
    #[cfg(unix)]
    return e.raw_os_error() == Some(25);
    #[cfg(not(unix))]
    false
}

/// On Windows a file can't be replaced while another process has it open without
/// delete sharing: an antivirus or indexer scan, a sync client, a program reading
/// its config. Those let go within moments, so the replacing rename is retried briefly.
const RENAME_ATTEMPTS: u32 = 10;
const RENAME_PAUSE: std::time::Duration = std::time::Duration::from_millis(100);

/// Access denied (os error 5), sharing and lock violations (32, 33) on Windows.
fn held_by_another_process(e: &std::io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

fn retrying(
    attempts: u32,
    pause: std::time::Duration,
    transient: impl Fn(&std::io::Error) -> bool,
    mut op: impl FnMut() -> std::io::Result<()>,
) -> std::io::Result<()> {
    for _ in 1..attempts {
        match op() {
            Err(e) if transient(&e) => std::thread::sleep(pause),
            r => return r,
        }
    }
    op()
}

/// Writes `bytes` to `path` atomically: temp file in the same directory, fsync,
/// rename over the target. Preserves the permissions of an existing file and
/// writes through symlinks. Falls back to an in-place write when the directory
/// does not allow creating files. Returns the new mtime in ms.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    write_atomic_impl(path, bytes, true, false, true)
}

/// [`write_atomic`] without the fsync: the rename still makes the write atomic, but a
/// crash can lose the new content or leave it short. For writes the caller remembers as
/// unsynced and flushes before they become the only copy of something.
pub fn write_atomic_unsynced(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    write_atomic_impl(path, bytes, true, false, false)
}

/// `sync_all` on an existing file, with the tolerable-filesystem handling of [`write_atomic`].
pub fn sync_file(path: &Path) -> IdeResult<()> {
    // Windows flushes a file (`FlushFileBuffers`) only through a handle with write access.
    let file = fs::OpenOptions::new().read(true).write(cfg!(windows)).open(path)?;
    sync(&file, path)?;
    Ok(())
}

/// Replaces a file atomically without falling back to truncating it in place.
/// Preserves existing permissions and writes through symlinks; if a sibling
/// temporary file cannot be created, leaves the existing file untouched.
pub fn write_atomic_strict(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    write_atomic_impl(path, bytes, false, false, true)
}

/// Atomically creates/replaces a private file, owner-only from creation.
/// The parent must be a private directory (including an inheritable owner ACL
/// on Windows). Existing Unix permissions are restricted to the owner.
pub fn write_atomic_private(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    write_atomic_impl(path, bytes, false, true, true)
}

fn write_atomic_impl(
    path: &Path,
    bytes: &[u8],
    allow_in_place: bool,
    private: bool,
    sync_data: bool,
) -> IdeResult<f64> {
    #[cfg(not(unix))]
    let _ = private;
    let target = match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => fs::canonicalize(path)?,
        _ => path.to_path_buf(),
    };
    let existing = fs::metadata(&target).ok();
    if existing.as_ref().is_some_and(|m| m.is_dir()) {
        return Err(IdeError::invalid(format!("{} is a directory", target.display())));
    }
    let tmp = temp_path_for(&target);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if existing.is_some() || !allow_in_place {
        use std::os::unix::fs::OpenOptionsExt;
        // Replacement bytes must not become readable before the final
        // permissions are restored, even when the directory has a loose umask.
        options.mode(0o600);
    }
    let file = options.open(&tmp);
    let mut file = match file {
        Ok(f) => f,
        Err(e) if allow_in_place && e.kind() == std::io::ErrorKind::PermissionDenied && existing.is_some() => {
            tracing::debug!("cannot create temp file next to {}: {e}; writing in place", target.display());
            fs::write(&target, bytes)?;
            return Ok(mtime_ms(&fs::metadata(&target)?));
        }
        Err(e) => return Err(e.into()),
    };
    let result = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        if sync_data {
            sync(&file, &target)?;
        }
        if let Some(meta) = &existing {
            #[allow(unused_mut)]
            let mut permissions = meta.permissions();
            #[cfg(unix)]
            if private {
                use std::os::unix::fs::PermissionsExt;
                permissions.set_mode(0o600);
            }
            fs::set_permissions(&tmp, permissions)?;
        }
        drop(file);
        retrying(RENAME_ATTEMPTS, RENAME_PAUSE, held_by_another_process, || fs::rename(&tmp, &target))
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(mtime_ms(&fs::metadata(&target)?))
}

/// `file.sync_all()`, except that virtio-fs (macOS VMs) and similar filesystems have no
/// fsync/F_FULLFSYNC (ENOTTY, EINVAL): the write itself already went through, so it is the best
/// durability the filesystem offers. Degrade like SQLite instead of failing the write.
fn sync(file: &fs::File, path: &Path) -> std::io::Result<()> {
    match file.sync_all() {
        Err(e) if sync_error_is_tolerable(&e) => {
            tracing::debug!("fsync unsupported for {}: {e}; continuing", path.display());
            Ok(())
        }
        result => result,
    }
}

/// Saves a user's file. An existing one is written in place, as IDEA's `SafeFileOutputStream`
/// does, so it keeps what belongs to the file rather than to its contents: other hard links,
/// extended attributes, ACLs, owner, group and creation date; a read-only one is refused. A copy
/// made next to it first is written back if the write fails and removed after it succeeds. A
/// crash during the write can leave that copy, `.<name>.openidea-tmp-…`, beside a partly written
/// file. A new file is written atomically. Returns the new mtime in ms.
pub fn save_file(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    save_file_impl(path, bytes, false, None)
}

/// [`save_file`] that never writes an existing file without that copy: in a folder that allows
/// no new file, it fails and leaves the file as it was.
pub fn save_file_strict(path: &Path, bytes: &[u8]) -> IdeResult<f64> {
    save_file_impl(path, bytes, true, None)
}

/// [`save_file_strict`] for a file the caller has already looked at: `same` sees the metadata of
/// the file as opened for the write, then of the path once the copy is made, and the save fails
/// before changing anything when it says no. So the path named that file when it was opened and
/// when it was copied: another file moved there is left alone, and is not what the copy holds.
pub fn save_file_strict_if(path: &Path, bytes: &[u8], same: impl Fn(&fs::Metadata) -> bool) -> IdeResult<f64> {
    save_file_impl(path, bytes, true, Some(&same))
}

fn save_file_impl(
    path: &Path,
    bytes: &[u8],
    strict: bool,
    same: Option<&dyn Fn(&fs::Metadata) -> bool>,
) -> IdeResult<f64> {
    let target = match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => fs::canonicalize(path)?,
        _ => path.to_path_buf(),
    };
    let replaced = || IdeError::invalid(format!("{} is no longer the same file", path.display()));
    let Some(meta) = fs::metadata(&target).ok().filter(fs::Metadata::is_file) else {
        if same.is_some() {
            return Err(replaced());
        }
        return write_atomic_impl(path, bytes, !strict, false, true);
    };
    if meta.permissions().readonly() {
        let message = format!("{} is read-only", target.display());
        return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, message));
    }
    let mut opened = None;
    retrying(RENAME_ATTEMPTS, RENAME_PAUSE, held_by_another_process, || {
        opened = Some(fs::OpenOptions::new().write(true).open(&target)?);
        Ok(())
    })?;
    let mut file = opened.expect("opened");
    if let Some(same) = same
        && !same(&file.metadata()?)
    {
        return Err(replaced());
    }
    let backup = match backup_copy(&target) {
        Ok(backup) => Some(backup),
        Err(e) if !strict && e.kind() == std::io::ErrorKind::PermissionDenied => {
            tracing::debug!("cannot copy {} before saving it: {e}; writing in place", target.display());
            None
        }
        Err(e) => return Err(e.into()),
    };
    if let (Some(same), Some(backup)) = (same, &backup)
        && !fs::metadata(&target).is_ok_and(|meta| same(&meta))
    {
        let _ = fs::remove_file(backup);
        return Err(replaced());
    }
    let written = (|| -> std::io::Result<()> {
        file.set_len(0)?;
        file.write_all(bytes)?;
        sync(&file, &target)
    })();
    match (written, backup) {
        (Ok(()), Some(backup)) => {
            if let Err(e) = fs::remove_file(&backup) {
                tracing::warn!("cannot remove {}: {e}", backup.display());
            }
        }
        (Ok(()), None) => {}
        (Err(e), Some(backup)) => return Err(restore(&mut file, &target, &backup, e)),
        (Err(e), None) => return Err(e.into()),
    }
    drop(file);
    Ok(mtime_ms(&fs::metadata(&target)?))
}

/// A copy of `target` next to it, on disk before `target` is written.
fn backup_copy(target: &Path) -> std::io::Result<PathBuf> {
    let backup = temp_path_for(target);
    let copied =
        fs::copy(target, &backup).and_then(|_| sync(&fs::OpenOptions::new().write(true).open(&backup)?, &backup));
    match copied {
        Ok(()) => Ok(backup),
        Err(e) => {
            let _ = fs::remove_file(&backup);
            Err(e)
        }
    }
}

/// Writing `target` failed with `error`: its content goes back from `backup`. When that fails too,
/// the backup stays and the error names it.
fn restore(file: &mut fs::File, target: &Path, backup: &Path, error: std::io::Error) -> IdeError {
    let restored = (|| -> std::io::Result<()> {
        file.set_len(0)?;
        file.seek(std::io::SeekFrom::Start(0))?;
        std::io::copy(&mut fs::File::open(backup)?, file)?;
        sync(file, target)
    })();
    let mut error = IdeError::from(error);
    match restored {
        Ok(()) => {
            let _ = fs::remove_file(backup);
        }
        Err(e) => {
            tracing::warn!("cannot restore {} from {}: {e}", target.display(), backup.display());
            error.message = format!("{}; its previous content is in {}", error.message, backup.display());
        }
    }
    error
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn properties_unicode_escapes() {
        for (source, displayed) in [
            (r"test.key1=Hello", "test.key1=Hello"),
            (r"test.key2=\u4F60\u597D", "test.key2=你好"),
            (r"test.key3=\u4f60\u597d", "test.key3=你好"),
            (r"\u0041\uD83D\uDE00!", "A😀!"),
            (r"\\u0041", r"\\u0041"),
            (r"\\\u0041", r"\\A"),
            (r"\\\\u0041", r"\\\\u0041"),
            (r"\u005Cu0041", r"\u0041"),
            (r"\u123 \u12xz \uu0041 \uD800 \uDC00", r"\u123 \u12xz \uu0041 \uD800 \uDC00"),
            (r"\uD800\u0041", r"\uD800A"),
            (r"\uD800\uD83D\uDE00", "\\uD800😀"),
        ] {
            assert_eq!(decode_properties_escapes(source), displayed, "{source}");
        }
        assert_eq!(encode_properties_ascii("你好😀"), r"\u4F60\u597D\uD83D\uDE00");
        for text in ["plain=ASCII\r\n", r"escaped=\\u0041", r"bad=\u12xz", r"bad=\uD800"] {
            assert_eq!(encode_properties_ascii(text), text);
        }
        for text in ["你好😀", "\0", "\\中", "\\\\中", "\\\\\\😀", r"\\u0041"] {
            let ascii = encode_properties_ascii(text);
            assert!(ascii.is_ascii());
            assert_eq!(decode_properties_escapes(&ascii), text, "{ascii}");
        }
    }

    #[test]
    fn properties_ascii_escapes_are_not_escaped_again() {
        for text in [
            r"test.key2=\u4F60\u597D",
            r"test.key3=\u4f60\u597d",
            r"ascii=\u0041\u005C\u000A",
            r"emoji=\uD83D\uDE00",
            r"slashes=\\u4F60 \\\u4F60 \\\\u4F60",
            r"bad=\u123 \u12xz \uu0041 \uD800 \uDC00",
        ] {
            assert_eq!(encode_properties_ascii(text), text, "{text}");
        }
        let mixed = "raw=\\u4f60\\u597d; native=你好😀";
        let expected = r"raw=\u4f60\u597d; native=\u4F60\u597D\uD83D\uDE00";
        assert_eq!(encode_properties_ascii(mixed), expected);
        assert_eq!(encode_properties_ascii(expected), expected);
        assert_eq!(decode_properties_escapes(expected), "raw=你好; native=你好😀");
    }

    #[test]
    fn properties_line_terminator_escapes_survive_an_edit() {
        let source = r"key=one\u000Atwo\u000Dthree";
        let displayed = decode_properties_escapes(source);
        assert_eq!(displayed, source);
        assert_eq!(encode_properties_ascii(&displayed.replace("three", "3")), r"key=one\u000Atwo\u000D3");
    }

    #[test]
    fn strict_write_replaces_complete_contents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notebook.ipynb");
        fs::write(&path, b"original, longer contents").unwrap();

        write_atomic_strict(&path, b"{\"cells\":[]}").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"{\"cells\":[]}");
    }

    #[cfg(unix)]
    #[test]
    fn strict_write_preserves_symlink_and_target_permissions() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.ipynb");
        let link = dir.path().join("link.ipynb");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        symlink(&target, &link).unwrap();

        write_atomic_strict(&link, b"new notebook").unwrap();

        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"new notebook");
        assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn replacing_is_retried_only_while_a_file_is_held() {
        use std::io::{Error, ErrorKind};
        let in_use = || Error::from_raw_os_error(32);
        let transient = |e: &Error| e.raw_os_error() == Some(32);
        let zero = std::time::Duration::ZERO;
        for (fails, outcome) in [(0, true), (3, true), (RENAME_ATTEMPTS - 1, true), (RENAME_ATTEMPTS, false)] {
            let mut calls = 0;
            let r = retrying(RENAME_ATTEMPTS, zero, transient, || {
                calls += 1;
                if calls <= fails { Err(in_use()) } else { Ok(()) }
            });
            assert_eq!(r.is_ok(), outcome, "{fails} failures");
            assert_eq!(calls, (fails + 1).min(RENAME_ATTEMPTS));
        }
        let mut calls = 0;
        let r = retrying(RENAME_ATTEMPTS, zero, transient, || {
            calls += 1;
            Err(Error::from(ErrorKind::NotFound))
        });
        assert_eq!(r.unwrap_err().kind(), ErrorKind::NotFound);
        assert_eq!(calls, 1, "other errors fail at once");

        for code in [5, 32, 33] {
            assert_eq!(held_by_another_process(&Error::from_raw_os_error(code)), cfg!(windows), "os error {code}");
        }
        assert!(!held_by_another_process(&Error::from(ErrorKind::NotFound)));
    }

    #[cfg(windows)]
    #[test]
    fn saving_waits_for_a_windows_file_lock_to_be_released() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        // No sharing at all (os error 32), and readers that don't allow deletion (os error 5).
        type Write = fn(&Path, &[u8]) -> IdeResult<f64>;
        let writers: [Write; 2] = [write_atomic, save_file];
        for write in writers {
            for share in [0, FILE_SHARE_READ | FILE_SHARE_WRITE] {
                let dir = tempfile::tempdir().unwrap();
                let path = dir.path().join("config.json");
                fs::write(&path, b"old").unwrap();
                let held = fs::OpenOptions::new().read(true).share_mode(share).open(&path).unwrap();
                let release = std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    drop(held);
                });
                let result = write(&path, b"new");
                release.join().unwrap();
                result.unwrap();
                assert_eq!(fs::read(&path).unwrap(), b"new", "share mode {share}");
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "no temp file left behind");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn strict_write_does_not_truncate_when_sibling_creation_is_denied() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notebook.ipynb");
        fs::write(&path, b"original notebook").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        // Privileged test runners can bypass directory permissions.
        let probe = dir.path().join("probe");
        if fs::File::create(&probe).is_ok() {
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
            fs::remove_file(probe).unwrap();
            return;
        }

        let result = write_atomic_strict(&path, b"replacement");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(result.unwrap_err().kind, ide_core::error::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&path).unwrap(), b"original notebook");
    }

    /// In a folder that allows no new file there is no room for the copy: only the strict save
    /// refuses to write without it.
    #[cfg(unix)]
    #[test]
    fn a_save_in_a_read_only_folder_needs_no_copy_unless_strict() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notebook.ipynb");
        fs::write(&path, b"original").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        // Privileged test runners can bypass directory permissions.
        if fs::File::create(dir.path().join("probe")).is_ok() {
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        let strict = save_file_strict(&path, b"strict");
        let lenient = save_file(&path, b"in place");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(strict.unwrap_err().kind, ide_core::error::ErrorKind::PermissionDenied);
        lenient.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"in place");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "no copy left behind");
    }

    /// The path can name another file by the time the save opens it, or right after: neither
    /// file is written.
    #[cfg(unix)]
    #[test]
    fn a_checked_save_leaves_a_file_that_replaced_the_path() {
        use std::os::unix::fs::MetadataExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        let link = dir.path().join("link.txt");
        let other = dir.path().join("other.txt");
        fs::write(&path, b"checked").unwrap();
        fs::hard_link(&path, &link).unwrap();
        fs::write(&other, b"other").unwrap();
        let checked = fs::metadata(&path).unwrap().ino();

        // Replaced once the save holds the checked file open: the first check does it.
        let replaced = save_file_strict_if(&path, b"restored", |meta| {
            let _ = fs::rename(&other, &path);
            meta.ino() == checked
        });
        assert!(replaced.is_err());
        assert_eq!(fs::read(&link).unwrap(), b"checked");
        assert_eq!(fs::read(&path).unwrap(), b"other");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2, "no copy left behind");

        // Replaced before the save opens it.
        assert!(save_file_strict_if(&path, b"again", |meta| meta.ino() == checked).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"other");

        fs::remove_file(&path).unwrap();
        assert!(save_file_strict_if(&path, b"again", |meta| meta.ino() == checked).is_err());
        assert!(!path.exists(), "a missing file is not created");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "no copy left behind");
    }

    #[test]
    fn a_failed_write_puts_the_copy_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, b"partly written").unwrap();
        let backup = dir.path().join("backup");
        fs::write(&backup, b"before the save").unwrap();
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();

        let error = restore(&mut file, &path, &backup, std::io::Error::from(std::io::ErrorKind::StorageFull));
        drop(file);

        assert_eq!(fs::read(&path).unwrap(), b"before the save");
        assert!(!backup.exists());
        assert_eq!(error.kind, IdeError::from(std::io::Error::from(std::io::ErrorKind::StorageFull)).kind);
    }

    #[test]
    fn decode_variants() {
        let (t, e, bom, bin) = decode(b"\xEF\xBB\xBFhi");
        assert_eq!((t.as_str(), e, bom, bin), ("hi", UTF_8, true, false));

        let mut le = vec![0xFF, 0xFE];
        le.extend("hé😀".encode_utf16().flat_map(u16::to_le_bytes));
        let (t, e, bom, _) = decode(&le);
        assert_eq!((t.as_str(), e, bom), ("hé😀", UTF_16LE, true));

        let mut be = vec![0xFE, 0xFF];
        be.extend("hey".encode_utf16().flat_map(u16::to_be_bytes));
        assert_eq!(decode(&be).0, "hey");

        let bomless: Vec<u8> = "hello world\nline two\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
        let (t, e, bom, bin) = decode(&bomless);
        assert_eq!((t.as_str(), e, bom, bin), ("hello world\nline two\n", UTF_16LE, false, false));

        let (t, _, _, bin) = decode(b"\x7FELF\x02\x01\x01\x00\x00\x00\x00\x00\x03\x00\x3e\x00\x01");
        assert!(bin);
        assert!(t.is_empty());

        // GBK: "中文测试，这是一段中文文本。"
        let (gbk, _, _) = encoding_rs::GBK.encode("中文测试，这是一段比较长的中文文本，用于编码检测。");
        let (t, e, _, _) = decode(&gbk);
        assert_eq!(t, "中文测试，这是一段比较长的中文文本，用于编码检测。");
        assert_eq!(encoding_label(e), "gbk");

        let (latin, _, _) = encoding_rs::WINDOWS_1252.encode("café crème brûlée à la française");
        let (t, _, _, _) = decode(&latin);
        assert_eq!(t, "café crème brûlée à la française");

        let (t, e, _, _) = decode_owned(latin.to_vec());
        assert_eq!((t.as_str(), e.name()), ("café crème brûlée à la française", "windows-1252"));
        let (t, e, bom, bin) = decode_owned("plain 😀".as_bytes().to_vec());
        assert_eq!((t.as_str(), e, bom, bin), ("plain 😀", UTF_8, false, false));
        assert_eq!(decode_owned(b"\xEF\xBB\xBFhi".to_vec()).0, "hi");
        assert!(decode_owned(b"\x7FELF\x00\x00".to_vec()).3);
        assert_eq!(decode_owned(Vec::new()).0, "");
    }

    #[test]
    fn bounded_snapshots_match_editor_decoding_and_enforce_both_limits() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("text");
        for (encoding, bom) in [
            ("utf-8", true),
            ("utf-16le", true),
            ("utf-16be", true),
            ("utf-16le", false),
            ("utf-16be", false),
            ("gbk", false),
        ] {
            let text = if encoding == "gbk" {
                "中文测试，这是一段中文文本。"
            } else {
                "hello world 😀\nline two\n"
            };
            let text = format!("{text}{}", "padding ".repeat(16));
            crate::save_text(&path, &text, encoding, bom).unwrap();
            let ordinary = crate::load_text_with_fallback(&path, Some(Fallback { encoding, ascii: true })).unwrap();
            let bounded = load_text_bounded(&path, Some(Fallback { encoding, ascii: true }), 1024).unwrap();
            assert!(!bounded.binary, "{encoding} BOM={bom}");
            assert_eq!(bounded.text, text, "{encoding} BOM={bom}");
            assert_eq!(
                (&bounded.text, &bounded.encoding, bounded.has_bom),
                (&ordinary.text, &ordinary.encoding, ordinary.has_bom)
            );
            assert!(load_text_bounded(&path, Some(Fallback { encoding, ascii: true }), 2).is_err());
        }
        fs::write(&path, [0xe9; 4]).unwrap();
        assert!(
            load_text_bounded(&path, Some(Fallback { encoding: "windows-1252", ascii: true }), 4).is_err(),
            "decoded UTF-8 expansion is bounded"
        );
        fs::write(&path, b"\x7fELF\0\0").unwrap();
        assert!(load_text_bounded(&path, None, 1024).unwrap().binary);
    }

    #[test]
    fn encode_variants() {
        assert_eq!(encode("hi", "utf-8", true).unwrap(), b"\xEF\xBB\xBFhi");
        assert_eq!(encode("hi", "UTF-8", false).unwrap(), b"hi");
        assert_eq!(encode("A", "utf-16le", true).unwrap(), [0xFF, 0xFE, 0x41, 0x00]);
        assert_eq!(encode("A", "utf-16be", false).unwrap(), [0x00, 0x41]);
        assert_eq!(encode("中", "gbk", true).unwrap(), [0xD6, 0xD0]);
        assert_eq!(encode("x", "nope", false).unwrap_err().kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(encode("中", "windows-1252", false).unwrap_err().kind, ide_core::error::ErrorKind::InvalidInput);
    }

    #[test]
    fn sync_errors_without_fsync_support_are_tolerable() {
        // Some network filesystems report EINVAL for fsync.
        assert!(sync_error_is_tolerable(&std::io::Error::new(std::io::ErrorKind::InvalidInput, "EINVAL")));
        #[cfg(unix)]
        {
            // virtio-fs on macOS VMs answers fsync with "Inappropriate ioctl for device".
            assert!(sync_error_is_tolerable(&std::io::Error::from_raw_os_error(25)));
            assert!(sync_error_is_tolerable(&std::io::Error::from_raw_os_error(22)));
        }
        // Real write failures still fail the atomic write.
        assert!(!sync_error_is_tolerable(&std::io::Error::from_raw_os_error(28)));
        assert!(!sync_error_is_tolerable(&std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied")));
    }
}

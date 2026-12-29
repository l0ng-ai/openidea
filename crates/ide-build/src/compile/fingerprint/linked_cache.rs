//! Warm source digests for linked Maven launches. Publication remains the durable
//! cache: a new process verifies all sources before trusting its recorded stamps.
use super::{IdeResult, Path, PathBuf, Stamp, SystemTime, fs, hash_file};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

const MAX_FILES: usize = 100_000;

#[derive(Default)]
struct Cache {
    entries: HashMap<PathBuf, (Key, String)>,
    generation: u64,
}

static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

/// Windows watcher paths may use different casing from Maven's source roots.
/// Fold only the lookup key. The open handle's identity still guards digest reuse.
fn cache_path(path: &Path) -> std::borrow::Cow<'_, Path> {
    #[cfg(windows)]
    {
        std::borrow::Cow::Owned(path.as_os_str().to_ascii_lowercase().into())
    }
    #[cfg(not(windows))]
    {
        std::borrow::Cow::Borrowed(path)
    }
}

/// VFS notifications are debounced. Invalidate even matching timestamps; on
/// overflow every root must be rechecked, including linked projects outside the window.
pub fn invalidate_linked_inputs<'a>(paths: impl Iterator<Item = &'a PathBuf>, rescan: bool) {
    let Some(cache) = CACHE.get() else { return };
    let mut cache = cache.lock().unwrap();
    cache.generation = cache.generation.wrapping_add(1);
    if rescan {
        let stale = std::mem::take(&mut cache.entries);
        drop(cache);
        drop(stale);
    } else {
        for path in paths {
            cache.entries.remove(cache_path(path).as_ref());
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Key {
    len: u64,
    modified: SystemTime,
    identity: (u64, u64, i64, i64),
}

/// Only trust volumes that expose a change time distinct from the user-settable
/// write time. A missing directory or failed probe keeps the ordinary scanner.
#[cfg(windows)]
pub(super) fn supported(root: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES};
    let Ok(dir) =
        fs::File::options().access_mode(FILE_READ_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(root)
    else {
        return false;
    };
    supported_file(&dir)
}

#[cfg(windows)]
fn supported_file(file: &fs::File) -> bool {
    use std::os::windows::io::AsRawHandle;
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::GetVolumeInformationByHandleW;
    let mut name = [0u16; 32];
    // SAFETY: file stays open and the sole non-null output is a sized UTF-16 buffer.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    ok != 0 && String::from_utf16_lossy(&name).trim_end_matches(char::from(0)) == "NTFS"
}

#[cfg(not(windows))]
pub(super) fn supported(_: &Path) -> bool {
    cfg!(unix)
}

#[cfg(not(windows))]
fn supported_file(_: &fs::File) -> bool {
    cfg!(unix)
}

fn key(file: &fs::File, meta: &fs::Metadata) -> Option<Key> {
    Some(Key { len: meta.len(), modified: meta.modified().ok()?, identity: identity(file, meta)? })
}

#[cfg(unix)]
fn identity(_: &fs::File, meta: &fs::Metadata) -> Option<(u64, u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    Some((meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()))
}

#[cfg(windows)]
fn identity(file: &fs::File, _: &fs::Metadata) -> Option<(u64, u64, i64, i64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx,
    };
    // LastWriteTime can be restored by an IDE or checkout. Read NTFS ChangeTime
    // independently and decline reuse while a writer still holds the file open.
    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: the file remains open and the supplied buffer matches FileBasicInfo.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw mut info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    };
    if ok == 0 || info.ChangeTime <= 0 {
        return None;
    }
    let mut id = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: id is a valid writable structure and the same handle is still live.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut id) } == 0 {
        return None;
    }
    let index = (u64::from(id.nFileIndexHigh) << 32) | u64::from(id.nFileIndexLow);
    Some((u64::from(id.dwVolumeSerialNumber), index, info.CreationTime, info.ChangeTime))
}

#[cfg(not(any(unix, windows)))]
fn identity(_: &fs::File, _: &fs::Metadata) -> Option<(u64, u64, i64, i64)> {
    None
}

/// On Windows decline reuse while a writer still holds the file open.
fn open_read(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
        options.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    }
    options.open(path)
}

/// The stamp and optional hash come from one handle. If an editor owns a
/// writer or a filesystem has no change time, use the normal scanner instead.
pub(super) fn stamp(path: &Path) -> IdeResult<Option<Stamp>> {
    let Ok(file) = open_read(path) else { return Ok(None) };
    let Some(before) = key(&file, &file.metadata()?) else { return Ok(None) };
    let path = cache_path(path);
    let cache = CACHE.get_or_init(Default::default);
    let generation = {
        let cache = cache.lock().unwrap();
        if let Some((old, hash)) = cache.entries.get(path.as_ref())
            && old == &before
        {
            return Ok(Some((before.len, before.modified, Some(hash.clone()))));
        }
        cache.generation
    };
    #[cfg(test)]
    REHASHES.with(|n| n.set(n.get() + 1));
    let hash = hash_file(&file)?;
    if key(&file, &file.metadata()?).as_ref() != Some(&before) {
        return Ok(None);
    }
    let stamp = (before.len, before.modified, Some(hash.clone()));
    let mut cache = cache.lock().unwrap();
    if cache.generation == generation {
        if cache.entries.len() >= MAX_FILES {
            cache.entries.clear();
        }
        cache.entries.insert(path.into_owned(), (before, hash));
    }
    Ok(Some(stamp))
}

#[cfg(test)]
thread_local! {
    pub(crate) static REHASHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

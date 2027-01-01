//! File system access for the IDE. The UI never touches the disk directly.

mod archive;
mod bytes;
mod compare;
mod decode_stream;
mod encoding;
mod ops;
mod packages;
mod private;
mod rules;
mod walk_rules;
mod watch;

use ide_core::{CancellationToken, IdeError, IdeResult};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use archive::{
    ARCHIVE_EXTENSIONS, archive_entry_path, archive_file_names, archive_root, is_archive_file, is_archive_path,
    read_archive_dir, read_archive_entry, split_archive_path,
};
pub use bytes::{
    ByteRange, FileProbe, MAX_IMAGE_SIZE, MAX_RANGE_LEN, base64, content_path_allowed, first_line, image_mime,
    on_local_drive, probe, read_data_url, read_image_head, read_range, same_share,
};
pub use compare::{
    DirectoryCompareEntry, DirectoryCompareMode, DirectoryCompareProgress, DirectoryCompareStatus, DirectorySyncAction,
    DirectorySyncFailure, DirectorySyncOperation, DirectorySyncProgress, compare_directories, copy_merge,
    is_archive_comparison_root,
};
pub use decode_stream::{DecodedReader, decode_stream};
use encoding::SNIFF_LEN;
pub use encoding::{
    Fallback, LARGE_FILE_THRESHOLD, MAX_OPEN_SIZE, READ_ONLY_THRESHOLD, decode_properties_escapes, encode,
    encode_properties_ascii, save_file, save_file_strict, save_properties_text, sync, sync_file, write_atomic,
    write_atomic_private, write_atomic_strict, write_atomic_unsynced,
};
pub use packages::{archive_top_folders, find_package_dir};
pub use private::create_private_dir;
pub use rules::{ExcludeMatcher, GitignoreStack};
pub use walk_rules::{Folder, WalkRules};
#[cfg(windows)]
pub use watch::RecursiveWatchSet;
pub use watch::{WatchMode, WatchScope, Watcher};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: ide_core::IpcPath,
    pub kind: EntryKind,
    pub size: u64,
    /// Milliseconds since the Unix epoch.
    pub mtime_ms: f64,
    /// Matched by .gitignore or the exclude settings.
    pub ignored: bool,
    /// Matched by the exclude settings (IDEA's "excluded": dimmed, excluded-folder icon).
    pub excluded: bool,
    pub hidden: bool,
    /// For symlinks: what the link points to (`None` when dangling); `None`
    /// for other entries.
    #[specta(optional)]
    pub target_kind: Option<EntryKind>,
}

/// Milliseconds since the Unix epoch of a file's modification time (0 when unknown).
pub fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as f64 / 1_000_000.0)
        .unwrap_or(0.0)
}

/// Case-insensitive natural ordering: `file2 < file10`, `a < B`.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    // The unread tails: every step borrows from the names, so sorting a folder does not allocate here.
    let (mut x, mut y) = (a, b);
    loop {
        match (x.chars().next(), y.chars().next()) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let split = |s: &str| s.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(s.len());
                let ((n, rest_x), (m, rest_y)) = (x.split_at(split(x)), y.split_at(split(y)));
                let (nt, mt) = (n.trim_start_matches('0'), m.trim_start_matches('0'));
                let ord = nt.len().cmp(&mt.len()).then_with(|| nt.cmp(mt)).then_with(|| n.len().cmp(&m.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
                (x, y) = (rest_x, rest_y);
            }
            (Some(c), Some(d)) => {
                let ord = if c.is_ascii() && d.is_ascii() {
                    c.to_ascii_lowercase().cmp(&d.to_ascii_lowercase())
                } else {
                    c.to_lowercase().cmp(d.to_lowercase())
                };
                if ord != Ordering::Equal {
                    return ord;
                }
                (x, y) = (&x[c.len_utf8()..], &y[d.len_utf8()..]);
            }
        }
    }
    a.cmp(b)
}

/// Lists one directory level: directories first, then files, each sorted
/// case-insensitively with natural number ordering.
///
/// Symlinks are reported as [`EntryKind::Symlink`] but sorted (and sized) by
/// what they point to. `excluded` reflects `excludes` (relative to the enclosing
/// repository root, else to `dir`); `ignored` also the applicable `.gitignore`/`.ignore` files.
///
/// Inside an archive (`<archive>!/<entry>`, or the archive file itself) lists its entries.
pub fn read_dir(dir: &Path, excludes: &[String]) -> IdeResult<Vec<FileEntry>> {
    read_dir_in(dir, dir, excludes)
}

/// Like [`read_dir`], but anchors exclusions at the repository enclosing `root`, or at `root` outside Git.
pub fn read_dir_in(dir: &Path, root: &Path, excludes: &[String]) -> IdeResult<Vec<FileEntry>> {
    read_dir_with(dir, excludes, None, Some(root))
}

/// [`read_dir`] matching `.gitignore` / `.ignore` with `shared` rules (a watcher's, kept current by its
/// events) instead of rules looked up afresh: on a network share each lookup is several round trips.
/// When the directory has no enclosing repository, `exclude_base` anchors root-relative excludes.
pub(crate) fn read_dir_with(
    dir: &Path,
    excludes: &[String],
    shared: Option<&rules::GitignoreStack>,
    exclude_base: Option<&Path>,
) -> IdeResult<Vec<FileEntry>> {
    if let Some((archive, entry)) = split_archive_path(dir) {
        return read_archive_dir(&archive, &entry);
    }
    if is_archive_file(dir) && fs::metadata(dir).is_ok_and(|m| m.is_file()) {
        return read_archive_dir(dir, "");
    }
    if !fs::metadata(dir)?.is_dir() {
        return Err(IdeError::invalid(format!("{} is not a directory", dir.display())));
    }
    let fresh;
    let gitignore = match shared {
        Some(shared) => shared,
        None => {
            // Nested repositories have their own ignore rules, not their own project exclusion roots.
            fresh = rules::GitignoreStack::cached(exclude_base.unwrap_or(dir));
            &fresh
        }
    };
    let base = gitignore.repo_root().or(exclude_base).unwrap_or(dir).to_path_buf();
    let excludes = ExcludeMatcher::new(excludes);

    // Some file system drivers (WinBtrfs) list an entry more than once: the tree keys rows by path.
    let mut seen = std::collections::HashSet::new();
    let listed: Vec<fs::DirEntry> = fs::read_dir(dir)?
        .filter_map(|entry| match entry {
            Ok(e) => Some(e),
            Err(e) => {
                tracing::debug!("read_dir {}: {e}", dir.display());
                None
            }
        })
        .filter(|e| seen.insert(e.file_name()))
        .collect();
    // On Windows `DirEntry::metadata` comes with the listing (FindNextFileW) at no further
    // cost; a separate stat per entry was one network round trip each on an SMB share.
    // Elsewhere it is one `lstat` per entry: stat in parallel; small folders stay on this thread.
    let mut entries: Vec<(bool, FileEntry)> = listed
        .into_par_iter()
        .with_min_len(256)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_string_lossy().into_owned();
            // Does not follow symlinks, like `symlink_metadata`.
            let lmeta = entry.metadata().ok()?;
            let (kind, meta, target_kind) = if lmeta.file_type().is_symlink() {
                match fs::metadata(&path) {
                    Ok(m) => {
                        let target = if m.is_dir() { EntryKind::Dir } else { EntryKind::File };
                        (EntryKind::Symlink, m, Some(target))
                    }
                    Err(_) => (EntryKind::Symlink, lmeta, None),
                }
            } else if lmeta.is_dir() {
                (EntryKind::Dir, lmeta, None)
            } else {
                (EntryKind::File, lmeta, None)
            };
            let is_dir = meta.is_dir();
            // A dangling link is sized by its target's length, as `lstat` reports on Unix. A Windows
            // junction's own size is 0, which the UI reads as a link to a folder (issue #7419).
            let size = match (kind, target_kind) {
                (EntryKind::Symlink, None) if meta.len() == 0 => {
                    fs::read_link(&path).map_or(1, |t| t.as_os_str().len().max(1) as u64)
                }
                _ if is_dir => 0,
                _ => meta.len(),
            };
            let rel = path.strip_prefix(&base).unwrap_or(&path);
            let excluded = excludes.is_excluded(rel);
            let ignored = excluded || gitignore.is_ignored(&path, is_dir);
            Some((
                is_dir,
                FileEntry {
                    hidden: name.starts_with('.'),
                    size,
                    mtime_ms: mtime_ms(&meta),
                    name,
                    path: path.into(),
                    kind,
                    ignored,
                    excluded,
                    target_kind,
                },
            ))
        })
        .collect();
    entries.par_sort_by(|(da, a), (db, b)| db.cmp(da).then_with(|| natural_cmp(&a.name, &b.name)));
    Ok(entries.into_iter().map(|(_, e)| e).collect())
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LoadedText {
    pub text: String,
    /// Size of the bytes read from disk or the archive entry, before decoding.
    #[serde(skip)]
    pub source_bytes: u64,
    /// WHATWG encoding label, e.g. `utf-8`, `gbk`, `utf-16le`.
    pub encoding: String,
    pub has_bom: bool,
    /// File looked binary; `text` is empty and the UI should show a placeholder.
    pub binary: bool,
    /// File exceeds the code insight limit for this load.
    #[specta(optional)]
    pub large: bool,
    /// File exceeds [`READ_ONLY_THRESHOLD`]: opened read-only.
    pub too_large: bool,
    pub mtime_ms: f64,
}

impl LoadedText {
    /// Classifies this load using the editor's limit, including the hard read-only boundary.
    pub fn with_code_insight_limit(mut self, max_bytes: u64) -> Self {
        self.large = self.too_large || self.source_bytes > max_bytes;
        self
    }
}

/// Loads a text file, detecting BOM / encoding (XML or HTML declaration, else chardetng) and binary content.
///
/// Files over [`LARGE_FILE_THRESHOLD`] load with `large`, over
/// [`READ_ONLY_THRESHOLD`] with `too_large`; files over [`MAX_OPEN_SIZE`] are
/// refused with `InvalidInput`.
pub fn load_text(path: &Path) -> IdeResult<LoadedText> {
    encoding::load_text(path).map(|(loaded, _)| loaded)
}

/// Loads a regular file with editor decoding, bounding both disk and decoded bytes.
pub fn load_text_bounded(path: &Path, fallback: Option<Fallback<'_>>, max_bytes: usize) -> IdeResult<LoadedText> {
    encoding::load_text_bounded(path, fallback, max_bytes)
}

/// Like [`load_text`], but text that is neither valid UTF-8 nor marked by a BOM
/// is decoded as `fallback` (the configured encoding) instead of guessed, and
/// plain ASCII text is labelled with it when `fallback.ascii` is set.
pub fn load_text_with_fallback(path: &Path, fallback: Option<Fallback<'_>>) -> IdeResult<LoadedText> {
    let (mut loaded, declared) = encoding::load_text(path)?;
    let detected = encoding_rs::Encoding::for_label(loaded.encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8);
    match encoding::resolve(&loaded.text, declared, detected, loaded.has_bom, loaded.binary, fallback) {
        encoding::Resolution::Keep => Ok(loaded),
        encoding::Resolution::Relabel(enc) => {
            loaded.encoding = encoding::encoding_label(enc);
            Ok(loaded)
        }
        encoding::Resolution::Redecode(enc) => {
            encoding::load_text_as(path, &encoding::encoding_label(enc)).or(Ok(loaded))
        }
    }
}

/// Like [`load_text`] but decodes with the given encoding instead of detecting it.
pub fn load_text_as(path: &Path, encoding: &str) -> IdeResult<LoadedText> {
    encoding::load_text_as(path, encoding)
}

/// [`save_file`] of `text` encoded in `encoding`. Returns the new mtime in ms. Fails with
/// `InvalidInput` when the text has characters `encoding` cannot represent (rather than
/// corrupting them).
pub fn save_text(path: &Path, text: &str, encoding: &str, has_bom: bool) -> IdeResult<f64> {
    let bytes = encode(text, encoding, has_bom)?;
    save_file(path, &bytes)
}

/// Creates an empty file (and missing parent directories). Fails with
/// `AlreadyExists` rather than truncating an existing file.
pub fn create_file(path: &Path) -> IdeResult<()> {
    ops::create_file(path)
}

/// Creates a binary file exclusively, including missing parent directories.
pub fn create_file_bytes(path: &Path, data: &[u8]) -> IdeResult<()> {
    ops::create_file_bytes(path, data)
}

/// Writes a file in one step, replacing an existing one (or a link, not what it points to), which
/// keeps its mode and is still there when the write fails. Creates missing parent directories.
pub fn replace_file_bytes(path: &Path, data: &[u8]) -> IdeResult<()> {
    ops::replace_file_bytes(path, data)
}

/// Creates a directory and missing parents; `AlreadyExists` if present.
pub fn create_dir(path: &Path) -> IdeResult<()> {
    ops::create_dir(path)
}
/// Sets or clears the file's writable bit (owner write when making it writable).
pub fn set_writable(path: &Path, writable: bool) -> IdeResult<()> {
    ops::set_writable(path, writable)
}
/// Renames / moves; refuses to overwrite an existing target (case-only renames
/// are allowed). Falls back to copy + delete across devices.
pub fn rename(from: &Path, to: &Path) -> IdeResult<()> {
    ops::rename(from, to)
}
/// Checks source existence and destination conflicts without mutation, using
/// the same filesystem identity rules as [`rename`].
pub fn validate_rename(from: &Path, to: &Path) -> IdeResult<()> {
    ops::validate_rename(from, to)
}
/// Whether two existing paths reach the same file or folder, however they are spelled:
/// through links, with another case or with a trailing separator.
pub fn same_file(a: &Path, b: &Path) -> IdeResult<bool> {
    ops::reach_same_file(a, b)
}
/// Moves to the OS trash (recoverable), like IDEA's safe delete for files.
/// When the trash is unavailable (or the system has none, see [`has_trash`]) the item
/// stays in place and the error is `Unavailable` with `ErrorData::TrashUnavailable`,
/// its message the reason; [`delete_permanently`] is then the caller's choice.
pub fn delete(path: &Path) -> IdeResult<()> {
    ops::delete(path, !cfg!(test))
}
/// Whether this system has a trash [`delete`] can move items to (none on Android).
pub fn has_trash() -> bool {
    ops::has_trash()
}
/// Deletes without going through the trash.
pub fn delete_permanently(path: &Path) -> IdeResult<()> {
    ops::delete(path, false)
}
/// Copies a file, symlink or directory tree; refuses to overwrite `to`.
pub fn copy(from: &Path, to: &Path) -> IdeResult<()> {
    ops::copy(from, to)
}

/// [`copy`] that calls `before` with every item inside a copied folder. An error from it stops the
/// copy; when that error is a cancellation, what was copied so far is removed again.
pub fn copy_with(from: &Path, to: &Path, before: &mut dyn FnMut(&Path) -> IdeResult<()>) -> IdeResult<()> {
    ops::copy_with(from, to, before)
}

/// The number of items below `path`, not following links; 0 for a file.
pub fn count_items(path: &Path, cancel: &CancellationToken) -> IdeResult<u32> {
    ops::count_items(path, cancel)
}

/// Walks every non-ignored file of a project in parallel (ignore crate),
/// honouring .gitignore, .ignore and `excludes`. Shared by index and search.
///
/// Hidden files are included; `.git` is always skipped. `.gitignore` applies
/// even outside a git repository; inside one, a nested repository's root is a
/// boundary for the outer repository's rules. Symlinks to files are visited, symlinked
/// directories are not followed.
pub fn walk_files(root: &Path, excludes: &[String], visit: impl Fn(&Path) + Send + Sync) {
    walk_files_below(root, root, excludes, visit);
}

/// [`walk_files`] for the folder `dir` of the project `root`; nothing when `dir` is excluded.
pub fn walk_files_below(root: &Path, dir: &Path, excludes: &[String], visit: impl Fn(&Path) + Send + Sync) {
    let excludes = Arc::new(ExcludeMatcher::new(excludes));
    if dir.strip_prefix(root).is_ok_and(|rel| !rel.as_os_str().is_empty() && excludes.is_excluded(rel)) {
        return;
    }
    let base = root.to_path_buf();
    let mut builder = ignore::WalkBuilder::new(dir);
    builder.hidden(false).require_git(ide_core::ignored::inside_git_repo(dir)).follow_links(false);
    builder.filter_entry(move |entry| {
        if entry.depth() > 0 && entry.file_name() == ".git" {
            return false;
        }
        match entry.path().strip_prefix(&base) {
            Ok(rel) if !rel.as_os_str().is_empty() => !excludes.is_match(rel),
            _ => true,
        }
    });
    let visit = &visit;
    builder.build_parallel().run(|| {
        Box::new(move |result| {
            match result {
                Ok(entry) => {
                    let is_file = match entry.file_type() {
                        Some(ft) if ft.is_file() => true,
                        Some(ft) if ft.is_symlink() => entry.path().is_file(),
                        _ => false,
                    };
                    if is_file {
                        visit(entry.path());
                    }
                }
                Err(e) => tracing::debug!("walk: {e}"),
            }
            ignore::WalkState::Continue
        })
    });
}

#[derive(Clone, Debug, Default)]
pub struct FsBatch {
    pub created: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
    /// The paths above that nothing reported (sorted): what a renamed or moved folder brought or
    /// took along. The folder itself is only in the lists above.
    pub with_folder: Vec<PathBuf>,
    /// VCS metadata (`.git/HEAD`, `index`, `refs/**`): reported separately so
    /// generic `fsChanged` consumers do not treat the backend's own index
    /// refresh as a worktree edit and schedule another `vcs_status` (which
    /// writes `.git/index` again — an idle refresh loop).
    pub vcs: Vec<PathBuf>,
    /// Folders holding changes filtered out as excluded or ignored. Only a view already
    /// showing such a folder cares, so they don't count as worktree changes.
    pub excluded_dirs: Vec<PathBuf>,
    /// Ignored files and directories changed, created or removed, including paths
    /// below ignored folders. Kept apart from worktree changes (no Local History,
    /// deployment or `fsChanged`): the index tracks their filenames, not contents.
    pub ignored: Vec<PathBuf>,
    /// The ignored entries language servers follow (files, plus removed paths whose kind
    /// is no longer known), with the change that produced them. A generated type file
    /// that appears reloads the server's project; an edited one only updates its snapshot.
    pub ignored_changes: PathChanges,
    /// Subtrees whose ignore rules changed (including repository-level rules).
    pub ignore_rules: Vec<PathBuf>,
    /// Files changed, created or removed in generated source folders below excluded or
    /// ignored build output (see [`is_generated_source`]). Only language servers hear of
    /// them: a code generator's output reaches a running server without a restart, while
    /// the rest of the build folder stays out of the project's views and index.
    pub generated: PathChanges,
    /// The OS dropped events (FSEvents "must scan subdirs" during a large checkout, inotify
    /// queue overflow): files in this scope may have changed without being listed above.
    pub rescan: Option<WatchScope>,
}

/// Files created, modified or removed in one batch.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PathChanges {
    pub created: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
}

impl PathChanges {
    pub fn is_empty(&self) -> bool {
        self.created.is_empty() && self.modified.is_empty() && self.removed.is_empty()
    }
}

/// Whether `rel` (relative to a project folder) is in a folder build tools write generated
/// sources to: Maven's `generated-sources` / `generated-test-sources` and Gradle's
/// `build/generated`.
pub fn is_generated_source(rel: &Path) -> bool {
    let parts: Vec<_> = rel.components().map(|c| c.as_os_str()).collect();
    parts.iter().any(|p| *p == "generated-sources" || *p == "generated-test-sources")
        || parts.windows(2).any(|w| w[0] == "build" && w[1] == "generated")
}

impl FsBatch {
    pub fn is_empty(&self) -> bool {
        self.created.is_empty()
            && self.modified.is_empty()
            && self.removed.is_empty()
            && self.vcs.is_empty()
            && self.excluded_dirs.is_empty()
            && self.ignored.is_empty()
            && self.ignored_changes.is_empty()
            && self.ignore_rules.is_empty()
            && self.generated.is_empty()
            && self.rescan.is_none()
    }
}

/// Detect a revision's encoding with the same rules as files opened in the editor.
pub fn detect_encoding(bytes: &[u8], fallback: Option<Fallback<'_>>) -> &'static encoding_rs::Encoding {
    let (text, detected, has_bom, binary) = encoding::decode(bytes);
    match encoding::resolve(&text, encoding::declared_encoding(bytes), detected, has_bom, binary, fallback) {
        encoding::Resolution::Keep => detected,
        encoding::Resolution::Relabel(enc) | encoding::Resolution::Redecode(enc) => enc,
    }
}

/// Decodes file bytes with the same rules as files opened in the editor: BOM,
/// UTF-8, UTF-16 and an XML or HTML declaration as detected, other text as `fallback` (else the
/// detected encoding). `None` for binary content.
pub fn decode_text(bytes: &[u8], fallback: Option<&str>) -> Option<String> {
    let (text, detected, has_bom, binary) = encoding::decode(bytes);
    if binary {
        return None;
    }
    let fallback = fallback.map(|encoding| Fallback { encoding, ascii: false });
    match encoding::resolve(&text, encoding::declared_encoding(bytes), detected, has_bom, binary, fallback) {
        encoding::Resolution::Redecode(enc) => Some(enc.decode_without_bom_handling(bytes).0.into_owned()),
        encoding::Resolution::Keep | encoding::Resolution::Relabel(_) => Some(text),
    }
}

/// Whether a file's first bytes mark it as binary (NUL bytes that are not UTF-16 text).
pub fn looks_binary(head: &[u8]) -> bool {
    encoding::looks_binary(head)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_ordering() {
        let mut names = vec!["file10", "File2", "file1", "b", "A", "file02", "a", "x9y", "x10y", "readme"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, vec!["A", "a", "b", "file1", "File2", "file02", "file10", "readme", "x9y", "x10y"]);
    }

    #[test]
    fn natural_ordering_edge_cases() {
        use Ordering::{Equal, Greater, Less};
        let nines = format!("v{}", "9".repeat(39));
        let big = format!("v1{}", "0".repeat(39));
        let next = format!("v1{}1", "0".repeat(38));
        let (big_b, next_a) = (format!("{big}b"), format!("{next}a"));
        let cases: &[(&str, &str, Ordering)] = &[
            // Equal values: more leading zeros sorts later, before the rest of the name is read.
            ("a01", "a1", Greater),
            ("a001", "a01", Greater),
            ("a01b", "a1c", Greater),
            ("0", "00", Less),
            ("00", "1", Less),
            // Digit runs compare by value, past what a u64 holds.
            ("a9", "a10", Less),
            ("a10", "a9z", Greater),
            (&big, &nines, Greater),
            (&big, &next, Less),
            (&big_b, &next_a, Less),
            // Digits at the start and end, and against other characters.
            ("2a", "10a", Less),
            ("file", "file1", Less),
            ("10", "a", Less),
            ("1", "_", Less),
            ("a1", "a_", Less),
            // Case is ignored until the strings are otherwise the same.
            ("A", "a", Less),
            ("a", "B", Less),
            ("File1", "file1", Less),
            ("fileA2", "filea10", Less),
            ("AB", "a", Greater),
            // Each character is compared by its own lowercase form, which may be several characters.
            ("İ", "i", Greater),
            ("İa", "iz", Greater),
            ("İ", "i\u{307}", Greater),
            ("İ", "j", Less),
            ("ß", "ss", Greater),
            ("ß", "z", Greater),
            ("ẞ", "ß", Greater),
            ("Σ", "σ", Less),
            ("Σ", "ς", Greater),
            ("É", "é", Less),
            ("É", "f", Greater),
            // Only ASCII digits form numbers.
            ("٢", "١٠", Greater),
            ("１０", "２", Less),
            ("9", "١", Less),
            ("1١", "10", Less),
            // Empty names and prefixes.
            ("", "", Equal),
            ("", "a", Less),
            ("", "0", Less),
            ("ab", "abc", Less),
            ("a1", "a1a", Less),
            ("A", "aa", Less),
        ];
        for &(a, b, expected) in cases {
            assert_eq!(natural_cmp(a, b), expected, "{a:?} vs {b:?}");
            assert_eq!(natural_cmp(b, a), expected.reverse(), "{b:?} vs {a:?}");
        }
    }

    /// The comparator as first written, kept as the oracle for the order it defined.
    fn natural_cmp_reference(a: &str, b: &str) -> Ordering {
        let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
        loop {
            match (x.peek().copied(), y.peek().copied()) {
                (None, None) => break,
                (None, Some(_)) => return Ordering::Less,
                (Some(_), None) => return Ordering::Greater,
                (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                    let take = |it: &mut std::iter::Peekable<std::str::Chars<'_>>| {
                        let mut s = String::new();
                        while let Some(c) = it.peek().copied().filter(char::is_ascii_digit) {
                            s.push(c);
                            it.next();
                        }
                        s
                    };
                    let (n, m) = (take(&mut x), take(&mut y));
                    let (nt, mt) = (n.trim_start_matches('0'), m.trim_start_matches('0'));
                    let ord = nt.len().cmp(&mt.len()).then_with(|| nt.cmp(mt)).then_with(|| n.len().cmp(&m.len()));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                (Some(c), Some(d)) => {
                    let ord = c.to_lowercase().cmp(d.to_lowercase());
                    if ord != Ordering::Equal {
                        return ord;
                    }
                    x.next();
                    y.next();
                }
            }
        }
        a.cmp(b)
    }

    #[test]
    fn natural_ordering_matches_reference() {
        const PARTS: &[&str] = &[
            "0",
            "00",
            "1",
            "9",
            "10",
            "1234567890123456789012345678901234567890",
            "a",
            "A",
            "b",
            "z",
            "i",
            "İ",
            "\u{307}",
            "s",
            "ß",
            "ẞ",
            "σ",
            "Σ",
            "ς",
            "é",
            "É",
            "中",
            "١",
            "１",
            "😀",
            "_",
            ".",
            "-",
            " ",
        ];
        let mut state = 0x5EED_u64;
        let mut next = move |n: usize| {
            state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) as usize % n
        };
        let mut names = Vec::new();
        for _ in 0..2_000 {
            let parts: Vec<&str> = (0..next(8)).map(|_| PARTS[next(PARTS.len())]).collect();
            // A sibling that shares a prefix, so comparisons reach past the first few characters.
            let mut sibling = parts.clone();
            sibling.truncate(next(parts.len() + 1));
            sibling.extend((0..next(3)).map(|_| PARTS[next(PARTS.len())]));
            names.push(parts.concat());
            names.push(sibling.concat());
        }
        for (i, a) in names.iter().enumerate() {
            for b in [&names[i ^ 1], &names[next(names.len())], a] {
                assert_eq!(natural_cmp(a, b), natural_cmp_reference(a, b), "{a:?} vs {b:?}");
            }
        }
        let mut expected = names.clone();
        expected.sort_by(|a, b| natural_cmp_reference(a, b));
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, expected);
    }

    #[test]
    fn decodes_text_like_the_editor() {
        let (gbk, _, _) = encoding_rs::GBK.encode("// 中文搜索验证 Chinese");
        assert_eq!(decode_text(&gbk, Some("gbk")).as_deref(), Some("// 中文搜索验证 Chinese"));
        assert_eq!(decode_text(&gbk, Some("GB18030")).as_deref(), Some("// 中文搜索验证 Chinese"));
        assert_eq!(decode_text("中文".as_bytes(), Some("gbk")).as_deref(), Some("中文"));
        let utf16: Vec<u8> = [0xFF, 0xFE].into_iter().chain("中文".encode_utf16().flat_map(u16::to_le_bytes)).collect();
        assert_eq!(decode_text(&utf16, Some("gbk")).as_deref(), Some("中文"));
        assert_eq!(decode_text(&[0x7F, b'E', b'L', b'F', 0, 0, 1, 0], None), None);
        assert!(looks_binary(&[0x7F, b'E', b'L', b'F', 0, 0, 1, 0]));
        assert!(!looks_binary(&utf16));
    }

    #[test]
    fn toggles_the_writable_bit() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("x");
        fs::write(&f, "1").unwrap();
        set_writable(&f, false).unwrap();
        assert!(fs::metadata(&f).unwrap().permissions().readonly());
        set_writable(&f, true).unwrap();
        assert!(!fs::metadata(&f).unwrap().permissions().readonly());
        assert_eq!(
            set_writable(&tmp.path().join("missing"), true).unwrap_err().kind,
            ide_core::error::ErrorKind::NotFound
        );
    }

    #[test]
    fn delete_in_tests_is_permanent() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("x");
        fs::write(&f, "1").unwrap();
        delete(&f).unwrap();
        assert!(!f.exists());
        assert_eq!(delete(&f).unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
    }

    #[test]
    fn a_failed_trash_keeps_the_item_and_says_why() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("x");
        fs::write(&f, "1").unwrap();
        let err = ops::delete_with(&f, true, |_| Err("the volume has no Trash".into())).unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
        assert_eq!(err.data, Some(ide_core::error::ErrorData::TrashUnavailable));
        assert_eq!(err.message, "the volume has no Trash");
        assert_eq!(fs::read_to_string(&f).unwrap(), "1");

        let dir = tmp.path().join("d");
        fs::create_dir_all(dir.join("sub")).unwrap();
        ops::delete_with(&dir, true, |_| Err("no".into())).unwrap_err();
        assert!(dir.join("sub").is_dir());

        let mut trashed = None;
        ops::delete_with(&f, true, |p| {
            trashed = Some(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(trashed.as_deref(), Some(f.as_path()));
    }

    #[test]
    fn deleting_without_the_trash_is_permanent() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("x");
        fs::write(&f, "1").unwrap();
        ops::delete_with(&f, false, |_| panic!("the trash is not used")).unwrap();
        assert!(!f.exists());
        let dir = tmp.path().join("d");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/y"), "2").unwrap();
        delete_permanently(&dir).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn what_is_in_a_trash_folder_is_not_trashed_again() {
        let tmp = tempfile::tempdir().unwrap();
        for name in [".Trash-1000", ".Trash/1000"] {
            let trash = tmp.path().join(name);
            fs::create_dir_all(trash.join("files")).unwrap();
            for path in [trash.join("files"), trash.clone()] {
                let err = ops::delete(&path, true).unwrap_err();
                assert_eq!(err.data, Some(ide_core::error::ErrorData::TrashUnavailable));
                assert!(path.exists());
            }
            ops::delete(&trash, false).unwrap();
            assert!(!trash.exists());
        }
    }
}

#[cfg(test)]
mod assertions {
    fn send_sync<T: Send + Sync>() {}

    #[test]
    fn types_are_thread_safe() {
        send_sync::<super::Watcher>();
        send_sync::<super::FsBatch>();
    }
}

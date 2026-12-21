//! Disk comparisons use the same excludes and layered ignore files as the project tree.
use crate::{EntryKind, ExcludeMatcher, rules::GitignoreStack};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DirectoryCompareStatus {
    LeftOnly,
    RightOnly,
    Different,
    Equal,
}

/// What makes two files equal (IDEA's "Compare by").
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DirectoryCompareMode {
    /// Identical bytes.
    #[default]
    Content,
    /// The same text once decoded, whatever the encoding, BOM or line separators.
    Text,
    Size,
    SizeAndTimestamp,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryCompareEntry {
    pub path: String,
    pub status: DirectoryCompareStatus,
    pub left_kind: Option<EntryKind>,
    pub right_kind: Option<EntryKind>,
    #[specta(optional)]
    pub left_link: Option<String>,
    #[specta(optional)]
    pub right_link: Option<String>,
    /// File sizes in bytes; directories and symlinks have none.
    #[specta(optional)]
    pub left_size: Option<f64>,
    #[specta(optional)]
    pub right_size: Option<f64>,
    /// Last modification, milliseconds since the Unix epoch.
    #[specta(optional)]
    pub left_modified: Option<f64>,
    #[specta(optional)]
    pub right_modified: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryCompareProgress {
    pub scanned: u32,
    pub compared: u32,
    pub total: Option<u32>,
    pub bytes_read: f64,
    pub path: String,
}

/// One row's synchronisation, applied by [`DirectorySyncOperation`] batches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DirectorySyncAction {
    CopyToLeft,
    CopyToRight,
    DeleteLeft,
    DeleteRight,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySyncOperation {
    /// Relative to both comparison roots.
    pub path: String,
    pub action: DirectorySyncAction,
    /// A copy may replace what is already at the destination (confirmed by the user).
    pub overwrite: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySyncFailure {
    pub path: String,
    pub action: DirectorySyncAction,
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySyncProgress {
    pub done: u32,
    pub total: u32,
    pub path: String,
}

struct Entry {
    kind: EntryKind,
    size: u64,
    modified: Option<f64>,
    link: Option<PathBuf>,
}

impl Entry {
    fn file_size(&self) -> Option<f64> {
        (self.kind == EntryKind::File).then_some(self.size as f64)
    }
}

fn check(cancel: &CancellationToken) -> IdeResult<()> {
    if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(()) }
}

struct Rules {
    base: PathBuf,
    excludes: ExcludeMatcher,
    ignore: GitignoreStack,
}

impl Rules {
    fn new(root: &Path, project: Option<&Path>, excludes: &[String]) -> Self {
        Self {
            base: project.filter(|p| root.starts_with(p)).unwrap_or(root).to_path_buf(),
            excludes: ExcludeMatcher::new(excludes),
            ignore: GitignoreStack::new(root),
        }
    }

    fn excluded(&self, path: &Path, dir: bool) -> bool {
        path.file_name().is_some_and(|n| n == ".git")
            || self.excludes.is_excluded(path.strip_prefix(&self.base).unwrap_or(path))
            || self.ignore.is_ignored(path, dir)
    }
}

/// One side of a comparison: a folder on disk, or a folder inside an archive (`x.jar`,
/// `x.jar!`, `x.jar!/META-INF`), compared read-only like IDEA's `jar://` file system.
enum Root {
    Disk(PathBuf),
    Archive { archive: PathBuf, dir: String },
}

impl Root {
    fn of(path: &Path) -> IdeResult<Self> {
        if let Some((archive, dir)) = crate::split_archive_path(path) {
            return Ok(Self::Archive { archive, dir });
        }
        let meta = fs::metadata(path)?;
        if meta.is_file() && crate::is_archive_file(path) {
            return Ok(Self::Archive { archive: path.to_path_buf(), dir: String::new() });
        }
        if !meta.is_dir() {
            return Err(IdeError::invalid(format!("{} is not a directory", path.display())));
        }
        Ok(Self::Disk(path.to_path_buf()))
    }

    /// Streams the file at `rel` to `f`, from disk or out of the archive, never whole in memory.
    fn with_reader<R>(&self, rel: &str, f: impl FnOnce(&mut dyn Read) -> IdeResult<R>) -> IdeResult<R> {
        match self {
            Self::Disk(root) => f(&mut fs::File::open(root.join(rel))?),
            Self::Archive { archive, dir } => {
                Ok(crate::archive::with_archive_entry(archive, &archive_child(dir, rel), |r, _| f(r))?.0)
            }
        }
    }

    /// The whole file, for comparisons capped by [`TEXT_COMPARE_LIMIT`].
    fn read(&self, rel: &str) -> IdeResult<Vec<u8>> {
        self.with_reader(rel, |r| {
            let mut bytes = Vec::new();
            r.read_to_end(&mut bytes)?;
            Ok(bytes)
        })
    }
}

fn archive_child(dir: &str, rel: &str) -> String {
    if dir.is_empty() { rel.to_owned() } else { format!("{dir}/{rel}") }
}

/// Whether `path` is compared as an archive, whose entries are never synchronised.
pub fn is_archive_comparison_root(path: &Path) -> bool {
    crate::is_archive_path(path) || crate::is_archive_file(path) && fs::metadata(path).is_ok_and(|m| m.is_file())
}

fn scan(
    root: &Root,
    project: Option<&Path>,
    excludes: &[String],
    cancel: &CancellationToken,
    progress: &mut DirectoryCompareProgress,
    emit: &impl Fn(DirectoryCompareProgress),
) -> IdeResult<BTreeMap<String, Entry>> {
    let root = match root {
        Root::Disk(root) => root,
        Root::Archive { archive, dir } => {
            // Archive entries are never ignored or excluded, as in the Project view.
            let mut result = BTreeMap::new();
            for item in crate::archive::archive_tree(archive, dir)? {
                check(cancel)?;
                let kind = if item.dir { EntryKind::Dir } else { EntryKind::File };
                result.insert(item.path.clone(), Entry { kind, size: item.size, modified: item.modified, link: None });
                progress.scanned += 1;
                progress.path = item.path;
                emit(progress.clone());
            }
            return Ok(result);
        }
    };
    let rules = Rules::new(root, project, excludes);
    let mut result = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        check(cancel)?;
        for item in fs::read_dir(dir)? {
            check(cancel)?;
            let path = item?.path();
            let meta = fs::symlink_metadata(&path)?;
            if rules.excluded(&path, meta.is_dir()) {
                continue;
            }
            let kind = if meta.file_type().is_symlink() {
                EntryKind::Symlink
            } else if meta.is_dir() {
                pending.push(path.clone());
                EntryKind::Dir
            } else if meta.is_file() {
                EntryKind::File
            } else {
                continue;
            };
            let rel = path.strip_prefix(root).map_err(|e| IdeError::internal(e.to_string()))?;
            let rel = ide_core::ipc_path::to_ipc(rel);
            let link = if kind == EntryKind::Symlink { Some(fs::read_link(&path)?) } else { None };
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as f64);
            result.insert(rel.clone(), Entry { kind, size: meta.len(), modified, link });
            progress.scanned += 1;
            progress.path = rel;
            emit(progress.clone());
        }
    }
    Ok(result)
}

fn hash(
    file: &mut dyn Read,
    cancel: &CancellationToken,
    progress: &mut DirectoryCompareProgress,
    emit: &impl Fn(DirectoryCompareProgress),
) -> IdeResult<gix::hash::ObjectId> {
    let mut hash = gix::hash::hasher(gix::hash::Kind::Sha256);
    let mut buffer = [0; 64 * 1024];
    loop {
        check(cancel)?;
        let len = file.read(&mut buffer)?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
        progress.bytes_read += len as f64;
        emit(progress.clone());
    }
    hash.try_finalize().map_err(|e| IdeError::internal(e.to_string()))
}

/// Modification times this close count as equal: FAT and some network filesystems store
/// them to the second or two, and copies may round them.
const TIMESTAMP_TOLERANCE_MS: f64 = 2000.0;

/// Text mode decodes both files; larger ones are compared by their bytes only.
const TEXT_COMPARE_LIMIT: u64 = crate::encoding::LARGE_FILE_THRESHOLD;

fn same_text(left: &Root, right: &Root, rel: &str, cancel: &CancellationToken) -> IdeResult<bool> {
    let decode = |root: &Root| -> IdeResult<Option<String>> {
        check(cancel)?;
        let (text, _, _, binary) = crate::encoding::decode_owned(root.read(rel)?);
        Ok((!binary).then(|| text.replace("\r\n", "\n").replace('\r', "\n")))
    };
    Ok(match decode(left)? {
        Some(a) => decode(right)?.is_some_and(|b| a == b),
        None => false,
    })
}

/// Content checks compare sizes before reading anything, then hash equal-sized files in
/// bounded, cancellable chunks; symlinks compare their link text and are never traversed.
/// Either side may be an archive (or a folder inside one), read without extracting it.
pub fn compare_directories(
    left: &Path,
    right: &Path,
    mode: DirectoryCompareMode,
    project: Option<&Path>,
    excludes: &[String],
    cancel: &CancellationToken,
    emit: impl Fn(DirectoryCompareProgress),
) -> IdeResult<Vec<DirectoryCompareEntry>> {
    check(cancel)?;
    let mut progress = DirectoryCompareProgress::default();
    emit(progress.clone());
    let (left, right) = (Root::of(left)?, Root::of(right)?);
    let l = scan(&left, project, excludes, cancel, &mut progress, &emit)?;
    let r = scan(&right, project, excludes, cancel, &mut progress, &emit)?;
    let mut paths: Vec<_> = l.keys().chain(r.keys()).cloned().collect();
    paths.sort();
    paths.dedup();
    progress.total = Some(paths.len() as u32);
    let mut rows = BTreeMap::new();
    for path in paths {
        check(cancel)?;
        progress.path.clone_from(&path);
        let status = match (l.get(&path), r.get(&path)) {
            (Some(_), None) => DirectoryCompareStatus::LeftOnly,
            (None, Some(_)) => DirectoryCompareStatus::RightOnly,
            (Some(a), Some(b)) => {
                let equal = a.kind == b.kind
                    && match a.kind {
                        EntryKind::Dir => true,
                        EntryKind::Symlink => a.link == b.link,
                        EntryKind::File => {
                            let same_bytes = |progress: &mut DirectoryCompareProgress| -> IdeResult<bool> {
                                Ok(a.size == b.size
                                    && left.with_reader(&path, |r| hash(r, cancel, progress, &emit))?
                                        == right.with_reader(&path, |r| hash(r, cancel, progress, &emit))?)
                            };
                            match mode {
                                DirectoryCompareMode::Content => same_bytes(&mut progress)?,
                                DirectoryCompareMode::Size => a.size == b.size,
                                DirectoryCompareMode::SizeAndTimestamp => {
                                    a.size == b.size
                                        && match (a.modified, b.modified) {
                                            (Some(x), Some(y)) => (x - y).abs() <= TIMESTAMP_TOLERANCE_MS,
                                            _ => false,
                                        }
                                }
                                DirectoryCompareMode::Text => {
                                    same_bytes(&mut progress)?
                                        || a.size.max(b.size) <= TEXT_COMPARE_LIMIT
                                            && same_text(&left, &right, &path, cancel)?
                                }
                            }
                        }
                    };
                if equal { DirectoryCompareStatus::Equal } else { DirectoryCompareStatus::Different }
            }
            _ => unreachable!(),
        };
        let (a, b) = (l.get(&path), r.get(&path));
        let link = |e: Option<&Entry>| e.and_then(|e| e.link.as_ref()).map(|p| p.to_string_lossy().into_owned());
        rows.insert(
            path.clone(),
            DirectoryCompareEntry {
                path: path.clone(),
                status,
                left_kind: a.map(|e| e.kind),
                right_kind: b.map(|e| e.kind),
                left_link: link(a),
                right_link: link(b),
                left_size: a.and_then(Entry::file_size),
                right_size: b.and_then(Entry::file_size),
                left_modified: a.and_then(|e| e.modified),
                right_modified: b.and_then(|e| e.modified),
            },
        );
        progress.compared += 1;
        emit(progress.clone());
    }
    let changed: Vec<_> =
        rows.values().filter(|r| r.status != DirectoryCompareStatus::Equal).map(|r| r.path.clone()).collect();
    for path in changed {
        for parent in Path::new(&path).ancestors().skip(1) {
            if let Some(row) = rows.get_mut(&ide_core::ipc_path::to_ipc(parent))
                && row.status == DirectoryCompareStatus::Equal
            {
                row.status = DirectoryCompareStatus::Different;
            }
        }
    }
    check(cancel)?;
    Ok(rows.into_values().collect())
}

/// Merges a subtree without following links inside the comparison roots. Existing files
/// require explicit overwrite; directory merges preserve destination-only entries.
pub fn copy_merge(
    from: &Path,
    to: &Path,
    overwrite: bool,
    project: Option<&Path>,
    excludes: &[String],
    roots: (&Path, &Path),
) -> IdeResult<()> {
    fn resolve(path: &Path) -> IdeResult<PathBuf> {
        if path.exists() {
            return Ok(ide_core::canonicalize(path)?);
        }
        let parent = path.parent().ok_or_else(|| IdeError::invalid("copy requires an absolute path"))?;
        Ok(resolve(parent)?.join(path.file_name().ok_or_else(|| IdeError::invalid("missing file name"))?))
    }
    if !from.is_absolute() || !to.is_absolute() {
        return Err(IdeError::invalid("copy requires absolute paths"));
    }
    if !from.starts_with(roots.0) || !to.starts_with(roots.1) {
        return Err(IdeError::invalid("copy paths must belong to the comparison roots"));
    }
    let source = resolve(from)?;
    let target = resolve(to)?;
    if source.starts_with(&target) || target.starts_with(&source) {
        return Err(IdeError::invalid("cannot copy overlapping paths"));
    }
    for parent in to.ancestors().skip(1) {
        // The user explicitly selected this root; aliases above it (e.g. /tmp
        // on macOS) are valid. Links inside the copied subtree are not followed.
        if to == roots.1 || parent == roots.1 {
            break;
        }
        if fs::symlink_metadata(parent).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(IdeError::invalid("cannot copy through a destination symlink"));
        }
    }
    let source_base = project.filter(|p| from.starts_with(p)).or(Some(roots.0));
    let target_base = project.filter(|p| to.starts_with(p)).or(Some(roots.1));
    let rules = Rules::new(from, source_base, excludes);
    let target_rules = Rules::new(to, target_base, excludes);
    // Find a conflict before writing anything, so declining to overwrite leaves the
    // destination untouched. Nothing below a missing destination can conflict.
    if !overwrite {
        let mut pending = vec![(from.to_path_buf(), to.to_path_buf())];
        while let Some((src, dst)) = pending.pop() {
            let meta = fs::symlink_metadata(&src)?;
            if rules.excluded(&src, meta.is_dir()) || target_rules.excluded(&dst, meta.is_dir()) {
                continue;
            }
            let Ok(existing) = fs::symlink_metadata(&dst) else { continue };
            if !(meta.is_dir() && existing.is_dir()) {
                return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, dst.display().to_string()).into());
            }
            for entry in fs::read_dir(&src)? {
                let entry = entry?;
                pending.push((entry.path(), dst.join(entry.file_name())));
            }
        }
    }
    let mut pending = vec![(from.to_path_buf(), to.to_path_buf())];
    while let Some((src, dst)) = pending.pop() {
        let meta = fs::symlink_metadata(&src)?;
        if rules.excluded(&src, meta.is_dir()) || target_rules.excluded(&dst, meta.is_dir()) {
            continue;
        }
        let existing = fs::symlink_metadata(&dst).ok();
        let merge = meta.is_dir() && existing.as_ref().is_some_and(|m| m.is_dir());
        if existing.is_some() && !merge && !overwrite {
            return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, dst.display().to_string()).into());
        }
        if meta.is_dir() {
            if existing.is_some() && !merge {
                crate::delete(&dst)?;
            }
            fs::create_dir_all(&dst)?;
            for entry in fs::read_dir(&src)? {
                let entry = entry?;
                pending.push((entry.path(), dst.join(entry.file_name())));
            }
        } else {
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent)?;
            }
            // Stage the complete file before touching its destination.
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let temp = dst.with_file_name(format!(".openidea-copy-{}-{id}", std::process::id()));
            let mut staged = false;
            let result: IdeResult<()> = (|| {
                #[cfg(windows)]
                if meta.file_type().is_symlink() {
                    use std::os::windows::fs::{FileTypeExt, symlink_dir, symlink_file};
                    let target = fs::read_link(&src)?;
                    if meta.file_type().is_symlink_dir() {
                        symlink_dir(target, &temp)?;
                    } else {
                        symlink_file(target, &temp)?;
                    }
                } else {
                    crate::copy(&src, &temp)?;
                }
                #[cfg(not(windows))]
                crate::copy(&src, &temp)?;
                staged = true;
                // Recheck after staging: another writer may have created the target.
                if fs::symlink_metadata(&dst).is_ok() {
                    if !overwrite {
                        return Err(
                            std::io::Error::new(std::io::ErrorKind::AlreadyExists, dst.display().to_string()).into()
                        );
                    }
                    crate::delete(&dst)?;
                }
                fs::rename(&temp, &dst)?;
                Ok(())
            })();
            if let Err(error) = &result
                && (staged || error.kind != ide_core::error::ErrorKind::AlreadyExists)
            {
                let _ = crate::delete_permanently(&temp);
            }
            result?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive_entry_path;
    use ide_core::error::ErrorKind;

    fn put(root: &Path, path: &str, content: &[u8]) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[test]
    fn reports_add_delete_modify_equal_binary_unicode_empty_and_type_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "子目录/仅左.txt", b"left");
        put(&right, "only-right", b"right");
        for (path, a, b) in [
            ("same", b"same".as_slice(), b"same".as_slice()),
            ("binary", &[0, 255, 10], &[0, 254, 10]),
            ("size", b"a", b"bb"),
            ("conflict", b"file", b""),
        ] {
            put(&left, path, a);
            if path == "conflict" {
                put(&right, "conflict/child", b"child");
            } else {
                put(&right, path, b);
            }
        }
        fs::create_dir(left.join("empty")).unwrap();
        fs::create_dir(right.join("empty")).unwrap();
        let rows = compare_directories(
            &left,
            &right,
            DirectoryCompareMode::Content,
            None,
            &[],
            &CancellationToken::new(),
            |_| {},
        )
        .unwrap();
        let status = |path| rows.iter().find(|r| r.path == path).unwrap().status;
        assert_eq!(status("same"), DirectoryCompareStatus::Equal);
        assert_eq!(status("empty"), DirectoryCompareStatus::Equal);
        for path in ["binary", "size", "conflict"] {
            assert_eq!(status(path), DirectoryCompareStatus::Different);
        }
        assert_eq!(status("子目录/仅左.txt"), DirectoryCompareStatus::LeftOnly);
        assert_eq!(status("only-right"), DirectoryCompareStatus::RightOnly);
        assert_eq!(status("conflict/child"), DirectoryCompareStatus::RightOnly);
    }

    #[test]
    fn reports_file_sizes_and_modification_times_per_side() {
        let tmp = tempfile::tempdir().unwrap();
        let (left, right) = (tmp.path().join("left"), tmp.path().join("right"));
        put(&left, "dir/file", b"four");
        put(&right, "dir/file", b"sixsix");
        put(&right, "only-right", b"");
        let rows = compare_directories(
            &left,
            &right,
            DirectoryCompareMode::Content,
            None,
            &[],
            &CancellationToken::new(),
            |_| {},
        )
        .unwrap();
        let row = |path| rows.iter().find(|r| r.path == path).unwrap();
        assert_eq!((row("dir/file").left_size, row("dir/file").right_size), (Some(4.0), Some(6.0)));
        assert_eq!((row("only-right").left_size, row("only-right").right_size), (None, Some(0.0)));
        assert_eq!((row("dir").left_size, row("dir").right_size), (None, None));
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as f64;
        let modified = row("dir/file").left_modified.unwrap();
        assert!((now - 60_000.0..=now + 60_000.0).contains(&modified), "{modified} vs {now}");
        assert!(row("only-right").left_modified.is_none() && row("only-right").right_modified.is_some());
    }

    #[test]
    fn applies_project_anchored_excludes_and_layered_ignores() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        for root in [&left, &right] {
            put(root, "nested/node_modules/x", b"ignored");
            put(root, "target/x", b"ignored");
            put(root, ".git/config", b"ignored");
            put(root, "generated/x", b"ignored");
            put(root, ".gitignore", b"*.log\n");
            put(root, "nested/debug.log", b"ignored");
            put(root, "kept", b"kept");
        }
        let excludes = ["**/node_modules", "**/target", "/left/generated", "/right/generated"].map(String::from);
        let rows = compare_directories(
            &left,
            &right,
            DirectoryCompareMode::Content,
            Some(tmp.path()),
            &excludes,
            &CancellationToken::new(),
            |_| {},
        )
        .unwrap();
        assert!(
            rows.iter()
                .all(|r| !["node_modules", "target", ".git/", "generated", ".log"].iter().any(|p| r.path.contains(p)))
        );
        assert!(rows.iter().any(|r| r.path == "kept"));
    }

    #[test]
    fn cancellation_stops_before_scan_during_scan_and_during_hashing() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "big", &vec![1; 1024 * 1024]);
        put(&right, "big", &vec![1; 1024 * 1024]);
        for phase in 0..3 {
            let cancel = CancellationToken::new();
            if phase == 0 {
                cancel.cancel();
            }
            let result = compare_directories(&left, &right, DirectoryCompareMode::Content, None, &[], &cancel, |p| {
                if phase == 1 && p.scanned > 0 || phase == 2 && p.bytes_read > 0.0 {
                    cancel.cancel();
                }
            });
            assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
        }
    }

    #[test]
    fn size_mismatches_are_not_hashed_and_directory_status_tracks_children() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "nested/file", b"a");
        put(&right, "nested/file", b"ab");
        let bytes = std::cell::Cell::new(0.0);
        let rows = compare_directories(
            &left,
            &right,
            DirectoryCompareMode::Content,
            None,
            &[],
            &CancellationToken::new(),
            |p| bytes.set(p.bytes_read),
        )
        .unwrap();
        assert_eq!(bytes.get(), 0.0);
        assert!(rows.iter().all(|r| r.status == DirectoryCompareStatus::Different));
    }

    #[test]
    fn compare_modes_decide_which_files_are_equal() {
        let tmp = tempfile::tempdir().unwrap();
        let (left, right) = (tmp.path().join("left"), tmp.path().join("right"));
        put(&left, "same-size", b"abc");
        put(&right, "same-size", b"xyz");
        put(&left, "nested/line-endings.txt", b"a\r\nb\r\n");
        put(&right, "nested/line-endings.txt", b"a\nb\n");
        put(&left, "bom.txt", "\u{feff}文本".as_bytes());
        put(&right, "bom.txt", "文本".as_bytes());
        put(&left, "binary", &[0, 1, 2, 0]);
        put(&right, "binary", &[0, 1, 3, 0]);
        put(&left, "only-left", b"x");
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        fs::File::options().write(true).open(right.join("same-size")).unwrap().set_modified(old).unwrap();
        let statuses = |mode| {
            let rows = compare_directories(&left, &right, mode, None, &[], &CancellationToken::new(), |_| {}).unwrap();
            ["same-size", "nested/line-endings.txt", "nested", "bom.txt", "binary", "only-left"]
                .map(|path| rows.iter().find(|r| r.path == path).unwrap().status)
        };
        use DirectoryCompareStatus::{Different as D, Equal as E, LeftOnly as L};
        assert_eq!(statuses(DirectoryCompareMode::Content), [D, D, D, D, D, L]);
        assert_eq!(statuses(DirectoryCompareMode::Text), [D, E, E, E, D, L]);
        assert_eq!(statuses(DirectoryCompareMode::Size), [E, D, D, D, E, L]);
        assert_eq!(statuses(DirectoryCompareMode::SizeAndTimestamp), [D, D, D, D, E, L]);
        let mode: DirectoryCompareMode = serde_json::from_str("\"sizeAndTimestamp\"").unwrap();
        assert_eq!(mode, DirectoryCompareMode::SizeAndTimestamp);
    }

    #[test]
    fn compares_archives_and_folders_inside_them_with_a_disk_folder() {
        use crate::archive::tests::{write_tar_gz, write_zip};
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join("old.jar"), tmp.path().join("new.zip"));
        write_zip(
            &old,
            &[("META-INF/MANIFEST.MF", "v1"), ("a/Same.java", "same"), ("a/Gone.java", "x"), ("crlf.txt", "a\r\n")],
        );
        write_zip(
            &new,
            &[("META-INF/MANIFEST.MF", "v2"), ("a/Same.java", "same"), ("b/New.java", "y"), ("crlf.txt", "a\n")],
        );
        let compare = |l: &Path, r: &Path, mode| {
            let rows = compare_directories(l, r, mode, None, &[], &CancellationToken::new(), |_| {}).unwrap();
            rows.into_iter().map(|r| (r.path, r.status)).collect::<BTreeMap<_, _>>()
        };
        use DirectoryCompareStatus::{Different as D, Equal as E, LeftOnly as L, RightOnly as R};
        let rows = compare(&old, &new, DirectoryCompareMode::Content);
        assert_eq!(rows["META-INF/MANIFEST.MF"], D);
        assert_eq!(rows["META-INF"], D);
        assert_eq!(rows["a/Same.java"], E);
        assert_eq!(rows["a/Gone.java"], L);
        assert_eq!(rows["b"], R);
        assert_eq!(rows["crlf.txt"], D);
        assert_eq!(compare(&old, &new, DirectoryCompareMode::Text)["crlf.txt"], E);
        // `x.jar!` and a folder inside an archive work as roots too.
        let inner =
            compare(&archive_entry_path(&old, "a"), &archive_entry_path(&new, "a"), DirectoryCompareMode::Content);
        assert_eq!(inner, BTreeMap::from([("Gone.java".into(), L), ("Same.java".into(), E)]));
        // An archive against its extracted contents on disk.
        let disk = tmp.path().join("extracted");
        put(&disk, "META-INF/MANIFEST.MF", b"v1");
        put(&disk, "a/Same.java", b"same");
        put(&disk, "a/Gone.java", b"x");
        put(&disk, "crlf.txt", b"a\r\n");
        let rows = compare(&crate::archive_root(&old), &disk, DirectoryCompareMode::Content);
        assert!(rows.values().all(|s| *s == E), "{rows:?}");
        // Gzip'd tars are archives as well.
        let tgz = tmp.path().join("pkg.tar.gz");
        write_tar_gz(&tgz, &[("pkg/src/lib.zig", "pub fn a() {}"), ("pkg/build.zig", "x")]);
        let zip = tmp.path().join("pkg.zip");
        write_zip(&zip, &[("pkg/src/lib.zig", "pub fn b() {}"), ("pkg/build.zig", "x")]);
        let rows = compare(&tgz, &zip, DirectoryCompareMode::Content);
        assert_eq!((rows["pkg/src/lib.zig"], rows["pkg/build.zig"]), (D, E));
        assert!(is_archive_comparison_root(&old) && is_archive_comparison_root(&archive_entry_path(&old, "a")));
        assert!(!is_archive_comparison_root(&disk));
    }

    #[test]
    fn archive_entries_report_their_own_sizes_and_timestamps() {
        let tmp = tempfile::tempdir().unwrap();
        let jar = tmp.path().join("x.jar");
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        let time = zip::DateTime::from_date_and_time(2024, 2, 29, 13, 45, 10).unwrap();
        w.start_file("dir/f.txt", zip::write::SimpleFileOptions::default().last_modified_time(time)).unwrap();
        std::io::Write::write_all(&mut w, b"hello").unwrap();
        w.finish().unwrap();
        let rows = compare_directories(
            &jar,
            &jar,
            DirectoryCompareMode::SizeAndTimestamp,
            None,
            &[],
            &CancellationToken::new(),
            |_| {},
        )
        .unwrap();
        let row = rows.iter().find(|r| r.path == "dir/f.txt").unwrap();
        assert_eq!(row.status, DirectoryCompareStatus::Equal);
        assert_eq!(row.left_size, Some(5.0));
        // 2024-02-29T13:45:10Z
        assert_eq!(row.left_modified, Some(1_709_214_310_000.0));
    }

    #[test]
    fn merges_copies_with_explicit_overwrite_and_keeps_destination_only_files() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "file", b"new");
        put(&left, "target/ignored", b"ignored");
        put(&right, "file", b"old");
        put(&right, "keep", b"keep");
        assert_eq!(
            copy_merge(&left, &right, false, None, &["target".into()], (&left, &right)).unwrap_err().kind,
            ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(right.join("file")).unwrap(), b"old");
        copy_merge(&left, &right, true, None, &["target".into()], (&left, &right)).unwrap();
        assert_eq!(fs::read(right.join("file")).unwrap(), b"new");
        assert_eq!(fs::read(right.join("keep")).unwrap(), b"keep");
        assert!(!right.join("target").exists());
        for (from, to) in [(&left, left.clone()), (&left, left.join("child")), (&right, tmp.path().to_path_buf())] {
            assert_eq!(
                copy_merge(from, &to, true, None, &[], (tmp.path(), tmp.path())).unwrap_err().kind,
                ErrorKind::InvalidInput
            );
        }
    }

    #[test]
    fn a_declined_overwrite_writes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "merge/a-clash.txt", b"source");
        put(&left, "merge/z-new.txt", b"source only");
        put(&left, "merge/deep/new.txt", b"new");
        put(&right, "merge/a-clash.txt", b"destination");
        let error =
            copy_merge(&left.join("merge"), &right.join("merge"), false, None, &[], (&left, &right)).unwrap_err();
        assert_eq!(error.kind, ErrorKind::AlreadyExists);
        assert_eq!(fs::read(right.join("merge/a-clash.txt")).unwrap(), b"destination");
        assert!(!right.join("merge/z-new.txt").exists());
        assert!(!right.join("merge/deep").exists());
    }

    #[test]
    fn subtree_copy_keeps_excludes_anchored_to_each_comparison_root() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "sub/build/keep", b"included below sub");
        put(&left, "sub/protected", b"do not overwrite");
        put(&right, "sub/protected", b"keep destination");
        put(&right, ".gitignore", b"sub/protected\n");
        copy_merge(&left.join("sub"), &right.join("sub"), true, None, &["/build".into()], (&left, &right)).unwrap();
        assert_eq!(fs::read(right.join("sub/build/keep")).unwrap(), b"included below sub");
        assert_eq!(fs::read(right.join("sub/protected")).unwrap(), b"keep destination");
    }

    #[test]
    fn confirmed_copy_replaces_file_directory_type_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        put(&left, "file", b"file");
        put(&right, "file/child", b"old directory");
        put(&left, "tree/child", b"new directory");
        put(&right, "tree", b"old file");
        for path in ["file", "tree"] {
            copy_merge(&left.join(path), &right.join(path), true, None, &[], (&left, &right)).unwrap();
        }
        assert_eq!(fs::read(right.join("file")).unwrap(), b"file");
        assert_eq!(fs::read(right.join("tree/child")).unwrap(), b"new directory");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_compare_link_text_and_are_not_followed_when_copying() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        fs::create_dir(&left).unwrap();
        fs::create_dir(&right).unwrap();
        symlink(".", left.join("loop")).unwrap();
        symlink("missing", right.join("loop")).unwrap();
        let rows = compare_directories(
            &left,
            &right,
            DirectoryCompareMode::Content,
            None,
            &[],
            &CancellationToken::new(),
            |_| {},
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, DirectoryCompareStatus::Different);
        copy_merge(&left.join("loop"), &right.join("copied"), false, None, &[], (&left, &right)).unwrap();
        assert_eq!(fs::read_link(right.join("copied")).unwrap(), PathBuf::from("."));
        symlink(&right, tmp.path().join("alias")).unwrap();
        assert_eq!(
            copy_merge(&left.join("loop"), &tmp.path().join("alias/new"), true, None, &[], (tmp.path(), tmp.path()))
                .unwrap_err()
                .kind,
            ErrorKind::InvalidInput
        );
    }
}

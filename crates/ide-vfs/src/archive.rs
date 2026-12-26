//! Read-only browsing of zip archives (jar, zip, war…) and tars, plain or
//! gzip'd (Zig keeps its fetched packages as `.tar.gz` blobs, Helm its charts as
//! `.tgz`), IDEA's `jar://` file system:
//! `<archive>!` is the archive's root and `<archive>!/<entry>` an entry inside
//! it. Listing and reading go through a small cache of parsed central
//! directories, refreshed when the archive changes on disk.

use crate::{EntryKind, FileEntry, mtime_ms, natural_cmp};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::SystemTime;

/// File extensions browsed as zip archives: IDEA's, and the zip-based packages of
/// Python (`whl`) and .NET (`nupkg`).
pub const ARCHIVE_EXTENSIONS: &[&str] = &["jar", "zip", "war", "ear", "aar", "srcjar", "apk", "egg", "whl", "nupkg"];

/// Separator between the archive and the entry path (`/jdk/lib/src.zip!/java.base/…`).
pub const ARCHIVE_SEPARATOR: char = '!';

/// Parsed archives kept open.
const CACHE_SIZE: usize = 8;

/// Whether `path` names a file browsed as an archive: a zip extension, or a
/// tar (`x.tar`, `x.tar.gz`, `x.tgz`).
pub fn is_archive_file(path: &Path) -> bool {
    if tar_kind(path).is_some() {
        return true;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ARCHIVE_EXTENSIONS.iter().any(|a| a.eq_ignore_ascii_case(e)))
}

#[derive(Clone, Copy)]
enum TarKind {
    Plain,
    Gzip,
}

fn tar_kind(path: &Path) -> Option<TarKind> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        Some(TarKind::Gzip)
    } else if name.ends_with(".tar") {
        Some(TarKind::Plain)
    } else {
        None
    }
}

/// The tar stream of `file`, decompressed when gzip'd.
fn tar_archive<'a>(kind: TarKind, file: impl Read + 'a) -> tar::Archive<Box<dyn Read + 'a>> {
    let reader: Box<dyn Read + 'a> = match kind {
        TarKind::Plain => Box::new(file),
        TarKind::Gzip => Box::new(flate2::read::GzDecoder::new(file)),
    };
    tar::Archive::new(reader)
}

/// `(archive, entry)` for `<archive>!` (entry `""`) or `<archive>!/<entry>`;
/// `None` for ordinary paths. The entry is `/`-separated without leading or trailing `/`.
pub fn split_archive_path(path: &Path) -> Option<(PathBuf, String)> {
    let s = path.to_str()?;
    for (i, _) in s.match_indices(ARCHIVE_SEPARATOR) {
        let rest = &s[i + 1..];
        if !(rest.is_empty() || rest.starts_with(['/', '\\'])) {
            continue;
        }
        let archive = Path::new(&s[..i]);
        if is_archive_file(archive) {
            let entry = rest.replace('\\', "/");
            return Some((archive.to_path_buf(), entry.trim_matches('/').to_owned()));
        }
    }
    None
}

/// Whether `path` lies inside an archive (`<archive>!…`).
pub fn is_archive_path(path: &Path) -> bool {
    split_archive_path(path).is_some()
}

/// The root of `archive` as a browsable folder: `<archive>!`.
pub fn archive_root(archive: &Path) -> PathBuf {
    let mut s = archive.as_os_str().to_owned();
    s.push("!");
    PathBuf::from(s)
}

/// `<archive>!/<entry>` (the root for an empty entry).
pub fn archive_entry_path(archive: &Path, entry: &str) -> PathBuf {
    let entry = entry.trim_matches('/');
    if entry.is_empty() {
        return archive_root(archive);
    }
    let mut s = archive.as_os_str().to_owned();
    s.push("!/");
    s.push(entry);
    PathBuf::from(s)
}

struct Node {
    dir: bool,
    size: u64,
    /// The entry's own modification time (ms since the epoch), when the archive records one.
    modified: Option<f64>,
    /// Index in the zip's central directory (`None` for implicit directories).
    index: Option<usize>,
    children: Vec<String>,
}

struct Archive {
    stamp: Stamp,
    mtime_ms: f64,
    /// Entry path (`""` = root) → node.
    nodes: HashMap<String, Node>,
    contents: Contents,
}

/// Where entry contents come from: a random-access zip, or a tar that is
/// re-scanned per read (package tarballs are small).
enum Contents {
    Zip(Mutex<Zip>),
    Tar(TarKind, Mutex<File>),
}

pub(crate) type Zip = zip::ZipArchive<BufReader<File>>;

/// Buffered, as a zip's directory is read field by field, and no more than an entry's header
/// takes: listing the entries seeks to each one's, which drops the rest of the buffer.
pub(crate) fn open_zip(file: File) -> zip::result::ZipResult<Zip> {
    Zip::new(BufReader::with_capacity(512, file))
}

/// Most recently used first.
type Cache = Vec<(PathBuf, Arc<Archive>)>;

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

type Stamp = (Option<SystemTime>, u64);
type Opened = Arc<OnceLock<IdeResult<Arc<Archive>>>>;

/// Archives being parsed: restoring several expanded folders of one asks for it from as many
/// threads, which share the result.
static OPENING: Mutex<Vec<(PathBuf, Stamp, Opened)>> = Mutex::new(Vec::new());

fn zip_error(archive: &Path, e: zip::result::ZipError) -> IdeError {
    match e {
        zip::result::ZipError::Io(e) => e.into(),
        zip::result::ZipError::FileNotFound => IdeError::not_found(format!("entry not found in {}", archive.display())),
        e => IdeError::invalid(format!("{}: {e}", archive.display())),
    }
}

/// Normalises a zip entry name: `/`-separated, no leading `/` or `./`, no trailing `/`.
fn clean_name(name: &str) -> Option<String> {
    let mut clean = String::with_capacity(name.len());
    for part in name.split(['/', '\\']).filter(|p| !p.is_empty() && *p != ".") {
        if part == ".." {
            return None;
        }
        if !clean.is_empty() {
            clean.push('/');
        }
        clean.push_str(part);
    }
    (!clean.is_empty()).then_some(clean)
}

fn parent_of(name: &str) -> (&str, &str) {
    match name.rfind('/') {
        Some(i) => (&name[..i], &name[i + 1..]),
        None => ("", name),
    }
}

impl Archive {
    fn open(path: &Path, stamp: Stamp, mtime_ms: f64) -> IdeResult<Self> {
        let file = File::open(path)?;
        let (nodes, contents) = if let Some(kind) = tar_kind(path) {
            (tar_nodes(kind, &file)?, Contents::Tar(kind, Mutex::new(file)))
        } else {
            let mut zip = open_zip(file).map_err(|e| zip_error(path, e))?;
            let nodes = zip_nodes(&mut zip, None)?;
            (nodes, Contents::Zip(Mutex::new(zip)))
        };
        Ok(Self { stamp, mtime_ms, nodes, contents })
    }
}

/// The directory tree of a zip, with each entry's central-directory index.
fn zip_nodes(zip: &mut Zip, cancel: Option<&ide_core::CancellationToken>) -> IdeResult<HashMap<String, Node>> {
    let mut nodes: HashMap<String, Node> =
        if cancel.is_some() { HashMap::new() } else { HashMap::with_capacity(zip.len()) };
    nodes.insert(String::new(), Node { dir: true, size: 0, modified: None, index: None, children: Vec::new() });
    let mut name_bytes = 0usize;
    for i in 0..zip.len() {
        if cancel.is_some_and(|c| c.is_cancelled()) {
            return Err(IdeError::cancelled());
        }
        let Ok(file) = zip.by_index_raw(i) else { continue };
        let Ok(name) = file.name() else { continue };
        let Some(name) = clean_name(&name) else { continue };
        // Content search must bound central-directory expansion too: each
        // implicit parent becomes a node in the normalized browsing tree.
        if cancel.is_some() {
            name_bytes = name_bytes.saturating_add(name.len());
            if name.len() > 4096
                || name.split('/').count() > 128
                || name_bytes > 16 * 1024 * 1024
                || nodes.len() > 200_000
            {
                return Err(IdeError::invalid("library archive directory exceeds search bounds"));
            }
        }
        let (dir, size) = (file.is_dir(), file.size());
        let modified = file
            .last_modified()
            .map(|t| dos_time_ms(t.year().into(), t.month().into(), t.day().into(), t.hour(), t.minute(), t.second()));
        drop(file);
        add_entry(&mut nodes, name, i, dir, size, modified);
    }
    Ok(nodes)
}

/// The folders of the tree `zip_nodes` builds. An entry's own header is read, to leave out the
/// damaged ones as it does, only when the entry would add a folder.
pub(crate) fn zip_folders(zip: &mut Zip) -> HashSet<String> {
    let mut folders = HashSet::new();
    for i in 0..zip.len() {
        let Ok(file) = zip.by_index_data(i) else { continue };
        let Ok(name) = file.name() else { continue };
        let Some(name) = clean_name(&name) else { continue };
        let is_dir = file.is_dir();
        let mut dir = if is_dir { name.as_str() } else { parent_of(&name).0 };
        // A known folder's parents are known too.
        if dir.is_empty() || folders.contains(dir) || zip.by_index_raw(i).is_err() {
            continue;
        }
        while !dir.is_empty() && folders.insert(dir.to_owned()) {
            dir = parent_of(dir).0;
        }
    }
    folders
}

/// The directory tree of a tar, with each entry's ordinal position.
/// Entries are re-read by streaming the (decompressed) tar again.
fn tar_nodes(kind: TarKind, file: &File) -> IdeResult<HashMap<String, Node>> {
    let mut nodes: HashMap<String, Node> = HashMap::new();
    nodes.insert(String::new(), Node { dir: true, size: 0, modified: None, index: None, children: Vec::new() });
    let mut tar = tar_archive(kind, file);
    for (i, entry) in tar.entries()?.enumerate() {
        let Ok(entry) = entry else { break };
        let Ok(name) = entry.path().map(|p| p.to_string_lossy().into_owned()) else { continue };
        let Some(name) = clean_name(&name) else { continue };
        let (dir, size) = match entry.header().entry_type().is_dir() {
            true => (true, 0),
            false => (false, entry.header().size().unwrap_or_default()),
        };
        let modified = entry.header().mtime().ok().map(|s| s as f64 * 1000.0);
        add_entry(&mut nodes, name, i, dir, size, modified);
    }
    Ok(nodes)
}

/// A zip's MS-DOS timestamp (no time zone) as milliseconds since the epoch, read as UTC:
/// what matters is comparing two entries' times, which share the convention.
fn dos_time_ms(year: i64, month: i64, day: i64, hour: u8, minute: u8, second: u8) -> f64 {
    // Days from civil (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let seconds = days * 86_400 + i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    seconds as f64 * 1000.0
}

fn add_entry(
    nodes: &mut HashMap<String, Node>,
    name: String,
    index: usize,
    dir: bool,
    size: u64,
    modified: Option<f64>,
) {
    if let Some(node) = nodes.get_mut(&name) {
        // Named twice, or first implied by a file below it.
        node.dir |= dir;
        node.index = Some(index);
        node.size = if node.dir { 0 } else { size };
        node.modified = modified;
        return;
    }
    let mut child = name.as_str();
    loop {
        let (parent, base) = parent_of(child);
        if let Some(folder) = nodes.get_mut(parent) {
            folder.dir = true;
            folder.children.push(base.to_owned());
            break;
        }
        let children = vec![base.to_owned()];
        nodes.insert(parent.to_owned(), Node { dir: true, size: 0, modified: None, index: None, children });
        child = parent;
    }
    let size = if dir { 0 } else { size };
    nodes.insert(name, Node { dir, size, modified, index: Some(index), children: Vec::new() });
}

/// The parsed archive at `path`, from the cache unless it changed on disk.
fn archive(path: &Path) -> IdeResult<Arc<Archive>> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(IdeError::invalid(format!("{} is not an archive", path.display())));
    }
    let stamp = (meta.modified().ok(), meta.len());
    if let Some(hit) = cached(path, stamp) {
        return Ok(hit);
    }
    let opening = {
        let mut opening = OPENING.lock();
        match opening.iter().find(|(p, s, _)| p == path && *s == stamp) {
            Some((_, _, running)) => running.clone(),
            None => {
                let new = Opened::default();
                opening.push((path.to_path_buf(), stamp, new.clone()));
                new
            }
        }
    };
    let result = opening.get_or_init(|| {
        // Opened between the two looks.
        if let Some(hit) = cached(path, stamp) {
            return Ok(hit);
        }
        let parsed = Arc::new(Archive::open(path, stamp, mtime_ms(&meta))?);
        let mut cache = CACHE.lock();
        cache.retain(|(p, _)| p != path);
        cache.insert(0, (path.to_path_buf(), parsed.clone()));
        cache.truncate(CACHE_SIZE);
        Ok(parsed)
    });
    OPENING.lock().retain(|(_, _, running)| !Arc::ptr_eq(running, &opening));
    result.clone()
}

fn cached(path: &Path, stamp: Stamp) -> Option<Arc<Archive>> {
    let mut cache = CACHE.lock();
    let i = cache.iter().position(|(p, a)| p == path && a.stamp == stamp)?;
    let hit = cache.remove(i);
    let a = hit.1.clone();
    cache.insert(0, hit);
    Some(a)
}

/// The file entries of an archive (`/`-separated), read from its central directory (a tar's
/// headers) without the browsing cache: listing every library archive for search must not evict
/// the archives being browsed.
pub fn archive_file_names(path: &Path) -> IdeResult<Vec<String>> {
    let file = File::open(path)?;
    let nodes = match tar_kind(path) {
        Some(kind) => tar_nodes(kind, &file)?,
        None => zip_nodes(&mut open_zip(file).map_err(|e| zip_error(path, e))?, None)?,
    };
    Ok(nodes.into_iter().filter(|(_, n)| !n.dir).map(|(name, _)| name).collect())
}

/// Visit files of a zip-based library archive once, without extracting them or
/// evicting the browsing cache. Names and duplicate-entry resolution are exactly
/// those used by the read-only archive editor. The visitor may return false to stop;
/// None means the central directory exceeded the caller's entry budget.
/// The caller bounds uncompressed bytes read from each entry.
pub fn visit_zip_entries(
    path: &Path,
    max_entries: usize,
    cancel: &ide_core::CancellationToken,
    accepts: impl Fn(&str) -> bool,
    mut visit: impl FnMut(&str, u64, &mut dyn Read) -> bool,
) -> IdeResult<Option<usize>> {
    let mut zip = open_zip(File::open(path)?).map_err(|e| zip_error(path, e))?;
    let count = zip.len();
    if count > max_entries {
        return Ok(None);
    }
    let nodes = zip_nodes(&mut zip, Some(cancel))?;
    let mut files: Vec<_> = nodes.into_iter().filter(|(_, n)| !n.dir).collect();
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    for (name, node) in files {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !accepts(&name) {
            continue;
        }
        let Some(index) = node.index else { continue };
        let mut entry = zip.by_index(index).map_err(|e| zip_error(path, e))?;
        let size = entry.size();
        if !visit(&name, size, &mut entry) {
            break;
        }
    }
    Ok(Some(count))
}

/// Lists one folder of an archive (`dir` = `""` for its root): directories
/// first, then files, in natural order. Entries are never ignored or excluded.
pub fn read_archive_dir(archive_path: &Path, dir: &str) -> IdeResult<Vec<FileEntry>> {
    let a = archive(archive_path)?;
    let dir = dir.trim_matches('/');
    let node = a
        .nodes
        .get(dir)
        .ok_or_else(|| IdeError::not_found(format!("{dir} not found in {}", archive_path.display())))?;
    if !node.dir {
        return Err(IdeError::invalid(format!("{dir} is not a directory")));
    }
    let mut entries: Vec<FileEntry> = node
        .children
        .iter()
        .filter_map(|name| {
            let full = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
            let child = a.nodes.get(&full)?;
            Some(FileEntry {
                name: name.clone(),
                path: archive_entry_path(archive_path, &full).into(),
                kind: if child.dir { EntryKind::Dir } else { EntryKind::File },
                size: child.size,
                mtime_ms: a.mtime_ms,
                ignored: false,
                excluded: false,
                hidden: name.starts_with('.'),
                target_kind: None,
            })
        })
        .collect();
    entries.sort_by(|a, b| {
        let (da, db) = (a.kind == EntryKind::Dir, b.kind == EntryKind::Dir);
        db.cmp(&da).then_with(|| natural_cmp(&a.name, &b.name))
    });
    Ok(entries)
}

/// One entry below a folder of an archive, for Compare Directories.
pub(crate) struct TreeEntry {
    /// Relative to the listed folder, `/`-separated.
    pub path: String,
    pub dir: bool,
    pub size: u64,
    pub modified: Option<f64>,
}

/// Every entry below `dir` of an archive (`""` = its root), in no particular order.
pub(crate) fn archive_tree(archive_path: &Path, dir: &str) -> IdeResult<Vec<TreeEntry>> {
    let a = archive(archive_path)?;
    let dir = dir.trim_matches('/');
    match a.nodes.get(dir) {
        Some(node) if node.dir => {}
        Some(_) => return Err(IdeError::invalid(format!("{dir} is not a directory"))),
        None => return Err(IdeError::not_found(format!("{dir} not found in {}", archive_path.display()))),
    }
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    Ok(a.nodes
        .iter()
        .filter_map(|(name, node)| {
            let path = name.strip_prefix(&prefix).filter(|p| !p.is_empty() && !name.is_empty())?;
            Some(TreeEntry { path: path.to_owned(), dir: node.dir, size: node.size, modified: node.modified })
        })
        .collect())
}

/// Uncompressed size of an archive entry.
pub(crate) fn entry_size(archive_path: &Path, entry: &str) -> IdeResult<(u64, f64)> {
    let a = archive(archive_path)?;
    let node = a
        .nodes
        .get(entry)
        .ok_or_else(|| IdeError::not_found(format!("{entry} not found in {}", archive_path.display())))?;
    if node.dir {
        return Err(IdeError::invalid(format!("{entry} is a directory")));
    }
    Ok((node.size, a.mtime_ms))
}

/// The contents of a file inside an archive, and the archive's mtime (ms).
pub fn read_archive_entry(archive_path: &Path, entry: &str) -> IdeResult<(Vec<u8>, f64)> {
    let max = crate::MAX_OPEN_SIZE;
    let (bytes, mtime) = with_archive_entry(archive_path, entry, |reader, size| {
        let mut bytes = Vec::with_capacity(size.min(max) as usize);
        reader.take(max + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > max {
            return Err(IdeError::invalid(format!("{entry} exceeds maximum size ({max} bytes)")));
        }
        Ok(bytes)
    })?;
    Ok((bytes, mtime))
}

/// Streams an archive entry's uncompressed bytes to `f` (with the entry's size), without
/// holding the whole entry in memory; returns `f`'s result and the archive's mtime.
pub(crate) fn with_archive_entry<R>(
    archive_path: &Path,
    entry: &str,
    f: impl FnOnce(&mut dyn Read, u64) -> IdeResult<R>,
) -> IdeResult<(R, f64)> {
    let a = archive(archive_path)?;
    let index = match a.nodes.get(entry) {
        Some(Node { dir: false, index: Some(i), .. }) => *i,
        Some(_) => return Err(IdeError::invalid(format!("{entry} is a directory"))),
        None => return Err(IdeError::not_found(format!("{entry} not found in {}", archive_path.display()))),
    };
    let result = match &a.contents {
        Contents::Zip(zip) => {
            let mut zip = zip.lock();
            let mut file = zip.by_index(index).map_err(|e| zip_error(archive_path, e))?;
            let size = file.size();
            f(&mut file, size)?
        }
        Contents::Tar(kind, file) => {
            let mut file = file.lock();
            file.seek(std::io::SeekFrom::Start(0))?;
            let mut tar = tar_archive(*kind, &mut *file);
            let Some(entry) = tar.entries()?.nth(index) else {
                return Err(IdeError::not_found(format!("{entry} not found in {}", archive_path.display())));
            };
            let mut entry = entry.map_err(|e| IdeError::invalid(format!("{}: {e}", archive_path.display())))?;
            let size = entry.header().size().unwrap_or_default();
            f(&mut entry, size)?
        }
    };
    Ok((result, a.mtime_ms))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;

    /// Writes a zip with `files` (`name` ending in `/` = explicit directory entry).
    pub(crate) fn write_zip(path: &Path, files: &[(&str, &str)]) {
        let mut w = zip::ZipWriter::new(File::create(path).unwrap());
        let opts = zip::write::SimpleFileOptions::default();
        for (name, text) in files {
            if name.ends_with('/') {
                w.add_directory(*name, opts).unwrap();
            } else {
                w.start_file(*name, opts).unwrap();
                w.write_all(text.as_bytes()).unwrap();
            }
        }
        w.finish().unwrap();
    }

    /// Writes a gzip'd tar with `files`, the layout of the Zig package cache blobs.
    pub(crate) fn write_tar_gz(path: &Path, files: &[(&str, &str)]) {
        let enc = flate2::write::GzEncoder::new(File::create(path).unwrap(), flate2::Compression::default());
        let mut b = tar::Builder::new(enc);
        for (name, text) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(text.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            b.append_data(&mut header, name, text.as_bytes()).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap();
    }

    #[test]
    fn splits_archive_paths() {
        assert_eq!(split_archive_path(Path::new("/a/b.txt")), None);
        assert_eq!(split_archive_path(Path::new("/a/x!/y")), None, "not an archive extension");
        assert_eq!(split_archive_path(Path::new("/a/s.zip!")), Some((PathBuf::from("/a/s.zip"), String::new())));
        assert_eq!(
            split_archive_path(Path::new("/a/lib.JAR!/org/x/A.java")),
            Some((PathBuf::from("/a/lib.JAR"), "org/x/A.java".into()))
        );
        assert_eq!(split_archive_path(Path::new("/a/s.zip!/dir/")), Some((PathBuf::from("/a/s.zip"), "dir".into())));
        assert_eq!(archive_entry_path(Path::new("/a/s.zip"), "x/y.java"), PathBuf::from("/a/s.zip!/x/y.java"));
        assert_eq!(archive_entry_path(Path::new("/a/s.zip"), ""), PathBuf::from("/a/s.zip!"));
        assert!(is_archive_path(Path::new("/a/s.zip!/x")));
    }

    #[test]
    fn lists_and_reads_entries_with_implicit_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("src.zip");
        write_zip(
            &zip,
            &[
                ("java.base/java/lang/String.java", "class String {}"),
                ("java.base/java/lang/Object.java", "class Object {}"),
                ("java.base/java/util/", ""),
                ("java.base/module-info.java", "module java.base {}"),
                ("README", "hi"),
                ("../evil", "x"),
            ],
        );
        let names = |dir: &str| -> Vec<(String, EntryKind)> {
            read_archive_dir(&zip, dir).unwrap().into_iter().map(|e| (e.name, e.kind)).collect()
        };
        assert_eq!(names(""), vec![("java.base".into(), EntryKind::Dir), ("README".into(), EntryKind::File)]);
        assert_eq!(
            names("java.base"),
            vec![("java".into(), EntryKind::Dir), ("module-info.java".into(), EntryKind::File)]
        );
        assert_eq!(names("java.base/java"), vec![("lang".into(), EntryKind::Dir), ("util".into(), EntryKind::Dir)]);
        let lang = read_archive_dir(&zip, "java.base/java/lang").unwrap();
        assert_eq!(lang.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["Object.java", "String.java"]);
        assert_eq!(*lang[1].path, *archive_entry_path(&zip, "java.base/java/lang/String.java"));
        assert!(names("java.base/java/util").is_empty());
        assert_eq!(read_archive_entry(&zip, "java.base/java/lang/String.java").unwrap().0, b"class String {}");
        assert_eq!(read_archive_entry(&zip, "missing").unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
        assert!(read_archive_entry(&zip, "java.base").is_err());
        assert!(read_archive_dir(&zip, "README").is_err());

        // A rewritten archive is re-read.
        write_zip(&zip, &[("only.txt", "1")]);
        let f = File::options().write(true).open(&zip).unwrap();
        f.set_modified(SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(names(""), vec![("only.txt".into(), EntryKind::File)]);
    }

    #[test]
    fn an_entry_with_a_damaged_header_is_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        let jar = tmp.path().join("damaged.jar");
        write_zip(&jar, &[("A.txt", "first"), ("a.txt", "second"), ("dir/b.txt", "third")]);
        let mut bytes = std::fs::read(&jar).unwrap();
        // The first entry's own header; the central directory still names it.
        bytes[0] = b'X';
        std::fs::write(&jar, bytes).unwrap();
        let names: Vec<_> = read_archive_dir(&jar, "").unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["dir", "a.txt"]);
        assert_eq!(read_archive_entry(&jar, "a.txt").unwrap().0, b"second");
        let mut files = archive_file_names(&jar).unwrap();
        files.sort();
        assert_eq!(files, ["a.txt", "dir/b.txt"]);
    }

    #[test]
    fn search_visitor_matches_buffered_archive_browsing() {
        let tmp = tempfile::tempdir().unwrap();
        let jar = tmp.path().join("search.jar");
        write_zip(
            &jar,
            &[
                ("damaged.txt", "bad"),
                ("pkg/Same.txt", "first"),
                ("pkg/./Same.txt", "last"),
                ("pkg/Other.txt", "other"),
            ],
        );
        let mut bytes = std::fs::read(&jar).unwrap();
        bytes[0] = b'X';
        std::fs::write(&jar, bytes).unwrap();
        let opened = archive(&jar).unwrap();
        let cancel = ide_core::CancellationToken::new();
        let mut matches = Vec::new();
        let count = visit_zip_entries(
            &jar,
            10,
            &cancel,
            |_| true,
            |name, size, reader| {
                let mut contents = Vec::new();
                reader.read_to_end(&mut contents).unwrap();
                assert_eq!(contents.len() as u64, size);
                assert_eq!(contents, read_archive_entry(&jar, name).unwrap().0);
                matches.push((name.to_owned(), contents));
                true
            },
        )
        .unwrap();
        assert_eq!(count, Some(4));
        assert_eq!(
            matches,
            [("pkg/Other.txt".to_owned(), b"other".to_vec()), ("pkg/Same.txt".to_owned(), b"last".to_vec())]
        );
        assert!(Arc::ptr_eq(&opened, &archive(&jar).unwrap()));
        assert_eq!(visit_zip_entries(&jar, 1, &cancel, |_| true, |_, _, _| panic!("over budget")).unwrap(), None);
        cancel.cancel();
        assert_eq!(
            visit_zip_entries(&jar, 10, &cancel, |_| true, |_, _, _| panic!("cancelled")).unwrap_err().kind,
            ide_core::error::ErrorKind::Cancelled
        );
    }

    #[test]
    fn threads_asking_for_a_closed_archive_open_it_once() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("src.zip");
        let names: Vec<String> = (0..5000).map(|i| format!("java.base/p{}/C{i}.java", i % 50)).collect();
        write_zip(&zip, &names.iter().map(|n| (n.as_str(), "")).collect::<Vec<_>>());
        let start = std::sync::Barrier::new(8);
        let opened: Vec<Arc<Archive>> = std::thread::scope(|s| {
            let open = || {
                start.wait();
                archive(&zip).unwrap()
            };
            let threads: Vec<_> = (0..8).map(|_| s.spawn(open)).collect();
            threads.into_iter().map(|t| t.join().unwrap()).collect()
        });
        assert!(opened.iter().all(|a| Arc::ptr_eq(a, &opened[0])));
        let opening = || OPENING.lock().iter().filter(|(p, _, _)| *p == zip).count();
        assert_eq!(opening(), 0);

        // A failure is shared too, and the next one to ask tries again.
        std::fs::write(&zip, "not a zip").unwrap();
        let meta = std::fs::metadata(&zip).unwrap();
        let stamp = (meta.modified().ok(), meta.len());
        let running = |stamp: Stamp, message: &str| {
            let failed = Opened::default();
            assert!(failed.set(Err(IdeError::invalid(message))).is_ok());
            OPENING.lock().push((zip.clone(), stamp, failed));
        };
        running((stamp.0, stamp.1 + 1), "of the file before it was replaced");
        running(stamp, "shared");
        let error = || archive(&zip).err().unwrap().message;
        assert_eq!(error(), "shared");
        assert!(error().contains("src.zip"), "read again");
        assert_eq!(opening(), 1, "another version's is left to those waiting for it");
        OPENING.lock().retain(|(p, _, _)| *p != zip);
        write_zip(&zip, &[("only.txt", "1")]);
        assert_eq!(read_archive_dir(&zip, "").unwrap().len(), 1);
    }

    #[test]
    fn lists_and_reads_gzipped_tars() {
        let tmp = tempfile::tempdir().unwrap();
        let hash = "probe_pkg-0.1.0-ISc0DC0BAAD0X6wRO4jcg4yLywsgmBYSlOsNhFDSnwV8";
        let blob = tmp.path().join(format!("{hash}.tar.gz"));
        let (zon, lib) = (format!("{hash}/build.zig.zon"), format!("{hash}/src/lib.zig"));
        write_tar_gz(&blob, &[(zon.as_str(), ".{ .name = .probe_pkg }"), (lib.as_str(), "pub fn hello() {}\n")]);
        let root = |entry: &str| PathBuf::from(format!("{}!/{entry}", blob.display()));
        let names = |dir: &str| -> Vec<String> {
            crate::read_dir(&root(&format!("{hash}/{dir}")), &[]).unwrap().into_iter().map(|e| e.name).collect()
        };
        assert_eq!(names(""), vec!["src", "build.zig.zon"]);
        assert_eq!(names("src"), vec!["lib.zig"]);
        let lib = crate::load_text(&root(&format!("{hash}/src/lib.zig"))).unwrap();
        assert_eq!((lib.text.as_str(), lib.binary), ("pub fn hello() {}\n", false));

        // A rewritten tar is re-read, and a plain `.gz` stays an ordinary file.
        write_tar_gz(&blob, &[("only.zig", "1")]);
        let f = File::options().write(true).open(&blob).unwrap();
        f.set_modified(SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(
            crate::read_dir(&root(""), &[]).unwrap().iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["only.zig"]
        );
        assert!(!is_archive_file(Path::new("/a/data.gz")));
        assert!(is_archive_file(Path::new("/a/pack.TAR.GZ")));
    }

    #[test]
    fn lists_and_reads_tgz_and_plain_tars() {
        let tmp = tempfile::tempdir().unwrap();
        let chart = tmp.path().join("openbao-0.29.5.tgz");
        write_tar_gz(
            &chart,
            &[("openbao/Chart.yaml", "name: openbao\n"), ("openbao/templates/server.yaml", "kind: x")],
        );
        let names = |dir: &Path| crate::read_dir(dir, &[]).unwrap().into_iter().map(|e| e.name).collect::<Vec<_>>();
        assert_eq!(names(&chart), ["openbao"], "the archive file itself lists its root");
        assert_eq!(names(&archive_entry_path(&chart, "openbao")), ["templates", "Chart.yaml"]);
        let text = crate::load_text(&archive_entry_path(&chart, "openbao/Chart.yaml")).unwrap();
        assert_eq!(text.text, "name: openbao\n");

        let plain = tmp.path().join("bundle.TAR");
        let mut b = tar::Builder::new(File::create(&plain).unwrap());
        let mut header = tar::Header::new_gnu();
        header.set_size(2);
        header.set_mode(0o644);
        header.set_cksum();
        b.append_data(&mut header, "docs/a.md", &b"# "[..]).unwrap();
        b.into_inner().unwrap();
        assert_eq!(names(&archive_root(&plain)), ["docs"]);
        assert_eq!(read_archive_entry(&plain, "docs/a.md").unwrap().0, b"# ");
    }

    #[test]
    fn recognizes_archive_extensions() {
        for name in ["a.jar", "a.zip", "a.war", "a.apk", "a.egg", "a.whl", "a.nupkg", "a.tar", "a.tgz", "a.tar.gz"] {
            assert!(is_archive_file(Path::new(name)), "{name}");
        }
        for name in ["a.gz", "a.tar.xz", "a.7z", "a.rar", "a.txt", "tar"] {
            assert!(!is_archive_file(Path::new(name)), "{name}");
        }
        assert_eq!(
            split_archive_path(Path::new("/c/openbao-0.29.5.tgz!/openbao/values.yaml")),
            Some((PathBuf::from("/c/openbao-0.29.5.tgz"), "openbao/values.yaml".into()))
        );
    }

    #[test]
    fn read_dir_and_load_text_go_through_archives() {
        let tmp = tempfile::tempdir().unwrap();
        let jar = tmp.path().join("lib-sources.jar");
        write_zip(&jar, &[("org/x/A.java", "class A {}\n"), ("org/x/B.class", "\0\0bin")]);
        let root = crate::read_dir(&archive_root(&jar), &[]).unwrap();
        assert_eq!(root.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["org"]);
        assert_eq!(crate::read_dir(&jar, &[]).unwrap().len(), 1, "the archive file itself lists its root");
        let a = crate::load_text(&archive_entry_path(&jar, "org/x/A.java")).unwrap();
        assert_eq!((a.text.as_str(), a.encoding.as_str(), a.binary), ("class A {}\n", "utf-8", false));
        assert!(crate::load_text(&archive_entry_path(&jar, "org/x/B.class")).unwrap().binary);
        let gbk = crate::load_text_as(&archive_entry_path(&jar, "org/x/A.java"), "gbk").unwrap();
        assert_eq!(gbk.encoding, "gbk");
        let probe = crate::probe(&archive_entry_path(&jar, "org/x/B.class")).unwrap();
        assert!(probe.binary && probe.size == 5);
        let range = crate::read_range(&archive_entry_path(&jar, "org/x/A.java"), 6, 3).unwrap();
        assert_eq!((range.offset, range.data.as_str(), range.total), (6, crate::base64(b"A {").as_str(), 11));
    }
}

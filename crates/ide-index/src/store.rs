//! Persistence of file records in redb, so a restart only re-parses changed files.

use crate::data::{Containers, FileRecord, IndexData, NewFile, Span, SpanSymbol, StoredSymbol};
use crate::filter::{PathFilter, mtime_of};
use ide_core::{Range, SymbolKind, TypeFlavor};
use parking_lot::{Mutex, RwLock};
use redb::{Database, Durability, ReadableDatabase, ReadableTable, TableDefinition, TableError, WriteTransaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const FILES: TableDefinition<&str, &[u8]> = TableDefinition::new("files");
const META: TableDefinition<&str, &[u8]> = TableDefinition::new("meta");
/// Bump when [`FileRecord`], its encoding or the meaning of a snapshot column changes.
/// 7: a folder or ignore file the snapshot must not trust has the mtime [`STALE`].
/// 8: index writes keep the snapshot and name the changed folders beside it, which load as [`MARKED`].
const SCHEMA: &str = "openidea-index-8";
/// Recorded instead of the mtime of a folder or ignore file that may have changed unseen. No
/// file has it, so the next start always finds it changed.
pub(crate) const STALE: u64 = u64::MAX;
/// The loaded mtime of a folder with an index write since the snapshot. Unlike [`STALE`], which
/// below the root also means changed ignore rules, only the folder itself is listed again.
const MARKED: u64 = u64::MAX - 1;
pub(crate) const IGNORE_FILES: [&str; 2] = [".gitignore", ".ignore"];
/// A repository nested in the project stops the ignore files above it, so the snapshot records
/// which folders hold one. Only their presence counts.
pub(crate) const REPO_MARKERS: [&str; 2] = [".git", ".jj"];
/// redb's page cache, which otherwise grows to 1 GiB. Queries run on the in-memory snapshot;
/// the database is read once at startup and written incrementally.
const DB_CACHE_BYTES: usize = 64 * 1024 * 1024;

/// The real Git directory for a checkout/worktree (`root/.git` may be a file
/// containing `gitdir: ...`).
fn git_dir(root: &Path) -> Option<std::path::PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let target = text.strip_prefix("gitdir:")?.trim();
    let path = Path::new(target);
    Some(if path.is_absolute() { path.to_owned() } else { root.join(path) })
}

/// The config and exclude file of the Git directory `git`; a linked worktree's directory
/// (`.git/worktrees/<name>`) reads the shared ones its `commondir` names as well.
fn insert_git_inputs(out: &mut std::collections::BTreeSet<std::path::PathBuf>, git: &Path) {
    out.insert(git.join("config"));
    out.insert(git.join("info/exclude"));
    if let Ok(common) = std::fs::read_to_string(git.join("commondir")) {
        let common = Path::new(common.trim());
        let common = if common.is_absolute() { common.to_owned() } else { git.join(common) };
        out.insert(common.join("config"));
        out.insert(common.join("info/exclude"));
    }
}

/// A path as text that no other path has, for comparing only, never to be read back as a path:
/// `Debug` escapes what is not UTF-8.
pub(crate) fn exact_text(path: &Path) -> String {
    format!("{path:?}")
}

/// External ignore/config inputs, including candidates that do not exist yet.
/// These are outside the directory manifest (`.git` is skipped), so the full
/// path set must match at warm start. `repositories` are those in the project that count.
pub(crate) fn external_ignore_candidates(
    root: &Path,
    repositories: impl Iterator<Item = std::path::PathBuf>,
) -> Vec<std::path::PathBuf> {
    // Only an independent repository is shown whatever the rules above say, so one that becomes a
    // linked worktree, or the other way round, has to differ here.
    let mut out: std::collections::BTreeSet<_> = repositories
        .filter(|dir| !ide_core::project_roots::is_linked_worktree(dir))
        .filter_map(|dir| ide_core::project_roots::repository_git_dir(&dir))
        .map(|git| git.join("info/exclude"))
        .collect();
    if let Some(git) = git_dir(root) {
        insert_git_inputs(&mut out, &git);
    }
    out.insert(root.join(".git/config"));
    out.insert(root.join(".git/info/exclude"));
    // The walker also reads the ignore files above the root (`parents`), and a project nested
    // in a repository uses that repository's exclude file and config.
    for dir in root.ancestors().skip(1) {
        out.insert(dir.join(".gitignore"));
        out.insert(dir.join(".ignore"));
        if let Some(git) = git_dir(dir) {
            insert_git_inputs(&mut out, &git);
        }
    }
    if let Some(path) = ignore::gitignore::gitconfig_excludes_path() {
        out.insert(path);
    }
    out.insert(std::path::PathBuf::from("/etc/gitconfig"));
    if let Some(path) = std::env::var_os("GIT_CONFIG_GLOBAL") {
        out.insert(path.into());
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = std::path::PathBuf::from(home);
        out.insert(home.join(".gitconfig"));
        out.insert(
            std::env::var_os("XDG_CONFIG_HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| home.join(".config"))
                .join("git/config"),
        );
    }
    #[cfg(test)]
    out.extend(EXTRA_IGNORE.with(|extra| extra.borrow().clone()));
    out.into_iter().collect()
}

/// Existing per-directory ignore files and repository markers. Adding one changes the
/// directory mtime, so a start looks for new ones only in folders it re-lists.
fn per_dir_ignore_candidates(root: &Path, dirs: &[String]) -> Vec<std::path::PathBuf> {
    let dir = |rel: &String| if rel.is_empty() { root.to_owned() } else { root.join(rel) };
    // One bit per name found: almost every folder holds none.
    let found = par_map(dirs, |rel| {
        let dir = dir(rel);
        let names = IGNORE_FILES.iter().chain(&REPO_MARKERS);
        names.enumerate().filter(|(_, name)| has_ignore_input(&dir, name)).fold(0u8, |bits, (i, _)| bits | 1 << i)
    });
    let mut out = std::collections::BTreeSet::new();
    for (rel, bits) in dirs.iter().zip(found) {
        for (i, name) in IGNORE_FILES.iter().chain(&REPO_MARKERS).enumerate() {
            if bits & 1 << i != 0 {
                out.insert(dir(rel).join(name));
            }
        }
    }
    out.into_iter().collect()
}

/// Whether `dir` holds the ignore file or repository marker `name`.
pub(crate) fn has_ignore_input(dir: &Path, name: &str) -> bool {
    let path = dir.join(name);
    if REPO_MARKERS.contains(&name) { path.exists() } else { path.is_file() }
}

/// Folders above which their stats run on several threads: each is an independent round trip,
/// and a large tree has hundreds of thousands.
const PARALLEL_STAT_DIRS: usize = 1024;

#[cfg(test)]
thread_local! {
    /// One more outside ignore input for this thread, so a test need not set environment variables.
    pub(crate) static EXTRA_IGNORE: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
    /// Stat threads `par_map` started on this thread; `None` makes every start fail.
    pub(crate) static STAT_THREADS: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(Some(0)) };
}

/// `f` over `items`, in order, split across the cores once there are enough of them. Scoped
/// threads rather than a shared pool: the caller holds the index read lock. A chunk whose thread
/// cannot be started (a thread or memory limit) runs on the calling thread afterwards.
fn par_map<T: Sync, R: Send + Clone + Default>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    // Asked once: on Linux it reads the cgroup CPU quota, a cost every small write would pay.
    static THREADS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    let threads = *THREADS.get_or_init(|| std::thread::available_parallelism().map_or(1, |n| n.get()));
    if items.len() < PARALLEL_STAT_DIRS || threads == 1 {
        return items.iter().map(f).collect();
    }
    let mut out = vec![R::default(); items.len()];
    let size = items.len().div_ceil(threads);
    let f = &f;
    let failed: Vec<usize> = std::thread::scope(|s| {
        let chunks = items.chunks(size).zip(out.chunks_mut(size)).enumerate();
        chunks
            .filter_map(|(i, (items, out))| {
                #[cfg(test)]
                if STAT_THREADS.with(|n| n.replace(n.get().map(|started| started + 1))).is_none() {
                    return Some(i);
                }
                let thread = std::thread::Builder::new().name("index-snapshot-stat".into());
                let fill = move || out.iter_mut().zip(items).for_each(|(r, item)| *r = f(item));
                thread.spawn_scoped(s, fill).err().map(|_| i)
            })
            .collect()
    });
    for i in failed {
        for k in i * size..((i + 1) * size).min(items.len()) {
            out[k] = f(&items[k]);
        }
    }
    out
}

/// One file's fixed-size columns in the start-up snapshot.
#[derive(Clone, Copy, Serialize, Deserialize, Default)]
struct FileMeta {
    mtime: u64,
    size: u64,
    hash: [u8; 32],
    ignored: bool,
    /// End of this file's symbols in [`Snapshot::symbols`].
    sym_end: u32,
}

/// One symbol's fixed-size columns; names and containers share [`Snapshot::text`].
#[derive(Clone, Copy, Serialize, Deserialize)]
struct FlatSymbol {
    name_start: u32,
    name_len: u32,
    container_start: u32,
    container_len: u32,
    /// Base names joined with `'\0'` (`bases_len` 0 when the symbol has none).
    bases_start: u32,
    bases_len: u32,
    kind: SymbolKind,
    flavor: Option<TypeFlavor>,
    range: Range,
    definition: bool,
}

impl FlatSymbol {
    /// The symbol as spans of the snapshot's `text`, which [`Snapshot::valid`] checked.
    fn spans(&self, text: &str) -> SpanSymbol {
        let start = self.bases_start as usize;
        let bases = &text[start..start + self.bases_len as usize];
        SpanSymbol {
            name: Span { start: self.name_start, len: self.name_len },
            container: match self.container_start {
                u32::MAX => Span::NONE,
                start => Span { start, len: self.container_len },
            },
            bases: if bases.bytes().all(|b| b == 0) {
                Span::NONE
            } else {
                Span { start: self.bases_start, len: self.bases_len }
            },
            kind: self.kind,
            range: self.range,
            definition: self.definition,
            flavor: self.flavor,
        }
    }
}

/// A columnar copy of the index for fast start-up: a handful of contiguous
/// arrays and two string arenas instead of one postcard record per redb key.
#[derive(Serialize, Deserialize, Default)]
pub(crate) struct Snapshot {
    rels: String,
    rel_ends: Vec<u32>,
    meta: Vec<FileMeta>,
    symbols: Vec<FlatSymbol>,
    text: String,
    dirs: String,
    dir_ends: Vec<u32>,
    dir_mtimes: Vec<u64>,
    dir_counts: Vec<u32>,
    filter: String,
    stamp: String,
    ignore_paths: String,
    ignore_ends: Vec<u32>,
    ignore_mtimes: Vec<u64>,
    ignore_sizes: Vec<u64>,
    ignore_present: Vec<bool>,
    ignore_external: Vec<bool>,
    /// A file or a folder below the root was left out, which a warm start would not see.
    files_left_out: bool,
    folders_left_out: bool,
}

impl Snapshot {
    pub(crate) fn len(&self) -> usize {
        self.meta.len()
    }

    pub(crate) fn filter(&self) -> &str {
        &self.filter
    }

    pub(crate) fn files_left_out(&self) -> bool {
        self.files_left_out
    }

    pub(crate) fn folders_left_out(&self) -> bool {
        self.folders_left_out
    }

    pub(crate) fn dirs_len(&self) -> usize {
        self.dir_mtimes.len()
    }

    pub(crate) fn dir(&self, dir: usize) -> &str {
        let start = if dir == 0 { 0 } else { self.dir_ends[dir - 1] as usize };
        &self.dirs[start..self.dir_ends[dir] as usize]
    }

    pub(crate) fn dir_mtime(&self, dir: usize) -> u64 {
        self.dir_mtimes[dir]
    }

    pub(crate) fn dir_count(&self, dir: usize) -> u32 {
        self.dir_counts[dir]
    }

    pub(crate) fn ignore_len(&self) -> usize {
        self.ignore_mtimes.len()
    }

    pub(crate) fn ignore_path(&self, i: usize) -> &str {
        let start = if i == 0 { 0 } else { self.ignore_ends[i - 1] as usize };
        &self.ignore_paths[start..self.ignore_ends[i] as usize]
    }

    pub(crate) fn ignore_mtime(&self, i: usize) -> u64 {
        self.ignore_mtimes[i]
    }

    pub(crate) fn ignore_size(&self, i: usize) -> u64 {
        self.ignore_sizes[i]
    }

    pub(crate) fn ignore_present(&self, i: usize) -> bool {
        self.ignore_present[i]
    }

    pub(crate) fn ignore_external(&self, i: usize) -> bool {
        self.ignore_external[i]
    }

    pub(crate) fn mtime(&self, file: usize) -> u64 {
        self.meta[file].mtime
    }

    pub(crate) fn size(&self, file: usize) -> u64 {
        self.meta[file].size
    }

    /// Gives the folders named in `marks` (see [`Store::mark`]) the mtime [`MARKED`]. A folder
    /// the snapshot does not know marks the nearest one above it that it does.
    fn apply_marks(&mut self, marks: &[u8]) {
        let found: Vec<usize> = {
            let known: HashMap<&str, usize> = (0..self.dirs_len()).map(|i| (self.dir(i), i)).collect();
            marks
                .split(|&b| b == 0)
                // Without the closing '/', an entry was cut short and its write never committed.
                .filter_map(|entry| entry.strip_suffix(b"/"))
                .filter_map(|entry| {
                    let entry = String::from_utf8_lossy(entry);
                    let mut dir = entry.as_ref();
                    loop {
                        match known.get(dir) {
                            Some(&at) => break Some(at),
                            None if dir.is_empty() => break None,
                            None => dir = parent(dir),
                        }
                    }
                })
                .collect()
        };
        for at in found {
            if self.dir_mtimes[at] != STALE {
                self.dir_mtimes[at] = MARKED;
            }
        }
    }

    /// Rejects a corrupt snapshot before any offsets are used for slicing.
    fn valid(&self) -> bool {
        let max = u32::MAX as usize;
        if self.rels.len() > max || self.text.len() > max || self.dirs.len() > max || self.ignore_paths.len() > max {
            return false;
        }
        if self.rel_ends.len() != self.meta.len() {
            return false;
        }
        let boundary = |text: &str, end: u32| end as usize <= text.len() && text.is_char_boundary(end as usize);
        let mut rel_end = 0;
        for end in &self.rel_ends {
            if *end < rel_end || !boundary(&self.rels, *end) {
                return false;
            }
            rel_end = *end;
        }
        if rel_end as usize != self.rels.len() {
            return false;
        }
        let mut start = 0;
        for end in &self.rel_ends {
            let rel = &self.rels[start..*end as usize];
            if !crate::data::safe_rel(rel) {
                return false;
            }
            start = *end as usize;
        }
        let mut sym_end = 0;
        for meta in &self.meta {
            if meta.sym_end < sym_end || meta.sym_end as usize > self.symbols.len() {
                return false;
            }
            sym_end = meta.sym_end;
        }
        if sym_end as usize != self.symbols.len() {
            return false;
        }
        if !self.symbols.iter().all(|s| {
            let Some(name_end) = (s.name_start as usize).checked_add(s.name_len as usize) else {
                return false;
            };
            let Some(container_end) = (s.container_start as usize).checked_add(s.container_len as usize) else {
                return false;
            };
            name_end <= self.text.len()
                && self.text.is_char_boundary(s.name_start as usize)
                && self.text.is_char_boundary(name_end)
                && (s.container_start == u32::MAX
                    || (s.container_start as usize <= self.text.len()
                        && container_end <= self.text.len()
                        && self.text.is_char_boundary(s.container_start as usize)
                        && self.text.is_char_boundary(container_end)))
                && (s.bases_start as usize)
                    .checked_add(s.bases_len as usize)
                    .is_some_and(|end| self.text.get(s.bases_start as usize..end).is_some())
        }) {
            return false;
        }
        if self.dir_ends.len() != self.dir_mtimes.len() || self.dir_counts.len() != self.dir_mtimes.len() {
            return false;
        }
        if self.dir_ends.first() != Some(&0) {
            return false;
        }
        let mut dir_end = 0;
        for end in &self.dir_ends {
            if *end < dir_end || !boundary(&self.dirs, *end) {
                return false;
            }
            dir_end = *end;
        }
        if dir_end as usize != self.dirs.len() {
            return false;
        }
        let mut start = 0;
        for end in &self.dir_ends {
            let dir = &self.dirs[start..*end as usize];
            if !dir.is_empty() && !crate::data::safe_rel(dir) {
                return false;
            }
            start = *end as usize;
        }
        if self.ignore_ends.len() != self.ignore_mtimes.len()
            || self.ignore_sizes.len() != self.ignore_mtimes.len()
            || self.ignore_present.len() != self.ignore_mtimes.len()
            || self.ignore_external.len() != self.ignore_mtimes.len()
        {
            return false;
        }
        let mut ignore_end = 0;
        for end in &self.ignore_ends {
            if *end < ignore_end || !boundary(&self.ignore_paths, *end) {
                return false;
            }
            ignore_end = *end;
        }
        if ignore_end as usize != self.ignore_paths.len() {
            return false;
        }
        let mut start = 0;
        for end in &self.ignore_ends {
            if start == *end as usize {
                return false;
            }
            start = *end as usize;
        }
        true
    }

    pub(crate) fn rel(&self, file: usize) -> &str {
        let start = if file == 0 { 0 } else { self.rel_ends[file - 1] as usize };
        &self.rels[start..self.rel_ends[file] as usize]
    }

    /// The numbers of a file's symbols in [`Self::symbols`].
    fn symbol_range(&self, file: usize) -> std::ops::Range<usize> {
        let start = if file == 0 { 0 } else { self.meta[file - 1].sym_end as usize };
        start..self.meta[file].sym_end as usize
    }

    /// One file without its symbols.
    pub(crate) fn file_entry(&self, file: usize, root: &Path) -> NewFile {
        let meta = self.meta[file];
        let rel = self.rel(file);
        let record = FileRecord {
            mtime: meta.mtime,
            size: meta.size,
            hash: meta.hash,
            symbols: Vec::new(),
            ignored: meta.ignored,
        };
        NewFile::new(root.join(rel), rel.to_owned(), record).0
    }

    /// Fills an empty index with the snapshot's folders and `files`, each with the number it
    /// has here. The snapshot's text moves into the index; the rest of it is freed.
    pub(crate) fn load_into(self, data: &mut IndexData, files: Vec<(NewFile, usize)>, root: &Path) {
        let dirs: Vec<(Box<str>, PathBuf, u32)> = (0..self.dirs_len())
            .filter_map(|i| {
                let rel = self.dir(i);
                (!rel.is_empty() && self.dir_count(i) > 0).then(|| {
                    let key = format!("{rel}/");
                    (key.into_boxed_str(), root.join(rel), self.dir_count(i))
                })
            })
            .collect();
        let files = files.into_iter().map(|(entry, file)| (entry, self.symbol_range(file))).collect();
        let Self { text, symbols, .. } = self;
        data.load_bulk(files, text, move |i, text| symbols[i].spans(text), dirs);
    }

    pub(crate) fn entry(&self, file: usize, root: &Path) -> (NewFile, Vec<StoredSymbol>) {
        let meta = self.meta[file];
        let symbols = self
            .symbol_range(file)
            .map(|i| {
                let s = self.symbols[i];
                let name_start = s.name_start as usize;
                let name_end = name_start + s.name_len as usize;
                let name = &self.text[name_start..name_end];
                let container = (s.container_start != u32::MAX).then(|| {
                    let start = s.container_start as usize;
                    &self.text[start..start + s.container_len as usize]
                });
                let bases_start = s.bases_start as usize;
                let bases = &self.text[bases_start..bases_start + s.bases_len as usize];
                StoredSymbol {
                    name: name.to_owned(),
                    kind: s.kind,
                    container: container.map(str::to_owned),
                    range: s.range,
                    definition: s.definition,
                    bases: bases.split('\0').filter(|b| !b.is_empty()).map(str::to_owned).collect(),
                    flavor: s.flavor,
                }
            })
            .collect();
        let rel = self.rel(file);
        NewFile::new(
            root.join(rel),
            rel.to_owned(),
            FileRecord { mtime: meta.mtime, size: meta.size, hash: meta.hash, symbols, ignored: meta.ignored },
        )
    }
}

/// The folder of a `/`-separated path below the root, `""` for the root.
fn parent(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(dir, _)| dir)
}

/// What the store knows of the snapshot on disk; its lock keeps a mark and a snapshot write apart.
#[derive(Default)]
struct Marks {
    /// Folders already in the marks file.
    written: HashSet<String>,
    /// The index was written since the last snapshot.
    outdated: bool,
    /// The snapshot left something out, so it never starts warm and is not worth keeping.
    incomplete: bool,
}

#[cfg(test)]
thread_local! {
    /// Fails the next commit on this thread, as a kill between the mark and the commit would.
    pub(crate) static KILL_BEFORE_COMMIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Runs while the next snapshot write on this thread is under way.
    static DURING_SAVE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

type Result<T> = std::result::Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Writes postcard output to a file a chunk at a time. `postcard::to_io` calls `write_all` for
/// every varint and every `u8`/`bool`, which made small snapshots slower to write than encoding
/// into one buffer, and turns an I/O error into `SerializeBufferFull`; the error is kept here.
struct ChunkedFile<'a> {
    file: std::fs::File,
    buf: Vec<u8>,
    error: &'a mut Option<std::io::Error>,
}

impl ChunkedFile<'_> {
    const CHUNK: usize = 1 << 20;

    fn write(&mut self, data: &[u8]) -> postcard::Result<()> {
        std::io::Write::write_all(&mut self.file, data).map_err(|e| {
            *self.error = Some(e);
            postcard::Error::SerializeBufferFull
        })
    }

    fn drain(&mut self) -> postcard::Result<()> {
        let buf = std::mem::take(&mut self.buf);
        self.write(&buf)?;
        self.buf = buf;
        self.buf.clear();
        Ok(())
    }
}

impl postcard::ser_flavors::Flavor for ChunkedFile<'_> {
    type Output = ();

    #[inline]
    fn try_push(&mut self, byte: u8) -> postcard::Result<()> {
        if self.buf.len() == self.buf.capacity() {
            self.drain()?;
        }
        self.buf.push(byte);
        Ok(())
    }

    fn try_extend(&mut self, data: &[u8]) -> postcard::Result<()> {
        if self.buf.len() + data.len() > self.buf.capacity() {
            self.drain()?;
        }
        if data.len() > self.buf.capacity() {
            return self.write(data);
        }
        self.buf.extend_from_slice(data);
        Ok(())
    }

    fn finalize(mut self) -> postcard::Result<()> {
        self.drain()
    }
}

fn fit(n: usize) -> Result<u32> {
    u32::try_from(n).map_err(|_| "index snapshot exceeds the 4 GiB span limit".to_owned())
}

pub(crate) struct Store {
    /// Opened lazily: a valid warm-start snapshot serves start-up without
    /// touching redb. Write-locked only for [`Store::compact`].
    db: RwLock<Option<Database>>,
    /// Columnar warm-start snapshot, kept beside the database.
    snapshot: std::path::PathBuf,
    /// The folders changed since the snapshot was written, appended to by index writes.
    marks_file: std::path::PathBuf,
    marks: Mutex<Marks>,
    /// Recent-file list, readable without opening redb.
    recent_file: std::path::PathBuf,
    stamp: String,
}

impl Store {
    /// Opens (or creates) the cache directory. The redb database itself is opened
    /// lazily so a valid columnar snapshot can serve start-up without touching it.
    /// Returns `None` only when the cache directory cannot be created; the index
    /// then runs in memory only.
    pub(crate) fn open(cache_dir: &Path, root: &Path, fingerprint: &str) -> Option<Self> {
        if let Err(e) = std::fs::create_dir_all(cache_dir) {
            tracing::warn!("index cache {}: {e}", cache_dir.display());
            return None;
        }
        // Roots whose names read alike get different stamps.
        let stamp = format!("{SCHEMA}\n{}\n{fingerprint}\n{}", env!("INDEX_SOURCE_HASH"), exact_text(root));
        Some(Self {
            db: RwLock::new(None),
            snapshot: cache_dir.join("index.snapshot"),
            marks_file: cache_dir.join("index.stale"),
            marks: Mutex::default(),
            recent_file: cache_dir.join("recent.snapshot"),
            stamp,
        })
    }

    pub(crate) fn snapshot_exists(&self) -> bool {
        self.snapshot.is_file()
    }

    /// Whether the index was written since the snapshot on disk.
    pub(crate) fn snapshot_outdated(&self) -> bool {
        self.marks.lock().outdated
    }

    /// Removes the snapshot, for a change that listing folders again would not find.
    pub(crate) fn remove_snapshot(&self) {
        self.discard(&mut self.marks.lock());
    }

    fn discard(&self, marks: &mut Marks) {
        let _ = std::fs::remove_file(&self.snapshot);
        let _ = std::fs::remove_file(&self.marks_file);
        marks.written.clear();
    }

    /// Names the folders of `rels` beside the snapshot, on disk before the caller commits, so a
    /// start lists them again. Removes the snapshot when that cannot be done.
    fn mark<'a>(&self, rels: impl Iterator<Item = &'a str>) {
        let mut marks = self.marks.lock();
        marks.outdated = true;
        if marks.incomplete {
            return self.discard(&mut marks);
        }
        if !self.snapshot.is_file() {
            return;
        }
        // Another process writing the snapshot removes the file, and what was in it.
        if !self.marks_file.is_file() {
            marks.written.clear();
        }
        let mut new = String::new();
        for dir in rels.map(parent) {
            if !marks.written.contains(dir) {
                marks.written.insert(dir.to_owned());
                // Opened by a NUL too: an entry cut short by a kill does not swallow the next.
                new.extend(["\0", dir, "/\0"]);
            }
        }
        if new.is_empty() {
            return;
        }
        let file = std::fs::File::options().create(true).append(true).open(&self.marks_file);
        if let Err(e) = file.and_then(|mut file| file.write_all(new.as_bytes()).and_then(|()| file.sync_data())) {
            tracing::warn!("index snapshot marks: {e}");
            self.discard(&mut marks);
        }
    }

    fn open_db(&self) -> Result<Database> {
        let file = self.snapshot.with_file_name("index.redb");
        let db = match Database::builder().set_cache_size(DB_CACHE_BYTES).create(&file) {
            Ok(db) => db,
            Err(redb::DatabaseError::DatabaseAlreadyOpen) => {
                return Err(format!("{} is in use", file.display()));
            }
            Err(e) => {
                tracing::warn!("index cache {} unreadable ({e}); rebuilding", file.display());
                let _ = std::fs::remove_file(&file);
                let _ = std::fs::remove_file(&self.snapshot);
                Database::builder().set_cache_size(DB_CACHE_BYTES).create(&file).map_err(err)?
            }
        };
        let valid = {
            let txn = db.begin_read().map_err(err)?;
            match txn.open_table(META) {
                Ok(table) => table.get("stamp").map_err(err)?.is_some_and(|v| v.value() == self.stamp.as_bytes()),
                Err(TableError::TableDoesNotExist(_)) => false,
                Err(e) => return Err(err(e)),
            }
        };
        if !valid {
            let _ = std::fs::remove_file(&self.snapshot);
            let _ = std::fs::remove_file(&self.recent_file);
            Self::reset_db(&db, &self.stamp)?;
        }
        Ok(db)
    }

    fn ensure_db(&self) -> Result<()> {
        if self.db.read().is_some() {
            return Ok(());
        }
        let mut slot = self.db.write();
        if slot.is_none() {
            *slot = Some(self.open_db()?);
        }
        Ok(())
    }

    /// Drops the lazily opened redb handle and its page cache; future persistence reopens it.
    pub(crate) fn release_db(&self) -> bool {
        self.db.write().take().is_some()
    }

    fn reset_db(db: &Database, stamp: &str) -> Result<()> {
        let txn = db.begin_write().map_err(err)?;
        match txn.delete_table(FILES) {
            Ok(_) | Err(TableError::TableDoesNotExist(_)) => {}
            Err(e) => return Err(err(e)),
        }
        {
            let mut meta = txn.open_table(META).map_err(err)?;
            meta.insert("stamp", stamp.as_bytes()).map_err(err)?;
            txn.open_table(FILES).map_err(err)?;
        }
        txn.commit().map_err(err)
    }

    fn meta(&self, key: &str) -> Result<Option<Vec<u8>>> {
        self.ensure_db()?;
        let db = self.db.read();
        let txn = db.as_ref().expect("ensured").begin_read().map_err(err)?;
        let table = match txn.open_table(META) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(None),
            Err(e) => return Err(err(e)),
        };
        Ok(table.get(key).map_err(err)?.map(|v| v.value().to_vec()))
    }

    /// All persisted records; undecodable entries are skipped (and re-indexed).
    pub(crate) fn load(&self) -> Result<Vec<(String, FileRecord)>> {
        self.ensure_db()?;
        let db = self.db.read();
        let txn = db.as_ref().expect("ensured").begin_read().map_err(err)?;
        let table = match txn.open_table(FILES) {
            Ok(t) => t,
            Err(TableError::TableDoesNotExist(_)) => return Ok(Vec::new()),
            Err(e) => return Err(err(e)),
        };
        let iter = table.iter().map_err(err)?;
        let mut out = Vec::with_capacity(iter.size_hint().0);
        for item in iter {
            let (k, v) = item.map_err(err)?;
            if let Ok(rec) = postcard::from_bytes::<FileRecord>(v.value()) {
                out.push((k.value().to_owned(), rec));
            }
        }
        Ok(out)
    }

    /// Writes the current index as one columnar snapshot for fast next start-up.
    /// Only records persisted below `root` are included; content roots outside it
    /// are rescanned, as they are for the per-file records.
    ///
    /// A folder or ignore file changed at or after `not_after`, or whose mtime cannot be read,
    /// is recorded as [`STALE`], which the next start re-lists. Returns how many folders are.
    pub(crate) fn save_snapshot(&self, data: &IndexData, filter: &PathFilter, not_after: SystemTime) -> Result<usize> {
        // Held throughout: a mark made meanwhile waits, and lands beside the new snapshot.
        let mut marks = self.marks.lock();
        let guard = not_after.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64);
        let root = filter.root();
        let mut snap = Snapshot { filter: filter.stamp(), stamp: self.stamp.clone(), ..Default::default() };
        let mut dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        dirs.insert(String::new());
        for dir in filter.dirs(root).iter().filter(|dir| *dir != root) {
            match filter.saved_name(dir) {
                Some(name) => {
                    dirs.insert(name.into_owned());
                }
                None => snap.folders_left_out = true,
            }
        }
        snap.rel_ends.reserve_exact(data.file_count as usize);
        snap.meta.reserve_exact(data.file_count as usize);
        snap.symbols.reserve_exact(data.symbol_count as usize);
        // Ignore files the scan saw: one deleted since still shaped the index.
        let mut indexed_ignores: std::collections::BTreeSet<std::path::PathBuf> = Default::default();
        // Where each container of the file being written is in `snap.text`.
        let mut containers = Containers::new();
        for (slot, e) in data.files.iter().enumerate() {
            let Some(e) = e else { continue };
            let rel = data.rel_of(slot as u32);
            // Loading joins the saved name to the root, which has to give this file back.
            if !filter.is_saved_as(&e.path, rel) {
                // A file of an outside content root is never saved, so it is not one left out.
                snap.files_left_out |= e.path.starts_with(root);
                continue;
            }
            containers.clear();
            // Siblings share a directory: allocate only when it is not already known.
            let dir = data.dir_of(slot as u32).trim_end_matches('/');
            if !dirs.contains(dir) {
                dirs.insert(dir.to_owned());
            }
            if IGNORE_FILES.iter().any(|name| rel.ends_with(name) && e.path.ends_with(name)) {
                indexed_ignores.insert(e.path.to_path_buf());
            }
            snap.rels.push_str(rel);
            snap.rel_ends.push(fit(snap.rels.len())?);
            for s in data.symbols_of(slot as u32) {
                let name_start = fit(snap.text.len())?;
                snap.text.push_str(s.name);
                let (container_start, container_len) = match s.container {
                    Some(c) => {
                        let (start, len) = (fit(snap.text.len())?, fit(c.len())?);
                        let span = containers.span(c, || {
                            snap.text.push_str(c);
                            Span { start, len }
                        });
                        (span.start, span.len)
                    }
                    None => (u32::MAX, 0),
                };
                let bases_start = fit(snap.text.len())?;
                snap.text.push_str(s.bases);
                snap.symbols.push(FlatSymbol {
                    name_start,
                    name_len: fit(s.name.len())?,
                    container_start,
                    container_len,
                    bases_start,
                    bases_len: fit(s.bases.len())?,
                    kind: s.kind,
                    flavor: s.flavor,
                    range: s.range,
                    definition: s.definition,
                });
            }
            snap.meta.push(FileMeta {
                mtime: e.mtime,
                size: e.size,
                hash: e.hash,
                ignored: data.ignored_of(slot as u32),
                sym_end: fit(snap.symbols.len())?,
            });
        }
        let dir_list: Vec<String> = dirs.into_iter().collect();
        for rel in &dir_list {
            let count = if rel.is_empty() {
                0
            } else {
                let key = format!("{rel}/");
                data.dirs.get(key.as_str()).map_or(0, |d| d.1)
            };
            snap.dirs.push_str(rel);
            snap.dir_ends.push(fit(snap.dirs.len())?);
            snap.dir_counts.push(count);
        }
        let mut candidates: std::collections::BTreeSet<std::path::PathBuf> =
            per_dir_ignore_candidates(root, &dir_list).into_iter().collect();
        candidates.extend(indexed_ignores.iter().cloned());
        let below_rules = filter.has_rules_above();
        let repositories = candidates.iter().filter(|path| below_rules && path.ends_with(".git"));
        let external: std::collections::BTreeSet<std::path::PathBuf> =
            external_ignore_candidates(root, repositories.filter_map(|git| Some(git.parent()?.to_owned())))
                .into_iter()
                .collect();
        candidates.extend(external.iter().cloned());
        for path in candidates {
            let meta = std::fs::metadata(&path).ok();
            let marker = path.file_name().is_some_and(|name| REPO_MARKERS.iter().any(|marker| name == *marker));
            // A deleted one the index still holds counts as present, so that its absence is a change.
            let present = meta.is_some() || indexed_ignores.contains(&path);
            let mtime = match &meta {
                Some(meta) if !marker => Some(mtime_of(meta)).filter(|&mtime| mtime < guard).unwrap_or(STALE),
                None if present => STALE,
                _ => 0,
            };
            // One below the root is in a listed folder, so it has a saved name; an external one is
            // only compared, since the next start lists the same paths.
            let is_external = external.contains(&path);
            let saved = filter.saved_name(&path).filter(|_| !is_external);
            snap.ignore_paths.push_str(&saved.unwrap_or_else(|| exact_text(&path).into()));
            snap.ignore_ends.push(fit(snap.ignore_paths.len())?);
            snap.ignore_mtimes.push(mtime);
            snap.ignore_sizes.push(meta.as_ref().filter(|_| !marker).map_or(0, |m| m.len()));
            snap.ignore_present.push(present);
            snap.ignore_external.push(is_external);
        }
        // Last: a repository marker removed before it was looked for leaves its folder STALE.
        let mtimes = par_map(&dir_list, |rel| {
            let path = if rel.is_empty() { root.to_owned() } else { root.join(rel) };
            let mtime = std::fs::symlink_metadata(path).ok().map_or(0, |m| mtime_of(&m));
            if mtime == 0 || mtime >= guard { STALE } else { mtime }
        });
        let stale = mtimes.iter().filter(|&&mtime| mtime == STALE).count();
        snap.dir_mtimes = mtimes;
        fit(snap.rels.len())?;
        fit(snap.text.len())?;
        fit(snap.dirs.len())?;
        fit(snap.ignore_paths.len())?;
        let tmp = self.snapshot.with_extension("snapshot.tmp");
        // Streamed to the file, and the columns sized up front: on macOS every large buffer freed
        // here (the encoded copy, the columns' doubling steps) stayed dirty and the footprint grew
        // with each rebuild.
        // About the encoded size, so a small index does not allocate a whole chunk.
        let size = snap.rels.len() + snap.text.len() + snap.dirs.len() + 24 * snap.symbols.len() + 16 * snap.meta.len();
        let written = std::fs::File::create(&tmp).map_err(err).and_then(|file| {
            let mut error = None;
            let buf = Vec::with_capacity(size.clamp(1 << 12, ChunkedFile::CHUNK));
            let out = ChunkedFile { file, buf, error: &mut error };
            postcard::serialize_with_flavor(&snap, out).map_err(|e| error.take().map_or_else(|| err(e), err))
        });
        if let Err(e) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        #[cfg(test)]
        if let Some(hook) = DURING_SAVE.take() {
            hook();
        }
        let _ = std::fs::remove_file(&self.snapshot);
        std::fs::rename(&tmp, &self.snapshot).map_err(err)?;
        // After the rename: a kill in between only leaves folders to be listed once more.
        let _ = std::fs::remove_file(&self.marks_file);
        *marks = Marks { incomplete: snap.files_left_out || snap.folders_left_out, ..Default::default() };
        Ok(stale)
    }

    /// The columnar start-up snapshot, if it was written and still decodes, with the folders
    /// marked since.
    pub(crate) fn load_snapshot(&self) -> Option<Snapshot> {
        let bytes = std::fs::read(&self.snapshot).ok()?;
        let mut snapshot: Snapshot = postcard::from_bytes(&bytes).ok()?;
        if snapshot.stamp != self.stamp || !snapshot.valid() {
            return None;
        }
        match std::fs::read(&self.marks_file) {
            Ok(marks) => snapshot.apply_marks(&marks),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                tracing::warn!("index snapshot marks: {e}");
                return None;
            }
        }
        Some(snapshot)
    }

    /// Applies upserts and deletions in one transaction. Non-durable commits
    /// are cheap (no fsync) and become durable with the next durable one.
    pub(crate) fn apply(&self, puts: &[(String, FileRecord)], deletes: &[String], durable: bool) -> Result<()> {
        self.ensure_db()?;
        let db = self.db.read();
        let mut txn = db.as_ref().expect("ensured").begin_write().map_err(err)?;
        if !durable {
            txn.set_durability(Durability::None).map_err(err)?;
        }
        {
            let mut table = txn.open_table(FILES).map_err(err)?;
            let mut buf = Vec::new();
            for (rel, rec) in puts {
                buf.clear();
                let bytes = postcard::to_extend(rec, std::mem::take(&mut buf)).map_err(err)?;
                table.insert(rel.as_str(), bytes.as_slice()).map_err(err)?;
                buf = bytes;
            }
            for rel in deletes {
                table.remove(rel.as_str()).map_err(err)?;
            }
        }
        self.commit(txn, puts.iter().map(|(rel, _)| rel.as_str()).chain(deletes.iter().map(String::as_str)))
    }

    /// [`Self::apply`] for records already serialized (by the parse pool).
    pub(crate) fn apply_raw(&self, puts: &[(String, Vec<u8>)], deletes: &[String], durable: bool) -> Result<()> {
        self.ensure_db()?;
        let db = self.db.read();
        let mut txn = db.as_ref().expect("ensured").begin_write().map_err(err)?;
        if !durable {
            txn.set_durability(Durability::None).map_err(err)?;
        }
        {
            let mut table = txn.open_table(FILES).map_err(err)?;
            for (rel, bytes) in puts {
                table.insert(rel.as_str(), bytes.as_slice()).map_err(err)?;
            }
            for rel in deletes {
                table.remove(rel.as_str()).map_err(err)?;
            }
        }
        self.commit(txn, puts.iter().map(|(rel, _)| rel.as_str()).chain(deletes.iter().map(String::as_str)))
    }

    /// Commits a write of the files `rels`, marking their folders first.
    fn commit<'a>(&self, txn: WriteTransaction, rels: impl Iterator<Item = &'a str>) -> Result<()> {
        self.mark(rels);
        #[cfg(test)]
        if KILL_BEFORE_COMMIT.take() {
            return Err("killed".to_owned());
        }
        txn.commit().map_err(err)
    }

    /// Reclaims free pages in the database file; `true` if anything was compacted.
    pub(crate) fn compact(&self) -> Result<bool> {
        self.ensure_db()?;
        let mut db = self.db.write();
        db.as_mut().expect("ensured").compact().map_err(err)
    }

    pub(crate) fn load_recent(&self) -> Vec<String> {
        if let Some(recent) = self.load_recent_file() {
            return recent;
        }
        self.meta("recent").ok().flatten().and_then(|v| postcard::from_bytes(&v).ok()).unwrap_or_default()
    }

    /// Recent files without opening redb (the warm-start path).
    pub(crate) fn load_recent_file(&self) -> Option<Vec<String>> {
        let bytes = std::fs::read(&self.recent_file).ok()?;
        postcard::from_bytes(&bytes).ok()
    }

    pub(crate) fn save_recent(&self, recent: &[String]) -> Result<()> {
        self.save_recent_file(recent)?;
        let bytes = postcard::to_allocvec(recent).map_err(err)?;
        self.set_meta("recent", &bytes)
    }

    /// Rewrites only the recent sidecar, without opening redb.
    pub(crate) fn save_recent_file(&self, recent: &[String]) -> Result<()> {
        let bytes = postcard::to_allocvec(recent).map_err(err)?;
        std::fs::write(&self.recent_file, &bytes).map_err(err)
    }

    fn set_meta(&self, key: &str, value: &[u8]) -> Result<()> {
        self.ensure_db()?;
        let db = self.db.read();
        let txn = db.as_ref().expect("ensured").begin_write().map_err(err)?;
        txn.open_table(META).map_err(err)?.insert(key, value).map_err(err)?;
        txn.commit().map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::{IndexData, NewFile};

    #[cfg(unix)]
    #[test]
    fn paths_that_read_alike_have_different_exact_texts() {
        use std::os::unix::ffi::OsStrExt;
        let names: [&[u8]; 4] = [b"a\xfe", b"a\xff", "a\u{fffd}".as_bytes(), br"a\xFF"];
        let texts: std::collections::BTreeSet<String> =
            names.iter().map(|name| exact_text(Path::new(std::ffi::OsStr::from_bytes(name)))).collect();
        assert_eq!(texts.len(), names.len(), "{texts:?}");
    }

    #[cfg(windows)]
    #[test]
    fn paths_that_read_alike_have_different_exact_texts() {
        use std::os::windows::ffi::OsStringExt;
        let wide = |unit: u16| std::ffi::OsString::from_wide(&[u16::from(b'a'), unit]);
        let names = [wide(0xD800), wide(0xD801), wide(0xFFFD), r"a\u{d800}".into()];
        let texts: std::collections::BTreeSet<String> = names.iter().map(|name| exact_text(Path::new(name))).collect();
        assert_eq!(texts.len(), names.len(), "{texts:?}");
    }

    #[test]
    fn roundtrip_and_reset_on_new_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let root = Path::new("/proj");
        {
            let s = Store::open(dir.path(), root, "fp1").unwrap();
            let rec = FileRecord { mtime: 7, size: 3, ..Default::default() };
            s.apply(&[("a.rs".into(), rec.clone()), ("b.rs".into(), rec)], &[], false).unwrap();
            s.apply(&[], &["b.rs".into()], true).unwrap();
            s.save_recent(&["a.rs".into()]).unwrap();
        }
        {
            let s = Store::open(dir.path(), root, "fp1").unwrap();
            let all = s.load().unwrap();
            assert_eq!(all.len(), 1);
            assert_eq!((all[0].0.as_str(), all[0].1.mtime), ("a.rs", 7));
            assert_eq!(s.load_recent(), vec!["a.rs".to_owned()]);
        }
        let s = Store::open(dir.path(), root, "fp2").unwrap();
        assert!(s.load().unwrap().is_empty());
        let recs: Vec<(String, FileRecord)> = (0..500).map(|i| (format!("f{i}.rs"), FileRecord::default())).collect();
        s.apply(&recs, &[], true).unwrap();
        let dels: Vec<String> = recs.iter().map(|(k, _)| k.clone()).collect();
        s.apply(&[], &dels, true).unwrap();
        s.compact().unwrap();
        assert!(s.load().unwrap().is_empty());
    }

    #[test]
    fn corrupt_file_is_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.redb"), b"garbage, not a database").unwrap();
        let s = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        assert!(s.load().unwrap().is_empty());
    }

    #[test]
    fn chunked_file_writes_what_postcard_encodes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out");
        // Single bytes, varints and strings longer than the buffer: it drains on push and on extend,
        // and is bypassed.
        let value = (vec![7u8; 20], vec![300u64; 40], "x".repeat(50), vec!["ab".to_owned(); 10], [true; 12]);
        let mut error = None;
        let file = std::fs::File::create(&path).unwrap();
        postcard::serialize_with_flavor(&value, ChunkedFile { file, buf: Vec::with_capacity(8), error: &mut error })
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), postcard::to_allocvec(&value).unwrap());
    }

    #[test]
    fn a_chunk_write_error_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out");
        std::fs::write(&path, "").unwrap();
        let mut error = None;
        // Opened read-only: the first drain fails.
        let out =
            ChunkedFile { file: std::fs::File::open(&path).unwrap(), buf: Vec::with_capacity(8), error: &mut error };
        assert!(postcard::serialize_with_flavor(&vec![7u8; 20], out).is_err());
        assert!(error.is_some(), "the I/O error is kept");
    }

    #[test]
    fn a_failed_snapshot_write_keeps_the_existing_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        let filter = PathFilter::new(Path::new("/p"), &Vec::new().into(), &[]);
        store.save_snapshot(&crate::data::IndexData::default(), &filter, SystemTime::now()).unwrap();
        let before = std::fs::read(&store.snapshot).unwrap();
        std::fs::create_dir(store.snapshot.with_extension("snapshot.tmp")).unwrap();
        assert!(store.save_snapshot(&crate::data::IndexData::default(), &filter, SystemTime::now()).is_err());
        assert_eq!(std::fs::read(&store.snapshot).unwrap(), before);
    }

    #[test]
    fn snapshot_roundtrips_and_is_invalidated_by_changes() {
        use crate::data::StoredSymbol;
        use ide_core::{Range, SymbolKind};

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        let record = FileRecord {
            mtime: 7,
            size: 3,
            symbols: vec![StoredSymbol {
                name: "OrderController".into(),
                kind: SymbolKind::Class,
                container: Some("Order".into()),
                range: Range::default(),
                definition: true,
                bases: vec!["Base".into()],
                flavor: Some(TypeFlavor::Object),
            }],
            ..Default::default()
        };
        let mut data = IndexData::default();
        let (entry, symbols) = NewFile::new(std::path::PathBuf::from("/p/src/Order.rs"), "src/Order.rs".into(), record);
        data.insert(entry, symbols);
        // Content roots outside the project root are rescanned, not snapshotted.
        let (entry, symbols) =
            NewFile::new(std::path::PathBuf::from("/elsewhere/x.rs"), "x.rs".into(), FileRecord::default());
        data.insert(entry, symbols);
        store
            .save_snapshot(&data, &PathFilter::new(Path::new("/p"), &Vec::new().into(), &[]), SystemTime::now())
            .unwrap();

        let snapshot = store.load_snapshot().expect("snapshot");
        let streamed = std::fs::read(&store.snapshot).unwrap();
        assert_eq!(streamed, postcard::to_allocvec(&snapshot).unwrap(), "streaming writes the same bytes");
        assert!(!store.snapshot.with_extension("snapshot.tmp").exists());
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot.rel(0), "src/Order.rs");
        let (entry, symbols) = snapshot.entry(0, Path::new("/p"));
        assert_eq!(&*entry.rel, "src/Order.rs");
        assert_eq!(symbols.len(), 1);
        assert_eq!(symbols[0].name, "OrderController");
        assert_eq!(symbols[0].container.as_deref(), Some("Order"));
        assert!(symbols[0].definition, "the definition flag survives the snapshot");
        assert_eq!(symbols[0].bases, vec!["Base".to_string()], "bases survive the snapshot");
        assert_eq!(symbols[0].flavor, Some(TypeFlavor::Object), "the flavor survives the snapshot");

        let other = Store::open(dir.path(), Path::new("/p"), "fp2").unwrap();
        assert!(other.load_snapshot().is_none(), "another fingerprint invalidates the snapshot");

        let same = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        // A database created after the snapshot would drop it.
        same.load().unwrap();
        same.save_snapshot(&data, &PathFilter::new(Path::new("/p"), &Vec::new().into(), &[]), SystemTime::now())
            .unwrap();
        same.apply(&[], &["src/Order.rs".into()], false).unwrap();
        let marked = same.load_snapshot().expect("a file change keeps the snapshot");
        assert_eq!(marked.len(), 1);
    }

    #[test]
    fn release_db_drops_handle_and_reopens_on_next_access() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        assert!(!store.release_db(), "db starts lazily unopened");

        let rec = FileRecord { mtime: 42, size: 7, ..Default::default() };
        store.apply(&[("src/a.rs".to_string(), rec)], &[], true).unwrap();
        assert!(store.release_db(), "db was opened by apply and is now dropped");
        assert!(!store.release_db(), "releasing an already dropped db is a no-op");

        let loaded = store.load().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].0, "src/a.rs");
        assert_eq!(loaded[0].1.mtime, 42);
        assert!(store.release_db(), "load lazily reopened the db");
    }

    #[test]
    fn snapshot_validation_rejects_bad_paths_and_split_utf8() {
        let escaping =
            Snapshot { rels: "../x".into(), rel_ends: vec![4], meta: vec![FileMeta::default()], ..Default::default() };
        assert!(!escaping.valid());

        let split =
            Snapshot { rels: "é".into(), rel_ends: vec![1], meta: vec![FileMeta::default()], ..Default::default() };
        assert!(!split.valid());
    }

    #[test]
    fn load_snapshot_rejects_corrupt_symbol_spans() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path(), Path::new("/p"), "fp").unwrap();
        // "é" is two bytes: a span may start or end at 0 or 2 only.
        let load = |name: (u32, u32), container: (u32, u32), bases: (u32, u32)| {
            let snapshot = Snapshot {
                rels: "a.rs".into(),
                rel_ends: vec![4],
                meta: vec![FileMeta { sym_end: 1, ..Default::default() }],
                symbols: vec![FlatSymbol {
                    name_start: name.0,
                    name_len: name.1,
                    container_start: container.0,
                    container_len: container.1,
                    bases_start: bases.0,
                    bases_len: bases.1,
                    kind: ide_core::SymbolKind::Class,
                    flavor: None,
                    range: Range::default(),
                    definition: true,
                }],
                text: "é".into(),
                dir_ends: vec![0],
                dir_mtimes: vec![0],
                dir_counts: vec![0],
                stamp: store.stamp.clone(),
                ..Default::default()
            };
            std::fs::write(&store.snapshot, postcard::to_allocvec(&snapshot).unwrap()).unwrap();
            store.load_snapshot()
        };
        let good = (0, 2);
        assert!(load(good, good, good).is_some(), "the intact snapshot loads");
        for (what, bad) in [("past the text", (0, 3)), ("starts inside", (1, 1)), ("ends inside", (0, 1))] {
            assert!(load(bad, good, good).is_none(), "name {what}");
            assert!(load(good, bad, good).is_none(), "container {what}");
            assert!(load(good, good, bad).is_none(), "bases {what}");
        }
    }

    /// A store in `dir` with a saved snapshot of a project holding the empty files `rels`.
    /// Its folders exist: one that does not would be saved as [`STALE`] already.
    fn saved(dir: &Path, rels: &[&str]) -> (Store, IndexData, PathFilter) {
        let root = dir.join("project");
        let mut data = IndexData::default();
        for rel in rels {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "").unwrap();
            let (entry, symbols) = NewFile::new(path, (*rel).to_owned(), FileRecord::default());
            data.insert(entry, symbols);
        }
        let store = Store::open(dir, &root, "fp").unwrap();
        // A database created after the snapshot would drop it.
        store.load().unwrap();
        let filter = PathFilter::new(&root, &Vec::new().into(), &[]);
        store.save_snapshot(&data, &filter, not_after()).unwrap();
        (store, data, filter)
    }

    /// Later than any change the test has made.
    fn not_after() -> SystemTime {
        SystemTime::now() + std::time::Duration::from_secs(60)
    }

    fn put(store: &Store, rel: &str) -> Result<()> {
        store.apply(&[(rel.to_owned(), FileRecord::default())], &[], false)
    }

    /// The marked folders of the snapshot on disk, which has to be there.
    fn marked(store: &Store) -> Vec<String> {
        let snapshot = store.load_snapshot().expect("the snapshot is kept");
        (0..snapshot.dirs_len())
            .filter(|&i| snapshot.dir_mtime(i) == MARKED)
            .map(|i| snapshot.dir(i).to_owned())
            .collect()
    }

    #[test]
    fn a_write_marks_only_the_folder_of_each_file_it_puts_or_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let (store, ..) = saved(dir.path(), &["a/x.rs", "a/deep/y.rs", "b/z.rs", "c/w.rs"]);
        store.apply(&[("a/x.rs".into(), FileRecord::default())], &["b/z.rs".into()], false).unwrap();
        assert_eq!(marked(&store), ["a", "b"]);
        store.apply_raw(&[("top.rs".into(), Vec::new())], &[], false).unwrap();
        assert_eq!(marked(&store), ["", "a", "b"]);
    }

    #[test]
    fn a_folder_the_snapshot_does_not_know_marks_the_nearest_one_it_does() {
        let dir = tempfile::tempdir().unwrap();
        let (store, ..) = saved(dir.path(), &["a/x.rs", "b/y.rs"]);
        put(&store, "a/new/deeper/n.rs").unwrap();
        assert_eq!(marked(&store), ["a"]);
        put(&store, "fresh/n.rs").unwrap();
        assert_eq!(marked(&store), ["", "a"]);
    }

    #[test]
    fn a_mark_is_on_disk_before_the_write_is_committed() {
        let dir = tempfile::tempdir().unwrap();
        let (store, ..) = saved(dir.path(), &["a/x.rs"]);
        KILL_BEFORE_COMMIT.set(true);
        assert!(put(&store, "a/x.rs").is_err());
        assert!(store.load().unwrap().is_empty(), "nothing was committed");
        drop(store);
        let next = Store::open(dir.path(), &dir.path().join("project"), "fp").unwrap();
        assert_eq!(marked(&next), ["a"]);
    }

    #[test]
    fn a_snapshot_that_cannot_be_marked_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let (store, ..) = saved(dir.path(), &["a/x.rs"]);
        std::fs::create_dir(&store.marks_file).unwrap();
        put(&store, "a/x.rs").unwrap();
        assert!(!store.snapshot_exists());
    }

    #[test]
    fn a_mark_made_while_the_snapshot_is_written_is_not_lost() {
        let dir = tempfile::tempdir().unwrap();
        let (store, data, filter) = saved(dir.path(), &["a/x.rs"]);
        let store = std::sync::Arc::new(store);
        let writer = std::sync::Arc::new(Mutex::new(None));
        let (other, started) = (store.clone(), writer.clone());
        DURING_SAVE.set(Some(Box::new(move || {
            let write = std::thread::spawn(move || put(&other, "a/x.rs").unwrap());
            // Long enough for a write that does not wait to have marked the old snapshot.
            let until = std::time::Instant::now() + std::time::Duration::from_millis(500);
            while !write.is_finished() && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            *started.lock() = Some(write);
        })));
        store.save_snapshot(&data, &filter, not_after()).unwrap();
        writer.lock().take().expect("the hook ran").join().unwrap();
        assert_eq!(marked(&store), ["a"]);
        assert!(store.snapshot_outdated());
    }

    #[test]
    fn a_mark_cut_short_does_not_swallow_the_next() {
        let dir = tempfile::tempdir().unwrap();
        let (store, ..) = saved(dir.path(), &["a/x.rs", "b/y.rs"]);
        std::fs::write(&store.marks_file, b"\0a").unwrap();
        put(&store, "b/y.rs").unwrap();
        assert_eq!(marked(&store), ["b"]);
    }

    #[test]
    fn a_folder_is_marked_once_until_the_next_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let (store, data, filter) = saved(dir.path(), &["a/x.rs"]);
        let size = || std::fs::metadata(&store.marks_file).map_or(0, |m| m.len());
        put(&store, "a/x.rs").unwrap();
        let once = size();
        put(&store, "a/other.rs").unwrap();
        assert_eq!(size(), once);
        store.save_snapshot(&data, &filter, not_after()).unwrap();
        assert_eq!((size(), store.snapshot_outdated()), (0, false));
        assert!(marked(&store).is_empty());
        put(&store, "a/x.rs").unwrap();
        assert_eq!(marked(&store), ["a"]);
    }

    #[test]
    fn a_folder_stale_for_its_rules_stays_so_when_marked() {
        let mut snapshot =
            Snapshot { dirs: "a".into(), dir_ends: vec![0, 1], dir_mtimes: vec![1, STALE], ..Default::default() };
        snapshot.apply_marks(b"\0a/\0\0/\0");
        assert_eq!(snapshot.dir_mtimes, [MARKED, STALE]);
    }

    #[test]
    fn a_write_drops_a_snapshot_that_left_files_out() {
        let dir = tempfile::tempdir().unwrap();
        let (store, mut data, filter) = saved(dir.path(), &["a/x.rs"]);
        // A saved name that does not lead back to the file.
        let odd = dir.path().join("project/a/odd.rs");
        let (entry, symbols) = NewFile::new(odd, "a/other.rs".into(), FileRecord::default());
        data.insert(entry, symbols);
        store.save_snapshot(&data, &filter, not_after()).unwrap();
        store.apply(&[], &[], true).unwrap();
        assert!(!store.snapshot_exists());
    }
}

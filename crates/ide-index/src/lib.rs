//! Background project index (files + symbols).
//!
//! Indexing never blocks the UI: queries answer from whatever is indexed so far
//! and `IdeEvent::IndexState` tells the UI when it is complete ("dumb mode").

use ide_core::{IdeResult, MatchIndices, Range, SharedSink, Subtrees, SymbolKind};
use ide_language::{LanguageRegistry, Syntax};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::thread::JoinHandle;
use std::time::Duration;

mod data;
mod filter;
mod lookup;
mod matching;
pub mod python_library;
mod store;
mod worker;

pub use filter::{ignore_boundary, walk_skips};
pub use worker::MAX_SYMBOL_FILE;
use worker::{Job, MAX_RECENT, Shared};

/// Stack of the indexing threads. Parsing and outlining a deeply nested file (generated
/// code, a big JSON or minified script) recurse as deep as the file nests; the 2 MiB a Rust
/// thread gets by default overflowed on Windows and took the whole IDE down (#5739). Only
/// what a thread touches is committed, so the reservation costs address space, not memory.
const INDEX_STACK: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileMatch {
    pub path: ide_core::IpcPath,
    /// Path relative to the project root, as displayed.
    pub rel_path: String,
    pub score: u32,
    /// Matched UTF-16 indices within `rel_path`.
    pub indices: MatchIndices,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SymbolMatch {
    pub name: String,
    pub kind: SymbolKind,
    pub container: Option<String>,
    pub path: ide_core::IpcPath,
    pub rel_path: String,
    pub range: Range,
    /// Whether the declaration carries its implementation (not a C/C++ prototype).
    pub definition: bool,
    /// Kotlin `object`, `annotation class` or `abstract class` (the kind is `class`).
    #[serde(default)]
    #[specta(optional)]
    pub flavor: Option<ide_core::TypeFlavor>,
    pub score: u32,
    /// Matched UTF-16 indices within `name`.
    pub indices: MatchIndices,
}

/// A class declaration of the index and the base names written in its source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassDecl {
    pub path: PathBuf,
    pub name: String,
    /// Selection range: the class name's identifier.
    pub range: Range,
    /// Bare base names, as written (`class X(pkg.mod.Base)` keeps `Base`).
    pub bases: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SymbolFilter {
    All,
    /// Go to Class (⌘O): classes, interfaces, structs, enums, traits, type aliases.
    Types,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan: Option<ide_core::event::IndexScan>,
    pub indexing: bool,
    pub files: u32,
    pub symbols: u32,
}

/// How many indexed files share an extension (lower case, without the dot).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCount {
    pub extension: String,
    pub files: u32,
}

/// Outcome of a cooperatively interruptible [`ProjectIndex::files_matching_until`] query.
#[derive(Debug, PartialEq, Eq)]
pub enum FilesMatch {
    /// Matching files (up to `limit`).
    Found(Vec<PathBuf>),
    /// The index currently holds no files (`file_count == 0`, either before initial indexing or in
    /// an empty project); callers may fall back to walking the disk.
    Empty,
    /// Cooperative `stopped` predicate tripped before completion.
    Interrupted,
}

pub struct ProjectIndex {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
    root: PathBuf,
}

/// Files that differ between the disk and the index ([`ProjectIndex::disk_changes`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiskChanges {
    pub created: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
}

impl DiskChanges {
    pub fn is_empty(&self) -> bool {
        self.created.is_empty() && self.modified.is_empty() && self.removed.is_empty()
    }
}

/// Folders indexed alongside the internal state root.
#[derive(Clone, Default, PartialEq)]
pub struct IndexRoots {
    pub include_root: bool,
    pub folders: Vec<PathBuf>,
    /// Folders with exclude globs of their own (an attached project's), relative to the folder;
    /// the other folders share the project's.
    pub excludes: std::collections::BTreeMap<PathBuf, Vec<String>>,
}

impl From<Vec<PathBuf>> for IndexRoots {
    fn from(folders: Vec<PathBuf>) -> Self {
        Self { include_root: true, folders, ..Default::default() }
    }
}

/// The work that takes the index from `previous`'s scope to `next`'s.
pub(crate) fn scope_jobs(previous: &filter::PathFilter, next: &filter::PathFilter) -> Vec<Job> {
    let Some((paths, narrowed)) = previous.reopened(next) else { return vec![Job::Rescan] };
    let mut jobs = Vec::new();
    if narrowed {
        jobs.push(Job::PruneExcluded);
    }
    // Only the folders that left the excludes can bring files back: walk those alone, as
    // removed paths are (walked when there, dropped from the index when gone meanwhile).
    if !paths.is_empty() {
        jobs.push(Job::Removed(paths));
    }
    jobs
}

impl ProjectIndex {
    /// Opens (or creates) the persistent index at `cache_dir` and starts a
    /// background full scan that skips files whose content hash is unchanged.
    /// `content_roots` are folders outside `root` indexed with it (not persisted).
    pub fn open(
        root: &Path,
        cache_dir: &Path,
        content_roots: impl Into<IndexRoots>,
        excludes: Vec<String>,
        languages: Arc<LanguageRegistry>,
        syntax: Arc<Syntax>,
        sink: SharedSink,
    ) -> IdeResult<Arc<Self>> {
        let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_owned());
        if !root.is_dir() {
            return Err(ide_core::IdeError::not_found(format!("{} is not a directory", root.display())));
        }
        let store = store::Store::open(cache_dir, &root, &syntax.fingerprint());
        let filter = filter::PathFilter::new(&root, &content_roots.into(), &excludes);
        let shared = Arc::new(Shared::new(filter, languages, syntax, sink, store));
        Self::start(shared, root, true)
    }

    /// An index that never scans or persists anything (a window editing loose
    /// files): queries answer empty, recent files are kept in memory only.
    pub fn unindexed(
        root: &Path,
        languages: Arc<LanguageRegistry>,
        syntax: Arc<Syntax>,
        sink: SharedSink,
    ) -> IdeResult<Arc<Self>> {
        let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_owned());
        let filter = filter::PathFilter::new(&root, &Vec::new().into(), &[]);
        let shared = Arc::new(Shared::new(filter, languages, syntax, sink, None));
        Self::start(shared, root, false)
    }

    fn start(shared: Arc<Shared>, root: PathBuf, scan: bool) -> IdeResult<Arc<Self>> {
        let worker = {
            let shared = shared.clone();
            std::thread::Builder::new()
                .name("openidea-index".into())
                .stack_size(INDEX_STACK)
                .spawn(move || shared.run(scan))
                .map_err(|e| ide_core::IdeError::internal(format!("cannot start indexer: {e}")))?
        };
        Ok(Arc::new(Self { shared, worker: Mutex::new(Some(worker)), root }))
    }

    /// Changes what is indexed besides the root (content roots) and the exclude
    /// globs, rescanning in the background (unchanged files are not re-read).
    /// When the walked roots stay and exclusions only tighten, or drop excludes
    /// naming one path, already-indexed paths are pruned and those paths walked
    /// in place of re-walking the whole project.
    /// Returns whether anything changed.
    pub fn set_scope(&self, content_roots: impl Into<IndexRoots>, excludes: Vec<String>) -> bool {
        let content_roots = content_roots.into();
        let current = self.shared.filter();
        if current.same_config(&content_roots, &excludes) {
            return false;
        }
        let next = std::sync::Arc::new(filter::PathFilter::new(&self.root, &content_roots, &excludes));
        // Compared with the filter this one actually replaces: another scope change may have
        // landed since `current` was read, and the jobs must answer for this step.
        let previous = self.shared.replace_filter(next.clone());
        for job in scope_jobs(&previous, &next) {
            self.shared.enqueue(job);
        }
        true
    }

    /// File types changed (the registry the index shares was updated): re-parses
    /// the files whose language under `before` differs from the current one.
    pub fn languages_changed(&self, before: Arc<LanguageRegistry>) {
        self.shared.enqueue(Job::Reparse(before));
    }

    /// Applies only to the named pass, so a delayed resume cannot affect a later scan.
    pub fn set_scan_paused(&self, id: ide_core::TaskId, paused: bool) {
        self.shared.set_scan_paused(id, paused);
    }

    /// The last successful startup/foreground rescan or bulk index update, once the index worker is idle.
    /// Its process-local identity changes across scans and reopenings, but not ordinary
    /// file updates. LightEdit and cancelled projects never report a revision.
    pub fn settled_revision(&self) -> Option<u64> {
        self.shared.settled_revision()
    }

    pub fn status(&self) -> IndexStatus {
        let d = self.shared.data.read();
        IndexStatus {
            scan: self.shared.scan_state(),
            indexing: self.shared.indexing.load(Ordering::SeqCst),
            files: d.file_count,
            symbols: d.symbol_count,
        }
    }

    /// The extensions of the indexed files, most common first: the project's file
    /// types, for suggestions such as Find in Files' file masks. Dotfiles
    /// (`.gitignore`) have no extension.
    pub fn file_extensions(&self) -> Vec<ExtensionCount> {
        let d = self.shared.data.read();
        let mut counts: HashMap<String, u32> = HashMap::new();
        for (slot, file) in d.files.iter().enumerate() {
            if file.is_none() {
                continue;
            }
            let name = d.name_of(slot as u32);
            if let Some((stem, extension)) = name.rsplit_once('.')
                && !stem.is_empty()
                && !extension.is_empty()
            {
                *counts.entry(extension.to_ascii_lowercase()).or_default() += 1;
            }
        }
        let mut out: Vec<ExtensionCount> =
            counts.into_iter().map(|(extension, files)| ExtensionCount { extension, files }).collect();
        out.sort_by(|a, b| b.files.cmp(&a.files).then_with(|| a.extension.cmp(&b.extension)));
        out
    }

    /// Reuse indexed syntax tags only for the exact text snapshot. Unsaved or
    /// not-yet-indexed contents fall back to the caller's parser.
    pub fn symbols_for_text(&self, path: &Path, text: &str) -> Option<Vec<ide_language::SymbolTag>> {
        let hash = blake3::hash(text.as_bytes());
        let data = self.shared.data.read();
        let file = data.get(path)?;
        if &file.hash != hash.as_bytes() {
            return None;
        }
        let slot = data.slot(path).expect("get found the slot");
        Some(
            data.symbols_of(slot)
                .map(|s| ide_language::SymbolTag {
                    name: s.name.to_string(),
                    kind: s.kind,
                    container: s.container.map(ToString::to_string),
                    range: s.range,
                    definition: s.definition,
                    bases: s.bases.split('\0').filter(|b| !b.is_empty()).map(str::to_owned).collect(),
                    flavor: s.flavor,
                })
                .collect(),
        )
    }

    /// Every class declaration of the indexed project (content roots included) with the
    /// base names written in its source, in path order. The UI builds an inheritance
    /// graph from it, so it needs no language server's type hierarchy.
    pub fn inheritance(&self) -> Vec<ClassDecl> {
        matching::class_decls(&self.shared.data.read())
    }

    /// Bounded file inventory for background plugin indexers; honors the same
    /// project/exclude scope as search, leaves VCS-ignored files out and never
    /// walks the filesystem.
    pub fn files_with_extensions(&self, extensions: &[String], limit: usize) -> Vec<PathBuf> {
        self.files_where(
            |path| path.extension().and_then(|e| e.to_str()).is_some_and(|e| extensions.iter().any(|x| x == e)),
            limit,
        )
    }

    /// Like [`Self::files_with_extensions`], for the files whose path `matches` accepts.
    pub fn files_where(&self, matches: impl Fn(&Path) -> bool, limit: usize) -> Vec<PathBuf> {
        self.shared
            .data
            .read()
            .live()
            .filter(|(_, f, row)| !row.ignored && matches(&f.path))
            .take(limit)
            .map(|(_, f, _)| f.path.to_path_buf())
            .collect()
    }

    /// Fuzzy file search. IDEA-like ranking: file-name matches beat directory
    /// matches; `/` in the query matches path segments; recently opened files boost.
    pub fn find_files(&self, query: &str, limit: usize) -> Vec<FileMatch> {
        let recent = self.shared.recent.lock().clone();
        let d = self.shared.data.read();
        matching::find_files(&d, &matching::Recents::new(&recent), query, Some(&self.root), limit)
    }

    /// All indexed files with this exact basename, for resolving printed source locations.
    /// Unlike interactive fuzzy search, this must not truncate candidates before package matching.
    pub fn files_named(&self, name: &str) -> Vec<PathBuf> {
        let data = self.shared.data.read();
        let mut slots: Vec<u32> = data.slots_named(name).to_vec();
        slots.sort_by(|a, b| {
            let (a, b) = (data.rel_of(*a), data.rel_of(*b));
            a.len().cmp(&b.len()).then_with(|| a.cmp(b))
        });
        slots.into_iter().filter_map(|slot| data.files[slot as usize].as_ref().map(|f| f.path.to_path_buf())).collect()
    }

    /// Exact source candidates for a bounded lookup. Refuse a crowded basename
    /// before collecting paths: truncation could hide an ambiguous declaration.
    pub fn source_candidates(&self, name: &str, limit: usize) -> Option<Vec<PathBuf>> {
        let data = self.shared.data.read();
        let slots = data.slots_named(name);
        if slots.len() > limit {
            return None;
        }
        Some(
            slots
                .iter()
                .filter(|&&slot| !data.ignored_of(slot))
                .filter_map(|&slot| data.files[slot as usize].as_ref())
                .map(|file| file.path.to_path_buf())
                .collect(),
        )
    }

    /// Find exact basenames across the indexed workspace in O(matches) via the basename index.
    pub fn files_with_names(&self, names: &HashSet<&OsStr>) -> Vec<PathBuf> {
        if names.is_empty() {
            return Vec::new();
        }
        let data = self.shared.data.read();
        let mut out = Vec::new();
        for &name in names {
            let Some(name_str) = name.to_str() else {
                return data
                    .live()
                    .filter(|(_, file, row)| !row.ignored && file.path.file_name().is_some_and(|n| names.contains(n)))
                    .map(|(_, file, _)| file.path.to_path_buf())
                    .collect();
            };
            for &slot in data.slots_named(name_str) {
                if let Some(file) = data.files[slot as usize].as_ref()
                    && !data.ignored_of(slot)
                {
                    out.push(file.path.to_path_buf());
                }
            }
        }
        out
    }

    /// Exact folder names in the project scope, including empty folders absent from file search.
    /// Run off the caller's request thread because discovering those folders walks the disk.
    pub fn directories_with_names(&self, names: &HashSet<&OsStr>) -> Vec<PathBuf> {
        if names.is_empty() { Vec::new() } else { self.shared.filter().directories_with_names(names) }
    }

    /// Up to `limit` indexed files below `dir` (VCS-ignored ones left out) whose path relative to
    /// `dir` satisfies `matches`: a file list without walking the disk. `None` while nothing is
    /// indexed yet (first scan without a cache).
    pub fn files_matching(&self, dir: &Path, matches: impl Fn(&Path) -> bool, limit: usize) -> Option<Vec<PathBuf>> {
        match self.files_matching_until(dir, |_| true, matches, limit, &|| false) {
            FilesMatch::Found(files) => Some(files),
            FilesMatch::Empty | FilesMatch::Interrupted => None,
        }
    }

    /// Like [`Self::files_matching`], scanning contiguous [`HotFiles`] with an optional basename
    /// pre-filter for UTF-8 names and cooperative interruption (`stopped`), including lock waits.
    pub fn files_matching_until(
        &self,
        dir: &Path,
        name_matches: impl Fn(&str) -> bool,
        matches: impl Fn(&Path) -> bool,
        limit: usize,
        stopped: &impl Fn() -> bool,
    ) -> FilesMatch {
        let d = loop {
            if stopped() {
                return FilesMatch::Interrupted;
            }
            if let Some(data) = self.shared.data.try_read_for(Duration::from_millis(1)) {
                break data;
            }
        };
        if d.file_count == 0 {
            return FilesMatch::Empty;
        }
        if limit == 0 {
            return FilesMatch::Found(Vec::new());
        }

        let arena = d.hot.text();
        let mut out = Vec::new();
        for (slot, row) in d.hot.rows.iter().enumerate() {
            if slot & 0xfff == 0 && stopped() {
                return FilesMatch::Interrupted;
            }
            if !row.live || row.ignored {
                continue;
            }
            let name = row.name(arena);
            let name_matched = name_matches(name);
            // A rejected display name might contain replacement characters for invalid UTF-8.
            if !name_matched && (row.ascii || !name.contains('\u{fffd}')) {
                continue;
            }
            let Some(file) = &d.files[slot] else { continue };
            if !name_matched && file.path.file_name().and_then(OsStr::to_str).is_some() {
                continue;
            }
            if let Ok(rel) = file.path.strip_prefix(dir)
                && matches(rel)
            {
                out.push(file.path.to_path_buf());
                if out.len() >= limit {
                    break;
                }
            }
        }
        if stopped() {
            return FilesMatch::Interrupted;
        }
        FilesMatch::Found(out)
    }

    /// Fuzzy search for folders that hold indexed files; `rel_path` ends in `/`.
    pub fn find_dirs(&self, query: &str, limit: usize) -> Vec<FileMatch> {
        matching::find_dirs(&self.shared.data.read(), query, Some(&self.root), limit)
    }

    /// Fuzzy symbol search; CamelHump aware (`OCo` → `OrderController`).
    pub fn find_symbols(&self, query: &str, filter: SymbolFilter, limit: usize) -> Vec<SymbolMatch> {
        let recent = self.shared.recent.lock().clone();
        let d = self.shared.data.read();
        matching::find_symbols(&d, &matching::Recents::new(&recent), query, filter, limit)
    }

    /// Scoped symbol search with cooperative interruption, including lock waits.
    /// `None` means interrupted; no partial results are returned.
    pub fn find_symbols_until(
        &self,
        query: &str,
        filter: SymbolFilter,
        limit: usize,
        include: &(impl Fn(&Path) -> bool + Sync),
        stopped: &(impl Fn() -> bool + Sync),
    ) -> Option<Vec<SymbolMatch>> {
        let recent = loop {
            if stopped() {
                return None;
            }
            if let Some(recent) = self.shared.recent.try_lock_for(Duration::from_millis(1)) {
                break recent.clone();
            }
        };
        let data = loop {
            if stopped() {
                return None;
            }
            if let Some(data) = self.shared.data.try_read_for(Duration::from_millis(1)) {
                break data;
            }
        };
        matching::find_symbols_until(&data, &matching::Recents::new(&recent), query, filter, limit, include, stopped)
    }

    /// Symbols named exactly `name` (of `kind`, if given): `.card` selectors for `class="card"`.
    pub fn symbols_named(&self, name: &str, kind: Option<SymbolKind>, limit: usize) -> Vec<SymbolMatch> {
        matching::symbols_named(&self.shared.data.read(), name, kind, limit)
    }

    /// Symbols named exactly `name` (of `kind`, if given) whose file is inside one of `roots`
    /// (the project root plus its configured dependency roots): answers bounded by the cap
    /// never evict matches from a root because another root filled it first.
    pub fn symbols_named_within(
        &self,
        name: &str,
        kind: Option<SymbolKind>,
        roots: &[PathBuf],
        limit: usize,
    ) -> Vec<SymbolMatch> {
        matching::symbols_named_within(&self.shared.data.read(), name, kind, roots, limit)
    }

    /// Symbols of `kind` whose name starts with `prefix`, by path then position.
    pub fn symbols_prefixed(&self, prefix: &str, kind: SymbolKind, limit: usize) -> Vec<SymbolMatch> {
        matching::symbols_prefixed(&self.shared.data.read(), prefix, kind, limit)
    }

    /// Symbols named exactly one of `names` whose file is inside `root`, at most `limit` per name.
    pub fn symbols_named_any(&self, names: &[String], root: &Path, limit: usize) -> Vec<SymbolMatch> {
        // The index uses filesystem spelling, while a saved session may use a path alias.
        let canonical = ide_core::canonicalize(root).ok();
        matching::symbols_named_any(&self.shared.data.read(), names, canonical.as_deref().unwrap_or(root), limit)
    }

    /// Incrementally re-indexes changed paths (called from the vfs watcher).
    /// Cheap: the work is queued for the indexing thread.
    pub fn update(&self, changed: &[PathBuf], removed: &[PathBuf]) {
        let changed: Vec<PathBuf> = changed.iter().filter_map(|p| self.normalize(p)).collect();
        let removed: Vec<PathBuf> = removed.iter().filter_map(|p| self.normalize(p)).collect();
        if !removed.is_empty() {
            self.shared.enqueue(Job::Removed(removed));
        }
        if !changed.is_empty() {
            self.shared.enqueue(Job::Changed(changed));
        }
    }

    /// What changed on disk at or below `paths` since the index last saw it: files it has not
    /// indexed, files whose size or modification time moved, and indexed files that are gone.
    /// Reload from Disk compares against it to find the changes a watcher missed (events the OS
    /// dropped). Leaves VCS-ignored files out and walks on the calling thread; the index itself
    /// is not updated, so the changes can be reported through the watcher like any other.
    pub fn disk_changes(&self, paths: &[PathBuf]) -> DiskChanges {
        let filter = self.shared.filter();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut out = DiskChanges::default();
        let mut seen = HashSet::new();
        for path in paths {
            let Some(path) = self.normalize(path) else { continue };
            let (found, complete) = filter.walk_checked(&path, &cancel);
            let data = self.shared.data.read();
            for f in found {
                if f.ignored || !seen.insert(f.path.clone()) {
                    continue;
                }
                match data.get(&f.path) {
                    None => out.created.push(f.path),
                    Some(entry) => {
                        let slot = data.slot(&f.path).expect("get found the slot");
                        if entry.stale_for(&f, data.ignored_of(slot)) {
                            out.modified.push(f.path);
                        }
                    }
                }
            }
            // After an unreadable entry, a file missing from the walk may still be on disk.
            if complete {
                out.removed.extend(
                    data.live()
                        .filter(|(_, e, row)| !row.ignored && e.path.starts_with(&path) && !seen.contains(&*e.path))
                        .filter(|(_, e, _)| std::fs::symlink_metadata(&e.path).is_err())
                        .map(|(_, e, _)| e.path.to_path_buf()),
                );
            }
        }
        for list in [&mut out.created, &mut out.modified, &mut out.removed] {
            list.sort();
            list.dedup();
        }
        out
    }

    /// The indexed files below any of `folders`, VCS-ignored ones left out. `None` past
    /// `limit`, or when the index is busy: a file watcher waits for this.
    pub fn files_below(&self, folders: &[PathBuf], limit: usize) -> Option<Vec<PathBuf>> {
        let filter = self.shared.filter();
        let data = self.shared.data.try_read_for(Duration::from_millis(100))?;
        let known = |path: &Path| {
            filter.rel(path).is_some_and(|rel| data.dirs.contains_key(format!("{rel}/").as_str()))
                || filter.roots().any(|root| root.starts_with(path))
        };
        let folders = Subtrees::new(folders.iter().map(PathBuf::as_path).filter(|path| known(path)));
        if folders.is_empty() {
            return Some(Vec::new());
        }
        let files = data.live().filter(|(_, e, row)| !row.ignored && folders.contains(&e.path));
        let files: Vec<PathBuf> = files.take(limit + 1).map(|(_, e, _)| e.path.to_path_buf()).collect();
        (files.len() <= limit).then_some(files)
    }

    /// Refreshes ignore matchers and indexed entries in the affected subtrees.
    pub fn ignore_rules_changed(&self, dirs: &[PathBuf]) {
        let filter = self.shared.filter();
        let mut affected = Vec::new();
        for dir in dirs {
            let path = if dir.is_absolute() { dir.clone() } else { self.root.join(dir) };
            let path = ide_core::canonicalize(&path).unwrap_or(path);
            for root in filter.roots() {
                if path.starts_with(root) {
                    affected.push(path.clone());
                    break;
                }
                if root.starts_with(&path) {
                    affected.push(root.to_path_buf());
                }
            }
        }
        if !affected.is_empty() {
            self.shared.enqueue(Job::IgnoreRules(affected));
        }
    }

    /// Boost for "recent files" ranking.
    /// Records a recently opened file; a virtual document's URI (library
    /// class) is kept verbatim, and a file outside the project (a scratch file)
    /// by its absolute path.
    pub fn mark_recent(&self, path: &Path) {
        let Some(path) = self.recent_key(path) else { return };
        {
            let mut r = self.shared.recent.lock();
            r.retain(|p| p != &path);
            r.insert(0, path);
            r.truncate(MAX_RECENT);
        }
        self.shared.enqueue(Job::SaveRecent);
    }

    /// Drops a file from Recent Files (Delete in the ⌘E popup).
    pub fn remove_recent(&self, path: &Path) {
        let Some(path) = self.recent_key(path) else { return };
        {
            let mut r = self.shared.recent.lock();
            let before = r.len();
            r.retain(|p| p != &path);
            if r.len() == before {
                return;
            }
        }
        self.shared.enqueue(Job::SaveRecent);
    }

    /// Recently opened files, most recent first; files deleted since (also while
    /// the IDE was closed) are left out. Virtual documents are always listed.
    pub fn recent_files(&self) -> Vec<PathBuf> {
        let recent = self.shared.recent.lock().clone();
        let filter = self.shared.filter();
        recent
            .into_iter()
            .filter(|p| {
                p.to_str().is_some_and(ide_core::text::is_virtual_uri)
                    || (p.exists() && (!p.starts_with(&self.root) || filter.contains(p)))
            })
            .collect()
    }

    /// Blocks until the initial scan and every queued update has been applied
    /// (tests, benchmarks, headless tools). Returns `false` on timeout.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        self.shared.wait_idle(timeout)
    }

    /// Releases spare memory and compacts the on-disk cache ("Clear caches").
    /// Blocking; call off the UI thread.
    pub fn compact(&self) {
        self.shared.shrink_data();
        if let Some(store) = &self.shared.store {
            if let Err(e) = store.compact() {
                tracing::debug!("index compact: {e}");
            }
            store.release_db();
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// How Recent Files stores `path`: a virtual URI verbatim, a project file normalized,
    /// and an existing file outside the root canonicalized. Excluded files under the root
    /// are left out.
    fn recent_key(&self, path: &Path) -> Option<PathBuf> {
        if path.to_str().is_some_and(ide_core::text::is_virtual_uri) {
            return Some(path.to_owned());
        }
        if let Some(p) = self.normalize(path) {
            return Some(p);
        }
        let p = ide_core::canonicalize(path).ok().filter(|p| p.is_file())?;
        (!p.starts_with(&self.root)).then_some(p)
    }

    /// Absolute path inside the root (or a content root), or `None` for paths outside the project.
    fn normalize(&self, path: &Path) -> Option<PathBuf> {
        let filter = self.shared.filter();
        let root = &self.root;
        let path = if path.is_absolute() { path.to_owned() } else { root.join(path) };
        let path = if filter.contains(&path) {
            path
        } else {
            // Watchers / the UI may report non-canonical spellings (`/tmp` vs `/private/tmp`).
            match ide_core::canonicalize(&path) {
                Ok(p) => p,
                Err(_) => {
                    let parent = ide_core::canonicalize(path.parent()?).ok()?;
                    parent.join(path.file_name()?)
                }
            }
        };
        (filter.contains(&path) && filter.rel(&path).is_some()).then_some(path)
    }
}

/// Files outside the project index, such as the entries of library archives, matched and scored
/// like the index's own files.
pub struct FileList {
    data: data::IndexData,
}

impl FileList {
    /// `files` as (path, the path matched and shown); their order breaks ties between equal matches.
    pub fn new(files: impl IntoIterator<Item = (PathBuf, String)>) -> Self {
        let mut data = data::IndexData::default();
        for (path, rel) in files {
            let (f, symbols) = data::NewFile::new(path, rel, data::FileRecord::default());
            data.insert(f, symbols);
        }
        Self { data }
    }

    pub fn find_files(&self, query: &str, limit: usize) -> Vec<FileMatch> {
        matching::find_files(&self.data, &matching::Recents::new(&[]), query, None, limit)
    }
}

impl Drop for ProjectIndex {
    fn drop(&mut self) {
        self.shared.cancel();
        if let Some(handle) = self.worker.lock().take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests;

/// Synthetic in-memory index for benchmarks (`benches/index.rs`); not a stable API.
#[cfg(any(test, feature = "bench-support"))]
pub mod bench_support {
    use super::*;
    use crate::data::{FileRecord, IndexData, NewFile, StoredSymbol};

    pub struct SyntheticIndex {
        data: IndexData,
        recent: Vec<PathBuf>,
    }

    const ROOT: &str = "/bench";
    const DIRS: &[&str] = &["src", "lib", "app", "core", "ui", "server", "client", "util", "test", "model"];
    const WORDS: &[&str] = &[
        "order", "user", "account", "payment", "invoice", "session", "cache", "event", "report", "search", "index",
        "query", "parser", "token", "render", "layout", "widget", "store", "action", "service",
    ];
    const SUFFIX: &[&str] = &["Controller", "Service", "Repository", "Factory", "Handler", "View", "Model", "Util"];

    /// Parsed files that have yet to be inserted.
    pub struct ClassFiles(Vec<(NewFile, Vec<StoredSymbol>)>);

    impl ClassFiles {
        pub fn paths(&self) -> impl Iterator<Item = &Path> {
            self.0.iter().map(|(file, _)| &*file.entry.path)
        }

        /// The files `keep` takes, given their position, as parsed again.
        pub fn copy_where(&self, keep: impl Fn(usize) -> bool) -> ClassFiles {
            let kept = self.0.iter().enumerate().filter(|(i, _)| keep(*i));
            let parsed = kept.map(|(_, (file, symbols))| {
                let record = FileRecord { symbols: symbols.clone(), ..Default::default() };
                NewFile::new(file.entry.path.to_path_buf(), file.rel.to_string(), record)
            });
            ClassFiles(parsed.collect())
        }

        pub fn append(&mut self, mut more: ClassFiles) {
            self.0.append(&mut more.0);
        }
    }

    /// `files` files named `name`, each in a folder of its own.
    pub fn namesakes(name: &str, files: usize) -> ClassFiles {
        let file = |i: usize| {
            let rel = format!("namesakes/{i}/{name}");
            NewFile::new(PathBuf::from(ROOT).join(&rel), rel, FileRecord::default())
        };
        ClassFiles((0..files).map(file).collect())
    }

    /// A project opened on the empty folder `dir`, then holding `files` below its root.
    pub fn project_with(files: ClassFiles, dir: &Path) -> Arc<ProjectIndex> {
        let (root, cache) = (dir.join("project"), dir.join("cache"));
        std::fs::create_dir_all(&root).expect("project folder");
        let languages = Arc::new(LanguageRegistry::load(None).expect("built-in languages"));
        let syntax = Arc::new(Syntax::new());
        let sink = Arc::new(ide_core::NullSink);
        let project = ProjectIndex::open(&root, &cache, Vec::new(), Vec::new(), languages, syntax, sink)
            .expect("an empty project");
        assert!(project.wait_idle(Duration::from_secs(60)), "the empty project did not finish indexing");
        let mut data = IndexData::default();
        for (mut file, symbols) in files.0 {
            file.entry.path = project.root().join(&*file.rel).into();
            data.insert(file, symbols);
        }
        *project.shared.data.write() = data;
        project
    }

    /// `files` files, each with `classes` classes of `methods` methods; the first class of a file
    /// has a base.
    pub fn class_files(files: usize, classes: usize, methods: usize) -> ClassFiles {
        let file = |i: usize| {
            let w = WORDS[i % WORDS.len()];
            let rel = format!("{}/{w}{i}.java", DIRS[i % DIRS.len()]);
            let mut symbols = Vec::new();
            for c in 0..classes {
                let class = format!("{w}{}{c}", SUFFIX[(i + c) % SUFFIX.len()]);
                let symbol = |name: String, kind, container: Option<&str>| StoredSymbol {
                    name,
                    kind,
                    container: container.map(str::to_owned),
                    range: Range::default(),
                    definition: true,
                    bases: Vec::new(),
                    flavor: None,
                };
                let mut head = symbol(class.clone(), SymbolKind::Class, None);
                if c == 0 {
                    head.bases = vec![format!("Base{}", SUFFIX[i % SUFFIX.len()])];
                }
                symbols.push(head);
                for m in 0..methods {
                    let name = format!("{}By{}{m}", WORDS[(i + m) % WORDS.len()], SUFFIX[m % SUFFIX.len()]);
                    symbols.push(symbol(name, SymbolKind::Method, Some(&class)));
                }
            }
            let record = FileRecord { symbols, ..Default::default() };
            NewFile::new(PathBuf::from(ROOT).join(&rel), rel, record)
        };
        ClassFiles((0..files).map(file).collect())
    }

    impl SyntheticIndex {
        /// `files` files spread over nested directories, each with `symbols_per_file` symbols.
        pub fn new(files: usize, symbols_per_file: usize) -> Self {
            let mut data = IndexData::default();
            let mut seed = 0x9E37_79B9_7F4A_7C15u64;
            let mut next = |n: usize| {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                (seed % n as u64) as usize
            };
            for i in 0..files {
                let depth = 1 + next(4);
                let mut rel = String::new();
                for _ in 0..depth {
                    rel.push_str(DIRS[next(DIRS.len())]);
                    rel.push('/');
                }
                let w = WORDS[next(WORDS.len())];
                let s = SUFFIX[next(SUFFIX.len())];
                rel.push_str(&format!("{w}{s}{i}.rs"));
                let symbols = (0..symbols_per_file)
                    .map(|k| StoredSymbol {
                        name: format!("{}{}{k}", WORDS[next(WORDS.len())], SUFFIX[next(SUFFIX.len())]),
                        kind: if k % 3 == 0 { SymbolKind::Class } else { SymbolKind::Method },
                        container: (k % 3 != 0).then(|| format!("{w}{s}")),
                        range: Range::default(),
                        definition: true,
                        bases: Vec::new(),
                        flavor: None,
                    })
                    .collect();
                let record = FileRecord { symbols, ..Default::default() };
                let (entry, symbols) = NewFile::new(PathBuf::from(ROOT).join(&rel), rel, record);
                data.insert(entry, symbols);
            }
            let recent = data.paths().take(MAX_RECENT).map(Path::to_path_buf).collect();
            Self { data, recent }
        }

        /// [`class_files`] inserted and shrunk.
        pub fn with_classes(files: usize, classes: usize, methods: usize) -> Self {
            let mut index = Self::insert_all(class_files(files, classes, methods));
            index.data.shrink();
            index
        }

        /// An index of `files`, inserted one by one.
        pub fn insert_all(files: ClassFiles) -> Self {
            let mut index = Self { data: IndexData::default(), recent: Vec::new() };
            index.insert(files);
            index
        }

        /// Adds or replaces `files`, one by one.
        pub fn insert(&mut self, files: ClassFiles) {
            for (entry, symbols) in files.0 {
                self.data.insert(entry, symbols);
            }
        }

        /// Releases spare capacity, as after a warm start.
        pub fn shrink(&mut self) {
            self.data.shrink();
        }

        /// Removes `paths` one by one; how many were indexed.
        pub fn remove(&mut self, paths: &[PathBuf]) -> usize {
            paths.iter().filter(|path| self.data.remove(path).is_some()).count()
        }

        /// Rewrites the symbol table, as after replacing many files.
        pub fn compact_symbols(&mut self) {
            self.data.compact_symbols();
        }

        /// Heap bytes of each symbol column and of the symbol text arena.
        pub fn symbol_column_bytes(&self) -> [(&'static str, usize); 7] {
            self.data.syms.column_bytes()
        }

        pub fn file_count(&self) -> u32 {
            self.data.file_count
        }

        pub fn symbol_count(&self) -> u32 {
            self.data.symbol_count
        }

        pub fn find_files(&self, query: &str, limit: usize) -> Vec<FileMatch> {
            matching::find_files(&self.data, &matching::Recents::new(&self.recent), query, None, limit)
        }

        pub fn find_dirs(&self, query: &str, limit: usize) -> Vec<FileMatch> {
            matching::find_dirs(&self.data, query, None, limit)
        }

        pub fn find_symbols(&self, query: &str, filter: SymbolFilter, limit: usize) -> Vec<SymbolMatch> {
            matching::find_symbols(&self.data, &matching::Recents::new(&self.recent), query, filter, limit)
        }

        pub fn symbols_named_within(
            &self,
            name: &str,
            kind: Option<SymbolKind>,
            roots: &[PathBuf],
            limit: usize,
        ) -> Vec<SymbolMatch> {
            matching::symbols_named_within(&self.data, name, kind, roots, limit)
        }

        pub fn symbols_named_any(&self, names: &[String], root: &Path, limit: usize) -> Vec<SymbolMatch> {
            matching::symbols_named_any(&self.data, names, root, limit)
        }

        pub fn inheritance(&self) -> Vec<ClassDecl> {
            matching::class_decls(&self.data)
        }

        /// Writes the warm-start snapshot of this index into `cache`.
        pub fn save_snapshot(&self, cache: &Path) {
            let root = Path::new(ROOT);
            let filter = filter::PathFilter::new(root, &Vec::new().into(), &[]);
            let store = store::Store::open(cache, root, "bench").expect("cache folder");
            let written = store.save_snapshot(&self.data, &filter, std::time::SystemTime::now());
            assert!(written.is_ok());
        }
    }

    /// The warm start of the snapshot [`SyntheticIndex::save_snapshot`] wrote into `cache`,
    /// without checking its files against the disk: decodes it and builds the index.
    pub fn hydrate_snapshot(cache: &Path) -> SyntheticIndex {
        let root = Path::new(ROOT);
        let store = store::Store::open(cache, root, "bench").expect("cache folder");
        let snapshot = store.load_snapshot().expect("a snapshot");
        let files = (0..snapshot.len()).map(|i| (snapshot.file_entry(i, root), i)).collect();
        let mut data = IndexData::default();
        snapshot.load_into(&mut data, files, root);
        data.shrink();
        SyntheticIndex { data, recent: Vec::new() }
    }
}

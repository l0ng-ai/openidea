//! The background indexing thread: initial load + full scan, then incremental
//! updates queued by the watcher.

use crate::data::{FileRecord, IndexData, NewFile, StoredSymbol, ancestors_within, safe_rel, shortest_len};
use crate::filter::{Found, PathFilter, mtime_of};
use crate::store::{IGNORE_FILES, REPO_MARKERS, STALE, Snapshot, Store, has_ignore_input};
use ide_core::event::IndexScan;
use ide_core::{IdeEvent, SharedSink, TaskId};
use ide_language::{LanguageRegistry, Syntax};
use parking_lot::{Condvar, Mutex, RwLock, RwLockWriteGuard};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{OsStr, OsString};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

/// Dedicated pool for background indexing and snapshot hydration: queries hold
/// `IndexData::read` while scanning on the global Rayon pool, so indexing work
/// (which may block on channel backpressure while the index thread waits for
/// `IndexData::write`) must never compete for the same workers.
static INDEX_POOL: LazyLock<rayon::ThreadPool> = LazyLock::new(|| {
    rayon::ThreadPoolBuilder::new()
        .thread_name(|i| format!("openidea-index-{i}"))
        .stack_size(crate::INDEX_STACK)
        .build()
        .expect("cannot build index thread pool")
});

/// Files larger than this are listed but not parsed for symbols.
pub const MAX_SYMBOL_FILE: u64 = 2 * 1024 * 1024;
/// Leading bytes checked for NUL to tell a binary file from text.
const BINARY_SNIFF: usize = 8192;
const CHUNK: usize = 512;
/// Changed files in one folder (when reconciling, indexed ones) from which it is listed with a
/// parallel walker of its own: below it, reading the folder directly measured as fast or faster.
const BUSY_DIR: usize = 1_000;
/// Insert/persist batch of the initial scan's streaming pass.
const SCAN_BATCH: usize = 2048;
/// Maximum files mutated under one `self.data.write()` hold during bulk updates so
/// concurrent queries never wait behind an entire multi-thousand-file batch.
const WRITE_SLICE_FILES: usize = 64;
/// Maximum symbols inserted under one `self.data.write()` hold (at least one file is
/// always inserted per slice so large generated files still make progress).
const WRITE_SLICE_SYMBOLS: usize = 2_048;
/// A warm start re-lists up to this many changed folders, however small the project.
const RELIST_MIN: usize = 64;
/// Beyond that, more than one folder in this many changed and the full walk is used instead.
const RELIST_SHARE: usize = 10;
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
#[cfg(not(test))]
const SNAPSHOT_DELAY: Duration = Duration::from_secs(2);
#[cfg(test)]
const SNAPSHOT_DELAY: Duration = Duration::from_millis(50);
/// The shortest gap between two snapshot refreshes. An index write keeps the snapshot and marks
/// the changed folders (see `Store::apply`), so a later refresh only leaves the next startup more
/// to list; a project whose files keep changing (a log written inside it) would otherwise rewrite
/// it every couple of seconds.
#[cfg(not(test))]
const SNAPSHOT_EVERY: Duration = Duration::from_secs(10);
#[cfg(test)]
const SNAPSHOT_EVERY: Duration = Duration::ZERO;
/// A refresh waits this many times as long as the last one took, up to [`SNAPSHOT_EVERY_MAX`]: in
/// a project of 160 000 files a write takes seconds and holds the disk, and a build writing into
/// it would otherwise have it rewritten every few seconds for minutes (#7363).
const SNAPSHOT_COST_FACTOR: u32 = 30;
const SNAPSHOT_EVERY_MAX: Duration = Duration::from_secs(300);

/// The shortest gap after a snapshot write that took `cost` (none in tests, as [`SNAPSHOT_EVERY`]).
fn snapshot_gap(cost: Duration) -> Duration {
    if cfg!(test) { SNAPSHOT_EVERY } else { gap_after(cost, SNAPSHOT_EVERY) }
}

/// Whether `changed` of the snapshot's `folders` are too many to re-list one by one.
fn too_many_to_relist(changed: usize, folders: usize) -> bool {
    changed > RELIST_MIN.max(folders / RELIST_SHARE)
}

/// Whether the folder `rel` (`""` for the root) or one above it is in `dirs`.
fn at_or_below(rel: &str, dirs: &HashSet<&str>) -> bool {
    let above = rel.rmatch_indices('/').map(|(at, _)| &rel[..at]);
    !dirs.is_empty() && std::iter::once(rel).chain(above).chain(std::iter::once("")).any(|dir| dirs.contains(dir))
}

/// The snapshot's folders that no longer read as saved, by their names relative to the root.
#[derive(Default)]
struct ChangedFolders<'a> {
    /// Still folders, to be listed again.
    stale: HashSet<&'a str>,
    /// No longer folders (removed, or replaced by a file or symlink): their files go.
    gone: HashSet<&'a str>,
}

fn gap_after(cost: Duration, every: Duration) -> Duration {
    every.max(cost.saturating_mul(SNAPSHOT_COST_FACTOR).min(SNAPSHOT_EVERY_MAX))
}
/// A subtree scan with fewer files to parse runs without showing "Indexing" (see `scan`).
const QUIET_SCAN_FILES: usize = 200;
pub(crate) const MAX_RECENT: usize = 50;

/// How a snapshot's folder reads at start-up.
enum Folder {
    Same,
    /// With the names in it now, when it could be listed.
    Stale(Option<HashSet<OsString>>),
    Gone,
}

/// What listing one reported folder found for [`Shared::reconcile`]'s scan.
#[derive(Default)]
struct Listing {
    found: Vec<Found>,
    /// Folders whose indexed files the listing covers at every depth.
    trees: Vec<PathBuf>,
    /// The folder itself, when only its direct files were listed.
    shallow: Option<PathBuf>,
}

pub(crate) enum Job {
    Changed(Vec<PathBuf>),
    Removed(Vec<PathBuf>),
    SaveRecent,
    /// The roots or excludes widened: scan again (unchanged files are kept).
    Rescan,
    /// Exclusions only tightened: drop newly excluded entries in place without walking.
    PruneExcluded,
    IgnoreRules(Vec<PathBuf>),
    /// File types changed: re-parse the indexed files whose language under the
    /// previous registry differs from the current one.
    Reparse(std::sync::Arc<LanguageRegistry>),
}

#[derive(Default)]
struct Queue {
    jobs: VecDeque<Job>,
    busy: bool,
    started: bool,
}

pub(crate) struct Shared {
    filter: RwLock<std::sync::Arc<PathFilter>>,
    pub languages: std::sync::Arc<LanguageRegistry>,
    pub syntax: std::sync::Arc<Syntax>,
    pub sink: SharedSink,
    pub data: RwLock<IndexData>,
    /// Most recent first.
    pub recent: Mutex<Vec<PathBuf>>,
    pub store: Option<Store>,
    pub indexing: AtomicBool,
    pub cancelled: AtomicBool,
    /// Non-cached content reads, including binary/unsupported files; used by tests.
    pub parsed: std::sync::atomic::AtomicUsize,
    /// Most recent successful foreground scan, unique across project incarnations.
    settled_revision: AtomicU64,
    queue: Mutex<Queue>,
    scan_state: Mutex<Option<IndexScan>>,
    scan_resumed: Condvar,
    wake: Condvar,
    idle: Condvar,
    /// Coalesced post-update snapshot refresh.
    snapshot_due: Mutex<Option<Instant>>,
    /// Set when the warm start rejected the snapshot, or listed folders of it again, and had
    /// nothing to write: the guard of that start, which the next snapshot write keeps.
    stale_snapshot: Mutex<Option<SystemTime>>,
    /// When the snapshot was last refreshed, and how long the next one waits after it
    /// (see [`snapshot_gap`]).
    snapshot_saved: Mutex<Option<(Instant, Duration)>>,
    /// Directories whose watcher events still need reconciliation before a
    /// refreshed snapshot can be trusted.
    pending_dirs: Mutex<HashSet<PathBuf>>,
    /// Excess directory counts from a pass that removed nothing. A different discrepancy
    /// can signal a later replacement, so only skip repeated identical counts.
    miscounted: Mutex<HashMap<PathBuf, u32>>,
}

impl Shared {
    pub(crate) fn new(
        filter: PathFilter,
        languages: std::sync::Arc<LanguageRegistry>,
        syntax: std::sync::Arc<Syntax>,
        sink: SharedSink,
        store: Option<Store>,
    ) -> Self {
        Self {
            filter: RwLock::new(std::sync::Arc::new(filter)),
            languages,
            syntax,
            sink,
            data: RwLock::default(),
            recent: Mutex::default(),
            store,
            indexing: AtomicBool::new(true),
            cancelled: AtomicBool::new(false),
            parsed: Default::default(),
            settled_revision: AtomicU64::default(),
            queue: Mutex::default(),
            scan_state: Mutex::default(),
            scan_resumed: Condvar::new(),
            wake: Condvar::new(),
            idle: Condvar::new(),
            snapshot_due: Mutex::default(),
            stale_snapshot: Mutex::default(),
            snapshot_saved: Mutex::default(),
            pending_dirs: Mutex::default(),
            miscounted: Mutex::default(),
        }
    }

    pub(crate) fn filter(&self) -> std::sync::Arc<PathFilter> {
        self.filter.read().clone()
    }

    /// Returns the filter it replaced.
    pub(crate) fn replace_filter(&self, filter: std::sync::Arc<PathFilter>) -> std::sync::Arc<PathFilter> {
        let previous = std::mem::replace(&mut *self.filter.write(), filter);
        // Folders may have left the scope; one that stays pays at most one more pass.
        self.miscounted.lock().clear();
        previous
    }

    pub(crate) fn enqueue(&self, job: Job) {
        self.queue.lock().jobs.push_back(job);
        self.wake.notify_one();
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        {
            let _scan = self.scan_state.lock();
            self.scan_resumed.notify_all();
        }
        let _q = self.queue.lock();
        self.wake.notify_all();
        self.idle.notify_all();
    }

    pub(crate) fn scan_state(&self) -> Option<IndexScan> {
        *self.scan_state.lock()
    }

    pub(crate) fn set_scan_paused(&self, id: TaskId, paused: bool) {
        let mut state = self.scan_state.lock();
        let Some(scan) = state.as_mut().filter(|s| s.id == id) else { return };
        scan.paused = paused;
        self.scan_resumed.notify_all();
        drop(state);
        self.emit_state();
    }

    fn wait_if_paused(&self) -> parking_lot::MutexGuard<'_, Option<IndexScan>> {
        let mut state = self.scan_state.lock();
        while state.is_some_and(|s| s.paused) && !self.is_cancelled() {
            self.scan_resumed.wait(&mut state);
        }
        state
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    /// Blocks until the initial scan and all queued updates are done.
    pub(crate) fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut q = self.queue.lock();
        while !(q.started && !q.busy && q.jobs.is_empty()) {
            if self.is_cancelled() || self.idle.wait_until(&mut q, deadline).timed_out() {
                return q.started && !q.busy && q.jobs.is_empty();
            }
        }
        true
    }

    /// A settled generation is observable only after the worker has drained the work
    /// already queued for it. Ordinary incremental updates don't create generations.
    pub(crate) fn settled_revision(&self) -> Option<u64> {
        let queue = self.queue.lock();
        if !queue.started || queue.busy || !queue.jobs.is_empty() || self.is_cancelled() {
            return None;
        }
        let revision = self.settled_revision.load(Ordering::Acquire);
        (revision != 0).then_some(revision)
    }

    fn mark_settled(&self) {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        self.settled_revision.store(NEXT.fetch_add(1, Ordering::Relaxed), Ordering::Release);
    }

    fn emit_state(&self) {
        let (files, symbols) = {
            let d = self.data.read();
            (d.file_count, d.symbol_count)
        };
        self.sink.emit(IdeEvent::IndexState {
            scan: self.scan_state(),
            indexing: self.indexing.load(Ordering::SeqCst),
            files,
            symbols,
        });
    }

    // ---------------------------------------------------------------- thread

    /// `scan`: load the persisted index and scan the roots before serving updates.
    pub(crate) fn run(&self, scan: bool) {
        {
            let mut q = self.queue.lock();
            q.busy = true;
        }
        if scan {
            let startup_started = Instant::now();
            // A warm start can trust the snapshot when neither the scope nor any
            // directory/file metadata changed. Rebuilding the walk's file list is
            // the expensive part; validate the flat manifest first.
            let snapshot_started = Instant::now();
            let fast = self.try_fast_start();
            let snapshot_elapsed = snapshot_started.elapsed();
            if fast.is_err() && self.is_cancelled() {
                // Closing: the stat loops stopped early, and a fallback walk would only stall the close.
            } else if let Err(reason) = fast {
                let snapshot_guard = SystemTime::now();
                let walk_started = Instant::now();
                let found = self.walk_roots(None);
                let walk_elapsed = walk_started.elapsed();
                let hydration_started = Instant::now();
                self.load_persisted(&found);
                let hydration_elapsed = hydration_started.elapsed();
                let saved = *self.snapshot_saved.lock();
                self.full_scan(Some(found), snapshot_guard);
                // A snapshot rejected as stale stays so when nothing indexed changed (a file created
                // and deleted while the project was closed): replaced after start-up, off its
                // critical path. "index scope changed" is left alone: an extra content root never starts
                // warm, and a changed filter is not handled here. "files left out" is one too: the files
                // may be gone, and while one is still there the scan reads it and writes anyway.
                if matches!(reason, "directory changed" | "ignore files changed" | "files left out")
                    && *self.snapshot_saved.lock() == saved
                    && !self.is_cancelled()
                {
                    *self.stale_snapshot.lock() = Some(snapshot_guard);
                    self.schedule_snapshot();
                }
                if !self.is_cancelled() {
                    tracing::info!(
                        mode = "fallback",
                        reason,
                        snapshot_attempt_ms = snapshot_elapsed.as_millis() as u64,
                        walk_ms = walk_elapsed.as_millis() as u64,
                        hydration_ms = hydration_elapsed.as_millis() as u64,
                        elapsed_ms = startup_started.elapsed().as_millis() as u64,
                        "index startup completed"
                    );
                }
            } else if !self.is_cancelled() {
                tracing::info!(
                    mode = "snapshot",
                    elapsed_ms = startup_started.elapsed().as_millis() as u64,
                    "index startup completed"
                );
            }
        } else {
            self.indexing.store(false, Ordering::SeqCst);
        }
        {
            let mut q = self.queue.lock();
            q.busy = false;
            q.started = true;
            self.idle.notify_all();
        }
        loop {
            let mut save_due = false;
            let jobs: Vec<Job> = {
                let mut q = self.queue.lock();
                loop {
                    if self.is_cancelled() {
                        return;
                    }
                    if !q.jobs.is_empty() {
                        break;
                    }
                    let due = *self.snapshot_due.lock();
                    if let Some(due) = due {
                        if Instant::now() >= due {
                            save_due = true;
                            break;
                        }
                        self.wake.wait_until(&mut q, due);
                    } else {
                        self.wake.wait(&mut q);
                    }
                }
                // Busy for the snapshot pass too: it reconciles the folders reported since the last
                // one, and `wait_idle` must not return halfway through.
                q.busy = true;
                if save_due { Vec::new() } else { q.jobs.drain(..).collect() }
            };
            if save_due {
                self.save_snapshot_now();
            } else {
                self.process(jobs);
            }
            let mut q = self.queue.lock();
            q.busy = false;
            if q.jobs.is_empty() {
                self.idle.notify_all();
            }
        }
    }

    /// Warm start: validate the snapshot's flat directory/file manifest and hydrate
    /// without walking the tree. Folders that changed are then listed again, as the
    /// watcher's rescan does. A changed scope or ignore input outside the project, or
    /// too many changed folders, falls back to the full walk; the error says which,
    /// for the start-up log.
    fn try_fast_start(&self) -> Result<(), &'static str> {
        let started = Instant::now();
        // Taken before anything is read: a change from here on is checked again.
        let guard = SystemTime::now();
        let Some(store) = &self.store else { return Err("no cache") };
        let load_started = Instant::now();
        let Some(snapshot) = store.load_snapshot() else { return Err("no snapshot for this build") };
        let loaded = load_started.elapsed();
        let filter = self.filter();
        if filter.has_extra_roots() || snapshot.filter() != filter.stamp() {
            return Err("index scope changed");
        }
        if snapshot.files_left_out() {
            return Err("files left out");
        }
        // Its own reason, which keeps the fallback from rewriting such a snapshot at every start.
        if snapshot.folders_left_out() {
            return Err("names not valid UTF-8");
        }
        let root = filter.root();
        let validation_started = Instant::now();
        let mut changed = self.changed_folders(&snapshot, root)?;
        let validation_elapsed = validation_started.elapsed();
        let build_started = Instant::now();
        // Files are checked against their folder's listing, one per folder: on Windows the
        // listing carries each entry's metadata, so a share costs a round trip per folder
        // instead of one per file. Elsewhere `DirEntry::metadata` is the same `lstat`.
        let mut by_dir: HashMap<&str, Vec<usize>> = HashMap::new();
        for i in 0..snapshot.len() {
            let rel = snapshot.rel(i);
            if !safe_rel(rel) {
                return Err("file changed");
            }
            let dir = rel.rfind('/').map_or("", |at| &rel[..at]);
            by_dir.entry(dir).or_default().push(i);
        }
        let by_dir: Vec<(&str, Vec<usize>)> = by_dir.into_iter().collect();
        let cancelled = &self.cancelled;
        // Without their symbols, which move from the snapshot into the index below. With each
        // folder's files, whether one of them changed in a folder whose own mtime did not.
        type Checked<'a> = (Vec<(NewFile, usize)>, Option<&'a str>);
        let checked: Option<Vec<Checked<'_>>> = INDEX_POOL.install(|| {
            by_dir
                .par_iter()
                .map(|(dir, files)| {
                    if cancelled.load(Ordering::Relaxed) {
                        return None;
                    }
                    let entries = files.iter().map(|&i| (snapshot.file_entry(i, root), i)).collect();
                    // Listed again below, or dropped.
                    if changed.stale.contains(dir) || at_or_below(dir, &changed.gone) {
                        return Some((entries, None));
                    }
                    let path = if dir.is_empty() { root.to_owned() } else { root.join(dir) };
                    let listed: HashMap<std::ffi::OsString, std::fs::Metadata> = std::fs::read_dir(&path)
                        .into_iter()
                        .flatten()
                        .filter_map(|e| {
                            let e = e.ok()?;
                            Some((e.file_name(), e.metadata().ok()?))
                        })
                        .collect();
                    let same = files.iter().all(|&i| {
                        let rel = snapshot.rel(i);
                        let name = rel.rfind('/').map_or(rel, |at| &rel[at + 1..]);
                        listed.get(std::ffi::OsStr::new(name)).is_some_and(|meta| {
                            meta.is_file() && mtime_of(meta) == snapshot.mtime(i) && meta.len() == snapshot.size(i)
                        })
                    });
                    Some((entries, (!same).then_some(*dir)))
                })
                .collect()
        });
        let built = build_started.elapsed();
        if self.is_cancelled() {
            return Err("cancelled");
        }
        let Some(checked) = checked else { return Err("cancelled") };
        let mut entries: Vec<(NewFile, usize)> = Vec::with_capacity(snapshot.len());
        for (files, changed_in) in checked {
            entries.extend(files);
            changed.stale.extend(changed_in);
        }
        if too_many_to_relist(changed.stale.len() + changed.gone.len(), snapshot.dirs_len()) {
            return Err("directory changed");
        }
        // The folders came out of a hash map; slots follow the snapshot's text instead.
        entries.sort_unstable_by_key(|&(_, file)| file);
        let hydrated = snapshot.len();
        let folder = |rel: &&str| if rel.is_empty() { root.to_owned() } else { root.join(rel) };
        let relist: Vec<PathBuf> = changed.stale.iter().map(folder).collect();
        let gone: HashSet<PathBuf> = changed.gone.iter().map(folder).collect();
        let relisted = relist.len() + gone.len();
        let insert_started = Instant::now();
        // Build and shrink the fresh tables outside the lock so concurrent readers never
        // block while a large snapshot is assembled or compacted.
        let mut data = IndexData::default();
        snapshot.load_into(&mut data, entries, root);
        // Never published: what was below them may now resolve through a symlink.
        let dropped = if gone.is_empty() { Vec::new() } else { data.paths_in_trees(&gone) };
        for path in &dropped {
            data.remove(path);
        }
        data.shrink();
        self.replace_data(data);
        tracing::info!(
            mode = "snapshot",
            snapshot_hydrated = hydrated,
            relisted_folders = relisted,
            load_ms = loaded.as_millis() as u64,
            directory_validation_ms = validation_elapsed.as_millis() as u64,
            file_validation_build_ms = built.as_millis() as u64,
            insert_ms = insert_started.elapsed().as_millis() as u64,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "index snapshot hydrated"
        );
        #[cfg(test)]
        eprintln!(
            "index snapshot: warm start load {loaded:?}, validate/build {built:?}, insert {:?}, total {:?}",
            insert_started.elapsed(),
            started.elapsed()
        );
        let recent = store.load_recent_file().unwrap_or_else(|| {
            let recent = store.load_recent();
            let _ = store.save_recent_file(&recent);
            recent
        });
        let mut r = self.recent.lock();
        for p in recent.into_iter().map(|rel| root.join(rel)) {
            if !r.contains(&p) {
                r.push(p);
            }
        }
        r.truncate(MAX_RECENT);
        drop(r);
        if relisted > 0 {
            self.relist(&relist, &dropped, guard);
        }
        self.indexing.store(false, Ordering::SeqCst);
        self.emit_state();
        // Cached folders may have changed while the project was closed. Only
        // publish a new settled generation after their relisting is complete.
        if !self.is_cancelled() {
            self.mark_settled();
        }
        // The decoded snapshot is gone; hand its memory back as after a full scan.
        ide_core::memory::release_free_pages();
        Ok(())
    }

    /// Stats the snapshot's folders and ignore inputs. `Err` when only the full walk can answer.
    fn changed_folders<'a>(&self, snapshot: &'a Snapshot, root: &Path) -> Result<ChangedFolders<'a>, &'static str> {
        let cancelled = &self.cancelled;
        let folder = |rel: &str| if rel.is_empty() { root.to_owned() } else { root.join(rel) };
        // In parallel: on a network share each stat is a round trip.
        let states: Vec<Folder> = INDEX_POOL.install(|| {
            (0..snapshot.dirs_len())
                .into_par_iter()
                .map(|i| {
                    if cancelled.load(Ordering::Relaxed) {
                        return Folder::Same;
                    }
                    let path = folder(snapshot.dir(i));
                    match std::fs::symlink_metadata(&path) {
                        Ok(meta) if meta.is_dir() && mtime_of(&meta) == snapshot.dir_mtime(i) => Folder::Same,
                        Ok(meta) if meta.is_dir() => Folder::Stale(
                            std::fs::read_dir(path).ok().map(|dir| dir.flatten().map(|e| e.file_name()).collect()),
                        ),
                        Ok(_) => Folder::Gone,
                        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Folder::Gone,
                        Err(_) => Folder::Stale(None),
                    }
                })
                .collect()
        });
        if self.is_cancelled() {
            return Err("cancelled");
        }
        // A case-insensitive file system still stats a folder by the name it had before a rename,
        // so those in a changed folder are looked up by their exact names in its listing.
        let listed: HashMap<&str, &HashSet<OsString>> = states
            .iter()
            .enumerate()
            .filter_map(|(i, state)| match state {
                Folder::Stale(Some(names)) => Some((snapshot.dir(i), names)),
                _ => None,
            })
            .collect();
        let renamed = |dir: &str| {
            let (parent, name) = dir.rsplit_once('/').unwrap_or(("", dir));
            !dir.is_empty() && listed.get(parent).is_some_and(|names| !names.contains(OsStr::new(name)))
        };
        let mut changed = ChangedFolders::default();
        for (i, state) in states.iter().enumerate() {
            if renamed(snapshot.dir(i)) {
                changed.gone.insert(snapshot.dir(i));
                continue;
            }
            match state {
                Folder::Same => {}
                Folder::Stale(_) => {
                    changed.stale.insert(snapshot.dir(i));
                }
                Folder::Gone => {
                    changed.gone.insert(snapshot.dir(i));
                }
            }
        }
        // A folder below a gone one may still stat, through the symlink that replaced it.
        if !changed.gone.is_empty() {
            for i in 0..snapshot.dirs_len() {
                let dir = snapshot.dir(i);
                if at_or_below(dir, &changed.gone) {
                    changed.stale.remove(dir);
                    changed.gone.insert(dir);
                }
            }
        }
        if changed.gone.contains("") || too_many_to_relist(changed.stale.len() + changed.gone.len(), states.len()) {
            return Err("directory changed");
        }
        let below_rules = self.filter().has_rules_above();
        let repositories = (0..snapshot.ignore_len())
            .filter(|&i| below_rules && !snapshot.ignore_external(i))
            .filter_map(|i| snapshot.ignore_path(i).strip_suffix("/.git"));
        let external = crate::store::external_ignore_candidates(root, repositories.map(|dir| root.join(dir)));
        let saved_external: Vec<&str> = (0..snapshot.ignore_len())
            .filter(|&i| snapshot.ignore_external(i))
            .map(|i| snapshot.ignore_path(i))
            .collect();
        if external.len() != saved_external.len()
            || external.iter().zip(&saved_external).any(|(path, saved)| crate::store::exact_text(path) != **saved)
        {
            return Err("ignore files changed");
        }
        // Folders whose ignore rules changed: everything below them is listed again. A nested one
        // saved as STALE counts, since a removed repository marker leaves nothing to compare.
        let mut rules: HashSet<&str> = (0..snapshot.dirs_len())
            .filter(|&i| snapshot.dir_mtime(i) == STALE)
            .map(|i| snapshot.dir(i))
            .filter(|dir| !dir.is_empty())
            .collect();
        let mut recorded: HashSet<&str> = HashSet::new();
        // External entries are in `external`'s order, and read by its real paths.
        let mut real = external.iter();
        for i in 0..snapshot.ignore_len() {
            let saved = snapshot.ignore_path(i);
            let outside = snapshot.ignore_external(i);
            let path = if outside { real.next().cloned().unwrap_or_default() } else { root.join(saved) };
            let meta = std::fs::metadata(path).ok();
            let marker = !outside && REPO_MARKERS.contains(&saved.rsplit('/').next().unwrap_or(saved));
            let same = meta.is_some() == snapshot.ignore_present(i)
                && (marker
                    || meta.is_none_or(|meta| {
                        mtime_of(&meta) == snapshot.ignore_mtime(i) && meta.len() == snapshot.ignore_size(i)
                    }));
            if outside {
                if !same {
                    return Err("ignore files changed");
                }
                continue;
            }
            recorded.insert(saved);
            if !same {
                rules.insert(saved.rfind('/').map_or("", |at| &saved[..at]));
            }
        }
        // A new ignore file changes its folder's mtime.
        for dir in &changed.stale {
            let path = folder(dir);
            let new = IGNORE_FILES.iter().chain(&REPO_MARKERS).any(|name| {
                let rel = if dir.is_empty() { (*name).to_owned() } else { format!("{dir}/{name}") };
                !recorded.contains(rel.as_str()) && has_ignore_input(&path, name)
            });
            if new {
                rules.insert(dir);
            }
        }
        if !rules.is_empty() {
            for i in 0..snapshot.dirs_len() {
                let dir = snapshot.dir(i);
                if at_or_below(dir, &rules) && !changed.gone.contains(dir) {
                    changed.stale.insert(dir);
                }
            }
            if too_many_to_relist(changed.stale.len() + changed.gone.len(), states.len()) {
                return Err("ignore files changed");
            }
        }
        Ok(changed)
    }

    /// Brings a warm start's changed `folders` up to date, and forgets the `dropped` files.
    fn relist(&self, folders: &[PathBuf], dropped: &[PathBuf], guard: SystemTime) {
        let filter = self.filter();
        let deletes: Vec<String> = dropped.iter().filter_map(|p| filter.store_key(p)).collect();
        if !deletes.is_empty() {
            self.persist(&[], &deletes, true);
        }
        // Start-up does not wait for a snapshot write: it follows on the usual schedule.
        let saved = (Instant::now(), SNAPSHOT_EVERY);
        *self.snapshot_saved.lock() = Some(saved);
        // With the start's guard: the listing may write the snapshot itself.
        self.reconcile(folders, guard);
        // Replaced even if nothing indexed changed, or every start would list these again.
        if *self.snapshot_saved.lock() == Some(saved) && !self.is_cancelled() {
            *self.stale_snapshot.lock() = Some(guard);
            self.schedule_snapshot();
        }
        if let Some(store) = &self.store {
            store.release_db();
        }
    }

    fn load_recent(&self, store: &Store, root: &Path) {
        let recent: Vec<PathBuf> = store.load_recent().into_iter().map(|rel| root.join(rel)).collect();
        let mut r = self.recent.lock();
        for p in recent {
            if !r.contains(&p) {
                r.push(p);
            }
        }
        r.truncate(MAX_RECENT);
    }

    fn load_persisted(&self, found: &[Found]) {
        let Some(store) = &self.store else { return };
        let root = self.filter().root().to_owned();
        let seen: HashSet<&Path> = found.iter().map(|f| f.path.as_path()).collect();
        let started = Instant::now();
        match store.load_snapshot() {
            Some(snapshot) => {
                let entries: Vec<(NewFile, Vec<StoredSymbol>)> = INDEX_POOL.install(|| {
                    (0..snapshot.len())
                        .into_par_iter()
                        .filter_map(|i| {
                            let rel = snapshot.rel(i);
                            if !safe_rel(rel) {
                                return None;
                            }
                            let path = root.join(rel);
                            seen.contains(path.as_path()).then(|| snapshot.entry(i, &root))
                        })
                        .collect()
                });
                let mut built = IndexData::default();
                let symbols = entries.iter().map(|(_, symbols)| symbols.len()).sum();
                built.reserve(entries.len(), symbols, 0);
                for (e, symbols) in entries {
                    built.insert(e, symbols);
                }
                let (file_count, symbol_count) = (built.file_count, built.symbol_count);
                self.replace_data(built);
                tracing::info!(
                    "index snapshot: hydrated {} files, {} symbols in {:?}",
                    file_count,
                    symbol_count,
                    started.elapsed()
                );
                #[cfg(test)]
                eprintln!("index snapshot: hydrated {} files in {:?}", file_count, started.elapsed());
            }
            None => match store.load() {
                Ok(records) => {
                    // Fallback for an index that changed since the snapshot: redb
                    // records are decoded one file at a time and filtered by the walk.
                    let entries: Vec<(NewFile, Vec<StoredSymbol>)> = INDEX_POOL.install(|| {
                        records
                            .into_par_iter()
                            .filter(|(rel, _)| {
                                safe_rel(rel) && {
                                    let path = root.join(rel);
                                    seen.contains(path.as_path())
                                }
                            })
                            .map(|(rel, rec)| NewFile::new(root.join(&rel), rel, rec))
                            .collect()
                    });
                    let mut built = IndexData::default();
                    let symbols = entries.iter().map(|(_, symbols)| symbols.len()).sum();
                    built.reserve(entries.len(), symbols, 0);
                    for (e, symbols) in entries {
                        built.insert(e, symbols);
                    }
                    let (file_count, symbol_count) = (built.file_count, built.symbol_count);
                    self.replace_data(built);
                    tracing::info!(
                        "index cache: hydrated {} files, {} symbols in {:?}",
                        file_count,
                        symbol_count,
                        started.elapsed()
                    );
                }
                Err(e) => tracing::warn!("index cache load failed: {e}"),
            },
        }
        self.load_recent(store, &root);
    }

    /// A cancelled scan (project closed) still ends its progress task and the indexing state.
    fn end_scan(&self, task: Option<TaskId>) {
        let Some(task) = task else { return };
        self.indexing.store(false, Ordering::SeqCst);
        self.sink.emit(IdeEvent::Task {
            id: task,
            title: "Indexing".into(),
            message: None,
            fraction: None,
            done: true,
            cancellable: false,
        });
        self.emit_state();
    }

    fn walk_roots(&self, dirs: Option<&[PathBuf]>) -> Vec<Found> {
        let filter = self.filter();
        let roots: Vec<&Path> = match dirs {
            Some(dirs) => dirs.iter().map(PathBuf::as_path).collect(),
            None => filter.roots().collect(),
        };
        let mut found = Vec::new();
        for root in roots {
            found.extend(filter.walk(root, &self.cancelled));
        }
        found
    }

    /// Acquires `self.data` for writing, runs `f`, and hands off fairly to any waiting readers.
    fn write_fair<R>(&self, f: impl FnOnce(&mut IndexData) -> R) -> R {
        let mut d = self.data.write();
        let out = f(&mut d);
        RwLockWriteGuard::unlock_fair(d);
        out
    }

    /// Swaps in a pre-built `IndexData` under a brief write lock and frees the previous one outside it.
    fn replace_data(&self, built: IndexData) {
        let old = self.write_fair(|d| std::mem::replace(d, built));
        drop(old);
    }

    /// Builds a compacted symbol table under a read lock and swaps it in under a brief
    /// write lock if no mutation intervened, dropping the old table outside the lock.
    /// Returns whether a compaction occurred.
    fn compact_syms_off_lock(&self, threshold: bool, shrink: bool) -> bool {
        for _ in 0..3 {
            let built = {
                let d = self.data.read();
                d.syms_need_compact(threshold).then(|| d.build_compacted_syms(shrink))
            };
            let Some((expected_gen, compacted)) = built else { return false };
            let mut slot = Some(compacted);
            let old = self.write_fair(|d| d.install_compacted_syms(expected_gen, &mut slot));
            drop(slot);
            if let Some(old) = old {
                drop(old);
                return true;
            }
        }
        // Fallback if a concurrent writer kept invalidating the read-built copy.
        self.write_fair(|d| {
            if !d.syms_need_compact(threshold) {
                return false;
            }
            d.compact_syms_if_dead();
            if shrink {
                d.shrink_syms();
            }
            true
        })
    }

    /// Runs deferred arena compaction after a bulk insert/remove batch, building compacted
    /// symbol tables under a read lock instead of stalling queries inside a write slice.
    fn compact_if_needed(&self) {
        self.compact_syms_off_lock(true, false);
        if self.data.read().text_arenas_need_compact() {
            self.write_fair(IndexData::compact_text_arenas_if_needed);
        }
    }

    /// Inserts entries in small fair-handed write slices bounded by both file and symbol counts.
    fn insert_chunked(&self, inserts: Vec<(NewFile, Vec<StoredSymbol>)>) {
        let mut iter = inserts.into_iter().peekable();
        while iter.peek().is_some() {
            self.write_fair(|d| {
                let mut files = 0usize;
                let mut symbols = 0usize;
                for (e, syms) in iter.by_ref() {
                    symbols += syms.len();
                    files += 1;
                    d.insert_without_compact(e, syms);
                    if files >= WRITE_SLICE_FILES || symbols >= WRITE_SLICE_SYMBOLS {
                        break;
                    }
                }
            });
        }
        self.compact_if_needed();
    }

    /// Removes `paths` in small fair-handed write slices.
    fn remove_paths_chunked(&self, paths: &[PathBuf]) {
        for chunk in paths.chunks(WRITE_SLICE_FILES) {
            self.write_fair(|d| {
                for path in chunk {
                    d.remove_without_compact(path);
                }
            });
        }
        self.compact_if_needed();
    }

    /// Removes owned `paths` in small fair-handed write slices and returns those that were indexed.
    fn remove_owned_paths_chunked(&self, paths: Vec<PathBuf>) -> Vec<PathBuf> {
        let mut removed = Vec::with_capacity(paths.len());
        let mut iter = paths.into_iter().peekable();
        while iter.peek().is_some() {
            self.write_fair(|d| {
                for path in iter.by_ref().take(WRITE_SLICE_FILES) {
                    if d.remove_without_compact(&path).is_some() {
                        removed.push(path);
                    }
                }
            });
        }
        if !removed.is_empty() {
            self.compact_if_needed();
        }
        removed
    }

    /// Collects files under `dirs` under a read lock, then removes them in bounded write slices.
    pub(crate) fn remove_trees(&self, dirs: &HashSet<PathBuf>) -> Vec<PathBuf> {
        let doomed = self.data.read().paths_in_trees(dirs);
        self.remove_owned_paths_chunked(doomed)
    }

    /// Collects stale files below `dirs` under a read lock, then removes them in bounded write slices.
    fn remove_stale_below(&self, dirs: &HashMap<&Path, u32>, stale: impl Fn(&Path, &Path) -> bool) -> Vec<PathBuf> {
        let doomed = self.data.read().stale_paths_below(dirs, stale);
        self.remove_owned_paths_chunked(doomed)
    }

    /// Releases spare capacity in independent steps, handing off fairly to waiting readers between them.
    pub(crate) fn shrink_data(&self) {
        self.write_fair(IndexData::shrink_file_slots);
        self.write_fair(IndexData::shrink_hot_files);
        self.write_fair(IndexData::shrink_dirs);
        if !self.compact_syms_off_lock(false, true) {
            self.write_fair(IndexData::shrink_syms);
        }
        self.write_fair(IndexData::shrink_by_path);
        self.write_fair(IndexData::shrink_by_name);
    }

    fn full_scan(&self, found: Option<Vec<Found>>, guard: SystemTime) {
        self.scan(None, &[], found, guard);
        self.shrink_data();
        if let Some(store) = &self.store {
            store.release_db();
        }
        // Parsing every file churns through far more memory than the index keeps.
        ide_core::memory::release_free_pages();
    }

    /// Shows "Indexing" (the status flag and a background task) for a scan.
    fn start_scan(&self) -> TaskId {
        self.indexing.store(true, Ordering::SeqCst);
        self.emit_state();
        let task = TaskId::next();
        self.sink.emit(IdeEvent::Task {
            id: task,
            title: "Indexing".into(),
            message: Some("Scanning files…".into()),
            fraction: None,
            done: false,
            cancellable: false,
        });
        task
    }

    /// A full scan shows "Indexing" from the start. A subtree scan (folders the watcher reported,
    /// reconciled after each burst of changes) shows it only once it has
    /// [`QUIET_SCAN_FILES`] or more files to parse: a program writing its log inside the project
    /// would otherwise keep "Indexing" in the status bar for as long as it runs.
    ///
    /// Indexed files the walk didn't see are dropped when they are below one of `dirs` (all of
    /// them for a full scan) or directly in one of `shallow`.
    fn scan(
        &self,
        dirs: Option<&[PathBuf]>,
        shallow: &[PathBuf],
        prewalked: Option<Vec<Found>>,
        guard: SystemTime,
    ) -> Option<ScanCounts> {
        let started = Instant::now();
        let mut task = dirs.is_none().then(|| self.start_scan());

        let filter = self.filter();
        let walk_started = Instant::now();
        let was_prewalked = prewalked.is_some();
        let found = prewalked.unwrap_or_else(|| self.walk_roots(dirs));
        let walk = walk_started.elapsed();
        if self.is_cancelled() {
            self.end_scan(task);
            return None;
        }
        let classify_started = Instant::now();
        let seen: HashSet<&Path> = found.iter().map(|f| f.path.as_path()).collect();
        let stale_roots = ScanStaleRoots::new(dirs, shallow);
        // Walking a folder leaves out the content roots nested below it: their files are not gone.
        let nested: Vec<&Path> = dirs
            .into_iter()
            .flatten()
            .flat_map(|dir| filter.roots_below(dir).map(|(_, root)| root))
            .filter(|root| root.is_dir())
            .collect();
        let left_out = |p: &Path| {
            nested.iter().any(|root| p.starts_with(root))
                && !dirs.into_iter().flatten().any(|dir| p.starts_with(dir) && filter.root_of(dir) == filter.root_of(p))
        };
        let (todo, stale) = {
            let d = self.data.read();
            let todo: Vec<(&Found, Option<ContentHash>)> =
                found.iter().filter_map(|f| prev_hash_if_stale(&d, f).map(|h| (f, h))).collect();
            let stale: Vec<PathBuf> = d
                .paths()
                .filter(|p| stale_roots.contains(p))
                .filter(|p| !seen.contains(p) && !left_out(p))
                .map(Path::to_path_buf)
                .collect();
            (todo, stale)
        };
        let classify = classify_started.elapsed();
        if !stale.is_empty() {
            self.remove_paths_chunked(&stale);
        }
        let index_changed = !stale.is_empty() || !todo.is_empty();
        // A deferred reconciliation can discover a bulk deletion before the
        // watcher reports it. Count removed entries as well as files to parse,
        // without showing a foreground indexing task for deletion-only scans.
        let bulk_changed = todo.len().saturating_add(stale.len()) >= QUIET_SCAN_FILES;
        let stale: Vec<String> = stale.iter().filter_map(|p| filter.store_key(p)).collect();
        if !stale.is_empty() {
            self.persist(&[], &stale, false);
        }

        let total = todo.len();
        if task.is_none() && total >= QUIET_SCAN_FILES {
            task = Some(self.start_scan());
        }
        if let Some(id) = task.filter(|_| total > 0) {
            *self.scan_state.lock() = Some(IndexScan { id, paused: false });
            self.emit_state();
        }
        let update_started = Instant::now();
        let mut laps = ChunkLaps::default();
        {
            // Wait outside the process-wide pool so a paused project leaves its workers
            // available to other projects. Results already in flight are still published.
            let filter = self.filter();
            // Bounded: when inserting and persisting fall behind, the parse waits instead
            // of holding the whole project's records (and their bytes) in the channel.
            let (tx, rx) = std::sync::mpsc::sync_channel::<ParsedFile>(2 * SCAN_BATCH);
            let mut done = 0usize;
            let mut last_progress = Instant::now();
            let pass_started = Instant::now();
            std::thread::scope(|scope| -> () {
                scope.spawn(move || {
                    self.parse_scan_files(&todo, &filter, tx);
                    // `tx` drops here: the consumer's loop ends with the channel.
                });
                let mut batch: Vec<ParsedFile> = Vec::with_capacity(SCAN_BATCH);
                for out in rx {
                    if self.is_cancelled() {
                        break;
                    }
                    batch.push(out);
                    if batch.len() < SCAN_BATCH {
                        continue;
                    }
                    done += batch.len();
                    laps.add(self.publish(batch.drain(..)));
                    if let Some(task) = task
                        && last_progress.elapsed() >= PROGRESS_EVERY
                    {
                        last_progress = Instant::now();
                        self.sink.emit(IdeEvent::Task {
                            id: task,
                            title: "Indexing".into(),
                            message: Some(format!("{done} / {total} files")),
                            fraction: Some(done as f32 / total.max(1) as f32),
                            done: false,
                            cancellable: false,
                        });
                    }
                }
                if !batch.is_empty() && !self.is_cancelled() {
                    done += batch.len();
                    laps.add(self.publish(batch.drain(..)));
                }
            });
            laps.extract = pass_started.elapsed();
        }
        if task.is_some() && total > 0 {
            *self.wait_if_paused() = None;
            self.emit_state();
        }
        if self.is_cancelled() {
            self.end_scan(task);
            return None;
        }
        let durable_started = Instant::now();
        if index_changed {
            self.persist(&[], &[], true);
        }
        let durable = durable_started.elapsed();
        let update_elapsed = update_started.elapsed();
        let snapshot_started = Instant::now();
        let mut deferred_snapshot = false;
        if let Some(store) = &self.store {
            let recent: Vec<String> = self.recent.lock().iter().filter_map(|p| filter.recent_key(p)).collect();
            // process() may already have applied the change and marked the snapshot;
            // a follow-up reconcile scan can have scheduled=0 and still need to write it.
            // Respect the refresh backoff for both full and subtree scans so rapid
            // rescans don't rewrite a multi-second snapshot back-to-back.
            if index_changed
                || !store.snapshot_exists()
                || store.snapshot_outdated()
                || self.stale_snapshot.lock().is_some()
            {
                if self.snapshot_may_refresh() {
                    self.write_snapshot(store, &filter, guard);
                } else {
                    deferred_snapshot = true;
                }
            }
            if let Err(e) = store.save_recent_file(&recent) {
                tracing::warn!("index recent snapshot: {e}");
            }
        }
        let snapshot_elapsed = snapshot_started.elapsed();
        *self.snapshot_due.lock() = None;
        if deferred_snapshot {
            self.schedule_snapshot();
        }
        if let Some(task) = task {
            self.indexing.store(false, Ordering::SeqCst);
            self.sink.emit(IdeEvent::Task {
                id: task,
                title: "Indexing".into(),
                message: None,
                fraction: Some(1.0),
                done: true,
                cancellable: false,
            });
        }
        // The counts may have changed either way.
        self.emit_state();
        if self.is_cancelled() {
            return None;
        }
        if task.is_some() || bulk_changed {
            self.mark_settled();
        }
        laps.outcomes.not_processed += total - laps.outcomes.total();
        let counts = ScanCounts {
            discovered: found.len(),
            metadata_reused: found.len() - total,
            scheduled: total,
            outcomes: laps.outcomes,
        };
        let outcomes = &counts.outcomes;
        let d = self.data.read();
        tracing::info!(
            scope = if dirs.is_some() { "subtree" } else { "full" },
            files = d.file_count,
            symbols = d.symbol_count,
            discovered = counts.discovered,
            metadata_reused = counts.metadata_reused,
            scheduled = counts.scheduled,
            hash_reused = outcomes.hash_reused,
            symbol_extractions = outcomes.symbol_extractions,
            ignored = outcomes.ignored,
            oversized = outcomes.oversized,
            binary = outcomes.binary,
            unsupported = outcomes.unsupported,
            read_failed = outcomes.read_failed,
            not_processed = outcomes.not_processed,
            prewalked = was_prewalked,
            walk_ms = walk.as_millis() as u64,
            classify_ms = classify.as_millis() as u64,
            // Pipeline and update wall times overlap insert/persist; do not sum these fields.
            extract_pipeline_ms = laps.extract.as_millis() as u64,
            insert_ms = laps.insert.as_millis() as u64,
            persist_ms = laps.persist.as_millis() as u64,
            durable_ms = durable.as_millis() as u64,
            update_ms = update_elapsed.as_millis() as u64,
            snapshot_write_ms = snapshot_elapsed.as_millis() as u64,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "index scan completed"
        );
        Some(counts)
    }

    fn parse_scan_files(
        &self,
        todo: &[(&Found, Option<ContentHash>)],
        filter: &std::sync::Arc<PathFilter>,
        tx: std::sync::mpsc::SyncSender<ParsedFile>,
    ) {
        // Keep one parallel pass on the normal path. On pause, collect only the
        // unstarted slices and release the pool before waiting for Resume.
        let mut remaining: Vec<_> = todo.chunks(32).collect();
        while !remaining.is_empty() {
            drop(self.wait_if_paused());
            if self.is_cancelled() {
                break;
            }
            remaining = INDEX_POOL.install(|| {
                remaining
                    .into_par_iter()
                    .filter_map(|chunk| {
                        if self.scan_state().is_some_and(|scan| scan.paused) {
                            return Some(chunk);
                        }
                        chunk.par_iter().for_each(|&(f, prev_hash)| {
                            if let Some(out) = self.parse_found(f, prev_hash, filter) {
                                let _ = tx.send(out);
                            }
                        });
                        None
                    })
                    .collect()
            });
        }
    }

    /// Extracts records in parallel, then publishes them to memory and disk.
    fn index_files(&self, files: &[(Found, Option<ContentHash>)]) -> ChunkLaps {
        let mut laps = ChunkLaps::default();
        let filter = self.filter();
        let started = Instant::now();
        let extracted: Vec<ParsedFile> = INDEX_POOL.install(|| {
            files.par_iter().filter_map(|(f, prev_hash)| self.parse_found(f, *prev_hash, &filter)).collect()
        });
        laps.extract = started.elapsed();
        laps.outcomes.not_processed = files.len() - extracted.len();
        if extracted.is_empty() {
            return laps;
        }
        laps.add(self.publish(extracted.into_iter()));
        laps
    }

    /// Reads and parses one file on `INDEX_POOL` without locking `self.data`,
    /// serializing new records for the cache alongside the parse. `None` when
    /// the file is outside the scope or the scan was cancelled.
    fn parse_found(
        &self,
        f: &Found,
        prev_hash: Option<ContentHash>,
        filter: &std::sync::Arc<PathFilter>,
    ) -> Option<ParsedFile> {
        if self.is_cancelled() {
            return None;
        }
        let (rel, stored) = filter.relative(&f.path)?;
        let key = stored.then(|| rel.to_string());
        let outcome = match self.extract(f, prev_hash) {
            Extracted::Unchanged => ParsedOutcome::Unchanged { mtime: f.mtime, size: f.size, ignored: f.ignored },
            Extracted::New(rec, extraction) => {
                let bytes = key.as_ref().and_then(|_| postcard::to_allocvec(&rec).ok());
                ParsedOutcome::New { rec, bytes, extraction }
            }
        };
        Some(ParsedFile { rel: rel.into_owned(), key, outcome, path: f.path.clone() })
    }

    /// Inserts a parsed batch into the in-memory index and persists the records.
    fn publish(&self, batch: impl Iterator<Item = ParsedFile>) -> ChunkLaps {
        let mut laps = ChunkLaps::default();
        let started = Instant::now();
        let mut inserts: Vec<(NewFile, Vec<StoredSymbol>)> = Vec::new();
        let mut refreshes: Vec<MetadataRefresh> = Vec::new();
        let mut puts: Vec<(String, Vec<u8>)> = Vec::new();
        for out in batch {
            let ParsedFile { rel, key, outcome, path } = out;
            match outcome {
                ParsedOutcome::New { rec, bytes, extraction } => {
                    laps.outcomes.record(extraction);
                    if let (Some(key), Some(bytes)) = (key, bytes) {
                        puts.push((key, bytes));
                    }
                    inserts.push(NewFile::new(path, rel, rec));
                }
                ParsedOutcome::Unchanged { mtime, size, ignored } => {
                    refreshes.push(MetadataRefresh { path, key, mtime, size, ignored });
                }
            }
        }
        self.insert_chunked(inserts);
        let mut refreshed_keys: Vec<(PathBuf, String)> = Vec::new();
        let mut refresh_iter = refreshes.into_iter().peekable();
        while refresh_iter.peek().is_some() {
            self.write_fair(|d| {
                for r in refresh_iter.by_ref().take(WRITE_SLICE_FILES) {
                    if d.refresh_metadata_in_place(&r.path, r.mtime, r.size, r.ignored) {
                        laps.outcomes.record(Extraction::HashReused);
                        if let Some(key) = r.key {
                            refreshed_keys.push((r.path, key));
                        }
                    } else {
                        laps.outcomes.not_processed += 1;
                    }
                }
            });
        }
        // Rebuilding persisted FileRecords only reads `self.data`, so keep it off the write lock.
        let mut key_iter = refreshed_keys.into_iter().peekable();
        while key_iter.peek().is_some() {
            let records: Vec<(String, FileRecord)> = {
                let d = self.data.read();
                key_iter
                    .by_ref()
                    .take(WRITE_SLICE_FILES)
                    .filter_map(|(path, key)| Some((key, d.record(d.slot(&path)?))))
                    .collect()
            };
            for (key, rec) in records {
                if let Ok(bytes) = postcard::to_allocvec(&rec) {
                    puts.push((key, bytes));
                }
            }
        }
        laps.insert = started.elapsed();
        let started = Instant::now();
        self.persist_raw(&puts, &[], false);
        laps.persist = started.elapsed();
        laps
    }

    fn schedule_snapshot(&self) {
        if self.store.is_none() {
            return;
        }
        let mut due = self.snapshot_due.lock();
        if due.is_none() {
            let soonest = self.snapshot_saved.lock().map(|(saved, gap)| saved + gap);
            *due = Some((Instant::now() + SNAPSHOT_DELAY).max(soonest.unwrap_or(Instant::now())));
        }
    }

    /// Whether the gap after the last snapshot write has passed.
    fn snapshot_may_refresh(&self) -> bool {
        self.snapshot_saved.lock().is_none_or(|(saved, gap)| saved.elapsed() >= gap)
    }

    fn write_snapshot(&self, store: &Store, filter: &PathFilter, guard: SystemTime) {
        // The first write after such a start keeps its guard, also when an index write has marked
        // the snapshot since: a change no watcher event reported is not blessed into the new one.
        let guard = self.stale_snapshot.lock().take().map_or(guard, |start| start.min(guard));
        let d = self.data.read();
        let started = Instant::now();
        let outcome = store.save_snapshot(&d, filter, guard);
        let cost = started.elapsed();
        match outcome {
            Ok(stale) => tracing::info!("index snapshot: written in {cost:?}, {stale} stale folders"),
            Err(e) => tracing::warn!("index snapshot: {e}"),
        }
        *self.snapshot_saved.lock() = Some((Instant::now(), snapshot_gap(cost)));
        if store.release_db() {
            ide_core::memory::release_free_pages_soon();
        }
    }

    /// Reconciles the folders the watcher reported since the last snapshot, then refreshes it.
    /// A folder the index has subfolders of is listed one level deep: its own files, plus any
    /// subfolder that appeared (walked whole) or is gone (its files dropped). Walking it whole
    /// would re-read the entire project after every change to a file at its root. A folder without
    /// known subfolders is walked whole, unless listing its few files gives the same.
    ///
    /// `guard` is taken before any folder is listed: one changing after it is not recorded as
    /// seen by a snapshot write made here.
    fn reconcile(&self, dirs: &[PathBuf], guard: SystemTime) {
        let filter = self.filter();
        // For each reported folder: its subfolders with indexed files, and how many indexed files
        // are directly in it.
        let mut known: Vec<(HashSet<PathBuf>, usize)> = vec![Default::default(); dirs.len()];
        {
            let d = self.data.read();
            // Match each path against the reported folders on its ancestor chain: a watcher
            // burst reporting many folders no longer multiplies against every indexed path.
            let reported: HashMap<&Path, usize> = dirs.iter().enumerate().map(|(i, d)| (d.as_path(), i)).collect();
            let shortest = shortest_len(dirs);
            for path in d.paths() {
                for (depth, ancestor) in ancestors_within(path, shortest).skip(1).enumerate() {
                    let Some(&at) = reported.get(ancestor) else { continue };
                    if depth == 0 {
                        known[at].1 += 1;
                    } else if let Ok(rest) = path.strip_prefix(ancestor)
                        && let Some(first) = rest.components().next()
                    {
                        known[at].0.insert(dirs[at].join(first));
                    }
                }
            }
        }
        // Listed on several threads: one after another, a few hundred folders take longer than
        // walking the whole project does.
        let listings: Vec<Listing> = INDEX_POOL.install(|| {
            dirs.par_iter()
                .zip(&known)
                .map(|(dir, (indexed, files))| self.list_reported(&filter, dir, indexed, *files))
                .collect()
        });
        if self.is_cancelled() {
            return;
        }
        let mut found = Vec::new();
        let mut trees = Vec::new();
        let mut shallow = Vec::new();
        for listing in listings {
            found.extend(listing.found);
            trees.extend(listing.trees);
            shallow.extend(listing.shallow);
        }
        // Reported folders may nest; parse each file once.
        let mut unique = HashSet::new();
        found.retain(|f| unique.insert(f.path.clone()));
        self.scan(Some(&trees), &shallow, Some(found), guard);
    }

    /// [`Self::reconcile`]'s listing of one folder, of which the index has `files` files directly
    /// and the subfolders `indexed`.
    fn list_reported(&self, filter: &PathFilter, dir: &Path, indexed: &HashSet<PathBuf>, files: usize) -> Listing {
        let mut listing = Listing::default();
        if self.is_cancelled() {
            return listing;
        }
        // A branch switch touches thousands of folders with a few files each. One replaced by a
        // file is left to the walker, which finds that file.
        let few = files < BUSY_DIR && dir.is_dir();
        if indexed.is_empty() {
            // Whether it has subfolders is checked up to the first one: it may have thousands.
            let listed = (few && files > 0).then(|| filter.list_files([dir], |_| true)).filter(|_| {
                !std::fs::read_dir(dir)
                    .is_ok_and(|entries| entries.flatten().any(|e| e.file_type().is_ok_and(|t| t.is_dir())))
            });
            listing.found = listed.unwrap_or_else(|| filter.walk(dir, &self.cancelled));
            listing.trees.push(dir.to_owned());
            return listing;
        }
        listing.found = if few { filter.list_files([dir], |_| true) } else { filter.list_dir(dir) };
        listing.shallow = Some(dir.to_owned());
        for sub in filter.child_dirs(dir) {
            if !indexed.contains(&sub) {
                listing.found.extend(filter.walk(&sub, &self.cancelled));
                listing.trees.push(sub);
            }
        }
        // Gone from disk; a subfolder only hidden from the listing (an extra content root
        // or a newly excluded folder) is handled by its own root or the rule-change rescan.
        listing.trees.extend(indexed.iter().filter(|sub| std::fs::symlink_metadata(sub).is_err()).cloned());
        listing
    }

    fn save_snapshot_now(&self) {
        let dirs: Vec<PathBuf> = self.pending_dirs.lock().drain().collect();
        if !dirs.is_empty() {
            // Reconcile the directories touched since the last scan before
            // recording their mtimes; otherwise a missed watcher event could be
            // blessed into the manifest.
            self.reconcile(&dirs, SystemTime::now());
            return;
        }
        if let Some(store) = &self.store {
            self.write_snapshot(store, &self.filter(), SystemTime::now());
        }
        *self.snapshot_due.lock() = None;
    }

    fn persist(&self, puts: &[(String, FileRecord)], deletes: &[String], durable: bool) {
        if let Some(store) = &self.store
            && let Err(e) = store.apply(puts, deletes, durable)
        {
            tracing::warn!("index cache write failed: {e}");
        }
    }

    /// [`Self::persist`] for records already serialized by the parse pool.
    fn persist_raw(&self, puts: &[(String, Vec<u8>)], deletes: &[String], durable: bool) {
        if let Some(store) = &self.store
            && let Err(e) = store.apply_raw(puts, deletes, durable)
        {
            tracing::warn!("index cache write failed: {e}");
        }
    }

    fn extract(&self, f: &Found, prev_hash: Option<[u8; 32]>) -> Extracted {
        let mut rec = FileRecord { mtime: f.mtime, size: f.size, ignored: f.ignored, ..Default::default() };
        if f.ignored {
            return Extracted::New(rec, Extraction::Ignored);
        }
        if f.size > MAX_SYMBOL_FILE {
            return Extracted::New(rec, Extraction::Oversized);
        }
        // Sniff the head first: a binary file is classified from its first
        // `BINARY_SNIFF` bytes alone, so it is never read whole or hashed.
        // The language comes from the same bytes, so files whose language has no
        // symbols are never read whole or hashed either.
        let mut bytes = Vec::with_capacity(f.size as usize);
        let mut file = match std::fs::File::open(&f.path) {
            Ok(file) => file,
            Err(e) => {
                tracing::debug!("index: cannot read {}: {e}", f.path.display());
                return Extracted::New(rec, Extraction::ReadFailed);
            }
        };
        if let Err(e) = (&mut file).take(BINARY_SNIFF as u64).read_to_end(&mut bytes) {
            tracing::debug!("index: cannot read {}: {e}", f.path.display());
            return Extracted::New(rec, Extraction::ReadFailed);
        }
        if bytes.contains(&0) {
            self.parsed.fetch_add(1, Ordering::Relaxed);
            return Extracted::New(rec, Extraction::Binary);
        }
        // `BINARY_SNIFF` lies well past `first_line`'s 256-byte cap, so a character
        // cut at the head's end cannot change the detected first line.
        let lang = {
            let head = String::from_utf8_lossy(&bytes);
            self.languages.detect(&f.path, Some(first_line(&head)))
        };
        if !self.syntax.has_symbols(&lang) {
            // Like binary and ignored records, keep the default zero hash: no
            // symbols were stored to look up by content.
            self.parsed.fetch_add(1, Ordering::Relaxed);
            return Extracted::New(rec, Extraction::Unsupported);
        }
        if let Err(e) = file.read_to_end(&mut bytes) {
            tracing::debug!("index: cannot read {}: {e}", f.path.display());
            return Extracted::New(rec, Extraction::ReadFailed);
        }
        rec.hash = *blake3::hash(&bytes).as_bytes();
        if prev_hash == Some(rec.hash) {
            return Extracted::Unchanged;
        }
        self.parsed.fetch_add(1, Ordering::Relaxed);
        let text = String::from_utf8_lossy(&bytes);
        rec.symbols = self
            .syntax
            .tags(&lang, &text)
            .into_iter()
            .map(|t| StoredSymbol {
                name: t.name,
                kind: t.kind,
                container: t.container,
                range: t.range,
                definition: t.definition,
                bases: t.bases,
                flavor: t.flavor,
            })
            .collect();
        Extracted::New(rec, Extraction::Symbols)
    }

    fn prune_excluded(&self, filter: &PathFilter) {
        self.pending_dirs.lock().retain(|d| !filter.is_excluded(d));
        let excluded: Vec<PathBuf> = {
            let d = self.data.read();
            d.paths().filter(|p| filter.is_excluded(p)).map(Path::to_path_buf).collect()
        };
        if !excluded.is_empty() {
            self.remove_paths_chunked(&excluded);
            let deletes: Vec<String> = excluded.iter().filter_map(|p| filter.store_key(p)).collect();
            if !deletes.is_empty() {
                self.persist(&[], &deletes, true);
            }
            self.emit_state();
        }
        self.schedule_snapshot();
    }

    /// The walked folders that were replaced (renamed away and created again, or another folder
    /// moved into place), which the watcher reports as a change to the folder alone. `known`
    /// counts, per walked folder, the files its walk found that are indexed; a folder whose walk
    /// read every entry yet found fewer than the index has below it (less the content roots
    /// nested in it, walked with their own root) has stale entries. Where the count can't be
    /// trusted to cover this folder alone, the entries are kept.
    fn replaced_folders<'a>(
        &self,
        filter: &PathFilter,
        walked: &'a [(PathBuf, std::ops::Range<usize>, bool)],
        known: &[u32],
    ) -> HashMap<&'a Path, u32> {
        let d = self.data.read();
        // Files indexed below a display path, when they are this folder's; `None` when not.
        let below = |rel: &str, abs: &Path| match d.dirs.get(format!("{rel}/").as_str()) {
            Some((path, count, _)) => (path == abs).then_some(*count),
            None => Some(0),
        };
        let mut replaced = HashMap::new();
        for ((dir, _, complete), &known) in walked.iter().zip(known) {
            let Some(rel) = filter.rel(dir).filter(|_| *complete) else { continue };
            let Some(all) = below(&rel, dir).filter(|&all| known < all) else { continue };
            if filter.display_shared(dir, &rel) {
                continue;
            }
            let nested: Option<u32> = filter.roots_below(dir).map(|(name, path)| below(name, path)).sum();
            let Some(nested) = nested else { continue };
            let missing = all.saturating_sub(nested).saturating_sub(known);
            if missing > 0 && self.miscounted.lock().get(dir.as_path()) != Some(&missing) {
                replaced.insert(dir.as_path(), missing);
            }
        }
        replaced
    }

    fn process(&self, jobs: Vec<Job>) {
        let mut changed: Vec<PathBuf> = Vec::new();
        let mut removed: Vec<PathBuf> = Vec::new();
        let mut save_recent = false;
        let mut rescan = false;
        let mut prune_excluded = false;
        let mut rule_dirs = Vec::new();
        let mut reparse: Vec<std::sync::Arc<LanguageRegistry>> = Vec::new();
        for job in jobs {
            match job {
                Job::Changed(p) => changed.extend(p),
                Job::Removed(p) => removed.extend(p),
                Job::SaveRecent => save_recent = true,
                Job::Rescan => rescan = true,
                Job::PruneExcluded => prune_excluded = true,
                Job::IgnoreRules(dirs) => rule_dirs.extend(dirs),
                Job::Reparse(before) => reparse.push(before),
            }
        }
        {
            let mut pending = self.pending_dirs.lock();
            for path in changed.iter().chain(removed.iter()) {
                let dir = if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                    path.clone()
                } else {
                    path.parent().map_or_else(|| path.clone(), Path::to_owned)
                };
                pending.insert(dir);
            }
        }
        if !rule_dirs.is_empty() {
            // Reload ignore files outside the filter write lock; retry only if `set_scope`
            // concurrently swapped the filter while ignore files were being read from disk.
            loop {
                let current = self.filter();
                let reloaded = std::sync::Arc::new(current.reload());
                let mut filter = self.filter.write();
                if !std::sync::Arc::ptr_eq(&*filter, &current) {
                    RwLockWriteGuard::unlock_fair(filter);
                    continue;
                }
                // New ignore rules can change which folders are walked as roots of their own.
                rescan |= filter.reopened(&reloaded).is_none();
                *filter = reloaded;
                RwLockWriteGuard::unlock_fair(filter);
                break;
            }
            let filter = self.filter();
            rule_dirs.sort();
            rule_dirs.dedup();
            let mut roots: Vec<PathBuf> = Vec::new();
            for dir in rule_dirs {
                // A content root nested below another folder is walked on its own.
                if !roots.iter().any(|root| dir.starts_with(root) && filter.root_of(&dir) == filter.root_of(root)) {
                    roots.push(dir);
                }
            }
            if !rescan {
                self.scan(Some(&roots), &[], None, SystemTime::now());
                // That scan leaves out content roots nested below the folders: paths there stay queued.
                let covered = |p: &PathBuf| {
                    roots.iter().any(|root| {
                        p.starts_with(root) && !filter.roots_below(root).any(|(_, nested)| p.starts_with(nested))
                    })
                };
                changed.retain(|p| !covered(p));
                removed.retain(|p| !covered(p));
            }
        }
        if rescan {
            // The scan also picks up whatever `changed` / `removed` reported.
            self.full_scan(None, SystemTime::now());
            changed.clear();
            removed.clear();
        }
        let filter = self.filter();
        if prune_excluded && !rescan {
            self.prune_excluded(&filter);
        }
        let mut touched = false;
        // A large filesystem batch (e.g. a branch checkout) can reindex many
        // files without showing the foreground progress task. Use the same
        // threshold as a foreground subtree scan; small edits are not settles.
        let mut changed_count = 0usize;

        // Removals first; a path removed then re-created shows up in `changed` too.
        let mut deletes = Vec::new();
        // Paths that are not indexed files: removed directories (or files that were never indexed).
        let mut gone_dirs = HashSet::new();
        let mut missing = Vec::new();
        for path in removed {
            if path.exists() {
                changed.push(path);
            } else {
                missing.push(path);
            }
        }
        let mut removed_any = false;
        let mut missing_iter = missing.into_iter().peekable();
        while missing_iter.peek().is_some() {
            self.write_fair(|d| {
                for path in missing_iter.by_ref().take(WRITE_SLICE_FILES) {
                    if d.remove_without_compact(&path).is_some() {
                        touched = true;
                        removed_any = true;
                        changed_count += 1;
                        deletes.extend(filter.store_key(&path));
                    } else {
                        gone_dirs.insert(path);
                    }
                }
            });
        }
        if removed_any {
            self.compact_if_needed();
        }
        let mut files: Vec<Found> = Vec::new();
        let mut seen = HashSet::new();
        let mut by_dir: HashMap<PathBuf, HashSet<PathBuf>> = HashMap::new();
        // Each walked folder and the range of `files` its walk produced.
        let mut walked: Vec<(PathBuf, std::ops::Range<usize>, bool)> = Vec::new();
        for path in changed {
            // A file or symlink replacing a directory has no walk to reconcile. Check the
            // original path before canonicalization redirects a symlink to its target.
            if let Some(rel) = filter.rel(&path)
                && self.data.read().dirs.contains_key(format!("{rel}/").as_str())
                && path.symlink_metadata().is_ok_and(|m| !m.is_dir())
            {
                gone_dirs.insert(path.clone());
            }
            // A watcher path may have a symlink ancestor even when its spelling
            // is inside the root. Resolve it on the worker before reading it.
            let Ok(path) = ide_core::canonicalize(&path) else { continue };
            if !filter.contains(&path) || !seen.insert(path.clone()) {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if filter.is_excluded(&path) {
                continue;
            }
            if meta.is_dir() {
                if self.data.read().slot(&path).is_some() && self.write_fair(|d| d.remove(&path).is_some()) {
                    touched = true;
                    changed_count += 1;
                    deletes.extend(filter.store_key(&path));
                }
                let start = files.len();
                let (found, complete) = filter.walk_checked(&path, &self.cancelled);
                files.extend(found);
                walked.push((path, start..files.len(), complete));
            } else if meta.is_file()
                && let Some(dir) = path.parent()
            {
                by_dir.entry(dir.to_owned()).or_default().insert(path);
            }
        }
        if !gone_dirs.is_empty() {
            let gone = self.remove_trees(&gone_dirs);
            touched |= !gone.is_empty();
            changed_count = changed_count.saturating_add(gone.len());
            deletes.extend(gone.iter().filter_map(|p| filter.store_key(p)));
        }
        if !deletes.is_empty() {
            self.persist(&[], &deletes, false);
        }

        // Listing the folder applies every ignore file (nested, global) to tell ignored files apart.
        let wanted = |path: &Path| path.parent().and_then(|dir| by_dir.get(dir)).is_some_and(|w| w.contains(path));
        // Folders with few changed files are read one after another; a folder
        // with many reads their metadata faster with a parallel walker of its own.
        let (busy, quiet): (Vec<&Path>, Vec<&Path>) =
            by_dir.keys().map(PathBuf::as_path).partition(|dir| by_dir[*dir].len() >= BUSY_DIR);
        for dir in busy {
            let named = &by_dir[dir];
            files.extend(filter.list_dir(dir).into_iter().filter(|f| named.contains(&f.path)));
        }
        files.extend(filter.list_files(quiet, wanted));
        let files: Vec<(Found, Option<ContentHash>)> = if walked.is_empty() {
            let d = self.data.read();
            files.into_iter().filter_map(|f| prev_hash_if_stale(&d, &f).map(|h| (f, h))).collect()
        } else {
            let d = self.data.read();
            let mut known = vec![0u32; walked.len()];
            let mut range = walked.iter().map(|(_, r, _)| r).enumerate().peekable();
            let prev: Vec<Option<Option<ContentHash>>> = files
                .iter()
                .enumerate()
                .map(|(i, f)| {
                    while range.next_if(|(_, r)| r.end <= i).is_some() {}
                    let entry = d.get(&f.path);
                    if entry.is_some()
                        && let Some(&(w, r)) = range.peek()
                        && r.contains(&i)
                    {
                        known[w] += 1;
                    }
                    prev_hash_of(&d, &f.path, f)
                })
                .collect();
            drop(d);
            let replaced = self.replaced_folders(&filter, &walked, &known);
            if !replaced.is_empty() {
                // Anything this batch found stays, whichever walk or listing found it.
                let seen: HashSet<&Path> = files.iter().map(|f| f.path.as_path()).collect();
                let gone = self.remove_stale_below(&replaced, |path, dir| {
                    !seen.contains(path) && filter.root_of(path) == filter.root_of(dir)
                });
                let mut futile = replaced;
                for path in &gone {
                    for dir in path.ancestors().skip(1) {
                        futile.remove(dir);
                    }
                }
                self.miscounted.lock().extend(futile.into_iter().map(|(dir, n)| (dir.to_owned(), n)));
                if !gone.is_empty() {
                    touched = true;
                    changed_count = changed_count.saturating_add(gone.len());
                    let keys: Vec<String> = gone.iter().filter_map(|p| filter.store_key(p)).collect();
                    self.persist(&[], &keys, false);
                }
            }
            files.into_iter().zip(prev).filter_map(|(f, h)| h.map(|h| (f, h))).collect()
        };
        changed_count = changed_count.saturating_add(files.len());
        if !files.is_empty() {
            touched = true;
            for chunk in files.chunks(CHUNK) {
                if self.is_cancelled() {
                    return;
                }
                self.index_files(chunk);
            }
        }
        for before in reparse {
            let affected: Vec<(Found, Option<ContentHash>)> = {
                let d = self.data.read();
                d.paths()
                    .filter(|p| before.detect(p, None) != self.languages.detect(p, None))
                    .filter_map(|p| {
                        let slot = d.slot(p)?;
                        let e = d.files[slot as usize].as_ref()?;
                        Some((
                            Found { path: p.to_path_buf(), mtime: e.mtime, size: e.size, ignored: d.ignored_of(slot) },
                            None,
                        ))
                    })
                    .collect()
            };
            changed_count = changed_count.saturating_add(affected.len());
            if !affected.is_empty() {
                touched = true;
                // The files read the same, so a warm start would keep their old symbols.
                if let Some(store) = &self.store {
                    store.remove_snapshot();
                }
                for chunk in affected.chunks(CHUNK) {
                    if self.is_cancelled() {
                        return;
                    }
                    self.index_files(chunk);
                }
            }
        }
        if save_recent && let Some(store) = &self.store {
            let rels: Vec<String> = self.recent.lock().iter().filter_map(|p| filter.recent_key(p)).collect();
            if let Err(e) = store.save_recent(&rels) {
                tracing::warn!("index cache: saving recent files failed: {e}");
            }
        }
        if touched {
            self.persist(&[], &[], true);
            self.emit_state();
            self.schedule_snapshot();
        }
        if changed_count >= QUIET_SCAN_FILES && !self.is_cancelled() {
            self.mark_settled();
        }
    }
}

type ContentHash = [u8; 32];

/// Reported reconcile folders used to drop indexed paths the walk did not revisit.
struct ScanStaleRoots<'a> {
    full_scan: bool,
    single_tree: Option<&'a Path>,
    trees: HashSet<&'a Path>,
    shallow: HashSet<&'a Path>,
    /// [`shortest_len`] of `trees`.
    shortest: usize,
}

impl<'a> ScanStaleRoots<'a> {
    fn new(trees: Option<&'a [PathBuf]>, shallow: &'a [PathBuf]) -> Self {
        let shallow: HashSet<&Path> = shallow.iter().map(PathBuf::as_path).collect();
        let shortest = shortest_len(trees.unwrap_or_default());
        match trees {
            None => Self { full_scan: true, single_tree: None, trees: HashSet::new(), shallow, shortest },
            Some([]) => Self { full_scan: false, single_tree: None, trees: HashSet::new(), shallow, shortest },
            Some([one]) => {
                let single_tree = Some(one.as_path());
                Self { full_scan: false, single_tree, trees: HashSet::new(), shallow, shortest }
            }
            Some(many) => Self {
                full_scan: false,
                single_tree: None,
                trees: many.iter().map(PathBuf::as_path).collect(),
                shallow,
                shortest,
            },
        }
    }

    fn contains(&self, p: &Path) -> bool {
        if self.full_scan {
            return true;
        }
        if self.single_tree.is_some_and(|dir| p.starts_with(dir)) {
            return true;
        }
        if !self.trees.is_empty() && ancestors_within(p, self.shortest).any(|a| self.trees.contains(a)) {
            return true;
        }
        p.parent().is_some_and(|parent| self.shallow.contains(parent))
    }

    #[cfg(test)]
    fn contains_with_comparisons(&self, p: &Path) -> (bool, usize) {
        let mut comparisons = 0;
        if self.full_scan {
            return (true, comparisons);
        }
        if self.single_tree.is_some_and(|dir| {
            comparisons += 1;
            p.starts_with(dir)
        }) {
            return (true, comparisons);
        }
        if !self.trees.is_empty()
            && ancestors_within(p, self.shortest).any(|a| {
                comparisons += 1;
                self.trees.contains(a)
            })
        {
            return (true, comparisons);
        }
        let hit = p.parent().is_some_and(|parent| {
            comparisons += 1;
            self.shallow.contains(parent)
        });
        (hit, comparisons)
    }
}

/// `Some(prev_hash)` when `f` is missing or stale in `d` (`None` inner hash when
/// the file must be parsed fresh); `None` when `d` is already current for `f`.
fn prev_hash_if_stale(d: &IndexData, f: &Found) -> Option<Option<ContentHash>> {
    prev_hash_of(d, &f.path, f)
}

fn prev_hash_of(d: &IndexData, path: &Path, f: &Found) -> Option<Option<ContentHash>> {
    let Some(slot) = d.slot(path) else {
        return Some(None); // not indexed: parse fresh
    };
    let Some(e) = d.files[slot as usize].as_ref() else {
        return Some(None);
    };
    if e.stale_for(f, d.ignored_of(slot)) { Some((!d.ignored_of(slot)).then_some(e.hash)) } else { None }
}

/// The first line, capped at 256 bytes (for shebang / `<?xml` detection).
fn first_line(text: &str) -> &str {
    let line = text.lines().next().unwrap_or_default();
    let mut end = line.len().min(256);
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    &line[..end]
}

enum Extracted {
    /// Content hash matches the indexed version.
    Unchanged,
    New(FileRecord, Extraction),
}

/// Wall-time laps of one `index_files` chunk, accumulated by the scan.
#[derive(Default)]
struct ChunkLaps {
    extract: Duration,
    insert: Duration,
    persist: Duration,
    outcomes: ExtractionCounts,
}

impl ChunkLaps {
    fn add(&mut self, other: ChunkLaps) {
        self.extract += other.extract;
        self.insert += other.insert;
        self.persist += other.persist;
        self.outcomes.add(other.outcomes);
    }
}

struct MetadataRefresh {
    path: PathBuf,
    key: Option<String>,
    mtime: u64,
    size: u64,
    ignored: bool,
}

enum ParsedOutcome {
    Unchanged { mtime: u64, size: u64, ignored: bool },
    New { rec: FileRecord, bytes: Option<Vec<u8>>, extraction: Extraction },
}

/// One file parsed off the index thread: its outcome ready to publish, with new
/// records already serialized for the cache in parallel with the parse.
struct ParsedFile {
    rel: String,
    /// Cache key; `None` when outside the persisted root.
    key: Option<String>,
    outcome: ParsedOutcome,
    path: PathBuf,
}

/// Mutually exclusive outcomes for this batch, not all files in the index. "Symbols"
/// means tags() was called, even when no symbols were found.
#[derive(Clone, Copy)]
enum Extraction {
    HashReused,
    Symbols,
    Ignored,
    Oversized,
    Binary,
    Unsupported,
    ReadFailed,
}

#[derive(Default, Debug, PartialEq, Eq)]
struct ExtractionCounts {
    hash_reused: usize,
    symbol_extractions: usize,
    ignored: usize,
    oversized: usize,
    binary: usize,
    unsupported: usize,
    read_failed: usize,
    /// Cancellation, a changed root configuration, or a concurrently removed entry.
    not_processed: usize,
}

impl ExtractionCounts {
    fn total(&self) -> usize {
        self.hash_reused
            + self.symbol_extractions
            + self.ignored
            + self.oversized
            + self.binary
            + self.unsupported
            + self.read_failed
            + self.not_processed
    }

    fn record(&mut self, outcome: Extraction) {
        *match outcome {
            Extraction::HashReused => &mut self.hash_reused,
            Extraction::Symbols => &mut self.symbol_extractions,
            Extraction::Ignored => &mut self.ignored,
            Extraction::Oversized => &mut self.oversized,
            Extraction::Binary => &mut self.binary,
            Extraction::Unsupported => &mut self.unsupported,
            Extraction::ReadFailed => &mut self.read_failed,
        } += 1;
    }

    fn add(&mut self, other: Self) {
        self.hash_reused += other.hash_reused;
        self.symbol_extractions += other.symbol_extractions;
        self.ignored += other.ignored;
        self.oversized += other.oversized;
        self.binary += other.binary;
        self.unsupported += other.unsupported;
        self.read_failed += other.read_failed;
        self.not_processed += other.not_processed;
    }
}

struct ScanCounts {
    /// Files yielded by the filtered walker, not every file on disk.
    discovered: usize,
    /// Metadata matched an in-memory entry (possibly loaded from disk cache).
    metadata_reused: usize,
    scheduled: usize,
    outcomes: ExtractionCounts,
}

#[cfg(test)]
mod metric_tests {
    use super::*;
    use crate::tests::{symbol_names, write_at};
    use std::sync::Arc;

    fn index_files<'a>(index: &Shared, files: impl Iterator<Item = &'a Found>, force: bool) -> ExtractionCounts {
        let files: Vec<_> = files
            .map(|f| {
                let hash = if force || f.ignored { None } else { index.data.read().get(&f.path).map(|e| e.hash) };
                (f.clone(), hash)
            })
            .collect();
        index.index_files(&files).outcomes
    }

    fn shared(root: &Path) -> Shared {
        Shared::new(
            PathFilter::new(root, &crate::IndexRoots::from(Vec::new()), &[]),
            Arc::new(LanguageRegistry::load(None).unwrap()),
            Arc::new(Syntax::new()),
            Arc::new(ide_core::NullSink),
            None,
        )
    }

    fn stale_set_naive(paths: &[PathBuf], trees: Option<&[PathBuf]>, shallow: &[PathBuf]) -> (HashSet<PathBuf>, usize) {
        let mut comparisons = 0;
        let stale = paths
            .iter()
            .filter(|p| {
                let under_tree = trees.is_none_or(|dirs| {
                    dirs.iter().any(|dir| {
                        comparisons += 1;
                        p.starts_with(dir)
                    })
                });
                under_tree
                    || p.parent().is_some_and(|parent| {
                        shallow.iter().any(|dir| {
                            comparisons += 1;
                            dir.as_path() == parent
                        })
                    })
            })
            .cloned()
            .collect();
        (stale, comparisons)
    }

    fn stale_set_optimized(
        paths: &[PathBuf],
        trees: Option<&[PathBuf]>,
        shallow: &[PathBuf],
    ) -> (HashSet<PathBuf>, usize) {
        let roots = ScanStaleRoots::new(trees, shallow);
        let mut comparisons = 0;
        let stale = paths
            .iter()
            .filter(|p| {
                let (hit, cost) = roots.contains_with_comparisons(p);
                comparisons += cost;
                hit
            })
            .cloned()
            .collect();
        (stale, comparisons)
    }

    #[test]
    fn ancestors_above_the_reported_folders_are_not_looked_up() {
        let root = Path::new("/a/b/proj");
        // As `join("")` spells a folder, with a trailing separator.
        let dirs = [root.join(""), root.join("src/deep")];
        let file = root.join("src/deep/f.rs");
        let looked: Vec<&Path> = ancestors_within(&file, shortest_len(&dirs)).collect();
        assert_eq!(looked, [file.as_path(), &root.join("src/deep"), &root.join("src"), root]);
    }

    #[test]
    fn reconcile_stale_filter_matches_naive_with_fewer_comparisons() {
        let root = PathBuf::from("/proj");
        let mut paths = Vec::new();
        for i in 0..50 {
            paths.push(root.join(format!("treeA/nested/batch{i}/file.rs")));
            paths.push(root.join(format!("treeB/deep/batch{i}/file.rs")));
        }
        for i in 0..20 {
            paths.push(root.join(format!("shallow/only{i}.rs")));
        }
        for i in 0..20 {
            paths.push(root.join(format!("keep/outside{i}.rs")));
        }
        let nested_trees = vec![root.join("treeA/nested"), root.join("treeB/deep"), root.join("treeB")];
        let shallow_dirs = vec![root.join("shallow")];
        for (label, trees, shallow) in [
            ("full scan", None, vec![]),
            ("empty tree list + shallow", Some(vec![]), shallow_dirs.clone()),
            ("single removed tree", Some(vec![root.join("treeA")]), vec![]),
            ("nested trees + shallow", Some(nested_trees.clone()), shallow_dirs.clone()),
        ] {
            let trees_ref = trees.as_deref();
            let (naive, _) = stale_set_naive(&paths, trees_ref, &shallow);
            let (optimized, _) = stale_set_optimized(&paths, trees_ref, &shallow);
            assert_eq!(naive, optimized, "stale set mismatch for {label}");
        }

        let mut many_trees = nested_trees;
        many_trees.extend((0..50).map(|i| root.join(format!("unrelated/report{i}"))));
        let trees = Some(many_trees);
        let tree_count = trees.as_ref().unwrap().len();
        let keep_root = root.join("keep");
        let outside_only: Vec<PathBuf> = paths.iter().filter(|p| p.starts_with(&keep_root)).cloned().collect();
        let (_, naive_outside) = stale_set_naive(&outside_only, trees.as_deref(), &[]);
        let (_, opt_outside) = stale_set_optimized(&outside_only, trees.as_deref(), &[]);
        assert_eq!(
            naive_outside,
            outside_only.len() * tree_count,
            "without a tree prefix match the nested loop checks every removed tree"
        );
        assert_eq!(
            opt_outside,
            outside_only
                .iter()
                .map(|p| ScanStaleRoots::new(trees.as_deref(), &[]).contains_with_comparisons(p).1)
                .sum::<usize>(),
            "one ancestor walk per path, independent of how many trees were reported"
        );
        assert!(
            opt_outside < naive_outside,
            "ancestor lookup ({opt_outside}) should beat nested-loop ({naive_outside}) when many trees are reported"
        );

        let (_, naive_cmp) = stale_set_naive(&paths, trees.as_deref(), &shallow_dirs);
        let (_, opt_cmp) = stale_set_optimized(&paths, trees.as_deref(), &shallow_dirs);
        assert!(
            opt_cmp < naive_cmp,
            "optimized comparisons ({opt_cmp}) should beat nested-loop ({naive_cmp}) on the mixed fixture"
        );
        let roots = ScanStaleRoots::new(trees.as_deref(), &shallow_dirs);
        let per_path: usize = paths.iter().map(|p| roots.contains_with_comparisons(p).1).sum();
        assert_eq!(opt_cmp, per_path, "one ancestor walk (plus shallow parent check) per indexed path");
    }

    /// `set_scope` queues a reopened folder as removed: excluded, deleted and reopened before
    /// the worker ran, its old files go.
    #[test]
    fn a_folder_reopened_after_it_was_deleted_leaves_the_index() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("build")).unwrap();
        std::fs::write(root.join("build/gen.rs"), "fn generated() {}\n").unwrap();
        std::fs::write(root.join("keep.rs"), "fn kept() {}\n").unwrap();
        let shared = shared(&root);
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(shared.data.read().file_count, 2);

        std::fs::remove_dir_all(root.join("build")).unwrap();
        // `/build` added then dropped again, both queued before the worker ran.
        let filter = |excludes: &[&str]| {
            let excludes: Vec<String> = excludes.iter().map(|e| (*e).to_owned()).collect();
            Arc::new(PathFilter::new(&root, &crate::IndexRoots::from(Vec::new()), &excludes))
        };
        let (before, excluded, reopened) = (shared.filter(), filter(&["/build"]), filter(&[]));
        let mut jobs = crate::scope_jobs(&before, &excluded);
        jobs.extend(crate::scope_jobs(&excluded, &reopened));
        shared.replace_filter(reopened);
        shared.process(jobs);

        let data = shared.data.read();
        assert_eq!(data.file_count, 1);
        assert!(data.get(&root.join("build/gen.rs")).is_none());
    }

    /// Ignore rules that change in the same batch rescan the project's folder, whose walk leaves
    /// a content root nested in an ignored folder to its own walk: a folder reopened there is not
    /// covered by that scan.
    #[test]
    fn a_folder_reopened_in_a_nested_content_root_is_walked_beside_an_ignore_rule_rescan() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let sdk = root.join("vendor/sdk");
        std::fs::create_dir_all(sdk.join("build")).unwrap();
        std::fs::write(root.join(".gitignore"), "vendor/\n").unwrap();
        std::fs::write(sdk.join("build/Foo.java"), "class Foo {}\n").unwrap();
        let roots = |excludes: &[&str]| crate::IndexRoots {
            include_root: true,
            folders: vec![sdk.clone()],
            excludes: [(sdk.clone(), excludes.iter().map(|e| (*e).to_owned()).collect())].into(),
        };
        let shared = shared(&root);
        shared.replace_filter(Arc::new(PathFilter::new(&root, &roots(&["/build"]), &[])));
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        let indexed = |name: &str| shared.data.read().get(&sdk.join(name)).is_some();
        assert!(!indexed("build/Foo.java"));

        let next = Arc::new(PathFilter::new(&root, &roots(&[]), &[]));
        let mut jobs = vec![Job::IgnoreRules(vec![root.clone()])];
        jobs.extend(crate::scope_jobs(&shared.replace_filter(next.clone()), &next));
        shared.process(jobs);

        assert!(indexed("build/Foo.java"));
    }

    /// A content root resolving elsewhere when ignore rules reload is walked again: the scope
    /// changes compare filters, so a reload must not leave one in place that walks other folders.
    #[cfg(unix)]
    #[test]
    fn ignore_rules_reloading_a_content_root_that_now_resolves_elsewhere_walk_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(dir.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        for (v, name) in [("v1", "Old"), ("v2", "New")] {
            std::fs::create_dir_all(base.join(v)).unwrap();
            std::fs::write(base.join(v).join(format!("{name}.java")), format!("class {name} {{}}\n")).unwrap();
        }
        let link = base.join("current");
        std::os::unix::fs::symlink(base.join("v1"), &link).unwrap();
        let shared = shared(&root);
        shared.replace_filter(Arc::new(PathFilter::new(&root, &crate::IndexRoots::from(vec![link.clone()]), &[])));
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert!(shared.data.read().get(&base.join("v1/Old.java")).is_some());

        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(base.join("v2"), &link).unwrap();
        shared.process(vec![Job::IgnoreRules(vec![root.clone()])]);

        let data = shared.data.read();
        assert!(data.get(&base.join("v1/Old.java")).is_none());
        assert!(data.get(&base.join("v2/New.java")).is_some());
    }

    #[test]
    fn reconcile_settles_bulk_removals_without_a_foreground_task() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let gone = root.join("gone");
        std::fs::create_dir(&gone).unwrap();
        for i in 0..QUIET_SCAN_FILES {
            std::fs::write(gone.join(format!("f{i}.rs")), "fn indexed() {}").unwrap();
        }
        let small = root.join("small.rs");
        std::fs::write(&small, "fn small() {}").unwrap();
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        let initial = shared.settled_revision.load(Ordering::Acquire);
        assert!(initial > 0);
        assert_eq!(shared.data.read().file_count as usize, QUIET_SCAN_FILES + 1);

        std::fs::remove_file(&small).unwrap();
        shared.reconcile(std::slice::from_ref(&root), SystemTime::now());
        assert_eq!(shared.settled_revision.load(Ordering::Acquire), initial, "single removal is not a settle");
        assert_eq!(shared.data.read().file_count as usize, QUIET_SCAN_FILES);

        // A deferred snapshot pass can observe the deletion before the
        // watcher's Removed job arrives. It must announce a bulk settle too.
        std::fs::remove_dir_all(&gone).unwrap();
        shared.reconcile(std::slice::from_ref(&gone), SystemTime::now());
        assert_eq!(shared.data.read().file_count, 0);
        let removed = shared.settled_revision.load(Ordering::Acquire);
        assert!(removed > initial, "bulk removal discovered by reconciliation must settle");
        assert!(shared.scan_state().is_none());
        shared.process(vec![Job::Removed(vec![gone])]);
        assert_eq!(
            shared.settled_revision.load(Ordering::Acquire),
            removed,
            "late watcher event must not settle twice"
        );
    }

    #[test]
    fn removed_subtree_costs_one_key_scan_per_batch() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let mut batch = std::collections::BTreeSet::new();
        for i in 0..40 {
            let sub = root.join("gone").join(format!("p{}", i / 10));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("f{i}.txt")), "x").unwrap();
            batch.extend([sub.join(format!("f{i}.txt")), sub, root.join("gone")]);
        }
        std::fs::write(root.join("keep.txt"), "x").unwrap();
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(shared.data.read().file_count, 41);

        std::fs::remove_dir_all(root.join("gone")).unwrap();
        shared.data.read().reset_key_scans();
        // The watcher's batches are sorted: each directory precedes its children.
        shared.process(vec![Job::Removed(batch.into_iter().collect())]);

        let data = shared.data.read();
        assert_eq!(data.file_count, 1);
        assert!(data.get(&root.join("keep.txt")).is_some());
        assert!(data.key_scans() <= 1, "{} full key scans for one removed subtree", data.key_scans());
    }

    #[test]
    fn batch_removal_handles_files_dirs_recreated_and_unknown_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        for rel in ["gone/a.txt", "gone/deep/b.txt", "kept/c.txt", "redo/d.txt", "redo/e.txt", "lone.txt", "stay.txt"] {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(shared.data.read().file_count, 7);

        std::fs::remove_dir_all(root.join("gone")).unwrap();
        std::fs::remove_file(root.join("lone.txt")).unwrap();
        std::fs::remove_file(root.join("redo/e.txt")).unwrap();
        let outside = root.join("never/indexed/f.txt");
        let removed = [
            root.join("gone/deep/b.txt"),
            root.join("gone"),
            root.join("gone/deep"),
            root.join("lone.txt"),
            root.join("redo"),
            root.join("redo/e.txt"),
            root.join("stay.txt"),
            outside,
        ];
        shared.process(vec![Job::Removed(removed.to_vec())]);

        let data = shared.data.read();
        let mut left: Vec<_> = data.paths().map(|p| p.strip_prefix(&root).unwrap().to_owned()).collect();
        left.sort();
        // `redo` and `stay.txt` still exist: they are re-read, not dropped.
        assert_eq!(left, ["kept/c.txt", "redo/d.txt", "stay.txt"].map(PathBuf::from));
    }

    #[test]
    fn streaming_scan_counts_full_batch_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let count = SCAN_BATCH + 3;
        for i in 0..count {
            std::fs::write(root.join(format!("file_{i}.unknown")), "plain").unwrap();
        }
        let cold = shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!((cold.discovered, cold.metadata_reused, cold.scheduled), (count, 0, count));
        assert_eq!(cold.outcomes, ExtractionCounts { unsupported: count, ..Default::default() });
        assert_eq!(shared.data.read().file_count as usize, count);
        let hot = shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!((hot.discovered, hot.metadata_reused, hot.scheduled), (count, count, 0));
        assert_eq!(hot.outcomes.total(), 0);
    }

    #[test]
    fn removed_entry_is_not_counted_as_hash_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let path = root.join("main.rs");
        std::fs::write(&path, "fn main() {}").unwrap();
        shared.scan(None, &[], None, SystemTime::now()).unwrap();
        let (found, hash) = {
            let data = shared.data.read();
            let e = data.get(&path).unwrap();
            let slot = data.slot(&path).unwrap();
            (Found { path: path.clone(), mtime: e.mtime, size: e.size, ignored: data.ignored_of(slot) }, e.hash)
        };
        let parsed = shared.parse_found(&found, Some(hash), &shared.filter()).unwrap();
        shared.data.write().remove(&path).unwrap();
        let counts = shared.publish(std::iter::once(parsed)).outcomes;
        assert_eq!(counts, ExtractionCounts { not_processed: 1, ..Default::default() });
        assert_eq!(shared.data.read().file_count, 0);
    }

    #[test]
    fn scan_distinguishes_cold_metadata_and_hash_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let path = root.join("main.rs");
        std::fs::write(&path, "fn main() {}\n").unwrap();
        let shared = shared(&root);
        let cold = shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!((cold.discovered, cold.metadata_reused, cold.scheduled), (1, 0, 1));
        assert_eq!(cold.outcomes, ExtractionCounts { symbol_extractions: 1, ..Default::default() });
        let hot = shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!((hot.discovered, hot.metadata_reused, hot.scheduled), (1, 1, 0));
        assert_eq!(hot.outcomes, ExtractionCounts::default());
        // Force a metadata mismatch without a timestamp-resolution-dependent sleep.
        let mut rec = {
            let data = shared.data.read();
            data.record(data.slot(&path).unwrap())
        };
        rec.mtime = rec.mtime.wrapping_add(1);
        let (entry, symbols) = NewFile::new(path.clone(), "main.rs".into(), rec);
        shared.data.write().insert(entry, symbols);
        let touched = shared.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!((touched.discovered, touched.metadata_reused, touched.scheduled), (1, 0, 1));
        assert_eq!(touched.outcomes, ExtractionCounts { hash_reused: 1, ..Default::default() });
        assert_eq!(shared.data.read().symbol_count, 1);
    }

    /// The write that replaces a rejected snapshot keeps the fallback walk's guard: a file created
    /// since, which no watcher event may report, is not blessed into it, and the snapshot on disk
    /// stays for the next start to hydrate from.
    #[test]
    fn a_kept_guard_still_discards_later_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("b")).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        let store = index.store.as_ref().unwrap();
        std::thread::sleep(Duration::from_millis(20));
        *index.stale_snapshot.lock() = Some(SystemTime::now());
        *index.snapshot_saved.lock() = None;
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("b/new.rs"), "fn new() {}\n").unwrap();
        index.save_snapshot_now();
        assert!(index.snapshot_saved.lock().is_some(), "the replacement was not attempted");
        assert!(store.snapshot_exists(), "the snapshot on disk was dropped");
        let snapshot = store.load_snapshot().unwrap();
        let b = (0..snapshot.dirs_len()).find(|&i| snapshot.dir(i) == "b").unwrap();
        assert_ne!(snapshot.dir_mtime(b), mtime_of(&std::fs::metadata(root.join("b")).unwrap()), "blessed b/");
        assert!(index.stale_snapshot.lock().is_none(), "kept for one write only");
    }

    /// Any scan after the rejected start replaces the snapshot, also one that indexes nothing new
    /// and clears the pending timer.
    #[test]
    fn a_scan_replaces_a_rejected_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        *index.stale_snapshot.lock() = Some(SystemTime::now());
        *index.snapshot_saved.lock() = None;
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert!(index.snapshot_saved.lock().is_some());
        assert!(index.stale_snapshot.lock().is_none());
    }

    /// A snapshot holding a name that was not UTF-8 fails every warm start. It is rejected for that
    /// reason, which the fallback does not replace: rewriting it at every start would not help.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_snapshot_with_lossy_names_is_rejected_for_that_reason() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join(std::ffi::OsStr::from_bytes(b"bad\xff"))).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(index.try_fast_start(), Err("names not valid UTF-8"));
    }

    /// U+FFFD in a name is valid UTF-8, so such a snapshot is checked like any other and a
    /// changed folder is listed again.
    #[test]
    fn a_change_in_a_folder_named_with_u_fffd_is_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("a\u{fffd}")).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("a\u{fffd}/new.rs"), "fn new() {}\n").unwrap();
        assert_eq!(index.try_fast_start(), Ok(()));
        assert!(index.data.read().slot(&root.join("a\u{fffd}/new.rs")).is_some());
    }

    #[test]
    fn a_file_of_an_outside_content_root_does_not_count_as_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let outside = project_at(dir.path().join("outside"), &["lib.rs"]);
        let mut index = shared(&root);
        index.replace_filter(Arc::new(PathFilter::new(&root, &crate::IndexRoots::from(vec![outside]), &[])));
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(index.data.read().file_count, 2);
        let snapshot = index.store.as_ref().unwrap().load_snapshot().unwrap();
        assert_eq!((snapshot.len(), snapshot.files_left_out()), (1, false));
    }

    /// Paths below the root are what is saved, so the root's own name does not matter.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_project_with_an_unreadable_name_starts_warm() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let name = std::ffi::OsStr::from_bytes(b"project\xff");
        let root = project_at(dir.path().join(name), &["main.rs", ".gitignore"]);
        let open = scanned(root, dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    fn outside_ignore(path: PathBuf) {
        crate::store::EXTRA_IGNORE.set(Some(path));
    }

    /// Two files outside the project whose names read alike as text, with different rules of equal
    /// size and time.
    #[cfg(target_os = "linux")]
    fn lookalike_ignore_files(dir: &Path) -> (PathBuf, PathBuf) {
        use std::os::unix::ffi::OsStrExt;
        let time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let [first, second] = [(&b"ignore\xfe"[..], "one\n"), (b"ignore\xff", "two\n")].map(|(name, rules)| {
            let file = dir.join(std::ffi::OsStr::from_bytes(name));
            write_at(&file, rules, time);
            file
        });
        (first, second)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_outside_ignore_file_whose_name_reads_the_same_refuses_the_warm_start() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let (first, second) = lookalike_ignore_files(dir.path());
        outside_ignore(first);
        let open = scanned(root, dir.path().join("cache"));
        outside_ignore(second);
        assert_eq!(open().try_fast_start(), Err("ignore files changed"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_outside_ignore_file_with_an_unreadable_name_starts_warm_until_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let (file, _) = lookalike_ignore_files(dir.path());
        outside_ignore(file.clone());
        let open = scanned(root, dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
        write_while_closed(file, "other\n");
        assert_eq!(open().try_fast_start(), Err("ignore files changed"));
    }

    /// An empty `GIT_CONFIG_GLOBAL` is listed as an empty path.
    #[test]
    fn an_empty_outside_ignore_path_still_starts_warm() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        outside_ignore(PathBuf::new());
        let open = scanned(root, dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    /// A project at `root` holding the empty `files`, with their folders.
    fn project_at(root: PathBuf, files: &[&str]) -> PathBuf {
        std::fs::create_dir_all(&root).unwrap();
        for file in files {
            let file = root.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        }
        ide_core::canonicalize(root).unwrap()
    }

    /// Scans the project at `root` into the cache at `cache`. Returns a way to reopen it.
    fn scanned(root: PathBuf, cache: PathBuf) -> impl Fn() -> Shared {
        let open = move || {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        open().scan(None, &[], None, SystemTime::now()).unwrap();
        open
    }

    /// Writes `text` late enough for the modification times to differ from the scan's.
    #[cfg(unix)]
    fn write_while_closed(path: PathBuf, text: &str) {
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(path, text).unwrap();
    }

    /// On Unix `x\y` is one folder name, not `x/y`.
    #[cfg(unix)]
    #[test]
    fn a_change_in_a_folder_with_a_backslash_in_its_name_is_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &[]);
        std::fs::create_dir_all(root.join("x/y")).unwrap();
        std::fs::create_dir(root.join(r"x\y")).unwrap();
        let open = scanned(root.clone(), dir.path().join("cache"));
        write_while_closed(root.join(r"x\y").join("new.rs"), "fn new() {}\n");
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        assert!(index.data.read().slot(&root.join(r"x\y").join("new.rs")).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn an_ignore_file_in_a_folder_with_a_backslash_in_its_name_is_checked() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &[r"x\y/.gitignore", r"x\y/a.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
        write_while_closed(root.join(r"x\y/.gitignore"), "*.rs\n");
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        let data = index.data.read();
        assert!(data.ignored_of(data.slot(&root.join(r"x\y").join("a.rs")).unwrap()));
    }

    /// A folder above the project whose name is not UTF-8.
    #[cfg(target_os = "linux")]
    fn unreadable_parent(dir: &Path) -> PathBuf {
        use std::os::unix::ffi::OsStrExt;
        dir.join(std::ffi::OsStr::from_bytes(b"par\xff"))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_ignore_file_beside_an_unreadable_folders_twin_is_not_read_for_it() {
        let dir = tempfile::tempdir().unwrap();
        project_at(dir.path().join("par\u{fffd}"), &[".ignore"]);
        let root = project_at(unreadable_parent(dir.path()).join("proj"), &["main.rs"]);
        let open = scanned(root, dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_ignore_file_created_in_an_unreadable_folder_above_is_seen() {
        let dir = tempfile::tempdir().unwrap();
        let parent = unreadable_parent(dir.path());
        let root = project_at(parent.join("proj"), &["main.rs"]);
        let open = scanned(root, dir.path().join("cache"));
        write_while_closed(parent.join(".ignore"), "*.tmp\n");
        assert_eq!(open().try_fast_start(), Err("ignore files changed"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_ignore_file_with_an_unreadable_path_above_the_project_keeps_it_warm() {
        let dir = tempfile::tempdir().unwrap();
        let parent = unreadable_parent(dir.path());
        let root = project_at(parent.join("proj"), &["main.rs", "sub/.gitignore", "sub/deep/a.rs"]);
        std::fs::write(parent.join(".ignore"), "").unwrap();
        let open = scanned(root.clone(), dir.path().join("cache"));
        assert_eq!(open().try_fast_start(), Ok(()));
        write_while_closed(root.join("sub/.gitignore"), "*.rs\n");
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        let data = index.data.read();
        assert!(data.ignored_of(data.slot(&root.join("sub/deep/a.rs")).unwrap()));
    }

    /// What `run` does when the warm start is refused.
    fn fallback_start(index: &Shared) -> ScanCounts {
        let found = index.walk_roots(None);
        index.load_persisted(&found);
        index.scan(None, &[], Some(found), SystemTime::now()).unwrap()
    }

    /// The two share one cache folder, which is named from the lossy text.
    #[cfg(target_os = "linux")]
    #[test]
    fn projects_whose_names_read_alike_do_not_share_saved_symbols() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let first = project_at(dir.path().join(std::ffi::OsStr::from_bytes(b"p\xff")), &[]);
        let second = project_at(dir.path().join("p\u{fffd}"), &[]);
        let time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        write_at(&first.join("main.rs"), "fn one() {}\n", time);
        write_at(&second.join("main.rs"), "fn two() {}\n", time);
        let cache = dir.path().join("cache");
        let _ = scanned(first, cache.clone());
        let mut index = shared(&second);
        index.store = Some(Store::open(&cache, &second, "metrics-test").unwrap());
        fallback_start(&index);
        assert_eq!(symbol_names(&index.data.read(), &second.join("main.rs")), ["two"]);
    }

    /// An indexed container `w` whose members `api` and `group/api` are both shown as `api/`,
    /// each with an `x.rs` of equal size and time. `group/api/x.rs` is written after the first
    /// scan, so it comes second in the snapshot. Returns both files and a way to reopen.
    fn scanned_members(dir: &Path) -> (PathBuf, PathBuf, impl Fn() -> Shared) {
        let root = dir.join("w");
        std::fs::create_dir_all(root.join("api")).unwrap();
        std::fs::create_dir_all(root.join("group/api")).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let (first, second) = (root.join("api/x.rs"), root.join("group/api/x.rs"));
        let cache = dir.join("cache");
        let open = move || {
            let mut index = shared(&root);
            let folders = vec![root.join("api"), root.join("group/api")];
            let roots = crate::IndexRoots { include_root: false, folders, ..Default::default() };
            index.replace_filter(Arc::new(PathFilter::new(&root, &roots, &[])));
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        let time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let index = open();
        write_at(&first, "fn one() {}\n", time);
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        write_at(&second, "fn two() {}\n", time);
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert!(index.store.as_ref().unwrap().snapshot_exists());
        (first, second, open)
    }

    #[test]
    fn members_sharing_a_folder_name_keep_their_own_symbols() {
        let dir = tempfile::tempdir().unwrap();
        let (first, second, open) = scanned_members(dir.path());
        let index = open();
        fallback_start(&index);
        let data = index.data.read();
        assert_eq!(symbol_names(&data, &first), ["one"]);
        assert_eq!(symbol_names(&data, &second), ["two"]);
    }

    /// The member shown by its path below the container still loads from the snapshot.
    #[test]
    fn a_member_below_the_container_is_the_only_file_parsed_again() {
        let dir = tempfile::tempdir().unwrap();
        let (_, _, open) = scanned_members(dir.path());
        assert_eq!(fallback_start(&open()).scheduled, 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_unreadable_file_refuses_the_warm_start_and_is_still_found() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let file = root.join(std::ffi::OsStr::from_bytes(b"bad\xff.rs"));
        std::fs::write(&file, "fn lossy() {}\n").unwrap();
        let cache = dir.path().join("cache");
        let open = || {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        open().scan(None, &[], None, SystemTime::now()).unwrap();
        let index = open();
        assert_eq!(index.try_fast_start(), Err("files left out"));
        fallback_start(&index);
        assert!(index.data.read().get(&file).is_some());
    }

    #[cfg(target_os = "linux")]
    fn unreadable_name() -> &'static std::ffi::OsStr {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::OsStr::from_bytes(b"bad\xff")
    }

    /// Runs the worker on `index` until start-up is done, and gives a snapshot write it scheduled
    /// `wait` to happen.
    fn run_and_wait(index: &Shared, wait: Duration) {
        std::thread::scope(|s| {
            s.spawn(|| index.run(true));
            let idle = index.wait_idle(Duration::from_secs(30));
            let deadline = Instant::now() + wait;
            while index.snapshot_due.lock().is_some() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            index.cancel();
            assert!(idle);
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_snapshot_is_complete_again_once_the_file_left_out_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let file = root.join(unreadable_name());
        std::fs::write(&file, "").unwrap();
        let open = scanned(root, dir.path().join("cache"));
        std::fs::remove_file(file).unwrap();
        run_and_wait(&open(), Duration::from_secs(10));
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    /// Scans a project holding `file`, which the snapshot leaves out, applies `change` to
    /// `reported`, hands the worker `job` for it and checks that the old snapshot went with the file.
    #[cfg(target_os = "linux")]
    fn assert_removal_drops_the_snapshot(
        file: &Path,
        reported: &Path,
        change: impl FnOnce(&Path),
        job: fn(Vec<PathBuf>) -> Job,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let (file, reported) = (root.join(file), root.join(reported));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "").unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert!(index.store.as_ref().unwrap().snapshot_exists());
        assert!(index.data.read().get(&file).is_some());
        change(&reported);
        index.process(vec![job(vec![reported])]);
        assert!(index.data.read().get(&file).is_none());
        assert!(!index.store.as_ref().unwrap().snapshot_exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn deleting_a_left_out_file_drops_the_snapshot() {
        let file = Path::new(unreadable_name());
        assert_removal_drops_the_snapshot(file, file, |p| std::fs::remove_file(p).unwrap(), Job::Removed);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn replacing_a_left_out_file_with_a_folder_drops_the_snapshot() {
        let file = Path::new(unreadable_name());
        let replace = |p: &Path| {
            std::fs::remove_file(p).unwrap();
            std::fs::create_dir(p).unwrap();
        };
        assert_removal_drops_the_snapshot(file, file, replace, Job::Changed);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn deleting_a_folder_with_a_left_out_file_drops_the_snapshot() {
        let folder = Path::new(unreadable_name());
        let remove = |p: &Path| std::fs::remove_dir_all(p).unwrap();
        assert_removal_drops_the_snapshot(&folder.join("a.rs"), folder, remove, Job::Removed);
    }

    /// While the folder is there, a rewritten snapshot would leave it out again.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_unreadable_folder_does_not_rewrite_the_snapshot_at_start() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        std::fs::create_dir(root.join(unreadable_name())).unwrap();
        let open = scanned(root, dir.path().join("cache"));
        let index = open();
        run_and_wait(&index, SNAPSHOT_DELAY * 20);
        assert!(index.snapshot_saved.lock().is_none());
    }

    /// A snapshot the warm start refuses is stale even when nothing indexed changed: the fallback
    /// scan replaces it, so the next start is warm again.
    #[test]
    fn a_rejected_snapshot_is_rewritten_by_the_fallback_scan() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let cache = dir.path().join("cache");
        let open = || {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        // An ignore file outside the project: a change to it refuses the warm start.
        let above = dir.path().join(".ignore");
        std::fs::write(&above, "").unwrap();
        open().scan(None, &[], None, SystemTime::now()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        // A rule that matches no file of the project: nothing indexed changes.
        std::fs::write(above, "*.tmp\n").unwrap();
        assert_eq!(open().try_fast_start(), Err("ignore files changed"));
        let index = open();
        // Replaced off start-up: the worker writes it once the delay has passed.
        run_and_wait(&index, Duration::from_secs(10));
        assert!(index.store.as_ref().unwrap().snapshot_exists());
        drop(index);
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    /// A warm start lists a changed folder again and saves its new time even when nothing indexed
    /// changed, so the next start does not list it again.
    #[test]
    fn a_warm_start_saves_the_folder_it_listed_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        std::thread::sleep(Duration::from_millis(20));
        // A file created and deleted while the project was closed: only the folder's mtime moves.
        std::fs::write(root.join("src/main.rs.swp"), "").unwrap();
        std::fs::remove_file(root.join("src/main.rs.swp")).unwrap();
        let moved = mtime_of(&std::fs::metadata(root.join("src")).unwrap());
        let index = open();
        let store = index.store.as_ref().unwrap();
        assert_ne!(recorded_mtime(store, "src"), moved);
        run_and_wait(&index, Duration::from_secs(10));
        assert_eq!(recorded_mtime(store, "src"), moved);
    }

    /// A start with the snapshot a killed session leaves: written before `changes`, which the
    /// index took in without rewriting it. Returns the folders its marks alone would list again.
    fn start_after_writes(
        root: &Path,
        open: &impl Fn() -> Shared,
        change: impl FnOnce(),
        reported: &str,
    ) -> (Shared, Vec<String>) {
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        std::thread::sleep(Duration::from_millis(20));
        change();
        // No worker runs, so the rewrite it schedules never happens.
        index.process(vec![Job::Changed(vec![root.join(reported)])]);
        drop(index);
        let next = open();
        let snapshot = next.store.as_ref().unwrap().load_snapshot().expect("the write kept the snapshot");
        let changed = next.changed_folders(&snapshot, root).unwrap();
        let mut stale: Vec<String> = changed.stale.iter().map(|&dir| dir.to_owned()).collect();
        stale.sort();
        (next, stale)
    }

    #[test]
    fn a_write_keeps_the_snapshot_and_the_next_start_lists_the_touched_folder_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "src/deep/d.rs", "b/lib.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        let changes: [(&str, &dyn Fn()); 3] = [
            ("src/main.rs", &|| std::fs::write(root.join("src/main.rs"), "fn changed() {}\n").unwrap()),
            ("src/new.rs", &|| std::fs::write(root.join("src/new.rs"), "fn added() {}\n").unwrap()),
            ("src/new.rs", &|| std::fs::remove_file(root.join("src/new.rs")).unwrap()),
        ];
        for (reported, change) in changes {
            // Each round starts from a current snapshot.
            std::thread::sleep(Duration::from_millis(20));
            open().scan(None, &[], None, SystemTime::now()).unwrap();
            let (next, stale) = start_after_writes(&root, &open, change, reported);
            assert_eq!(stale, ["src"], "{reported}");
            assert_eq!(next.try_fast_start(), Ok(()));
            let found: HashSet<PathBuf> = next.data.read().paths().map(Path::to_path_buf).collect();
            assert_eq!(found.contains(&root.join(reported)), root.join(reported).exists(), "{reported}");
            assert!(found.contains(&root.join("b/lib.rs")) && found.contains(&root.join("src/deep/d.rs")));
        }
    }

    #[test]
    fn a_start_finds_the_files_of_a_folder_the_snapshot_did_not_know() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "b/lib.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        let add = || {
            std::fs::create_dir_all(root.join("src/fresh/deeper")).unwrap();
            std::fs::write(root.join("src/fresh/deeper/n.rs"), "fn nnnn() {}\n").unwrap();
        };
        let (next, stale) = start_after_writes(&root, &open, add, "src/fresh");
        assert_eq!(stale, ["src"]);
        assert_eq!(next.try_fast_start(), Ok(()));
        assert!(next.data.read().get(&root.join("src/fresh/deeper/n.rs")).is_some());
    }

    /// The refresh reconciles the reported folders, finds nothing new, and still has to write.
    #[test]
    fn a_refresh_rewrites_a_snapshot_marked_by_a_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("src/main.rs"), "fn changed_and_longer() {}\n").unwrap();
        index.process(vec![Job::Changed(vec![root.join("src/main.rs")])]);
        index.save_snapshot_now();
        let store = index.store.as_ref().unwrap();
        assert!(!store.snapshot_outdated());
        let snapshot = store.load_snapshot().unwrap();
        assert_eq!(snapshot.size(0), std::fs::metadata(root.join("src/main.rs")).unwrap().len());
    }

    #[test]
    fn a_reparse_drops_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["main.rs"]);
        let open = scanned(root, dir.path().join("cache"));
        let types = dir.path().join("types");
        std::fs::create_dir(&types).unwrap();
        std::fs::write(types.join("x.toml"), "id = \"x\"\nname = \"X\"\nextensions = [\"rs\"]\n").unwrap();
        let before = Arc::new(LanguageRegistry::load(Some(&types)).unwrap());
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        index.process(vec![Job::Reparse(before)]);
        assert!(!index.store.as_ref().unwrap().snapshot_exists());
    }

    /// The write a warm start schedules uses a time from start-up: a file created after start-up and
    /// before the write, which no watcher event may report, is not saved as seen.
    #[test]
    fn a_change_after_a_warm_start_listed_a_folder_is_not_saved_as_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "b/lib.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("src/main.rs.swp"), "").unwrap();
        std::fs::remove_file(root.join("src/main.rs.swp")).unwrap();
        let index = open();
        // No worker runs: the write stays pending until it is made here.
        assert_eq!(index.try_fast_start(), Ok(()));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("b/new.rs"), "fn new() {}\n").unwrap();
        index.save_snapshot_now();
        let store = index.store.as_ref().unwrap();
        let current = |folder: &str| mtime_of(&std::fs::metadata(root.join(folder)).unwrap());
        assert_eq!(recorded_mtime(store, "src"), current("src"), "not written");
        assert_ne!(recorded_mtime(store, "b"), current("b"), "saved b/ as seen");
    }

    /// An index write marks the snapshot before the write a start left pending: that write still
    /// uses the start's time.
    #[test]
    fn a_kept_guard_outlives_an_index_write() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "b/lib.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        let index = open();
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        // As a warm start leaves it when its write waits for the gap between writes.
        *index.stale_snapshot.lock() = Some(SystemTime::now());
        std::thread::sleep(Duration::from_millis(20));
        // No watcher event reports this one.
        std::fs::write(root.join("b/new.rs"), "fn new() {}\n").unwrap();
        std::fs::write(root.join("src/extra.rs"), "fn extra() {}\n").unwrap();
        index.process(vec![Job::Changed(vec![root.join("src/extra.rs")])]);
        assert!(index.store.as_ref().unwrap().snapshot_outdated());
        index.save_snapshot_now();
        drop(index);
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        assert!(index.data.read().get(&root.join("b/new.rs")).is_some(), "b/new.rs is never indexed");
    }

    /// A warm start's own listing may write the snapshot, when it outlasts the gap between writes.
    #[test]
    fn a_change_before_a_folder_is_listed_again_is_not_saved_as_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "b/lib.rs"]);
        let open = scanned(root.clone(), dir.path().join("cache"));
        let index = open();
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        let guard = SystemTime::now();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("b/new.rs"), "fn new() {}\n").unwrap();
        std::fs::write(root.join("src/extra.rs"), "fn extra() {}\n").unwrap();
        index.relist(&[root.join("src")], &[], guard);
        let current = mtime_of(&std::fs::metadata(root.join("b")).unwrap());
        assert_ne!(recorded_mtime(index.store.as_ref().unwrap(), "b"), current, "saved b/ as seen");
    }

    /// On a case-insensitive file system the old name of a renamed folder still reads as a folder.
    #[test]
    fn a_warm_start_after_a_case_only_folder_rename_lists_each_file_once() {
        let dir = tempfile::tempdir().unwrap();
        let files = ["main.rs", "Utils/a.rs", "Utils/deep/b.rs", "Lib/c.rs"];
        let root = project_at(dir.path().join("project"), &files);
        let open = scanned(root.clone(), dir.path().join("cache"));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::rename(root.join("Utils"), root.join("utils")).unwrap();
        std::fs::rename(root.join("Lib"), root.join("lib")).unwrap();
        // The renamed folder changed too, so it is listed again itself.
        std::fs::write(root.join("lib/d.rs"), "").unwrap();
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        let data = index.data.read();
        let mut paths: Vec<&Path> = data.paths().map(|p| p.strip_prefix(&root).unwrap()).collect();
        paths.sort();
        let expected = ["lib/c.rs", "lib/d.rs", "main.rs", "utils/a.rs", "utils/deep/b.rs"];
        assert_eq!(paths, expected.map(Path::new));
    }

    /// The write that follows a refused start uses a time from start-up, as the worker hands it
    /// over: a file created after start-up and before the write is not saved as seen.
    #[test]
    fn a_change_after_a_refused_start_is_not_saved_as_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_at(dir.path().join("project"), &["src/main.rs", "b/lib.rs"]);
        let above = dir.path().join(".ignore");
        std::fs::write(&above, "").unwrap();
        let open = scanned(root.clone(), dir.path().join("cache"));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&above, "*.tmp\n").unwrap();
        assert_eq!(open().try_fast_start(), Err("ignore files changed"));
        let index = open();
        let (scheduled, created) = std::thread::scope(|s| {
            // The write takes this lock first, so holding it keeps the write after the new file.
            let held = index.pending_dirs.lock();
            s.spawn(|| index.run(true));
            let deadline = Instant::now() + Duration::from_secs(30);
            while index.snapshot_due.lock().is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            let scheduled = index.snapshot_due.lock().is_some();
            // A coarse file time can lag the walk's clock.
            std::thread::sleep(Duration::from_millis(20));
            let created = std::fs::write(root.join("b/new.rs"), "fn new() {}\n");
            drop(held);
            let deadline = Instant::now() + Duration::from_secs(10);
            while index.snapshot_due.lock().is_some() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            index.cancel();
            (scheduled, created)
        });
        assert!(scheduled, "no write scheduled");
        created.unwrap();
        let store = index.store.as_ref().unwrap();
        let snapshot = store.load_snapshot().unwrap();
        let rules = mtime_of(&std::fs::metadata(&above).unwrap());
        let rewritten =
            (0..snapshot.ignore_len()).any(|i| snapshot.ignore_external(i) && snapshot.ignore_mtime(i) == rules);
        assert!(rewritten, "not written");
        let current = mtime_of(&std::fs::metadata(root.join("b")).unwrap());
        assert_ne!(recorded_mtime(store, "b"), current, "saved b/ as seen");
    }

    /// More changed folders than a warm start lists again refuse it, and the fallback scan replaces
    /// the snapshot even when nothing indexed changed.
    #[test]
    fn a_snapshot_with_too_many_changed_folders_is_rewritten_by_the_fallback_scan() {
        let dir = tempfile::tempdir().unwrap();
        let files: Vec<String> = (0..=RELIST_MIN).map(|i| format!("d{i}/main.rs")).collect();
        let files: Vec<&str> = files.iter().map(String::as_str).collect();
        let root = project_at(dir.path().join("project"), &files);
        let open = scanned(root.clone(), dir.path().join("cache"));
        std::thread::sleep(Duration::from_millis(20));
        // A file created and deleted in each folder while closed: only the folders' mtimes move.
        for file in files {
            let swap = root.join(file).with_extension("swp");
            std::fs::write(&swap, "").unwrap();
            std::fs::remove_file(swap).unwrap();
        }
        assert_eq!(open().try_fast_start(), Err("directory changed"));
        run_and_wait(&open(), Duration::from_secs(10));
        assert_eq!(open().try_fast_start(), Ok(()));
    }

    #[test]
    fn no_change_scan_skips_snapshot_rewrite() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let cache = dir.path().join("cache");
        let mut index = shared(&root);
        index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
        // A guard after every write, so save_snapshot records no folder as stale
        // when a directory mtime lands on the same instant as the scan start.
        let guard = || SystemTime::now() + std::time::Duration::from_secs(2);
        let cold = index.scan(None, &[], None, guard()).unwrap();
        assert_eq!(cold.scheduled, 1);
        let snapshot = cache.join("index.snapshot");
        assert!(snapshot.exists());
        let before = std::fs::metadata(&snapshot).unwrap();
        // A rewrite would bump mtime; give the filesystem a distinct timestamp.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let hot = index.scan(None, &[], None, guard()).unwrap();
        assert_eq!((hot.discovered, hot.metadata_reused, hot.scheduled), (1, 1, 0));
        let after = std::fs::metadata(&snapshot).unwrap();
        assert_eq!(after.len(), before.len(), "a no-change scan must not rewrite the snapshot");
        assert_eq!(after.modified().unwrap(), before.modified().unwrap());

        std::fs::write(root.join("main.rs"), "fn renamed() {}\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let changed = index.scan(None, &[], None, guard()).unwrap();
        assert_eq!(changed.scheduled, 1);
        let rewritten = std::fs::metadata(&snapshot).unwrap();
        assert!(rewritten.modified().unwrap() > after.modified().unwrap(), "a changed scan must refresh the snapshot");
    }

    #[test]
    fn extraction_outcomes_are_exclusive_and_forced_parsing_is_counted() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let mut found = Vec::new();
        for (name, contents, ignored, size) in [
            ("source.rs", "fn source() {}", false, 14),
            ("ignored.rs", "fn hidden() {}", true, 14),
            ("huge.rs", "", false, MAX_SYMBOL_FILE + 1),
            ("binary.rs", "\0", false, 1),
            ("plain.unknown", "plain", false, 5),
            ("missing.rs", "", false, 0),
        ] {
            let path = root.join(name);
            if name != "missing.rs" {
                std::fs::write(&path, contents).unwrap();
            }
            found.push(Found { path, mtime: 0, size, ignored });
        }
        let counts = index_files(&shared, found.iter(), false);
        assert_eq!(
            counts,
            ExtractionCounts {
                symbol_extractions: 1,
                ignored: 1,
                oversized: 1,
                binary: 1,
                unsupported: 1,
                read_failed: 1,
                hash_reused: 0,
                not_processed: 0,
            }
        );
        assert_eq!(shared.data.read().file_count as usize, found.len());
        assert_eq!(index_files(&shared, found[..1].iter(), false).hash_reused, 1);
        assert_eq!(index_files(&shared, found[..1].iter(), true).symbol_extractions, 1);
    }

    #[test]
    fn warm_start_checks_files_against_their_folder_listing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(root.join("src/lib.rs"), "pub fn a() {}\n").unwrap();
        std::fs::write(root.join("src/deep/b.rs"), "pub fn b() {}\n").unwrap();
        let cache = dir.path().join("cache");
        let open = || {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        open().scan(None, &[], None, SystemTime::now()).unwrap();
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        assert_eq!(index.data.read().file_count, 3);
        // Same folder mtime, a different size: only the listing's metadata can tell.
        let dir_mtime = std::fs::metadata(root.join("src/deep")).unwrap().modified().unwrap();
        std::fs::write(root.join("src/deep/b.rs"), "pub fn b() { /* longer */ }\n").unwrap();
        std::fs::File::open(root.join("src/deep")).and_then(|f| f.set_modified(dir_mtime)).ok();
        let index = open();
        assert_eq!(index.try_fast_start(), Ok(()));
        let data = index.data.read();
        let slot = data.slot(&root.join("src/deep/b.rs")).unwrap();
        assert_eq!(data.record(slot).size, 28);
    }

    #[test]
    fn reopened_cache_counts_metadata_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let cache = dir.path().join("cache");
        {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            assert_eq!(index.scan(None, &[], None, SystemTime::now()).unwrap().outcomes.symbol_extractions, 1);
        }
        let mut index = shared(&root);
        index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
        let found = index.walk_roots(None);
        index.load_persisted(&found);
        let counts = index.scan(None, &[], Some(found), SystemTime::now()).unwrap();
        assert_eq!((counts.discovered, counts.metadata_reused, counts.scheduled), (1, 1, 0));
        assert_eq!(counts.outcomes, ExtractionCounts::default());
        assert_eq!(index.data.read().symbol_count, 1);
    }

    /// Everything queries read from the index, independent of the slot each file landed in.
    fn contents(index: &Shared) -> (u32, u32, Vec<String>, Vec<String>) {
        // Paths by component: on Windows a path joined from the snapshot keeps its `/`.
        let d = index.data.read();
        let mut files: Vec<String> = d
            .files
            .iter()
            .enumerate()
            .filter_map(|(slot, e)| Some((slot, e.as_ref()?)))
            .map(|(slot, e)| {
                let row = d.hot.row(slot).expect("a live file has a row");
                let named: std::collections::BTreeSet<&str> =
                    d.slots_named(d.name_of(slot as u32)).iter().map(|&s| d.hot.rel(s)).collect();
                let masks: Vec<u64> = d.syms.heads(row.sym_start, row.sym_len).iter().map(|h| h.mask).collect();
                format!(
                    "{:?} {} {:?} {} {named:?} {} {masks:?} {:?}",
                    e.path.components(),
                    d.rel_of(slot as u32),
                    (row.rel(d.hot.text()), row.name_start, row.dir_mask, row.ascii, row.ignored),
                    row.sym_mask,
                    e.hash.iter().map(|b| u64::from(*b)).sum::<u64>(),
                    d.record(slot as u32),
                )
            })
            .collect();
        files.sort();
        let mut dirs: Vec<String> = d
            .dirs
            .iter()
            .map(|(rel, (path, count, row))| {
                let row = &d.dirs_hot.rows[*row as usize];
                assert_eq!(row.rel(d.dirs_hot.text()), &**rel);
                format!("{rel} {:?} {count} {} {}", path.components(), row.name_start, row.rel_mask)
            })
            .collect();
        dirs.sort();
        (d.file_count, d.symbol_count, files, dirs)
    }

    #[test]
    fn a_warm_start_holds_the_same_index_as_the_scan_that_wrote_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        for (rel, text) in [
            (
                "src/config.rs",
                "pub struct Config;\nimpl Config {\n    fn load() {}\n    fn save() {}\n}\nfn main() {}\n",
            ),
            ("src/deep/config.rs", "pub trait Loader { fn load(&self); }\n"),
            ("py/model.py", "class Child(Base, pkg.mod.Other):\n    def run(self):\n        pass\n"),
            ("kt/Single.kt", "object Single {\n    fun café() {}\n}\nabstract class Shape\n"),
            ("c/proto.c", "void f(void);\nvoid f(void) {}\n"),
            ("docs/ünïcode notes.txt", "text"),
            (".ignore", "gen/\n"),
            ("gen/hidden.rs", "fn hidden() {}\n"),
            ("empty.rs", ""),
        ] {
            std::fs::create_dir_all(root.join(rel).parent().unwrap()).unwrap();
            std::fs::write(root.join(rel), text).unwrap();
        }
        let root = ide_core::canonicalize(root).unwrap();
        let cache = dir.path().join("cache");
        let open = || {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index
        };
        let scanned = open();
        scanned.scan(None, &[], None, SystemTime::now() + Duration::from_secs(2)).unwrap();
        let expected = contents(&scanned);
        let warm = open();
        assert_eq!(warm.try_fast_start(), Ok(()));
        let found = contents(&warm);
        assert_eq!(found, expected);
        // Slots follow the order of the snapshot's text, so a symbol scan reads it front to back.
        let order = |index: &Shared| -> Vec<String> {
            index.data.read().live().map(|(_, _, row)| row.rel(index.data.read().hot.text()).to_string()).collect()
        };
        assert_eq!(order(&warm), order(&scanned));
        // The fixture reaches every optional symbol column.
        let all = found.2.join("\n");
        for part in ["container: Some(", "bases: [\"", "flavor: Some(", "definition: false", "ignored: true"] {
            assert!(all.contains(part), "{part} in {all}");
        }
        // Later edits and compaction read the adopted arena like an interned one.
        for index in [&scanned, &warm] {
            let mut d = index.data.write();
            let record_of = |d: &crate::data::IndexData, rel: &str| {
                let slot = d.hot.rows.iter().position(|row| row.live && row.rel(d.hot.text()) == rel).expect("indexed");
                d.record(slot as u32)
            };
            let put = |d: &mut crate::data::IndexData, rel: &str, record| {
                let (entry, symbols) = crate::data::NewFile::new(root.join(rel), rel.to_owned(), record);
                d.insert(entry, symbols);
            };
            let model = record_of(&d, "py/model.py");
            let kotlin = record_of(&d, "kt/Single.kt");
            put(&mut d, "added/model.py", model);
            put(&mut d, "src/config.rs", kotlin);
            let mut unchanged = record_of(&d, "src/deep/config.rs");
            unchanged.mtime += 1;
            put(&mut d, "src/deep/config.rs", unchanged);
            d.remove(&root.join("py/model.py")).expect("removed");
            d.shrink();
        }
        let edited = contents(&warm);
        assert_ne!(edited, expected);
        assert_eq!(edited, contents(&scanned));
    }

    #[test]
    fn warm_snapshot_hydrates_without_symbol_extraction() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let cache = dir.path().join("cache");
        {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            assert_eq!(index.scan(None, &[], None, SystemTime::now()).unwrap().outcomes.symbol_extractions, 1);
        }
        let mut index = shared(&root);
        index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
        assert_eq!(index.try_fast_start(), Ok(()));
        assert_eq!(index.parsed.load(Ordering::Relaxed), 0);
        assert_eq!(index.data.read().file_count, 1);
        assert_eq!(index.data.read().symbol_count, 1);
    }

    #[test]
    fn cancelled_warm_start_does_not_log_completion() {
        struct CompletionCounter(Arc<std::sync::atomic::AtomicUsize>);
        impl tracing::Subscriber for CompletionCounter {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                struct Message(bool);
                impl tracing::field::Visit for Message {
                    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                        if field.name() == "message" && format!("{value:?}").contains("index startup completed") {
                            self.0 = true;
                        }
                    }
                }
                let mut message = Message(false);
                event.record(&mut message);
                if message.0 {
                    self.0.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let cache = dir.path().join("cache");
        {
            let mut index = shared(&root);
            index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
            index.scan(None, &[], None, SystemTime::now()).unwrap();
        }
        let mut index = shared(&root);
        index.store = Some(Store::open(&cache, &root, "metrics-test").unwrap());
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        index.cancel();
        tracing::subscriber::with_default(CompletionCounter(count.clone()), || {
            tracing::info!("index startup completed");
            assert_eq!(count.swap(0, Ordering::Relaxed), 1);
            index.run(true);
        });
        assert_eq!(index.parsed.load(Ordering::Relaxed), 0);
        // The project is closing: its validation stops instead of statting the rest of a tree.
        assert_eq!(index.data.read().file_count, 0);
        assert_eq!(count.load(Ordering::Relaxed), 0);
    }

    /// Collects the messages logged while it is the default subscriber.
    struct Messages(Arc<Mutex<Vec<String>>>);
    impl tracing::Subscriber for Messages {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            struct Message(Option<String>);
            impl tracing::field::Visit for Message {
                fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                    if field.name() == "message" {
                        self.0 = Some(format!("{value:?}"));
                    }
                }
            }
            let mut message = Message(None);
            event.record(&mut message);
            self.0.lock().extend(message.0);
        }
    }

    /// A scanned project with a folder `out`, and a store to snapshot it in.
    fn scanned_with_out_folder(dir: &Path) -> (PathBuf, Shared) {
        let root = dir.join("project");
        std::fs::create_dir_all(root.join("out")).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        (root, index)
    }

    fn recorded_mtime(store: &Store, folder: &str) -> u64 {
        let snapshot = store.load_snapshot().expect("snapshot written");
        let at = (0..snapshot.dirs_len()).find(|&i| snapshot.dir(i) == folder).expect("folder listed");
        snapshot.dir_mtime(at)
    }

    /// A folder that changes during the write is recorded as stale instead of dropping the whole
    /// snapshot, and the next start lists it again.
    #[test]
    fn a_folder_changed_during_a_snapshot_write_is_saved_as_stale() {
        // With a single dispatcher, tracing caches a callsite's interest from whichever thread
        // registers it first: a second one keeps this test's subscriber from being skipped.
        let _other = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let dir = tempfile::tempdir().unwrap();
        let (root, index) = scanned_with_out_folder(dir.path());
        let store = index.store.as_ref().unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let guard = SystemTime::now();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("out/next.txt"), "").unwrap();
        let messages: Arc<Mutex<Vec<String>>> = Arc::default();
        tracing::subscriber::with_default(Messages(messages.clone()), || {
            index.write_snapshot(store, &index.filter(), guard)
        });
        let logged = std::mem::take(&mut *messages.lock());
        assert!(logged.iter().any(|m| m.contains("written") && m.contains("1 stale folders")), "{logged:?}");
        assert_eq!(recorded_mtime(store, "out"), crate::store::STALE);
        assert_ne!(recorded_mtime(store, ""), crate::store::STALE);

        assert_eq!(index.try_fast_start(), Ok(()));
        assert!(index.data.read().slot(&root.join("out/next.txt")).is_some());
    }

    /// A removed repository leaves no file to compare: only its folder's mtime says the rules
    /// of the folders below may have changed.
    #[test]
    fn a_repository_removed_during_a_snapshot_write_is_seen() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("vendor/.git")).unwrap();
        std::fs::create_dir_all(root.join("vendor/src")).unwrap();
        for folder in 0..10 {
            std::fs::create_dir_all(root.join(format!("other{folder}"))).unwrap();
        }
        std::fs::write(root.join(".gitignore"), "*.rs\n").unwrap();
        std::fs::write(root.join("vendor/src/a.rs"), "fn a() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        let store = index.store.as_ref().unwrap();
        let file = root.join("vendor/src/a.rs");
        let ignored = |index: &Shared| {
            let data = index.data.read();
            data.slot(&file).is_none_or(|slot| data.ignored_of(slot))
        };
        assert!(!ignored(&index), "the nested repository stops the project's ignore file");
        std::thread::sleep(Duration::from_millis(20));
        let guard = SystemTime::now();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::remove_dir(root.join("vendor/.git")).unwrap();
        index.write_snapshot(store, &index.filter(), guard);

        assert_eq!(index.try_fast_start(), Ok(()));
        assert!(ignored(&index));
    }

    #[test]
    fn a_folder_changed_at_the_guard_time_is_stale() {
        let dir = tempfile::tempdir().unwrap();
        let (root, index) = scanned_with_out_folder(dir.path());
        let store = index.store.as_ref().unwrap();
        let mtime = mtime_of(&std::fs::metadata(root.join("out")).unwrap());
        let guard = |nanos| SystemTime::UNIX_EPOCH + Duration::from_nanos(nanos);
        store.save_snapshot(&index.data.read(), &index.filter(), guard(mtime)).unwrap();
        assert_eq!(recorded_mtime(store, "out"), crate::store::STALE);
        // A step later, as fine as every platform's clock keeps.
        store.save_snapshot(&index.data.read(), &index.filter(), guard(mtime + 1_000)).unwrap();
        assert_eq!(recorded_mtime(store, "out"), mtime);
    }

    /// An mtime of zero is what [`mtime_of`] answers when it cannot be read.
    #[cfg(unix)]
    #[test]
    fn a_folder_whose_mtime_cannot_be_read_is_stale() {
        let dir = tempfile::tempdir().unwrap();
        let (root, index) = scanned_with_out_folder(dir.path());
        let store = index.store.as_ref().unwrap();
        std::fs::File::open(root.join("out")).unwrap().set_modified(SystemTime::UNIX_EPOCH).unwrap();
        let later = SystemTime::now() + Duration::from_secs(2);
        assert_eq!(store.save_snapshot(&index.data.read(), &index.filter(), later), Ok(1));
        assert_eq!(recorded_mtime(store, "out"), crate::store::STALE);
    }

    /// An ignore file deleted after the scan and before the write shaped the index: its folder
    /// is listed again with everything below it.
    #[test]
    fn an_ignore_file_deleted_before_the_write_is_saved_as_changed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("sub/deep")).unwrap();
        std::fs::write(root.join("sub/.ignore"), "*.rs\n").unwrap();
        std::fs::write(root.join("sub/deep/a.rs"), "fn a() {}\n").unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let mut index = shared(&root);
        index.store = Some(Store::open(&dir.path().join("cache"), &root, "metrics-test").unwrap());
        index.scan(None, &[], None, SystemTime::now()).unwrap();
        assert_eq!(index.data.read().symbol_count, 0);
        std::thread::sleep(Duration::from_millis(20));
        let guard = SystemTime::now();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::remove_file(root.join("sub/.ignore")).unwrap();
        index.write_snapshot(index.store.as_ref().unwrap(), &index.filter(), guard);

        assert_eq!(index.try_fast_start(), Ok(()));
        assert_eq!(index.data.read().symbol_count, 1);
        assert!(index.data.read().slot(&root.join("sub/.ignore")).is_none());
    }

    #[test]
    fn a_large_share_of_changed_folders_is_not_listed_one_by_one() {
        assert!(!too_many_to_relist(RELIST_MIN, 1), "a few are listed however small the project");
        assert!(too_many_to_relist(RELIST_MIN + 1, 1));
        let folders = 100 * RELIST_MIN;
        assert!(!too_many_to_relist(folders / RELIST_SHARE, folders));
        assert!(too_many_to_relist(folders / RELIST_SHARE + 1, folders));
    }

    #[test]
    fn files_outside_current_scope_and_cancelled_batches_are_accounted_for() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let index = shared(&root);
        // A scan can retain Found values from a root removed by set_scope.
        let outside = Found { path: dir.path().join("outside.rs"), mtime: 0, size: 0, ignored: false };
        assert_eq!(
            index_files(&index, [&outside].into_iter(), false),
            ExtractionCounts { not_processed: 1, ..Default::default() }
        );
        index.cancel();
        let inside = Found { path: root.join("inside.rs"), mtime: 0, size: 0, ignored: false };
        assert_eq!(
            index_files(&index, [&inside].into_iter(), false),
            ExtractionCounts { not_processed: 1, ..Default::default() }
        );
    }

    #[test]
    fn cancellation_during_final_notifications_suppresses_completion() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("source.rs"), "fn source() {}").unwrap();
        let index: Arc<Shared> = Arc::new_cyclic(|weak: &std::sync::Weak<Shared>| {
            let mut index = shared(&root);
            let weak = weak.clone();
            index.sink = Arc::new(move |event| {
                if matches!(event, IdeEvent::Task { done: true, .. }) {
                    weak.upgrade().unwrap().cancel();
                }
            });
            index
        });
        assert!(index.scan(None, &[], None, SystemTime::now()).is_none());
        assert!(index.is_cancelled());
        assert!(!index.indexing.load(Ordering::Relaxed));
        assert_eq!(index.data.read().file_count, 1);
    }

    #[test]
    fn full_scan_defers_snapshot_within_refresh_gap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let cache = dir.path().join("cache");
        let mut index = shared(&root);
        let store = Store::open(&cache, &root, "throttle-test").unwrap();
        index.store = Some(store);

        // First full scan writes the snapshot immediately.
        assert!(index.scan(None, &[], None, SystemTime::now()).is_some());
        assert!(index.store.as_ref().unwrap().snapshot_exists());

        // Simulate a recent expensive write whose backoff gap has not elapsed yet, and no
        // snapshot on disk.
        *index.snapshot_saved.lock() = Some((Instant::now(), Duration::from_secs(60)));
        index.store.as_ref().unwrap().remove_snapshot();

        // A back-to-back full scan must defer the snapshot write instead of rewriting immediately.
        assert!(index.scan(None, &[], None, SystemTime::now()).is_some());
        assert!(!index.store.as_ref().unwrap().snapshot_exists(), "full scan must honor snapshot_may_refresh");
        assert!(index.snapshot_due.lock().is_some(), "deferred snapshot must be scheduled");
    }

    #[test]
    fn cancelled_scan_does_not_report_completion() {
        let dir = tempfile::tempdir().unwrap();
        let shared = shared(dir.path());
        shared.cancel();
        assert!(shared.scan(None, &[], None, SystemTime::now()).is_none());
        assert!(!shared.indexing.load(Ordering::Relaxed));
    }

    /// #8927: the folder manifest a write takes with its folder stats on several threads is the
    /// one it takes on the calling thread alone, which is also what a write falls back to when no
    /// thread can be started: git-ignored folders listed, `files.exclude` folders left out, ignore
    /// files probed where they exist and where they do not.
    #[test]
    fn threaded_folder_stats_match_the_sequential_ones() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        for d in 0..1100 {
            std::fs::create_dir_all(root.join(format!("out/g{}/d{d}", d % 10))).unwrap();
        }
        for d in 0..20 {
            std::fs::create_dir_all(root.join(format!("node_modules/p{d}"))).unwrap();
        }
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("out/g5/d5/.gitignore")).unwrap();
        for (path, text) in [
            (".gitignore", "out/\n"),
            ("src/main.rs", "fn main() {}\n"),
            ("out/g1/d1/gen.rs", "fn gen() {}\n"),
            ("out/g2/d2/.gitignore", "*.tmp\n"),
            ("out/g3/d3/.ignore", "*.tmp\n"),
            ("out/g4/d4/.gitignore", "*.tmp\n"),
            ("out/g4/d4/.ignore", "*.tmp\n"),
            ("node_modules/p1/.gitignore", "*.tmp\n"),
        ] {
            std::fs::write(root.join(path), text).unwrap();
        }
        // A distinct mtime per folder, so a stat paired with the wrong folder shows.
        #[cfg(unix)]
        for d in 0..1100 {
            let folder = std::fs::File::open(root.join(format!("out/g{}/d{d}", d % 10))).unwrap();
            folder.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000 + d)).unwrap();
        }
        let root = ide_core::canonicalize(root).unwrap();
        let mut shared = shared(&root);
        let excludes = ["**/node_modules".to_owned()];
        shared.replace_filter(std::sync::Arc::new(PathFilter::new(
            &root,
            &crate::IndexRoots::from(Vec::new()),
            &excludes,
        )));
        shared.store = Some(Store::open(&dir.path().join("cache"), &root, "stat-threads").unwrap());
        let guard = || SystemTime::now() + std::time::Duration::from_secs(2);
        shared.scan(None, &[], None, guard()).unwrap();
        let store = shared.store.as_ref().unwrap();
        let filter = shared.filter();

        crate::store::STAT_THREADS.set(Some(0));
        shared.write_snapshot(store, &filter, guard());
        let started = crate::store::STAT_THREADS.get().unwrap();
        let threaded = snapshot_manifest(store);
        crate::store::STAT_THREADS.set(None);
        shared.write_snapshot(store, &filter, guard());
        crate::store::STAT_THREADS.set(Some(0));
        let sequential = snapshot_manifest(store);

        if std::thread::available_parallelism().map_or(1, |n| n.get()) > 1 {
            assert!(started > 1, "stats ran on {started} threads");
        }
        assert_eq!(threaded, sequential);
        // A folder changed after the scan is saved as stale, with and without threads: every one
        // for a guard before them all, and (on Unix, where a folder's mtime can be set) one deep
        // in the tree.
        shared.write_snapshot(store, &filter, SystemTime::UNIX_EPOCH);
        assert!(snapshot_manifest(store).0.iter().all(|(_, mtime)| *mtime == crate::store::STALE));
        #[cfg(unix)]
        {
            let folder = std::fs::File::open(root.join("out/g7/d1007")).unwrap();
            let late = SystemTime::now() + std::time::Duration::from_secs(3600);
            let stale = |store: &Store| {
                let dirs = snapshot_manifest(store).0.into_iter();
                dirs.filter(|(_, mtime)| *mtime == crate::store::STALE).map(|(rel, _)| rel).collect::<Vec<_>>()
            };
            for threads in [Some(0), None] {
                folder.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_001_007)).unwrap();
                shared.write_snapshot(store, &filter, guard());
                assert_eq!(stale(store), Vec::<String>::new());
                folder.set_modified(late).unwrap();
                crate::store::STAT_THREADS.set(threads);
                shared.write_snapshot(store, &filter, guard());
                crate::store::STAT_THREADS.set(Some(0));
                assert_eq!(stale(store), ["out/g7/d1007"], "threads {threads:?}");
            }
            folder.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_001_007)).unwrap();
        }
        let (dirs, ignores) = threaded;
        assert!(dirs.len() > 1100, "{} folders", dirs.len());
        assert!(dirs.iter().any(|(rel, _)| rel == "out/g1/d1") && dirs.iter().any(|(rel, _)| rel == "out/g9/d9"));
        assert!(dirs.iter().all(|(rel, _)| !rel.starts_with("node_modules")));
        for (rel, mtime) in &dirs {
            assert_eq!(*mtime, mtime_of(&std::fs::symlink_metadata(root.join(rel)).unwrap()), "{rel}");
        }
        let expected =
            [".gitignore", "out/g2/d2/.gitignore", "out/g3/d3/.ignore", "out/g4/d4/.gitignore", "out/g4/d4/.ignore"];
        assert_eq!(ignores, expected);
    }

    /// #8927: a dangling `.ignore` symlink whose target appears after the scan, before the write,
    /// drops the snapshot with and without threads, as it does on the single-thread path.
    #[cfg(unix)]
    #[test]
    fn ignore_symlink_target_created_after_the_scan_is_saved_as_changed() {
        for threads in [Some(0), None] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("project");
            for d in 0..1100 {
                std::fs::create_dir_all(root.join(format!("out/g{}/d{d}", d % 10))).unwrap();
            }
            std::fs::write(root.join(".gitignore"), "out/\n").unwrap();
            let target = dir.path().join("rules");
            std::os::unix::fs::symlink(&target, root.join("out/g9/d1099/.ignore")).unwrap();
            let root = ide_core::canonicalize(root).unwrap();
            let mut shared = shared(&root);
            shared.store = Some(Store::open(&dir.path().join("cache"), &root, "dangling").unwrap());
            shared.scan(None, &[], None, SystemTime::now() + std::time::Duration::from_secs(2)).unwrap();
            let store = shared.store.as_ref().unwrap();
            let filter = shared.filter();
            let guard = SystemTime::now();
            std::thread::sleep(std::time::Duration::from_millis(20));
            std::fs::write(&target, "*.tmp\n").unwrap();
            crate::store::STAT_THREADS.set(threads);
            shared.write_snapshot(store, &filter, guard);
            crate::store::STAT_THREADS.set(Some(0));
            let snapshot = store.load_snapshot().unwrap();
            let at = (0..snapshot.ignore_len())
                .find(|&i| snapshot.ignore_path(i) == "out/g9/d1099/.ignore")
                .expect("recorded");
            assert_eq!(snapshot.ignore_mtime(at), crate::store::STALE, "threads {threads:?}");
        }
    }

    /// The directory manifest as `save_snapshot` built it before #8927: a sequential walk, then
    /// an `lstat` and two ignore-file probes per folder. Valid for a filter without excludes.
    fn sequential_manifest(root: &Path) -> (Vec<(String, u64)>, Vec<String>) {
        let mut dirs = std::collections::BTreeSet::new();
        dirs.insert(String::new());
        let walk = ignore::WalkBuilder::new(root)
            .standard_filters(false)
            .follow_links(false)
            .filter_entry(|e| e.file_name() != ".git")
            .build();
        for e in walk.flatten().filter(|e| e.file_type().is_some_and(|t| t.is_dir())) {
            dirs.insert(e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"));
        }
        let mut out = Vec::new();
        let mut ignores = std::collections::BTreeSet::new();
        for rel in dirs {
            let path = if rel.is_empty() { root.to_owned() } else { root.join(&rel) };
            out.push((rel, std::fs::symlink_metadata(&path).map_or(0, |m| mtime_of(&m))));
            for name in [".gitignore", ".ignore"] {
                if path.join(name).is_file() {
                    let ignore = path.join(name);
                    ignores.insert(ignore.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"));
                }
            }
        }
        (out, ignores.into_iter().collect())
    }

    /// The manifest a written snapshot holds, in the same form.
    fn snapshot_manifest(store: &Store) -> (Vec<(String, u64)>, Vec<String>) {
        let s = store.load_snapshot().expect("snapshot written");
        let dirs = (0..s.dirs_len()).map(|i| (s.dir(i).to_owned(), s.dir_mtime(i))).collect();
        let ignores =
            (0..s.ignore_len()).filter(|&i| !s.ignore_external(i)).map(|i| s.ignore_path(i).to_owned()).collect();
        (dirs, ignores)
    }

    /// #8927: snapshot write cost with a large git-ignored tree, on the build disk (not tmpfs).
    /// `cargo test --release -p ide-index snapshot_write_cost -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn snapshot_write_cost_with_a_large_ignored_tree() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        // Folders: small 25, threshold 1.1k (just past PARALLEL_STAT_DIRS), medium 2.3k, large 121.5k,
        // flat 1.1k plus 300k excluded files in one folder.
        let cases = [
            ("small", 1, 0, 10, 0),
            ("threshold", 1, 0, 1_000, 0),
            ("medium", 5, 1_000, 100, 0),
            ("large", 190, 100_000, 20_000, 0),
            ("flat", 1, 0, 1_000, 300_000),
        ];
        let only = std::env::var("SNAPSHOT_BENCH").ok();
        for (label, src_dirs, ign_dirs, empty_dirs, logs) in cases {
            if only.as_deref().is_some_and(|only| !only.split(',').any(|o| o == label)) {
                continue;
            }
            let tmp = tempfile::tempdir_in(&base).unwrap();
            let root = tmp.path().join("project");
            for d in 0..src_dirs {
                let sub = root.join(format!("pkg{}/mod{d}/src", d % 10));
                std::fs::create_dir_all(&sub).unwrap();
                for f in 0..1000 {
                    std::fs::write(sub.join(format!("f{f}.txt")), "x").unwrap();
                }
            }
            for d in 0..ign_dirs {
                let sub = root.join(format!("gen/g{}/h{}/d{d}", d % 50, d % 1000));
                std::fs::create_dir_all(&sub).unwrap();
                for f in 0..2 {
                    std::fs::write(sub.join(format!("o{f}.txt")), "x").unwrap();
                }
                if d % 500 == 0 {
                    std::fs::write(sub.join(".gitignore"), "*.tmp\n").unwrap();
                }
            }
            for d in 0..empty_dirs {
                std::fs::create_dir_all(root.join(format!("gen/e{}/x{d}", d % 100))).unwrap();
            }
            if logs > 0 {
                std::fs::create_dir_all(root.join("logs")).unwrap();
                for f in 0..logs {
                    std::fs::write(root.join(format!("logs/l{f}.log")), "x").unwrap();
                }
            }
            std::fs::write(root.join(".gitignore"), "gen/\n").unwrap();
            let root = ide_core::canonicalize(root).unwrap();
            let mut shared = shared(&root);
            // The default files.exclude, plus the flat case's logs.
            let excludes = ["**/.git", "**/node_modules", "**/target", "**/*.log"].map(String::from);
            shared.replace_filter(std::sync::Arc::new(PathFilter::new(
                &root,
                &crate::IndexRoots::from(Vec::new()),
                &excludes,
            )));
            shared.store = Some(Store::open(&tmp.path().join("cache"), &root, "snapshot-bench").unwrap());
            let guard = || SystemTime::now() + std::time::Duration::from_secs(5);
            let t = Instant::now();
            shared.scan(None, &[], None, guard()).unwrap();
            eprintln!("{label}: cold full scan {:?}, files {}", t.elapsed(), shared.data.read().file_count);
            let store = shared.store.as_ref().unwrap();
            let filter = shared.filter();
            shared.write_snapshot(store, &filter, guard());
            let old = sequential_manifest(&root);
            assert_eq!(snapshot_manifest(store), old, "{label}: same manifest as the sequential walk");
            eprintln!("{label}: {} dirs, {} nested ignore files", old.0.len(), old.1.len());
            let mut times: Vec<std::time::Duration> = (0..9)
                .map(|_| {
                    let t = Instant::now();
                    shared.write_snapshot(store, &filter, guard());
                    t.elapsed()
                })
                .collect();
            times.sort();
            eprintln!("{label}: save_snapshot min {:?}, median {:?}, max {:?}", times[0], times[4], times[8]);
        }
    }

    #[test]
    fn readers_interleave_during_batch_publish_and_subtree_removal() {
        const TOTAL: usize = SCAN_BATCH;
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = Arc::new(shared(&root));
        let syms: Vec<StoredSymbol> = (0..12)
            .map(|j| StoredSymbol {
                name: format!("sym_{j}"),
                kind: ide_core::SymbolKind::Function,
                container: None,
                range: ide_core::Range::default(),
                definition: true,
                bases: Vec::new(),
                flavor: None,
            })
            .collect();
        let batch: Vec<ParsedFile> = (0..TOTAL)
            .map(|i| {
                let rel = format!("sub/file_{i}.rs");
                ParsedFile {
                    path: root.join(&rel),
                    rel,
                    key: None,
                    outcome: ParsedOutcome::New {
                        rec: FileRecord {
                            mtime: 1,
                            size: 64,
                            hash: [i as u8; 32],
                            symbols: syms.clone(),
                            ignored: false,
                        },
                        bytes: None,
                        extraction: Extraction::Symbols,
                    },
                }
            })
            .collect();

        // Hold a shared read gate so the writer deterministically parks on slice 0's write lock
        // (`try_read()` fails once `WRITER_BIT` is set) and a queued reader is already parked
        // behind slice 0 before the gate drops, avoiding any OS-scheduler race even on 1 CPU core.
        fn observe_after_first_slice(shared: &Arc<Shared>, write_op: impl FnOnce() + Send) -> usize {
            let entering = AtomicBool::new(false);
            std::thread::scope(|scope| {
                let gate = shared.data.read();
                let writer = scope.spawn(write_op);
                while shared.data.try_read().is_some() {
                    std::thread::yield_now();
                }
                let reader = scope.spawn(|| {
                    entering.store(true, Ordering::Release);
                    shared.data.read().file_count as usize
                });
                while !entering.load(Ordering::Acquire) {
                    std::thread::yield_now();
                }
                // Give the reader thread time to enter `data.read()` and park behind `WRITER_BIT`.
                std::thread::sleep(Duration::from_millis(5));
                drop(gate);
                let observed = reader.join().unwrap();
                writer.join().unwrap();
                observed
            })
        }

        // 1. Queued reader must observe slice 0's partial progress instead of waiting for all SCAN_BATCH files.
        let observed = observe_after_first_slice(&shared, || {
            shared.publish(batch.into_iter());
        });
        assert!(
            observed > 0 && observed < TOTAL,
            "expected queued reader to interleave mid-publish, observed file_count={observed}/{TOTAL}"
        );
        assert_eq!(shared.data.read().file_count as usize, TOTAL);

        // 2. Queued reader must also interleave mid-removal during bulk subtree removal.
        let gone: HashSet<PathBuf> = [root.join("sub")].into_iter().collect();
        let mut removed_count = 0usize;
        let observed = observe_after_first_slice(&shared, || {
            removed_count = shared.remove_trees(&gone).len();
        });
        assert_eq!(removed_count, TOTAL);
        assert!(
            observed > 0 && observed < TOTAL,
            "expected queued reader to interleave mid-remove_trees, observed file_count={observed}/{TOTAL}"
        );
        assert_eq!(shared.data.read().file_count, 0);
    }

    #[test]
    fn insert_chunked_handles_symbol_capped_and_oversized_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let make_syms = |count: usize, prefix: &str| -> Vec<StoredSymbol> {
            (0..count)
                .map(|i| StoredSymbol {
                    name: format!("{prefix}_{i}"),
                    kind: ide_core::SymbolKind::Function,
                    container: None,
                    range: ide_core::Range::default(),
                    definition: true,
                    bases: Vec::new(),
                    flavor: None,
                })
                .collect()
        };
        let mut inserts = Vec::new();
        // One oversized file (> WRITE_SLICE_SYMBOLS) plus several large files (< WRITE_SLICE_FILES).
        for (idx, count) in [(0, WRITE_SLICE_SYMBOLS + 500), (1, 1_500), (2, 1_500), (3, 1_500)] {
            let rel = format!("big_{idx}.rs");
            let rec = FileRecord {
                mtime: 1,
                size: 100,
                hash: [idx as u8; 32],
                symbols: make_syms(count, &format!("f{idx}")),
                ignored: false,
            };
            inserts.push(NewFile::new(root.join(&rel), rel, rec));
        }
        shared.insert_chunked(inserts);
        let d = shared.data.read();
        assert_eq!(d.file_count, 4);
        assert_eq!(d.symbol_count as usize, WRITE_SLICE_SYMBOLS + 500 + 4_500);
    }

    #[test]
    fn metadata_refresh_persists_records_with_symbols_off_write_lock() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = ide_core::canonicalize(root).unwrap();
        let file = root.join("lib.rs");
        std::fs::write(&file, "pub fn alpha() {}\npub fn beta() {}\n").unwrap();
        let cache = dir.path().join("cache");
        {
            let mut idx = shared(&root);
            idx.store = Some(Store::open(&cache, &root, "refresh-test").unwrap());
            idx.scan(None, &[], None, SystemTime::now() + Duration::from_secs(2)).unwrap();
            let bumped = SystemTime::now() + Duration::from_secs(60);
            std::fs::File::options().write(true).open(&file).unwrap().set_modified(bumped).unwrap();
            let counts = idx.scan(None, &[], None, SystemTime::now() + Duration::from_secs(2)).unwrap();
            assert_eq!(counts.outcomes.hash_reused, 1);
            assert_eq!(counts.outcomes.symbol_extractions, 0);
        }
        // Drop the snapshot so reopening must hydrate from redb (verifying the read-side
        // `d.record` + `puts` path actually persisted the refreshed mtime and symbols).
        let mut reopened = shared(&root);
        let store = Store::open(&cache, &root, "refresh-test").unwrap();
        store.remove_snapshot();
        let records = store.load().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].1.symbols.len(), 2);
        reopened.store = Some(store);
        let found = reopened.walk_roots(None);
        reopened.load_persisted(&found);
        let counts = reopened.scan(None, &[], Some(found), SystemTime::now() + Duration::from_secs(2)).unwrap();
        assert_eq!((counts.discovered, counts.metadata_reused, counts.scheduled), (1, 1, 0));
        assert_eq!(reopened.data.read().symbol_count, 2);
    }

    #[test]
    fn bulk_removal_and_shrink_compact_symbols_off_write_lock() {
        const TOTAL: usize = 600;
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let shared = shared(&root);
        let syms: Vec<StoredSymbol> = (0..12)
            .map(|j| StoredSymbol {
                name: format!("sym_{j}"),
                kind: ide_core::SymbolKind::Function,
                container: None,
                range: ide_core::Range::default(),
                definition: true,
                bases: Vec::new(),
                flavor: None,
            })
            .collect();
        let inserts: Vec<(NewFile, Vec<StoredSymbol>)> = (0..TOTAL)
            .map(|i| {
                let rel = if i < 450 { format!("drop/f_{i}.rs") } else { format!("keep/f_{i}.rs") };
                let rec = FileRecord { mtime: 1, size: 64, hash: [i as u8; 32], symbols: syms.clone(), ignored: false };
                NewFile::new(root.join(&rel), rel, rec)
            })
            .collect();
        shared.insert_chunked(inserts);
        // Remove 75% (>50% threshold with >4096 dead symbol rows): deferred off-lock compaction runs once.
        let gone: HashSet<PathBuf> = [root.join("drop")].into_iter().collect();
        assert_eq!(shared.remove_trees(&gone).len(), 450);
        assert_eq!(shared.data.read().file_count, 150);
        assert_eq!(shared.data.read().symbol_count, 150 * 12);
        // Delete another 10 files (below 50% threshold) and verify `shrink_data` compacts remaining dead rows.
        let extra: Vec<PathBuf> = (450..460).map(|i| root.join(format!("keep/f_{i}.rs"))).collect();
        shared.remove_paths_chunked(&extra);
        shared.shrink_data();
        let d = shared.data.read();
        assert_eq!(d.file_count, 140);
        assert_eq!(d.symbol_count, 140 * 12);
        assert!(!d.syms_need_compact(false), "shrink_data must leave zero dead symbol rows");
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_costly_snapshot_waits_longer_before_the_next() {
        use super::{SNAPSHOT_EVERY_MAX, gap_after};
        use std::time::Duration;
        let every = Duration::from_secs(10);
        assert_eq!(gap_after(Duration::from_millis(120), every), every);
        assert_eq!(gap_after(Duration::from_secs(4), every), Duration::from_secs(120));
        assert_eq!(gap_after(Duration::from_secs(11), every), SNAPSHOT_EVERY_MAX);
    }

    use crate::data::safe_rel;

    #[test]
    fn cache_keys_stay_below_the_root() {
        assert!(safe_rel("src/main.rs"));
        assert!(safe_rel("a/b/c.rs"));
        for bad in ["", "/etc/passwd", "../out.rs", "a/../../b.rs", "./a.rs"] {
            assert!(!safe_rel(bad), "{bad:?}");
        }
    }
}
